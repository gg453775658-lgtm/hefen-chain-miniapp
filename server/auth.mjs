import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Fault, requireThat, stores, storeById } from './model.mjs';
import {
  LEGACY_ROLE_COMPAT_MAPPING,
  ROLES,
  SCOPE_LEVELS,
  deriveLegacyPortalRole,
  deriveSessionType,
  expandPermissionsFromRoleScopes,
  filterRoleScopesForSession,
  hasPermission,
  isFinanceControlledRole,
  isPrivilegedRole,
  isRoleCompatibleWithUserType,
  isValidRoleCode,
  normalizeRoleScopes,
  requiredPermissionForRoleGovernance,
  requiredPermissionForTargetUserGovernance,
  roleHasFinancialPermission,
} from './rbac.mjs';
import { createAuthRepository } from './db/repositories/auth.mjs';
import { createAuditRepository } from './db/repositories/audit.mjs';
import { createCatalogRepository, DEFAULT_ORG_ID } from './db/repositories/catalog.mjs';
import { isInTransaction, onTransactionSettled, withTransaction } from './db/transaction.mjs';
import { formatActor, maskIdentifier, redactSensitiveText, sanitizeDetail } from './audit.mjs';

export { requiredPermissionForRoleGovernance, requiredPermissionForTargetUserGovernance };

// 兼容会话访问评估状态（P1-03-R2）：显式区分「暂时不可访问」与「永久撤销」
export const COMPAT_SESSION_STATES = Object.freeze({
  ALLOWED: 'allowed',
  TEMPORARY_UNAVAILABLE: 'temporary_unavailable',
  PERMANENT_REVOKE: 'permanent_revoke',
});

// 员工会话绝对上限 8h，闲置上限 30min；顾客会话上限 7d
export const DEFAULT_SESSION_TTL_SECONDS = 8 * 60 * 60; // 8h
export const MAX_STAFF_SESSION_TTL_SECONDS = 8 * 60 * 60; // 8h 硬上限
export const MAX_DEFAULT_SESSION_TTL_SECONDS = MAX_STAFF_SESSION_TTL_SECONDS;
export const DEFAULT_IDLE_TTL_SECONDS = 30 * 60; // 30min
export const MAX_STAFF_IDLE_TTL_SECONDS = 30 * 60; // 30min 硬上限
export const DEFAULT_CUSTOMER_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 天
export const MAX_CUSTOMER_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 天硬上限

export const DEFAULT_LOGIN_MAX_ATTEMPTS = 10;
export const DEFAULT_LOGIN_WINDOW_SECONDS = 10 * 60; // 10 min
export const DEFAULT_LOGIN_LOCK_SECONDS = 10 * 60; // 10 min
export const DEFAULT_SOURCE_MAX_ATTEMPTS = 30;
export const DEFAULT_SOURCE_WINDOW_SECONDS = 10 * 60;
export const DEFAULT_SOURCE_LOCK_SECONDS = 10 * 60;
export const DEFAULT_ENTRY_MAX_ATTEMPTS = 40;
export const DEFAULT_ENTRY_WINDOW_SECONDS = 10 * 60;
export const DEFAULT_ENTRY_LOCK_SECONDS = 5 * 60;
export const DEFAULT_GLOBAL_MAX_ATTEMPTS = 100;
export const DEFAULT_GLOBAL_WINDOW_SECONDS = 10 * 60;
export const DEFAULT_GLOBAL_LOCK_SECONDS = 5 * 60;
export const DEFAULT_RATE_LIMIT_MAX_RECORDS = 5000;

export const SCRYPT_DEFAULTS = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
  keylen: 64,
  saltBytes: 16,
});

// 已公开的旧演示账号名退役，须配置新的独立身份。
const RETIRED_DEMO_USERNAMES = new Set(['store-longxu-demo', 'store-wanxiu-demo', 'hq-demo', 'logistics-demo']);

function fault(message, status, code) {
  const err = new Fault(message, status);
  if (code) err.code = code;
  return err;
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function digestBuf(value) {
  return createHash('sha256').update(String(value)).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(digestBuf(a), digestBuf(b));
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function rawPassword(value) {
  return typeof value === 'string' ? value : '';
}

function isTruthy(value) {
  const v = trimmed(value).toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function isFalsy(value) {
  const v = trimmed(value).toLowerCase();
  return v === '0' || v === 'false' || v === 'no';
}

function isUnsupportedFsyncError(err, { isDirectory = false, platform = process.platform } = {}) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (!code) return false;
  if (isDirectory) {
    if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EISDIR'].includes(code)) return true;
    if (platform === 'win32' && ['EPERM', 'EBADF'].includes(code)) return true;
    return false;
  }
  if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) return true;
  if (platform === 'win32' && code === 'EINVAL') return true;
  return false;
}

export function isDemoMode(env = process.env) {
  const raw = trimmed(env?.DEMO_MODE).toLowerCase();
  return raw === '1' || raw === 'true';
}

function normalizeIp(ip) {
  const raw = trimmed(ip);
  if (!raw) return 'unknown';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw;
}

/**
 * 提取服务端可信客户端来源地址（P1-06）：
 * - 默认绝不信任客户端自报 X-Forwarded-For / X-Real-IP，固定取 TCP 连接远端地址 req.socket.remoteAddress；
 * - 仅当显式配置 TRUST_PROXY=1 且（如配置了 TRUSTED_PROXY_IPS）直连对端在受控代理白名单内时，
 *   才从 X-Forwarded-For 右侧剔除受控代理跳点后取首个不可信客户端地址，防止客户端伪造头部绕过限速。
 */
export function resolveTrustedClientIp(req, env = process.env) {
  const peerIp = normalizeIp(req?.socket?.remoteAddress || 'unknown');
  const trustProxy = isTruthy(env?.TRUST_PROXY);
  const trustedProxyRaw = trimmed(env?.TRUSTED_PROXY_IPS);
  const trustedProxies = trustedProxyRaw
    ? new Set(trustedProxyRaw.split(',').map(normalizeIp).filter(x => x && x !== 'unknown'))
    : null;

  if (!trustProxy && (!trustedProxies || trustedProxies.size === 0)) {
    return peerIp;
  }
  if (trustedProxies && trustedProxies.size > 0 && !trustedProxies.has(peerIp)) {
    return peerIp;
  }

  const xff = req?.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const hops = xff.split(',').map(normalizeIp).filter(x => x && x !== 'unknown');
    if (hops.length > 0) {
      if (trustedProxies && trustedProxies.size > 0) {
        for (let i = hops.length - 1; i >= 0; i--) {
          if (!trustedProxies.has(hops[i])) return hops[i];
        }
        return hops[0];
      }
      return hops[hops.length - 1];
    }
  }
  const realIp = normalizeIp(req?.headers?.['x-real-ip']);
  if (realIp !== 'unknown') return realIp;
  return peerIp;
}

// ================= SCRYPT PASSWORD HASHING =================

const SCRYPT_HASH_RE = /^scrypt\$N=(\d+)\$r=(\d+)\$p=(\d+)\$([0-9a-f]{16,128})\$([0-9a-f]{32,256})$/i;

export function isScryptHash(value) {
  return typeof value === 'string' && SCRYPT_HASH_RE.test(value.trim());
}

export function hashPassword(password, params = {}) {
  const plain = rawPassword(password);
  requireThat(plain.length >= 1, '密码不能为空', 400);
  const N = Number.isSafeInteger(params.N) && params.N >= 1024 ? params.N : SCRYPT_DEFAULTS.N;
  const r = Number.isSafeInteger(params.r) && params.r >= 1 ? params.r : SCRYPT_DEFAULTS.r;
  const p = Number.isSafeInteger(params.p) && params.p >= 1 ? params.p : SCRYPT_DEFAULTS.p;
  const keylen = Number.isSafeInteger(params.keylen) && params.keylen >= 32 ? params.keylen : SCRYPT_DEFAULTS.keylen;
  const saltBytes = Number.isSafeInteger(params.saltBytes) && params.saltBytes >= 16 ? params.saltBytes : SCRYPT_DEFAULTS.saltBytes;
  const saltHex = randomBytes(saltBytes).toString('hex');
  const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
  const derived = scryptSync(plain, saltHex, keylen, { N, r, p, maxmem });
  return `scrypt$N=${N}$r=${r}$p=${p}$${saltHex}$${derived.toString('hex')}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const match = storedHash.trim().match(SCRYPT_HASH_RE);
  if (!match) return false;
  const N = Number.parseInt(match[1], 10);
  const r = Number.parseInt(match[2], 10);
  const p = Number.parseInt(match[3], 10);
  const saltHex = match[4];
  const expectedHex = match[5];
  if (!Number.isSafeInteger(N) || N < 1024 || N > 1048576) return false;
  if (!Number.isSafeInteger(r) || r < 1 || r > 64) return false;
  if (!Number.isSafeInteger(p) || p < 1 || p > 16) return false;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length < 16) return false;
  try {
    const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
    const actualBuf = scryptSync(password, saltHex, expectedBuf.length, { N, r, p, maxmem });
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
}

// 仅复用本进程内完全相同的显式演示配置的随机盐 scrypt 输出；不缓存明文或无密钥口令摘要。
// 配置密码变化必定生成不同缓存键，认证仍使用持久化 scrypt 校验；缓存有固定上限。
const DEMO_CACHE_KEY = randomBytes(32);
const demoHashCache = new Map();
function hashConfiguredDemoCredential(category, username, password) {
  const key = createHmac('sha256', DEMO_CACHE_KEY)
    .update(JSON.stringify([category, username, password]))
    .digest('hex');
  if (!demoHashCache.has(key)) {
    if (demoHashCache.size >= 32) demoHashCache.delete(demoHashCache.keys().next().value);
    demoHashCache.set(key, hashPassword(password));
  }
  return demoHashCache.get(key);
}

// ================= TTL / RATE LIMIT CONFIG =================

export function resolveSessionTtlMs(env = process.env) {
  const maxMs = MAX_STAFF_SESSION_TTL_SECONDS * 1000;
  const secRaw = trimmed(env?.SESSION_TTL_SECONDS);
  if (secRaw !== '') {
    const secs = Number(secRaw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(maxMs, Math.max(1000, Math.floor(secs * 1000)));
    }
    throw new Error('SESSION_TTL_SECONDS 必须是大于 0 的数字');
  }
  const msRaw = trimmed(env?.SESSION_TTL_MS);
  if (msRaw !== '') {
    const ms = Number(msRaw);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(maxMs, Math.floor(ms));
    }
    throw new Error('SESSION_TTL_MS 必须是大于 0 的数字');
  }
  return DEFAULT_SESSION_TTL_SECONDS * 1000;
}

export function resolveIdleTtlMs(env = process.env, staffTtlMs = DEFAULT_SESSION_TTL_SECONDS * 1000) {
  const maxMs = Math.min(MAX_STAFF_IDLE_TTL_SECONDS * 1000, staffTtlMs);
  const secRaw = trimmed(env?.SESSION_IDLE_TTL_SECONDS);
  if (secRaw !== '') {
    const secs = Number(secRaw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(maxMs, Math.max(1000, Math.floor(secs * 1000)));
    }
    throw new Error('SESSION_IDLE_TTL_SECONDS 必须是大于 0 的数字');
  }
  const msRaw = trimmed(env?.SESSION_IDLE_TTL_MS);
  if (msRaw !== '') {
    const ms = Number(msRaw);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(maxMs, Math.floor(ms));
    }
    throw new Error('SESSION_IDLE_TTL_MS 必须是大于 0 的数字');
  }
  return Math.min(DEFAULT_IDLE_TTL_SECONDS * 1000, staffTtlMs);
}

export function resolveCustomerSessionTtlMs(env = process.env) {
  const maxMs = MAX_CUSTOMER_SESSION_TTL_SECONDS * 1000;
  const secRaw = trimmed(env?.CUSTOMER_SESSION_TTL_SECONDS);
  if (secRaw !== '') {
    const secs = Number(secRaw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(maxMs, Math.max(1000, Math.floor(secs * 1000)));
    }
    throw new Error('CUSTOMER_SESSION_TTL_SECONDS 必须是大于 0 的数字');
  }
  return DEFAULT_CUSTOMER_SESSION_TTL_SECONDS * 1000;
}

function resolvePositiveIntEnv(env, key, fallback, min = 1, max = 86400 * 30) {
  const raw = trimmed(env?.[key]);
  if (raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${key} 必须是 ${min} 到 ${max} 之间的有效数字`);
  }
  return Math.floor(n);
}

function parseStoreAccountsMapping(source) {
  let raw = source;
  if (typeof raw === 'string') {
    raw = JSON.parse(raw);
  }
  const entries = [];
  const configuredStoreIds = new Set();

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const user = trimmed(item.user ?? item.username);
      const pass = rawPassword(item.pass ?? item.password);
      const ids = Array.isArray(item.storeIds)
        ? item.storeIds.map(trimmed).filter(Boolean)
        : (trimmed(item.storeId) ? [trimmed(item.storeId)] : []);
      for (const id of ids) configuredStoreIds.add(id);
      entries.push({ user, pass, storeIds: [...new Set(ids)], source: 'custom' });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [storeId, item] of Object.entries(raw)) {
      const id = trimmed(storeId);
      if (!id || !item || typeof item !== 'object') continue;
      configuredStoreIds.add(id);
      const user = trimmed(item.user ?? item.username);
      const pass = rawPassword(item.pass ?? item.password);
      const ids = Array.isArray(item.storeIds)
        ? item.storeIds.map(trimmed).filter(Boolean)
        : [id];
      for (const sid of ids) configuredStoreIds.add(sid);
      entries.push({ user, pass, storeIds: [...new Set(ids)], source: 'custom' });
    }
  } else {
    throw new Error('STORE_ACCOUNTS 必须是 JSON 对象或数组');
  }

  return { entries, configuredStoreIds };
}

function parsePersonalUsersConfig(source, { organizationId, catalogStores }) {
  let raw = source;
  if (typeof raw === 'string') {
    raw = JSON.parse(raw);
  }
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : null);
  if (!list) {
    throw new Error('AUTH_USERS_JSON 必须是 JSON 数组或对象');
  }

  const parsed = [];
  const seenIds = new Set();
  const seenUsernames = new Set();
  const seenHashes = new Set();

  for (const item of list) {
    if (!item || typeof item !== 'object') {
      throw new Error('AUTH_USERS_JSON 中存在无效用户对象');
    }
    if (item.password !== undefined || item.pass !== undefined) {
      throw new Error('AUTH_USERS_JSON 严禁配置明文密码（password/pass），请改用 scrypt 密码哈希（passwordHash）');
    }
    const username = trimmed(item.username ?? item.user);
    if (!username) {
      throw new Error('AUTH_USERS_JSON 每个个人账号必须配置唯一 username');
    }
    const lowerUser = username.toLowerCase();
    if (seenUsernames.has(lowerUser)) {
      throw new Error(`AUTH_USERS_JSON 存在重复用户名：${username}`);
    }
    seenUsernames.add(lowerUser);

    const passwordHash = trimmed(item.passwordHash);
    if (!isScryptHash(passwordHash)) {
      throw new Error(`AUTH_USERS_JSON 账号 ${username} 的 passwordHash 无效，必须为 scrypt 哈希串`);
    }
    if (seenHashes.has(passwordHash)) {
      throw new Error(`AUTH_USERS_JSON 禁止不同个人账号共用相同密码哈希：${username}`);
    }
    seenHashes.add(passwordHash);

    const rawRoles = Array.isArray(item.roleScopes)
      ? item.roleScopes
      : (Array.isArray(item.roles)
        ? item.roles.flatMap(r => {
            if (typeof r === 'string') {
              const def = ROLES[r];
              if (!def) return [];
              if (def.scopeLevel === SCOPE_LEVELS.STORE) {
                const sids = Array.isArray(item.storeIds)
                  ? item.storeIds
                  : (item.storeId ? [item.storeId] : []);
                return sids.map(sid => ({ role: r, storeId: sid, organizationId }));
              }
              return [{ role: r, storeId: null, organizationId }];
            }
            return [r];
          })
        : []);

    const roleScopes = normalizeRoleScopes(rawRoles, { organizationId, catalogStores });
    if (roleScopes.length === 0) {
      throw new Error(`AUTH_USERS_JSON 账号 ${username} 缺少有效的角色授权（roles/roleScopes）`);
    }

    const userType = item.userType && ['staff', 'customer', 'courier', 'auditor'].includes(item.userType)
      ? item.userType
      : deriveSessionType(roleScopes);

    for (const rs of roleScopes) {
      if (!isRoleCompatibleWithUserType(userType, rs.role)) {
        throw new Error(`AUTH_USERS_JSON 账号 ${username} 的角色 ${rs.role} 与用户类型 ${userType} 不一致`);
      }
    }

    const userId = trimmed(item.id) || `usr:personal:${username}`;
    if (seenIds.has(userId)) {
      throw new Error(`AUTH_USERS_JSON 存在重复内部用户 ID：${userId}`);
    }
    seenIds.add(userId);

    parsed.push({
      id: userId,
      organizationId,
      username,
      displayName: trimmed(item.displayName) || username,
      userType,
      passwordHash,
      passwordAlgo: 'scrypt',
      mfaEnabled: Boolean(item.mfaEnabled),
      status: item.status === 'disabled' || item.status === 'locked' ? item.status : 'active',
      roleScopes,
      deniedPermissions: [],
      source: 'personal',
      demo: false,
      conflict: false,
    });
  }

  return parsed;
}

function resolveSingleAccount(userRaw, passRaw, demoUserRaw, demoPassRaw, demoMode) {
  const user = trimmed(userRaw);
  const pass = rawPassword(passRaw);
  if (user || pass) {
    if (user && pass) {
      return { account: { user, pass, source: 'custom', conflict: false }, misconfigured: false };
    }
    return { account: null, misconfigured: true };
  }
  if (demoMode) {
    const demoUser = trimmed(demoUserRaw);
    const demoPass = rawPassword(demoPassRaw);
    if (demoUser && demoPass) return { account: { user: demoUser, pass: demoPass, source: 'demo', conflict: false }, misconfigured: false };
    if (demoUser || demoPass) return { account: null, misconfigured: true };
  }
  return { account: null, misconfigured: false };
}

export function extractToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(\S+)$/i);
    if (match) return match[1].trim();
  }
  const fallback = req.headers['x-auth-token'];
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim();
  return null;
}

function buildPublicSessionPayload({
  token = undefined,
  userId,
  username,
  displayName,
  userType = null,
  role,
  sessionType,
  roleScopes,
  deniedPermissions = [],
  store = null,
  activeStoreId = null,
  expiresAtMs,
  idleExpiresAtMs,
  ttlSeconds,
  idleTtlSeconds,
  demo = false,
  authMethod = 'password',
  simulated = false,
  mfaEnabled = false,
  catalogStores = stores,
}) {
  const roles = [...new Set((roleScopes || []).map(rs => rs.role))];
  const permissions = expandPermissionsFromRoleScopes(roleScopes, deniedPermissions);
  const storeScopedIds = [...new Set((roleScopes || [])
    .filter(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId)
    .map(rs => rs.storeId))];
  const hasOrgScope = (roleScopes || []).some(rs => rs.scopeLevel === SCOPE_LEVELS.ORGANIZATION);
  const resolvedStore = store || (activeStoreId ? catalogStores.find(s => s.id === activeStoreId) || null : null);

  const payload = {
    ...(token !== undefined ? { token } : {}),
    userId,
    ...(userType ? { userType } : {}),
    role,
    sessionType,
    roles,
    roleScopes: (roleScopes || []).map(rs => ({
      role: rs.role,
      scopeLevel: rs.scopeLevel,
      organizationId: rs.organizationId,
      storeId: rs.storeId ?? null,
    })),
    permissions,
    scopeLevel: hasOrgScope ? SCOPE_LEVELS.ORGANIZATION : (storeScopedIds.length > 0 ? SCOPE_LEVELS.STORE : SCOPE_LEVELS.GLOBAL),
    storeId: resolvedStore ? resolvedStore.id : (activeStoreId ?? null),
    storeName: resolvedStore ? resolvedStore.name : null,
    // 仅为携带门店级角色范围的主体输出 storeIds（组织级全门店总部账号省略 storeIds，保持 P0-03 契约）
    ...(storeScopedIds.length > 0 ? { storeIds: storeScopedIds } : {}),
    username: username ?? null,
    displayName: displayName || username || null,
    expiresAt: new Date(expiresAtMs).toISOString(),
    idleExpiresAt: new Date(idleExpiresAtMs).toISOString(),
    ttlSeconds,
    idleTtlSeconds,
    demo: Boolean(demo),
    authMethod,
    ...(simulated ? { simulated: true } : {}),
    mfaEnabled: Boolean(mfaEnabled),
  };
  Object.defineProperty(payload, 'deniedPermissions', { value: [...deniedPermissions], enumerable: false });
  return payload;
}

function resolvePortalRoleFromScopes(roleScopes, preferredLegacyRole = null) {
  if (!Array.isArray(roleScopes) || roleScopes.length === 0) {
    return 'none';
  }
  const codes = new Set(roleScopes.map(rs => rs.role));
  if (preferredLegacyRole === 'store' && (codes.has('store_manager') || codes.has('store_cashier') || codes.has('store_kitchen'))) {
    return 'store';
  }
  if (
    preferredLegacyRole === 'hq' &&
    (codes.has('hq_admin') || codes.has('hq_security') || codes.has('hq_ops') || codes.has('hq_finance') || codes.has('hq_supply'))
  ) {
    return 'hq';
  }
  if (preferredLegacyRole === 'logistics' && codes.has('courier')) {
    return 'logistics';
  }
  if (preferredLegacyRole === 'customer' && codes.has('customer')) {
    return 'customer';
  }
  if (preferredLegacyRole === 'auditor' && codes.has('auditor')) {
    return 'auditor';
  }
  return deriveLegacyPortalRole(roleScopes, 'none');
}

