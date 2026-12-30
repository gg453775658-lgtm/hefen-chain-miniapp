import { randomBytes, randomUUID } from 'node:crypto';
import { Fault, requireThat } from './model.mjs';
import { SCOPE_LEVELS, hasPermission } from './rbac.mjs';
import { sha256Hex } from './auth.mjs';
import { createAuthRepository } from './db/repositories/auth.mjs';
import { createAuditRepository } from './db/repositories/audit.mjs';
import { createCatalogRepository, DEFAULT_ORG_ID } from './db/repositories/catalog.mjs';
import { withTransaction } from './db/transaction.mjs';
import { formatActor, maskIdentifier } from './audit.mjs';

export const WECHAT_CUSTOMER_PROVIDER = 'wechat_miniapp';
export const WECHAT_STAFF_BIND_PROVIDER = 'invite_bind';
export const DEFAULT_WECHAT_API_BASE = 'https://api.weixin.qq.com';
export const DEFAULT_INVITE_TTL_SECONDS = 30 * 60; // 30 min
export const MAX_INVITE_TTL_SECONDS = 24 * 60 * 60; // 24 h
export const DEFAULT_WECHAT_SOURCE_MAX_REQUESTS = 30;
export const DEFAULT_WECHAT_GLOBAL_MAX_REQUESTS = 120;
export const DEFAULT_WECHAT_WINDOW_SECONDS = 10 * 60;
export const DEFAULT_WECHAT_LOCK_SECONDS = 5 * 60;
export const DEFAULT_WECHAT_UPSTREAM_MAX_CALLS = 60;
export const DEFAULT_WECHAT_UPSTREAM_WINDOW_SECONDS = 60;
export const DEFAULT_WECHAT_UPSTREAM_LOCK_SECONDS = 60;
export const DEFAULT_WECHAT_UPSTREAM_TIMEOUT_MS = 5000;

