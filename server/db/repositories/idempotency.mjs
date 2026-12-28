import { createHash, randomUUID } from 'node:crypto';
import { withTransaction } from '../transaction.mjs';

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export class IdempotencyConflictError extends Error {
  constructor(message, code = 'ERR_IDEMPOTENCY_CONFLICT', details = {}) {
    super(message);
    this.name = 'IdempotencyConflictError';
    this.status = 409;
    this.code = code;
    this.details = details;
  }
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) {
      out[key] = canonicalize(v);
    }
  }
  return out;
}

export function computeRequestHash(payload) {
  const serialized = JSON.stringify(canonicalize(payload ?? null));
  return createHash('sha256').update(serialized).digest('hex');
}

function parseJsonSafe(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    status: row.status,
    responseStatus: row.response_status,
    responseBody: parseJsonSafe(row.response_body_json, null),
    organizationId: row.organization_id,
    storeId: row.store_id,
    actorUserId: row.actor_user_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createIdempotencyRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createIdempotencyRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    getKey(scope, idempotencyKey) {
      return mapRecord(
        db.get(
          'SELECT * FROM idempotency_keys WHERE scope = ? AND idempotency_key = ?',
          [scope, idempotencyKey]
        )
      );
    },

    /**
     * 语义：
     * - 首次出现：落库为 in_progress 并返回 { outcome: 'claimed', record }
     * - 同键同参且已完成：返回 { outcome: 'replay', responseStatus, responseBody, record }
     * - 同键同参且进行中：抛出 409 ERR_IDEMPOTENCY_IN_PROGRESS
     * - 同键异参（request_hash 不一致）：抛出 409 ERR_IDEMPOTENCY_CONFLICT
     */
    claimOrReplay(input, now = new Date()) {
      const {
        scope,
        idempotencyKey,
        payload,
        requestHash: explicitHash,
        organizationId = null,
        storeId = null,
        actorUserId = null,
        ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
        retryFailed = false,
      } = input;

      if (typeof scope !== 'string' || scope.trim().length === 0) {
        throw new TypeError('scope 不能为空');
      }
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
        throw new TypeError('idempotencyKey 不能为空');
      }

      const requestHash = explicitHash || computeRequestHash(payload);
      const ts = now.toISOString();
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

      return withTransaction(db, tx => {
        const existingRow = tx.get(
          'SELECT * FROM idempotency_keys WHERE scope = ? AND idempotency_key = ?',
          [scope, idempotencyKey]
        );

        if (existingRow) {
          const existing = mapRecord(existingRow);
          if (existing.requestHash !== requestHash) {
            throw new IdempotencyConflictError(
              `幂等键 ${scope}:${idempotencyKey} 已被不同请求参数占用`,
              'ERR_IDEMPOTENCY_CONFLICT',
              { scope, idempotencyKey }
            );
          }
          if (existing.status === 'completed') {
            return {
              outcome: 'replay',
              responseStatus: existing.responseStatus,
              responseBody: existing.responseBody,
              record: existing,
            };
          }
          if (existing.status === 'in_progress') {
            throw new IdempotencyConflictError(
              `幂等键 ${scope}:${idempotencyKey} 对应请求正在处理中，请稍后重试`,
              'ERR_IDEMPOTENCY_IN_PROGRESS',
              { scope, idempotencyKey }
            );
          }
          if (existing.status === 'failed') {
            if (retryFailed) {
              tx.run(
                `UPDATE idempotency_keys
                   SET status = 'in_progress', response_status = NULL, response_body_json = NULL,
                       expires_at = ?, updated_at = ?
                 WHERE id = ?`,
                [expiresAt, ts, existing.id]
              );
              return {
                outcome: 'claimed',
                record: this.getKey(scope, idempotencyKey),
              };
            }
            return {
              outcome: 'replay',
              responseStatus: existing.responseStatus,
              responseBody: existing.responseBody,
              record: existing,
            };
          }
        }

        const id = randomUUID();
        tx.run(
          `INSERT INTO idempotency_keys (
            id, scope, idempotency_key, request_hash, status, response_status, response_body_json,
            organization_id, store_id, actor_user_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'in_progress', NULL, NULL, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            scope,
            idempotencyKey,
            requestHash,
            organizationId,
            storeId,
            actorUserId,
            expiresAt,
            ts,
            ts,
          ]
        );

        return {
          outcome: 'claimed',
          record: this.getKey(scope, idempotencyKey),
        };
      });
    },

    complete(scope, idempotencyKey, { responseStatus = 200, responseBody = null }, now = new Date()) {
      const ts = now.toISOString();
      const res = db.run(
        `UPDATE idempotency_keys
           SET status = 'completed', response_status = ?, response_body_json = ?, updated_at = ?
         WHERE scope = ? AND idempotency_key = ?`,
        [responseStatus, JSON.stringify(responseBody), ts, scope, idempotencyKey]
      );
      return res.changes > 0 ? this.getKey(scope, idempotencyKey) : null;
    },

    fail(scope, idempotencyKey, { responseStatus = 500, responseBody = null }, now = new Date()) {
      const ts = now.toISOString();
      const res = db.run(
        `UPDATE idempotency_keys
           SET status = 'failed', response_status = ?, response_body_json = ?, updated_at = ?
         WHERE scope = ? AND idempotency_key = ?`,
        [responseStatus, JSON.stringify(responseBody), ts, scope, idempotencyKey]
      );
      return res.changes > 0 ? this.getKey(scope, idempotencyKey) : null;
    },

    executeInTransaction(input, handler, now = new Date()) {
      return withTransaction(db, tx => {
        const claim = this.claimOrReplay(input, now);
        if (claim.outcome === 'replay') {
          return {
            replayed: true,
            responseStatus: claim.responseStatus,
            responseBody: claim.responseBody,
            record: claim.record,
          };
        }
        const result = handler(tx);
        const responseStatus = result?.responseStatus ?? 200;
        const responseBody = result?.responseBody !== undefined ? result.responseBody : result;
        const record = this.complete(
          input.scope,
          input.idempotencyKey,
          { responseStatus, responseBody },
          now
        );
        return {
          replayed: false,
          responseStatus,
          responseBody,
          record,
        };
      });
    },

    purgeExpired(now = new Date()) {
      const res = db.run('DELETE FROM idempotency_keys WHERE expires_at <= ?', [now.toISOString()]);
      return res.changes;
    },
  };
}
