-- 006: 采购单、审批、发运、分阶段签收与五类差异闭环（含组合外键防串店、阶段匹配发运与金额上限约束）

CREATE TABLE purchase_orders (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  po_no TEXT NOT NULL UNIQUE CHECK (length(po_no) >= 1),
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  delivery_date TEXT NOT NULL CHECK (delivery_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid', 'refunded', 'partial_offset')),
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN (
    'pending',
    'preparing',
    'in_transit',
    'arrived',
    'received',
    'received_with_issue',
    'reship_pending',
    'cancelled'
  )),
  total_fen INTEGER NOT NULL CHECK (total_fen >= 0 AND total_fen <= 9007199254740991),
  paid_fen INTEGER NOT NULL DEFAULT 0 CHECK (paid_fen >= 0 AND paid_fen <= total_fen),
  offset_fen INTEGER NOT NULL DEFAULT 0 CHECK (offset_fen >= 0 AND offset_fen <= total_fen),
  is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (id, store_id),
  UNIQUE (id, store_id, organization_id)
) STRICT;

CREATE TABLE purchase_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  supply_code TEXT NOT NULL CHECK (length(supply_code) >= 1),
  ingredient_id TEXT REFERENCES ingredients(id) ON DELETE RESTRICT,
  name_snapshot TEXT NOT NULL CHECK (length(name_snapshot) >= 1),
  unit_snapshot TEXT NOT NULL CHECK (length(unit_snapshot) >= 1),
  unit_price_fen INTEGER NOT NULL CHECK (unit_price_fen >= 0 AND unit_price_fen <= 9007199254740991),
  ordered_qty INTEGER NOT NULL CHECK (ordered_qty >= 1 AND ordered_qty <= 9007199254740991),
  received_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_qty >= 0 AND received_qty <= ordered_qty),
  line_total_fen INTEGER NOT NULL CHECK (
    line_total_fen >= 0
    AND line_total_fen <= 9007199254740991
    AND line_total_fen = unit_price_fen * ordered_qty
  ),
  shelf_life_days INTEGER CHECK (shelf_life_days IS NULL OR (shelf_life_days >= 1 AND shelf_life_days <= 36500)),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT,
  UNIQUE (purchase_order_id, line_no),
  UNIQUE (id, purchase_order_id, store_id)
) STRICT;

CREATE TABLE purchase_approvals (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  approver_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL DEFAULT '',
  decided_at TEXT NOT NULL CHECK (length(decided_at) >= 20),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE shipments (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('initial', 'reship')),
  shipment_no TEXT NOT NULL UNIQUE CHECK (length(shipment_no) >= 1),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'dispatched', 'in_transit', 'arrived', 'delivered', 'cancelled')),
  planned_start_at TEXT,
  planned_end_at TEXT,
  dispatched_at TEXT,
  arrived_at TEXT,
  courier_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  route_snapshot_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT,
  UNIQUE (purchase_order_id, stage),
  UNIQUE (id, purchase_order_id, store_id),
  UNIQUE (id, purchase_order_id, store_id, stage)
) STRICT;

CREATE TABLE purchase_receipts (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('initial', 'reship')),
  status TEXT NOT NULL CHECK (status IN ('received', 'received_with_issue')),
  received_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  business_date TEXT NOT NULL CHECK (business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL CHECK (length(received_at) >= 20),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (shipment_id, purchase_order_id, store_id, stage) REFERENCES shipments(id, purchase_order_id, store_id, stage) ON DELETE RESTRICT,
  UNIQUE (purchase_order_id, stage),
  UNIQUE (id, purchase_order_id, store_id)
) STRICT;

