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
    WHEN NEW.biz_type = 'retail_order' AND NEW.amount_fen > (
      SELECT total_fen FROM orders WHERE id = NEW.order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_ORDER: payment intent exceeds order total_fen')
    WHEN NEW.biz_type = 'purchase_order' AND NEW.amount_fen > (
      SELECT total_fen FROM purchase_orders WHERE id = NEW.purchase_order_id
    ) THEN RAISE(ABORT, 'ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_PO: payment intent exceeds purchase_order total_fen')
  END;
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

CREATE TRIGGER trg_payment_transactions_match_intent_update
BEFORE UPDATE ON payment_transactions
BEGIN
  SELECT CASE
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

-- 账本流水只追加、禁止修改与普通删除（冲销走新记录）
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

-- 结算批次净额与明细合计勾稽（正式状态更新时强制校验）
CREATE TRIGGER trg_settlement_batches_reconcile_update
BEFORE UPDATE ON settlement_batches
WHEN NEW.status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')
BEGIN
  SELECT CASE
    WHEN (
      SELECT COALESCE(SUM(amount_fen), 0)
      FROM settlement_items
      WHERE settlement_batch_id = NEW.id
    ) != NEW.net_fen
    THEN RAISE(ABORT, 'ERR_SETTLEMENT_NET_MISMATCH: settlement_batches.net_fen must equal sum of settlement_items')
  END;
END;

CREATE TRIGGER trg_settlement_items_no_insert_finalized
BEFORE INSERT ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = NEW.settlement_batch_id) IN ('transferred', 'settled', 'void')
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_BATCH_FINALIZED: cannot add items to a finalized or void settlement batch');
END;

CREATE TRIGGER trg_settlement_items_no_update_non_draft
BEFORE UPDATE ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = OLD.settlement_batch_id) != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_ITEMS_IMMUTABLE: cannot update items of a non-draft settlement batch');
END;

CREATE TRIGGER trg_settlement_items_no_delete_non_draft
BEFORE DELETE ON settlement_items
WHEN (SELECT status FROM settlement_batches WHERE id = OLD.settlement_batch_id) != 'draft'
BEGIN
  SELECT RAISE(ABORT, 'ERR_SETTLEMENT_ITEMS_IMMUTABLE: cannot delete items of a non-draft settlement batch');
END;

CREATE INDEX idx_payment_intents_store_status ON payment_intents (store_id, status);
CREATE INDEX idx_payment_transactions_store_date ON payment_transactions (store_id, business_date);
CREATE INDEX idx_refunds_store_date ON refunds (store_id, business_date);
CREATE INDEX idx_refunds_tx ON refunds (payment_transaction_id, status);
CREATE INDEX idx_ledger_entries_store_date ON ledger_entries (store_id, business_date, account_type);
CREATE INDEX idx_ledger_entries_source ON ledger_entries (source_type, source_id);
CREATE INDEX idx_settlement_batches_store_date ON settlement_batches (store_id, settlement_date);
CREATE INDEX idx_settlement_items_batch ON settlement_items (settlement_batch_id);
