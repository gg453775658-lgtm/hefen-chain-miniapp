import { createHash, randomUUID } from 'node:crypto';
import {
  AsyncTransactionError,
  assertSyncCallback,
  isThenable,
  withTransaction,
} from '../transaction.mjs';

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * 幂等业务类型与保留策略映射表（显式枚举，不依赖易漏判的 scope 字符串正则）：
 * - 资金/交易相关业务类型强制使用 `retention_policy = 'permanent'` 永久保留；
 * - 仅显式声明的非资金业务类型允许使用 `retention_policy = 'ephemeral'`；
 * - 未声明 businessType 且不在已知非资金白名单内的任何作用域，一律默认按资金类 `permanent` 永久保留（fail-safe）。
 */
export const IDEMPOTENCY_BUSINESS_TYPES = Object.freeze({
  order: 'permanent',
  payment: 'permanent',
  refund: 'permanent',
  settlement: 'permanent',
  ledger: 'permanent',
  purchase: 'permanent',
  wallet: 'permanent',
  financial: 'permanent',
  store_ops: 'ephemeral',
  catalog_config: 'ephemeral',
  auth_session: 'ephemeral',
  non_financial: 'ephemeral',
});

/**
 * 已知路由/操作名到显式业务类型的精确映射表（无正则，按规范化小写精确匹配）。
 * 任何未登记的操作均不默认归入非资金可清理类。
 */
const SCOPE_BUSINESS_TYPE_REGISTRY = Object.freeze({
  'post:/api/orders': 'order',
  'order.create': 'order',
  'orders.create': 'order',
  'post:/api/orders/refund': 'refund',
  'order.refund': 'refund',
  'payment.refund': 'refund',
  'payments.refund': 'refund',
  'post:/api/refunds': 'refund',
  'refund.create': 'refund',
  'post:/api/payments': 'payment',
  'payment.create': 'payment',
  'payment.pay': 'payment',
  'post:/api/hq/settle': 'settlement',
  'hq.settle': 'settlement',
  'settlement.create': 'settlement',
  'settlement.payout': 'settlement',
  'post:/api/supply/orders': 'purchase',
  'purchase.create': 'purchase',
  'purchase.pay': 'purchase',
  'purchase.offset': 'purchase',
  'wallet.topup': 'wallet',
  'wallet.adjust': 'wallet',
  'ledger.append': 'ledger',
  'post:/api/store/status': 'store_ops',
  'store.status': 'store_ops',
  'store.status.change': 'store_ops',
  'post:/api/home-config': 'catalog_config',
  'catalog.config': 'catalog_config',
  'auth.login': 'auth_session',
  'auth.logout': 'auth_session',
});

export class IdempotencyConflictError extends Error {
  constructor(message, code = 'ERR_IDEMPOTENCY_CONFLICT', details = {}) {
    super(message);
    this.name = 'IdempotencyConflictError';
    this.status = 409;
    this.code = code;
    this.details = details;
  }
}

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} 不能为空`);
  }
  return value.trim();
}

function normalizeOptionalId(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} 若提供则必须为非空字符串`);
  }
  return value.trim();
}

/**
 * 由服务端可信身份（organizationId / storeId / actorUserId）与业务范围（scope）
 * 构造无碰撞的归属命名空间，彻底隔离跨组织、跨门店、跨账号的相同幂等键。
 */
export function buildIdempotencyNamespace({
  scope,
  organizationId,
  storeId = null,
  actorUserId = null,
} = {}) {
  const normScope = assertNonEmptyString(scope, 'scope');
  const normOrg = assertNonEmptyString(organizationId, 'organizationId');
  const normStore = normalizeOptionalId(storeId, 'storeId');
  const normActor = normalizeOptionalId(actorUserId, 'actorUserId');

  const encodeOpt = val => (val === null ? 'null' : `v:${encodeURIComponent(val)}`);
  return [
    `org=v:${encodeURIComponent(normOrg)}`,
    `store=${encodeOpt(normStore)}`,
    `actor=${encodeOpt(normActor)}`,
    `scope=v:${encodeURIComponent(normScope)}`,
  ].join('|');
}

