import { randomUUID } from 'node:crypto';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapOrganization(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    orgType: row.org_type,
    status: row.status,
    metadata: parseJsonSafe(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapStore(row) {
  if (!row) return null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    code: row.code,
    name: row.name,
    storeType: row.store_type,
    address: row.address,
    timezone: row.timezone,
    isOpen: row.is_open === 1,
    status: row.status,
    metadata: parseJsonSafe(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createStoresRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createStoresRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    createOrganization(input, now = new Date()) {
      const id = input.id || randomUUID();
      const ts = nowIso(now);
      db.run(
        `INSERT INTO organizations (
          id, code, name, org_type, status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.code,
          input.name,
          input.orgType || 'headquarters',
          input.status || 'active',
          JSON.stringify(input.metadata || {}),
          ts,
          ts,
        ]
      );
      return this.getOrganizationById(id);
    },

    getOrganizationById(id) {
      return mapOrganization(
        db.get('SELECT * FROM organizations WHERE id = ?', [id])
      );
    },

    createStore(input, now = new Date()) {
      const id = input.id || randomUUID();
      const ts = nowIso(now);
      db.run(
        `INSERT INTO stores (
          id, organization_id, code, name, store_type, address, timezone, is_open, status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.organizationId,
          input.code,
          input.name,
          input.storeType || 'direct',
          input.address || '',
          input.timezone || 'Asia/Shanghai',
          input.isOpen === false ? 0 : 1,
          input.status || 'active',
          JSON.stringify(input.metadata || {}),
          ts,
          ts,
        ]
      );
      return this.getStoreById(id);
    },

    getStoreById(id) {
      return mapStore(db.get('SELECT * FROM stores WHERE id = ?', [id]));
    },

    getStoreByCode(code) {
      return mapStore(db.get('SELECT * FROM stores WHERE code = ?', [code]));
    },

    listStoresByOrganization(organizationId) {
      return db
        .all(
          'SELECT * FROM stores WHERE organization_id = ? ORDER BY created_at ASC, id ASC',
          [organizationId]
        )
        .map(mapStore);
    },

    updateStoreOpenStatus(storeId, isOpen, now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        'UPDATE stores SET is_open = ?, updated_at = ? WHERE id = ?',
        [isOpen ? 1 : 0, ts, storeId]
      );
      return res.changes > 0 ? this.getStoreById(storeId) : null;
    },

    deleteStore(storeId) {
      const res = db.run('DELETE FROM stores WHERE id = ?', [storeId]);
      return res.changes > 0;
    },
  };
}