export function createAuth(env = process.env, now = () => new Date(), options = {}) {
  const activeCatalog = options.catalog;
  const catalogStores = activeCatalog?.stores ?? stores;
  const orgId = options.organizationId || DEFAULT_ORG_ID;
  const sqliteDb = options.sqliteDb || null;
  const isSqlite = Boolean(sqliteDb);
  const onSecurityWrite = typeof options.onSecurityWrite === 'function' ? options.onSecurityWrite : null;
  const getAuditLogger = typeof options.getAuditLogger === 'function' ? options.getAuditLogger : (() => options.auditLogger || null);
  const compensationLogPath = options.compensationLogPath ? resolve(options.compensationLogPath) : null;
  const compensationFsOps = {
    mkdirSync,
    openSync,
    writeSync,
    fsyncSync,
    ftruncateSync,
    closeSync,
    chmodSync,
    readFileSync,
    existsSync,
    ...(options.compensationFsOps || {}),
  };
  const allowWechatMockForTest = Boolean(options.allowWechatMockForTest);
  let activeEnv = env || {};
  let wechatConfigEpoch = 0;

  function getWechatSecurityConfig() {
    // 服务端内部快照，绝不进入日志、审计或HTTP响应。每次调用从当前配置读取。
    const nodeEnv = trimmed(activeEnv?.NODE_ENV).toLowerCase() || compat.nodeEnv;
    const demoMode = compat.demoMode && isDemoMode(activeEnv);
    const mockRequested = isTruthy(activeEnv?.WECHAT_MOCK);
    return Object.freeze({
      epoch: wechatConfigEpoch, demoMode, nodeEnv, mockRequested,
      mockAllowed: mockRequested && ((demoMode && nodeEnv !== 'production') || allowWechatMockForTest),
      appId: trimmed(activeEnv?.WECHAT_APPID),
      appSecret: trimmed(activeEnv?.WECHAT_APPSECRET),
      apiBase: trimmed(activeEnv?.WECHAT_API_BASE),
    });
  }
  const ttlMs = resolveSessionTtlMs(activeEnv);
  const ttlSeconds = Math.floor(ttlMs / 1000);
  const idleTtlMs = resolveIdleTtlMs(activeEnv, ttlMs);
  const idleTtlSeconds = Math.floor(idleTtlMs / 1000);
  const customerTtlMs = resolveCustomerSessionTtlMs(activeEnv);
  const customerTtlSeconds = Math.floor(customerTtlMs / 1000);
  const loginMaxAttempts = resolvePositiveIntEnv(activeEnv, 'AUTH_LOGIN_MAX_ATTEMPTS', DEFAULT_LOGIN_MAX_ATTEMPTS, 1, 1000);
  const loginWindowMs = resolvePositiveIntEnv(activeEnv, 'AUTH_LOGIN_WINDOW_SECONDS', DEFAULT_LOGIN_WINDOW_SECONDS, 1, 86400) * 1000;
  const loginLockMs = resolvePositiveIntEnv(activeEnv, 'AUTH_LOGIN_LOCK_SECONDS', DEFAULT_LOGIN_LOCK_SECONDS, 1, 86400) * 1000;
  const sourceMaxAttempts = resolvePositiveIntEnv(activeEnv, 'AUTH_SOURCE_MAX_ATTEMPTS', DEFAULT_SOURCE_MAX_ATTEMPTS, 1, 10000);
  const sourceWindowMs = resolvePositiveIntEnv(activeEnv, 'AUTH_SOURCE_WINDOW_SECONDS', DEFAULT_SOURCE_WINDOW_SECONDS, 1, 86400) * 1000;
  const sourceLockMs = resolvePositiveIntEnv(activeEnv, 'AUTH_SOURCE_LOCK_SECONDS', DEFAULT_SOURCE_LOCK_SECONDS, 1, 86400) * 1000;
  const entryMaxAttempts = resolvePositiveIntEnv(activeEnv, 'AUTH_ENTRY_MAX_ATTEMPTS', DEFAULT_ENTRY_MAX_ATTEMPTS, 1, 10000);
  const entryWindowMs = resolvePositiveIntEnv(activeEnv, 'AUTH_ENTRY_WINDOW_SECONDS', DEFAULT_ENTRY_WINDOW_SECONDS, 1, 86400) * 1000;
  const entryLockMs = resolvePositiveIntEnv(activeEnv, 'AUTH_ENTRY_LOCK_SECONDS', DEFAULT_ENTRY_LOCK_SECONDS, 1, 86400) * 1000;
  const globalMaxAttempts = resolvePositiveIntEnv(activeEnv, 'AUTH_GLOBAL_MAX_ATTEMPTS', DEFAULT_GLOBAL_MAX_ATTEMPTS, 1, 100000);
  const globalWindowMs = resolvePositiveIntEnv(activeEnv, 'AUTH_GLOBAL_WINDOW_SECONDS', DEFAULT_GLOBAL_WINDOW_SECONDS, 1, 86400) * 1000;
  const globalLockMs = resolvePositiveIntEnv(activeEnv, 'AUTH_GLOBAL_LOCK_SECONDS', DEFAULT_GLOBAL_LOCK_SECONDS, 1, 86400) * 1000;
  const rateLimitMaxRecords = resolvePositiveIntEnv(activeEnv, 'AUTH_RATE_LIMIT_MAX_RECORDS', DEFAULT_RATE_LIMIT_MAX_RECORDS, 10, 500000);
  const maxRateLimitWindowMs = Math.max(loginWindowMs, sourceWindowMs, entryWindowMs, globalWindowMs);

  function isLogisticsDisabledEnv(targetEnv) {
    return isTruthy(targetEnv?.DISABLE_LOGISTICS_LOGIN)
      || isFalsy(targetEnv?.ENABLE_LOGISTICS_LOGIN)
      || isFalsy(targetEnv?.LOGISTICS_LOGIN_ENABLED);
  }

  // P1-09-R2 / P1-09-R3 / R4-N01 / R5-N01：可跨重启恢复、幂等去重、脱敏持久化、fsync 落盘确认、
  // 单条完整性校验（长度+SHA-256）、隔离留证文件统一完整性校验与写后回读闸门、历史未持久化欠账感知的审计补偿队列
  const COMP_RECORD_FORMAT = 'xunwei-comp-v2';
  const corruptLogPath = compensationLogPath ? `${compensationLogPath}.corrupt.jsonl` : null;
  const pendingCompensationMap = new Map();
  const unpersistedResolutionsMap = new Map();
  const flushedCompensationIds = new Set();
  const corruptEvidenceByHash = new Map();
  const quarantinedCorruptHashes = new Set();
  const quarantinedFramedHashes = new Set();
  const verifiedDurableQuarantineHashes = new Set();
  const compensationHealth = {
    enabled: Boolean(compensationLogPath),
    healthy: true,
    pendingCount: 0,
    unpersistedPendingCount: 0,
    unpersistedResolutionCount: 0,
    unpersistedCount: 0,
    loadedFromDiskCount: 0,
    writeFailCount: 0,
    consecutiveWriteFailures: 0,
    parseErrorCount: 0,
    corruptRecordCount: 0,
    isolatedTailCount: 0,
    quarantinePath: null,
    corruptEvidence: [],
    lastCorruptError: null,
    lastCorruptAt: null,
    durabilityWarningCount: 0,
    lastDurabilityWarning: null,
    lastWriteError: null,
    lastWriteErrorCode: null,
    lastWriteFailureAt: null,
    lastWriteSuccessAt: null,
    lastFlushAt: null,
  };

  function canonicalJson(value) {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    }
    return `{${parts.join(',')}}`;
  }

  function computeCompensationIntegrity(record) {
    const clean = {};
    for (const key of Object.keys(record || {})) {
      if (key === '_fmt' || key === '_len' || key === '_crc') continue;
      if (record[key] !== undefined) {
        clean[key] = record[key];
      }
    }
    const canonical = canonicalJson(clean);
    const byteLen = Buffer.byteLength(canonical, 'utf8');
    const crc = sha256Hex(canonical);
    return { canonical, byteLen, crc };
  }

  function buildFramedCompensationRecord(record) {
    const { byteLen, crc } = computeCompensationIntegrity(record);
    return {
      ...record,
      _fmt: COMP_RECORD_FORMAT,
      _len: byteLen,
      _crc: crc,
    };
  }

  function readBufferFromDisk(filePath) {
    const raw = compensationFsOps.readFileSync(filePath);
    return Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  }

  function scanCompensationBuffer(rawBuf) {
    const entries = [];
    let offset = 0;
    let lineNo = 0;
    while (offset < rawBuf.length) {
      const nlIdx = rawBuf.indexOf(0x0a, offset);
      const hasNewline = nlIdx !== -1;
      const lineEnd = hasNewline ? nlIdx : rawBuf.length;
      const nextOffset = hasNewline ? nlIdx + 1 : rawBuf.length;
      const lineBuf = rawBuf.subarray(offset, lineEnd);
      lineNo += 1;
      const trimmedBuf = (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d)
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
      entries.push({
        lineNo,
        startOffset: offset,
        endOffset: nextOffset,
        rawLineBuf: lineBuf,
        trimmedBuf,
        hasNewline,
        isEmpty: trimmedBuf.toString('utf8').trim().length === 0,
      });
      offset = nextOffset;
    }
    return entries;
  }

  function parseAndVerifyFramedJsonLine(entry) {
    if (!entry.hasNewline) {
      return { ok: false, reason: 'incomplete_line_no_newline' };
    }
    const decoded = entry.trimmedBuf.toString('utf8');
    if (!Buffer.from(decoded, 'utf8').equals(entry.trimmedBuf)) {
      return { ok: false, reason: 'invalid_utf8_sequence' };
    }
    const trimmedLine = decoded.trim();
    if (!trimmedLine) {
      return { ok: false, reason: 'empty_line' };
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmedLine);
    } catch {
      return { ok: false, reason: 'json_parse_error' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_record_object' };
    }
    const hasEnvelopeField = (
      Object.prototype.hasOwnProperty.call(parsed, '_fmt') ||
      Object.prototype.hasOwnProperty.call(parsed, '_len') ||
      Object.prototype.hasOwnProperty.call(parsed, '_crc')
    );
    if (hasEnvelopeField) {
      if (
        parsed._fmt !== COMP_RECORD_FORMAT ||
        !Number.isSafeInteger(parsed._len) ||
        parsed._len <= 0 ||
        typeof parsed._crc !== 'string' ||
        !/^[0-9a-f]{64}$/.test(parsed._crc)
      ) {
        return { ok: false, reason: 'invalid_integrity_envelope' };
      }
      const { byteLen, crc } = computeCompensationIntegrity(parsed);
      if (parsed._len !== byteLen || parsed._crc !== crc) {
        return { ok: false, reason: 'checksum_mismatch' };
      }
    }
    return { ok: true, record: parsed, legacy: !hasEnvelopeField };
  }

  function parseAndVerifyCompensationLine(entry) {
    const base = parseAndVerifyFramedJsonLine(entry);
    if (!base.ok) return base;
    const parsed = base.record;
    if (typeof parsed.compensationId !== 'string' || !parsed.compensationId.trim()) {
      return { ok: false, reason: 'missing_compensation_id' };
    }
    if (parsed.status === 'flushed' || parsed.recordType === 'resolution') {
      if (parsed.status !== 'flushed') {
        return { ok: false, reason: 'invalid_resolution_record' };
      }
      return { ok: true, record: parsed, legacy: base.legacy };
    }
    if (typeof parsed.action !== 'string' || !parsed.action.trim() || typeof parsed.ts !== 'string' || !parsed.ts.trim()) {
      return { ok: false, reason: 'invalid_compensation_schema' };
    }
    return { ok: true, record: parsed, legacy: base.legacy };
  }

  function parseAndVerifyQuarantineLine(entry) {
    const base = parseAndVerifyFramedJsonLine(entry);
    if (!base.ok) {
      return { ok: false, reason: `quarantine_${base.reason}` };
    }
    const parsed = base.record;
    if (typeof parsed.fragmentSha256 !== 'string' || !parsed.fragmentSha256.trim()) {
      return { ok: false, reason: 'quarantine_missing_fragment_sha256' };
    }
    if (base.legacy) {
      // 向后兼容旧格式隔离记录（无 _fmt/_len/_crc）：须满足基本 corrupt_evidence 结构与字段类型
      if (parsed.recordType !== undefined && parsed.recordType !== 'corrupt_evidence') {
        return { ok: false, reason: 'quarantine_invalid_record_type' };
      }
      if (parsed.byteOffset !== undefined && (!Number.isSafeInteger(parsed.byteOffset) || parsed.byteOffset < 0)) {
        return { ok: false, reason: 'quarantine_invalid_schema' };
      }
      if (parsed.byteLength !== undefined && (!Number.isSafeInteger(parsed.byteLength) || parsed.byteLength < 0)) {
        return { ok: false, reason: 'quarantine_invalid_schema' };
      }
      if (parsed.reason !== undefined && (typeof parsed.reason !== 'string' || !parsed.reason.trim())) {
        return { ok: false, reason: 'quarantine_invalid_schema' };
      }
      return { ok: true, record: parsed, legacy: true };
    }
    // 新格式（xunwei-comp-v2）隔离记录：校验必填字段与完整性封装
    if (parsed.recordType !== 'corrupt_evidence') {
      return { ok: false, reason: 'quarantine_invalid_record_type' };
    }
    if (
      typeof parsed.compensationId !== 'string' || !parsed.compensationId.trim() ||
      typeof parsed.reason !== 'string' || !parsed.reason.trim() ||
      typeof parsed.ts !== 'string' || !parsed.ts.trim() ||
      !Number.isSafeInteger(parsed.byteOffset) || parsed.byteOffset < 0 ||
      !Number.isSafeInteger(parsed.byteLength) || parsed.byteLength < 0
    ) {
      return { ok: false, reason: 'quarantine_invalid_schema' };
    }
    return { ok: true, record: parsed, legacy: false };
  }

  function makeQuarantineCorruptHash(byteOffset, rawLineBuf) {
    const lineBuf = Buffer.isBuffer(rawLineBuf) ? rawLineBuf : Buffer.from(String(rawLineBuf ?? ''), 'utf8');
    const safeOffset = Number.isSafeInteger(byteOffset) && byteOffset >= 0 ? byteOffset : 0;
    return sha256Hex(`quarantine-corrupt-line:${safeOffset}:${sha256Hex(lineBuf)}`);
  }

  function makeQuarantineReadErrorHash(errCode) {
    const fileLabel = corruptLogPath ? basename(corruptLogPath) : 'corrupt.jsonl';
    return sha256Hex(`quarantine-read-error:${fileLabel}:${errCode || 'UNKNOWN'}`);
  }

  function verifyQuarantineRecordOnDisk(expectedFragmentSha256, expectedFramedRecord = null) {
    const verifyBuf = readBufferFromDisk(corruptLogPath);
    const verifyEntries = scanCompensationBuffer(verifyBuf);
    if (expectedFramedRecord) {
      let lastNonEmpty = null;
      for (let i = verifyEntries.length - 1; i >= 0; i -= 1) {
        if (!verifyEntries[i].isEmpty) {
          lastNonEmpty = verifyEntries[i];
          break;
        }
      }
      if (!lastNonEmpty) {
        return { ok: false, reason: 'quarantine_missing_written_record', entry: null };
      }
      const verdict = parseAndVerifyQuarantineLine(lastNonEmpty);
      if (!verdict.ok) {
        return { ok: false, reason: verdict.reason, entry: lastNonEmpty };
      }
      if (
        verdict.legacy ||
        verdict.record._fmt !== COMP_RECORD_FORMAT ||
        verdict.record._len !== expectedFramedRecord._len ||
        verdict.record._crc !== expectedFramedRecord._crc ||
        verdict.record.fragmentSha256 !== expectedFragmentSha256 ||
        verdict.record.compensationId !== expectedFramedRecord.compensationId
      ) {
        return { ok: false, reason: 'quarantine_post_write_checksum_mismatch', entry: lastNonEmpty };
      }
      return { ok: true, record: verdict.record, entry: lastNonEmpty };
    }

    for (let i = verifyEntries.length - 1; i >= 0; i -= 1) {
      const entry = verifyEntries[i];
      if (entry.isEmpty) continue;
      const verdict = parseAndVerifyQuarantineLine(entry);
      if (
        verdict.ok &&
        !verdict.legacy &&
        verdict.record._fmt === COMP_RECORD_FORMAT &&
        verdict.record.fragmentSha256 === expectedFragmentSha256
      ) {
        return { ok: true, record: verdict.record, entry };
      }
    }
    return { ok: false, reason: 'quarantine_record_not_found', entry: null };
  }

  function fsyncExistingQuarantineFile() {
    let verifyFd;
    try {
      verifyFd = compensationFsOps.openSync(corruptLogPath, 'r+');
      try {
        compensationFsOps.fsyncSync(verifyFd);
      } catch (syncErr) {
        if (isUnsupportedFsyncError(syncErr, { isDirectory: false })) {
          compensationHealth.durabilityWarningCount += 1;
          compensationHealth.lastDurabilityWarning = `当前文件系统不支持隔离证据文件 fsync (${syncErr.code})`;
        } else {
          throw syncErr;
        }
      }
      compensationFsOps.closeSync(verifyFd);
      verifyFd = undefined;
      fsyncDirectoryBestEffort(dirname(corruptLogPath));
    } catch (syncErr) {
      if (verifyFd !== undefined) {
        try { compensationFsOps.closeSync(verifyFd); } catch { /* ignore */ }
      }
      throw syncErr;
    }
  }

  function analyzeCompensationTail(rawBuf, entries) {
    let idx = entries.length - 1;
    while (idx >= 0 && entries[idx].isEmpty && entries[idx].hasNewline) {
      idx -= 1;
    }
    if (idx < 0) {
      return { cleanEndOffset: rawBuf.length, trailingCorrupt: [] };
    }
    const lastVerdict = parseAndVerifyCompensationLine(entries[idx]);
    if (lastVerdict.ok) {
      return { cleanEndOffset: rawBuf.length, trailingCorrupt: [] };
    }
    const trailingCorrupt = [];
    let cleanEndOffset = 0;
    for (let i = idx; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry.isEmpty && entry.hasNewline) {
        continue;
      }
      const v = parseAndVerifyCompensationLine(entry);
      if (v.ok) {
        cleanEndOffset = entry.endOffset;
        break;
      }
      trailingCorrupt.unshift({ entry, reason: v.reason });
    }
    return { cleanEndOffset, trailingCorrupt };
  }

  function fsyncDirectoryBestEffort(dirPath) {
    let dirFd;
    try {
      dirFd = compensationFsOps.openSync(dirPath, 'r');
      compensationFsOps.fsyncSync(dirFd);
    } catch (dirSyncErr) {
      if (isUnsupportedFsyncError(dirSyncErr, { isDirectory: true })) {
        compensationHealth.durabilityWarningCount += 1;
        compensationHealth.lastDurabilityWarning = `当前文件系统不支持审计补偿目录 fsync (${dirSyncErr.code})`;
      } else {
        throw dirSyncErr;
      }
    } finally {
      if (dirFd !== undefined) {
        try { compensationFsOps.closeSync(dirFd); } catch { /* ignore */ }
      }
    }
  }

  function updateCompensationHealthSummary() {
    let unpersistedPending = 0;
    if (compensationLogPath) {
      for (const item of pendingCompensationMap.values()) {
        if (!item.persisted) {
          unpersistedPending += 1;
        }
      }
    }
    const unpersistedResolutions = compensationLogPath ? unpersistedResolutionsMap.size : 0;
    const totalUnpersisted = unpersistedPending + unpersistedResolutions;

    let isolatedCount = 0;
    const evidenceList = [];
    for (const ev of corruptEvidenceByHash.values()) {
      if (ev.isolated) isolatedCount += 1;
      evidenceList.push({
        fragmentSha256: ev.fragmentSha256,
        reason: ev.reason,
        byteOffset: ev.byteOffset,
        byteLength: ev.byteLength,
        expectedBytes: ev.expectedBytes ?? null,
        compensationId: ev.compensationId ?? null,
        isolated: Boolean(ev.isolated),
        legacy: Boolean(ev.legacy),
        detectedAt: ev.detectedAt,
        isolatedAt: ev.isolatedAt ?? null,
        quarantinePath: ev.quarantinePath ?? null,
      });
    }

    compensationHealth.pendingCount = pendingCompensationMap.size;
    compensationHealth.unpersistedPendingCount = unpersistedPending;
    compensationHealth.unpersistedResolutionCount = unpersistedResolutions;
    compensationHealth.unpersistedCount = totalUnpersisted;
    compensationHealth.corruptRecordCount = corruptEvidenceByHash.size;
    compensationHealth.parseErrorCount = corruptEvidenceByHash.size;
    compensationHealth.isolatedTailCount = isolatedCount;
    compensationHealth.corruptEvidence = evidenceList.slice(-20);
    // P1-09-R3 / R4-N01：历史未持久化补偿记录、未持久化处理终态或任何损坏/不完整记录未处置前，健康状态绝不提前恢复正常
    compensationHealth.healthy = (
      compensationHealth.consecutiveWriteFailures === 0 &&
      compensationHealth.parseErrorCount === 0 &&
      compensationHealth.corruptRecordCount === 0 &&
      totalUnpersisted === 0
    );
  }

  function emitCorruptCompensationAudit(evidence, stage) {
    const fileLogger = getAuditLogger();
    if (fileLogger && typeof fileLogger.log === 'function') {
      try {
        fileLogger.log({
          actor: 'system/auth',
          action: 'auth.audit.compensation.corrupt',
          target: evidence.compensationId ? `compensation:${evidence.compensationId}` : 'compensation:file',
          detail: {
            stage,
            reason: evidence.reason,
            compensationId: evidence.compensationId ?? null,
            byteOffset: evidence.byteOffset,
            byteLength: evidence.byteLength,
            expectedBytes: evidence.expectedBytes ?? null,
            fragmentSha256: evidence.fragmentSha256,
            quarantinePath: evidence.quarantinePath ?? null,
            isolated: Boolean(evidence.isolated),
            corruptCount: corruptEvidenceByHash.size,
            outcome: 'failure',
          },
        });
      } catch { /* ignore */ }
    }
  }

  function recordCorruptCompensationFragment({
    reason,
    rawBuf,
    byteOffset = 0,
    expectedBytes = null,
    compensationId = null,
    currentNow = now(),
    isolated = false,
    legacy = false,
    quarantinePath = null,
    emitLog = true,
    fragmentSha256Override = null,
    errorLabel = '审计补偿文件',
  }) {
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf ?? ''), 'utf8');
    const fragmentSha256 = (typeof fragmentSha256Override === 'string' && fragmentSha256Override.trim())
      ? fragmentSha256Override.trim()
      : sha256Hex(buf);
    const existing = corruptEvidenceByHash.get(fragmentSha256);
    const nowIsoStr = currentNow.toISOString();
    const redactedPreview = redactSensitiveText(buf.toString('utf8'), 160);

    if (existing) {
      let changed = false;
      if (isolated && !existing.isolated) {
        existing.isolated = true;
        existing.isolatedAt = nowIsoStr;
        changed = true;
      }
      if (quarantinePath && !existing.quarantinePath) {
        existing.quarantinePath = quarantinePath;
        changed = true;
      }
      if (compensationId && !existing.compensationId) {
        existing.compensationId = compensationId;
      }
      if (changed) {
        compensationHealth.lastCorruptError = `${errorLabel}存在不完整/损坏记录 (${existing.reason}，已隔离留证)`;
        compensationHealth.lastCorruptAt = nowIsoStr;
        updateCompensationHealthSummary();
        if (emitLog) {
          emitCorruptCompensationAudit(existing, 'isolated');
        }
      }
      return existing;
    }

    const evidence = {
      fragmentSha256,
      reason: String(reason || 'corrupt_record'),
      byteOffset: Number.isSafeInteger(byteOffset) ? byteOffset : 0,
      byteLength: buf.length,
      expectedBytes: Number.isSafeInteger(expectedBytes) ? expectedBytes : null,
      compensationId: compensationId || null,
      redactedPreview,
      isolated: Boolean(isolated),
      legacy: Boolean(legacy),
      detectedAt: nowIsoStr,
      isolatedAt: isolated ? nowIsoStr : null,
      quarantinePath: quarantinePath || null,
    };
    corruptEvidenceByHash.set(fragmentSha256, evidence);
    compensationHealth.lastCorruptError = `${errorLabel}检测到不完整/损坏记录 (${evidence.reason}, bytes=${evidence.byteLength}, sha256=${fragmentSha256.slice(0, 12)})`;
    compensationHealth.lastCorruptAt = nowIsoStr;
    compensationHealth.lastWriteError = compensationHealth.lastCorruptError;
    compensationHealth.lastWriteFailureAt = nowIsoStr;
    updateCompensationHealthSummary();

    if (emitLog) {
      emitCorruptCompensationAudit(evidence, isolated ? 'isolated' : 'detected');
      console.error(`[auth] 检测到${errorLabel}不完整/损坏记录 (${evidence.reason}, offset=${evidence.byteOffset}, bytes=${evidence.byteLength}, sha256=${fragmentSha256.slice(0, 12)})`);
    }
    return evidence;
  }

  function recordQuarantineFailure(err, evidence = null, currentNow = now()) {
    const safeMsg = redactSensitiveText(err?.message || String(err), 200);
    const errCode = err && typeof err.code === 'string' ? err.code : null;
    const nowIsoStr = currentNow.toISOString();
    compensationHealth.writeFailCount += 1;
    compensationHealth.consecutiveWriteFailures += 1;
    compensationHealth.lastWriteError = safeMsg;
    compensationHealth.lastWriteErrorCode = errCode;
    compensationHealth.lastWriteFailureAt = nowIsoStr;
    compensationHealth.lastCorruptError = `隔离留证文件持久化/校验失败 (${safeMsg})`;
    compensationHealth.lastCorruptAt = nowIsoStr;
    if (corruptLogPath) {
      compensationHealth.quarantinePath = corruptLogPath;
    }
    updateCompensationHealthSummary();
    if (evidence) {
      emitCorruptCompensationAudit(evidence, 'quarantine_failed');
    }
    console.error('[auth] 审计补偿隔离留证持久化/校验失败（保留活跃文件原状不截断）:', safeMsg);
  }

  function loadQuarantinedEvidenceFromDisk(currentNow = now()) {
    if (!corruptLogPath || !compensationFsOps.existsSync(corruptLogPath)) {
      return { ok: true, loaded: 0, corruptLines: 0, readError: null };
    }
    let rawBuf;
    try {
      rawBuf = readBufferFromDisk(corruptLogPath);
    } catch (readErr) {
      const safeMsg = redactSensitiveText(readErr?.message || String(readErr), 200);
      const errCode = readErr && typeof readErr.code === 'string' ? readErr.code : null;
      compensationHealth.quarantinePath = corruptLogPath;
      compensationHealth.lastWriteErrorCode = errCode;
      recordCorruptCompensationFragment({
        reason: 'quarantine_read_error',
        rawBuf: Buffer.from(safeMsg, 'utf8'),
        byteOffset: 0,
        currentNow,
        isolated: false,
        quarantinePath: corruptLogPath,
        fragmentSha256Override: makeQuarantineReadErrorHash(errCode),
        errorLabel: '隔离留证文件',
      });
      return { ok: false, loaded: 0, corruptLines: 0, readError: readErr };
    }

    let loaded = 0;
    let corruptLines = 0;
    const entries = scanCompensationBuffer(rawBuf);
    for (const entry of entries) {
      if (entry.isEmpty && entry.hasNewline) continue;
      const verdict = parseAndVerifyQuarantineLine(entry);
      if (!verdict.ok) {
        corruptLines += 1;
        compensationHealth.quarantinePath = corruptLogPath;
        recordCorruptCompensationFragment({
          reason: verdict.reason,
          rawBuf: entry.rawLineBuf,
          byteOffset: entry.startOffset,
          currentNow,
          isolated: false,
          quarantinePath: corruptLogPath,
          fragmentSha256Override: makeQuarantineCorruptHash(entry.startOffset, entry.rawLineBuf),
          errorLabel: '隔离留证文件',
        });
        continue;
      }
      const parsed = verdict.record;
      const hash = parsed.fragmentSha256.trim();
      quarantinedCorruptHashes.add(hash);
      if (!verdict.legacy) {
        quarantinedFramedHashes.add(hash);
      }
      compensationHealth.quarantinePath = corruptLogPath;
      if (!corruptEvidenceByHash.has(hash)) {
        const isolatedAtStr = typeof parsed.isolatedAt === 'string' ? parsed.isolatedAt : currentNow.toISOString();
        corruptEvidenceByHash.set(hash, {
          fragmentSha256: hash,
          reason: String(parsed.reason || 'quarantined_corrupt_record'),
          byteOffset: Number.isSafeInteger(parsed.byteOffset) ? parsed.byteOffset : 0,
          byteLength: Number.isSafeInteger(parsed.byteLength) ? parsed.byteLength : 0,
          expectedBytes: Number.isSafeInteger(parsed.expectedBytes) ? parsed.expectedBytes : null,
          compensationId: parsed.compensationId || null,
          redactedPreview: redactSensitiveText(String(parsed.redactedPreview || ''), 160),
          isolated: true,
          legacy: Boolean(verdict.legacy),
          detectedAt: typeof parsed.detectedAt === 'string' ? parsed.detectedAt : (typeof parsed.ts === 'string' ? parsed.ts : currentNow.toISOString()),
          isolatedAt: isolatedAtStr,
          quarantinePath: corruptLogPath,
        });
        if (corruptLines === 0) {
          compensationHealth.lastCorruptError = `已加载历史隔离损坏补偿证据 (${parsed.reason || 'corrupt'}${verdict.legacy ? ', legacy' : ''}, sha256=${hash.slice(0, 12)})`;
          compensationHealth.lastCorruptAt = isolatedAtStr;
        }
      }
      loaded += 1;
    }
    updateCompensationHealthSummary();
    return { ok: true, loaded, corruptLines, readError: null };
  }

  function persistCorruptEvidenceToQuarantine(evidence, currentNow = now()) {
    if (!corruptLogPath) return false;
    const loadRes = loadQuarantinedEvidenceFromDisk(currentNow);
    if (!loadRes.ok && loadRes.readError) {
      throw loadRes.readError;
    }
    if (quarantinedFramedHashes.has(evidence.fragmentSha256)) {
      if (!verifiedDurableQuarantineHashes.has(evidence.fragmentSha256)) {
        fsyncExistingQuarantineFile();
      }
      const existingCheck = verifyQuarantineRecordOnDisk(evidence.fragmentSha256, null);
      if (existingCheck.ok) {
        verifiedDurableQuarantineHashes.add(evidence.fragmentSha256);
        compensationHealth.quarantinePath = corruptLogPath;
        return true;
      }
      quarantinedFramedHashes.delete(evidence.fragmentSha256);
      verifiedDurableQuarantineHashes.delete(evidence.fragmentSha256);
    }

    const dirPath = dirname(corruptLogPath);
    const quarantineRecord = buildFramedCompensationRecord({
      recordType: 'corrupt_evidence',
      compensationId: evidence.compensationId || `corrupt:${evidence.fragmentSha256.slice(0, 16)}`,
      action: 'auth.audit.compensation.corrupt',
      ts: evidence.detectedAt || currentNow.toISOString(),
      detectedAt: evidence.detectedAt || currentNow.toISOString(),
      isolatedAt: currentNow.toISOString(),
      sourceFile: basename(compensationLogPath),
      reason: evidence.reason,
      byteOffset: evidence.byteOffset,
      byteLength: evidence.byteLength,
      expectedBytes: evidence.expectedBytes ?? null,
      fragmentSha256: evidence.fragmentSha256,
      redactedPreview: evidence.redactedPreview,
    });
    const qBuf = Buffer.from(`${JSON.stringify(quarantineRecord)}\n`, 'utf8');
    // 写盘前自检单条隔离记录封装与完整性校验，杜绝写入不可解析记录
    const preCheckEntries = scanCompensationBuffer(qBuf);
    const preCheckVerdict = preCheckEntries.length === 1 ? parseAndVerifyQuarantineLine(preCheckEntries[0]) : { ok: false };
    if (!preCheckVerdict.ok || preCheckVerdict.legacy) {
      const invalidErr = new Error('隔离留证记录序列化完整性自检失败，拒绝写盘');
      invalidErr.code = 'ERR_QUARANTINE_INVALID_RECORD';
      throw invalidErr;
    }

    let qFd;
    let written = 0;
    let needsLeadingNewline = false;
    let recordStartOffset = 0;
    let writeBuf = qBuf;
    try {
      compensationFsOps.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      if (compensationFsOps.existsSync(corruptLogPath)) {
        const existingBuf = readBufferFromDisk(corruptLogPath);
        if (existingBuf.length > 0 && existingBuf[existingBuf.length - 1] !== 0x0a) {
          needsLeadingNewline = true;
          writeBuf = Buffer.concat([Buffer.from('\n', 'utf8'), qBuf]);
          recordStartOffset = existingBuf.length + 1;
        } else {
          recordStartOffset = existingBuf.length;
        }
      }

      qFd = compensationFsOps.openSync(corruptLogPath, 'a', 0o600);
      while (written < writeBuf.length) {
        const n = compensationFsOps.writeSync(qFd, writeBuf, written, writeBuf.length - written);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error('写入损坏补偿隔离证据字节数为 0');
        }
        written += n;
      }
      try {
        compensationFsOps.fsyncSync(qFd);
      } catch (syncErr) {
        if (isUnsupportedFsyncError(syncErr, { isDirectory: false })) {
          compensationHealth.durabilityWarningCount += 1;
          compensationHealth.lastDurabilityWarning = `当前文件系统不支持隔离证据文件 fsync (${syncErr.code})`;
        } else {
          throw syncErr;
        }
      }
      compensationFsOps.closeSync(qFd);
      qFd = undefined;
      if (process.platform !== 'win32') {
        try { compensationFsOps.chmodSync(corruptLogPath, 0o600); } catch { /* ignore */ }
      }
      fsyncDirectoryBestEffort(dirPath);

      // 落盘后回读校验：确认刚追加的隔离记录完整、带换行分隔、可独立解析、_fmt/_len/_crc 校验通过且 fragmentSha256 一致（R5-N01）
      const verifyRes = verifyQuarantineRecordOnDisk(evidence.fragmentSha256, quarantineRecord);
      if (!verifyRes.ok) {
        if (verifyRes.entry) {
          recordCorruptCompensationFragment({
            reason: verifyRes.reason,
            rawBuf: verifyRes.entry.rawLineBuf,
            byteOffset: verifyRes.entry.startOffset,
            expectedBytes: qBuf.length,
            compensationId: quarantineRecord.compensationId,
            currentNow,
            isolated: false,
            quarantinePath: corruptLogPath,
            fragmentSha256Override: makeQuarantineCorruptHash(verifyRes.entry.startOffset, verifyRes.entry.rawLineBuf),
            errorLabel: '隔离留证文件',
          });
        }
        const verifyErr = new Error(`隔离留证记录落盘回读完整性校验失败 (${verifyRes.reason})`);
        verifyErr.code = 'ERR_QUARANTINE_VERIFY_FAILED';
        throw verifyErr;
      }

      quarantinedCorruptHashes.add(evidence.fragmentSha256);
      quarantinedFramedHashes.add(evidence.fragmentSha256);
      verifiedDurableQuarantineHashes.add(evidence.fragmentSha256);
      compensationHealth.quarantinePath = corruptLogPath;
      return true;
    } catch (qErr) {
      if (qFd !== undefined) {
        try { compensationFsOps.closeSync(qFd); } catch { /* ignore */ }
      }
      if (written > 0 && written < writeBuf.length) {
        const leadingPrefixLen = needsLeadingNewline ? 1 : 0;
        const partialQWritten = written - leadingPrefixLen;
        if (partialQWritten > 0) {
          const partialBuf = qBuf.subarray(0, partialQWritten);
          recordCorruptCompensationFragment({
            reason: 'quarantine_partial_write',
            rawBuf: partialBuf,
            byteOffset: recordStartOffset,
            expectedBytes: qBuf.length,
            compensationId: quarantineRecord.compensationId,
            currentNow,
            isolated: false,
            quarantinePath: corruptLogPath,
            fragmentSha256Override: makeQuarantineCorruptHash(recordStartOffset, partialBuf),
            errorLabel: '隔离留证文件',
          });
        }
      }
      throw qErr;
    }
  }

  function isolateCorruptCompensationTail(rawBuf, entries, currentNow = now()) {
    const { cleanEndOffset, trailingCorrupt } = analyzeCompensationTail(rawBuf, entries);
    if (trailingCorrupt.length === 0 && cleanEndOffset === rawBuf.length) {
      return { isolated: false, cleanEndOffset: rawBuf.length, isolatedCount: 0 };
    }
    const recordedEvidences = [];
    for (const { entry, reason } of trailingCorrupt) {
      const ev = recordCorruptCompensationFragment({
        reason,
        rawBuf: entry.rawLineBuf,
        byteOffset: entry.startOffset,
        currentNow,
        isolated: false,
      });
      // 顺序闸门（R5-N01）：只有隔离证据写入 + fsync + 写后回读校验全部确认成功后，才允许截断活跃文件残缺尾部
      const persisted = persistCorruptEvidenceToQuarantine(ev, currentNow);
      if (!persisted) {
        const gateErr = new Error('隔离留证路径未就绪，拒绝截断活跃补偿文件残缺尾部');
        gateErr.code = 'ERR_QUARANTINE_UNAVAILABLE';
        throw gateErr;
      }
      recordedEvidences.push(ev);
    }

    let truncFd;
    try {
      truncFd = compensationFsOps.openSync(compensationLogPath, 'r+');
      compensationFsOps.ftruncateSync(truncFd, cleanEndOffset);
      try {
        compensationFsOps.fsyncSync(truncFd);
      } catch (syncErr) {
        if (isUnsupportedFsyncError(syncErr, { isDirectory: false })) {
          compensationHealth.durabilityWarningCount += 1;
          compensationHealth.lastDurabilityWarning = `当前文件系统不支持审计补偿文件截断 fsync (${syncErr.code})`;
        } else {
          throw syncErr;
        }
      }
      compensationFsOps.closeSync(truncFd);
      truncFd = undefined;
      fsyncDirectoryBestEffort(dirname(compensationLogPath));
    } catch (truncErr) {
      if (truncFd !== undefined) {
        try { compensationFsOps.closeSync(truncFd); } catch { /* ignore */ }
      }
      throw truncErr;
    }

    const isolatedAtIso = currentNow.toISOString();
    for (const ev of recordedEvidences) {
      const tracked = corruptEvidenceByHash.get(ev.fragmentSha256);
      if (tracked) {
        tracked.isolated = true;
        tracked.isolatedAt = isolatedAtIso;
        tracked.quarantinePath = corruptLogPath;
        emitCorruptCompensationAudit(tracked, 'isolated');
      }
    }
    compensationHealth.lastCorruptError = `审计补偿文件不完整/损坏尾部已隔离留证 (${recordedEvidences.length} 条)`;
    compensationHealth.lastCorruptAt = isolatedAtIso;
    compensationHealth.quarantinePath = corruptLogPath;
    updateCompensationHealthSummary();
    return { isolated: true, cleanEndOffset, isolatedCount: recordedEvidences.length };
  }

  function ensureCleanCompensationTail(currentNow = now()) {
    if (!compensationLogPath || !compensationFsOps.existsSync(compensationLogPath)) {
      return { cleanEndOffset: 0, isolated: false };
    }
    const rawBuf = readBufferFromDisk(compensationLogPath);
    if (rawBuf.length === 0) {
      return { cleanEndOffset: 0, isolated: false };
    }
    const entries = scanCompensationBuffer(rawBuf);
    const res = isolateCorruptCompensationTail(rawBuf, entries, currentNow);
    return { cleanEndOffset: res.cleanEndOffset, isolated: res.isolated };
  }

  function appendCompensationRecordToDisk(record, currentNow = now()) {
    if (!compensationLogPath) {
      return { ok: false, error: null, code: null, skipped: true };
    }
    const dirPath = dirname(compensationLogPath);
    const framedRecord = buildFramedCompensationRecord(record);
    const payloadBuf = Buffer.from(`${JSON.stringify(framedRecord)}\n`, 'utf8');
    // 写盘前自检单条记录格式与完整性校验，杜绝写入不可解析记录
    const preCheckEntries = scanCompensationBuffer(payloadBuf);
    if (preCheckEntries.length !== 1 || !parseAndVerifyCompensationLine(preCheckEntries[0]).ok) {
      const errMsg = '审计补偿记录序列化完整性自检失败，拒绝写盘';
      compensationHealth.writeFailCount += 1;
      compensationHealth.consecutiveWriteFailures += 1;
      compensationHealth.lastWriteError = errMsg;
      compensationHealth.lastWriteFailureAt = currentNow.toISOString();
      updateCompensationHealthSummary();
      return { ok: false, error: errMsg, code: 'ERR_COMPENSATION_INVALID_RECORD', skipped: false };
    }

    let fd;
    let written = 0;
    let startOffset = 0;
    try {
      compensationFsOps.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      // 追加前先检查并隔离修复历史不完整/损坏尾部（先写隔离留证文件并 fsync，再截断修复活跃文件），
      // 防止新记录拼接到残缺尾部导致连带损坏与误报持久化成功（R4-N01）
      const tailState = ensureCleanCompensationTail(currentNow);
      startOffset = tailState.cleanEndOffset;

      fd = compensationFsOps.openSync(compensationLogPath, 'a', 0o600);
      while (written < payloadBuf.length) {
        const bytesWritten = compensationFsOps.writeSync(fd, payloadBuf, written, payloadBuf.length - written);
        if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
          throw new Error('写入审计补偿记录字节数为 0');
        }
        written += bytesWritten;
      }
      try {
        compensationFsOps.fsyncSync(fd);
      } catch (syncErr) {
        if (isUnsupportedFsyncError(syncErr, { isDirectory: false })) {
          compensationHealth.durabilityWarningCount += 1;
          compensationHealth.lastDurabilityWarning = `当前文件系统不支持审计补偿文件 fsync (${syncErr.code})`;
        } else {
          throw syncErr;
        }
      }
      compensationFsOps.closeSync(fd);
      fd = undefined;

      if (process.platform !== 'win32') {
        try { compensationFsOps.chmodSync(compensationLogPath, 0o600); } catch { /* ignore */ }
      }

      fsyncDirectoryBestEffort(dirPath);

      // 落盘后回读尾部校验：确认刚写入记录带完整换行分隔、可独立解析且长度/SHA-256 校验和完全匹配，
      // 杜绝任何不可解析或被静默截断/污染的记录误报 persisted=true（R4-N01）
      const verifyBuf = readBufferFromDisk(compensationLogPath);
      const verifyEntries = scanCompensationBuffer(verifyBuf);
      let lastNonEmpty = null;
      for (let i = verifyEntries.length - 1; i >= 0; i -= 1) {
        if (!verifyEntries[i].isEmpty) {
          lastNonEmpty = verifyEntries[i];
          break;
        }
      }
      const verifyVerdict = lastNonEmpty ? parseAndVerifyCompensationLine(lastNonEmpty) : { ok: false, reason: 'missing_written_record' };
      if (
        !verifyVerdict.ok ||
        verifyVerdict.record._crc !== framedRecord._crc ||
        verifyVerdict.record._len !== framedRecord._len ||
        verifyVerdict.record.compensationId !== framedRecord.compensationId
      ) {
        if (lastNonEmpty) {
          recordCorruptCompensationFragment({
            reason: verifyVerdict.ok ? 'post_write_checksum_mismatch' : verifyVerdict.reason,
            rawBuf: lastNonEmpty.rawLineBuf,
            byteOffset: lastNonEmpty.startOffset,
            expectedBytes: payloadBuf.length,
            compensationId: record?.compensationId || null,
            currentNow,
            isolated: false,
          });
        }
        const verifyErr = new Error('审计补偿记录落盘校验失败：写入记录不可独立完整解析或校验和不匹配');
        verifyErr.code = 'ERR_COMPENSATION_VERIFY_FAILED';
        throw verifyErr;
      }

      compensationHealth.consecutiveWriteFailures = 0;
      compensationHealth.lastWriteSuccessAt = currentNow.toISOString();
      updateCompensationHealthSummary();
      return { ok: true, error: null, code: null, skipped: false };
    } catch (fsErr) {
      if (fd !== undefined) {
        try { compensationFsOps.closeSync(fd); } catch { /* ignore */ }
      }
      const isPartialWrite = written > 0 && written < payloadBuf.length;
      if (isPartialWrite) {
        recordCorruptCompensationFragment({
          reason: 'partial_write',
          rawBuf: payloadBuf.subarray(0, written),
          byteOffset: startOffset,
          expectedBytes: payloadBuf.length,
          compensationId: record?.compensationId || null,
          currentNow,
          isolated: false,
        });
      }
      const safeMsg = redactSensitiveText(fsErr?.message || String(fsErr), 200);
      const errCode = fsErr && typeof fsErr.code === 'string' ? fsErr.code : null;
      compensationHealth.writeFailCount += 1;
      compensationHealth.consecutiveWriteFailures += 1;
      compensationHealth.lastWriteError = safeMsg;
      compensationHealth.lastWriteErrorCode = errCode;
      compensationHealth.lastWriteFailureAt = currentNow.toISOString();
      updateCompensationHealthSummary();
      console.error('[auth] 写入审计补偿记录失败:', safeMsg);
      return { ok: false, error: safeMsg, code: errCode, skipped: false, partialWrite: isPartialWrite };
    }
  }

  function syncCompensationsFromDisk(currentNow = now(), { initial = false } = {}) {
    loadQuarantinedEvidenceFromDisk(currentNow);
    if (!compensationLogPath || !compensationFsOps.existsSync(compensationLogPath)) {
      if (initial) {
        compensationHealth.loadedFromDiskCount = 0;
      }
      updateCompensationHealthSummary();
      return { loaded: 0, parseErrors: compensationHealth.parseErrorCount, corruptCount: compensationHealth.corruptRecordCount };
    }
    let rawBuf;
    try {
      rawBuf = readBufferFromDisk(compensationLogPath);
    } catch (fsErr) {
      const safeMsg = redactSensitiveText(fsErr?.message || String(fsErr), 200);
      const errCode = fsErr && typeof fsErr.code === 'string' ? fsErr.code : null;
      compensationHealth.writeFailCount += 1;
      compensationHealth.consecutiveWriteFailures += 1;
      compensationHealth.lastWriteError = safeMsg;
      compensationHealth.lastWriteErrorCode = errCode;
      compensationHealth.lastWriteFailureAt = currentNow.toISOString();
      updateCompensationHealthSummary();
      console.error('[auth] 读取审计补偿记录失败:', safeMsg);
      return { loaded: 0, parseErrors: 1, corruptCount: compensationHealth.corruptRecordCount };
    }

    const diskPending = new Map();
    const diskFlushed = new Set();
    let corruptInScan = 0;
    const entries = scanCompensationBuffer(rawBuf);
    const tailAnalysis = analyzeCompensationTail(rawBuf, entries);
    const trailingStartOffsets = new Set(tailAnalysis.trailingCorrupt.map(item => item.entry.startOffset));
    for (const entry of entries) {
      if (entry.isEmpty && entry.hasNewline) continue;
      const verdict = parseAndVerifyCompensationLine(entry);
      if (!verdict.ok) {
        corruptInScan += 1;
        const ev = recordCorruptCompensationFragment({
          reason: verdict.reason,
          rawBuf: entry.rawLineBuf,
          byteOffset: entry.startOffset,
          currentNow,
          isolated: false,
        });
        // 尾部损坏交由 isolateCorruptCompensationTail 统一执行「隔离持久化+回读校验 -> 截断」顺序闸门；
        // 中段损坏（不可截断）在此单独尝试留证，失败时明确记告警与错误日志，不静默吞错
        if (!trailingStartOffsets.has(entry.startOffset)) {
          try {
            const persisted = persistCorruptEvidenceToQuarantine(ev, currentNow);
            if (persisted) {
              const tracked = corruptEvidenceByHash.get(ev.fragmentSha256);
              if (tracked && !tracked.isolated) {
                tracked.isolated = true;
                tracked.isolatedAt = currentNow.toISOString();
                tracked.quarantinePath = corruptLogPath;
                emitCorruptCompensationAudit(tracked, 'isolated');
              }
            }
          } catch (qErr) {
            recordQuarantineFailure(qErr, ev, currentNow);
          }
        }
        continue;
      }
      const parsed = verdict.record;
      const cid = parsed.compensationId.trim();
      if (parsed.status === 'flushed' || parsed.recordType === 'resolution') {
        diskFlushed.add(cid);
        diskPending.delete(cid);
      } else if (!diskFlushed.has(cid) && !diskPending.has(cid)) {
        const actionName = String(parsed.action || 'unknown');
        diskPending.set(cid, {
          recordType: 'compensation',
          compensationId: cid,
          ts: typeof parsed.ts === 'string' ? parsed.ts : currentNow.toISOString(),
          organizationId: typeof parsed.organizationId === 'string' ? parsed.organizationId : orgId,
          storeId: parsed.storeId ?? null,
          actorUserId: parsed.actorUserId ?? null,
          actorLabel: redactSensitiveText(String(parsed.actorLabel || 'anonymous'), 96) || 'anonymous',
          permissionCode: parsed.permissionCode ?? null,
          action: actionName,
          targetType: redactSensitiveText(String(parsed.targetType || 'system'), 64) || 'system',
          targetId: redactSensitiveText(String(parsed.targetId || 'unknown'), 128) || 'unknown',
          outcome: ['success', 'failure', 'denied'].includes(parsed.outcome) ? parsed.outcome : 'success',
          detail: sanitizeDetail(parsed.detail || {}, actionName),
          auditError: redactSensitiveText(String(parsed.auditError || 'unknown_audit_error'), 200),
          status: 'pending',
          persisted: true,
        });
      }
    }

    // 若活跃补偿文件存在不完整/损坏尾部，仅在隔离留证写入+fsync+回读校验全过后才截断活跃文件尾部（R4-N01 / R5-N01）
    if (tailAnalysis.trailingCorrupt.length > 0 || tailAnalysis.cleanEndOffset !== rawBuf.length) {
      try {
        isolateCorruptCompensationTail(rawBuf, entries, currentNow);
      } catch (isoErr) {
        recordQuarantineFailure(isoErr, null, currentNow);
      }
    }

    for (const cid of diskFlushed) {
      flushedCompensationIds.add(cid);
      pendingCompensationMap.delete(cid);
    }
    let loaded = 0;
    for (const [cid, item] of diskPending.entries()) {
      if (!flushedCompensationIds.has(cid) && !pendingCompensationMap.has(cid)) {
        pendingCompensationMap.set(cid, item);
        loaded += 1;
      }
    }
    if (initial) {
      compensationHealth.loadedFromDiskCount = pendingCompensationMap.size;
    }
    updateCompensationHealthSummary();
    return {
      loaded,
      parseErrors: compensationHealth.parseErrorCount,
      corruptCount: compensationHealth.corruptRecordCount,
    };
  }

  function getAuditCompensationHealth() {
    updateCompensationHealthSummary();
    return { ...compensationHealth };
  }

  function notifySecurityWrite() {
    if (onSecurityWrite) onSecurityWrite();
  }

  function recordAuditCompensation({ action, targetType, targetId, actorUser = null, permissionCode = null, storeId = null, detail = {}, outcome = 'success', error }, currentNow = now()) {
    const actionName = String(action || 'unknown');
    const safeActorLabel = redactSensitiveText(formatActor(actorUser), 96) || 'anonymous';
    const safeTargetType = redactSensitiveText(String(targetType || 'system'), 64) || 'system';
    const safeTargetId = redactSensitiveText(String(targetId || 'unknown'), 128) || 'unknown';
    const safeOutcome = ['success', 'failure', 'denied'].includes(outcome) ? outcome : 'success';
    const safeDetail = sanitizeDetail(detail || {}, actionName);
    const safeError = redactSensitiveText(error?.message || String(error || 'unknown_audit_error'), 200);

    const compensation = {
      recordType: 'compensation',
      compensationId: randomUUID(),
      ts: currentNow.toISOString(),
      organizationId: orgId,
      storeId: storeId ?? null,
      actorUserId: actorUser?.userId || null,
      actorLabel: safeActorLabel,
      permissionCode: permissionCode ?? null,
      action: actionName,
      targetType: safeTargetType,
      targetId: safeTargetId,
      outcome: safeOutcome,
      detail: safeDetail,
      auditError: safeError,
      status: 'pending',
    };

    pendingCompensationMap.set(compensation.compensationId, compensation);
    const fileLogger = getAuditLogger();
    if (fileLogger && typeof fileLogger.log === 'function') {
      try {
        fileLogger.log({
          session: actorUser,
          action: 'auth.audit.compensation',
          target: `${safeTargetType}:${safeTargetId}`,
          detail: {
            compensationId: compensation.compensationId,
            originalAction: actionName,
            target: `${safeTargetType}:${safeTargetId}`,
            auditError: safeError,
            outcome: 'failure',
          },
        });
      } catch { /* ignore */ }
    }

    const persistRes = appendCompensationRecordToDisk(compensation, currentNow);
    compensation.persisted = Boolean(persistRes.ok);
    if (!persistRes.ok && !persistRes.skipped) {
      compensation.persistError = persistRes.error;
    }
    updateCompensationHealthSummary();
    console.error(`[auth] SQLite 安全审计写入失败，已落补偿记录 ${compensation.compensationId} (${actionName}):`, safeError);
    return compensation;
  }

  function flushAuditCompensations(currentNow = now()) {
    // 真正读取持久化补偿队列，支持跨重启恢复、重复 flush 幂等去重与历史未持久化欠账可靠补落盘（P1-09-R2 / P1-09-R3）
    syncCompensationsFromDisk(currentNow);
    let flushed = 0;
    let deduplicated = 0;
    let persistFailed = 0;
    let persistedPending = 0;
    let persistedResolutions = 0;

    // 1) 先补持久化此前处理终态（status: 'flushed'）写盘/fsync 失败的历史记录
    if (compensationLogPath && unpersistedResolutionsMap.size > 0) {
      for (const [cid, resolutionRecord] of [...unpersistedResolutionsMap.entries()]) {
        const resPersist = appendCompensationRecordToDisk(resolutionRecord, currentNow);
        if (resPersist.ok) {
          unpersistedResolutionsMap.delete(cid);
          persistedResolutions += 1;
        } else if (!resPersist.skipped) {
          persistFailed += 1;
        }
      }
    }

    if (!isSqlite || pendingCompensationMap.size === 0) {
      compensationHealth.lastFlushAt = currentNow.toISOString();
      updateCompensationHealthSummary();
      return {
        flushed,
        deduplicated,
        remaining: pendingCompensationMap.size,
        persistFailed,
        persistedPending,
        persistedResolutions,
        unpersistedCount: compensationHealth.unpersistedCount,
      };
    }

    const candidates = [...pendingCompensationMap.values()];
    for (const item of candidates) {
      if (flushedCompensationIds.has(item.compensationId)) {
        pendingCompensationMap.delete(item.compensationId);
        deduplicated += 1;
        continue;
      }
      const auditLogId = `comp:${item.compensationId}`;
      try {
        const result = withTransaction(sqliteDb, tx => {
          const existing = tx.get('SELECT id FROM audit_logs WHERE id = ?', [auditLogId]);
          if (existing) {
            return 'deduplicated';
          }
          const auditRepo = createAuditRepository(tx);
          const actorUserId = item.actorUserId && tx.get('SELECT id FROM users WHERE id = ?', [item.actorUserId])
            ? item.actorUserId
            : null;
          auditRepo.appendAuditLog({
            id: auditLogId,
            organizationId: item.organizationId,
            storeId: item.storeId,
            actorUserId,
            actorLabel: item.actorLabel,
            permissionCode: item.permissionCode,
            action: item.action,
            targetType: item.targetType,
            targetId: item.targetId,
            requestId: auditLogId,
            outcome: item.outcome,
            detail: { ...item.detail, compensatedFrom: item.compensationId },
            occurredAt: item.ts,
          }, currentNow);
          return 'flushed';
        });

        flushedCompensationIds.add(item.compensationId);
        pendingCompensationMap.delete(item.compensationId);
        if (result === 'deduplicated') {
          deduplicated += 1;
        } else {
          flushed += 1;
        }
        const resolutionRecord = {
          recordType: 'resolution',
          compensationId: item.compensationId,
          status: 'flushed',
          auditLogId,
          flushedAt: currentNow.toISOString(),
        };
        const resPersist = appendCompensationRecordToDisk(resolutionRecord, currentNow);
        if (resPersist.ok) {
          unpersistedResolutionsMap.delete(item.compensationId);
          persistedResolutions += 1;
        } else if (!resPersist.skipped) {
          unpersistedResolutionsMap.set(item.compensationId, resolutionRecord);
          persistFailed += 1;
        }
      } catch {
        // 审计存储仍异常，保留在待处理队列等待后续人工重放；
        // 若该补偿记录此前写盘/fsync 失败，借本次人工 flush 补落盘并确认 fsync，防止重启丢失
        if (compensationLogPath && !item.persisted) {
          const retryPersist = appendCompensationRecordToDisk({
            recordType: 'compensation',
            compensationId: item.compensationId,
            ts: item.ts,
            organizationId: item.organizationId,
            storeId: item.storeId,
            actorUserId: item.actorUserId,
            actorLabel: item.actorLabel,
            permissionCode: item.permissionCode,
            action: item.action,
            targetType: item.targetType,
            targetId: item.targetId,
            outcome: item.outcome,
            detail: item.detail,
            auditError: item.auditError,
            status: 'pending',
          }, currentNow);
          if (retryPersist.ok) {
            item.persisted = true;
            delete item.persistError;
            persistedPending += 1;
          } else if (!retryPersist.skipped) {
            item.persistError = retryPersist.error;
            persistFailed += 1;
          }
        }
      }
    }
    compensationHealth.lastFlushAt = currentNow.toISOString();
    updateCompensationHealthSummary();
    return {
      flushed,
      deduplicated,
      remaining: pendingCompensationMap.size,
      persistFailed,
      persistedPending,
      persistedResolutions,
      unpersistedCount: compensationHealth.unpersistedCount,
    };
  }

  // 启动时立即加载历史持久化补偿文件（未完成项进入待处理队列，已完成项记入去重集合）
  syncCompensationsFromDisk(now(), { initial: true });

  // 1) 解析兼容门店 / 总部 / 配送账号（启动时及配置重载时共用同一解析逻辑）
  function buildCompatConfig(targetEnv) {
    const currentDemoMode = isDemoMode(targetEnv);
    const currentLogisticsDisabled = isLogisticsDisabledEnv(targetEnv);
    let globalStoreConfigError = null;
    const rawStoreEntries = [];
    const configuredStoreIds = new Set();
    const misconfiguredStoreIds = new Set();

    const mappingInput = options.storeAccounts ?? (trimmed(targetEnv?.STORE_ACCOUNTS) || null);
    if (mappingInput) {
      try {
        const parsed = parseStoreAccountsMapping(mappingInput);
        for (const id of parsed.configuredStoreIds) configuredStoreIds.add(id);
        for (const entry of parsed.entries) {
          if (!entry.user || !entry.pass || entry.storeIds.length === 0) {
            for (const id of entry.storeIds) misconfiguredStoreIds.add(id);
          } else {
            rawStoreEntries.push({
              user: entry.user,
              pass: entry.pass,
              storeIds: entry.storeIds,
              source: 'custom',
              conflict: false,
              category: 'store',
            });
          }
        }
      } catch {
        globalStoreConfigError = 'STORE_ACCOUNTS 配置无效，门店登录已禁用';
      }
    }

    for (const s of catalogStores) {
      const prefix = 'STORE_' + s.id.toUpperCase();
      const user = trimmed(targetEnv?.[prefix + '_USER']);
      const pass = rawPassword(targetEnv?.[prefix + '_PASS']);
      if (user || pass) {
        configuredStoreIds.add(s.id);
        if (user && pass) {
          for (let i = rawStoreEntries.length - 1; i >= 0; i--) {
            if (rawStoreEntries[i].storeIds.length === 1 && rawStoreEntries[i].storeIds[0] === s.id) {
              rawStoreEntries.splice(i, 1);
            }
          }
          misconfiguredStoreIds.delete(s.id);
          rawStoreEntries.push({
            user,
            pass,
            storeIds: [s.id],
            source: 'custom',
            conflict: false,
            category: 'store',
          });
        } else {
          misconfiguredStoreIds.add(s.id);
        }
      }
    }

    if (!globalStoreConfigError && currentDemoMode) {
      for (const s of catalogStores) {
        if (configuredStoreIds.has(s.id)) continue;
        const prefix = 'DEMO_STORE_' + s.id.toUpperCase();
        const demo = { user: trimmed(targetEnv?.[prefix + '_USER']), pass: rawPassword(targetEnv?.[prefix + '_PASS']) };
        if (demo.user && demo.pass) {
          rawStoreEntries.push({
            user: demo.user,
            pass: demo.pass,
            storeIds: [s.id],
            source: 'demo',
            conflict: false,
            category: 'store',
          });
        }
      }
    }

    const hqCfg = resolveSingleAccount(targetEnv?.HQ_USER, targetEnv?.HQ_PASS, targetEnv?.DEMO_HQ_USER, targetEnv?.DEMO_HQ_PASS, currentDemoMode);
    const logisticsCfg = currentLogisticsDisabled
      ? { account: null, misconfigured: false }
      : resolveSingleAccount(targetEnv?.LOGISTICS_USER, targetEnv?.LOGISTICS_PASS, targetEnv?.DEMO_LOGISTICS_USER, targetEnv?.DEMO_LOGISTICS_PASS, currentDemoMode);

    // 2) 校验三类兼容账号及门店账号之间不得共用密码、门店账号之间不得重名（与 P1-02 保持一致）
    const activeLegacyRaw = [
      ...rawStoreEntries,
      ...(hqCfg.account ? [{ ...hqCfg.account, category: 'hq', _ref: hqCfg.account }] : []),
      ...(logisticsCfg.account ? [{ ...logisticsCfg.account, category: 'logistics', _ref: logisticsCfg.account }] : []),
    ];
    for (const entry of activeLegacyRaw) {
      if (RETIRED_DEMO_USERNAMES.has(entry.user.toLowerCase())) {
        entry.conflict = true;
        if (entry._ref) entry._ref.conflict = true;
      }
    }
    for (let i = 0; i < activeLegacyRaw.length; i++) {
      for (let j = i + 1; j < activeLegacyRaw.length; j++) {
        const a = activeLegacyRaw[i];
        const b = activeLegacyRaw[j];
        const samePass = safeEqual(a.pass, b.pass);
        const sameStoreUser = a.category === 'store' && b.category === 'store' && safeEqual(a.user, b.user);
        if (samePass || sameStoreUser) {
          a.conflict = true;
          b.conflict = true;
          if (a._ref) a._ref.conflict = true;
          if (b._ref) b._ref.conflict = true;
        }
      }
    }

    // 立即将环境变量/演示账号密码转为 scrypt 哈希并丢弃明文，不在内存长期保留明文密码
    const storeAccounts = rawStoreEntries.map(entry => {
      const passwordHash = entry.source === 'demo'
        ? hashConfiguredDemoCredential('store', entry.user, entry.pass)
        : hashPassword(entry.pass);
      const roleScopes = entry.storeIds.map(sid => ({
        role: 'store_manager',
        scopeLevel: SCOPE_LEVELS.STORE,
        organizationId: orgId,
        storeId: sid,
      }));
      const rec = {
        id: `usr:store:${entry.user}`,
        user: entry.user,
        username: entry.user,
        displayName: entry.user,
        userType: 'staff',
        passwordHash,
        passwordAlgo: 'scrypt',
        storeIds: entry.storeIds,
        roleScopes,
        deniedPermissions: [...LEGACY_ROLE_COMPAT_MAPPING.store.deniedPermissions],
        source: entry.source,
        demo: entry.source === 'demo',
        conflict: entry.conflict,
        category: 'store',
        status: 'active',
        mfaEnabled: false,
      };
      entry.pass = '';
      return rec;
    });

    let hqAccount = null;
    if (hqCfg.account) {
      const passwordHash = hqCfg.account.source === 'demo'
        ? hashConfiguredDemoCredential('hq', hqCfg.account.user, hqCfg.account.pass)
        : hashPassword(hqCfg.account.pass);
      hqAccount = {
        id: `usr:hq:${hqCfg.account.user}`,
        user: hqCfg.account.user,
        username: hqCfg.account.user,
        displayName: hqCfg.account.user,
        userType: 'staff',
        passwordHash,
        passwordAlgo: 'scrypt',
        roleScopes: LEGACY_ROLE_COMPAT_MAPPING.hq.roles.map(r => ({
          role: r,
          scopeLevel: SCOPE_LEVELS.ORGANIZATION,
          organizationId: orgId,
          storeId: null,
        })),
        deniedPermissions: [...LEGACY_ROLE_COMPAT_MAPPING.hq.deniedPermissions],
        source: hqCfg.account.source,
        demo: hqCfg.account.source === 'demo',
        conflict: hqCfg.account.conflict,
        category: 'hq',
        status: 'active',
        mfaEnabled: false,
      };
      hqCfg.account.pass = '';
    }

    let logisticsAccount = null;
    if (logisticsCfg.account) {
      const passwordHash = logisticsCfg.account.source === 'demo'
        ? hashConfiguredDemoCredential('logistics', logisticsCfg.account.user, logisticsCfg.account.pass)
        : hashPassword(logisticsCfg.account.pass);
      logisticsAccount = {
        id: `usr:logistics:${logisticsCfg.account.user}`,
        user: logisticsCfg.account.user,
        username: logisticsCfg.account.user,
        displayName: logisticsCfg.account.user,
        userType: 'courier',
        passwordHash,
        passwordAlgo: 'scrypt',
        roleScopes: LEGACY_ROLE_COMPAT_MAPPING.logistics.roles.map(r => ({
          role: r,
          scopeLevel: SCOPE_LEVELS.ORGANIZATION,
          organizationId: orgId,
          storeId: null,
        })),
        deniedPermissions: [...LEGACY_ROLE_COMPAT_MAPPING.logistics.deniedPermissions],
        source: logisticsCfg.account.source,
        demo: logisticsCfg.account.source === 'demo',
        conflict: logisticsCfg.account.conflict,
        category: 'logistics',
        status: 'active',
        mfaEnabled: false,
      };
      logisticsCfg.account.pass = '';
    }

    return {
      demoMode: currentDemoMode,
      logisticsDisabled: currentLogisticsDisabled,
      nodeEnv: trimmed(targetEnv?.NODE_ENV).toLowerCase(),
      globalStoreConfigError,
      misconfiguredStoreIds,
      storeAccounts,
      hqCfg,
      hqAccount,
      logisticsCfg,
      logisticsAccount,
    };
  }

  let compat = buildCompatConfig(activeEnv);

  // 3) 解析个人账号配置（AUTH_USERS_JSON 或 options.personalUsers）
  const personalUsersInput = options.personalUsers ?? (trimmed(env?.AUTH_USERS_JSON) || null);
  const configuredPersonalUsers = personalUsersInput
    ? parsePersonalUsersConfig(personalUsersInput, { organizationId: orgId, catalogStores })
    : [];

  // JSON 模式内存注册表（仅存哈希与摘要；SQLite 模式落 002/009 表）
  const memUsersById = new Map();
  const memUsersByUsername = new Map();
  // 会话 Map：严禁以令牌原文为键，必须仅以 SHA-256 64-hex 摘要为键！
  const memSessionsByDigest = new Map();
  const memLoginAttempts = new Map();

  function registerMemUser(u) {
    const record = {
      id: u.id,
      organizationId: u.organizationId || orgId,
      username: u.username ?? null,
      displayName: u.displayName || u.username || '用户',
      userType: u.userType || deriveSessionType(u.roleScopes),
      passwordHash: u.passwordHash ?? null,
      passwordAlgo: u.passwordHash ? 'scrypt' : null,
      mfaEnabled: Boolean(u.mfaEnabled),
      status: u.status || 'active',
      roleScopes: normalizeRoleScopes(u.roleScopes || [], { organizationId: orgId, catalogStores }),
      deniedPermissions: Array.isArray(u.deniedPermissions) ? [...u.deniedPermissions] : [],
      source: u.source || 'personal',
      demo: Boolean(u.demo),
      conflict: Boolean(u.conflict),
      createdAt: u.createdAt || now().toISOString(),
      updatedAt: u.updatedAt || now().toISOString(),
    };
    memUsersById.set(record.id, record);
    if (record.username) {
      memUsersByUsername.set(record.username.toLowerCase(), record);
    }
    return record;
  }

  function collectBootstrapUsers(compatState = compat) {
    return [
      ...compatState.storeAccounts.filter(a => !a.conflict),
      ...(compatState.hqAccount && !compatState.hqAccount.conflict ? [compatState.hqAccount] : []),
      ...(compatState.logisticsAccount && !compatState.logisticsAccount.conflict ? [compatState.logisticsAccount] : []),
      ...configuredPersonalUsers,
    ];
  }

  function syncBootstrapUsers(usersToSync, currentNow = now(), { skipRbacSeed = false } = {}) {
    for (const u of usersToSync) {
      if (!memUsersById.has(u.id)) {
        registerMemUser(u);
      } else {
        const existingMem = memUsersById.get(u.id);
        existingMem.demo = Boolean(u.demo);
        existingMem.source = u.source || existingMem.source;
        existingMem.conflict = Boolean(u.conflict);
      }
    }

    if (isSqlite) {
      if (skipRbacSeed) {
        const readRepo = createAuthRepository(sqliteDb);
        const readCatRepo = createCatalogRepository(sqliteDb);
        const orgMeta = readCatRepo.getOrganizationMetadata(orgId);
        const bootstrappedSet = new Set(
          Array.isArray(orgMeta.rbacBootstrappedUserIds) ? orgMeta.rbacBootstrappedUserIds : []
        );
        const needsWrite = usersToSync.some(u => {
          const existing = readRepo.getUserById(u.id) || (u.username ? readRepo.getUserByUsername(u.username) : null);
          if (!existing) return true;
          if (!existing.passwordHash && u.passwordHash) return true;
          if (!bootstrappedSet.has(existing.id)) return true;
          return false;
        });
        if (!needsWrite) return;
      }
      withTransaction(sqliteDb, tx => {
        const repo = createAuthRepository(tx);
        const catRepo = createCatalogRepository(tx);
        if (!skipRbacSeed) {
          repo.seedRbacCatalog(currentNow);
        }
        const orgMeta = catRepo.getOrganizationMetadata(orgId);
        const bootstrappedSet = new Set(
          Array.isArray(orgMeta.rbacBootstrappedUserIds) ? orgMeta.rbacBootstrappedUserIds : []
        );
        let bootstrapMetaChanged = false;
        for (const u of usersToSync) {
          const existing = repo.getUserById(u.id) || (u.username ? repo.getUserByUsername(u.username) : null);
          if (!existing) {
            const created = repo.createUser({
              id: u.id,
              organizationId: orgId,
              username: u.username,
              displayName: u.displayName,
              userType: u.userType,
              passwordHash: u.passwordHash,
              passwordAlgo: u.passwordAlgo,
              mfaEnabled: u.mfaEnabled,
              status: u.status,
            }, currentNow);
            for (const rs of u.roleScopes) {
              repo.grantRoleScope({
                userId: created.id,
                roleCode: rs.role,
                organizationId: rs.organizationId || orgId,
                storeId: rs.storeId ?? null,
                grantedBy: null,
              }, currentNow);
            }
            if (!bootstrappedSet.has(created.id)) {
              bootstrappedSet.add(created.id);
              bootstrapMetaChanged = true;
            }
          } else {
            // 仅对尚未设置密码哈希的占位记录补齐启动哈希；严禁覆盖已修改的持久化密码（P1-03）
            if (!existing.passwordHash && u.passwordHash) {
              repo.updateUserPassword(existing.id, u.passwordHash, 'scrypt', currentNow);
            }
            // P0-01：严格区分「首次初始化」与「管理员主动全部撤销」——只要已有授权历史或已完成初始化，
            // 即使当前活跃角色集为空，重启初始化也严禁恢复已撤销授权！
            const hasRoleHistory = repo.hasAnyRoleScopeHistory(existing.id);
            const alreadyBootstrapped = bootstrappedSet.has(existing.id);
            if (!hasRoleHistory && !alreadyBootstrapped) {
              for (const rs of u.roleScopes) {
                repo.grantRoleScope({
                  userId: existing.id,
                  roleCode: rs.role,
                  organizationId: rs.organizationId || orgId,
                  storeId: rs.storeId ?? null,
                  grantedBy: null,
                }, currentNow);
              }
            }
            if (!alreadyBootstrapped) {
              bootstrappedSet.add(existing.id);
              bootstrapMetaChanged = true;
            }
          }
        }
        if (bootstrapMetaChanged) {
          catRepo.updateOrganizationMetadata(orgId, {
            rbacBootstrappedUserIds: [...bootstrappedSet].sort(),
          }, currentNow);
        }
      });
    }
  }

  syncBootstrapUsers(collectBootstrapUsers(compat), now());

  function loadUserWithScopesById(userId) {
    if (!userId) return null;
    if (isSqlite) {
      const repo = createAuthRepository(sqliteDb);
      const u = repo.getUserById(userId);
      if (!u) return null;
      const roleScopes = repo.getActiveRoleScopes(u.id);
      const memMeta = memUsersById.get(u.id);
      return {
        ...u,
        roleScopes,
        deniedPermissions: memMeta?.deniedPermissions || [],
        demo: Boolean(memMeta?.demo),
        source: memMeta?.source || 'db',
      };
    }
    const mem = memUsersById.get(userId);
    return mem ? { ...mem, roleScopes: [...mem.roleScopes], deniedPermissions: [...mem.deniedPermissions] } : null;
  }

  function loadUserWithScopesByUsername(username) {
    const clean = trimmed(username);
    if (!clean) return null;
    if (isSqlite) {
      const repo = createAuthRepository(sqliteDb);
      const u = repo.getUserByUsername(clean);
      if (!u) return null;
      const roleScopes = repo.getActiveRoleScopes(u.id);
      const memMeta = memUsersById.get(u.id) || memUsersByUsername.get(clean.toLowerCase());
      return {
        ...u,
        roleScopes,
        deniedPermissions: memMeta?.deniedPermissions || [],
        demo: Boolean(memMeta?.demo),
        source: memMeta?.source || 'db',
      };
    }
    const mem = memUsersByUsername.get(clean.toLowerCase());
    return mem ? { ...mem, roleScopes: [...mem.roleScopes], deniedPermissions: [...mem.deniedPermissions] } : null;
  }

  // ================= MULTI-DIMENSIONAL LOGIN RATE LIMITING (P1-06) =================

  function makeAttemptKey(username) {
    return `u:${sha256Hex(trimmed(username).toLowerCase())}`;
  }

  function makeSourceAttemptKey(clientIp) {
    return `src:${sha256Hex(normalizeIp(clientIp || 'unknown'))}`;
  }

  function makeEntryAttemptKey(entryName, clientIp) {
    return `entry:${trimmed(entryName) || 'default'}:${sha256Hex(normalizeIp(clientIp || 'unknown'))}`;
  }

  function makeGlobalAttemptKey() {
    return 'global:auth';
  }

  function isRecordActivelyLocked(rec, nowMs) {
    if (!rec || !rec.lockedUntil) return false;
    const lockMs = Date.parse(rec.lockedUntil);
    return Number.isFinite(lockMs) && lockMs > nowMs;
  }

  function pruneMemRateLimits(currentNow, { reserveSlots = 0 } = {}) {
    const nowMs = currentNow.getTime();
    const cutoffMs = nowMs - maxRateLimitWindowMs;
    // 1) 清理已过期且未处于有效锁定期的记录
    for (const [k, rec] of memLoginAttempts.entries()) {
      const lockActive = isRecordActivelyLocked(rec, nowMs);
      const winMs = Date.parse(rec.windowStartedAt);
      if (!lockActive && (!Number.isFinite(winMs) || winMs <= cutoffMs)) {
        memLoginAttempts.delete(k);
      }
    }
    const targetCap = Math.max(0, rateLimitMaxRecords - Math.max(0, Number.isSafeInteger(reserveSlots) ? reserveSlots : 0));
    if (memLoginAttempts.size > targetCap) {
      // 2) 容量清理主分支：优先驱逐最旧的未锁定单账号记录（严禁删除有效锁定期记录，P1-06-R2）
      const candidates = [...memLoginAttempts.entries()]
        .filter(([k, rec]) => k.startsWith('u:') && !isRecordActivelyLocked(rec, nowMs))
        .sort((a, b) => String(a[1].updatedAt || '').localeCompare(String(b[1].updatedAt || '')));
      for (const [k] of candidates) {
        if (memLoginAttempts.size <= targetCap) break;
        memLoginAttempts.delete(k);
      }
      if (memLoginAttempts.size > targetCap) {
        // 3) 容量清理后备分支：仅驱逐未锁定且非保护维度的记录；任何有效锁定记录均严禁提前删除（P1-06-R2）
        const fallback = [...memLoginAttempts.entries()]
          .filter(([k, rec]) => (
            !isRecordActivelyLocked(rec, nowMs) &&
            !k.startsWith('global:') &&
            !k.startsWith('src:') &&
            !k.startsWith('entry:') &&
            !k.startsWith('wx_')
          ))
          .sort((a, b) => String(a[1].updatedAt || '').localeCompare(String(b[1].updatedAt || '')));
        for (const [k] of fallback) {
          if (memLoginAttempts.size <= targetCap) break;
          memLoginAttempts.delete(k);
        }
      }
    }
    return { remainingCount: memLoginAttempts.size };
  }

  function buildCapacityExhaustedResult(currentNow, currentCount, tx = null) {
    const nowMs = currentNow.getTime();
    let earliestLockIso = null;
    if (isSqlite) {
      earliestLockIso = createAuthRepository(tx || sqliteDb).getEarliestActiveLock(currentNow);
    } else {
      let earliestMs = Infinity;
      for (const rec of memLoginAttempts.values()) {
        if (!rec?.lockedUntil) continue;
        const ms = Date.parse(rec.lockedUntil);
        if (Number.isFinite(ms) && ms > nowMs && ms < earliestMs) {
          earliestMs = ms;
          earliestLockIso = rec.lockedUntil;
        }
      }
    }
    const fallbackLockMs = Math.max(1000, globalLockMs);
    const lockMs = earliestLockIso ? Date.parse(earliestLockIso) : (nowMs + fallbackLockMs);
    const clampedMs = Number.isFinite(lockMs) && lockMs > nowMs
      ? Math.min(lockMs, nowMs + fallbackLockMs)
      : (nowMs + fallbackLockMs);
    return {
      locked: true,
      justLocked: true,
      dimension: 'capacity',
      failedCount: currentCount,
      lockedUntil: new Date(clampedMs).toISOString(),
      retryAfterSeconds: Math.max(1, Math.ceil((clampedMs - nowMs) / 1000)),
    };
  }

  function readRateBucket(key, tx = null) {
    if (isSqlite) {
      return createAuthRepository(tx || sqliteDb).getLoginAttempt(key);
    }
    return memLoginAttempts.get(key) || null;
  }

  function checkRateBucket(key, dimension, currentNow, tx = null) {
    const rec = readRateBucket(key, tx);
    if (!rec || !rec.lockedUntil) return { locked: false };
    const nowMs = currentNow.getTime();
    const lockMs = Date.parse(rec.lockedUntil);
    if (Number.isFinite(lockMs) && lockMs > nowMs) {
      return {
        locked: true,
        dimension,
        lockedUntil: rec.lockedUntil,
        retryAfterSeconds: Math.max(1, Math.ceil((lockMs - nowMs) / 1000)),
        failedCount: rec.failedCount,
      };
    }
    return { locked: false };
  }

  function computeNextBucket(existing, { maxAttempts, windowMs, lockMs }, currentNow) {
    const nowMs = currentNow.getTime();
    const ts = currentNow.toISOString();
    let failedCount = 1;
    let windowStartedAt = ts;
    if (existing) {
      const winStartMs = Date.parse(existing.windowStartedAt);
      const lockEndMs = existing.lockedUntil ? Date.parse(existing.lockedUntil) : 0;
      const lockExpired = lockEndMs > 0 && lockEndMs <= nowMs;
      if (!lockExpired && Number.isFinite(winStartMs) && nowMs - winStartMs < windowMs) {
        failedCount = existing.failedCount + 1;
        windowStartedAt = existing.windowStartedAt;
      }
    }
    const reachedLimit = failedCount >= maxAttempts;
    const lockedUntil = reachedLimit ? new Date(nowMs + lockMs).toISOString() : null;
    return {
      failedCount,
      windowStartedAt,
      lockedUntil,
      justLocked: reachedLimit,
      retryAfterSeconds: reachedLimit ? Math.max(1, Math.ceil(lockMs / 1000)) : 0,
    };
  }

  function checkLoginRateLimit(username, currentNow, { clientIp = null, entry = null } = {}) {
    const checks = [
      { key: makeGlobalAttemptKey(), dimension: 'global' },
      { key: makeSourceAttemptKey(clientIp), dimension: 'source' },
      ...(entry ? [{ key: makeEntryAttemptKey(entry, clientIp), dimension: 'entry' }] : []),
      ...(trimmed(username) ? [{ key: makeAttemptKey(username), dimension: 'account' }] : []),
    ];
    let missingCount = 0;
    for (const item of checks) {
      const rec = readRateBucket(item.key);
      if (!rec) {
        missingCount += 1;
        continue;
      }
      const res = checkRateBucket(item.key, item.dimension, currentNow);
      if (res.locked) return res;
    }
    // P1-06-R2：若限速容量已由有效锁定记录占满且无法安全腾出新槽位，则安全拒绝而不删有效锁定
    if (missingCount > 0) {
      if (isSqlite) {
        const repo = createAuthRepository(sqliteDb);
        const total = repo.countLoginAttempts();
        if (total + missingCount > rateLimitMaxRecords) {
          const afterPrune = withTransaction(sqliteDb, tx => {
            const txRepo = createAuthRepository(tx);
            txRepo.pruneLoginAttempts(currentNow, {
              maxWindowMs: maxRateLimitWindowMs,
              maxRecords: rateLimitMaxRecords,
              reserveSlots: missingCount,
            });
            return txRepo.countLoginAttempts();
          });
          if (afterPrune + missingCount > rateLimitMaxRecords) {
            return buildCapacityExhaustedResult(currentNow, afterPrune);
          }
        }
      } else if (memLoginAttempts.size + missingCount > rateLimitMaxRecords) {
        pruneMemRateLimits(currentNow, { reserveSlots: missingCount });
        if (memLoginAttempts.size + missingCount > rateLimitMaxRecords) {
          return buildCapacityExhaustedResult(currentNow, memLoginAttempts.size);
        }
      }
    }
    return { locked: false };
  }

  /**
   * 通用限速桶检查与递增（供微信入口限速与上游预算复用统一存储、清理与容量保护）。
   */
  function consumeRateLimitBucket({
    key,
    dimension,
    maxAttempts,
    windowMs,
    lockMs,
    roleHint = null,
    clientIp = null,
    currentNow = now(),
  }) {
    const normalizedIp = normalizeIp(clientIp || 'unknown');
    const ts = currentNow.toISOString();
    const digest = sha256Hex(key);

    if (isSqlite) {
      return withTransaction(sqliteDb, tx => {
        const repo = createAuthRepository(tx);
        const existingLocked = checkRateBucket(key, dimension, currentNow, tx);
        if (existingLocked.locked) return existingLocked;
        const preExisting = repo.getLoginAttempt(key);
        const neededNew = preExisting ? 0 : 1;
        const pruneRes = repo.pruneLoginAttempts(currentNow, {
          maxWindowMs: Math.max(maxRateLimitWindowMs, windowMs),
          maxRecords: rateLimitMaxRecords,
          reserveSlots: neededNew,
        });
        const existing = repo.getLoginAttempt(key);
        if (!existing && pruneRes.remainingCount >= rateLimitMaxRecords) {
          return buildCapacityExhaustedResult(currentNow, pruneRes.remainingCount, tx);
        }
        const next = computeNextBucket(existing, { maxAttempts, windowMs, lockMs }, currentNow);
        // 预算型限速：第 maxAttempts 次成功放行，第 maxAttempts+1 次起触发锁定并返回 429
        const exceeded = next.failedCount > maxAttempts;
        const effectiveLockedUntil = exceeded ? new Date(currentNow.getTime() + lockMs).toISOString() : null;
        repo.upsertLoginAttempt({
          attemptKey: key,
          usernameDigest: digest,
          roleHint,
          clientIp: normalizedIp,
          failedCount: next.failedCount,
          windowStartedAt: next.windowStartedAt,
          lockedUntil: effectiveLockedUntil,
          lastFailedAt: ts,
        }, currentNow);
        if (exceeded) {
          return {
            locked: true,
            justLocked: true,
            dimension,
            failedCount: next.failedCount,
            lockedUntil: effectiveLockedUntil,
            retryAfterSeconds: Math.max(1, Math.ceil(lockMs / 1000)),
          };
        }
        return { locked: false, count: next.failedCount, dimension };
      });
    }

    const existingLocked = checkRateBucket(key, dimension, currentNow);
    if (existingLocked.locked) return existingLocked;
    const preExisting = memLoginAttempts.get(key) || null;
    const neededNew = preExisting ? 0 : 1;
    pruneMemRateLimits(currentNow, { reserveSlots: neededNew });
    const existing = memLoginAttempts.get(key) || null;
    if (!existing && memLoginAttempts.size >= rateLimitMaxRecords) {
      return buildCapacityExhaustedResult(currentNow, memLoginAttempts.size);
    }
    const next = computeNextBucket(existing, { maxAttempts, windowMs, lockMs }, currentNow);
    const exceeded = next.failedCount > maxAttempts;
    const effectiveLockedUntil = exceeded ? new Date(currentNow.getTime() + lockMs).toISOString() : null;
    memLoginAttempts.set(key, {
      attemptKey: key,
      usernameDigest: digest,
      roleHint,
      clientIp: normalizedIp,
      failedCount: next.failedCount,
      windowStartedAt: next.windowStartedAt,
      lockedUntil: effectiveLockedUntil,
      lastFailedAt: ts,
      updatedAt: ts,
    });
    if (exceeded) {
      return {
        locked: true,
        justLocked: true,
        dimension,
        failedCount: next.failedCount,
        lockedUntil: effectiveLockedUntil,
        retryAfterSeconds: Math.max(1, Math.ceil(lockMs / 1000)),
      };
    }
    return { locked: false, count: next.failedCount, dimension };
  }

  function recordLoginFailure(username, { roleHint = null, clientIp = null, entry = null, storeId = null, reason = '账号或密码错误', existingSession = null } = {}, currentNow = now()) {
    const clean = trimmed(username);
    const normalizedIp = normalizeIp(clientIp || 'unknown');
    const ts = currentNow.toISOString();
    const buckets = [
      ...(clean ? [{ key: makeAttemptKey(clean), dimension: 'account', digest: sha256Hex(clean.toLowerCase()), maxAttempts: loginMaxAttempts, windowMs: loginWindowMs, lockMs: loginLockMs }] : []),
      { key: makeSourceAttemptKey(normalizedIp), dimension: 'source', digest: sha256Hex(`src:${normalizedIp}`), maxAttempts: sourceMaxAttempts, windowMs: sourceWindowMs, lockMs: sourceLockMs },
      ...(entry ? [{ key: makeEntryAttemptKey(entry, normalizedIp), dimension: 'entry', digest: sha256Hex(`entry:${entry}:${normalizedIp}`), maxAttempts: entryMaxAttempts, windowMs: entryWindowMs, lockMs: entryLockMs }] : []),
      { key: makeGlobalAttemptKey(), dimension: 'global', digest: sha256Hex('global:auth'), maxAttempts: globalMaxAttempts, windowMs: globalWindowMs, lockMs: globalLockMs },
    ];

    const applyOnRepo = (repo, tx) => {
      const preMissing = buckets.filter(b => !repo.getLoginAttempt(b.key)).length;
      const pruneRes = repo.pruneLoginAttempts(currentNow, {
        maxWindowMs: maxRateLimitWindowMs,
        maxRecords: rateLimitMaxRecords,
        reserveSlots: preMissing,
      });
      let currentCount = pruneRes.remainingCount;
      let lockedResult = null;
      let accountResult = null;
      let capacityExhausted = false;
      for (const b of buckets) {
        const existing = repo.getLoginAttempt(b.key);
        if (!existing && currentCount >= rateLimitMaxRecords) {
          capacityExhausted = true;
          continue;
        }
        const next = computeNextBucket(existing, b, currentNow);
        repo.upsertLoginAttempt({
          attemptKey: b.key,
          usernameDigest: b.digest,
          roleHint,
          clientIp: normalizedIp,
          failedCount: next.failedCount,
          windowStartedAt: next.windowStartedAt,
          lockedUntil: next.lockedUntil,
          lastFailedAt: ts,
        }, currentNow);
        if (!existing) currentCount += 1;
        if (b.dimension === 'account') accountResult = next;
        if (next.justLocked && !lockedResult) {
          lockedResult = { ...next, dimension: b.dimension };
        }
      }
      if (lockedResult) return lockedResult;
      if (capacityExhausted) return buildCapacityExhaustedResult(currentNow, currentCount, tx);
      return { ...(accountResult || { justLocked: false, failedCount: 0, lockedUntil: null, retryAfterSeconds: 0 }), dimension: 'account' };
    };

    if (isSqlite) {
      const safeRole = ['store', 'hq', 'logistics', 'customer', 'auditor', 'personal'].includes(roleHint) ? roleHint : 'unknown';
      const auditActionFromRes = res => (res.justLocked ? 'auth.login.locked' : 'auth.login.failure');
      const buildAuditPayload = res => ({
        actorUser: existingSession,
        action: auditActionFromRes(res),
        permissionCode: null,
        targetType: 'auth',
        targetId: storeId ? `store:${storeId}` : `role:${safeRole}`,
        storeId: storeId || null,
        outcome: res.justLocked ? 'denied' : 'failure',
        detail: res.justLocked
          ? {
              role: safeRole === 'unknown' ? null : safeRole,
              usernameDigest: maskIdentifier(clean),
              failedCount: res.failedCount,
              lockedUntil: res.lockedUntil,
              retryAfterSeconds: res.retryAfterSeconds,
              dimension: res.dimension,
              code: 'LOGIN_RATE_LIMITED',
              outcome: 'denied',
            }
          : {
              role: safeRole === 'unknown' ? null : safeRole,
              usernameDigest: maskIdentifier(clean),
              storeId: storeId || null,
              status: 401,
              code: null,
              reason,
              dimension: res.dimension,
              outcome: 'failure',
            },
      });

      try {
        return withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const result = applyOnRepo(repo, tx);
          writeSqliteGovernanceAudit(tx, buildAuditPayload(result), currentNow);
          return { ...result, sqliteAudited: true };
        });
      } catch (auditErr) {
        // 即使审计写入故障，限速状态仍须持久化提交，并留可靠补偿记录
        const result = withTransaction(sqliteDb, tx => applyOnRepo(createAuthRepository(tx), tx));
        const payload = buildAuditPayload(result);
        const comp = recordAuditCompensation({
          ...payload,
          error: auditErr,
        }, currentNow);
        return { ...result, sqliteAudited: false, auditCompensationId: comp.compensationId, auditCompensationPersisted: Boolean(comp.persisted) };
      }
    }

    const preMissing = buckets.filter(b => !memLoginAttempts.has(b.key)).length;
    pruneMemRateLimits(currentNow, { reserveSlots: preMissing });
    let lockedResult = null;
    let accountResult = null;
    let capacityExhausted = false;
    for (const b of buckets) {
      const existing = memLoginAttempts.get(b.key) || null;
      if (!existing && memLoginAttempts.size >= rateLimitMaxRecords) {
        capacityExhausted = true;
        continue;
      }
      const next = computeNextBucket(existing, b, currentNow);
      memLoginAttempts.set(b.key, {
        attemptKey: b.key,
        usernameDigest: b.digest,
        roleHint,
        clientIp: normalizedIp,
        failedCount: next.failedCount,
        windowStartedAt: next.windowStartedAt,
        lockedUntil: next.lockedUntil,
        lastFailedAt: ts,
        updatedAt: ts,
      });
      if (b.dimension === 'account') accountResult = next;
      if (next.justLocked && !lockedResult) {
        lockedResult = { ...next, dimension: b.dimension };
      }
    }
    if (lockedResult) return lockedResult;
    if (capacityExhausted) return buildCapacityExhaustedResult(currentNow, memLoginAttempts.size);
    return { ...(accountResult || { justLocked: false, failedCount: 0, lockedUntil: null, retryAfterSeconds: 0 }), dimension: 'account' };
  }

  function clearLoginFailures(username, tx = null) {
    const clean = trimmed(username);
    if (!clean) return;
    const key = makeAttemptKey(clean);
    if (isSqlite) {
      if (tx) {
        createAuthRepository(tx).clearLoginAttempt(key);
      } else {
        withTransaction(sqliteDb, innerTx => {
          createAuthRepository(innerTx).clearLoginAttempt(key);
        });
      }
    } else {
      memLoginAttempts.delete(key);
    }
  }

  // ================= SESSION ISSUANCE & RESOLUTION =================

  /**
   * 评估兼容会话访问状态（P1-03-R2）：
   * 显式区分两类拒绝语义：
   * - PERMANENT_REVOKE（永久撤销）：因关闭演示模式（DEMO_MODE 关闭）、停用配送认证（DISABLE_LOGISTICS_LOGIN）、
   *   移除/禁用兼容账号配置或非演示/生产环境禁用模拟微信而失效的历史兼容会话，必须立即持久化撤销；
   *   后续即使恢复对应配置或重启 SQLite，旧会话仍永久无效，必须重新认证签发新会话。
   * - TEMPORARY_UNAVAILABLE（暂时不可访问）：仅用于不撤销会话的临时拦截状态，条件解除后原会话在有效期内可继续使用。
   */
  function evaluateCompatSessionAccess(user, sess, meta, policy = null) {
    const targetEnv = policy ? policy.env : activeEnv;
    const targetCompat = policy ? policy.compat : compat;
    const currentDemoMode = targetCompat.demoMode && isDemoMode(targetEnv);
    const currentLogisticsDisabled = targetCompat.logisticsDisabled || isLogisticsDisabledEnv(targetEnv);
    const currentNodeEnv = trimmed(targetEnv?.NODE_ENV).toLowerCase() || targetCompat.nodeEnv;

    // 1) 关闭演示模式 -> 历史演示会话永久撤销（P1-03-R2）
    if (meta?.demo === true && !currentDemoMode) {
      return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_demo_disabled' };
    }
    // 2) 非演示/生产环境禁用模拟微信 -> 历史模拟微信会话永久撤销（P1-07 + P1-03-R2）
    if (meta?.simulated === true || meta?.authMethod === 'wechat_mock') {
      const mockAllowed = isTruthy(targetEnv?.WECHAT_MOCK) && ((currentDemoMode && currentNodeEnv !== 'production') || allowWechatMockForTest);
      if (!mockAllowed) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_wechat_mock_disabled' };
      }
    }
    // 3) 停用配送认证 -> 历史配送会话永久撤销（P1-03-R2）
    if (currentLogisticsDisabled) {
      if (
        sess.sessionType === 'courier' ||
        meta?.portalRole === 'logistics' ||
        user.userType === 'courier' ||
        user.id.startsWith('usr:logistics:')
      ) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_logistics_disabled' };
      }
    }
    // 4) 禁用/移除兼容账号配置 -> 对应历史兼容会话永久撤销（P1-03-R2）
    if (user.id.startsWith('usr:hq:')) {
      if (!targetCompat.hqAccount || targetCompat.hqAccount.conflict || targetCompat.hqAccount.id !== user.id) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_account_disabled' };
      }
      if (!currentDemoMode && (!trimmed(targetEnv?.HQ_USER) || !rawPassword(targetEnv?.HQ_PASS))) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_account_disabled' };
      }
    } else if (user.id.startsWith('usr:logistics:')) {
      if (!targetCompat.logisticsAccount || targetCompat.logisticsAccount.conflict || targetCompat.logisticsAccount.id !== user.id || currentLogisticsDisabled) {
        return {
          state: COMPAT_SESSION_STATES.PERMANENT_REVOKE,
          reason: currentLogisticsDisabled ? 'compat_logistics_disabled' : 'compat_account_disabled',
        };
      }
      if (!currentDemoMode && (!trimmed(targetEnv?.LOGISTICS_USER) || !rawPassword(targetEnv?.LOGISTICS_PASS))) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_account_disabled' };
      }
    } else if (user.id.startsWith('usr:store:')) {
      const matchingStoreAcc = (targetCompat.storeAccounts || []).find(a => !a.conflict && a.id === user.id);
      if (!matchingStoreAcc) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_account_disabled' };
      }
      if (sess.activeStoreId && !matchingStoreAcc.storeIds.includes(sess.activeStoreId)) {
        return { state: COMPAT_SESSION_STATES.PERMANENT_REVOKE, reason: 'compat_account_disabled' };
      }
    }
    return { state: COMPAT_SESSION_STATES.ALLOWED, reason: null };
  }

  // P1-03-R3 / P1-03-R4：兼容会话永久撤销待持久化守卫、批量清扫待补扫快照与健康状态（全路径统一，异常不静默忽略，维持 fail-closed 拒绝）
  const pendingCompatRevocations = new Map();
  const pendingCompatSweeps = [];
  const compatRevocationHealth = {
    healthy: true,
    pendingCount: 0,
    pendingSweepCount: 0,
    failCount: 0,
    consecutiveFailures: 0,
    lastError: null,
    lastErrorCode: null,
    lastFailureAt: null,
    lastSuccessAt: null,
  };

  function updateCompatRevocationHealth() {
    compatRevocationHealth.pendingCount = pendingCompatRevocations.size;
    compatRevocationHealth.pendingSweepCount = pendingCompatSweeps.length;
    compatRevocationHealth.healthy = (
      compatRevocationHealth.pendingCount === 0 &&
      compatRevocationHealth.pendingSweepCount === 0 &&
      compatRevocationHealth.consecutiveFailures === 0
    );
  }

  function getCompatRevocationHealth() {
    updateCompatRevocationHealth();
    return { ...compatRevocationHealth };
  }

  function ensurePendingCompatRevocation(sess, tokenDigest, reason, currentNow = now()) {
    const existing = pendingCompatRevocations.get(tokenDigest);
    if (existing) {
      return existing;
    }
    const entry = {
      sessionId: sess.id,
      tokenDigest,
      userId: sess.userId || null,
      reason,
      requestedAt: currentNow.toISOString(),
      revokedInDb: false,
      lastError: null,
      lastErrorCode: null,
    };
    // 先落进程内 fail-closed 永久拒绝守卫，即使外层回滚、批量事务失败或底层存储故障也不得恢复可用
    pendingCompatRevocations.set(tokenDigest, entry);
    updateCompatRevocationHealth();
    return entry;
  }

  function snapshotCompatPolicyForSweep(currentNow = now()) {
    return {
      id: randomUUID(),
      requestedAt: currentNow.toISOString(),
      cutoffMs: currentNow.getTime(),
      env: { ...activeEnv },
      compat: {
        demoMode: compat.demoMode,
        logisticsDisabled: compat.logisticsDisabled,
        nodeEnv: compat.nodeEnv,
        hqAccount: compat.hqAccount ? { ...compat.hqAccount } : null,
        logisticsAccount: compat.logisticsAccount ? { ...compat.logisticsAccount } : null,
        storeAccounts: (compat.storeAccounts || []).map(a => ({ ...a, storeIds: [...(a.storeIds || [])] })),
      },
      lastError: null,
      lastErrorCode: null,
    };
  }

  function recordCompatRevocationFailure(entry, err, currentNow = now(), { scope = 'single' } = {}) {
    const safeMsg = redactSensitiveText(err?.message || String(err || 'unknown_compat_revoke_error'), 200);
    const errCode = err && typeof err.code === 'string' ? err.code : null;
    entry.lastError = safeMsg;
    entry.lastErrorCode = errCode;
    pendingCompatRevocations.set(entry.tokenDigest, entry);
    compatRevocationHealth.failCount += 1;
    compatRevocationHealth.consecutiveFailures += 1;
    compatRevocationHealth.lastError = safeMsg;
    compatRevocationHealth.lastErrorCode = errCode;
    compatRevocationHealth.lastFailureAt = currentNow.toISOString();
    updateCompatRevocationHealth();

    const fileLogger = getAuditLogger();
    if (fileLogger && typeof fileLogger.log === 'function') {
      try {
        fileLogger.log({
          actor: 'system/auth',
          action: 'auth.session.compat_revoke.failed',
          target: `session:${entry.sessionId}`,
          detail: {
            sessionId: entry.sessionId,
            userId: entry.userId || null,
            reason: entry.reason,
            error: safeMsg,
            errorCode: errCode,
            pendingCount: pendingCompatRevocations.size,
            pendingSweepCount: pendingCompatSweeps.length,
            scope,
            outcome: 'failure',
          },
        });
      } catch { /* ignore */ }
    }
    console.error(`[auth] 兼容会话永久撤销持久化失败 (${entry.sessionId}/${entry.reason})，已维持安全拒绝:`, safeMsg);
  }

  function recordCompatSweepFailure(sweepEntry, err, currentNow = now()) {
    const safeMsg = redactSensitiveText(err?.message || String(err || 'unknown_compat_sweep_error'), 200);
    const errCode = err && typeof err.code === 'string' ? err.code : null;
    sweepEntry.lastError = safeMsg;
    sweepEntry.lastErrorCode = errCode;
    if (!pendingCompatSweeps.includes(sweepEntry)) {
      pendingCompatSweeps.push(sweepEntry);
    }
    compatRevocationHealth.failCount += 1;
    compatRevocationHealth.consecutiveFailures += 1;
    compatRevocationHealth.lastError = safeMsg;
    compatRevocationHealth.lastErrorCode = errCode;
    compatRevocationHealth.lastFailureAt = currentNow.toISOString();
    updateCompatRevocationHealth();

    const fileLogger = getAuditLogger();
    if (fileLogger && typeof fileLogger.log === 'function') {
      try {
        fileLogger.log({
          actor: 'system/auth',
          action: 'auth.session.compat_revoke.failed',
          target: 'session:batch_sweep',
          detail: {
            sessionId: 'batch_sweep',
            userId: null,
            reason: 'compat_batch_sweep_failed',
            error: safeMsg,
            errorCode: errCode,
            pendingCount: pendingCompatRevocations.size,
            pendingSweepCount: pendingCompatSweeps.length,
            scope: 'batch_sweep',
            outcome: 'failure',
          },
        });
      } catch { /* ignore */ }
    }
    console.error('[auth] 兼容会话批量配置清扫失败，已保留待清扫安全守卫:', safeMsg);
  }

  function persistCompatRevocationIndependently(entry, currentNow = now(), { scope = 'single' } = {}) {
    if (!isSqlite) {
      pendingCompatRevocations.delete(entry.tokenDigest);
      updateCompatRevocationHealth();
      return { ok: true, revoked: false };
    }
    try {
      const revoked = withTransaction(sqliteDb, tx => {
        const did = createAuthRepository(tx).revokeSessionById(entry.sessionId, entry.reason, currentNow);
        if (did) {
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.session.compat_revoke', currentNow);
        }
        return did;
      });
      if (revoked) {
        entry.revokedInDb = true;
      }
      if (revoked || entry.revokedInDb) {
        notifySecurityWrite();
      }
      pendingCompatRevocations.delete(entry.tokenDigest);
      compatRevocationHealth.lastSuccessAt = currentNow.toISOString();
      if (pendingCompatRevocations.size === 0 && pendingCompatSweeps.length === 0) {
        compatRevocationHealth.consecutiveFailures = 0;
      }
      updateCompatRevocationHealth();
      return { ok: true, revoked };
    } catch (err) {
      recordCompatRevocationFailure(entry, err, currentNow, { scope });
      return { ok: false, revoked: false, error: err };
    }
  }

  function enqueueDisallowedCompatSessionsForPolicy(policy, currentNow = now(), { cutoffMs = null } = {}) {
    const repo = createAuthRepository(sqliteDb);
    const activeSessions = repo.listActiveSessions();
    const enqueued = [];
    for (const sess of activeSessions) {
      if (cutoffMs !== null) {
        const createdMs = Date.parse(sess.createdAt);
        if (Number.isFinite(createdMs) && createdMs > cutoffMs) {
          continue;
        }
      }
      const rawUser = repo.getUserById(sess.userId);
      if (!rawUser) continue;
      const decision = evaluateCompatSessionAccess(rawUser, sess, sess.clientMeta || {}, policy);
      if (decision.state === COMPAT_SESSION_STATES.PERMANENT_REVOKE) {
        enqueued.push(ensurePendingCompatRevocation(sess, sess.tokenDigest, decision.reason, currentNow));
      }
    }
    return enqueued;
  }

  function runPendingCompatSweeps(currentNow = now()) {
    if (!isSqlite || pendingCompatSweeps.length === 0) {
      return { completed: 0, failed: 0 };
    }
    let completed = 0;
    let failed = 0;
    for (const sweep of [...pendingCompatSweeps]) {
      try {
        enqueueDisallowedCompatSessionsForPolicy(sweep, currentNow, { cutoffMs: sweep.cutoffMs });
        const idx = pendingCompatSweeps.indexOf(sweep);
        if (idx !== -1) {
          pendingCompatSweeps.splice(idx, 1);
        }
        completed += 1;
      } catch (sweepErr) {
        recordCompatSweepFailure(sweep, sweepErr, currentNow);
        failed += 1;
      }
    }
    updateCompatRevocationHealth();
    return { completed, failed };
  }

  function flushPendingCompatRevocations(currentNow = now(), { scope = 'single' } = {}) {
    if (!isSqlite) {
      updateCompatRevocationHealth();
      return { flushed: 0, remaining: pendingCompatRevocations.size, failed: 0, pendingSweeps: 0, sweepFailed: 0 };
    }
    const sweepRes = runPendingCompatSweeps(currentNow);
    if (pendingCompatRevocations.size === 0) {
      if (sweepRes.failed === 0 && pendingCompatSweeps.length === 0) {
        compatRevocationHealth.consecutiveFailures = 0;
        if (sweepRes.completed > 0) {
          compatRevocationHealth.lastSuccessAt = currentNow.toISOString();
        }
      }
      updateCompatRevocationHealth();
      return {
        flushed: 0,
        remaining: 0,
        failed: 0,
        pendingSweeps: pendingCompatSweeps.length,
        sweepFailed: sweepRes.failed,
      };
    }
    let flushed = 0;
    let failed = 0;
    for (const entry of [...pendingCompatRevocations.values()]) {
      const res = persistCompatRevocationIndependently(entry, currentNow, { scope });
      if (res.ok) {
        flushed += 1;
      } else {
        failed += 1;
      }
    }
    if (failed === 0 && sweepRes.failed === 0 && pendingCompatRevocations.size === 0 && pendingCompatSweeps.length === 0) {
      compatRevocationHealth.consecutiveFailures = 0;
      compatRevocationHealth.lastSuccessAt = currentNow.toISOString();
    }
    updateCompatRevocationHealth();
    return {
      flushed,
      remaining: pendingCompatRevocations.size,
      failed,
      pendingSweeps: pendingCompatSweeps.length,
      sweepFailed: sweepRes.failed,
    };
  }

  function persistCompatSessionRevocation(sess, tokenDigest, reason, currentNow, sqliteTx = null) {
    if (isSqlite) {
      const entry = ensurePendingCompatRevocation(sess, tokenDigest, reason, currentNow);

      const activeTx = sqliteTx && isInTransaction(sqliteTx) ? sqliteTx : null;
      if (activeTx) {
        // P1-03-R3：已有外层事务句柄时：
        // 1) 通过嵌套保存点在当前事务内同时登记撤销与安全状态指纹（与启动清扫/常规路径一致）；
        // 2) 注册根事务结算回调：
        //    - 外层提交且确认撤销已落库 -> 同步切流清单并清除待办；
        //    - 外层回滚、嵌套保存点回滚或事务内写入异常 -> 根事务释放写锁后立即独立事务持久化撤销与指纹。
        let revokedInTx = false;
        try {
          revokedInTx = withTransaction(activeTx, spTx => {
            const did = createAuthRepository(spTx).revokeSessionById(entry.sessionId, entry.reason, currentNow);
            if (did) {
              createCatalogRepository(spTx).recordBusinessWrite(orgId, 'auth.session.compat_revoke', currentNow);
            }
            return did;
          });
        } catch {
          // 保存点已回滚，外层事务句柄保持完整；交由事务结算回调的独立事务统一落地并记录告警
          revokedInTx = false;
        }

        onTransactionSettled(activeTx, ({ outcome }) => {
          if (outcome === 'committed' && revokedInTx) {
            try {
              const committedRow = createAuthRepository(sqliteDb).getSessionByDigest(entry.tokenDigest);
              if (committedRow && committedRow.status === 'revoked') {
                entry.revokedInDb = true;
                notifySecurityWrite();
                pendingCompatRevocations.delete(entry.tokenDigest);
                compatRevocationHealth.lastSuccessAt = currentNow.toISOString();
                if (pendingCompatRevocations.size === 0 && pendingCompatSweeps.length === 0) {
                  compatRevocationHealth.consecutiveFailures = 0;
                }
                updateCompatRevocationHealth();
                return;
              }
            } catch (verifyErr) {
              recordCompatRevocationFailure(entry, verifyErr, currentNow);
              return;
            }
          }
          persistCompatRevocationIndependently(entry, currentNow);
        });
        return;
      }

      persistCompatRevocationIndependently(entry, currentNow);
      return;
    }
    sess.status = 'revoked';
    sess.revokedAt = currentNow.toISOString();
    sess.revokeReason = reason;
    memSessionsByDigest.delete(tokenDigest);
  }

  function revokeDisallowedCompatSessions(currentNow = now()) {
    if (isSqlite) {
      // P1-03-R4：批量配置清扫与常规解析走同一套永久撤销守卫与异常保障，不再另开直接事务旁路：
      // 1) 先扫描并全部登记至 pendingCompatRevocations（若扫描读库本身失败则登记待补扫策略快照并告警）；
      // 2) 统一交由 flushPendingCompatRevocations -> persistCompatRevocationIndependently 落库、登记指纹与同步健康状态；
      // 3) 若存储事务故障，所有目标会话持续保留在 fail-closed 守卫中并维持健康/审计告警，配置恢复也不得复活，
      //    仅在持久化落库成功后才清除守卫并恢复健康状态。
      let scanFailed = false;
      try {
        enqueueDisallowedCompatSessionsForPolicy(null, currentNow);
      } catch (scanErr) {
        scanFailed = true;
        const sweepEntry = snapshotCompatPolicyForSweep(currentNow);
        recordCompatSweepFailure(sweepEntry, scanErr, currentNow);
      }
      const flushRes = flushPendingCompatRevocations(currentNow, { scope: 'batch_sweep' });
      return {
        ...flushRes,
        sweepFailed: flushRes.sweepFailed + (scanFailed ? 1 : 0),
      };
    }

    let revokedCount = 0;
    for (const [tokenDigest, sess] of [...memSessionsByDigest.entries()]) {
      if (!sess || sess.status !== 'active') continue;
      const user = loadUserWithScopesById(sess.userId);
      if (!user) continue;
      const decision = evaluateCompatSessionAccess(user, sess, sess.clientMeta || {});
      if (decision.state === COMPAT_SESSION_STATES.PERMANENT_REVOKE) {
        persistCompatSessionRevocation(sess, tokenDigest, decision.reason, currentNow);
        revokedCount += 1;
      }
    }
    return {
      flushed: revokedCount,
      remaining: 0,
      failed: 0,
      pendingSweeps: 0,
      sweepFailed: 0,
    };
  }

  function reloadCompatConfig(nextEnv = activeEnv, currentNow = now()) {
    wechatConfigEpoch += 1;
    activeEnv = nextEnv || {};
    compat = buildCompatConfig(activeEnv);
    // 先执行统一永久撤销守卫与批量清扫，确保即使同步启动账号遇到存储写故障，待撤销安全守卫与健康告警也已生效（P1-03-R4）
    const sweepRes = revokeDisallowedCompatSessions(currentNow);
    try {
      syncBootstrapUsers(collectBootstrapUsers(compat), currentNow, { skipRbacSeed: true });
    } catch (syncErr) {
      const safeMsg = redactSensitiveText(syncErr?.message || String(syncErr), 200);
      console.error('[auth] 重载兼容配置同步启动账号失败（待撤销守卫已维持）:', safeMsg);
    }
    return {
      demoMode: compat.demoMode,
      logisticsDisabled: compat.logisticsDisabled,
      revokedCompatSessions: sweepRes.flushed,
      pendingCompatRevocations: sweepRes.remaining,
      failedCompatRevocations: sweepRes.failed,
      pendingCompatSweeps: sweepRes.pendingSweeps,
      healthy: getCompatRevocationHealth().healthy,
    };
  }

  // SQLite 启动时主动扫描并永久撤销因当前兼容/演示/配送配置关闭而不再允许的历史活跃会话（P1-03-R2 / P1-03-R4）
  if (isSqlite) {
    revokeDisallowedCompatSessions(now());
  }

  function confinePortalScopes(scopes, context, selectedStoreId) {
    if (context === 'personal') return scopes;
    if (context === 'store') return scopes.filter(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId === selectedStoreId);
    if (context === 'hq') return scopes.filter(rs => rs.scopeLevel === SCOPE_LEVELS.ORGANIZATION && ROLES[rs.role]?.userType === 'staff');
    if (context === 'logistics') return scopes.filter(rs => rs.role === 'courier');
    if (context === 'customer' || context === 'auditor') return scopes.filter(rs => rs.role === context);
    if (Object.hasOwn(ROLES, context)) {
      const def = ROLES[context];
      return scopes.filter(rs => rs.role === context && (def.scopeLevel !== SCOPE_LEVELS.STORE || rs.storeId === selectedStoreId));
    }
    return null; // 无可靠入口上下文的历史会话必须重新登录。
  }

  function applyContinuousSessionConstraints(user, sess, meta) {
    const authMethod = meta?.authMethod || 'password';
    const isWechatCustomerAuth = authMethod === 'wechat_miniapp' || authMethod === 'wechat_mock';

    // P1-07: 顾客会话或微信顾客认证会话严格限定为顾客身份与顾客权限，永不获取员工权限
    if (sess.sessionType === 'customer' || isWechatCustomerAuth) {
      if (user.userType !== 'customer') return null;
      const confined = filterRoleScopesForSession(user.roleScopes, {
        sessionType: 'customer',
        authMethod,
        userType: user.userType,
      });
      return meta?.portalContextVersion === 1 ? confinePortalScopes(confined, meta.portalContext, sess.activeStoreId) : null;
    }

    // 员工 / 配送员 / 审计员会话必须来自独立员工认证，且用户类型与会话类型持续一致
    if (isWechatCustomerAuth) return null;
    if (user.userType !== sess.sessionType) return null;
    let confined = filterRoleScopesForSession(user.roleScopes, {
      sessionType: sess.sessionType,
      authMethod,
      userType: user.userType,
    });
    if (compat.logisticsDisabled || isLogisticsDisabledEnv(activeEnv)) {
      confined = confined.filter(rs => rs.role !== 'courier');
    }
    return meta?.portalContextVersion === 1 ? confinePortalScopes(confined, meta.portalContext, sess.activeStoreId) : null;
  }

  function issueSessionForUser(user, {
    activeStoreId = null,
    legacyRole = null,
    portalContext = 'personal',
    demo = false,
    authMethod = 'password',
    simulated = false,
    deniedPermissions = null,
    clientMeta = {},
    clearAccountFailureFor = null,
    auditEntry = null,
    sqliteTx = null,
    currentNow: explicitNow = null,
  } = {}) {
    const currentNow = explicitNow || now();
    const createdAtMs = currentNow.getTime();
    const isWechatCustomerAuth = authMethod === 'wechat_miniapp' || authMethod === 'wechat_mock';
    const sessionType = isWechatCustomerAuth ? 'customer' : deriveSessionType(user.roleScopes || [], user.userType);
    if (isWechatCustomerAuth && user.userType !== 'customer') {
      throw fault('非顾客账号不可通过顾客微信认证签发会话', 403, 'CUSTOMER_LOGIN_ONLY');
    }
    const context = isWechatCustomerAuth ? 'customer' : portalContext;
    const filtered = filterRoleScopesForSession(user.roleScopes || [], {
      sessionType,
      authMethod,
      userType: user.userType,
    });
    const roleScopes = confinePortalScopes(filtered, context, activeStoreId);
    if (!roleScopes) throw fault('会话入口无效，请重新登录', 403, 'PERMISSION_DENIED');

    const isCustomer = sessionType === 'customer';
    const effectiveTtlMs = isCustomer ? customerTtlMs : ttlMs;
    const effectiveIdleMs = isCustomer ? effectiveTtlMs : Math.min(idleTtlMs, effectiveTtlMs);
    const expiresAtMs = createdAtMs + effectiveTtlMs;
    const idleExpiresAtMs = Math.min(expiresAtMs, createdAtMs + effectiveIdleMs);

    const token = randomBytes(32).toString('hex');
    const tokenDigest = sha256Hex(token);
    const effectiveDenied = deniedPermissions ?? user.deniedPermissions ?? [];
    const portalRole = resolvePortalRoleFromScopes(roleScopes, legacyRole);
    const effectiveActiveStoreId = roleScopes.some(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId === activeStoreId) ? activeStoreId : null;
    const store = effectiveActiveStoreId ? catalogStores.find(s => s.id === effectiveActiveStoreId) || null : null;
    const selectedStoreId = catalogStores.some(s => s.id === activeStoreId) ? activeStoreId : null;

    const meta = {
      ...clientMeta,
      portalRole,
      portalContext: context,
      portalContextVersion: 1,
      demo: Boolean(demo || user.demo),
      authMethod,
      simulated: Boolean(simulated),
      deniedPermissions: effectiveDenied,
    };

    const persistOnTx = tx => {
      const repo = createAuthRepository(tx);
      if (clearAccountFailureFor) {
        repo.clearLoginAttempt(makeAttemptKey(clearAccountFailureFor));
      }
      repo.createSession({
        userId: user.id,
        tokenDigest,
        sessionType,
        organizationId: user.organizationId || orgId,
        activeStoreId: selectedStoreId,
        idleExpiresAt: new Date(idleExpiresAtMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        clientMeta: meta,
      }, currentNow);
      repo.touchUserLastLogin(user.id, currentNow);
      if (auditEntry) {
        writeSqliteGovernanceAudit(tx, {
          actorUser: { role: portalRole, userId: user.id, username: user.username, storeId: store ? store.id : null },
          action: auditEntry.action,
          permissionCode: auditEntry.permissionCode || null,
          targetType: auditEntry.targetType || 'auth',
          targetId: auditEntry.targetId || (store ? `store:${store.id}` : `role:${portalRole}`),
          storeId: store ? store.id : null,
          outcome: auditEntry.outcome || 'success',
          detail: typeof auditEntry.buildDetail === 'function'
            ? auditEntry.buildDetail({ user, portalRole, roleScopes, store, demo: Boolean(demo || user.demo), authMethod })
            : (auditEntry.detail || {}),
        }, currentNow);
      }
    };

    if (isSqlite) {
      if (sqliteTx) {
        persistOnTx(sqliteTx);
      } else {
        try {
          withTransaction(sqliteDb, persistOnTx);
        } catch (err) {
          if (err instanceof Fault) throw err;
          throw fault(`会话签发或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
        }
      }
    } else {
      if (clearAccountFailureFor) {
        memLoginAttempts.delete(makeAttemptKey(clearAccountFailureFor));
      }
      memSessionsByDigest.set(tokenDigest, {
        id: randomUUID(),
        userId: user.id,
        tokenDigest,
        sessionType,
        organizationId: user.organizationId || orgId,
        activeStoreId: selectedStoreId,
        status: 'active',
        createdAtMs,
        lastSeenAtMs: createdAtMs,
        expiresAtMs,
        idleExpiresAtMs,
        clientMeta: meta,
      });
    }

    return buildPublicSessionPayload({
      token,
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      userType: user.userType,
      role: portalRole,
      sessionType,
      roleScopes,
      deniedPermissions: effectiveDenied,
      store,
      activeStoreId: store ? store.id : null,
      expiresAtMs,
      idleExpiresAtMs,
      ttlSeconds: Math.floor(effectiveTtlMs / 1000),
      idleTtlSeconds: Math.floor(effectiveIdleMs / 1000),
      demo: Boolean(demo || user.demo),
      authMethod,
      simulated: Boolean(simulated),
      mfaEnabled: Boolean(user.mfaEnabled),
      catalogStores,
    });
  }

  // Internal proof of the portal used at issue time, not a public role/DTO or a request claim.
  function isIssuedStoreSession(sess, user, meta) {
    return meta.portalContextVersion === 1 && meta.portalContext === 'store' &&
      sess.organizationId === orgId && user.organizationId === orgId &&
      user.userType === 'staff' && sess.sessionType === 'staff';
  }

  function resolveSessionInternal(req, { currentNow = now(), touch = true, sqliteTx = null, requireStorePortal = false } = {}) {
    const token = typeof req === 'string' ? req : extractToken(req);
    if (!token) return null;
    const tokenDigest = sha256Hex(token);
    const nowMs = currentNow.getTime();

    if (isSqlite) {
      const pendingRevoke = pendingCompatRevocations.get(tokenDigest);
      if (pendingRevoke) {
        persistCompatSessionRevocation(
          { id: pendingRevoke.sessionId, userId: pendingRevoke.userId },
          tokenDigest,
          pendingRevoke.reason,
          currentNow,
          sqliteTx
        );
        if (!sqliteTx && (pendingCompatRevocations.size > 0 || pendingCompatSweeps.length > 0)) {
          flushPendingCompatRevocations(currentNow);
        }
        return null;
      }
      if (!sqliteTx && (pendingCompatRevocations.size > 0 || pendingCompatSweeps.length > 0)) {
        flushPendingCompatRevocations(currentNow);
        if (pendingCompatRevocations.has(tokenDigest)) {
          return null;
        }
      }
      const dbHandle = sqliteTx || sqliteDb;
      const repo = createAuthRepository(dbHandle);
      const sess = repo.getSessionByDigest(tokenDigest);
      if (!sess || sess.status !== 'active') return null;
      const expMs = Date.parse(sess.expiresAt);
      const idleExpMs = Date.parse(sess.idleExpiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs || !Number.isFinite(idleExpMs) || idleExpMs <= nowMs) {
        if (!sqliteTx) {
          try {
            withTransaction(sqliteDb, tx => {
              createAuthRepository(tx).expireSession(sess.id, currentNow);
            });
          } catch { /* ignore */ }
        }
        return null;
      }

      const rawUser = repo.getUserById(sess.userId);
      if (!rawUser || rawUser.status !== 'active') return null;
      const liveScopes = repo.getActiveRoleScopes(rawUser.id);
      const memMeta = memUsersById.get(rawUser.id);
      const user = {
        ...rawUser,
        roleScopes: liveScopes,
        deniedPermissions: memMeta?.deniedPermissions || [],
        demo: Boolean(memMeta?.demo),
        source: memMeta?.source || 'db',
      };

      const meta = sess.clientMeta || {};
      // 若存在此前因存储读故障未完成的历史批量清扫快照，必须优先按历史禁用策略拦截，严禁因后续配置恢复而复活（P1-03-R4）
      if (pendingCompatSweeps.length > 0) {
        const sessCreatedMs = Date.parse(sess.createdAt);
        for (const sweep of pendingCompatSweeps) {
          if (!Number.isFinite(sessCreatedMs) || sessCreatedMs <= sweep.cutoffMs) {
            const sweepDecision = evaluateCompatSessionAccess(user, sess, meta, sweep);
            if (sweepDecision.state === COMPAT_SESSION_STATES.PERMANENT_REVOKE) {
              persistCompatSessionRevocation(sess, tokenDigest, sweepDecision.reason, currentNow, sqliteTx);
              return null;
            }
          }
        }
      }
      const compatAccess = evaluateCompatSessionAccess(user, sess, meta);
      if (compatAccess.state === COMPAT_SESSION_STATES.PERMANENT_REVOKE) {
        persistCompatSessionRevocation(sess, tokenDigest, compatAccess.reason, currentNow, sqliteTx);
        return null;
      }
      if (compatAccess.state === COMPAT_SESSION_STATES.TEMPORARY_UNAVAILABLE) {
        return null;
      }
      const effectiveRoleScopes = applyContinuousSessionConstraints(user, sess, meta);
      if (effectiveRoleScopes === null) {
        return null;
      }

      if (requireStorePortal && !isIssuedStoreSession(sess,user,meta)) return null;
      const isCustomer = sess.sessionType === 'customer';
      const effectiveTtlMs = isCustomer ? customerTtlMs : ttlMs;
      const effectiveIdleMs = isCustomer ? effectiveTtlMs : Math.min(idleTtlMs, effectiveTtlMs);
      const nextIdleExpMs = Math.min(expMs, nowMs + effectiveIdleMs);
      if (touch && !sqliteTx) {
        try {
          withTransaction(sqliteDb, tx => {
            createAuthRepository(tx).touchSession(sess.id, {
              lastSeenAt: currentNow.toISOString(),
              idleExpiresAt: new Date(nextIdleExpMs).toISOString(),
            });
          });
        } catch { /* ignore */ }
      }

      const deniedPermissions = [...new Set([...(Array.isArray(meta.deniedPermissions) ? meta.deniedPermissions : []), ...(user.deniedPermissions || [])])];
      const portalRole = resolvePortalRoleFromScopes(effectiveRoleScopes, meta.portalRole || null);
      const effectiveActiveStoreId = effectiveRoleScopes.some(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId === sess.activeStoreId) ? sess.activeStoreId : null;

      return buildPublicSessionPayload({
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        userType: user.userType,
        role: portalRole,
        sessionType: sess.sessionType,
        roleScopes: effectiveRoleScopes,
        deniedPermissions,
        activeStoreId: effectiveActiveStoreId,
        expiresAtMs: expMs,
        idleExpiresAtMs: touch && !sqliteTx ? nextIdleExpMs : idleExpMs,
        ttlSeconds: Math.floor(effectiveTtlMs / 1000),
        idleTtlSeconds: Math.floor(effectiveIdleMs / 1000),
        demo: Boolean(meta.demo || user.demo),
        authMethod: meta.authMethod || 'password',
        simulated: Boolean(meta.simulated),
        mfaEnabled: Boolean(user.mfaEnabled),
        catalogStores,
      });
    }

    const sess = memSessionsByDigest.get(tokenDigest);
    if (!sess || sess.status !== 'active') return null;
    if (sess.expiresAtMs <= nowMs || sess.idleExpiresAtMs <= nowMs) {
      memSessionsByDigest.delete(tokenDigest);
      return null;
    }

    const user = loadUserWithScopesById(sess.userId);
    if (!user || user.status !== 'active') {
      memSessionsByDigest.delete(tokenDigest);
      return null;
    }

    const meta = sess.clientMeta || {};
    const compatAccess = evaluateCompatSessionAccess(user, sess, meta);
    if (compatAccess.state === COMPAT_SESSION_STATES.PERMANENT_REVOKE) {
      persistCompatSessionRevocation(sess, tokenDigest, compatAccess.reason, currentNow);
      return null;
    }
    if (compatAccess.state === COMPAT_SESSION_STATES.TEMPORARY_UNAVAILABLE) {
      return null;
    }
    const effectiveRoleScopes = applyContinuousSessionConstraints(user, sess, meta);
    if (effectiveRoleScopes === null) {
      return null;
    }

    if (requireStorePortal && !isIssuedStoreSession(sess,user,meta)) return null;
    const isCustomer = sess.sessionType === 'customer';
    const effectiveTtlMs = isCustomer ? customerTtlMs : ttlMs;
    const effectiveIdleMs = isCustomer ? effectiveTtlMs : Math.min(idleTtlMs, effectiveTtlMs);
    if (touch) {
      sess.lastSeenAtMs = nowMs;
      sess.idleExpiresAtMs = Math.min(sess.expiresAtMs, nowMs + effectiveIdleMs);
    }

    const deniedPermissions = [...new Set([...(Array.isArray(meta.deniedPermissions) ? meta.deniedPermissions : []), ...(user.deniedPermissions || [])])];
    const portalRole = resolvePortalRoleFromScopes(effectiveRoleScopes, meta.portalRole || null);
    const effectiveActiveStoreId = effectiveRoleScopes.some(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId === sess.activeStoreId) ? sess.activeStoreId : null;

    return buildPublicSessionPayload({
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      userType: user.userType,
      role: portalRole,
      sessionType: sess.sessionType,
      roleScopes: effectiveRoleScopes,
      deniedPermissions,
      activeStoreId: effectiveActiveStoreId,
      expiresAtMs: sess.expiresAtMs,
      idleExpiresAtMs: sess.idleExpiresAtMs,
      ttlSeconds: Math.floor(effectiveTtlMs / 1000),
      idleTtlSeconds: Math.floor(effectiveIdleMs / 1000),
      demo: Boolean(meta.demo || user.demo),
      authMethod: meta.authMethod || 'password',
      simulated: Boolean(meta.simulated),
      mfaEnabled: Boolean(user.mfaEnabled),
      catalogStores,
    });
  }

  function resolveSession(req) {
    return resolveSessionInternal(req, { currentNow: now(), touch: true });
  }

  function verifyActiveSession(reqOrToken, currentNow = now(), sqliteTx = null) {
    return resolveSessionInternal(reqOrToken, { currentNow, touch: false, sqliteTx });
  }

  function actor(req, resolvedSession = undefined) {
    // 使用同源已校验会话，不再二次读取或重复触碰会话。
    const session = resolvedSession === undefined ? resolveSession(req) : resolvedSession;
    if (!session) {
      return {
        authenticated: false,
        rbacAuthoritative: true,
        role: 'customer',
        roles: [],
        roleScopes: [],
        permissions: [],
        userId: null,
        username: null,
        storeId: null,
      };
    }
    const deniedPermissions = session.deniedPermissions || [];
    return {
      authenticated: true,
      rbacAuthoritative: true,
      userId: session.userId,
      userType: session.userType || null,
      role: session.role,
      sessionType: session.sessionType,
      roles: session.roles,
      roleScopes: session.roleScopes,
      permissions: session.permissions,
      deniedPermissions,
      storeId: session.storeId,
      storeIds: session.storeIds,
      username: session.username,
      displayName: session.displayName,
      demo: session.demo,
      authMethod: session.authMethod,
      simulated: Boolean(session.simulated),
      organizationId: orgId,
    };
  }

  // ================= LOGIN =================

  function login(role, body = {}, meta = {}) {
    const requestedRole = typeof role === 'string' && role.trim() ? role.trim() : null;
    const validLoginRoles = ['store', 'hq', 'logistics', 'personal', 'customer', 'auditor', ...Object.keys(ROLES)];
    if (requestedRole !== null) {
      requireThat(validLoginRoles.includes(requestedRole), '不支持的登录角色', 400);
    }

    if ((requestedRole === 'logistics' || requestedRole === 'courier') && (compat.logisticsDisabled || isLogisticsDisabledEnv(activeEnv))) {
      throw fault('配送登录入口已禁用', 403, 'LOGIN_DISABLED');
    }

    const username = trimmed(body.username);
    const password = rawPassword(body.password);
    requireThat(username.length > 0 && password.length > 0, '请填写账号和密码', 400);

    const clientIp = normalizeIp(meta.clientIp || 'unknown');
    const loginEntry = trimmed(meta.entry) || `password:${requestedRole || 'personal'}`;
    const currentNow = now();
    const rateCheck = checkLoginRateLimit(username, currentNow, { clientIp, entry: loginEntry });
    if (rateCheck.locked) {
      const err = fault(`登录失败次数过多，已暂时锁定（维度：${rateCheck.dimension}），请 ${rateCheck.retryAfterSeconds} 秒后重试`, 429, 'LOGIN_RATE_LIMITED');
      err.rateLimited = true;
      err.dimension = rateCheck.dimension;
      err.retryAfterSeconds = rateCheck.retryAfterSeconds;
      err.lockedUntil = rateCheck.lockedUntil;
      err.failedCount = rateCheck.failedCount;
      throw err;
    }

    const requestedStoreId = trimmed(body.storeId);
    const safeStoreId = requestedStoreId
      ? (catalogStores.some(s => s.id === requestedStoreId) ? requestedStoreId : maskIdentifier(requestedStoreId))
      : null;

    const buildLoginSuccessAudit = () => ({
      action: 'auth.login.success',
      targetType: 'auth',
      outcome: 'success',
      buildDetail: ({ user, portalRole, roleScopes, store, demo, authMethod }) => ({
        role: portalRole,
        roles: [...new Set((roleScopes || []).map(rs => rs.role))],
        userId: user.id,
        storeId: store ? store.id : null,
        authMethod: authMethod || 'password',
        demo: Boolean(demo),
        outcome: 'success',
      }),
    });

    const failWithRateLimit = (err) => {
      if (err instanceof Fault && err.status === 401) {
        const res = recordLoginFailure(username, {
          roleHint: requestedRole,
          clientIp,
          entry: loginEntry,
          storeId: safeStoreId,
          reason: err.message,
          existingSession: meta.existingSession || null,
        }, currentNow);
        if (res.justLocked) {
          const lockErr = fault(`登录失败次数过多，已触发锁定保护（维度：${res.dimension}），请稍后重试`, 429, 'LOGIN_RATE_LIMITED');
          lockErr.rateLimited = true;
          lockErr.justLocked = true;
          lockErr.dimension = res.dimension;
          lockErr.failedCount = res.failedCount;
          lockErr.lockedUntil = res.lockedUntil;
          lockErr.retryAfterSeconds = res.retryAfterSeconds;
          lockErr.sqliteAudited = Boolean(res.sqliteAudited);
          throw lockErr;
        }
        err.sqliteAudited = Boolean(res.sqliteAudited);
      }
      throw err;
    };

    // A) 优先支持数据库/AUTH_USERS_JSON 注册的个人账号登录
    const registeredPersonal = loadUserWithScopesByUsername(username);
    const isPersonalUser = Boolean(
      registeredPersonal &&
      registeredPersonal.source !== 'demo' &&
      !registeredPersonal.id.startsWith('usr:store:') &&
      !registeredPersonal.id.startsWith('usr:hq:') &&
      !registeredPersonal.id.startsWith('usr:logistics:')
    );

    if (isPersonalUser) {
      if (registeredPersonal.status !== 'active') {
        throw fault('该账号已被停用或锁定，无法登录', 403, 'USER_DISABLED');
      }
      if (!registeredPersonal.passwordHash || !verifyPassword(password, registeredPersonal.passwordHash)) {
        return failWithRateLimit(fault('账号或密码错误', 401));
      }

      const scopes = registeredPersonal.roleScopes || [];
      const hasCourierOnly = scopes.length > 0 && scopes.every(rs => rs.role === 'courier');
      if ((compat.logisticsDisabled || isLogisticsDisabledEnv(activeEnv)) && (requestedRole === 'logistics' || requestedRole === 'courier' || hasCourierOnly)) {
        throw fault('配送登录入口已禁用', 403, 'LOGIN_DISABLED');
      }

      const storeScopes = scopes.filter(rs => rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId);
      let activeStoreId = null;

      const exactStore = ROLES[requestedRole]?.scopeLevel === SCOPE_LEVELS.STORE;
      if (requestedRole === 'store' || exactStore) {
        requireThat(requestedStoreId.length > 0, '请选择登录门店', 400);
        if (scopes.length > 0) {
          const allowedStores = new Set(storeScopes.map(rs => rs.storeId));
          if (!allowedStores.has(requestedStoreId)) {
            throw fault('该账号无权登录所选门店', 403, 'STORE_ACCESS_DENIED');
          }
          storeById(requestedStoreId, activeCatalog);
        }
        storeById(requestedStoreId, activeCatalog);
        activeStoreId = requestedStoreId;
      } else if (requestedStoreId) {
        if (scopes.length > 0) {
          const allowedStores = new Set(storeScopes.map(rs => rs.storeId));
          const hasOrgScope = scopes.some(rs => rs.scopeLevel === SCOPE_LEVELS.ORGANIZATION);
          if (!allowedStores.has(requestedStoreId) && !hasOrgScope) {
            throw fault('该账号无权登录所选门店', 403, 'STORE_ACCESS_DENIED');
          }
          storeById(requestedStoreId, activeCatalog);
          activeStoreId = allowedStores.has(requestedStoreId) ? requestedStoreId : null;
        }
      } else if (storeScopes.length === 1) {
        activeStoreId = storeScopes[0].storeId;
      }

      const portalContext = requestedRole || 'personal';
      const allowedScopes = confinePortalScopes(scopes, portalContext, activeStoreId);
      if (scopes.length > 0 && !allowedScopes?.length) throw fault('该账号无权登录所选入口', 403, 'PERMISSION_DENIED');
      const portalRole = resolvePortalRoleFromScopes(allowedScopes || [], requestedRole);

      return issueSessionForUser(registeredPersonal, {
        activeStoreId,
        legacyRole: portalRole,
        portalContext,
        demo: false,
        authMethod: 'password',
        clientMeta: { clientIp },
        clearAccountFailureFor: username,
        auditEntry: buildLoginSuccessAudit(),
        currentNow,
      });
    }

    // B) 兼容旧三类环境变量 / DEMO_MODE 账号登录：
    //    P1-03：兼容账号迁入内部用户库后，统一以内部用户库 passwordHash 为唯一凭证权威，
    //    改密后旧密码立即失效、新密码立即生效，不再回落静态启动密码。
    const verifyCompatCredential = (acc) => {
      if (acc.conflict) {
        return { matched: safeEqual(username, acc.user) && verifyPassword(password, acc.passwordHash), conflict: true, liveUser: null };
      }
      if (!safeEqual(username, acc.user)) {
        return { matched: false, conflict: false, liveUser: null };
      }
      const liveUser = loadUserWithScopesById(acc.id);
      if (!liveUser || !liveUser.passwordHash) {
        return { matched: false, conflict: false, liveUser: null };
      }
      return {
        matched: verifyPassword(password, liveUser.passwordHash),
        conflict: false,
        liveUser,
      };
    };

    if (requestedRole === 'store') {
      requireThat(requestedStoreId.length > 0, '请选择登录门店', 400);
      if (compat.globalStoreConfigError) {
        throw fault(compat.globalStoreConfigError, 503, 'AUTH_NOT_CONFIGURED');
      }
      if (compat.storeAccounts.length === 0) {
        throw fault('未配置门店登录凭证（包括显式演示凭证），门店登录未启用', 503, 'AUTH_NOT_CONFIGURED');
      }

      let matched = null;
      let matchedLiveUser = null;
      for (const acc of compat.storeAccounts) {
        const res = verifyCompatCredential(acc);
        if (res.matched) {
          matched = acc;
          matchedLiveUser = res.liveUser;
        }
      }

      if (matched) {
        if (matched.conflict) {
          throw fault('门店、总部与配送账号（及各门店之间）不得共用相同凭证，请分别配置独立账号密码', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
        }
        if (!matched.storeIds.includes(requestedStoreId)) {
          throw fault('该账号无权登录所选门店', 403, 'STORE_ACCESS_DENIED');
        }
        const liveUser = matchedLiveUser || loadUserWithScopesById(matched.id);
        if (!liveUser || liveUser.status !== 'active') {
          throw fault('该账号已被停用或锁定，无法登录', 403, 'USER_DISABLED');
        }
        storeById(requestedStoreId, activeCatalog);
        return issueSessionForUser(liveUser, {
          activeStoreId: requestedStoreId,
          legacyRole: 'store',
          portalContext: 'store',
          demo: matched.demo,
          authMethod: 'password',
          deniedPermissions: matched.deniedPermissions,
          clientMeta: { clientIp, compatCategory: 'store' },
          clearAccountFailureFor: username,
          auditEntry: buildLoginSuccessAudit(),
          currentNow,
        });
      }

      if (compat.misconfiguredStoreIds.has(requestedStoreId)) {
        throw fault('该门店账号密码配置不完整，拒绝启用登录', 503, 'AUTH_NOT_CONFIGURED');
      }
      const targetAccounts = compat.storeAccounts.filter(acc => acc.storeIds.includes(requestedStoreId));
      if (targetAccounts.length === 0) {
        const knownStore = catalogStores.some(s => s.id === requestedStoreId);
        if (knownStore) {
          throw fault('该门店未配置登录凭证（包括显式演示凭证），登录未启用', 503, 'AUTH_NOT_CONFIGURED');
        }
        return failWithRateLimit(fault('账号或密码错误', 401));
      }
      if (targetAccounts.every(acc => acc.conflict)) {
        throw fault('门店、总部与配送账号（及各门店之间）不得共用相同凭证，请分别配置独立账号密码', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
      }
      return failWithRateLimit(fault('账号或密码错误', 401));
    }

    if (requestedRole === 'hq' || requestedRole === 'logistics') {
      const cfg = requestedRole === 'hq' ? compat.hqCfg : compat.logisticsCfg;
      const acc = requestedRole === 'hq' ? compat.hqAccount : compat.logisticsAccount;
      if (cfg.misconfigured) {
        throw fault('该角色账号密码配置不完整，拒绝启用登录', 503, 'AUTH_NOT_CONFIGURED');
      }
      if (!acc) {
        throw fault('未配置该角色登录凭证（包括显式演示凭证），登录未启用', 503, 'AUTH_NOT_CONFIGURED');
      }
      if (acc.conflict) {
        throw fault('门店、总部与配送账号不得共用相同密码，请分别配置独立凭证', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
      }

      const check = verifyCompatCredential(acc);
      if (!check.matched) {
        return failWithRateLimit(fault('账号或密码错误', 401));
      }

      const liveUser = check.liveUser;
      if (!liveUser || liveUser.status !== 'active') {
        throw fault('该账号已被停用或锁定，无法登录', 403, 'USER_DISABLED');
      }
      return issueSessionForUser(liveUser, {
        activeStoreId: null,
        legacyRole: requestedRole,
        portalContext: requestedRole,
        demo: acc.demo,
        authMethod: 'password',
        deniedPermissions: acc.deniedPermissions,
        clientMeta: { clientIp, compatCategory: requestedRole },
        clearAccountFailureFor: username,
        auditEntry: buildLoginSuccessAudit(),
        currentNow,
      });
    }

    if (requestedRole === null || requestedRole === 'personal') {
      const candidates = [
        ...(compat.hqAccount && !compat.hqAccount.conflict ? [{ acc: compat.hqAccount, legacyRole: 'hq' }] : []),
        ...(compat.logisticsAccount && !compat.logisticsAccount.conflict ? [{ acc: compat.logisticsAccount, legacyRole: 'logistics' }] : []),
        ...compat.storeAccounts.filter(a => !a.conflict).map(acc => ({ acc, legacyRole: 'store' })),
      ];
      for (const { acc, legacyRole } of candidates) {
        const check = verifyCompatCredential(acc);
        if (check.matched) {
          const liveUser = check.liveUser;
          if (!liveUser || liveUser.status !== 'active') {
            throw fault('该账号已被停用或锁定，无法登录', 403, 'USER_DISABLED');
          }
          const candidateStore = legacyRole === 'store'
            ? (requestedStoreId && acc.storeIds.includes(requestedStoreId) ? requestedStoreId : acc.storeIds[0])
            : null;
          return issueSessionForUser(liveUser, {
            activeStoreId: candidateStore,
            legacyRole,
            portalContext: legacyRole,
            demo: acc.demo,
            authMethod: 'password',
            deniedPermissions: acc.deniedPermissions,
            clientMeta: { clientIp, compatCategory: legacyRole },
            clearAccountFailureFor: username,
            auditEntry: buildLoginSuccessAudit(),
            currentNow,
          });
        }
      }
    }

    return failWithRateLimit(fault('账号或密码错误', 401));
  }

  function logout(req, { session = null } = {}) {
    const token = extractToken(req);
    const currentNow = now();
    const resolvedSession = session || (token ? verifyActiveSession(token, currentNow) : null);
    const targetId = resolvedSession?.storeId
      ? `store:${resolvedSession.storeId}`
      : (resolvedSession ? `role:${resolvedSession.role}` : 'session');
    const detail = {
      hadSession: Boolean(resolvedSession),
      userId: resolvedSession?.userId || null,
      role: resolvedSession?.role || null,
      storeId: resolvedSession?.storeId || null,
      outcome: 'success',
    };

    if (token) {
      const tokenDigest = sha256Hex(token);
      if (isSqlite) {
        // P1-08-R2 & P1-09：先尝试撤销 + 安全变更指纹登记 + 安全审计同事务；
        // 若审计故障，绝不回滚撤销，立即提交撤销与安全变更指纹并写可靠持久化补偿记录；
        // 仅真实撤销有效活跃会话时登记指纹与同步切流清单，重复登出不重复登记。
        let revoked = false;
        try {
          revoked = withTransaction(sqliteDb, tx => {
            const didRevoke = createAuthRepository(tx).revokeSessionByDigest(tokenDigest, 'logout', currentNow);
            if (didRevoke) {
              createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.logout', currentNow);
            }
            writeSqliteGovernanceAudit(tx, {
              actorUser: resolvedSession,
              action: 'auth.logout',
              permissionCode: null,
              targetType: 'auth',
              targetId,
              storeId: resolvedSession?.storeId || null,
              outcome: 'success',
              detail: { ...detail, hadSession: Boolean(resolvedSession || didRevoke) },
            }, currentNow);
            return didRevoke;
          });
          if (revoked) notifySecurityWrite();
          return { ok: true, revoked, auditRecorded: true };
        } catch (auditErr) {
          revoked = withTransaction(sqliteDb, tx => {
            const didRevoke = createAuthRepository(tx).revokeSessionByDigest(tokenDigest, 'logout', currentNow);
            if (didRevoke) {
              createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.logout', currentNow);
            }
            return didRevoke;
          });
          if (revoked) notifySecurityWrite();
          const comp = recordAuditCompensation({
            actorUser: resolvedSession,
            action: 'auth.logout',
            targetType: 'auth',
            targetId,
            storeId: resolvedSession?.storeId || null,
            outcome: 'success',
            detail: { ...detail, hadSession: Boolean(resolvedSession || revoked) },
            error: auditErr,
          }, currentNow);
          return {
            ok: true,
            revoked,
            auditRecorded: false,
            auditCompensationId: comp.compensationId,
            auditCompensationPersisted: Boolean(comp.persisted),
          };
        }
      } else {
        const had = memSessionsByDigest.delete(tokenDigest);
        return { ok: true, revoked: had, auditRecorded: true };
      }
    } else if (isSqlite) {
      try {
        withTransaction(sqliteDb, tx => {
          writeSqliteGovernanceAudit(tx, {
            actorUser: resolvedSession,
            action: 'auth.logout',
            permissionCode: null,
            targetType: 'auth',
            targetId,
            storeId: null,
            outcome: 'success',
            detail,
          }, currentNow);
        });
        return { ok: true, revoked: false, auditRecorded: true };
      } catch (auditErr) {
        const comp = recordAuditCompensation({
          actorUser: resolvedSession,
          action: 'auth.logout',
          targetType: 'auth',
          targetId,
          storeId: null,
          outcome: 'success',
          detail,
          error: auditErr,
        }, currentNow);
        return {
          ok: true,
          revoked: false,
          auditRecorded: false,
          auditCompensationId: comp.compensationId,
          auditCompensationPersisted: Boolean(comp.persisted),
        };
      }
    }
    return { ok: true, revoked: false, auditRecorded: true };
  }

  // ================= ADMIN USER / ROLE / SESSION MANAGEMENT =================

  function writeSqliteGovernanceAudit(tx, { actorUser, action, permissionCode, targetType, targetId, storeId = null, before = null, after = null, detail = {}, outcome = 'success' }, currentNow) {
    const auditRepo = createAuditRepository(tx);
    const actorUserId = actorUser?.userId
      ? (tx.get('SELECT id FROM users WHERE id = ?', [actorUser.userId]) ? actorUser.userId : null)
      : null;
    auditRepo.appendAuditLog({
      organizationId: orgId,
      storeId,
      actorUserId,
      actorLabel: formatActor(actorUser),
      permissionCode,
      action,
      targetType,
      targetId,
      outcome,
      before,
      after,
      detail,
    }, currentNow);
  }

  function toPublicUser(u, identities = []) {
    return {
      id: u.id,
      organizationId: u.organizationId,
      username: u.username,
      displayName: u.displayName,
      userType: u.userType,
      status: u.status,
      mfaEnabled: Boolean(u.mfaEnabled),
      passwordAlgo: u.passwordAlgo || null,
      roles: [...new Set((u.roleScopes || []).map(rs => rs.role))],
      roleScopes: (u.roleScopes || []).map(rs => ({
        role: rs.role,
        scopeLevel: rs.scopeLevel,
        organizationId: rs.organizationId,
        storeId: rs.storeId ?? null,
      })),
      identities: identities.map(ident => ({
        id: ident.id,
        provider: ident.provider,
        appId: ident.appId,
        subjectMasked: maskIdentifier(ident.subject),
        status: ident.status,
      })),
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    };
  }

  function listUsers() {
    if (isSqlite) {
      const repo = createAuthRepository(sqliteDb);
      return repo.listUsers(orgId).map(u => {
        const roleScopes = repo.getActiveRoleScopes(u.id);
        const identities = repo.listIdentitiesByUserId(u.id);
        return toPublicUser({ ...u, roleScopes }, identities);
      });
    }
    return [...memUsersById.values()].map(u => toPublicUser(u, []));
  }

  function createUser(input = {}, actorUser = null) {
    // P1-02: 内部 User ID 一律由服务端生成，禁止客户端指定或借创建接口覆盖既有用户
    const suppliedId = trimmed(input.id ?? input.userId);
    if (suppliedId) {
      const existsAlready = isSqlite
        ? Boolean(createAuthRepository(sqliteDb).getUserById(suppliedId))
        : memUsersById.has(suppliedId);
      if (existsAlready) {
        throw fault(`内部用户 ID ${suppliedId} 已存在，禁止复用或覆盖既有用户`, 409, 'DUPLICATE_USER_ID');
      }
      throw fault('内部用户 ID 由服务端统一生成，禁止客户端指定', 400, 'CLIENT_USER_ID_FORBIDDEN');
    }

    const username = trimmed(input.username);
    requireThat(username.length >= 2 && username.length <= 64, '用户名长度须为 2–64 个字符', 400);
    requireThat(/^[a-zA-Z0-9._-]+$/.test(username), '用户名仅允许字母、数字、点、下划线与连字符', 400);

    let passwordHash = null;
    if (typeof input.passwordHash === 'string' && input.passwordHash.trim()) {
      requireThat(isScryptHash(input.passwordHash.trim()), 'passwordHash 必须为合法 scrypt 哈希串', 400);
      passwordHash = input.passwordHash.trim();
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      requireThat(input.password.length >= 8, '个人账号密码长度不得少于 8 位', 400);
      passwordHash = hashPassword(input.password);
    } else {
      throw fault('创建个人账号必须提供 password 或 scrypt passwordHash（禁止默认密码）', 400);
    }

    const rawRoles = Array.isArray(input.roleScopes)
      ? input.roleScopes
      : (Array.isArray(input.roles) ? input.roles.map(r => (typeof r === 'string' ? { role: r, storeId: input.storeId ?? null } : r)) : []);
    const roleScopes = normalizeRoleScopes(rawRoles, { organizationId: orgId, catalogStores });
    requireThat(roleScopes.length > 0, '创建用户必须至少授予一个有效角色及范围', 400);

    const displayName = trimmed(input.displayName) || username;
    const userType = input.userType && ['staff', 'customer', 'courier', 'auditor'].includes(input.userType)
      ? input.userType
      : deriveSessionType(roleScopes);

    // P1-07: 用户类型与角色类型必须严格一致（禁止顾客/员工混授）
    for (const rs of roleScopes) {
      if (!isRoleCompatibleWithUserType(userType, rs.role)) {
        throw fault(`角色 ${rs.role} 与用户身份类型 ${userType} 不匹配，禁止跨类型授权`, 400, 'ROLE_USER_TYPE_MISMATCH');
      }
    }

    // P1-01: 职责分离——普通账号管理权不能创建财务或高权限角色账号
    const roleCodes = roleScopes.map(rs => rs.role);
    if (actorUser) {
      if (!hasPermission(actorUser, 'auth:manage_users')) {
        throw fault('缺少普通账号管理权限（auth:manage_users）', 403, 'PERMISSION_DENIED');
      }
      if (roleCodes.some(isFinanceControlledRole) && !hasPermission(actorUser, 'auth:manage_finance_roles')) {
        throw fault('创建财务角色账号需要独立财务角色授权权限（auth:manage_finance_roles）', 403, 'PERMISSION_DENIED');
      }
      if (roleCodes.some(r => isPrivilegedRole(r) && !isFinanceControlledRole(r)) && !hasPermission(actorUser, 'auth:grant_privileged_roles')) {
        throw fault('创建高权限角色账号需要独立高权角色授权权限（auth:grant_privileged_roles）', 403, 'PERMISSION_DENIED');
      }
    }

    const mfaEnabled = Boolean(input.mfaEnabled);
    const currentNow = now();
    const serverGeneratedId = `usr:${randomUUID()}`;

    if (isSqlite) {
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          if (repo.getUserByUsername(username)) {
            throw fault(`用户名 ${username} 已存在（禁止共享账号）`, 409, 'DUPLICATE_USERNAME');
          }
          if (repo.findUserByPasswordHash(passwordHash)) {
            throw fault('禁止不同个人账号复用相同密码哈希', 409, 'SHARED_CREDENTIALS_FORBIDDEN');
          }
          let created;
          try {
            created = repo.createUser({
              id: serverGeneratedId,
              organizationId: orgId,
              username,
              displayName,
              userType,
              passwordHash,
              passwordAlgo: 'scrypt',
              mfaEnabled,
              status: 'active',
            }, currentNow);
          } catch (err) {
            if (err?.code === 'DUPLICATE_USER_ID') throw fault(err.message, 409, 'DUPLICATE_USER_ID');
            if (err?.code === 'DUPLICATE_USERNAME') throw fault(err.message, 409, 'DUPLICATE_USERNAME');
            throw err;
          }

          const grantedBy = actorUser?.userId && tx.get('SELECT id FROM users WHERE id = ?', [actorUser.userId])
            ? actorUser.userId
            : null;
          for (const rs of roleScopes) {
            repo.grantRoleScope({
              userId: created.id,
              roleCode: rs.role,
              organizationId: orgId,
              storeId: rs.storeId ?? null,
              grantedBy,
            }, currentNow);
          }
          const activeScopes = repo.getActiveRoleScopes(created.id);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'rbac.user.create',
            permissionCode: requiredPermissionForTargetUserGovernance(roleCodes, { userType }),
            targetType: 'user',
            targetId: created.id,
            after: {
              userId: created.id,
              username: created.username,
              userType: created.userType,
              roles: activeScopes.map(s => s.role),
              storeIds: activeScopes.map(s => s.storeId).filter(Boolean),
            },
            detail: {
              targetUserId: created.id,
              username: created.username,
              userType: created.userType,
              roles: activeScopes.map(s => s.role),
              storeIds: activeScopes.map(s => s.storeId).filter(Boolean),
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'rbac.user.create', currentNow);
          return toPublicUser({ ...created, roleScopes: activeScopes }, []);
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`用户创建或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return out;
    }

    if (memUsersById.has(serverGeneratedId)) {
      throw fault(`内部用户 ID ${serverGeneratedId} 已存在`, 409, 'DUPLICATE_USER_ID');
    }
    if (memUsersByUsername.has(username.toLowerCase())) {
      throw fault(`用户名 ${username} 已存在（禁止共享账号）`, 409, 'DUPLICATE_USERNAME');
    }
    for (const existing of memUsersById.values()) {
      if (existing.passwordHash && existing.passwordHash === passwordHash) {
        throw fault('禁止不同个人账号复用相同密码哈希', 409, 'SHARED_CREDENTIALS_FORBIDDEN');
      }
    }
    const created = registerMemUser({
      id: serverGeneratedId,
      organizationId: orgId,
      username,
      displayName,
      userType,
      passwordHash,
      mfaEnabled,
      status: 'active',
      roleScopes,
      source: 'personal',
      demo: false,
    });
    return toPublicUser(created, []);
  }

  function grantUserRole(userId, { role, storeId = null } = {}, actorUser = null) {
    requireThat(isValidRoleCode(role), '无效的角色代码', 400);
    const roleDef = ROLES[role];
    let normalizedStoreId = null;
    if (roleDef.scopeLevel === SCOPE_LEVELS.STORE) {
      normalizedStoreId = trimmed(storeId);
      requireThat(normalizedStoreId.length > 0, '门店级角色必须指定 storeId', 400);
      storeById(normalizedStoreId, activeCatalog);
    }

    // P1-01: 管理员严禁为本人授予任何资金权限角色（即使持有高权授权也不例外）
    if (actorUser && actorUser.userId && actorUser.userId === userId && roleHasFinancialPermission(role)) {
      throw fault('职责分离禁止管理员为本人授予任何资金权限角色', 403, 'SELF_FINANCIAL_GRANT_FORBIDDEN');
    }
    const requiredPerm = requiredPermissionForRoleGovernance(role);
    if (actorUser && !hasPermission(actorUser, requiredPerm)) {
      throw fault(`授予角色 ${role} 需要独立权限 ${requiredPerm}`, 403, 'PERMISSION_DENIED');
    }

    const currentNow = now();

    if (isSqlite) {
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const user = repo.getUserById(userId);
          requireThat(user, '用户不存在', 404);
          // P1-07: 用户类型与角色类型必须严格一致
          if (!isRoleCompatibleWithUserType(user.userType, role)) {
            throw fault(`用户类型 ${user.userType} 不可授予角色 ${role}（禁止顾客/员工跨类型授权）`, 400, 'ROLE_USER_TYPE_MISMATCH');
          }
          const beforeScopes = repo.getActiveRoleScopes(userId);
          const grantedBy = actorUser?.userId && tx.get('SELECT id FROM users WHERE id = ?', [actorUser.userId])
            ? actorUser.userId
            : null;
          repo.grantRoleScope({
            userId,
            roleCode: role,
            organizationId: orgId,
            storeId: normalizedStoreId,
            grantedBy,
          }, currentNow);
          const afterScopes = repo.getActiveRoleScopes(userId);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'rbac.role.grant',
            permissionCode: requiredPerm,
            targetType: 'user',
            targetId: userId,
            storeId: normalizedStoreId,
            before: { roles: beforeScopes.map(s => `${s.role}@${s.storeId || 'org'}`) },
            after: { roles: afterScopes.map(s => `${s.role}@${s.storeId || 'org'}`) },
            detail: {
              targetUserId: userId,
              role,
              storeId: normalizedStoreId,
              scopeLevel: roleDef.scopeLevel,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'rbac.role.grant', currentNow);
          return toPublicUser({ ...user, roleScopes: afterScopes }, repo.listIdentitiesByUserId(userId));
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`角色授予或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return out;
    }

    const user = memUsersById.get(userId);
    requireThat(user, '用户不存在', 404);
    if (!isRoleCompatibleWithUserType(user.userType, role)) {
      throw fault(`用户类型 ${user.userType} 不可授予角色 ${role}（禁止顾客/员工跨类型授权）`, 400, 'ROLE_USER_TYPE_MISMATCH');
    }
    const nextScopes = normalizeRoleScopes(
      [...user.roleScopes, { role, scopeLevel: roleDef.scopeLevel, organizationId: orgId, storeId: normalizedStoreId }],
      { organizationId: orgId, catalogStores }
    );
    user.roleScopes = nextScopes;
    user.updatedAt = currentNow.toISOString();
    return toPublicUser(user, []);
  }

  function revokeUserRole(userId, { role, storeId = null } = {}, actorUser = null) {
    requireThat(isValidRoleCode(role), '无效的角色代码', 400);
    const requiredPerm = requiredPermissionForRoleGovernance(role);
    if (actorUser && !hasPermission(actorUser, requiredPerm)) {
      throw fault(`撤销角色 ${role} 需要独立权限 ${requiredPerm}`, 403, 'PERMISSION_DENIED');
    }
    const roleDef = ROLES[role];
    const normalizedStoreId = roleDef.scopeLevel === SCOPE_LEVELS.STORE ? trimmed(storeId) || null : null;
    const currentNow = now();

    if (isSqlite) {
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const user = repo.getUserById(userId);
          requireThat(user, '用户不存在', 404);
          const beforeScopes = repo.getActiveRoleScopes(userId);
          repo.revokeRoleScope({
            userId,
            roleCode: role,
            organizationId: orgId,
            storeId: normalizedStoreId,
          }, currentNow);
          const afterScopes = repo.getActiveRoleScopes(userId);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'rbac.role.revoke',
            permissionCode: requiredPerm,
            targetType: 'user',
            targetId: userId,
            storeId: normalizedStoreId,
            before: { roles: beforeScopes.map(s => `${s.role}@${s.storeId || 'org'}`) },
            after: { roles: afterScopes.map(s => `${s.role}@${s.storeId || 'org'}`) },
            detail: {
              targetUserId: userId,
              role,
              storeId: normalizedStoreId,
              scopeLevel: roleDef.scopeLevel,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'rbac.role.revoke', currentNow);
          return toPublicUser({ ...user, roleScopes: afterScopes }, repo.listIdentitiesByUserId(userId));
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`角色撤销或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return out;
    }

    const user = memUsersById.get(userId);
    requireThat(user, '用户不存在', 404);
    user.roleScopes = user.roleScopes.filter(rs => !(rs.role === role && (rs.storeId ?? null) === normalizedStoreId));
    user.updatedAt = currentNow.toISOString();
    return toPublicUser(user, []);
  }

  function revokeUserSessions({ userId = null, username = null, reason = 'admin_revoke' } = {}, actorUser = null) {
    const targetUser = userId ? loadUserWithScopesById(userId) : (username ? loadUserWithScopesByUsername(username) : null);
    requireThat(targetUser, '目标用户不存在', 404);
    const currentNow = now();

    if (isSqlite) {
      let out;
      // P1-09: 紧急会话撤销与审计同事务；若审计故障，绝不回滚撤销，先提交撤销并落可靠补偿记录
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const revokedCount = repo.revokeSessionsByUserId(targetUser.id, reason, currentNow);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'auth.session.revoke',
            permissionCode: 'auth:revoke_sessions',
            targetType: 'user',
            targetId: targetUser.id,
            detail: {
              targetUserId: targetUser.id,
              revokedCount,
              reason,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.session.revoke', currentNow);
          return { ok: true, userId: targetUser.id, revokedCount, auditRecorded: true };
        });
      } catch (auditErr) {
        if (auditErr instanceof Fault) throw auditErr;
        const revokedCount = withTransaction(sqliteDb, tx => {
          const count = createAuthRepository(tx).revokeSessionsByUserId(targetUser.id, reason, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.session.revoke', currentNow);
          return count;
        });
        const comp = recordAuditCompensation({
          actorUser,
          action: 'auth.session.revoke',
          permissionCode: 'auth:revoke_sessions',
          targetType: 'user',
          targetId: targetUser.id,
          detail: {
            targetUserId: targetUser.id,
            revokedCount,
            reason,
            outcome: 'success',
          },
          error: auditErr,
        }, currentNow);
        out = {
          ok: true,
          userId: targetUser.id,
          revokedCount,
          auditRecorded: false,
          auditCompensationId: comp.compensationId,
          auditCompensationPersisted: Boolean(comp.persisted),
        };
      }
      notifySecurityWrite();
      return out;
    }

    let revokedCount = 0;
    for (const [digestKey, sess] of memSessionsByDigest.entries()) {
      if (sess.userId === targetUser.id) {
        memSessionsByDigest.delete(digestKey);
        revokedCount += 1;
      }
    }
    return { ok: true, userId: targetUser.id, revokedCount, auditRecorded: true };
  }

  function disableUser(userId, { reason = 'admin_disable' } = {}, actorUser = null) {
    const preTarget = loadUserWithScopesById(userId);
    requireThat(preTarget, '用户不存在', 404);
    const requiredPerm = requiredPermissionForTargetUserGovernance(preTarget.roleScopes, { userType: preTarget.userType });
    if (actorUser && !hasPermission(actorUser, requiredPerm)) {
      throw fault(`停用该高权/财务账号需要独立权限 ${requiredPerm}`, 403, 'PERMISSION_DENIED');
    }

    const currentNow = now();
    if (isSqlite) {
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const user = repo.getUserById(userId);
          requireThat(user, '用户不存在', 404);
          const liveScopes = repo.getActiveRoleScopes(userId);
          const txPerm = requiredPermissionForTargetUserGovernance(liveScopes, { userType: user.userType });
          if (actorUser && !hasPermission(actorUser, txPerm)) {
            throw fault(`停用该高权/财务账号需要独立权限 ${txPerm}`, 403, 'PERMISSION_DENIED');
          }
          const updated = repo.updateUserStatus(userId, 'disabled', currentNow);
          const revokedCount = repo.revokeSessionsByUserId(userId, `user_disabled:${reason}`, currentNow);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'rbac.user.disable',
            permissionCode: txPerm,
            targetType: 'user',
            targetId: userId,
            before: { status: user.status },
            after: { status: 'disabled', revokedSessions: revokedCount },
            detail: {
              targetUserId: userId,
              previousStatus: user.status,
              status: 'disabled',
              revokedSessions: revokedCount,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'rbac.user.disable', currentNow);
          return {
            user: toPublicUser({ ...updated, roleScopes: liveScopes }, repo.listIdentitiesByUserId(userId)),
            revokedSessions: revokedCount,
          };
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`账号停用或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return out;
    }

    const user = memUsersById.get(userId);
    requireThat(user, '用户不存在', 404);
    user.status = 'disabled';
    user.updatedAt = currentNow.toISOString();
    let revokedCount = 0;
    for (const [digestKey, sess] of memSessionsByDigest.entries()) {
      if (sess.userId === userId) {
        memSessionsByDigest.delete(digestKey);
        revokedCount += 1;
      }
    }
    return { user: toPublicUser(user, []), revokedSessions: revokedCount };
  }

  function changeUserPassword(userId, { password = null, passwordHash = null } = {}, actorUser = null) {
    const preTarget = loadUserWithScopesById(userId);
    requireThat(preTarget, '用户不存在', 404);
    const requiredPerm = requiredPermissionForTargetUserGovernance(preTarget.roleScopes, { userType: preTarget.userType });
    if (actorUser && !hasPermission(actorUser, requiredPerm)) {
      throw fault(`重置该高权/财务账号密码需要独立权限 ${requiredPerm}`, 403, 'PERMISSION_DENIED');
    }

    let nextHash = null;
    if (typeof passwordHash === 'string' && passwordHash.trim()) {
      requireThat(isScryptHash(passwordHash.trim()), 'passwordHash 必须为合法 scrypt 哈希串', 400);
      nextHash = passwordHash.trim();
    } else if (typeof password === 'string' && password.length > 0) {
      requireThat(password.length >= 8, '新密码长度不得少于 8 位', 400);
      nextHash = hashPassword(password);
    } else {
      throw fault('必须提供新密码或 scrypt passwordHash', 400);
    }
    const currentNow = now();

    if (isSqlite) {
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const user = repo.getUserById(userId);
          requireThat(user, '用户不存在', 404);
          const liveScopes = repo.getActiveRoleScopes(userId);
          const txPerm = requiredPermissionForTargetUserGovernance(liveScopes, { userType: user.userType });
          if (actorUser && !hasPermission(actorUser, txPerm)) {
            throw fault(`重置该高权/财务账号密码需要独立权限 ${txPerm}`, 403, 'PERMISSION_DENIED');
          }
          if (repo.findUserByPasswordHash(nextHash, userId)) {
            throw fault('禁止不同个人账号复用相同密码哈希', 409, 'SHARED_CREDENTIALS_FORBIDDEN');
          }
          repo.updateUserPassword(userId, nextHash, 'scrypt', currentNow);
          const revokedCount = repo.revokeSessionsByUserId(userId, 'password_changed', currentNow);
          writeSqliteGovernanceAudit(tx, {
            actorUser,
            action: 'rbac.user.password_change',
            permissionCode: txPerm,
            targetType: 'user',
            targetId: userId,
            detail: {
              targetUserId: userId,
              revokedSessions: revokedCount,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(orgId, 'rbac.user.password_change', currentNow);
          return { ok: true, userId, revokedSessions: revokedCount };
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`密码修改或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return out;
    }

    const user = memUsersById.get(userId);
    requireThat(user, '用户不存在', 404);
    for (const existing of memUsersById.values()) {
      if (existing.id !== userId && existing.passwordHash && existing.passwordHash === nextHash) {
        throw fault('禁止不同个人账号复用相同密码哈希', 409, 'SHARED_CREDENTIALS_FORBIDDEN');
      }
    }
    user.passwordHash = nextHash;
    user.passwordAlgo = 'scrypt';
    user.updatedAt = currentNow.toISOString();
    let revokedCount = 0;
    for (const [digestKey, sess] of memSessionsByDigest.entries()) {
      if (sess.userId === userId) {
        memSessionsByDigest.delete(digestKey);
        revokedCount += 1;
      }
    }
    return { ok: true, userId, revokedSessions: revokedCount };
  }

  function ensureCustomerUser({ id = null, displayName = '微信顾客' } = {}) {
    const currentNow = now();
    if (isSqlite) {
      let createdNew = false;
      const out = withTransaction(sqliteDb, tx => {
        const repo = createAuthRepository(tx);
        if (id) {
          const existing = repo.getUserById(id);
          if (existing) {
            requireThat(existing.userType === 'customer', '指定内部 ID 非顾客账号，禁止复用', 409, 'DUPLICATE_USER_ID');
            return {
              ...existing,
              roleScopes: repo.getActiveRoleScopes(existing.id),
              deniedPermissions: [],
            };
          }
        }
        const created = repo.createUser({
          id: id || `usr:cust:${randomUUID()}`,
          organizationId: orgId,
          username: null,
          displayName,
          userType: 'customer',
          passwordHash: null,
          passwordAlgo: null,
          mfaEnabled: false,
          status: 'active',
        }, currentNow);
        repo.grantRoleScope({
          userId: created.id,
          roleCode: 'customer',
          organizationId: orgId,
          storeId: null,
          grantedBy: null,
        }, currentNow);
        createCatalogRepository(tx).recordBusinessWrite(orgId, 'auth.customer.create', currentNow);
        createdNew = true;
        return {
          ...created,
          roleScopes: repo.getActiveRoleScopes(created.id),
          deniedPermissions: [],
        };
      });
      if (createdNew) notifySecurityWrite();
      return out;
    }

    const uid = id || `usr:cust:${randomUUID()}`;
    const existing = memUsersById.get(uid);
    if (existing) {
      requireThat(existing.userType === 'customer', '指定内部 ID 非顾客账号，禁止复用', 409, 'DUPLICATE_USER_ID');
      return existing;
    }
    return registerMemUser({
      id: uid,
      organizationId: orgId,
      username: null,
      displayName,
      userType: 'customer',
      passwordHash: null,
      status: 'active',
      roleScopes: [{ role: 'customer', scopeLevel: SCOPE_LEVELS.GLOBAL, organizationId: orgId, storeId: null }],
      source: 'wechat',
      demo: false,
    });
  }

  return {
    resolveSession,
    verifyActiveSession,
    verifyStorePortal: (req, currentNow) => resolveSessionInternal(req, { currentNow, touch: false, requireStorePortal: true }),
    actor,
    login,
    logout,
    issueSessionForUser,
    ensureCustomerUser,
    loadUserWithScopesById,
    loadUserWithScopesByUsername,
    listUsers,
    createUser,
    grantUserRole,
    revokeUserRole,
    disableUser,
    changeUserPassword,
    revokeUserSessions,
    consumeRateLimitBucket,
    reloadCompatConfig,
    getWechatSecurityConfig,
    getPendingAuditCompensations: () => {
      syncCompensationsFromDisk(now());
      return [...pendingCompensationMap.values()].map(item => ({ ...item }));
    },
    getAuditCompensationHealth,
    flushAuditCompensations,
    getCompatRevocationHealth,
    flushPendingCompatRevocations,
    inspectRateLimitCount: () => (isSqlite ? createAuthRepository(sqliteDb).countLoginAttempts() : memLoginAttempts.size),
    ttlMs,
    ttlSeconds,
    idleTtlMs,
    idleTtlSeconds,
    customerTtlMs,
    customerTtlSeconds,
    get demoMode() {
      return compat.demoMode && isDemoMode(activeEnv);
    },
    get logisticsDisabled() {
      return compat.logisticsDisabled || isLogisticsDisabledEnv(activeEnv);
    },
    organizationId: orgId,
    isSqlite,
    sessionCount: () => (isSqlite ? createAuthRepository(sqliteDb).countActiveSessions(now()) : memSessionsByDigest.size),
    // 仅供测试验证：确认服务端会话存储仅存 SHA-256 摘要，不存令牌原文
    inspectSessionKeys: () => (
      isSqlite
        ? sqliteDb.all('SELECT token_digest, status, revoke_reason FROM sessions').map(r => ({
            tokenDigest: r.token_digest,
            status: r.status,
            revokeReason: r.revoke_reason ?? null,
          }))
        : [...memSessionsByDigest.entries()].map(([k, v]) => ({ tokenDigest: k, status: v.status, revokeReason: v.revokeReason ?? null }))
    ),
  };
}
