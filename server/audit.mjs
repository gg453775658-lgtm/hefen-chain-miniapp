import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_AUDIT_LOG_PATH = resolve(root, '.data/audit.log');

const SENSITIVE_KEY_RE = /(pass(word)?|pwd|secret|app[_-]?secret|session[_-]?key|token|invite[_-]?token|open[_-]?id|union[_-]?id|authorization|bearer|cookie|credential|private[_-]?key|access[_-]?key|api[_-]?key|raw[_-]?body|request[_-]?body|id[_-]?card|identity|phone|mobile)/i;

const SENSITIVE_VALUE_PATTERNS = [
  [/(?:session[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|private[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi, '[REDACTED]'],
  [/\b(?:Bearer|Basic|session[_-]?key|app[_-]?secret|access[_-]?token|password|passwd)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '[REDACTED]'],
  [/(?:session[_-]?key|app[_-]?secret|access[_-]?token|password|passwd|token)[_-][A-Za-z0-9._-]{2,}/gi, '[REDACTED]'],
  [/(?:session[_-]?key|app[_-]?secret)[A-Za-z0-9._-]{2,}/gi, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '[REDACTED_ID]'],
  [/(?<!\d)[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?!\d)/g, '[REDACTED_ID]'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]'],
  [/(?<!\d)1[3-9]\d[-\s]\d{4}[-\s]\d{4}(?!\d)/g, '[REDACTED_PHONE]'],
];

const SENSITIVE_IDENTIFIER_RE = /(?:session[_-]?key|app[_-]?secret|secret|token|pass|pwd|bearer|[\s:=])|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/i;

const MAX_STRING_LEN = 240;
const MAX_DEPTH = 3;
const MAX_ARRAY_LEN = 30;
const MAX_OBJECT_KEYS = 20;

export const AUDIT_DETAIL_WHITELIST = Object.freeze({
  'auth.login.success': Object.freeze(['role', 'roles', 'userId', 'storeId', 'authMethod', 'demo', 'outcome']),
  'auth.login.failure': Object.freeze(['role', 'usernameDigest', 'storeId', 'status', 'code', 'reason', 'dimension', 'outcome']),
  'auth.login.locked': Object.freeze(['role', 'usernameDigest', 'failedCount', 'lockedUntil', 'retryAfterSeconds', 'dimension', 'code', 'outcome']),
  'auth.logout': Object.freeze(['hadSession', 'userId', 'role', 'storeId', 'outcome']),
  'auth.session.revoke': Object.freeze(['targetUserId', 'revokedCount', 'reason', 'outcome']),
  'auth.session.compat_revoke.failed': Object.freeze(['sessionId', 'userId', 'reason', 'error', 'errorCode', 'pendingCount', 'pendingSweepCount', 'scope', 'outcome']),
  'auth.wechat.login.success': Object.freeze(['userId', 'openidDigest', 'provider', 'authMethod', 'simulated', 'isNewUser', 'outcome']),
  'auth.wechat.login.failure': Object.freeze(['status', 'code', 'reason', 'dimension', 'retryAfterSeconds', 'outcome']),
  'auth.audit.compensation': Object.freeze(['compensationId', 'originalAction', 'target', 'auditError', 'outcome']),
  'auth.audit.compensation.corrupt': Object.freeze(['stage', 'reason', 'compensationId', 'byteOffset', 'byteLength', 'expectedBytes', 'fragmentSha256', 'quarantinePath', 'isolated', 'corruptCount', 'outcome']),
  'rbac.user.create': Object.freeze(['targetUserId', 'username', 'userType', 'roles', 'storeIds', 'outcome']),
  'rbac.user.disable': Object.freeze(['targetUserId', 'previousStatus', 'status', 'revokedSessions', 'outcome']),
  'rbac.user.password_change': Object.freeze(['targetUserId', 'revokedSessions', 'outcome']),
  'rbac.role.grant': Object.freeze(['targetUserId', 'role', 'storeId', 'scopeLevel', 'outcome']),
  'rbac.role.revoke': Object.freeze(['targetUserId', 'role', 'storeId', 'scopeLevel', 'outcome']),
  'rbac.permission.denied': Object.freeze(['permission', 'financial', 'roles', 'storeId', 'targetStoreId', 'method', 'path', 'code', 'reason', 'outcome']),
  'wechat.invite.create': Object.freeze(['inviteId', 'targetUserId', 'expiresAt', 'outcome']),
  'wechat.staff.bind': Object.freeze(['userId', 'inviteId', 'provider', 'openidDigest', 'simulated', 'outcome']),
  'wechat.staff.unbind': Object.freeze(['targetUserId', 'provider', 'revokedCount', 'outcome']),
  'hq.settle': Object.freeze(['date', 'batchCount', 'batchIds', 'totalNetFen', 'simulated']),
  'supply.approval.approve': Object.freeze(['orderId', 'orderNumber', 'storeId', 'decision', 'approvalStatus', 'hasReason', 'reasonLength', 'totalFen']),
  'supply.approval.reject': Object.freeze(['orderId', 'orderNumber', 'storeId', 'decision', 'approvalStatus', 'hasReason', 'reasonLength', 'totalFen']),
  'supply.approval.self_blocked': Object.freeze(['orderId', 'orderNumber', 'storeId', 'applicantUserId', 'approverUserId', 'decision', 'code', 'outcome']),
  'order.refund': Object.freeze(['orderId', 'orderNumber', 'storeId', 'totalFen', 'priorStatus', 'alreadyRefunded', 'inventoryRestored', 'inventoryReturnReason']),
  'store.status.change': Object.freeze(['storeId', 'previousIsOpen', 'isOpen']),
});

export function beijingIso(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = type => parts.find(p => p.type === type)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}:${get('second')}.${ms}+08:00`;
}

export function redactSensitiveText(text, maxLen = MAX_STRING_LEN) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SENSITIVE_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.length > maxLen ? `${out.slice(0, maxLen)}...` : out;
}

export function maskIdentifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  if (trimmed.length < 4 || SENSITIVE_IDENTIFIER_RE.test(trimmed)) {
    return `redacted#${digest}`;
  }
  const prefix = trimmed.slice(0, 2);
  if (/^[A-Za-z0-9_]{2}$/.test(prefix)) {
    return `${prefix}***#${digest}`;
  }
  return `redacted#${digest}`;
}

export function formatActor(session) {
  if (!session || typeof session !== 'object') return 'anonymous';
  const role = typeof session.role === 'string' ? session.role.trim() : '';
  if (!role) return 'anonymous';
  if (role === 'customer') {
    const uid = typeof session.userId === 'string' ? session.userId.trim() : '';
    return uid ? `customer/${redactSensitiveText(uid, 64)}` : 'anonymous';
  }
  const username = typeof session.username === 'string' ? session.username.trim() : '';
  const safeUser = username ? redactSensitiveText(username, 64) : '';
  return safeUser ? `${role}/${safeUser}` : role;
}

function sanitizeValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value) || typeof value === 'boolean' ? value : null;
  }
  if (typeof value === 'string') {
    return redactSensitiveText(value, MAX_STRING_LEN);
  }
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_LEN).map(item => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_OBJECT_KEYS) break;
      if (SENSITIVE_KEY_RE.test(k)) continue;
      if (v === undefined) continue;
      out[k] = sanitizeValue(v, depth + 1);
      count++;
    }
    return out;
  }
  return redactSensitiveText(String(value), MAX_STRING_LEN);
}

