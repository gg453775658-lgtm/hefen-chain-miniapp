-- 009: 登录限速状态与员工微信一次性邀请绑定表（批次E XW-502 安全地基）

CREATE TABLE login_attempts (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  attempt_key TEXT NOT NULL UNIQUE CHECK (length(attempt_key) >= 1),
  username_digest TEXT NOT NULL CHECK (length(username_digest) = 64),
  role_hint TEXT,
  client_ip TEXT,
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  window_started_at TEXT NOT NULL CHECK (length(window_started_at) >= 20),
  locked_until TEXT,
  last_failed_at TEXT,
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20)
) STRICT;

CREATE TABLE user_invites (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64),
  invite_type TEXT NOT NULL DEFAULT 'wechat_staff_bind' CHECK (invite_type IN ('wechat_staff_bind')),
  target_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'used', 'revoked', 'expired')),
  expires_at TEXT NOT NULL CHECK (length(expires_at) >= 20),
  used_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  used_at TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20)
) STRICT;

CREATE INDEX idx_login_attempts_locked_until ON login_attempts (locked_until);
CREATE INDEX idx_user_invites_status_expires ON user_invites (status, expires_at);
CREATE INDEX idx_user_invites_target_user ON user_invites (target_user_id, status);