CREATE TABLE receipt_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  receipt_id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  purchase_item_id TEXT NOT NULL,
  expected_qty INTEGER NOT NULL CHECK (expected_qty >= 0 AND expected_qty <= 9007199254740991),
  received_qty INTEGER NOT NULL CHECK (received_qty >= 0 AND received_qty <= 9007199254740991),
  damaged_qty INTEGER NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0 AND damaged_qty <= 9007199254740991),
  shortage_qty INTEGER NOT NULL DEFAULT 0 CHECK (shortage_qty >= 0 AND shortage_qty <= 9007199254740991),
  batch_no TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (receipt_id, purchase_order_id, store_id) REFERENCES purchase_receipts(id, purchase_order_id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_item_id, purchase_order_id, store_id) REFERENCES purchase_items(id, purchase_order_id, store_id) ON DELETE RESTRICT,
  UNIQUE (receipt_id, purchase_item_id)
) STRICT;

CREATE TABLE purchase_discrepancies (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  purchase_order_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  discrepancy_type TEXT NOT NULL CHECK (discrepancy_type IN ('shortage', 'damaged', 'mixed')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending',
    'offset_confirmed',
    'reship_pending',
    'reship_received',
    'closed_no_offset'
  )),
  discrepancy_fen INTEGER NOT NULL CHECK (discrepancy_fen >= 0 AND discrepancy_fen <= 9007199254740991),
  refund_fen INTEGER NOT NULL DEFAULT 0 CHECK (refund_fen >= 0 AND refund_fen <= discrepancy_fen),
  items_snapshot_json TEXT NOT NULL DEFAULT '[]',
  resolution_note TEXT NOT NULL DEFAULT '',
  resolved_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  resolved_at TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (purchase_order_id, store_id) REFERENCES purchase_orders(id, store_id) ON DELETE RESTRICT,
  FOREIGN KEY (receipt_id, purchase_order_id, store_id) REFERENCES purchase_receipts(id, purchase_order_id, store_id) ON DELETE RESTRICT,
  UNIQUE (purchase_order_id, receipt_id),
  UNIQUE (id, store_id)
) STRICT;

CREATE TABLE discrepancy_events (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  discrepancy_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (length(event_type) >= 1),
  from_status TEXT,
  to_status TEXT,
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  note TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  FOREIGN KEY (discrepancy_id, store_id) REFERENCES purchase_discrepancies(id, store_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER trg_purchase_items_total_cap_insert
BEFORE INSERT ON purchase_items
BEGIN
  SELECT CASE
    WHEN (
      SELECT COALESCE(SUM(line_total_fen), 0)
      FROM purchase_items
      WHERE purchase_order_id = NEW.purchase_order_id
    ) + NEW.line_total_fen > (
      SELECT total_fen FROM purchase_orders WHERE id = NEW.purchase_order_id
    )
    THEN RAISE(ABORT, 'ERR_PURCHASE_ITEMS_EXCEED_TOTAL: sum of purchase_items exceeds purchase_orders.total_fen')
  END;
END;

CREATE TRIGGER trg_purchase_items_total_cap_update
BEFORE UPDATE ON purchase_items
BEGIN
  SELECT CASE
    WHEN (
      SELECT COALESCE(SUM(line_total_fen), 0)
      FROM purchase_items
      WHERE purchase_order_id = NEW.purchase_order_id AND id != OLD.id
    ) + NEW.line_total_fen > (
      SELECT total_fen FROM purchase_orders WHERE id = NEW.purchase_order_id
    )
    THEN RAISE(ABORT, 'ERR_PURCHASE_ITEMS_EXCEED_TOTAL: sum of purchase_items exceeds purchase_orders.total_fen')
  END;
END;

CREATE INDEX idx_purchase_orders_store_date ON purchase_orders (store_id, business_date);
CREATE INDEX idx_purchase_orders_approval_status ON purchase_orders (approval_status, delivery_status);
CREATE INDEX idx_purchase_approvals_po ON purchase_approvals (purchase_order_id, decided_at);
CREATE INDEX idx_shipments_po_stage ON shipments (purchase_order_id, stage);
CREATE INDEX idx_purchase_receipts_store_date ON purchase_receipts (store_id, business_date);
CREATE INDEX idx_purchase_discrepancies_store_status ON purchase_discrepancies (store_id, status);
CREATE INDEX idx_discrepancy_events_discrepancy ON discrepancy_events (discrepancy_id, created_at);