export function sanitizeDetail(detail, action = null) {
  if (detail === null || detail === undefined) return {};
  const whitelist = action && Object.prototype.hasOwnProperty.call(AUDIT_DETAIL_WHITELIST, action)
    ? new Set(AUDIT_DETAIL_WHITELIST[action])
    : null;

  if (typeof detail === 'object' && !Array.isArray(detail)) {
    if (!whitelist) {
      return sanitizeValue(detail, 0);
    }
    const filtered = {};
    for (const [k, v] of Object.entries(detail)) {
      const isSystemCompensationKey = k === 'compensatedFrom' && typeof v === 'string';
      if (!whitelist.has(k) && !isSystemCompensationKey) continue;
      if (SENSITIVE_KEY_RE.test(k)) continue;
      if (v === undefined) continue;
      filtered[k] = sanitizeValue(v, 1);
    }
    return filtered;
  }

  if (whitelist) return {};
  return { summary: sanitizeValue(detail, 0) };
}

function tryChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // 某些文件系统或受限环境不支持 chmod，忽略即可
  }
}

export function createAuditLogger({
  filePath = DEFAULT_AUDIT_LOG_PATH,
  now = () => new Date(),
  onError = null,
} = {}) {
  let writeCount = 0;
  let failCount = 0;
  let consecutiveFailures = 0;
  let lastError = null;
  let lastErrorCode = null;
  let lastFailureAt = null;
  let lastSuccessAt = null;

  if (filePath === null || filePath === '') {
    return {
      filePath: null,
      log() {
        return false;
      },
      getHealth() {
        return {
          enabled: false,
          healthy: true,
          writeCount: 0,
          failCount: 0,
          consecutiveFailures: 0,
          lastError: null,
          lastErrorCode: null,
          lastFailureAt: null,
          lastSuccessAt: null,
        };
      },
    };
  }

  const resolvedPath = resolve(filePath);
  const resolvedTmpDir = resolve(tmpdir());

  function log({ actor, session, action, target = '', detail = {}, ts } = {}) {
    const actionName = String(action || 'unknown');
    try {
      const rawActor = typeof actor === 'string' && actor.trim()
        ? redactSensitiveText(actor.trim(), 96)
        : formatActor(session);
      const safeTarget = target === null || target === undefined
        ? ''
        : redactSensitiveText(String(target), 128);
      const entry = {
        ts: ts || beijingIso(now()),
        actor: rawActor,
        action: actionName,
        target: safeTarget,
        detail: sanitizeDetail(detail, actionName),
      };
      const dir = dirname(resolvedPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (dir !== resolvedTmpDir && dir !== '/') {
        tryChmod(dir, 0o700);
      }
      appendFileSync(resolvedPath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      tryChmod(resolvedPath, 0o600);
      writeCount += 1;
      consecutiveFailures = 0;
      lastSuccessAt = entry.ts;
      return true;
    } catch (err) {
      failCount += 1;
      consecutiveFailures += 1;
      lastFailureAt = beijingIso(now());
      lastErrorCode = err && typeof err.code === 'string' ? err.code : null;
      lastError = redactSensitiveText(err?.message || String(err), 200);
      if (typeof onError === 'function') {
        try { onError(err); } catch { /* ignore */ }
      }
      console.error('[audit] 写入审计日志失败:', err?.message || err);
      return false;
    }
  }

  function getHealth() {
    return {
      enabled: true,
      healthy: consecutiveFailures === 0,
      writeCount,
      failCount,
      consecutiveFailures,
      lastError,
      lastErrorCode,
      lastFailureAt,
      lastSuccessAt,
    };
  }

  return {
    filePath: resolvedPath,
    log,
    getHealth,
  };
}