function normalizeOwnerContext(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('幂等操作必须显式提供归属对象 { scope, idempotencyKey, organizationId, storeId?, actorUserId? }');
  }
  const scope = assertNonEmptyString(input.scope, 'scope');
  const idempotencyKey = assertNonEmptyString(input.idempotencyKey, 'idempotencyKey');
  const organizationId = assertNonEmptyString(input.organizationId, 'organizationId');
  const storeId = normalizeOptionalId(input.storeId, 'storeId');
  const actorUserId = normalizeOptionalId(input.actorUserId, 'actorUserId');
  const namespace = buildIdempotencyNamespace({ scope, organizationId, storeId, actorUserId });
  return { scope, idempotencyKey, organizationId, storeId, actorUserId, namespace };
}

function lookupRegisteredBusinessType(scope) {
  if (typeof scope !== 'string') return null;
  const key = scope.trim().toLowerCase();
  return Object.hasOwn(SCOPE_BUSINESS_TYPE_REGISTRY, key)
    ? SCOPE_BUSINESS_TYPE_REGISTRY[key]
    : null;
}

export function isFinancialBusinessType(businessType) {
  if (typeof businessType !== 'string' || !Object.hasOwn(IDEMPOTENCY_BUSINESS_TYPES, businessType)) {
    return true;
  }
  return IDEMPOTENCY_BUSINESS_TYPES[businessType] === 'permanent';
}

export function isFinancialScope(scope) {
  const registered = lookupRegisteredBusinessType(scope);
  if (!registered) {
    // fail-safe：无法识别的作用域一律视为资金/永久保留，严禁默认可清理
    return true;
  }
  return IDEMPOTENCY_BUSINESS_TYPES[registered] === 'permanent';
}

export function resolveBusinessTypeAndRetention({
  businessType,
  scope,
  isFinancial,
  retentionPolicy,
} = {}) {
  const registered = lookupRegisteredBusinessType(scope);
  let resolvedBusinessType;

  if (businessType !== undefined && businessType !== null) {
    if (
      typeof businessType !== 'string' ||
      !Object.hasOwn(IDEMPOTENCY_BUSINESS_TYPES, businessType)
    ) {
      throw new RangeError(`不支持的 businessType：${businessType}`);
    }
    if (
      registered &&
      IDEMPOTENCY_BUSINESS_TYPES[registered] === 'permanent' &&
      IDEMPOTENCY_BUSINESS_TYPES[businessType] !== 'permanent'
    ) {
      throw new RangeError(
        `已知资金作用域 ${scope}（${registered}）禁止声明为非资金业务类型 ${businessType}`
      );
    }
    resolvedBusinessType = businessType;
  } else if (registered) {
    resolvedBusinessType = registered;
  } else {
    // 未显式声明 businessType 且不在已知非资金白名单内：fail-safe 归类为 financial/permanent
    if (retentionPolicy === 'ephemeral' || isFinancial === false) {
      throw new RangeError(
        `未识别的幂等作用域 ${scope || '<unknown>'} 缺少显式非资金 businessType，禁止设为 ephemeral 可清理策略`
      );
    }
    resolvedBusinessType = 'financial';
  }

  const basePolicy = IDEMPOTENCY_BUSINESS_TYPES[resolvedBusinessType];

  if (retentionPolicy !== undefined && retentionPolicy !== null) {
    if (retentionPolicy !== 'ephemeral' && retentionPolicy !== 'permanent') {
      throw new RangeError(`不支持的 retentionPolicy：${retentionPolicy}`);
    }
    if (retentionPolicy === 'ephemeral' && (basePolicy === 'permanent' || isFinancial === true)) {
      throw new RangeError(
        `资金业务类型 ${resolvedBusinessType}（作用域 ${scope || '<unknown>'}）禁止降级为 ephemeral 清理策略`
      );
    }
    return { businessType: resolvedBusinessType, retentionPolicy };
  }

  if (isFinancial === false && basePolicy === 'permanent') {
    throw new RangeError(
      `资金业务类型 ${resolvedBusinessType}（作用域 ${scope || '<unknown>'}）禁止关闭永久保留策略`
    );
  }

  if (isFinancial === true || basePolicy === 'permanent') {
    return { businessType: resolvedBusinessType, retentionPolicy: 'permanent' };
  }

  return { businessType: resolvedBusinessType, retentionPolicy: 'ephemeral' };
}

