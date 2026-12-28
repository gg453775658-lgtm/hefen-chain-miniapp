-- 004: 零售订单、订单明细与订单事件流水（含组合外键防串店与取餐号唯一约束）

CREATE TABLE orders (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_no TEXT NOT NULL UNIQUE CHECK (length(order_no) >= 1),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  pickup_no TEXT CHECK (pickup_no IS NULL OR length(pickup_no) >= 1),
  channel TEXT NOT NULL CHECK (channel IN ('mini', 'pos', 'delivery')),
  dining_mode TEXT NOT NULL CHECK (dining_mode IN ('dine_in', 'takeaway', 'delivery')),
  customer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'preparing', 'ready', 'completed', 'cancelled', 'expired', 'refunded')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('unpaid', 'paid', 'refunded', 'partial_refunded')),
  subtotal_fen INTEGER NOT NULL CHECK (subtotal_fen >= 0),
  discount_fen INTEGER NOT NULL DEFAULT 0 CHECK (discount_fen >= 0),
  total_fen INTEGER NOT NULL CHECK (total_fen >= 0),
  paid_fen INTEGER NOT NULL DEFAULT 0 CHECK (paid_fen >= 0),
  refunded_fen INTEGER NOT NULL DEFAULT 0 CHECK (refunded_fen >= 0 AND refunded_fen <= paid_fen),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  ext_json TEXT NOT NULL DEFAULT '{}',
  paid_at TEXT,
  cancelled_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, organization_id),
  UNIQUE (store_id, business_date, pickup_no)
) STRICT;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_id TEXT REFERENCES product_variants(id) ON DELETE RESTRICT,
  product_name_snapshot TEXT NOT NULL CHECK (length(product_name_snapshot) >= 1),
  variant_name_snapshot TEXT NOT NULL DEFAULT '',
  unit_price_fen INTEGER NOT NULL CHECK (unit_price_fen >= 0),
  qty INTEGER NOT NULL CHECK (qty >= 1),
  line_total_fen INTEGER NOT NULL CHECK (line_total_fen >= 0),
  options_snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT,
  UNIQUE (order_id, line_no)
) STRICT;

CREATE TABLE order_events (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (length(event_type) >= 1),
  from_status TEXT,
  to_status TEXT,
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (order_id, store_id) REFERENCES orders(id, store_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_orders_store_date_status ON orders (store_id, business_date, status);
CREATE INDEX idx_orders_customer ON orders (customer_user_id, created_at);
CREATE INDEX idx_order_items_order ON order_items (order_id);
CREATE INDEX idx_order_events_order_created ON order_events (order_id, created_at);
