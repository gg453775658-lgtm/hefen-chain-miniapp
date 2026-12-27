import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Fault, requireThat, stores, storeById } from './model.mjs';

export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12h (<= 24h)
export const MAX_DEFAULT_SESSION_TTL_SECONDS = 24 * 60 * 60;

export const DEMO_CREDENTIALS = Object.freeze({
  stores: Object.freeze({
    longxu: Object.freeze({ user: 'store-longxu-demo', pass: 'store-longxu-demo-pass' }),
    wanxiu: Object.freeze({ user: 'store-wanxiu-demo', pass: 'store-wanxiu-demo-pass' }),
  }),
  hq: Object.freeze({ user: 'hq-demo', pass: 'hq-demo-pass' }),
  logistics: Object.freeze({ user: 'logistics-demo', pass: 'logistics-demo-pass' }),
});

function fault(message, status, code) {
  const err = new Fault(message, status);
  if (code) err.code = code;
  return err;
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(digest(a), digest(b));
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

export function isDemoMode(env = process.env) {
  const raw = trimmed(env?.DEMO_MODE).toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveSessionTtlMs(env = process.env) {
  const secRaw = trimmed(env?.SESSION_TTL_SECONDS);
  if (secRaw !== '') {
    const secs = Number(secRaw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.max(1000, Math.floor(secs * 1000));
    }
    throw new Error('SESSION_TTL_SECONDS 必须是大于 0 的数字');
  }
  const msRaw = trimmed(env?.SESSION_TTL_MS);
  if (msRaw !== '') {
    const ms = Number(msRaw);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms);
    }
    throw new Error('SESSION_TTL_MS 必须是大于 0 的数字');
  }
  return DEFAULT_SESSION_TTL_SECONDS * 1000;
}

function resolveHqStores(env) {
  const validIds = stores.map(s => s.id);
  const raw = trimmed(env?.HQ_STORES);
  if (!raw || raw === '*') return validIds;
  const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set(parsed.filter(id => validIds.includes(id)))];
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