export function resolveRetentionPolicy(options = {}) {
  return resolveBusinessTypeAndRetention(options).retentionPolicy;
}

/**
 * 安全带类型标记的确定性规范化序列化：
 * - 不构造中间普通对象、不触发 Object.prototype.__proto__ setter，彻底杜绝原型污染与键丢失；
 * - 对对象自有可枚举键按 UTF-16 码元字典序稳定排序（含 __proto__ / constructor / prototype）；
 * - 带显式类型前缀，确保 null / boolean / number / string / array / object 互不碰撞。
 */
function canonicalSerialize(value, seen = new Set()) {
  if (value === null || value === undefined) {
    return 'null';
  }
  const type = typeof value;
  if (type === 'boolean') {
    return value ? 'b:true' : 'b:false';
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      return `nf:${String(value)}`;
    }
    return `n:${Object.is(value, -0) ? '0' : String(value)}`;
  }
  if (type === 'bigint') {
    return `bi:${value.toString()}`;
  }
  if (type === 'string') {
    return `s:${JSON.stringify(value)}`;
  }
  if (type !== 'object') {
    throw new TypeError(`不支持对 ${type} 类型进行幂等请求哈希规范化`);
  }

  if (seen.has(value)) {
    throw new TypeError('幂等请求参数存在循环引用，无法计算哈希');
  }
  seen.add(value);
  try {
    if (value instanceof Date) {
      return `d:${JSON.stringify(value.toISOString())}`;
    }
    if (Array.isArray(value)) {
      const items = value.map(item => (item === undefined ? 'u:undef' : canonicalSerialize(item, seen)));
      return `a:[${items.join(',')}]`;
    }
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = [];
    for (const key of keys) {
      const propVal = value[key];
      if (propVal !== undefined) {
        pairs.push(`${JSON.stringify(key)}:${canonicalSerialize(propVal, seen)}`);
      }
    }
    return `o:{${pairs.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function computeRequestHash(payload) {
  const serialized = canonicalSerialize(payload ?? null);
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
    namespace: row.namespace,
    scope: row.scope,
    businessType: row.business_type,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    retentionPolicy: row.retention_policy,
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

function matchesOwnership(row, owner) {
  if (!row) return false;
  return (
    row.namespace === owner.namespace &&
    row.scope === owner.scope &&
    row.idempotency_key === owner.idempotencyKey &&
    row.organization_id === owner.organizationId &&
    (row.store_id ?? null) === owner.storeId &&
    (row.actor_user_id ?? null) === owner.actorUserId
  );
}

export function createIdempotencyRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createIdempotencyRepository 需要抽象数据库连接接口（get/all/run）');
  }

  function fetchByOwner(handle, owner) {
    const row = handle.get(
      'SELECT * FROM idempotency_keys WHERE namespace = ? AND idempotency_key = ?',
      [owner.namespace, owner.idempotencyKey]
    );
    if (!row || !matchesOwnership(row, owner)) {
      return null;
    }
    return mapRecord(row);
  }

  function claimOrReplayOnHandle(tx, input, now = new Date()) {
    const owner = normalizeOwnerContext(input);
    const {
      payload,
      requestHash: explicitHash,
      ttlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
      retryFailed = false,
      businessType,
      isFinancial,
      retentionPolicy,
    } = input;

    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new RangeError('ttlMs 必须为正安全整数毫秒值');
    }

    const { businessType: resolvedBusinessType, retentionPolicy: resolvedRetention } =
      resolveBusinessTypeAndRetention({
        businessType,
        scope: owner.scope,
        isFinancial,
        retentionPolicy,
      });
    const requestHash = explicitHash || computeRequestHash(payload);
    const ts = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    const existingRow = tx.get(
      'SELECT * FROM idempotency_keys WHERE namespace = ? AND idempotency_key = ?',
      [owner.namespace, owner.idempotencyKey]
    );

    if (existingRow) {
      if (!matchesOwnership(existingRow, owner)) {
        throw new IdempotencyConflictError(
          `幂等键 ${owner.scope}:${owner.idempotencyKey} 归属校验失败`,
          'ERR_IDEMPOTENCY_OWNERSHIP_MISMATCH',
          { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
        );
      }
      const existing = mapRecord(existingRow);
      if (existing.requestHash !== requestHash) {
        throw new IdempotencyConflictError(
          `幂等键 ${owner.scope}:${owner.idempotencyKey} 已被不同请求参数占用`,
          'ERR_IDEMPOTENCY_CONFLICT',
          { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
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
          `幂等键 ${owner.scope}:${owner.idempotencyKey} 对应请求正在处理中，请稍后重试`,
          'ERR_IDEMPOTENCY_IN_PROGRESS',
          { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
        );
      }
      if (existing.status === 'failed') {
        if (retryFailed) {
          tx.run(
            `UPDATE idempotency_keys
               SET status = 'in_progress', response_status = NULL, response_body_json = NULL,
                   expires_at = ?, updated_at = ?
             WHERE id = ? AND namespace = ? AND status = 'failed'`,
            [expiresAt, ts, existing.id, owner.namespace]
          );
          return {
            outcome: 'claimed',
            record: fetchByOwner(tx, owner),
          };
        }
        return {
          outcome: 'replay',
          responseStatus: existing.responseStatus,
          responseBody: existing.responseBody,
          record: existing,
        };
      }
      if (existing.status === 'expired') {
        throw new IdempotencyConflictError(
          `幂等键 ${owner.scope}:${owner.idempotencyKey} 已标记过期等待清理，不可直接复用`,
          'ERR_IDEMPOTENCY_EXPIRED',
          { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
        );
      }
    }

    const id = randomUUID();
    tx.run(
      `INSERT INTO idempotency_keys (
        id, namespace, scope, business_type, idempotency_key, request_hash, retention_policy,
        status, response_status, response_body_json,
        organization_id, store_id, actor_user_id, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        owner.namespace,
        owner.scope,
        resolvedBusinessType,
        owner.idempotencyKey,
        requestHash,
        resolvedRetention,
        owner.organizationId,
        owner.storeId,
        owner.actorUserId,
        expiresAt,
        ts,
        ts,
      ]
    );

    return {
      outcome: 'claimed',
      record: fetchByOwner(tx, owner),
    };
  }

  function transitionStateOnHandle(tx, ownerInput, targetStatus, { responseStatus, responseBody = null }, now = new Date()) {
    const owner = normalizeOwnerContext(ownerInput);
    const existingRow = tx.get(
      'SELECT * FROM idempotency_keys WHERE namespace = ? AND idempotency_key = ?',
      [owner.namespace, owner.idempotencyKey]
    );
    if (!existingRow || !matchesOwnership(existingRow, owner)) {
      return null;
    }
    if (existingRow.status === 'completed') {
      throw new IdempotencyConflictError(
        `幂等键 ${owner.scope}:${owner.idempotencyKey} 已完成，禁止覆盖结果`,
        'ERR_IDEMPOTENCY_ALREADY_COMPLETED',
        { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
      );
    }
    if (existingRow.status !== 'in_progress') {
      throw new IdempotencyConflictError(
        `幂等键 ${owner.scope}:${owner.idempotencyKey} 当前状态为 ${existingRow.status}，不允许流转至 ${targetStatus}`,
        'ERR_IDEMPOTENCY_INVALID_STATE',
        { scope: owner.scope, idempotencyKey: owner.idempotencyKey, currentStatus: existingRow.status, targetStatus }
      );
    }

    const ts = now.toISOString();
    const res = tx.run(
      `UPDATE idempotency_keys
         SET status = ?, response_status = ?, response_body_json = ?, updated_at = ?
       WHERE id = ? AND namespace = ? AND status = 'in_progress'`,
      [targetStatus, responseStatus, JSON.stringify(responseBody), ts, existingRow.id, owner.namespace]
    );
    if (res.changes !== 1) {
      throw new IdempotencyConflictError(
        `幂等键 ${owner.scope}:${owner.idempotencyKey} 状态并发变更，更新被拒绝`,
        'ERR_IDEMPOTENCY_INVALID_STATE',
        { scope: owner.scope, idempotencyKey: owner.idempotencyKey }
      );
    }
    return fetchByOwner(tx, owner);
  }

  return {
    getKey(ownerInput) {
      const owner = normalizeOwnerContext(ownerInput);
      return fetchByOwner(db, owner);
    },

    /**
     * 语义（全部按服务端可信归属 namespace 隔离）：
     * - 首次出现：落库为 in_progress 并返回 { outcome: 'claimed', record }
     * - 同归属同键同参且已完成：返回 { outcome: 'replay', responseStatus, responseBody, record }
     * - 同归属同键同参且进行中：抛出 409 ERR_IDEMPOTENCY_IN_PROGRESS
     * - 同归属同键异参（request_hash 不一致）：抛出 409 ERR_IDEMPOTENCY_CONFLICT
     * - 跨组织/跨门店/跨账号同键：命名空间完全隔离，互不可见互不覆盖
     */
    claimOrReplay(input, now = new Date()) {
      return withTransaction(db, tx => claimOrReplayOnHandle(tx, input, now));
    },

    complete(ownerInput, { responseStatus = 200, responseBody = null } = {}, now = new Date()) {
      return withTransaction(db, tx =>
        transitionStateOnHandle(tx, ownerInput, 'completed', { responseStatus, responseBody }, now)
      );
    },

    fail(ownerInput, { responseStatus = 500, responseBody = null } = {}, now = new Date()) {
      return withTransaction(db, tx =>
        transitionStateOnHandle(tx, ownerInput, 'failed', { responseStatus, responseBody }, now)
      );
    },

    executeInTransaction(input, handler, now = new Date()) {
      // 执行前即拒绝 async 回调，不触碰数据库与幂等表
      assertSyncCallback(handler, 'idempotency.executeInTransaction handler');

      return withTransaction(db, tx => {
        const claim = claimOrReplayOnHandle(tx, input, now);
        if (claim.outcome === 'replay') {
          return {
            replayed: true,
            responseStatus: claim.responseStatus,
            responseBody: claim.responseBody,
            record: claim.record,
          };
        }

        const result = handler(tx);
        if (isThenable(result)) {
          Promise.resolve(result).catch(() => {});
          throw new AsyncTransactionError(
            'idempotency.executeInTransaction 回调返回了 Promise/thenable，已回滚事务且不得提前标记 completed'
          );
        }
        if (result && typeof result === 'object' && isThenable(result.responseBody)) {
          Promise.resolve(result.responseBody).catch(() => {});
          throw new AsyncTransactionError(
            'idempotency.executeInTransaction 回调返回的 responseBody 为 Promise/thenable，已回滚事务'
          );
        }

        const responseStatus = result?.responseStatus ?? 200;
        const responseBody = result?.responseBody !== undefined ? result.responseBody : result;
        const record = transitionStateOnHandle(
          tx,
          input,
          'completed',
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

    /**
     * 仅清理显式非资金类（retention_policy = 'ephemeral'）的已过期幂等记录；
     * 先在同事务内将已过期 ephemeral 记录流转为 expired 再删除，确保已完成记录不受直删/REPLACE 绕过；
     * 资金类及未识别默认类（retention_policy = 'permanent'）记录永久保留，永不清理。
     */
    purgeExpired(now = new Date()) {
      const cutoff = (now instanceof Date ? now : new Date(now)).toISOString();
      return withTransaction(db, tx => {
        tx.run(
          `UPDATE idempotency_keys
              SET status = 'expired', updated_at = ?
            WHERE retention_policy = 'ephemeral'
              AND expires_at <= ?
              AND status != 'expired'`,
          [cutoff, cutoff]
        );
        const res = tx.run(
          `DELETE FROM idempotency_keys
            WHERE retention_policy = 'ephemeral'
              AND status = 'expired'
              AND expires_at <= ?`,
          [cutoff]
        );
        return res.changes;
      });
    },
  };
}
