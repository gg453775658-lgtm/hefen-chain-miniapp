import { randomUUID } from 'node:crypto';
import { bizDate } from '../../model.mjs';
import { redactSensitiveText, sanitizeDetail, sanitizeResourceAudit } from '../../audit.mjs';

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

export function createAuditRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createAuditRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    /**
     * 确保已登录操作员在 users 表中有合法行，以便 audit_logs / idempotency_keys / orders 等外键记录真实 actor_user_id。
     * 顾客/匿名请求返回 null。
     */
    ensureActorUser(orgId, who, now = new Date()) {
      if (!who || typeof who !== 'object') return null;
      if (typeof who.userId === 'string' && who.userId.trim()) {
        const byId = db.get('SELECT id FROM users WHERE id = ?', [who.userId.trim()]);
        if (byId) return byId.id;
      }
      if (!who.username || typeof who.username !== 'string' || !who.username.trim()) return null;
      if (who.role === 'customer') return null;
      const username = who.username.trim();
      const existing = db.get('SELECT id FROM users WHERE username = ?', [username]);
      if (existing) return existing.id;

      const id = `usr:${who.role || 'staff'}:${username}`;
      const existingById = db.get('SELECT id FROM users WHERE id = ?', [id]);
      if (existingById) return existingById.id;

      const userType = who.role === 'logistics' ? 'courier' : (who.role === 'auditor' ? 'auditor' : 'staff');
      const ts = nowIso(now);
      db.run(
        `INSERT INTO users (
          id, organization_id, username, display_name, user_type,
          password_hash, password_algo, mfa_enabled, status, last_login_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 'active', NULL, ?, ?)`,
        [id, orgId, username, username, userType, ts, ts]
      );
      return id;
    },

    appendAuditLog(input, now = new Date()) {
      const id = input.id || randomUUID();
      const ts = nowIso(now);
      const day = input.businessDate || bizDate(now);
      const action = String(input.action || 'unknown');
      const actorLabel = redactSensitiveText(String(input.actorLabel || 'anonymous'), 96) || 'anonymous';
      const targetType = redactSensitiveText(String(input.targetType || 'system'), 64) || 'system';
      const outcome = ['success', 'failure', 'denied'].includes(input.outcome) ? input.outcome : 'success';
      const sanitized = sanitizeResourceAudit({ action, targetType: input.targetType, targetId: input.targetId,
        detail: input.detail || {}, resourceReference: input.resourceReference, outcome: input.outcome });
      const targetId = sanitized.exactTarget ?? (redactSensitiveText(String(input.targetId || 'unknown'), 128) || 'unknown');
      const sanitizedDetail = sanitized.detail;
      const beforeJson = input.before !== undefined && input.before !== null
        ? JSON.stringify(sanitizeDetail(input.before))
        : null;
      const afterJson = input.after !== undefined && input.after !== null
        ? JSON.stringify(sanitizeDetail(input.after))
        : null;

      db.run(
        `INSERT INTO audit_logs (
          id, organization_id, store_id, actor_user_id, actor_label,
          permission_code, action, target_type, target_id, request_id,
          outcome, before_json, after_json, detail_json, business_date, occurred_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.organizationId ?? null,
          input.storeId ?? null,
          input.actorUserId ?? null,
          actorLabel,
          input.permissionCode ?? null,
          action,
          targetType,
          targetId,
          input.requestId ?? null,
          outcome,
          beforeJson,
          afterJson,
          JSON.stringify(sanitizedDetail),
          day,
          input.occurredAt || ts,
          ts,
        ]
      );
      return id;
    },

    listAuditLogs({ action = null, storeId = null, targetId = null, limit = 100 } = {}) {
      const clauses = [];
      const params = [];
      if (action) {
        clauses.push('action = ?');
        params.push(action);
      }
      if (storeId) {
        clauses.push('store_id = ?');
        params.push(storeId);
      }
      if (targetId) {
        clauses.push('target_id = ?');
        params.push(targetId);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      return db
        .all(`SELECT * FROM audit_logs ${where} ORDER BY rowid DESC LIMIT ?`, params)
        .map(row => ({
          id: row.id,
          organizationId: row.organization_id,
          storeId: row.store_id,
          actorUserId: row.actor_user_id,
          actorLabel: row.actor_label,
          permissionCode: row.permission_code,
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          requestId: row.request_id,
          outcome: row.outcome,
          before: parseJsonSafe(row.before_json, null),
          after: parseJsonSafe(row.after_json, null),
          detail: parseJsonSafe(row.detail_json, {}),
          businessDate: row.business_date,
          occurredAt: row.occurred_at,
          createdAt: row.created_at,
        }));
    },
  };
}