function fault(message, status, code) {
  const err = new Fault(message, status);
  if (code) err.code = code;
  return err;
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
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

export function createWechatAuth({
  auth,
  env = process.env,
  now = () => new Date(),
  sqliteDb = null,
  organizationId = DEFAULT_ORG_ID,
  fetchImpl = null,
  onSecurityWrite = null,
} = {}) {
  if (!auth) throw new TypeError('createWechatAuth 需要 auth 实例');
  const isSqlite = Boolean(sqliteDb);
  // 微信模式与签发授权使用同一份当前配置。凭证快照仅在内部弱引用，不能出现在响应。
  const resultConfigs = new WeakMap();
  const configIsCurrent = snapshot => {
    const live = auth.getWechatSecurityConfig();
    return Boolean(snapshot && Object.keys(snapshot).every(k => snapshot[k] === live[k]));
  };
  function rememberWxResult(result, snapshot) { resultConfigs.set(result, snapshot); return result; }
  function requireCurrentWechatConfig(result) {
    if (!configIsCurrent(resultConfigs.get(result))) {
      throw fault('微信认证配置已变更，请重新发起登录或绑定', 503, 'WECHAT_CONFIG_CHANGED');
    }
  }
  const httpFetch = fetchImpl || globalThis.fetch;

  const wechatSourceMax = resolvePositiveIntEnv(env, 'WECHAT_SOURCE_MAX_REQUESTS', DEFAULT_WECHAT_SOURCE_MAX_REQUESTS, 1, 10000);
  const wechatGlobalMax = resolvePositiveIntEnv(env, 'WECHAT_GLOBAL_MAX_REQUESTS', DEFAULT_WECHAT_GLOBAL_MAX_REQUESTS, 1, 100000);
  const wechatWindowMs = resolvePositiveIntEnv(env, 'WECHAT_WINDOW_SECONDS', DEFAULT_WECHAT_WINDOW_SECONDS, 1, 86400) * 1000;
  const wechatLockMs = resolvePositiveIntEnv(env, 'WECHAT_LOCK_SECONDS', DEFAULT_WECHAT_LOCK_SECONDS, 1, 86400) * 1000;
  const upstreamMaxCalls = resolvePositiveIntEnv(env, 'WECHAT_UPSTREAM_MAX_CALLS', DEFAULT_WECHAT_UPSTREAM_MAX_CALLS, 1, 100000);
  const upstreamWindowMs = resolvePositiveIntEnv(env, 'WECHAT_UPSTREAM_WINDOW_SECONDS', DEFAULT_WECHAT_UPSTREAM_WINDOW_SECONDS, 1, 86400) * 1000;
  const upstreamLockMs = resolvePositiveIntEnv(env, 'WECHAT_UPSTREAM_LOCK_SECONDS', DEFAULT_WECHAT_UPSTREAM_LOCK_SECONDS, 1, 86400) * 1000;
  const upstreamTimeoutMs = resolvePositiveIntEnv(env, 'WECHAT_UPSTREAM_TIMEOUT_MS', DEFAULT_WECHAT_UPSTREAM_TIMEOUT_MS, 20, 60000);

  function notifySecurityWrite() {
    if (typeof onSecurityWrite === 'function') onSecurityWrite();
  }

  function enforceWechatRateLimits({ clientIp = null, entry = 'wechat:login', currentNow = now() } = {}) {
    if (typeof auth.consumeRateLimitBucket !== 'function') return;
    const srcIp = trimmed(clientIp) || 'unknown';
    const checks = [
      {
        key: 'wx_global:auth',
        dimension: 'wechat_global',
        maxAttempts: wechatGlobalMax,
        windowMs: wechatWindowMs,
        lockMs: wechatLockMs,
      },
      {
        key: `wx_src:${entry}:${sha256Hex(srcIp)}`,
        dimension: 'wechat_source',
        maxAttempts: wechatSourceMax,
        windowMs: wechatWindowMs,
        lockMs: wechatLockMs,
      },
    ];
    for (const c of checks) {
      const res = auth.consumeRateLimitBucket({
        ...c,
        roleHint: 'customer',
        clientIp: srcIp,
        currentNow,
      });
      if (res.locked) {
        const err = fault(`微信认证请求过于频繁（维度：${res.dimension}），请 ${res.retryAfterSeconds} 秒后重试`, 429, 'WECHAT_RATE_LIMITED');
        err.rateLimited = true;
        err.dimension = res.dimension;
        err.retryAfterSeconds = res.retryAfterSeconds;
        err.lockedUntil = res.lockedUntil;
        throw err;
      }
    }
  }

  function enforceUpstreamCallBudget({ clientIp = null, currentNow = now() } = {}) {
    if (typeof auth.consumeRateLimitBucket !== 'function') return;
    const res = auth.consumeRateLimitBucket({
      key: 'wx_upstream:code2session',
      dimension: 'wechat_upstream',
      maxAttempts: upstreamMaxCalls,
      windowMs: upstreamWindowMs,
      lockMs: upstreamLockMs,
      roleHint: 'wechat_upstream',
      clientIp: trimmed(clientIp) || 'unknown',
      currentNow,
    });
    if (res.locked) {
      const err = fault(`微信上游调用已达预算上限，请 ${res.retryAfterSeconds} 秒后重试`, 429, 'WECHAT_UPSTREAM_BUDGET_EXCEEDED');
      err.rateLimited = true;
      err.dimension = 'wechat_upstream';
      err.retryAfterSeconds = res.retryAfterSeconds;
      err.lockedUntil = res.lockedUntil;
      throw err;
    }
  }

  // JSON 模式内存身份与一次性邀请存储（重启失效，详见 docs/v06-batchE-rbac.md）
  // 邀请表严禁存邀请令牌原文，仅存 SHA-256 摘要
  const memIdentities = new Map(); // key: `${provider}|${appId}|${subject}`
  const memInvitesByDigest = new Map();

  function assertWechatModeAllowed(snapshot) {
    if (snapshot.mockRequested) {
      // 生产配置下严禁启用微信登录 mock：仅 DEMO_MODE=1 或显式测试配置允许
      if (!snapshot.mockAllowed) {
        throw fault(
          '非演示/生产环境下禁止启用 WECHAT_MOCK 模拟微信登录',
          503,
          'WECHAT_MOCK_FORBIDDEN_IN_PRODUCTION'
        );
      }
      return {
        mode: 'mock',
        appId: snapshot.appId || 'wx_mock_demo_app',
      };
    }
    if (!snapshot.appId || !snapshot.appSecret) {
      throw fault(
        '未配置微信小程序凭证（WECHAT_APPID / WECHAT_APPSECRET），微信登录未启用',
        503,
        'WECHAT_NOT_CONFIGURED'
      );
    }
    return {
      mode: 'real',
      appId: snapshot.appId,
    };
  }

  /**
   * 服务端 code2Session：AppSecret 与 session_key 绝不出服务端、绝不入响应或审计。
   * 含上游调用预算控制与超时中止保护（P1-06）。
   */
  async function code2Session(code, { clientIp = null } = {}) {
    const cleanCode = trimmed(code);
    requireThat(cleanCode.length >= 2 && cleanCode.length <= 128, '缺少有效的微信登录 code', 400);

    const snapshot = auth.getWechatSecurityConfig();
    const cfg = assertWechatModeAllowed(snapshot);
    if (cfg.mode === 'mock') {
      const openid = `mock_openid_${sha256Hex(`xunwei-wechat-mock:${cfg.appId}:${cleanCode}`).slice(0, 24)}`;
      return rememberWxResult({
        openid,
        unionid: null,
        appId: cfg.appId,
        simulated: true,
        authMethod: 'wechat_mock',
      }, snapshot);
    }

    requireThat(typeof httpFetch === 'function', '当前运行时缺少 fetch 实现，无法调用微信 code2Session', 503);
    enforceUpstreamCallBudget({ clientIp, currentNow: now() });

    const apiBase = (snapshot.apiBase || DEFAULT_WECHAT_API_BASE).replace(/\/+$/, '');
    const url = new URL(`${apiBase}/sns/jscode2session`);
    url.searchParams.set('appid', cfg.appId);
    url.searchParams.set('secret', snapshot.appSecret);
    url.searchParams.set('js_code', cleanCode);
    url.searchParams.set('grant_type', 'authorization_code');

    const controller = new AbortController();
    let timer = null;
    let timedOut = false;
    let data;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(fault(`微信 code2Session 上游调用超时（>${upstreamTimeoutMs}ms）`, 504, 'WECHAT_UPSTREAM_TIMEOUT'));
        }, upstreamTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      data = await Promise.race([
        Promise.resolve().then(async () => {
          const res = await httpFetch(url.toString(), { method: 'GET', signal: controller.signal });
          if (!res?.ok) throw fault('微信 code2Session 上游返回异常', 502, 'WECHAT_UPSTREAM_ERROR');
          return await res.json();
        }),
        timeoutPromise,
      ]);
    } catch (err) {
      if (err instanceof Fault) throw err;
      if (timedOut || err?.name === 'AbortError') {
        throw fault(`微信 code2Session 上游调用超时（>${upstreamTimeoutMs}ms）`, 504, 'WECHAT_UPSTREAM_TIMEOUT');
      }
      throw fault('微信 code2Session 请求失败', 502, 'WECHAT_UPSTREAM_ERROR');
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }

    if (data && data.errcode && Number(data.errcode) !== 0) {
      throw fault(`微信登录校验失败（errcode=${Number(data.errcode)}）`, 401, 'WECHAT_CODE_INVALID');
    }

    const openid = trimmed(data?.openid);
    if (!openid) {
      throw fault('微信登录未返回有效身份标识', 502, 'WECHAT_UPSTREAM_ERROR');
    }

    // session_key 仅消费于服务端内存，绝不回传、不记录日志、不写入审计
    const unionid = trimmed(data?.unionid) || null;
    return rememberWxResult({
      openid,
      unionid,
      appId: cfg.appId,
      simulated: false,
      authMethod: 'wechat_miniapp',
    }, snapshot);
  }

  /**
   * 顾客微信登录：限速 -> code2Session -> provider=wechat_miniapp + app_id + openid -> 查/建内部顾客 User -> 签发自有顾客会话。
   * SQLite 模式下用户建档/会话签发/安全审计/恢复保护指纹在同一事务内提交（P1-08 / P1-09）。
   * 绝不回传 OpenID / UnionID / session_key / AppSecret；绝不允许顾客微信身份升为员工。
   */
  async function loginCustomer({ code, clientIp = null } = {}) {
    enforceWechatRateLimits({ clientIp, entry: 'wechat:login', currentNow: now() });
    const wx = await code2Session(code, { clientIp });
    requireCurrentWechatConfig(wx);
    const currentNow = now();
    const openidDigest = maskIdentifier(wx.openid);
    const identKey = `${WECHAT_CUSTOMER_PROVIDER}|${wx.appId}|${wx.openid}`;

    if (isSqlite) {
      let createdNewUser = false;
      let out;
      try {
        out = withTransaction(sqliteDb, tx => {
          requireCurrentWechatConfig(wx);
          const repo = createAuthRepository(tx);
          let user;
          let isNewUser = false;
          const existingIdent = repo.findIdentity(WECHAT_CUSTOMER_PROVIDER, wx.appId, wx.openid);
          if (existingIdent) {
            const foundUser = repo.getUserById(existingIdent.userId);
            if (!foundUser) {
              throw fault('绑定的内部用户不存在', 500);
            }
            if (foundUser.status !== 'active') {
              throw fault('该顾客账号已被停用或锁定', 403, 'USER_DISABLED');
            }
            // 防护：即使异常数据将 staff 写入 wechat_miniapp，也绝不允许通过顾客入口升权为员工
            if (foundUser.userType !== 'customer') {
              throw fault('员工账号请使用个人账号登录，不可经顾客微信入口越权登录', 403, 'CUSTOMER_LOGIN_ONLY');
            }
            user = {
              ...foundUser,
              roleScopes: repo.getActiveRoleScopes(foundUser.id),
              deniedPermissions: [],
            };
          } else {
            const created = repo.createUser({
              id: `usr:cust:${randomUUID()}`,
              organizationId,
              username: null,
              displayName: wx.simulated ? '微信模拟顾客' : '微信顾客',
              userType: 'customer',
              passwordHash: null,
              passwordAlgo: null,
              mfaEnabled: false,
              status: 'active',
            }, currentNow);
            repo.grantRoleScope({
              userId: created.id,
              roleCode: 'customer',
              organizationId,
              storeId: null,
              grantedBy: null,
            }, currentNow);
            repo.upsertIdentity({
              userId: created.id,
              provider: WECHAT_CUSTOMER_PROVIDER,
              appId: wx.appId,
              subject: wx.openid,
              unionId: wx.unionid,
              metadata: { simulated: wx.simulated },
            }, currentNow);
            createCatalogRepository(tx).recordBusinessWrite(organizationId, 'auth.wechat.customer.create', currentNow);
            isNewUser = true;
            createdNewUser = true;
            user = {
              ...created,
              roleScopes: [{ role: 'customer', scopeLevel: SCOPE_LEVELS.GLOBAL, organizationId, storeId: null }],
              deniedPermissions: [],
            };
          }

          const issued = auth.issueSessionForUser(user, {
            activeStoreId: null,
            legacyRole: 'customer',
            demo: wx.simulated,
            authMethod: wx.authMethod,
            simulated: wx.simulated,
            clientMeta: { clientIp },
            sqliteTx: tx,
            currentNow,
            auditEntry: {
              action: 'auth.wechat.login.success',
              targetType: 'user',
              targetId: `user:${user.id}`,
              outcome: 'success',
              detail: {
                userId: user.id,
                openidDigest,
                provider: WECHAT_CUSTOMER_PROVIDER,
                authMethod: wx.authMethod,
                simulated: wx.simulated,
                isNewUser,
                outcome: 'success',
              },
            },
          });

          return {
            response: issued,
            auditMeta: {
              userId: user.id,
              openidDigest,
              provider: WECHAT_CUSTOMER_PROVIDER,
              authMethod: wx.authMethod,
              simulated: wx.simulated,
              isNewUser,
            },
          };
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`微信顾客登录或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      if (createdNewUser) notifySecurityWrite();
      return out;
    }

    requireCurrentWechatConfig(wx);
    let user;
    let isNewUser = false;
    const existingIdent = memIdentities.get(identKey);
    if (existingIdent && existingIdent.status === 'active') {
      const found = auth.loadUserWithScopesById(existingIdent.userId);
      if (!found || found.status !== 'active') {
        throw fault('该顾客账号已被停用或锁定', 403, 'USER_DISABLED');
      }
      if (found.userType !== 'customer') {
        throw fault('员工账号请使用个人账号登录，不可经顾客微信入口越权登录', 403, 'CUSTOMER_LOGIN_ONLY');
      }
      user = found;
    } else {
      user = auth.ensureCustomerUser({
        displayName: wx.simulated ? '微信模拟顾客' : '微信顾客',
      });
      memIdentities.set(identKey, {
        id: randomUUID(),
        userId: user.id,
        provider: WECHAT_CUSTOMER_PROVIDER,
        appId: wx.appId,
        subject: wx.openid,
        unionId: wx.unionid,
        status: 'active',
        createdAt: currentNow.toISOString(),
      });
      isNewUser = true;
    }

    const issued = auth.issueSessionForUser(user, {
      activeStoreId: null,
      legacyRole: 'customer',
      demo: wx.simulated,
      authMethod: wx.authMethod,
      simulated: wx.simulated,
      clientMeta: { clientIp },
      currentNow,
    });

    return {
      response: issued,
      auditMeta: {
        userId: user.id,
        openidDigest,
        provider: WECHAT_CUSTOMER_PROVIDER,
        authMethod: wx.authMethod,
        simulated: wx.simulated,
        isNewUser,
      },
    };
  }

  /**
   * 管理员签发员工微信一次性绑定邀请：仅存 SHA-256 摘要，带过期时间，单次有效。
   */
  function createStaffInvite({ targetUserId = null, expiresInSeconds = DEFAULT_INVITE_TTL_SECONDS, note = '' } = {}, actorUser = null) {
    const ttlSec = Number(expiresInSeconds);
    requireThat(
      Number.isFinite(ttlSec) && ttlSec >= 30 && ttlSec <= MAX_INVITE_TTL_SECONDS,
      `邀请有效期须在 30–${MAX_INVITE_TTL_SECONDS} 秒之间`,
      400
    );
    const cleanTargetId = trimmed(targetUserId) || null;
    if (cleanTargetId) {
      const target = auth.loadUserWithScopesById(cleanTargetId);
      requireThat(target, '指定的目标员工用户不存在', 404);
      requireThat(target.status === 'active', '不能为已停用用户生成绑定邀请', 409);
      requireThat(target.userType !== 'customer', '顾客账号不可通过员工邀请升级为员工', 400, 'CANNOT_INVITE_CUSTOMER');
    }
    const cleanNote = trimmed(note).slice(0, 120);
    const currentNow = now();
    const expiresAt = new Date(currentNow.getTime() + Math.floor(ttlSec) * 1000).toISOString();
    const inviteToken = `inv_${randomBytes(24).toString('hex')}`;
    const tokenDigest = sha256Hex(inviteToken);

    if (isSqlite) {
      let invite;
      try {
        invite = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const createdBy = actorUser?.userId && tx.get('SELECT id FROM users WHERE id = ?', [actorUser.userId])
            ? actorUser.userId
            : null;
          const created = repo.createInvite({
            organizationId,
            tokenDigest,
            targetUserId: cleanTargetId,
            createdByUserId: createdBy,
            expiresAt,
            note: cleanNote,
          }, currentNow);
          const auditRepo = createAuditRepository(tx);
          auditRepo.appendAuditLog({
            organizationId,
            actorUserId: createdBy,
            actorLabel: formatActor(actorUser),
            permissionCode: 'wechat:invite_staff',
            action: 'wechat.invite.create',
            targetType: 'user_invite',
            targetId: created.id,
            outcome: 'success',
            detail: {
              inviteId: created.id,
              targetUserId: cleanTargetId,
              expiresAt,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(organizationId, 'wechat.invite.create', currentNow);
          return created;
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`员工微信邀请创建或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return {
        inviteId: invite.id,
        inviteToken,
        targetUserId: cleanTargetId,
        expiresAt,
        singleUse: true,
      };
    }

    const inviteId = randomUUID();
    memInvitesByDigest.set(tokenDigest, {
      id: inviteId,
      organizationId,
      tokenDigest,
      inviteType: 'wechat_staff_bind',
      targetUserId: cleanTargetId,
      createdByUserId: actorUser?.userId || null,
      status: 'active',
      expiresAt,
      usedByUserId: null,
      usedAt: null,
      note: cleanNote,
      createdAt: currentNow.toISOString(),
    });
    return {
      inviteId,
      inviteToken,
      targetUserId: cleanTargetId,
      expiresAt,
      singleUse: true,
    };
  }

  /**
   * 员工使用一次性邀请 + 微信 code 绑定本人微信身份（provider='invite_bind'）。
   * P1-05：
   * - 异步上游 code2Session 完成后以最终提交时间 commitNow 重新核验：邀请状态/过期、会话有效、用户未停用、wechat:bind_staff 授权仍在；
   * - 双后端（JSON + SQLite）原子单次消费，防并发双成功；
   * - 任何上游失败、身份冲突或校验失败绝不错误消耗邀请。
   * 顾客会话严格禁止调用（403 CUSTOMER_CANNOT_ELEVATE_TO_STAFF）。
   */
  async function bindStaffWechat({ inviteToken, code, req = null, sessionToken = null, clientIp = null } = {}, actorUser = null) {
    if (!actorUser || !actorUser.authenticated || !actorUser.userId) {
      throw fault('员工微信绑定必须先以本人员工账号登录', 401, 'AUTH_REQUIRED');
    }
    if (actorUser.role === 'customer' || actorUser.sessionType === 'customer' || actorUser.userType === 'customer') {
      throw fault('顾客微信身份不能直接升级或绑定为员工账号', 403, 'CUSTOMER_CANNOT_ELEVATE_TO_STAFF');
    }

    enforceWechatRateLimits({ clientIp, entry: 'wechat:bind_staff', currentNow: now() });

    const rawInvite = trimmed(inviteToken);
    requireThat(rawInvite.length >= 16, '缺少有效的绑定邀请令牌', 400);
    const tokenDigest = sha256Hex(rawInvite);
    const preCheckNow = now();
    const preNowMs = preCheckNow.getTime();

    // 1) 预检邀请有效性（避免无效/已用/已过期邀请触发上游请求）
    const preInvite = isSqlite
      ? createAuthRepository(sqliteDb).getInviteByDigest(tokenDigest)
      : memInvitesByDigest.get(tokenDigest) || null;

    if (!preInvite) {
      throw fault('绑定邀请不存在或无效', 404, 'INVALID_INVITE_TOKEN');
    }
    if (preInvite.status !== 'active') {
      throw fault('该绑定邀请已使用或已失效（仅限单次使用）', 409, 'INVITE_ALREADY_USED');
    }
    if (Date.parse(preInvite.expiresAt) <= preNowMs) {
      throw fault('该绑定邀请已过期，请联系管理员重新签发', 409, 'INVITE_EXPIRED');
    }
    if (preInvite.targetUserId && preInvite.targetUserId !== actorUser.userId) {
      throw fault('该绑定邀请仅限指定员工本人使用', 403, 'INVITE_USER_MISMATCH');
    }

    // 2) 调用 code2Session（异步，期间时间可能推进、会话/用户/权限/邀请状态可能变化）
    const wx = await code2Session(code, { clientIp });
    const policyCurrentAfterUpstream = configIsCurrent(resultConfigs.get(wx));
    const assertCommitConfig = () => {
      if (!policyCurrentAfterUpstream) throw fault('微信认证配置已变更，请重新发起绑定', 503, 'WECHAT_CONFIG_CHANGED');
      requireCurrentWechatConfig(wx);
    };

    // 3) 最终提交时刻（commitNow）原子核验 + 单次消费 + 绑定
    const commitNow = now();
    const commitMs = commitNow.getTime();
    const openidDigest = maskIdentifier(wx.openid);
    const identKey = `${WECHAT_STAFF_BIND_PROVIDER}|${wx.appId}|${wx.openid}`;
    const sessionCheckTarget = sessionToken || req || null;

    const assertLiveStaffState = (liveUser, liveSession) => {
      if (sessionCheckTarget) {
        if (!liveSession || liveSession.userId !== actorUser.userId) {
          throw fault('员工登录会话已失效或被撤销，请重新登录后再绑定', 401, 'SESSION_REVOKED');
        }
        if (liveSession.sessionType === 'customer' || liveSession.role === 'customer') {
          throw fault('顾客微信身份不能直接升级或绑定为员工账号', 403, 'CUSTOMER_CANNOT_ELEVATE_TO_STAFF');
        }
      }
      if (!liveUser || liveUser.status !== 'active') {
        throw fault('员工账号已被停用或锁定，拒绝完成微信绑定', 403, 'USER_DISABLED');
      }
      if (liveUser.userType === 'customer') {
        throw fault('顾客微信身份不能直接升级或绑定为员工账号', 403, 'CUSTOMER_CANNOT_ELEVATE_TO_STAFF');
      }
      const liveActor = {
        authenticated: true,
        rbacAuthoritative: true,
        userId: liveUser.id,
        userType: liveUser.userType,
        sessionType: liveSession?.sessionType || actorUser.sessionType || liveUser.userType,
        authMethod: liveSession?.authMethod || actorUser.authMethod || 'password',
        role: liveSession?.role || actorUser.role,
        roles: (liveSession?.roleScopes || []).map(rs => rs.role),
        roleScopes: liveSession?.roleScopes || [],
        deniedPermissions: liveSession?.deniedPermissions || [],
        storeId: liveSession?.storeId ?? actorUser.storeId ?? null,
        organizationId,
      };
      if (!hasPermission(liveActor, 'wechat:bind_staff')) {
        throw fault('当前账号已失去员工微信绑定权限（wechat:bind_staff），拒绝提交', 403, 'PERMISSION_DENIED');
      }
    };

    if (isSqlite) {
      let bound;
      try {
        bound = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          // 事务内重查会话、用户状态与实时授权（零 TOCTOU）；
          // P1-03-R3：若命中兼容会话永久撤销，auth.verifyActiveSession(..., tx) 会在事务内登记安全指纹，
          // 并在外层事务因 SESSION_REVOKED 或任何下游失败回滚后自动独立持久化撤销与指纹，不随外层回滚丢失。
          const liveSession = sessionCheckTarget && typeof auth.verifyActiveSession === 'function'
            ? auth.verifyActiveSession(sessionCheckTarget, commitNow, tx)
            : null;
          const dbUser = repo.getUserById(actorUser.userId);
          const liveUser = dbUser
            ? { ...dbUser, roleScopes: repo.getActiveRoleScopes(dbUser.id), deniedPermissions: actorUser.deniedPermissions || [] }
            : null;
          assertLiveStaffState(liveUser, liveSession);
          assertCommitConfig();

          // 事务内以最终提交时间 commitNow 重查邀请状态与过期时间
          const liveInvite = repo.getInviteById(preInvite.id);
          if (!liveInvite) {
            throw fault('绑定邀请不存在或无效', 404, 'INVALID_INVITE_TOKEN');
          }
          if (liveInvite.status !== 'active') {
            throw fault('该绑定邀请已使用或已失效（仅限单次使用）', 409, 'INVITE_ALREADY_USED');
          }
          if (Date.parse(liveInvite.expiresAt) <= commitMs) {
            throw fault('该绑定邀请已过期，请联系管理员重新签发', 409, 'INVITE_EXPIRED');
          }
          if (liveInvite.targetUserId && liveInvite.targetUserId !== actorUser.userId) {
            throw fault('该绑定邀请仅限指定员工本人使用', 403, 'INVITE_USER_MISMATCH');
          }

          const consumed = repo.consumeInvite(liveInvite.id, actorUser.userId, commitNow);
          if (!consumed) {
            throw fault('该绑定邀请已使用或已过期（仅限单次使用）', 409, 'INVITE_ALREADY_USED');
          }

          let identity;
          try {
            identity = repo.upsertIdentity({
              userId: actorUser.userId,
              provider: WECHAT_STAFF_BIND_PROVIDER,
              appId: wx.appId,
              subject: wx.openid,
              unionId: wx.unionid,
              metadata: { inviteId: liveInvite.id, simulated: wx.simulated },
            }, commitNow);
          } catch (err) {
            if (err?.code === 'IDENTITY_ALREADY_BOUND') {
              throw fault('该微信身份已绑定其他员工账号', 409, 'IDENTITY_ALREADY_BOUND');
            }
            throw err;
          }

          const auditRepo = createAuditRepository(tx);
          auditRepo.appendAuditLog({
            organizationId,
            actorUserId: actorUser.userId,
            actorLabel: formatActor(actorUser),
            permissionCode: 'wechat:bind_staff',
            action: 'wechat.staff.bind',
            targetType: 'user',
            targetId: actorUser.userId,
            outcome: 'success',
            detail: {
              userId: actorUser.userId,
              inviteId: liveInvite.id,
              provider: WECHAT_STAFF_BIND_PROVIDER,
              openidDigest,
              simulated: wx.simulated,
              outcome: 'success',
            },
          }, commitNow);
          createCatalogRepository(tx).recordBusinessWrite(organizationId, 'wechat.staff.bind', commitNow);
          return identity;
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`员工微信绑定或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return {
        response: {
          bound: true,
          userId: actorUser.userId,
          provider: WECHAT_STAFF_BIND_PROVIDER,
          identityId: bound.id,
          authMethod: wx.authMethod,
          ...(wx.simulated ? { simulated: true } : {}),
        },
        auditMeta: {
          userId: actorUser.userId,
          inviteId: preInvite.id,
          provider: WECHAT_STAFF_BIND_PROVIDER,
          openidDigest,
          simulated: wx.simulated,
        },
      };
    }

    // JSON 模式单事件循环同步原子提交（零 await，防并发双成功，且绑定失败不消耗邀请）
    const liveSession = sessionCheckTarget && typeof auth.verifyActiveSession === 'function'
      ? auth.verifyActiveSession(sessionCheckTarget, commitNow)
      : null;
    const liveUser = auth.loadUserWithScopesById(actorUser.userId);
    assertLiveStaffState(liveUser, liveSession);
    assertCommitConfig();

    const liveInvite = memInvitesByDigest.get(tokenDigest) || null;
    if (!liveInvite) {
      throw fault('绑定邀请不存在或无效', 404, 'INVALID_INVITE_TOKEN');
    }
    if (liveInvite.status !== 'active') {
      throw fault('该绑定邀请已使用或已失效（仅限单次使用）', 409, 'INVITE_ALREADY_USED');
    }
    if (Date.parse(liveInvite.expiresAt) <= commitMs) {
      throw fault('该绑定邀请已过期，请联系管理员重新签发', 409, 'INVITE_EXPIRED');
    }
    if (liveInvite.targetUserId && liveInvite.targetUserId !== actorUser.userId) {
      throw fault('该绑定邀请仅限指定员工本人使用', 403, 'INVITE_USER_MISMATCH');
    }

    const existingIdent = memIdentities.get(identKey);
    if (existingIdent && existingIdent.status === 'active' && existingIdent.userId !== actorUser.userId) {
      throw fault('该微信身份已绑定其他员工账号', 409, 'IDENTITY_ALREADY_BOUND');
    }

    // 所有校验通过后再同步消耗邀请并落绑定
    liveInvite.status = 'used';
    liveInvite.usedByUserId = actorUser.userId;
    liveInvite.usedAt = commitNow.toISOString();

    const identityId = existingIdent?.id || randomUUID();
    memIdentities.set(identKey, {
      id: identityId,
      userId: actorUser.userId,
      provider: WECHAT_STAFF_BIND_PROVIDER,
      appId: wx.appId,
      subject: wx.openid,
      unionId: wx.unionid,
      status: 'active',
      inviteId: liveInvite.id,
      simulated: wx.simulated,
      updatedAt: commitNow.toISOString(),
    });

    return {
      response: {
        bound: true,
        userId: actorUser.userId,
        provider: WECHAT_STAFF_BIND_PROVIDER,
        identityId,
        authMethod: wx.authMethod,
        ...(wx.simulated ? { simulated: true } : {}),
      },
      auditMeta: {
        userId: actorUser.userId,
        inviteId: liveInvite.id,
        provider: WECHAT_STAFF_BIND_PROVIDER,
        openidDigest,
        simulated: wx.simulated,
      },
    };
  }

  function unbindStaffWechat({ targetUserId = null, permissionCode = null } = {}, actorUser = null) {
    if (!actorUser || !actorUser.authenticated || !actorUser.userId) {
      throw fault('请先登录', 401, 'AUTH_REQUIRED');
    }
    const uid = trimmed(targetUserId) || actorUser.userId;
    const effectivePermissionCode = permissionCode || (uid === actorUser.userId ? 'wechat:bind_staff' : 'auth:manage_users');
    const currentNow = now();

    if (isSqlite) {
      let revokedCount;
      try {
        revokedCount = withTransaction(sqliteDb, tx => {
          const repo = createAuthRepository(tx);
          const count = repo.revokeUserIdentities(uid, WECHAT_STAFF_BIND_PROVIDER, currentNow);
          const auditRepo = createAuditRepository(tx);
          const actorId = tx.get('SELECT id FROM users WHERE id = ?', [actorUser.userId]) ? actorUser.userId : null;
          auditRepo.appendAuditLog({
            organizationId,
            actorUserId: actorId,
            actorLabel: formatActor(actorUser),
            permissionCode: effectivePermissionCode,
            action: 'wechat.staff.unbind',
            targetType: 'user',
            targetId: uid,
            outcome: 'success',
            detail: {
              targetUserId: uid,
              provider: WECHAT_STAFF_BIND_PROVIDER,
              revokedCount: count,
              outcome: 'success',
            },
          }, currentNow);
          createCatalogRepository(tx).recordBusinessWrite(organizationId, 'wechat.staff.unbind', currentNow);
          return count;
        });
      } catch (err) {
        if (err instanceof Fault) throw err;
        throw fault(`员工微信解绑或安全审计写入失败，操作已回滚：${err?.message || err}`, 500, 'AUDIT_WRITE_FAILED');
      }
      notifySecurityWrite();
      return {
        response: { unbound: true, userId: uid, revokedCount },
        auditMeta: { targetUserId: uid, provider: WECHAT_STAFF_BIND_PROVIDER, revokedCount },
      };
    }

    let revokedCount = 0;
    for (const ident of memIdentities.values()) {
      if (ident.userId === uid && ident.provider === WECHAT_STAFF_BIND_PROVIDER && ident.status === 'active') {
        ident.status = 'revoked';
        revokedCount += 1;
      }
    }
    return {
      response: { unbound: true, userId: uid, revokedCount },
      auditMeta: { targetUserId: uid, provider: WECHAT_STAFF_BIND_PROVIDER, revokedCount },
    };
  }

  return {
    async code2Session(code, options) {
      const result = await code2Session(code, options);
      requireCurrentWechatConfig(result);
      return result;
    },
    loginCustomer,
    createStaffInvite,
    bindStaffWechat,
    unbindStaffWechat,
    inspectInviteDigests: () => (
      isSqlite
        ? sqliteDb.all('SELECT id, token_digest, status FROM user_invites').map(r => ({ id: r.id, tokenDigest: r.token_digest, status: r.status }))
        : [...memInvitesByDigest.values()].map(v => ({ id: v.id, tokenDigest: v.tokenDigest, status: v.status }))
    ),
  };
}
