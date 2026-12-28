-- 007: 支付意图、交易回执、退款、账本流水与 T+1 结算批次（防重复归集与防串店）

CREATE TABLE payment_intents (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_id TEXT,
  purchase_order_id TEXT,
  biz_type TEXT NOT NULL CHECK (biz_type IN ('retail_order', 'purchase_order', 'wallet_topup')),
  provider TEXT NOT NULL CHECK (provider IN ('simulated', 'wechat_pay', 'cash', 'store_wallet')),
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (currency = 'CNY'),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'processing', 'succeeded', 'failed', 'cancelled', 'expired')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  idempotency_key TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) >= 1),
  expires_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id)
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
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'reversed')),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  paid_at TEXT NOT NULL CHECK (length(paid_at) >= 20),
  raw_receipt_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (payment_intent_id, store_id) REFERENCES payment_intents(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id)
) STRICT;

CREATE TABLE refunds (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_id TEXT,
  payment_transaction_id TEXT NOT NULL,
  refund_no TEXT NOT NULL UNIQUE CHECK (length(refund_no) >= 1),
  amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  reason TEXT NOT NULL DEFAULT '',
  inventory_restored INTEGER NOT NULL DEFAULT 0 CHECK (inventory_restored IN (0, 1)),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  refunded_at TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (payment_transaction_id, store_id) REFERENCES payment_transactions(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT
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
  amount_fen INTEGER NOT NULL CHECK (amount_fen != 0),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  description TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (source_type, source_id, entry_type, line_no),
  UNIQUE (id, store_id, organization_id)
) STRICT;

CREATE TABLE settlement_batches (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  batch_no TEXT NOT NULL UNIQUE CHECK (length(batch_no) >= 1),
  settlement_date TEXT NOT NULL CHECK (settlement_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_start_date TEXT NOT NULL CHECK (period_start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_end_date TEXT NOT NULL CHECK (period_end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  gross_fen INTEGER NOT NULL DEFAULT 0 CHECK (gross_fen >= 0),
  refund_fen INTEGER NOT NULL DEFAULT 0 CHECK (refund_fen >= 0),
  fee_fen INTEGER NOT NULL DEFAULT 0 CHECK (fee_fen >= 0),
  net_fen INTEGER NOT NULL DEFAULT 0,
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

CREATE TABLE settlement_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  settlement_batch_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  ledger_entry_id TEXT NOT NULL UNIQUE,
  amount_fen INTEGER NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (settlement_batch_id, store_id, organization_id) REFERENCES settlement_batches(id, store_id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (ledger_entry_id, store_id, organization_id) REFERENCES ledger_entries(id, store_id, organization_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_payment_intents_store_status ON payment_intents (store_id, status);
CREATE INDEX idx_payment_transactions_store_date ON payment_transactions (store_id, business_date);
CREATE INDEX idx_refunds_store_date ON refunds (store_id, business_date);
CREATE INDEX idx_ledger_entries_store_date ON ledger_entries (store_id, business_date, account_type);
CREATE INDEX idx_settlement_batches_store_date ON settlement_batches (store_id, settlement_date);
CREATE INDEX idx_settlement_items_batch ON settlement_items (settlement_batch_id);
