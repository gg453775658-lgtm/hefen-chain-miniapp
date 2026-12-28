-- 008: 统一幂等键表（含归属命名空间与资金永久保留策略）、数据库内审计日志表、以及账本/库存多态来源完整性触发器

CREATE TABLE idempotency_keys (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  namespace TEXT NOT NULL CHECK (length(namespace) >= 1),
  scope TEXT NOT NULL CHECK (length(scope) >= 1),
  business_type TEXT NOT NULL DEFAULT 'financial' CHECK (business_type IN (
    'order',
    'payment',
    'refund',
    'settlement',
    'ledger',
    'purchase',
    'wallet',
    'financial',
    'store_ops',
    'catalog_config',
    'auth_session',
    'non_financial'
  )),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) >= 1),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  retention_policy TEXT NOT NULL DEFAULT 'permanent' CHECK (
    retention_policy IN ('ephemeral', 'permanent')
    AND (
      retention_policy = 'permanent'
      OR business_type IN ('store_ops', 'catalog_config', 'auth_session', 'non_financial')
    )
  ),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'failed', 'expired')),
  response_status INTEGER CHECK (response_status IS NULL OR (response_status >= 100 AND response_status <= 599)),
  response_body_json TEXT,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT CHECK (store_id IS NULL OR length(store_id) >= 1),
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT CHECK (actor_user_id IS NULL OR length(actor_user_id) >= 1),
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (namespace, idempotency_key)
) STRICT;

-- 归属元组唯一索引（使用 COALESCE 避免 SQL NULL != NULL 导致同归属重复键）
CREATE UNIQUE INDEX idx_idempotency_keys_owner_scope_key
  ON idempotency_keys (organization_id, COALESCE(store_id, ''), COALESCE(actor_user_id, ''), scope, idempotency_key);

-- 幂等状态机与防覆盖触发器：已完成记录不可覆盖，归属/业务类型/哈希/保留策略不可篡改，永久与已完成记录不可删除或被 REPLACE 覆盖
CREATE TRIGGER trg_idempotency_keys_immutable_completed
BEFORE UPDATE ON idempotency_keys
WHEN OLD.status IN ('completed', 'expired')
  AND NOT (
    OLD.status = 'completed'
    AND OLD.retention_policy = 'ephemeral'
    AND NEW.status = 'expired'
    AND NEW.response_status IS OLD.response_status
    AND NEW.response_body_json IS OLD.response_body_json
    AND NEW.expires_at = OLD.expires_at
    AND NEW.created_at = OLD.created_at
  )
BEGIN
  SELECT RAISE(ABORT, 'ERR_IDEMPOTENCY_ALREADY_COMPLETED: completed idempotency key cannot be overwritten');
END;

CREATE TRIGGER trg_idempotency_keys_immutable_identity
BEFORE UPDATE ON idempotency_keys
WHEN NEW.id != OLD.id
  OR NEW.namespace != OLD.namespace
  OR NEW.scope != OLD.scope
  OR NEW.business_type != OLD.business_type
  OR NEW.idempotency_key != OLD.idempotency_key
  OR NEW.request_hash != OLD.request_hash
  OR NEW.organization_id != OLD.organization_id
  OR COALESCE(NEW.store_id, '') != COALESCE(OLD.store_id, '')
  OR COALESCE(NEW.actor_user_id, '') != COALESCE(OLD.actor_user_id, '')
  OR NEW.retention_policy != OLD.retention_policy
BEGIN
  SELECT RAISE(ABORT, 'ERR_IDEMPOTENCY_IDENTITY_IMMUTABLE: idempotency ownership, scope, business_type, hash or retention_policy cannot be modified');
END;

CREATE TRIGGER trg_idempotency_keys_no_delete_permanent
BEFORE DELETE ON idempotency_keys
BEGIN
  SELECT CASE
    WHEN OLD.retention_policy = 'permanent'
      THEN RAISE(ABORT, 'ERR_IDEMPOTENCY_PERMANENT_NO_DELETE: permanent/financial idempotency record cannot be deleted or replaced')
    WHEN OLD.status = 'completed'
      THEN RAISE(ABORT, 'ERR_IDEMPOTENCY_COMPLETED_NO_DELETE: completed idempotency record cannot be deleted or replaced directly')
  END;
