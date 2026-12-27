import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Fault, requireThat, storeById } from './model.mjs';

export const DEMO_CREDENTIALS = Object.freeze({
  store: Object.freeze({ user: 'store-demo', pass: 'store-demo-pass' }),
  hq: Object.freeze({ user: 'hq-demo', pass: 'hq-demo-pass' }),
  logistics: Object.freeze({ user: 'logistics-demo', pass: 'logistics-demo-pass' }),
});

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function digest(value) {
  return createHash('sha256').update(String(value)).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(digest(a), digest(b));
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

export function createAuth(env = process.env, now = () => new Date()) {
  const credentials = {
    store: {
      user: env.STORE_USER || DEMO_CREDENTIALS.store.user,
      pass: env.STORE_PASS || DEMO_CREDENTIALS.store.pass,
    },
    hq: {
      user: env.HQ_USER || DEMO_CREDENTIALS.hq.user,
      pass: env.HQ_PASS || DEMO_CREDENTIALS.hq.pass,
    },
    logistics: {
      user: env.LOGISTICS_USER || DEMO_CREDENTIALS.logistics.user,
      pass: env.LOGISTICS_PASS || DEMO_CREDENTIALS.logistics.pass,
    },
  };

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
      username: session.username,
    };
  }

  function actor(req) {
    // 旧 x-demo-role / x-demo-store 自报头不再作为授权依据，仅信任服务端签发的内存会话令牌。
    const session = resolveSession(req);
    if (!session) return { role: 'customer' };
    return session.role === 'store'
      ? { role: 'store', storeId: session.storeId, username: session.username }
      : { role: session.role, username: session.username };
  }

  function login(role, body = {}) {
    requireThat(
      role === 'store' || role === 'hq' || role === 'logistics',
      '不支持的登录角色',
      400
    );
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    requireThat(username.length > 0 && password.length > 0, '请填写账号和密码', 400);

    let store = null;
    if (role === 'store') {
      requireThat(typeof body.storeId === 'string' && body.storeId.trim().length > 0, '请选择登录门店', 400);
      store = storeById(body.storeId.trim());
    }

    const expected = credentials[role];
    const okUser = safeEqual(username, expected.user);
    const okPass = safeEqual(password, expected.pass);
    if (!okUser || !okPass) {
      throw new Fault('账号或密码错误', 401);
    }

    const token = randomBytes(32).toString('hex');
    const createdAt = now().getTime();
    const record = {
      role,
      storeId: store ? store.id : null,
      storeName: store ? store.name : null,
      username,
      createdAt,
      expiresAt: createdAt + SESSION_TTL_MS,
    };
    sessions.set(token, record);
    return {
      token,
      role: record.role,
      storeId: record.storeId,
      storeName: record.storeName,
      username: record.username,
    };
  }

  function logout(req) {
    const token = extractToken(req);
    if (token) sessions.delete(token);
    return { ok: true };
  }

  return { resolveSession, actor, login, logout };
}
