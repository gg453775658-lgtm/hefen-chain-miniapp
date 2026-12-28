import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_AUDIT_LOG_PATH = resolve(root, '.data/audit.log');

const SENSITIVE_KEY_RE = /(pass(word)?|pwd|secret|token|authorization|cookie|credential|rawbody|requestbody)/i;
const MAX_STRING_LEN = 240;
const MAX_DEPTH = 3;
const MAX_ARRAY_LEN = 30;
const MAX_OBJECT_KEYS = 20;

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

export function formatActor(session) {
  if (!session || typeof session !== 'object') return 'anonymous';
  const role = typeof session.role === 'string' ? session.role.trim() : '';
  if (!role || role === 'customer') return 'anonymous';
  const username = typeof session.username === 'string' ? session.username.trim() : '';
  return username ? `${role}/${username}` : role;
}

function sanitizeValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value) || typeof value === 'boolean' ? value : null;
  }
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}...` : value;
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
  return String(value).slice(0, MAX_STRING_LEN);
}

export function sanitizeDetail(detail) {
  if (detail === null || detail === undefined) return {};
  if (typeof detail === 'object' && !Array.isArray(detail)) {
    return sanitizeValue(detail, 0);
  }
  return { summary: sanitizeValue(detail, 0) };
}

export function createAuditLogger({
  filePath = DEFAULT_AUDIT_LOG_PATH,
  now = () => new Date(),
  onError = null,
} = {}) {
  if (filePath === null || filePath === '') {
    return {
      filePath: null,
      log() {
        return false;
      },
    };
  }

  const resolvedPath = resolve(filePath);

  function log({ actor, session, action, target = '', detail = {}, ts } = {}) {
    try {
      const actorValue = typeof actor === 'string' && actor.trim()
        ? actor.trim()
        : formatActor(session);
      const entry = {
        ts: ts || beijingIso(now()),
        actor: actorValue,
        action: String(action || 'unknown'),
        target: target === null || target === undefined ? '' : String(target),
        detail: sanitizeDetail(detail),
      };
      mkdirSync(dirname(resolvedPath), { recursive: true });
      appendFileSync(resolvedPath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      return true;
    } catch (err) {
      if (typeof onError === 'function') {
        try { onError(err); } catch { /* ignore */ }
      }
      console.error('[audit] 写入审计日志失败:', err?.message || err);
      return false;
    }
  }

  return {
    filePath: resolvedPath,
    log,
  };
}