END;

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT,
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  actor_label TEXT NOT NULL CHECK (length(actor_label) >= 1),
  permission_code TEXT,
  action TEXT NOT NULL CHECK (length(action) >= 1),
  target_type TEXT NOT NULL CHECK (length(target_type) >= 1),
  target_id TEXT NOT NULL CHECK (length(target_id) >= 1),
  request_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  before_json TEXT,
  after_json TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  occurred_at TEXT NOT NULL CHECK (length(occurred_at) >= 20),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT
) STRICT;

-- ============================================================================
-- P1-03 多态来源存在性与门店/组织/原料一致性触发器
-- （统一置于 008 尾部，确保所有来源表含 audit_logs 均已建表完成）
-- ============================================================================

-- 1. ledger_entries 来源存在且组织与门店严格一致
CREATE TRIGGER trg_ledger_entries_source_insert
BEFORE INSERT ON ledger_entries
BEGIN
  SELECT CASE
    WHEN NEW.source_type = 'order' AND NOT EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = NEW.source_id AND o.store_id = NEW.store_id AND o.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: order source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'payment' AND NOT EXISTS (
      SELECT 1 FROM payment_transactions pt
      WHERE pt.id = NEW.source_id AND pt.store_id = NEW.store_id AND pt.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: payment source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.id = NEW.source_id AND r.store_id = NEW.store_id AND r.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: refund source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'purchase_order' AND NOT EXISTS (
      SELECT 1 FROM purchase_orders po
      WHERE po.id = NEW.source_id AND po.store_id = NEW.store_id AND po.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: purchase_order source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'discrepancy' AND NOT EXISTS (
      SELECT 1 FROM purchase_discrepancies pd
      JOIN purchase_orders po ON po.id = pd.purchase_order_id
      WHERE pd.id = NEW.source_id AND pd.store_id = NEW.store_id AND po.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: discrepancy source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'settlement' AND NOT EXISTS (
      SELECT 1 FROM settlement_batches sb
      WHERE sb.id = NEW.source_id AND sb.store_id = NEW.store_id AND sb.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: settlement source does not exist or store/organization mismatch')
    WHEN NEW.source_type = 'wallet_adjustment' AND NOT (
      EXISTS (
        SELECT 1 FROM payment_transactions pt
        JOIN payment_intents pi ON pi.id = pt.payment_intent_id
        WHERE pt.id = NEW.source_id
          AND pi.biz_type = 'wallet_topup'
          AND pt.store_id = NEW.store_id
          AND pt.organization_id = NEW.organization_id
      )
      OR EXISTS (
        SELECT 1 FROM audit_logs al
        WHERE al.id = NEW.source_id
          AND al.store_id = NEW.store_id
          AND al.organization_id = NEW.organization_id
      )
    ) THEN RAISE(ABORT, 'ERR_LEDGER_SOURCE_INVALID: wallet_adjustment source does not exist or store/organization mismatch')
  END;
END;

-- 2. inventory_movements 来源存在且组织/门店/原料一致
CREATE TRIGGER trg_inventory_movements_source_insert
BEFORE INSERT ON inventory_movements
BEGIN
  SELECT CASE
    WHEN NEW.source_type = 'order' AND NOT EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = NEW.source_id AND o.store_id = NEW.store_id AND o.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: order source missing or store/org mismatch')
    WHEN NEW.source_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.id = NEW.source_id AND r.store_id = NEW.store_id AND r.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: refund source missing or store/org mismatch')
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: initial purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: reship purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'inventory_batch' AND NOT EXISTS (
      SELECT 1 FROM inventory_batches ib
      WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: inventory_batch source missing or store/org/ingredient mismatch')
    WHEN NEW.source_type = 'inventory_balance' AND NOT EXISTS (
      SELECT 1 FROM inventory_balances ib
      WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: inventory_balance source missing or store/org/ingredient mismatch')
    WHEN NEW.source_type = 'audit_log' AND NOT EXISTS (
      SELECT 1 FROM audit_logs al
      WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id AND al.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: audit_log source missing or store/org mismatch')
  END;
END;

CREATE TRIGGER trg_inventory_movements_source_update
BEFORE UPDATE ON inventory_movements
BEGIN
  SELECT CASE
    WHEN NEW.source_type = 'order' AND NOT EXISTS (
      SELECT 1 FROM orders o
      WHERE o.id = NEW.source_id AND o.store_id = NEW.store_id AND o.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: order source missing or store/org mismatch')
    WHEN NEW.source_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.id = NEW.source_id AND r.store_id = NEW.store_id AND r.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: refund source missing or store/org mismatch')
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: initial purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: reship purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'inventory_batch' AND NOT EXISTS (
      SELECT 1 FROM inventory_batches ib
      WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: inventory_batch source missing or store/org/ingredient mismatch')
    WHEN NEW.source_type = 'inventory_balance' AND NOT EXISTS (
      SELECT 1 FROM inventory_balances ib
      WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: inventory_balance source missing or store/org/ingredient mismatch')
    WHEN NEW.source_type = 'audit_log' AND NOT EXISTS (
      SELECT 1 FROM audit_logs al
      WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id AND al.organization_id = NEW.organization_id
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_MOVEMENT_SOURCE_INVALID: audit_log source missing or store/org mismatch')
  END;
END;

-- 3. inventory_batches 来源存在且组织/门店/阶段/原料一致
CREATE TRIGGER trg_inventory_batches_source_insert
BEFORE INSERT ON inventory_batches
BEGIN
  SELECT CASE
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: initial purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: reship purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type IN ('initial', 'manual_adjust') AND NOT (
      EXISTS (
        SELECT 1 FROM inventory_balances ib
        WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
      )
      OR EXISTS (
        SELECT 1 FROM audit_logs al
        WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id AND al.organization_id = NEW.organization_id
      )
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: initial/manual_adjust source must reference matching inventory_balance or audit_log')
  END;
END;

CREATE TRIGGER trg_inventory_batches_source_update
BEFORE UPDATE ON inventory_batches
BEGIN
  SELECT CASE
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: initial purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr
      JOIN purchase_orders po ON po.id = pr.purchase_order_id
      WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND po.organization_id = NEW.organization_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: reship purchase_receipt source missing or store/org/stage mismatch')
    WHEN NEW.source_type IN ('initial', 'manual_adjust') AND NOT (
      EXISTS (
        SELECT 1 FROM inventory_balances ib
        WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.organization_id = NEW.organization_id AND ib.ingredient_id = NEW.ingredient_id
      )
      OR EXISTS (
        SELECT 1 FROM audit_logs al
        WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id AND al.organization_id = NEW.organization_id
      )
    ) THEN RAISE(ABORT, 'ERR_INVENTORY_BATCH_SOURCE_INVALID: initial/manual_adjust source must reference matching inventory_balance or audit_log')
  END;
END;

-- 4. batch_movements 来源存在且门店一致 + remaining_after 不超过批次初始量
-- （批次与原料匹配由 005 组合外键 (batch_id, store_id, ingredient_id) 强制保障）
CREATE TRIGGER trg_batch_movements_source_insert
BEFORE INSERT ON batch_movements
BEGIN
  SELECT CASE
    WHEN NEW.remaining_after > (SELECT initial_qty FROM inventory_batches WHERE id = NEW.batch_id)
      THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_EXCEEDS_INITIAL: remaining_after exceeds batch initial_qty')
    WHEN NEW.source_type = 'order' AND NOT EXISTS (
      SELECT 1 FROM orders o WHERE o.id = NEW.source_id AND o.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: order source missing or store mismatch')
    WHEN NEW.source_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM refunds r WHERE r.id = NEW.source_id AND r.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: refund source missing or store mismatch')
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: initial purchase_receipt source missing or store/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: reship purchase_receipt source missing or store/stage mismatch')
    WHEN NEW.source_type = 'inventory_batch' AND NOT EXISTS (
      SELECT 1 FROM inventory_batches ib WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: inventory_batch source missing or store/ingredient mismatch')
    WHEN NEW.source_type = 'inventory_balance' AND NOT EXISTS (
      SELECT 1 FROM inventory_balances ib WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: inventory_balance source missing or store/ingredient mismatch')
    WHEN NEW.source_type = 'audit_log' AND NOT EXISTS (
      SELECT 1 FROM audit_logs al WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: audit_log source missing or store mismatch')
  END;
END;

CREATE TRIGGER trg_batch_movements_source_update
BEFORE UPDATE ON batch_movements
BEGIN
  SELECT CASE
    WHEN NEW.remaining_after > (SELECT initial_qty FROM inventory_batches WHERE id = NEW.batch_id)
      THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_EXCEEDS_INITIAL: remaining_after exceeds batch initial_qty')
    WHEN NEW.source_type = 'order' AND NOT EXISTS (
      SELECT 1 FROM orders o WHERE o.id = NEW.source_id AND o.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: order source missing or store mismatch')
    WHEN NEW.source_type = 'refund' AND NOT EXISTS (
      SELECT 1 FROM refunds r WHERE r.id = NEW.source_id AND r.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: refund source missing or store mismatch')
    WHEN NEW.source_type = 'purchase_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND pr.stage = 'initial'
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: initial purchase_receipt source missing or store/stage mismatch')
    WHEN NEW.source_type = 'reship_receipt' AND NOT EXISTS (
      SELECT 1 FROM purchase_receipts pr WHERE pr.id = NEW.source_id AND pr.store_id = NEW.store_id AND pr.stage = 'reship'
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: reship purchase_receipt source missing or store/stage mismatch')
    WHEN NEW.source_type = 'inventory_batch' AND NOT EXISTS (
      SELECT 1 FROM inventory_batches ib WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: inventory_batch source missing or store/ingredient mismatch')
    WHEN NEW.source_type = 'inventory_balance' AND NOT EXISTS (
      SELECT 1 FROM inventory_balances ib WHERE ib.id = NEW.source_id AND ib.store_id = NEW.store_id AND ib.ingredient_id = NEW.ingredient_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: inventory_balance source missing or store/ingredient mismatch')
    WHEN NEW.source_type = 'audit_log' AND NOT EXISTS (
      SELECT 1 FROM audit_logs al WHERE al.id = NEW.source_id AND al.store_id = NEW.store_id
    ) THEN RAISE(ABORT, 'ERR_BATCH_MOVEMENT_SOURCE_INVALID: audit_log source missing or store mismatch')
  END;
END;

-- 5. 双向保护：已被账本或库存流水/批次引用的来源单据严禁删除、禁换店、禁关键身份/原料/阶段变更
CREATE TRIGGER trg_orders_no_delete_when_referenced
BEFORE DELETE ON orders
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'order' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'order' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'order' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete order referenced by ledger or inventory records')
  END;
END;

CREATE TRIGGER trg_orders_no_identity_change_when_referenced
BEFORE UPDATE ON orders
WHEN NEW.id != OLD.id OR NEW.store_id != OLD.store_id OR NEW.organization_id != OLD.organization_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'order' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'order' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'order' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/organization of order referenced by ledger or inventory')
  END;
END;

CREATE TRIGGER trg_purchase_orders_no_delete_when_referenced
BEFORE DELETE ON purchase_orders
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'purchase_order' AND source_id = OLD.id)
      OR EXISTS (
        SELECT 1 FROM purchase_discrepancies pd
        JOIN ledger_entries le ON le.source_type = 'discrepancy' AND le.source_id = pd.id
        WHERE pd.purchase_order_id = OLD.id
      )
      OR EXISTS (
        SELECT 1 FROM purchase_receipts pr
        WHERE pr.purchase_order_id = OLD.id
          AND (
            EXISTS (SELECT 1 FROM inventory_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
            OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
            OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
          )
      )
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete purchase_order referenced by ledger or inventory')
  END;
END;

CREATE TRIGGER trg_purchase_orders_no_identity_change_when_referenced
BEFORE UPDATE ON purchase_orders
WHEN NEW.id != OLD.id OR NEW.store_id != OLD.store_id OR NEW.organization_id != OLD.organization_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'purchase_order' AND source_id = OLD.id)
      OR EXISTS (
        SELECT 1 FROM purchase_discrepancies pd
        JOIN ledger_entries le ON le.source_type = 'discrepancy' AND le.source_id = pd.id
        WHERE pd.purchase_order_id = OLD.id
      )
      OR EXISTS (
        SELECT 1 FROM purchase_receipts pr
        WHERE pr.purchase_order_id = OLD.id
          AND (
            EXISTS (SELECT 1 FROM inventory_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
            OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
            OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = pr.id)
          )
      )
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/organization of purchase_order referenced by ledger or inventory')
  END;
END;

CREATE TRIGGER trg_purchase_receipts_no_delete_when_referenced
BEFORE DELETE ON purchase_receipts
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete purchase_receipt referenced by inventory')
  END;
END;

CREATE TRIGGER trg_purchase_receipts_no_identity_change_when_referenced
BEFORE UPDATE ON purchase_receipts
WHEN NEW.id != OLD.id OR NEW.store_id != OLD.store_id OR NEW.purchase_order_id != OLD.purchase_order_id OR NEW.stage != OLD.stage
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type IN ('purchase_receipt', 'reship_receipt') AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/po/stage of purchase_receipt referenced by inventory')
  END;
END;

CREATE TRIGGER trg_refunds_no_delete_when_referenced
BEFORE DELETE ON refunds
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'refund' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'refund' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'refund' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete refund referenced by ledger or inventory')
  END;
END;

CREATE TRIGGER trg_refunds_no_identity_change_when_referenced
BEFORE UPDATE ON refunds
WHEN NEW.id != OLD.id
  OR NEW.store_id != OLD.store_id
  OR NEW.organization_id != OLD.organization_id
  OR NEW.payment_transaction_id != OLD.payment_transaction_id
  OR NEW.order_id IS NOT OLD.order_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'refund' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'refund' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'refund' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change identity/store/org/source of refund referenced by ledger or inventory')
  END;
END;

CREATE TRIGGER trg_payment_transactions_no_delete_when_referenced
BEFORE DELETE ON payment_transactions
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type IN ('payment', 'wallet_adjustment') AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete payment_transaction referenced by ledger')
  END;
END;

CREATE TRIGGER trg_payment_transactions_no_identity_change_when_referenced
BEFORE UPDATE ON payment_transactions
WHEN NEW.id != OLD.id
  OR NEW.store_id != OLD.store_id
  OR NEW.organization_id != OLD.organization_id
  OR NEW.payment_intent_id != OLD.payment_intent_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type IN ('payment', 'wallet_adjustment') AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org/intent of payment_transaction referenced by ledger')
  END;
END;

CREATE TRIGGER trg_payment_intents_no_identity_change_when_referenced
BEFORE UPDATE ON payment_intents
WHEN NEW.id != OLD.id
  OR NEW.store_id != OLD.store_id
  OR NEW.organization_id != OLD.organization_id
  OR NEW.biz_type != OLD.biz_type
BEGIN
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM payment_transactions pt
      JOIN ledger_entries le ON le.source_type IN ('payment', 'wallet_adjustment') AND le.source_id = pt.id
      WHERE pt.payment_intent_id = OLD.id
    ) THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org/biz_type of payment_intent referenced by ledger')
  END;
END;

CREATE TRIGGER trg_purchase_discrepancies_no_delete_when_referenced
BEFORE DELETE ON purchase_discrepancies
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'discrepancy' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete purchase_discrepancy referenced by ledger')
  END;
END;

CREATE TRIGGER trg_purchase_discrepancies_no_identity_change_when_referenced
BEFORE UPDATE ON purchase_discrepancies
WHEN NEW.id != OLD.id OR NEW.store_id != OLD.store_id OR NEW.purchase_order_id != OLD.purchase_order_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'discrepancy' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/po of purchase_discrepancy referenced by ledger')
  END;
END;

CREATE TRIGGER trg_settlement_batches_no_delete_when_referenced
BEFORE DELETE ON settlement_batches
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'settlement' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete settlement_batch referenced by ledger')
  END;
END;

CREATE TRIGGER trg_settlement_batches_no_identity_change_when_referenced
BEFORE UPDATE ON settlement_batches
WHEN NEW.id != OLD.id OR NEW.store_id != OLD.store_id OR NEW.organization_id != OLD.organization_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'settlement' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org of settlement_batch referenced by ledger')
  END;
END;

CREATE TRIGGER trg_inventory_batches_no_delete_when_referenced
BEFORE DELETE ON inventory_batches
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'inventory_batch' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'inventory_batch' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete inventory_batch referenced by inventory movements')
  END;
END;

CREATE TRIGGER trg_inventory_batches_no_identity_change_when_referenced
BEFORE UPDATE ON inventory_batches
WHEN NEW.id != OLD.id
  OR NEW.store_id != OLD.store_id
  OR NEW.organization_id != OLD.organization_id
  OR NEW.ingredient_id != OLD.ingredient_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'inventory_batch' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'inventory_batch' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org/ingredient of inventory_batch referenced by inventory movements')
  END;
END;

CREATE TRIGGER trg_inventory_balances_no_delete_when_referenced
BEFORE DELETE ON inventory_balances
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'inventory_balance' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('initial', 'manual_adjust') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'inventory_balance' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete inventory_balance referenced by inventory records')
  END;
END;

CREATE TRIGGER trg_inventory_balances_no_identity_change_when_referenced
BEFORE UPDATE ON inventory_balances
WHEN NEW.id != OLD.id
  OR NEW.store_id != OLD.store_id
  OR NEW.organization_id != OLD.organization_id
  OR NEW.ingredient_id != OLD.ingredient_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'inventory_balance' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('initial', 'manual_adjust') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'inventory_balance' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org/ingredient of inventory_balance referenced by inventory records')
  END;
END;

CREATE TRIGGER trg_audit_logs_no_delete_when_referenced
BEFORE DELETE ON audit_logs
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'wallet_adjustment' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'audit_log' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('initial', 'manual_adjust') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'audit_log' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_REFERENCED: cannot delete audit_log referenced by ledger or inventory records')
  END;
END;

CREATE TRIGGER trg_audit_logs_no_identity_change_when_referenced
BEFORE UPDATE ON audit_logs
WHEN NEW.id != OLD.id
  OR NEW.store_id IS NOT OLD.store_id
  OR NEW.organization_id IS NOT OLD.organization_id
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE source_type = 'wallet_adjustment' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_movements WHERE source_type = 'audit_log' AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM inventory_batches WHERE source_type IN ('initial', 'manual_adjust') AND source_id = OLD.id)
      OR EXISTS (SELECT 1 FROM batch_movements WHERE source_type = 'audit_log' AND source_id = OLD.id)
    THEN RAISE(ABORT, 'ERR_SOURCE_IDENTITY_IMMUTABLE: cannot change id/store/org of audit_log referenced by ledger or inventory records')
  END;
END;

CREATE INDEX idx_idempotency_keys_expires ON idempotency_keys (expires_at);
CREATE INDEX idx_idempotency_keys_retention_expires ON idempotency_keys (retention_policy, expires_at);
CREATE INDEX idx_idempotency_keys_scope_status ON idempotency_keys (scope, status);
CREATE INDEX idx_idempotency_keys_namespace_status ON idempotency_keys (namespace, status);
CREATE INDEX idx_audit_logs_org_occurred ON audit_logs (organization_id, occurred_at);
CREATE INDEX idx_audit_logs_store_date ON audit_logs (store_id, business_date);
CREATE INDEX idx_audit_logs_action_target ON audit_logs (action, target_type, target_id);
CREATE INDEX idx_audit_logs_request_id ON audit_logs (request_id);