function resolveSingleAccount(userRaw, passRaw, demoCred, demoMode) {
  const user = trimmed(userRaw);
  const pass = rawPassword(passRaw);
  if (user || pass) {
    if (user && pass) {
      return { account: { user, pass, source: 'custom', conflict: false }, misconfigured: false };
    }
    return { account: null, misconfigured: true };
  }
  if (demoMode && demoCred) {
    return { account: { user: demoCred.user, pass: demoCred.pass, source: 'demo', conflict: false }, misconfigured: false };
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

export function createAuth(env = process.env, now = () => new Date(), options = {}) {
  const demoMode = isDemoMode(env);
  const ttlMs = resolveSessionTtlMs(env);
  const ttlSeconds = Math.floor(ttlMs / 1000);
  const hqStoreIds = resolveHqStores(env);
  const logisticsDisabled = isTruthy(env?.DISABLE_LOGISTICS_LOGIN)
    || isFalsy(env?.ENABLE_LOGISTICS_LOGIN)
    || isFalsy(env?.LOGISTICS_LOGIN_ENABLED);

  // 1) Parse store accounts: per-store env vars + optional STORE_ACCOUNTS / options.storeAccounts
  let globalStoreConfigError = null;
  const storeAccounts = [];
  const configuredStoreIds = new Set();
  const misconfiguredStoreIds = new Set();

  const mappingInput = options.storeAccounts ?? (trimmed(env?.STORE_ACCOUNTS) || null);
  if (mappingInput) {
    try {
      const parsed = parseStoreAccountsMapping(mappingInput);
      for (const id of parsed.configuredStoreIds) configuredStoreIds.add(id);
      for (const entry of parsed.entries) {
        if (!entry.user || !entry.pass || entry.storeIds.length === 0) {
          for (const id of entry.storeIds) misconfiguredStoreIds.add(id);
        } else {
          storeAccounts.push({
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

  for (const s of stores) {
    const prefix = 'STORE_' + s.id.toUpperCase();
    const user = trimmed(env?.[prefix + '_USER']);
    const pass = rawPassword(env?.[prefix + '_PASS']);
    if (user || pass) {
      configuredStoreIds.add(s.id);
      if (user && pass) {
        // Override any earlier mapping entry dedicated solely to this store
        for (let i = storeAccounts.length - 1; i >= 0; i--) {
          if (storeAccounts[i].storeIds.length === 1 && storeAccounts[i].storeIds[0] === s.id) {
            storeAccounts.splice(i, 1);
          }
        }
        misconfiguredStoreIds.delete(s.id);
        storeAccounts.push({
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

  if (!globalStoreConfigError && demoMode) {
    for (const s of stores) {
      if (configuredStoreIds.has(s.id)) continue;
      const demo = DEMO_CREDENTIALS.stores[s.id];
      if (demo) {
        storeAccounts.push({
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

  // 2) HQ & Logistics accounts (never fall back to demo unless DEMO_MODE is explicitly on)
  const hqCfg = resolveSingleAccount(env?.HQ_USER, env?.HQ_PASS, DEMO_CREDENTIALS.hq, demoMode);
  const logisticsCfg = logisticsDisabled
    ? { account: null, misconfigured: false }
    : resolveSingleAccount(env?.LOGISTICS_USER, env?.LOGISTICS_PASS, DEMO_CREDENTIALS.logistics, demoMode);

  // 3) Enforce non-shared passwords across the 3 account categories and across stores,
  //    and non-duplicate usernames across store accounts.
  const activeAccounts = [
    ...storeAccounts,
    ...(hqCfg.account ? [{ ...hqCfg.account, category: 'hq', _ref: hqCfg.account }] : []),
    ...(logisticsCfg.account ? [{ ...logisticsCfg.account, category: 'logistics', _ref: logisticsCfg.account }] : []),
  ];
  for (let i = 0; i < activeAccounts.length; i++) {
    for (let j = i + 1; j < activeAccounts.length; j++) {
      const a = activeAccounts[i];
      const b = activeAccounts[j];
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

  const sessions = new Map();

  function resolveSession(req) {
    const token = extractToken(req);
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= now().getTime()) {
      sessions.delete(token);
      return null;
    }
    return {
      role: session.role,
      storeId: session.storeId,
      storeName: session.storeName,
      ...(session.role === 'hq' ? { storeIds: [...session.storeIds] } : {}),
      username: session.username,
      expiresAt: new Date(session.expiresAt).toISOString(),
      ttlSeconds,
    };
  }

  function actor(req) {
    // 旧 x-demo-role / x-demo-store 自报头不再作为授权依据，仅信任服务端签发的内存会话令牌。
    const session = resolveSession(req);
    if (!session) return { role: 'customer' };
    if (session.role === 'store') {
      return { role: 'store', storeId: session.storeId, username: session.username };
    }
    if (session.role === 'hq') {
      return { role: 'hq', storeIds: [...session.storeIds], username: session.username };
    }
    return { role: session.role, username: session.username };
  }

  function issueToken({ role, store = null, username }) {
    const token = randomBytes(32).toString('hex');
    const createdAt = now().getTime();
    const expiresAt = createdAt + ttlMs;
    const record = {
      role,
      storeId: store ? store.id : null,
      storeName: store ? store.name : null,
      storeIds: role === 'hq' ? [...hqStoreIds] : null,
      username,
      createdAt,
      expiresAt,
    };
    sessions.set(token, record);
    return {
      token,
      role: record.role,
      storeId: record.storeId,
      storeName: record.storeName,
      ...(role === 'hq' ? { storeIds: [...hqStoreIds] } : {}),
      username: record.username,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlSeconds,
    };
  }

  function login(role, body = {}) {
    requireThat(
      role === 'store' || role === 'hq' || role === 'logistics',
      '不支持的登录角色',
      400
    );

    if (role === 'logistics' && logisticsDisabled) {
      throw fault('配送登录入口已禁用', 403, 'LOGIN_DISABLED');
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    requireThat(username.length > 0 && password.length > 0, '请填写账号和密码', 400);

    if (role === 'store') {
      const requestedStoreId = typeof body.storeId === 'string' ? body.storeId.trim() : '';
      requireThat(requestedStoreId.length > 0, '请选择登录门店', 400);

      if (globalStoreConfigError) {
        throw fault(globalStoreConfigError, 503, 'AUTH_NOT_CONFIGURED');
      }
      if (storeAccounts.length === 0) {
        throw fault('未配置门店登录凭证且未开启演示模式（DEMO_MODE=1），门店登录未启用', 503, 'AUTH_NOT_CONFIGURED');
      }

      // Constant-time scan across all configured store accounts so valid credentials
      // for store A attempting store B (or a tampered storeId) always receive 403.
      let matched = null;
      for (const acc of storeAccounts) {
        const okUser = safeEqual(username, acc.user);
        const okPass = safeEqual(password, acc.pass);
        if (okUser && okPass) matched = acc;
      }

      if (matched) {
        if (matched.conflict) {
          throw fault('门店、总部与配送账号（及各门店之间）不得共用相同凭证，请分别配置独立账号密码', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
        }
        if (!matched.storeIds.includes(requestedStoreId)) {
          throw fault('该账号无权登录所选门店', 403, 'STORE_ACCESS_DENIED');
        }
        const store = storeById(requestedStoreId);
        return issueToken({ role: 'store', store, username });
      }

      if (misconfiguredStoreIds.has(requestedStoreId)) {
        throw fault('该门店账号密码配置不完整，拒绝启用登录', 503, 'AUTH_NOT_CONFIGURED');
      }
      const targetAccounts = storeAccounts.filter(acc => acc.storeIds.includes(requestedStoreId));
      if (targetAccounts.length === 0) {
        const knownStore = stores.some(s => s.id === requestedStoreId);
        if (knownStore) {
          throw fault('该门店未配置登录凭证且未开启演示模式（DEMO_MODE=1），登录未启用', 503, 'AUTH_NOT_CONFIGURED');
        }
        throw fault('账号或密码错误', 401);
      }
      if (targetAccounts.every(acc => acc.conflict)) {
        throw fault('门店、总部与配送账号（及各门店之间）不得共用相同凭证，请分别配置独立账号密码', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
      }
      throw fault('账号或密码错误', 401);
    }

    const cfg = role === 'hq' ? hqCfg : logisticsCfg;
    if (cfg.misconfigured) {
      throw fault('该角色账号密码配置不完整，拒绝启用登录', 503, 'AUTH_NOT_CONFIGURED');
    }
    if (!cfg.account) {
      throw fault('未配置该角色登录凭证且未开启演示模式（DEMO_MODE=1），登录未启用', 503, 'AUTH_NOT_CONFIGURED');
    }
    if (cfg.account.conflict) {
      throw fault('门店、总部与配送账号不得共用相同密码，请分别配置独立凭证', 503, 'SHARED_CREDENTIALS_FORBIDDEN');
    }

    const okUser = safeEqual(username, cfg.account.user);
    const okPass = safeEqual(password, cfg.account.pass);
    if (!okUser || !okPass) {
      throw fault('账号或密码错误', 401);
    }

    return issueToken({ role, username });
  }

  function logout(req) {
    const token = extractToken(req);
    if (token) sessions.delete(token);
    return { ok: true };
  }

  return {
    resolveSession,
    actor,
    login,
    logout,
    ttlMs,
    ttlSeconds,
    demoMode,
    logisticsDisabled,
    sessionCount: () => sessions.size,
  };
}
