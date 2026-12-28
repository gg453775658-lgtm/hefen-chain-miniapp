-- 007: 支付意图、交易回执、退款、账本流水与 T+1 结算批次（含业务类型匹配、退款上限、金额勾稽、防重复归集与防串店）

CREATE TABLE payment_intents (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_id TEXT,
  purchase_order_id TEXT,
  biz_type TEXT NOT NULL CHECK (biz_type IN ('retail_order', 'purchase_order', 'wallet_topup')),
  provider TEXT NOT NULL CHECK (provider IN ('simulated', 'wechat_pay', 'cash', 'store_wallet')),
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0 AND amount_fen <= 9007199254740991),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (currency = 'CNY'),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'processing', 'succeeded', 'failed', 'cancelled', 'expired')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  idempotency_key TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) >= 1),
  expires_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id, organization_id) REFERENCES orders(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_order_id, store_id, organization_id) REFERENCES purchase_orders(id, store_id, organization_id) ON DELETE RESTRICT,
  CHECK (
    (biz_type = 'retail_order' AND order_id IS NOT NULL AND purchase_order_id IS NULL)
    OR (biz_type = 'purchase_order' AND purchase_order_id IS NOT NULL AND order_id IS NULL)
    OR (biz_type = 'wallet_topup' AND order_id IS NULL AND purchase_order_id IS NULL)
  ),
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, organization_id)
) STRICT;

CREATE UNIQUE INDEX idx_payment_intents_store_idem
  ON payment_intents (store_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE payment_transactions (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  payment_intent_id TEXT NOT NULL,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('simulated', 'wechat_pay', 'cash', 'store_wallet')),
  provider_tx_no TEXT NOT NULL UNIQUE CHECK (length(provider_tx_no) >= 1),
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0 AND amount_fen <= 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'reversed')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  paid_at TEXT NOT NULL CHECK (length(paid_at) >= 20),
  raw_receipt_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (payment_intent_id, store_id, organization_id) REFERENCES payment_intents(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, organization_id)
) STRICT;

-- 全额模型：同一支付意图仅允许存在一条曾成功交易回执（覆盖 succeeded 与冲正后的 reversed，历史成功身份不因冲正释放）
CREATE UNIQUE INDEX idx_payment_transactions_intent_succeeded
  ON payment_transactions (payment_intent_id)
  WHERE status IN ('succeeded', 'reversed');

CREATE TABLE refunds (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_id TEXT,
  payment_transaction_id TEXT NOT NULL,
  refund_no TEXT NOT NULL UNIQUE CHECK (length(refund_no) >= 1),
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0 AND amount_fen <= 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  reason TEXT NOT NULL DEFAULT '',
  inventory_restored INTEGER NOT NULL DEFAULT 0 CHECK (inventory_restored IN (0, 1)),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  refunded_at TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (payment_transaction_id, store_id, organization_id) REFERENCES payment_transactions(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id, organization_id) REFERENCES orders(id, store_id, organization_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN (
    'retail_revenue',
    'retail_refund',
    'platform_fee',
    'store_payable',
    'supply_wallet',
    'supply_offset',
    'settlement_payout'
  )),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'order',
    'payment',
    'refund',
    'purchase_order',
    'discrepancy',
    'settlement',
    'wallet_adjustment'
  )),
  source_id TEXT NOT NULL CHECK (length(source_id) >= 1),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('credit', 'debit', 'fee', 'offset', 'refund', 'payout')),
  line_no INTEGER NOT NULL DEFAULT 1 CHECK (line_no >= 1),
  amount_fen INTEGER NOT NULL CHECK (amount_fen != 0 AND amount_fen >= -9007199254740991 AND amount_fen <= 9007199254740991),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  description TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (source_type, source_id, entry_type, line_no),
  UNIQUE (id, store_id, organization_id),
  UNIQUE (id, store_id, organization_id, amount_fen)
) STRICT;

