-- 002: 用户、外部身份、RBAC 角色权限、范围授权与持久化会话

CREATE TABLE users (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  username TEXT UNIQUE CHECK (username IS NULL OR length(username) >= 1),
  display_name TEXT NOT NULL CHECK (length(display_name) >= 1),
  user_type TEXT NOT NULL CHECK (user_type IN ('staff', 'customer', 'courier', 'auditor', 'system')),
  password_hash TEXT,
  password_algo TEXT CHECK (password_algo IS NULL OR password_algo IN ('scrypt', 'argon2id')),
  mfa_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mfa_enabled IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'locked')),
  last_login_at TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20)
) STRICT;

CREATE TABLE user_identities (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('wechat_miniapp', 'wechat_open', 'local_password', 'invite_bind')),
  app_id TEXT NOT NULL CHECK (length(app_id) >= 1),
  subject TEXT NOT NULL CHECK (length(subject) >= 1),
  union_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  UNIQUE (provider, app_id, subject)
) STRICT;

CREATE TABLE roles (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  code TEXT NOT NULL UNIQUE CHECK (length(code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  scope_level TEXT NOT NULL CHECK (scope_level IN ('global', 'organization', 'store')),
  description TEXT NOT NULL DEFAULT '',
  is_system INTEGER NOT NULL DEFAULT 1 CHECK (is_system IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20)
) STRICT;

CREATE TABLE permissions (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  code TEXT NOT NULL UNIQUE CHECK (length(code) >= 1),
  resource TEXT NOT NULL CHECK (length(resource) >= 1),
  action TEXT NOT NULL CHECK (length(action) >= 1),
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20)
) STRICT;

CREATE TABLE role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  PRIMARY KEY (role_id, permission_id)
) STRICT;

CREATE TABLE user_role_scopes (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  granted_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  granted_at TEXT NOT NULL CHECK (length(granted_at) >= 20),
  revoked_at TEXT,
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (user_id, role_id, organization_id, store_id)
) STRICT;

CREATE UNIQUE INDEX idx_user_role_scopes_org_unique
  ON user_role_scopes (user_id, role_id, organization_id)
  WHERE store_id IS NULL;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64),
  session_type TEXT NOT NULL CHECK (session_type IN ('staff', 'customer', 'courier', 'auditor')),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  active_store_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  idle_expires_at TEXT NOT NULL CHECK (length(idle_expires_at) >= 20),
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  revoked_at TEXT,
  revoke_reason TEXT,
  client_meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  last_seen_at TEXT NOT NULL CHECK (length(last_seen_at) >= 20),
  FOREIGN KEY (active_store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_users_org_type ON users (organization_id, user_type);
CREATE INDEX idx_user_identities_user_id ON user_identities (user_id);
CREATE INDEX idx_user_role_scopes_user_status ON user_role_scopes (user_id, status);
CREATE INDEX idx_user_role_scopes_store ON user_role_scopes (store_id, status);
CREATE INDEX idx_sessions_user_status ON sessions (user_id, status);
CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);
