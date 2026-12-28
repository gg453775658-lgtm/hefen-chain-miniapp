-- 001: 组织主体与门店表（PostgreSQL 兼容设计 + SQLite STRICT）

CREATE TABLE organizations (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  code TEXT NOT NULL UNIQUE CHECK (length(code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  org_type TEXT NOT NULL CHECK (org_type IN ('headquarters', 'direct_entity', 'franchisee')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20)
) STRICT;

CREATE TABLE stores (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  code TEXT NOT NULL UNIQUE CHECK (length(code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  store_type TEXT NOT NULL CHECK (store_type IN ('direct', 'franchise', 'central_kitchen')),
  address TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai' CHECK (length(timezone) >= 1),
  is_open INTEGER NOT NULL DEFAULT 1 CHECK (is_open IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'closed')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  UNIQUE (id, organization_id)
) STRICT;

CREATE INDEX idx_stores_organization_id ON stores (organization_id);
CREATE INDEX idx_stores_status ON stores (status);
