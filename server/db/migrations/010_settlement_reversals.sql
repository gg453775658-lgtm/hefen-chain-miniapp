-- 010: XW-506A-02 正式模拟结算批次的独立、不可变逆向子账。
-- 原正式批次/明细/账本仍保留；每个原批最多一笔反向事件，不新增可自动归集的零售流水。

CREATE TABLE settlement_reversals (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  original_batch_id TEXT NOT NULL UNIQUE,
  delta_fen INTEGER NOT NULL CHECK (delta_fen BETWEEN -9007199254740991 AND 9007199254740991),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason_code TEXT NOT NULL CHECK (reason_code IN ('RECONCILIATION_ERROR', 'OPERATION_ERROR', 'DUPLICATE_SIMULATION')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated = 1),
  created_at TEXT NOT NULL CHECK (
    length(created_at) = 24
    AND substr(created_at, 11, 1) = 'T'
    AND substr(created_at, 24, 1) = 'Z'
    AND date(created_at, '+8 hours') IS NOT NULL
    AND date(created_at, '+8 hours') = business_date
  ),
  FOREIGN KEY (original_batch_id, store_id, organization_id)
    REFERENCES settlement_batches(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_settlement_reversals_store_date ON settlement_reversals (organization_id, store_id, business_date);

-- 在 BEFORE INSERT 检查冲突，避免 INSERT OR REPLACE 将既有逆向事实替换。
CREATE TRIGGER trg_settlement_reversals_validate_insert
BEFORE INSERT ON settlement_reversals
BEGIN
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM settlement_reversals r WHERE r.id = NEW.id OR r.original_batch_id = NEW.original_batch_id)
      THEN RAISE(ABORT, 'ERR_SETTLEMENT_ALREADY_REVERSED')
    WHEN NOT EXISTS (
      SELECT 1 FROM settlement_batches b
      WHERE b.id = NEW.original_batch_id
        AND b.store_id = NEW.store_id AND b.organization_id = NEW.organization_id
        AND b.status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')
        AND b.is_simulated = 1 AND b.settlement_date <= NEW.business_date
        AND NEW.delta_fen = -b.net_fen
        AND EXISTS (SELECT 1 FROM settlement_items i WHERE i.settlement_batch_id = b.id)
        AND (SELECT SUM(i.amount_fen) FROM settlement_items i WHERE i.settlement_batch_id = b.id) = b.net_fen
        AND NOT EXISTS (
          SELECT 1 FROM settlement_items i
          LEFT JOIN ledger_entries l ON l.id = i.ledger_entry_id
          WHERE i.settlement_batch_id = b.id
            AND (l.id IS NULL OR l.is_simulated != 1 OR l.organization_id != b.organization_id
              OR l.store_id != b.store_id OR l.amount_fen != i.amount_fen)
        )
    ) THEN RAISE(ABORT, 'ERR_SETTLEMENT_REVERSAL_SOURCE_INVALID')
    WHEN NOT EXISTS (
      SELECT 1 FROM users u
       WHERE u.id = NEW.actor_user_id AND u.organization_id = NEW.organization_id
         AND u.status = 'active' AND u.user_type = 'staff'
    ) THEN RAISE(ABORT, 'ERR_SETTLEMENT_REVERSAL_ACTOR_INVALID')
  END;
END;

CREATE TRIGGER trg_settlement_reversals_no_update
BEFORE UPDATE ON settlement_reversals
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_REVERSAL_IMMUTABLE');
END;

CREATE TRIGGER trg_settlement_reversals_no_delete
BEFORE DELETE ON settlement_reversals
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_REVERSAL_IMMUTABLE');
END;

CREATE TRIGGER trg_settlement_reversed_batch_no_update
BEFORE UPDATE ON settlement_batches
WHEN EXISTS (SELECT 1 FROM settlement_reversals r WHERE r.original_batch_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'ERR_REVERSED_SETTLEMENT_BATCH_IMMUTABLE');
END;

CREATE TRIGGER trg_settlement_reversed_batch_no_delete
BEFORE DELETE ON settlement_batches
WHEN EXISTS (SELECT 1 FROM settlement_reversals r WHERE r.original_batch_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'ERR_REVERSED_SETTLEMENT_BATCH_IMMUTABLE');
END;

-- 不改变员工离职/停用权限；但已存在的历史逆向归属不能因改组织而漂移。
CREATE TRIGGER trg_settlement_reversal_actor_org_immutable
BEFORE UPDATE OF organization_id ON users
WHEN NEW.organization_id != OLD.organization_id
  AND EXISTS (SELECT 1 FROM settlement_reversals r WHERE r.actor_user_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_REVERSAL_ACTOR_ORG_IMMUTABLE');
END;