CREATE TABLE settlement_batches (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  batch_no TEXT NOT NULL UNIQUE CHECK (length(batch_no) >= 1),
  settlement_date TEXT NOT NULL CHECK (settlement_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_start_date TEXT NOT NULL CHECK (period_start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_end_date TEXT NOT NULL CHECK (period_end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  gross_fen INTEGER NOT NULL DEFAULT 0 CHECK (gross_fen >= 0 AND gross_fen <= 9007199254740991),
  refund_fen INTEGER NOT NULL DEFAULT 0 CHECK (refund_fen >= 0 AND refund_fen <= 9007199254740991),
  fee_fen INTEGER NOT NULL DEFAULT 0 CHECK (fee_fen >= 0 AND fee_fen <= 9007199254740991),
  net_fen INTEGER NOT NULL DEFAULT 0 CHECK (
    net_fen >= -9007199254740991
    AND net_fen <= 9007199254740991
    AND net_fen = gross_fen - refund_fen - fee_fen
  ),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_payout', 'transferred', 'settled', 'carry_forward', 'void')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  settled_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id, organization_id),
  CHECK (period_end_date >= period_start_date)
) STRICT;

-- 同门店同结算日仅允许存在一条正式结算批次（draft/void 除外）
CREATE UNIQUE INDEX idx_settlement_batches_store_date_formal
  ON settlement_batches (store_id, settlement_date)
  WHERE status IN ('pending_payout', 'transferred', 'settled', 'carry_forward');

CREATE TABLE settlement_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  settlement_batch_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  ledger_entry_id TEXT NOT NULL UNIQUE,
  amount_fen INTEGER NOT NULL CHECK (amount_fen != 0 AND amount_fen >= -9007199254740991 AND amount_fen <= 9007199254740991),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (settlement_batch_id, store_id, organization_id) REFERENCES settlement_batches(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (ledger_entry_id, store_id, organization_id, amount_fen) REFERENCES ledger_entries(id, store_id, organization_id, amount_fen) ON DELETE RESTRICT
) STRICT;

-- 支付意图金额不得超过对应业务单据总额
CREATE TRIGGER trg_payment_intents_amount_insert
BEFORE INSERT ON payment_intents
BEGIN
  SELECT CASE
    WHEN NEW.biz_type = 'retail_order' AND NEW.amount_fen > (
      SELECT total_fen FROM orders WHERE id = NEW.order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_ORDER: payment intent exceeds order total_fen')
    WHEN NEW.biz_type = 'purchase_order' AND NEW.amount_fen > (
      SELECT total_fen FROM purchase_orders WHERE id = NEW.purchase_order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_PO: payment intent exceeds purchase_order total_fen')
  END;
END;

CREATE TRIGGER trg_payment_intents_amount_update
BEFORE UPDATE ON payment_intents
BEGIN
  SELECT CASE
    WHEN (
      OLD.status = 'succeeded'
      OR EXISTS (
        SELECT 1 FROM payment_transactions pt
        WHERE pt.payment_intent_id = OLD.id AND pt.status IN ('succeeded', 'reversed')
      )
    ) AND (
      NEW.id != OLD.id
      OR NEW.organization_id != OLD.organization_id
      OR NEW.store_id != OLD.store_id
      OR NEW.order_id IS NOT OLD.order_id
      OR NEW.purchase_order_id IS NOT OLD.purchase_order_id
      OR NEW.biz_type != OLD.biz_type
      OR NEW.provider != OLD.provider
      OR NEW.amount_fen != OLD.amount_fen
      OR NEW.currency != OLD.currency
      OR NEW.is_simulated != OLD.is_simulated
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_IMMUTABLE: succeeded payment_intent amount, ownership, source or provider cannot be modified')
    WHEN OLD.status = 'succeeded' AND NEW.status != 'succeeded'
      THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_STATUS_INVALID: succeeded payment_intent cannot transition to another status')
    WHEN EXISTS (
      SELECT 1 FROM payment_transactions pt
      WHERE pt.payment_intent_id = OLD.id AND pt.status IN ('succeeded', 'reversed')
    ) AND NEW.status NOT IN ('succeeded', OLD.status)
      THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_STATUS_INVALID: payment_intent with succeeded or reversed transaction cannot revert status')
    WHEN NEW.biz_type = 'retail_order' AND NEW.amount_fen > (
      SELECT total_fen FROM orders WHERE id = NEW.order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_ORDER: payment intent exceeds order total_fen')
    WHEN NEW.biz_type = 'purchase_order' AND NEW.amount_fen > (
      SELECT total_fen FROM purchase_orders WHERE id = NEW.purchase_order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_PO: payment intent exceeds purchase_order total_fen')
  END;
END;

CREATE TRIGGER trg_payment_intents_no_delete_succeeded
BEFORE DELETE ON payment_intents
WHEN OLD.status = 'succeeded'
  OR EXISTS (
    SELECT 1 FROM payment_transactions pt
    WHERE pt.payment_intent_id = OLD.id AND pt.status IN ('succeeded', 'reversed')
  )
BEGIN
  SELECT RAISE(ABORT, 'ERR_PAYMENT_INTENT_IMMUTABLE: succeeded or historically succeeded payment_intent cannot be deleted or replaced');
END;

-- 支付交易回执金额与渠道必须与支付意图一致
CREATE TRIGGER trg_payment_transactions_match_intent_insert
BEFORE INSERT ON payment_transactions
BEGIN
  SELECT CASE
    WHEN NEW.amount_fen != (SELECT amount_fen FROM payment_intents WHERE id = NEW.payment_intent_id)
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_AMOUNT_MISMATCH: payment_transactions.amount_fen must match payment_intents.amount_fen')
    WHEN NEW.provider != (SELECT provider FROM payment_intents WHERE id = NEW.payment_intent_id)
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_PROVIDER_MISMATCH: payment_transactions.provider must match payment_intents.provider')
  END;
END;

CREATE TRIGGER trg_payment_transactions_no_delete_succeeded
BEFORE DELETE ON payment_transactions
WHEN OLD.status IN ('succeeded', 'reversed')
BEGIN
  SELECT RAISE(ABORT, 'ERR_PAYMENT_TX_IMMUTABLE: succeeded or reversed payment_transaction cannot be deleted or replaced');
END;

-- 更新交易回执：先锁定曾成功交易（含已冲正 reversed）的核心字段与合法状态流转，再校验与支付意图一致
CREATE TRIGGER trg_payment_transactions_match_intent_update
BEFORE UPDATE ON payment_transactions
BEGIN
  SELECT CASE
    WHEN OLD.status IN ('succeeded', 'reversed') AND (
      NEW.id != OLD.id
      OR NEW.payment_intent_id != OLD.payment_intent_id
      OR NEW.organization_id != OLD.organization_id
      OR NEW.store_id != OLD.store_id
      OR NEW.provider != OLD.provider
      OR NEW.provider_tx_no != OLD.provider_tx_no
      OR NEW.amount_fen != OLD.amount_fen
      OR NEW.is_simulated != OLD.is_simulated
      OR NEW.business_date != OLD.business_date
      OR NEW.paid_at != OLD.paid_at
      OR NEW.created_at != OLD.created_at
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_TX_IMMUTABLE: succeeded or reversed payment_transaction amount, ownership, source or provider cannot be modified')
    WHEN OLD.status = 'succeeded' AND NEW.status = 'failed'
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_STATUS_INVALID: succeeded payment_transaction cannot revert to failed')
    WHEN OLD.status = 'reversed' AND NEW.status != 'reversed'
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_STATUS_INVALID: reversed payment_transaction is terminal and cannot change status')
    WHEN OLD.status = 'failed' AND NEW.status = 'reversed'
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_STATUS_INVALID: failed payment_transaction cannot transition to reversed')
    WHEN OLD.status = 'succeeded' AND NEW.status = 'reversed' AND EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.payment_transaction_id = OLD.id AND r.status IN ('pending', 'succeeded')
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_TX_HAS_REFUNDS: cannot reverse payment_transaction with active or succeeded refunds')
    WHEN NEW.amount_fen != (SELECT amount_fen FROM payment_intents WHERE id = NEW.payment_intent_id)
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_AMOUNT_MISMATCH: payment_transactions.amount_fen must match payment_intents.amount_fen')
    WHEN NEW.provider != (SELECT provider FROM payment_intents WHERE id = NEW.payment_intent_id)
      THEN RAISE(ABORT, 'ERR_PAYMENT_TX_PROVIDER_MISMATCH: payment_transactions.provider must match payment_intents.provider')
  END;
END;

-- 退款校验：原交易必须成功、关联原订单严格一致、累计非失败退款 <= 原支付金额
CREATE TRIGGER trg_refunds_integrity_insert
BEFORE INSERT ON refunds
BEGIN
  SELECT CASE
    WHEN (SELECT status FROM payment_transactions WHERE id = NEW.payment_transaction_id) != 'succeeded'
      THEN RAISE(ABORT, 'ERR_REFUND_TX_NOT_SUCCEEDED: can only refund a succeeded payment_transaction')
    WHEN (
      SELECT pi.biz_type
      FROM payment_transactions pt
      JOIN payment_intents pi ON pi.id = pt.payment_intent_id
      WHERE pt.id = NEW.payment_transaction_id
    ) = 'retail_order' AND (
      NEW.order_id IS NULL OR NEW.order_id != (
        SELECT pi.order_id
        FROM payment_transactions pt
        JOIN payment_intents pi ON pi.id = pt.payment_intent_id
        WHERE pt.id = NEW.payment_transaction_id
      )
    ) THEN RAISE(ABORT, 'ERR_REFUND_ORDER_MISMATCH: retail refund must reference the exact original order_id')
    WHEN (
      SELECT pi.biz_type
      FROM payment_transactions pt
      JOIN payment_intents pi ON pi.id = pt.payment_intent_id
      WHERE pt.id = NEW.payment_transaction_id
    ) != 'retail_order' AND NEW.order_id IS NOT NULL
      THEN RAISE(ABORT, 'ERR_REFUND_UNEXPECTED_ORDER: non-retail refund must not reference an order_id')
    WHEN NEW.amount_fen > (SELECT amount_fen FROM payment_transactions WHERE id = NEW.payment_transaction_id)
      THEN RAISE(ABORT, 'ERR_REFUND_EXCEEDS_PAYMENT: refund amount exceeds original payment amount')
    WHEN NEW.status IN ('pending', 'succeeded') AND (
      (
        SELECT COALESCE(SUM(r.amount_fen), 0)
        FROM refunds r
        WHERE r.payment_transaction_id = NEW.payment_transaction_id
          AND r.status IN ('pending', 'succeeded')
      ) + NEW.amount_fen > (
        SELECT amount_fen FROM payment_transactions WHERE id = NEW.payment_transaction_id
      )
    ) THEN RAISE(ABORT, 'ERR_REFUND_CUMULATIVE_EXCEEDS_PAYMENT: cumulative refund exceeds original payment amount')
  END;
END;

CREATE TRIGGER trg_refunds_integrity_update
BEFORE UPDATE ON refunds
BEGIN
  SELECT CASE
    WHEN OLD.status = 'succeeded' AND NEW.status != 'succeeded'
      THEN RAISE(ABORT, 'ERR_REFUND_SUCCEEDED_IMMUTABLE: succeeded refund cannot revert status to release quota')
    WHEN OLD.status = 'succeeded' AND (
      NEW.id != OLD.id
      OR NEW.organization_id != OLD.organization_id
      OR NEW.store_id != OLD.store_id
      OR NEW.order_id IS NOT OLD.order_id
      OR NEW.payment_transaction_id != OLD.payment_transaction_id
      OR NEW.refund_no != OLD.refund_no
      OR NEW.amount_fen != OLD.amount_fen
      OR NEW.is_simulated != OLD.is_simulated
      OR NEW.business_date != OLD.business_date
      OR NEW.created_at != OLD.created_at
    ) THEN RAISE(ABORT, 'ERR_REFUND_SUCCEEDED_IMMUTABLE: succeeded refund amount, ownership or source cannot be modified')
    WHEN (SELECT status FROM payment_transactions WHERE id = NEW.payment_transaction_id) != 'succeeded'
      THEN RAISE(ABORT, 'ERR_REFUND_TX_NOT_SUCCEEDED: can only refund a succeeded payment_transaction')
    WHEN (
      SELECT pi.biz_type
      FROM payment_transactions pt
      JOIN payment_intents pi ON pi.id = pt.payment_intent_id
      WHERE pt.id = NEW.payment_transaction_id
    ) = 'retail_order' AND (
      NEW.order_id IS NULL OR NEW.order_id != (
        SELECT pi.order_id
        FROM payment_transactions pt
        JOIN payment_intents pi ON pi.id = pt.payment_intent_id
        WHERE pt.id = NEW.payment_transaction_id
      )
    ) THEN RAISE(ABORT, 'ERR_REFUND_ORDER_MISMATCH: retail refund must reference the exact original order_id')
    WHEN (
      SELECT pi.biz_type
      FROM payment_transactions pt
      JOIN payment_intents pi ON pi.id = pt.payment_intent_id
      WHERE pt.id = NEW.payment_transaction_id
    ) != 'retail_order' AND NEW.order_id IS NOT NULL
      THEN RAISE(ABORT, 'ERR_REFUND_UNEXPECTED_ORDER: non-retail refund must not reference an order_id')
    WHEN NEW.amount_fen > (SELECT amount_fen FROM payment_transactions WHERE id = NEW.payment_transaction_id)
      THEN RAISE(ABORT, 'ERR_REFUND_EXCEEDS_PAYMENT: refund amount exceeds original payment amount')
    WHEN NEW.status IN ('pending', 'succeeded') AND (
      (
        SELECT COALESCE(SUM(r.amount_fen), 0)
        FROM refunds r
        WHERE r.payment_transaction_id = NEW.payment_transaction_id
          AND r.status IN ('pending', 'succeeded')
          AND r.id != OLD.id
      ) + NEW.amount_fen > (
        SELECT amount_fen FROM payment_transactions WHERE id = NEW.payment_transaction_id
      )
    ) THEN RAISE(ABORT, 'ERR_REFUND_CUMULATIVE_EXCEEDS_PAYMENT: cumulative refund exceeds original payment amount')
  END;
END;

CREATE TRIGGER trg_refunds_no_delete_succeeded
BEFORE DELETE ON refunds
WHEN OLD.status = 'succeeded'
BEGIN
  SELECT RAISE(ABORT, 'ERR_REFUND_SUCCEEDED_IMMUTABLE: succeeded refund cannot be deleted or replaced');
END;

-- 账本流水只追加、禁止修改与普通删除（冲销走新记录；启用 recursive_triggers 后同步拦截 INSERT OR REPLACE）
CREATE TRIGGER trg_ledger_entries_no_update
BEFORE UPDATE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ERR_LEDGER_IMMUTABLE: ledger_entries is append-only and cannot be updated');
END;

CREATE TRIGGER trg_ledger_entries_no_delete
BEFORE DELETE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ERR_LEDGER_DELETE_FORBIDDEN: ledger_entries cannot be deleted; append a reversal entry instead');
END;

-- 结算批次状态机：必须先以 draft 创建，挂齐明细勾稽后方可流转为正式状态；正式批次禁退回草稿/篡改金额/删除替换
CREATE TRIGGER trg_settlement_batches_insert_must_be_draft
BEFORE INSERT ON settlement_batches
WHEN NEW.status != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_MUST_START_DRAFT: settlement batch must be created in draft status before adding items and finalizing');
END;

-- 结算批次状态机 + 金额与明细勾稽（单触发器按确定顺序校验：状态流转 → 禁含明细作废 → 非草稿不可篡改 → 正式状态净额勾稽 → 正式状态非空明细）
-- 方案 A：禁止已归集流水的正式结算批次（含 pending_payout 等）或仍挂明细的草稿批次直接作废（void）；完整冲正机制留待后续批次实现。
CREATE TRIGGER trg_settlement_batches_reconcile_update
BEFORE UPDATE ON settlement_batches
BEGIN
  SELECT CASE
    WHEN OLD.status = 'draft' AND NEW.status NOT IN ('draft', 'pending_payout', 'carry_forward', 'void')
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_STATUS_TRANSITION_INVALID: draft settlement batch may only transition to pending_payout, carry_forward or void')
    WHEN OLD.status = 'pending_payout' AND NEW.status NOT IN ('pending_payout', 'transferred', 'settled')
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_STATUS_TRANSITION_INVALID: pending_payout settlement batch may only transition to transferred or settled; formal batch cannot be voided directly')
    WHEN OLD.status = 'transferred' AND NEW.status NOT IN ('transferred', 'settled')
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_STATUS_TRANSITION_INVALID: transferred settlement batch may only transition to settled')
    WHEN OLD.status IN ('settled', 'carry_forward', 'void') AND NEW.status != OLD.status
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_STATUS_TRANSITION_INVALID: terminal settlement batch status cannot be changed')
    WHEN NEW.status = 'void' AND EXISTS (
      SELECT 1 FROM settlement_items
      WHERE settlement_batch_id = NEW.id
    ) THEN RAISE(ABORT, 'ERR_SETTLEMENT_VOID_HAS_ITEMS: cannot void settlement batch that still contains settlement_items')
    WHEN OLD.status != 'draft' AND (
      NEW.id != OLD.id
      OR NEW.organization_id != OLD.organization_id
      OR NEW.store_id != OLD.store_id
      OR NEW.batch_no != OLD.batch_no
      OR NEW.settlement_date != OLD.settlement_date
      OR NEW.period_start_date != OLD.period_start_date
      OR NEW.period_end_date != OLD.period_end_date
      OR NEW.gross_fen != OLD.gross_fen
      OR NEW.refund_fen != OLD.refund_fen
      OR NEW.fee_fen != OLD.fee_fen
      OR NEW.net_fen != OLD.net_fen
      OR NEW.is_simulated != OLD.is_simulated
      OR NEW.created_at != OLD.created_at
    ) THEN RAISE(ABORT, 'ERR_SETTLEMENT_BATCH_IMMUTABLE: non-draft settlement batch amounts and identity cannot be modified')
    WHEN NEW.status IN ('pending_payout', 'transferred', 'settled', 'carry_forward') AND (
      SELECT COALESCE(SUM(amount_fen), 0)
      FROM settlement_items
      WHERE settlement_batch_id = NEW.id
    ) != NEW.net_fen
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_NET_MISMATCH: settlement_batches.net_fen must equal sum of settlement_items')
    WHEN NEW.status IN ('pending_payout', 'transferred', 'settled', 'carry_forward') AND (
      SELECT COUNT(*)
      FROM settlement_items
      WHERE settlement_batch_id = NEW.id
    ) = 0
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_ITEMS_REQUIRED: formal settlement batch must contain at least one settlement_item')
  END;
END;

CREATE TRIGGER trg_settlement_batches_no_delete_non_draft
BEFORE DELETE ON settlement_batches
WHEN OLD.status != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_BATCH_IMMUTABLE: non-draft settlement batch cannot be deleted or replaced');
END;

-- 正式/非草稿批次严禁追加、修改、删除或替换结算明细
CREATE TRIGGER trg_settlement_items_no_insert_non_draft
BEFORE INSERT ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = NEW.settlement_batch_id) != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_BATCH_NOT_DRAFT: cannot add items to a non-draft settlement batch');
END;

CREATE TRIGGER trg_settlement_items_no_update_non_draft
BEFORE UPDATE ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = OLD.settlement_batch_id) != 'draft'
  OR (SELECT status FROM settlement_batches WHERE id = NEW.settlement_batch_id) != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_ITEMS_IMMUTABLE: cannot update items of a non-draft settlement batch');
END;

CREATE TRIGGER trg_settlement_items_no_delete_non_draft
BEFORE DELETE ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = OLD.settlement_batch_id) != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_ITEMS_IMMUTABLE: cannot delete or replace items of a non-draft settlement batch');
END;

CREATE INDEX idx_payment_intents_store_status ON payment_intents (store_id, status);
CREATE INDEX idx_payment_transactions_store_date ON payment_transactions (store_id, business_date);
CREATE INDEX idx_refunds_store_date ON refunds (store_id, business_date);
CREATE INDEX idx_refunds_tx ON refunds (payment_transaction_id, status);
CREATE INDEX idx_ledger_entries_store_date ON ledger_entries (store_id, business_date, account_type);
CREATE INDEX idx_ledger_entries_source ON ledger_entries (source_type, source_id);
CREATE INDEX idx_settlement_batches_store_date ON settlement_batches (store_id, settlement_date);
CREATE INDEX idx_settlement_items_batch ON settlement_items (settlement_batch_id);
