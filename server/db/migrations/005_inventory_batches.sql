-- 005: 库存余额（三量）、订单预占、库存流水、批次与批次流水（含安全整数上限、原料匹配与来源枚举）

CREATE TABLE inventory_balances (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  ingredient_id TEXT NOT NULL,
  on_hand_qty INTEGER NOT NULL DEFAULT 0 CHECK (on_hand_qty >= 0 AND on_hand_qty <= 9007199254740991),
  reserved_qty INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0 AND reserved_qty <= on_hand_qty),
  available_qty INTEGER NOT NULL DEFAULT 0 CHECK (
    available_qty >= 0
    AND available_qty <= 9007199254740991
    AND available_qty = on_hand_qty - reserved_qty
  ),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (ingredient_id, organization_id) REFERENCES ingredients(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (store_id, ingredient_id),
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, ingredient_id)
) STRICT;

CREATE TABLE inventory_reservations (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  ingredient_id TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0 AND qty <= 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('active', 'consumed', 'released', 'expired')),
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  consumed_at TEXT,
  released_at TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (ingredient_id, organization_id) REFERENCES ingredients(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (order_id, ingredient_id)
) STRICT;

CREATE TABLE inventory_movements (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  ingredient_id TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'initial',
    'purchase_receipt',
    'reship_receipt',
    'order_deduct',
    'order_refund_return',
    'stocktake_adjust',
    'spoilage',
    'transfer_in',
    'transfer_out'
  )),
  qty_delta INTEGER NOT NULL CHECK (qty_delta != 0 AND qty_delta >= -9007199254740991 AND qty_delta <= 9007199254740991),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0 AND balance_after <= 9007199254740991),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'order',
    'refund',
    'purchase_receipt',
    'reship_receipt',
    'inventory_batch',
    'inventory_balance',
    'audit_log'
  )),
  source_id TEXT NOT NULL CHECK (length(source_id) >= 1),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (ingredient_id, organization_id) REFERENCES ingredients(id, organization_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE inventory_batches (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  ingredient_id TEXT NOT NULL,
  batch_no TEXT NOT NULL CHECK (length(batch_no) >= 1),
  source_type TEXT NOT NULL CHECK (source_type IN ('purchase_receipt', 'reship_receipt', 'initial', 'manual_adjust')),
  source_id TEXT NOT NULL CHECK (length(source_id) >= 1),
  initial_qty INTEGER NOT NULL CHECK (initial_qty > 0 AND initial_qty <= 9007199254740991),
  remaining_qty INTEGER NOT NULL CHECK (remaining_qty >= 0 AND remaining_qty <= initial_qty),
  produced_date TEXT NOT NULL CHECK (produced_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  expiry_date TEXT NOT NULL CHECK (expiry_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'depleted', 'expired', 'discarded')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (ingredient_id, organization_id) REFERENCES ingredients(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (store_id, batch_no),
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, ingredient_id),
  CHECK (expiry_date >= produced_date)
) STRICT;

CREATE TABLE batch_movements (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  batch_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('inbound', 'consume', 'refund_return', 'discard', 'adjust')),
  qty_delta INTEGER NOT NULL CHECK (qty_delta != 0 AND qty_delta >= -9007199254740991 AND qty_delta <= 9007199254740991),
  remaining_after INTEGER NOT NULL CHECK (remaining_after >= 0 AND remaining_after <= 9007199254740991),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'order',
    'refund',
    'purchase_receipt',
    'reship_receipt',
    'inventory_batch',
    'inventory_balance',
    'audit_log'
  )),
  source_id TEXT NOT NULL CHECK (length(source_id) >= 1),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (batch_id, store_id, ingredient_id) REFERENCES inventory_batches(id, store_id, ingredient_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_inventory_balances_store ON inventory_balances (store_id);
CREATE INDEX idx_inventory_reservations_store_status ON inventory_reservations (store_id, status, expires_at);
CREATE INDEX idx_inventory_movements_store_date ON inventory_movements (store_id, business_date);
CREATE INDEX idx_inventory_movements_source ON inventory_movements (source_type, source_id);
CREATE INDEX idx_inventory_batches_store_expiry ON inventory_batches (store_id, status, expiry_date);
CREATE INDEX idx_batch_movements_batch ON batch_movements (batch_id, created_at);
