import { createHash, randomUUID } from 'node:crypto';
import {
  PERMISSIONS,
  ROLES,
  ROLE_PERMISSION_MATRIX,
  SCOPE_LEVELS,
  isValidRoleCode,
} from '../../rbac.mjs';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function createAuthRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createAuthRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    /**
     * 幂等初始化 roles / permissions / role_permissions 系统真源表（对齐 002 迁移）。
     */
    seedRbacCatalog(now = new Date()) {
      const ts = nowIso(now);
      for (const role of Object.values(ROLES)) {
        db.run(
          `INSERT INTO roles (id, code, name, scope_level, description, is_system, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             name = excluded.name,
             scope_level = excluded.scope_level,
             description = excluded.description,
             updated_at = excluded.updated_at`,
          [role.id, role.code, role.name, role.scopeLevel, role.description, ts, ts]
        );
      }

      for (const [code, perm] of Object.entries(PERMISSIONS)) {
        const permId = `perm:${code}`;
        db.run(
          `INSERT INTO permissions (id, code, resource, action, description, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(code) DO UPDATE SET
             resource = excluded.resource,
             action = excluded.action,
             description = excluded.description`,
          [permId, code, perm.resource, perm.action, perm.description, ts]
        );
      }

      for (const [roleCode, permCodes] of Object.entries(ROLE_PERMISSION_MATRIX)) {
        const roleRow = db.get('SELECT id FROM roles WHERE code = ?', [roleCode]);
        if (!roleRow) continue;
        const desiredPermIds = [];
        for (const permCode of permCodes) {
          const permRow = db.get('SELECT id FROM permissions WHERE code = ?', [permCode]);
          if (!permRow) continue;
          desiredPermIds.push(permRow.id);
          db.run(
            `INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
             VALUES (?, ?, ?)`,
            [roleRow.id, permRow.id, ts]
          );
        }
        // 同步移除已从矩阵剔除的系统角色权限（例如 hq_ops 移除 orders:pay）
        const existingPerms = db.all('SELECT permission_id FROM role_permissions WHERE role_id = ?', [roleRow.id]);
        const desiredSet = new Set(desiredPermIds);
        for (const row of existingPerms) {
          if (!desiredSet.has(row.permission_id)) {
            db.run('DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?', [roleRow.id, row.permission_id]);
          }
        }
      }
    },

    getUserById(userId) {
      if (!userId) return null;
      const row = db.get('SELECT * FROM users WHERE id = ?', [userId]);
      return row ? mapUserRow(row) : null;
    },

    getUserByUsername(username) {
      if (!username) return null;
      const row = db.get('SELECT * FROM users WHERE username = ?', [username]);
      return row ? mapUserRow(row) : null;
    },

    findUserByPasswordHash(passwordHash, excludeUserId = null) {
      if (!passwordHash) return null;
      const row = excludeUserId
        ? db.get('SELECT * FROM users WHERE password_hash = ? AND id != ? LIMIT 1', [passwordHash, excludeUserId])
        : db.get('SELECT * FROM users WHERE password_hash = ? LIMIT 1', [passwordHash]);
      return row ? mapUserRow(row) : null;
    },

    listUsers(orgId) {
      const rows = orgId
        ? db.all('SELECT * FROM users WHERE organization_id = ? ORDER BY created_at ASC, id ASC', [orgId])
        : db.all('SELECT * FROM users ORDER BY created_at ASC, id ASC');
      return rows.map(mapUserRow);
    },

    /**
     * 严格新增用户语义（P1-02）：绝不覆盖既有用户；ID 或用户名冲突直接抛出业务错误。
     */
    createUser(input, now = new Date()) {
      const ts = nowIso(now);
      const id = input.id || `usr:${randomUUID()}`;
      if (db.get('SELECT id FROM users WHERE id = ?', [id])) {
        const err = new Error(`内部用户 ID ${id} 已存在，禁止复用或覆盖既有用户`);
        err.code = 'DUPLICATE_USER_ID';
        throw err;
      }
      if (input.username && db.get('SELECT id FROM users WHERE username = ?', [input.username])) {
        const err = new Error(`用户名 ${input.username} 已存在（禁止共享账号）`);
        err.code = 'DUPLICATE_USERNAME';
        throw err;
      }
      db.run(
        `INSERT INTO users (
          id, organization_id, username, display_name, user_type,
          password_hash, password_algo, mfa_enabled, status, last_login_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          id,
          input.organizationId,
          input.username ?? null,
          input.displayName || input.username || '用户',
          input.userType || 'staff',
          input.passwordHash ?? null,
          input.passwordAlgo ?? (input.passwordHash ? 'scrypt' : null),
          input.mfaEnabled ? 1 : 0,
          input.status || 'active',
          ts,
          ts,
        ]
      );
      return this.getUserById(id);
    },

    upsertUser(input, now = new Date()) {
      const ts = nowIso(now);
      const id = input.id || randomUUID();
      const existing = input.id
        ? db.get('SELECT * FROM users WHERE id = ?', [input.id])
        : (input.username ? db.get('SELECT * FROM users WHERE username = ?', [input.username]) : null);

      if (existing) {
        db.run(
          `UPDATE users
              SET display_name = ?,
                  user_type = ?,
                  password_hash = COALESCE(?, password_hash),
                  password_algo = COALESCE(?, password_algo),
                  mfa_enabled = ?,
                  status = ?,
                  updated_at = ?
            WHERE id = ?`,
          [
            input.displayName ?? existing.display_name,
            input.userType ?? existing.user_type,
            input.passwordHash !== undefined ? input.passwordHash : existing.password_hash,
            input.passwordAlgo !== undefined ? input.passwordAlgo : existing.password_algo,
            input.mfaEnabled !== undefined ? (input.mfaEnabled ? 1 : 0) : existing.mfa_enabled,
            input.status ?? existing.status,
            ts,
            existing.id,
          ]
        );
        return this.getUserById(existing.id);
      }

      db.run(
        `INSERT INTO users (
          id, organization_id, username, display_name, user_type,
          password_hash, password_algo, mfa_enabled, status, last_login_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          id,
          input.organizationId,
          input.username ?? null,
          input.displayName || input.username || '用户',
          input.userType || 'staff',
          input.passwordHash ?? null,
          input.passwordAlgo ?? (input.passwordHash ? 'scrypt' : null),
          input.mfaEnabled ? 1 : 0,
          input.status || 'active',
          ts,
          ts,
        ]
      );
      return this.getUserById(id);
    },

    updateUserStatus(userId, status, now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        'UPDATE users SET status = ?, updated_at = ? WHERE id = ?',
        [status, ts, userId]
      );
      return res.changes > 0 ? this.getUserById(userId) : null;
    },

    updateUserPassword(userId, passwordHash, passwordAlgo = 'scrypt', now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        'UPDATE users SET password_hash = ?, password_algo = ?, updated_at = ? WHERE id = ?',
        [passwordHash, passwordAlgo, ts, userId]
      );
      return res.changes > 0 ? this.getUserById(userId) : null;
    },

    touchUserLastLogin(userId, now = new Date()) {
      const ts = nowIso(now);
      db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [ts, ts, userId]);
    },

    hasAnyRoleScopeHistory(userId) {
      if (!userId) return false;
      const row = db.get('SELECT COUNT(*) AS cnt FROM user_role_scopes WHERE user_id = ?', [userId]);
      return Number(row?.cnt ?? 0) > 0;
    },

    getActiveRoleScopes(userId) {
      const rows = db.all(
        `SELECT urs.*, r.code AS role_code, r.scope_level
           FROM user_role_scopes urs
           JOIN roles r ON r.id = urs.role_id
          WHERE urs.user_id = ? AND urs.status = 'active'
          ORDER BY urs.granted_at ASC, urs.id ASC`,
        [userId]
      );
      return rows.map(r => ({
        id: r.id,
        userId: r.user_id,
        role: r.role_code,
        scopeLevel: r.scope_level,
        organizationId: r.organization_id,
        storeId: r.store_id ?? null,
        status: r.status,
        grantedBy: r.granted_by ?? null,
        grantedAt: r.granted_at,
      }));
    },

    grantRoleScope({ userId, roleCode, organizationId, storeId = null, grantedBy = null }, now = new Date()) {
      if (!isValidRoleCode(roleCode)) {
        throw new Error(`未知角色：${roleCode}`);
      }
      const roleDef = ROLES[roleCode];
      const roleRow = db.get('SELECT id FROM roles WHERE code = ?', [roleCode]);
      if (!roleRow) {
        this.seedRbacCatalog(now);
      }
      const resolvedRole = db.get('SELECT id FROM roles WHERE code = ?', [roleCode]);
      const normalizedStoreId = roleDef.scopeLevel === SCOPE_LEVELS.STORE ? storeId : null;
      const ts = nowIso(now);

      const existing = normalizedStoreId === null
        ? db.get(
            'SELECT * FROM user_role_scopes WHERE user_id = ? AND role_id = ? AND organization_id = ? AND store_id IS NULL',
            [userId, resolvedRole.id, organizationId]
          )
        : db.get(
            'SELECT * FROM user_role_scopes WHERE user_id = ? AND role_id = ? AND organization_id = ? AND store_id = ?',
            [userId, resolvedRole.id, organizationId, normalizedStoreId]
          );

      if (existing) {
        db.run(
          `UPDATE user_role_scopes
              SET status = 'active', granted_by = ?, granted_at = ?, revoked_at = NULL
            WHERE id = ?`,
          [grantedBy, ts, existing.id]
        );
        return {
          id: existing.id,
          userId,
          role: roleCode,
          scopeLevel: roleDef.scopeLevel,
          organizationId,
          storeId: normalizedStoreId,
          status: 'active',
        };
      }

      const id = randomUUID();
      db.run(
        `INSERT INTO user_role_scopes (
          id, user_id, role_id, organization_id, store_id, status, granted_by, granted_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
        [id, userId, resolvedRole.id, organizationId, normalizedStoreId, grantedBy, ts]
      );
      return {
        id,
        userId,
        role: roleCode,
        scopeLevel: roleDef.scopeLevel,
        organizationId,
        storeId: normalizedStoreId,
        status: 'active',
      };
    },

    revokeRoleScope({ userId, roleCode, organizationId, storeId = null }, now = new Date()) {
      const roleRow = db.get('SELECT id, scope_level FROM roles WHERE code = ?', [roleCode]);
      if (!roleRow) return false;
      const normalizedStoreId = roleRow.scope_level === SCOPE_LEVELS.STORE ? storeId : null;
      const ts = nowIso(now);
      const res = normalizedStoreId === null
        ? db.run(
            `UPDATE user_role_scopes
                SET status = 'revoked', revoked_at = ?
              WHERE user_id = ? AND role_id = ? AND organization_id = ? AND store_id IS NULL AND status = 'active'`,
            [ts, userId, roleRow.id, organizationId]
          )
        : db.run(
            `UPDATE user_role_scopes
                SET status = 'revoked', revoked_at = ?
              WHERE user_id = ? AND role_id = ? AND organization_id = ? AND store_id = ? AND status = 'active'`,
            [ts, userId, roleRow.id, organizationId, normalizedStoreId]
          );
      return res.changes > 0;
    },

    // ================= SESSIONS (TOKEN DIGEST ONLY) =================

    createSession({
      id = randomUUID(),
      userId,
      tokenDigest,
      sessionType,
      organizationId,
      activeStoreId = null,
      idleExpiresAt,
      expiresAt,
      clientMeta = {},
    }, now = new Date()) {
      const ts = nowIso(now);
      db.run(
        `INSERT INTO sessions (
          id, user_id, token_digest, session_type, organization_id, active_store_id,
          status, idle_expires_at, expires_at, revoked_at, revoke_reason,
          client_meta_json, created_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, NULL, ?, ?, ?)`,
        [
          id,
          userId,
          tokenDigest,
          sessionType,
          organizationId,
          activeStoreId,
          idleExpiresAt,
          expiresAt,
          JSON.stringify(clientMeta || {}),
          ts,
          ts,
        ]
      );
      return this.getSessionByDigest(tokenDigest);
    },

    getSessionByDigest(tokenDigest) {
      if (typeof tokenDigest !== 'string' || tokenDigest.length !== 64) return null;
      const row = db.get('SELECT * FROM sessions WHERE token_digest = ?', [tokenDigest]);
      return row ? mapSessionRow(row) : null;
    },

    listActiveSessions() {
      const rows = db.all("SELECT * FROM sessions WHERE status = 'active' ORDER BY created_at ASC, id ASC");
      return rows.map(mapSessionRow);
    },

    touchSession(sessionId, { lastSeenAt, idleExpiresAt }) {
      db.run(
        'UPDATE sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ? AND status = \'active\'',
        [lastSeenAt, idleExpiresAt, sessionId]
      );
    },

    expireSession(sessionId, now = new Date()) {
      const ts = nowIso(now);
      db.run(
        'UPDATE sessions SET status = \'expired\', revoked_at = COALESCE(revoked_at, ?), revoke_reason = COALESCE(revoke_reason, \'expired\') WHERE id = ? AND status = \'active\'',
        [ts, sessionId]
      );
    },

    revokeSessionById(sessionId, reason = 'revoked', now = new Date()) {
      if (!sessionId) return false;
      const ts = nowIso(now);
      const res = db.run(
        `UPDATE sessions
            SET status = 'revoked', revoked_at = ?, revoke_reason = ?
          WHERE id = ? AND status = 'active'`,
        [ts, reason, sessionId]
      );
      return res.changes > 0;
    },

    revokeSessionByDigest(tokenDigest, reason = 'logout', now = new Date()) {
      if (typeof tokenDigest !== 'string' || tokenDigest.length !== 64) return false;
      const ts = nowIso(now);
      const res = db.run(
        `UPDATE sessions
            SET status = 'revoked', revoked_at = ?, revoke_reason = ?
          WHERE token_digest = ? AND status = 'active'`,
        [ts, reason, tokenDigest]
      );
      return res.changes > 0;
    },

    revokeSessionsByUserId(userId, reason = 'admin_revoke', now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        `UPDATE sessions
            SET status = 'revoked', revoked_at = ?, revoke_reason = ?
          WHERE user_id = ? AND status = 'active'`,
        [ts, reason, userId]
      );
      return res.changes;
    },

    countActiveSessions(now = new Date()) {
      const ts = nowIso(now);
      const row = db.get(
        `SELECT COUNT(*) AS cnt FROM sessions
          WHERE status = 'active' AND expires_at > ? AND idle_expires_at > ?`,
        [ts, ts]
      );
      return Number(row?.cnt ?? 0);
    },

    // ================= LOGIN RATE LIMITING (009) =================

    getLoginAttempt(attemptKey) {
      const row = db.get('SELECT * FROM login_attempts WHERE attempt_key = ?', [attemptKey]);
      if (!row) return null;
      return {
        id: row.id,
        attemptKey: row.attempt_key,
        usernameDigest: row.username_digest,
        roleHint: row.role_hint,
        clientIp: row.client_ip,
        failedCount: row.failed_count,
        windowStartedAt: row.window_started_at,
        lockedUntil: row.locked_until,
        lastFailedAt: row.last_failed_at,
        updatedAt: row.updated_at,
      };
    },

    upsertLoginAttempt({ attemptKey, usernameDigest, roleHint = null, clientIp = null, failedCount, windowStartedAt, lockedUntil = null, lastFailedAt = null }, now = new Date()) {
      const ts = nowIso(now);
      const existing = db.get('SELECT id FROM login_attempts WHERE attempt_key = ?', [attemptKey]);
      if (existing) {
        db.run(
          `UPDATE login_attempts
              SET failed_count = ?, window_started_at = ?, locked_until = ?,
                  last_failed_at = ?, role_hint = COALESCE(?, role_hint),
                  client_ip = COALESCE(?, client_ip), updated_at = ?
            WHERE attempt_key = ?`,
          [failedCount, windowStartedAt, lockedUntil, lastFailedAt, roleHint, clientIp, ts, attemptKey]
        );
      } else {
        db.run(
          `INSERT INTO login_attempts (
            id, attempt_key, username_digest, role_hint, client_ip,
            failed_count, window_started_at, locked_until, last_failed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [randomUUID(), attemptKey, usernameDigest, roleHint, clientIp, failedCount, windowStartedAt, lockedUntil, lastFailedAt, ts]
        );
      }
      return this.getLoginAttempt(attemptKey);
    },

    clearLoginAttempt(attemptKey) {
      db.run('DELETE FROM login_attempts WHERE attempt_key = ?', [attemptKey]);
    },

    countLoginAttempts() {
      const row = db.get('SELECT COUNT(*) AS cnt FROM login_attempts');
      return Number(row?.cnt ?? 0);
    },

    getEarliestActiveLock(now = new Date()) {
      const current = now instanceof Date ? now : new Date(now);
      const nowIsoStr = current.toISOString();
      const row = db.get(
        `SELECT MIN(locked_until) AS earliest_lock
           FROM login_attempts
          WHERE locked_until IS NOT NULL AND locked_until > ?`,
        [nowIsoStr]
      );
      return row?.earliest_lock ?? null;
    },

    pruneLoginAttempts(now = new Date(), { maxWindowMs = 600000, maxRecords = 5000, reserveSlots = 0 } = {}) {
      const current = now instanceof Date ? now : new Date(now);
      const nowIsoStr = current.toISOString();
      const cutoffIso = new Date(current.getTime() - Math.max(1000, maxWindowMs)).toISOString();

      // 1) 清理已过期且未处于锁定期的记录（有效锁定记录永不提前删除）
      const expiredRes = db.run(
        `DELETE FROM login_attempts
          WHERE (locked_until IS NULL OR locked_until <= ?)
            AND window_started_at <= ?`,
        [nowIsoStr, cutoffIso]
      );

      let evicted = 0;
      if (Number.isSafeInteger(maxRecords) && maxRecords > 0) {
        const targetCap = Math.max(0, maxRecords - Math.max(0, Number.isSafeInteger(reserveSlots) ? reserveSlots : 0));
        const total = this.countLoginAttempts();
        const excess = total - targetCap;
        if (excess > 0) {
          // 2) 容量保护主分支：优先驱逐最旧的未锁定单账号记录（严禁删除有效锁定期记录，P1-06-R2）
          const res1 = db.run(
            `DELETE FROM login_attempts
              WHERE id IN (
                SELECT id FROM login_attempts
                 WHERE (locked_until IS NULL OR locked_until <= ?)
                   AND attempt_key LIKE 'u:%'
                 ORDER BY updated_at ASC, id ASC
                 LIMIT ?
              )`,
            [nowIsoStr, excess]
          );
          evicted += res1.changes;
          const remain = this.countLoginAttempts() - targetCap;
          if (remain > 0) {
            // 3) 容量保护后备分支：仅允许驱逐未锁定且非保护维度的记录；绝不删除任何有效锁定期记录（P1-06-R2）
            const res2 = db.run(
              `DELETE FROM login_attempts
                WHERE id IN (
                  SELECT id FROM login_attempts
                   WHERE (locked_until IS NULL OR locked_until <= ?)
                     AND attempt_key NOT LIKE 'global:%'
                     AND attempt_key NOT LIKE 'src:%'
                     AND attempt_key NOT LIKE 'entry:%'
                     AND attempt_key NOT LIKE 'wx_%'
                   ORDER BY updated_at ASC, id ASC
                   LIMIT ?
                )`,
              [nowIsoStr, remain]
            );
            evicted += res2.changes;
          }
        }
      }
      return { expiredRemoved: expiredRes.changes, capacityEvicted: evicted, remainingCount: this.countLoginAttempts() };
    },

    // ================= IDENTITIES & INVITES (002 + 009) =================

    findIdentity(provider, appId, subject) {
      const row = db.get(
        'SELECT * FROM user_identities WHERE provider = ? AND app_id = ? AND subject = ?',
        [provider, appId, subject]
      );
      return row ? mapIdentityRow(row) : null;
    },

    listIdentitiesByUserId(userId, provider = null) {
      const rows = provider
        ? db.all('SELECT * FROM user_identities WHERE user_id = ? AND provider = ? ORDER BY created_at ASC', [userId, provider])
        : db.all('SELECT * FROM user_identities WHERE user_id = ? ORDER BY created_at ASC', [userId]);
      return rows.map(mapIdentityRow);
    },

    upsertIdentity({ userId, provider, appId, subject, unionId = null, metadata = {} }, now = new Date()) {
      const ts = nowIso(now);
      const existing = db.get(
        'SELECT * FROM user_identities WHERE provider = ? AND app_id = ? AND subject = ?',
        [provider, appId, subject]
      );
      if (existing) {
        if (existing.user_id !== userId && existing.status === 'active') {
          const err = new Error('该微信身份已绑定其他账号');
          err.code = 'IDENTITY_ALREADY_BOUND';
          throw err;
        }
        db.run(
          `UPDATE user_identities
              SET user_id = ?, union_id = COALESCE(?, union_id), status = 'active',
                  metadata_json = ?, updated_at = ?
            WHERE id = ?`,
          [userId, unionId, JSON.stringify(metadata || {}), ts, existing.id]
        );
        return this.findIdentity(provider, appId, subject);
      }
      const id = randomUUID();
      db.run(
        `INSERT INTO user_identities (
          id, user_id, provider, app_id, subject, union_id, status, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [id, userId, provider, appId, subject, unionId, JSON.stringify(metadata || {}), ts, ts]
      );
      return this.findIdentity(provider, appId, subject);
    },

    revokeUserIdentities(userId, provider = 'invite_bind', now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        `UPDATE user_identities SET status = 'revoked', updated_at = ?
          WHERE user_id = ? AND provider = ? AND status = 'active'`,
        [ts, userId, provider]
      );
      return res.changes;
    },

    createInvite({ organizationId, tokenDigest, targetUserId = null, createdByUserId = null, expiresAt, note = '' }, now = new Date()) {
      const id = randomUUID();
      const ts = nowIso(now);
      db.run(
        `INSERT INTO user_invites (
          id, organization_id, token_digest, invite_type, target_user_id, created_by_user_id,
          status, expires_at, used_by_user_id, used_at, note, created_at, updated_at
        ) VALUES (?, ?, ?, 'wechat_staff_bind', ?, ?, 'active', ?, NULL, NULL, ?, ?, ?)`,
        [id, organizationId, tokenDigest, targetUserId, createdByUserId, expiresAt, note || '', ts, ts]
      );
      return this.getInviteByDigest(tokenDigest);
    },

    getInviteById(inviteId) {
      if (!inviteId) return null;
      const row = db.get('SELECT * FROM user_invites WHERE id = ?', [inviteId]);
      return row ? mapInviteRow(row) : null;
    },

    getInviteByDigest(tokenDigest) {
      if (typeof tokenDigest !== 'string' || tokenDigest.length !== 64) return null;
      const row = db.get('SELECT * FROM user_invites WHERE token_digest = ?', [tokenDigest]);
      return row ? mapInviteRow(row) : null;
    },

    consumeInvite(inviteId, usedByUserId, now = new Date()) {
      const ts = nowIso(now);
      const res = db.run(
        `UPDATE user_invites
            SET status = 'used', used_by_user_id = ?, used_at = ?, updated_at = ?
          WHERE id = ? AND status = 'active' AND expires_at > ?`,
        [usedByUserId, ts, ts, inviteId, ts]
      );
      return res.changes > 0;
    },

    sha256Hex,
  };
}

function mapUserRow(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    username: row.username ?? null,
    displayName: row.display_name,
    userType: row.user_type,
    passwordHash: row.password_hash ?? null,
    passwordAlgo: row.password_algo ?? null,
    mfaEnabled: row.mfa_enabled === 1,
    status: row.status,
    lastLoginAt: row.last_login_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSessionRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    tokenDigest: row.token_digest,
    sessionType: row.session_type,
    organizationId: row.organization_id,
    activeStoreId: row.active_store_id ?? null,
    status: row.status,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? null,
    revokeReason: row.revoke_reason ?? null,
    clientMeta: parseJsonSafe(row.client_meta_json, {}),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapIdentityRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    appId: row.app_id,
    subject: row.subject,
    unionId: row.union_id ?? null,
    status: row.status,
    metadata: parseJsonSafe(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapInviteRow(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tokenDigest: row.token_digest,
    inviteType: row.invite_type,
    targetUserId: row.target_user_id ?? null,
    createdByUserId: row.created_by_user_id ?? null,
    status: row.status,
    expiresAt: row.expires_at,
    usedByUserId: row.used_by_user_id ?? null,
    usedAt: row.used_at ?? null,
    note: row.note || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
