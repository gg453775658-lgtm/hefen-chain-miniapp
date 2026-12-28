-- 008: 统一幂等键表与数据库内审计日志表

CREATE TABLE idempotency_keys (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  scope TEXT NOT NULL CHECK (length(scope) >= 1),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) >= 1),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'failed')),
  response_status INTEGER CHECK (response_status IS NULL OR (response_status >= 100 AND response_status <= 599)),
  response_body_json TEXT,
  organization_id TEXT REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT,
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (scope, idempotency_key)
) STRICT;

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

CREATE INDEX idx_idempotency_keys_expires ON idempotency_keys (expires_at);
CREATE INDEX idx_idempotency_keys_scope_status ON idempotency_keys (scope, status);
CREATE INDEX idx_audit_logs_org_occurred ON audit_logs (organization_id, occurred_at);
CREATE INDEX idx_audit_logs_store_date ON audit_logs (store_id, business_date);
CREATE INDEX idx_audit_logs_action_target ON audit_logs (action, target_type, target_id);
CREATE INDEX idx_audit_logs_request_id ON audit_logs (request_id);
