import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import {
  hashPassword,
  sha256Hex,
} from '../server/auth.mjs';
import {
  FINANCIAL_PERMISSIONS,
  ROLE_PERMISSION_MATRIX,
  evaluateAuthorization,
} from '../server/rbac.mjs';
import {
  runSqliteBackup,
  runSqliteRestore,
} from '../server/db/backup.mjs';

function makeTempDir(t, prefix = 'xunwei-pr19-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t, {
  initial = '2026-12-30T02:00:00.000Z',
  env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  storageBackend = 'json',
  sqlitePath = undefined,
  db = null,
  auditLogPath = undefined,
  wechatFetch = undefined,
  allowWechatMockForTest = false,
} = {}) {
  let clock = new Date(initial);
  const server = createDemoServer({
    db,
    storageBackend,
    sqlitePath,
    env,
    auditLogPath,
    wechatFetch,
    allowWechatMockForTest,
    now: () => clock,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    if (server.listening) server.close(() => resolve());
    else resolve();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const setTime = iso => { clock = new Date(iso); };
  const advanceMs = ms => { clock = new Date(clock.getTime() + ms); };
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data, headers: res.headers };
  };
  const close = () => new Promise(resolve => {
    if (server.listening) server.close(() => resolve());
    else resolve();
  });
  return { server, origin, setTime, advanceMs, call, close };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

// ============================================================================
// 1. P0-01: 撤销全部角色后不得回落旧兼容映射，旧会话/重登录/重启均不恢复权限（JSON + SQLite）
// ============================================================================
test('PR19 P0-01 全撤销角色（JSON 与 SQLite 双后端）：普通与资金权限全拒、旧会话失效权限清空、重登录与 SQLite 重启均不恢复', async t => {
  // 单元测试：显式 RBAC 空角色集即使带 role='hq' 也必须拒绝一切权限
  const emptyRbacHq = evaluateAuthorization(
    { authenticated: true, rbacAuthoritative: true, role: 'hq', roles: [], roleScopes: [] },
    'hq:settle'
  );
  assert.equal(emptyRbacHq.allowed, false);
  assert.equal(emptyRbacHq.code, 'PERMISSION_DENIED');

  const emptyScopesOnly = evaluateAuthorization(
    { authenticated: true, role: 'hq', roleScopes: [] },
    'hq:read'
  );
  assert.equal(emptyScopesOnly.allowed, false);

  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-p0-01-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'p0-01.sqlite') : undefined;
    const auditLogPath = join(dir, 'audit.log');
    const personalUsers = [
      { id: 'usr-p0-admin', username: 'p0-admin', passwordHash: hashPassword('P0Admin#2026'), roles: ['hq_admin'] },
      { id: 'usr-p0-sec', username: 'p0-sec', passwordHash: hashPassword('P0Sec#2026'), roles: ['hq_security'] },
      { id: 'usr-p0-fin', username: 'p0-fin', passwordHash: hashPassword('P0Fin#2026'), roles: ['hq_finance'] },
    ];
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

    const srv = await startTestServer(t, { storageBackend: backend, sqlitePath, auditLogPath, env });
    const adminLogin = await srv.call('/api/auth/login', { username: 'p0-admin', password: 'P0Admin#2026' });
    const secLogin = await srv.call('/api/auth/login', { username: 'p0-sec', password: 'P0Sec#2026' });
    const finLogin = await srv.call('/api/auth/login', { username: 'p0-fin', password: 'P0Fin#2026' });
    const legacyHqLogin = await srv.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(secLogin.status, 200);
    assert.equal(finLogin.status, 200);
    assert.equal(legacyHqLogin.status, 200);

    // 撤销前：旧总部账号与个人财务账号均可读总部并执行结算
    assert.equal((await srv.call('/api/hq', undefined, bearer(legacyHqLogin.data.token))).status, 200);
    assert.equal((await srv.call('/api/hq/settle', { date: '2026-12-30' }, bearer(finLogin.data.token))).status, 200);

    // 撤销旧总部兼容账号全部 4 个角色（高权/财务由 hq_security 撤销，普通由 hq_admin 撤销）
    const legacyHqId = legacyHqLogin.data.userId;
    assert.equal((await srv.call(`/api/hq/users/${encodeURIComponent(legacyHqId)}/roles/revoke`, { role: 'hq_finance' }, bearer(secLogin.data.token))).status, 200);
    assert.equal((await srv.call(`/api/hq/users/${encodeURIComponent(legacyHqId)}/roles/revoke`, { role: 'hq_admin' }, bearer(secLogin.data.token))).status, 200);
    assert.equal((await srv.call(`/api/hq/users/${encodeURIComponent(legacyHqId)}/roles/revoke`, { role: 'hq_ops' }, bearer(adminLogin.data.token))).status, 200);
    assert.equal((await srv.call(`/api/hq/users/${encodeURIComponent(legacyHqId)}/roles/revoke`, { role: 'hq_supply' }, bearer(adminLogin.data.token))).status, 200);

    // 撤销个人财务账号唯一角色 hq_finance
    assert.equal((await srv.call('/api/hq/users/usr-p0-fin/roles/revoke', { role: 'hq_finance' }, bearer(secLogin.data.token))).status, 200);

    // 1) 旧会话不得保留失效权限：普通权限 + 资金权限全部 403 PERMISSION_DENIED
    for (const tok of [legacyHqLogin.data.token, finLogin.data.token]) {
      const me = await srv.call('/api/auth/me', undefined, bearer(tok));
      assert.equal(me.status, 200);
      assert.deepEqual(me.data.roles, []);
      assert.deepEqual(me.data.permissions, []);
      assert.equal(me.data.role, 'none');

      const hqRead = await srv.call('/api/hq', undefined, bearer(tok));
      assert.equal(hqRead.status, 403, `${backend}: 全撤销后 /api/hq 必须 403`);
      assert.equal(hqRead.data.code, 'PERMISSION_DENIED');

      const settleRes = await srv.call('/api/hq/settle', { date: '2026-12-30' }, bearer(tok));
      assert.equal(settleRes.status, 403, `${backend}: 全撤销后 /api/hq/settle 必须 403`);
      assert.equal(settleRes.data.code, 'PERMISSION_DENIED');

      const ordersRes = await srv.call('/api/orders', undefined, bearer(tok));
      assert.equal(ordersRes.status, 403, `${backend}: 全撤销后 /api/orders 必须 403`);
    }

    // 2) 重登录不得恢复任何权限
    const reloginLegacy = await srv.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(reloginLegacy.status, 200);
    assert.deepEqual(reloginLegacy.data.roles, []);
    assert.deepEqual(reloginLegacy.data.permissions, []);
    assert.equal((await srv.call('/api/hq', undefined, bearer(reloginLegacy.data.token))).status, 403);
    assert.equal((await srv.call('/api/hq/settle', { date: '2026-12-30' }, bearer(reloginLegacy.data.token))).status, 403);

    const reloginFin = await srv.call('/api/auth/login', { username: 'p0-fin', password: 'P0Fin#2026' });
    assert.equal(reloginFin.status, 200);
    assert.deepEqual(reloginFin.data.roles, []);
    assert.equal((await srv.call('/api/hq/settle', { date: '2026-12-30' }, bearer(reloginFin.data.token))).status, 403);

    // 3) SQLite 重启初始化不得恢复已撤销授权
    if (backend === 'sqlite') {
      await srv.close();
      const srv2 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
      // 重启后既有会话依然 0 权限
      assert.equal((await srv2.call('/api/hq', undefined, bearer(reloginLegacy.data.token))).status, 403);
      assert.equal((await srv2.call('/api/hq/settle', { date: '2026-12-30' }, bearer(reloginLegacy.data.token))).status, 403);
      // 重启后重新登录依然 0 权限
      const afterRestartLegacy = await srv2.call('/api/auth/hq/login', {
        username: DEMO_CREDENTIALS.hq.user,
        password: DEMO_CREDENTIALS.hq.pass,
      });
      assert.equal(afterRestartLegacy.status, 200);
      assert.deepEqual(afterRestartLegacy.data.roles, []);
      assert.equal((await srv2.call('/api/hq', undefined, bearer(afterRestartLegacy.data.token))).status, 403);
      assert.equal((await srv2.call('/api/hq/settle', { date: '2026-12-30' }, bearer(afterRestartLegacy.data.token))).status, 403);

      const afterRestartFin = await srv2.call('/api/auth/login', { username: 'p0-fin', password: 'P0Fin#2026' });
      assert.equal(afterRestartFin.status, 200);
      assert.deepEqual(afterRestartFin.data.roles, []);
      assert.equal((await srv2.call('/api/hq/settle', { date: '2026-12-30' }, bearer(afterRestartFin.data.token))).status, 403);
    }
  }
});

// ============================================================================
// 2. P1-01: 职责分离——hq_ops 无 orders:pay，hq_admin 不可自授/代授/接管财务账号
// ============================================================================
test('PR19 P1-01 职责分离：hq_ops 移除 orders:pay、管理员禁自授资金权、财务角色治理需独立授权控制', async t => {
  // 静态矩阵核验：除 hq_finance 外，所有总部/审计角色（hq_admin/hq_ops/hq_supply/hq_security/auditor）均不含任何资金权
  for (const nonFinHqRole of ['hq_admin', 'hq_ops', 'hq_supply', 'hq_security', 'auditor']) {
    for (const fp of FINANCIAL_PERMISSIONS) {
      assert.equal(
        ROLE_PERMISSION_MATRIX[nonFinHqRole].includes(fp),
        false,
        `${nonFinHqRole} 严禁包含资金权限 ${fp}`
      );
    }
  }
  assert.equal(ROLE_PERMISSION_MATRIX.hq_ops.includes('orders:pay'), false);

  const personalUsers = [
    { id: 'usr-sod-admin', username: 'sod-admin', passwordHash: hashPassword('SodAdmin#01'), roles: ['hq_admin'] },
    { id: 'usr-sod-sec', username: 'sod-sec', passwordHash: hashPassword('SodSec#02'), roles: ['hq_security'] },
    { id: 'usr-sod-ops', username: 'sod-ops', passwordHash: hashPassword('SodOps#03'), roles: ['hq_ops'] },
    { id: 'usr-sod-fin', username: 'sod-fin', passwordHash: hashPassword('SodFin#04'), roles: ['hq_finance'] },
    { id: 'usr-sod-cash', username: 'sod-cash', passwordHash: hashPassword('SodCash#05'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
  ];
  const { call } = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath: join(makeTempDir(t, 'xunwei-p1-01-'), 'sod.sqlite'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
  });

  const admin = (await call('/api/auth/login', { username: 'sod-admin', password: 'SodAdmin#01' })).data;
  const sec = (await call('/api/auth/login', { username: 'sod-sec', password: 'SodSec#02' })).data;
  const ops = (await call('/api/auth/login', { username: 'sod-ops', password: 'SodOps#03' })).data;
  const fin = (await call('/api/auth/login', { username: 'sod-fin', password: 'SodFin#04' })).data;
  const cash = (await call('/api/auth/login', { username: 'sod-cash', password: 'SodCash#05' })).data;

  // 1) hq_ops 可代建订单但无 orders:pay（收款被拒 403），且无退款/结算权
  const ord = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'ops-create-01',
    requestId: 'sod-ops-ord-01',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, bearer(ops.token));
  assert.equal(ord.status, 200);
  const opsPay = await call(`/api/orders/${ord.data.id}/pay`, {}, bearer(ops.token));
  assert.equal(opsPay.status, 403);
  assert.equal(opsPay.data.code, 'PERMISSION_DENIED');

  // 本店收银员或总部财务可执行收款
  assert.equal((await call(`/api/orders/${ord.data.id}/pay`, {}, bearer(cash.token))).status, 200);

  // 2) 单独 hq_admin 不得创建含 hq_finance 或 hq_admin 的新账号
  const createFinByAdmin = await call('/api/hq/users', {
    username: 'rogue-fin',
    password: 'RogueFin#2026',
    roles: ['hq_finance'],
  }, bearer(admin.token));
  assert.equal(createFinByAdmin.status, 403);
  assert.equal(createFinByAdmin.data.code, 'PERMISSION_DENIED');

  // 3) 管理员严禁自授本人任何资金角色（hq_finance / store_manager / store_cashier）
  const selfFinGrant = await call('/api/hq/users/usr-sod-admin/roles/grant', { role: 'hq_finance' }, bearer(admin.token));
  assert.equal(selfFinGrant.status, 403);
  assert.equal(selfFinGrant.data.code, 'SELF_FINANCIAL_GRANT_FORBIDDEN');

  const selfStoreMgrGrant = await call('/api/hq/users/usr-sod-admin/roles/grant', { role: 'store_manager', storeId: 'longxu' }, bearer(admin.token));
  assert.equal(selfStoreMgrGrant.status, 403);
  assert.equal(selfStoreMgrGrant.data.code, 'SELF_FINANCIAL_GRANT_FORBIDDEN');

  // 4) 即使 hq_security 持有 auth:manage_finance_roles，也不得自授本人 hq_finance，且本身不能执行资金操作
  const secSelfFin = await call('/api/hq/users/usr-sod-sec/roles/grant', { role: 'hq_finance' }, bearer(sec.token));
  assert.equal(secSelfFin.status, 403);
  assert.equal(secSelfFin.data.code, 'SELF_FINANCIAL_GRANT_FORBIDDEN');
  assert.equal((await call('/api/hq/settle', { date: '2026-12-30' }, bearer(sec.token))).status, 403);

  // 5) 单独 hq_admin 不得为他人授予/撤销 hq_finance，也不得重置或停用 hq_finance 账号接管资金权
  assert.equal((await call('/api/hq/users/usr-sod-ops/roles/grant', { role: 'hq_finance' }, bearer(admin.token))).status, 403);
  assert.equal((await call('/api/hq/users/usr-sod-fin/roles/revoke', { role: 'hq_finance' }, bearer(admin.token))).status, 403);
  assert.equal((await call('/api/hq/users/usr-sod-fin/password', { password: 'HijackFin#999' }, bearer(admin.token))).status, 403);
  assert.equal((await call('/api/hq/users/usr-sod-fin/disable', { reason: 'hijack' }, bearer(admin.token))).status, 403);

  // 6) 独立授权角色 hq_security 可控制 hq_finance 的授予、撤销与密码重置
  assert.equal((await call('/api/hq/users/usr-sod-ops/roles/grant', { role: 'hq_finance' }, bearer(sec.token))).status, 200);
  assert.equal((await call('/api/hq/users/usr-sod-ops/roles/revoke', { role: 'hq_finance' }, bearer(sec.token))).status, 200);
  const secResetFin = await call('/api/hq/users/usr-sod-fin/password', { password: 'SecApprovedFin#99' }, bearer(sec.token));
  assert.equal(secResetFin.status, 200);
  // 旧财务会话被踢出，新密码生效
  assert.equal((await call('/api/auth/me', undefined, bearer(fin.token))).status, 401);
  assert.equal((await call('/api/auth/login', { username: 'sod-fin', password: 'SecApprovedFin#99' })).status, 200);
});

// ============================================================================
// 3. P1-02: 用户创建服务端生成内部 ID，重复 ID / 客户端指定 ID 拒绝且既有用户不变
// ============================================================================
test('PR19 P1-02 用户创建内部 ID 不可复用：重复 ID 报 409、指定 ID 报 400、既有用户权限/会话/微信绑定不受影响', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-p1-02-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'p1-02.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-p2-admin', username: 'p2-admin', passwordHash: hashPassword('P2Admin#2026'), roles: ['hq_admin'] },
      { id: 'usr-p2-staff', username: 'p2-staff', passwordHash: hashPassword('P2Staff#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    ];
    const { call } = await startTestServer(t, {
      storageBackend: backend,
      sqlitePath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    });

    const admin = (await call('/api/auth/login', { username: 'p2-admin', password: 'P2Admin#2026' })).data;
    const staff = (await call('/api/auth/login', { username: 'p2-staff', password: 'P2Staff#2026' })).data;

    // 先给既有员工绑定微信身份
    const inv = await call('/api/hq/wechat/invites', { targetUserId: 'usr-p2-staff', expiresInSeconds: 300 }, bearer(admin.token));
    assert.equal(inv.status, 201);
    const bind = await call('/api/auth/wechat/bind-staff', { inviteToken: inv.data.inviteToken, code: 'p2-staff-wx' }, bearer(staff.token));
    assert.equal(bind.status, 200);

    // 1) 客户端传既有 ID 试图借创建接口覆盖原用户 -> 409 DUPLICATE_USER_ID
    const dupIdRes = await call('/api/hq/users', {
      id: 'usr-p2-staff',
      username: 'attacker-overwrite',
      password: 'AttackerPass#99',
      roles: ['store_kitchen'],
      storeId: 'wanxiu',
    }, bearer(admin.token));
    assert.equal(dupIdRes.status, 409, `${backend}: 重复 ID 应返回 409`);
    assert.equal(dupIdRes.data.code, 'DUPLICATE_USER_ID');

    // 2) 客户端传任意自定义新 ID -> 400 CLIENT_USER_ID_FORBIDDEN
    const customIdRes = await call('/api/hq/users', {
      id: 'usr-client-chosen-999',
      username: 'client-id-user',
      password: 'ClientIdPass#99',
      roles: ['store_kitchen'],
      storeId: 'longxu',
    }, bearer(admin.token));
    assert.equal(customIdRes.status, 400, `${backend}: 客户端指定 ID 应返回 400`);
    assert.equal(customIdRes.data.code, 'CLIENT_USER_ID_FORBIDDEN');

    // 3) 正常不传 id -> 服务端自动生成 usr:<uuid>
    const okCreate = await call('/api/hq/users', {
      username: 'server-id-user',
      password: 'ServerIdPass#99',
      roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }],
    }, bearer(admin.token));
    assert.equal(okCreate.status, 201);
    assert.match(okCreate.data.id, /^usr:[0-9a-f-]{36}$/);

    // 4) 验证原用户 usr-p2-staff 的密码、权限、会话与微信绑定完全未被破坏
    const staffMe = await call('/api/auth/me', undefined, bearer(staff.token));
    assert.equal(staffMe.status, 200);
    assert.deepEqual(staffMe.data.roles, ['store_manager']);
    assert.equal(staffMe.data.storeId, 'longxu');
    assert.equal((await call('/api/auth/login', { username: 'p2-staff', password: 'P2Staff#2026' })).status, 200);
    assert.equal((await call('/api/auth/login', { username: 'attacker-overwrite', password: 'AttackerPass#99' })).status, 401);
    const unbind = await call('/api/auth/wechat/unbind-staff', {}, bearer(staff.token));
    assert.equal(unbind.status, 200);
    assert.equal(unbind.data.revokedCount, 1, `${backend}: 原用户微信绑定应保持完好`);
  }
});

// ============================================================================
// 4. P1-03: 旧兼容账号改密真正生效（旧密拒/新密通/旧会话失效/重启一致）+ 停用配送/关闭配置历史会话失效
// ============================================================================
test('PR19 P1-03 旧兼容账号改密生效与兼容关闭后历史会话失效（JSON + SQLite）', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-p1-03-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'p1-03.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-p3-admin', username: 'p3-admin', passwordHash: hashPassword('P3Admin#2026'), roles: ['hq_admin'] },
      { id: 'usr-p3-sec', username: 'p3-sec', passwordHash: hashPassword('P3Sec#2026'), roles: ['hq_security'] },
    ];
    const baseEnv = {
      ...TEST_DEMO_ENV, DEMO_MODE: '1',
      AUTH_USERS_JSON: JSON.stringify(personalUsers),
    };

    const srv1 = await startTestServer(t, { storageBackend: backend, sqlitePath, env: baseEnv });
    const admin = (await srv1.call('/api/auth/login', { username: 'p3-admin', password: 'P3Admin#2026' })).data;
    const sec = (await srv1.call('/api/auth/login', { username: 'p3-sec', password: 'P3Sec#2026' })).data;

    // 登录旧兼容总部、门店与配送账号
    const hqOld = (await srv1.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    })).data;
    const storeOld = (await srv1.call('/api/auth/store/login', {
      storeId: 'longxu',
      username: DEMO_CREDENTIALS.stores.longxu.user,
      password: DEMO_CREDENTIALS.stores.longxu.pass,
    })).data;
    const logOld = (await srv1.call('/api/auth/logistics/login', {
      username: DEMO_CREDENTIALS.logistics.user,
      password: DEMO_CREDENTIALS.logistics.pass,
    })).data;
    assert.ok(hqOld.token && storeOld.token && logOld.token);

    // 修改旧总部账号密码（含财务角色 -> 由 hq_security 授权）与旧门店账号密码（由 hq_admin）
    const hqPwRes = await srv1.call(
      `/api/hq/users/${encodeURIComponent(hqOld.userId)}/password`,
      { password: 'NewHqCompat#2026' },
      bearer(sec.token)
    );
    assert.equal(hqPwRes.status, 200);
    assert.equal(hqPwRes.data.revokedSessions, 1);

    const storePwRes = await srv1.call(
      `/api/hq/users/${encodeURIComponent(storeOld.userId)}/password`,
      { password: 'NewStoreCompat#2026' },
      bearer(admin.token)
    );
    assert.equal(storePwRes.status, 200);
    assert.equal(storePwRes.data.revokedSessions, 1);

    // 1) 旧会话立即失效
    assert.equal((await srv1.call('/api/auth/me', undefined, bearer(hqOld.token))).status, 401);
    assert.equal((await srv1.call('/api/auth/me', undefined, bearer(storeOld.token))).status, 401);

    // 2) 旧密码立即拒绝（401），新密码登录成功（200）
    assert.equal((await srv1.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    })).status, 401);
    assert.equal((await srv1.call('/api/auth/store/login', {
      storeId: 'longxu',
      username: DEMO_CREDENTIALS.stores.longxu.user,
      password: DEMO_CREDENTIALS.stores.longxu.pass,
    })).status, 401);

    const hqNew = await srv1.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: 'NewHqCompat#2026',
    });
    assert.equal(hqNew.status, 200);
    const storeNew = await srv1.call('/api/auth/store/login', {
      storeId: 'longxu',
      username: DEMO_CREDENTIALS.stores.longxu.user,
      password: 'NewStoreCompat#2026',
    });
    assert.equal(storeNew.status, 200);

    // 3) SQLite 重启验证：改密持久化（旧密码仍拒、新密码仍通）；停用配送/关闭 DEMO_MODE 后历史会话立即失效
    if (backend === 'sqlite') {
      await srv1.close();
      // 同配置重启：旧密码仍拒、新密码仍通
      const srv2 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, env: baseEnv });
      assert.equal((await srv2.call('/api/auth/hq/login', {
        username: DEMO_CREDENTIALS.hq.user,
        password: DEMO_CREDENTIALS.hq.pass,
      })).status, 401);
      assert.equal((await srv2.call('/api/auth/hq/login', {
        username: DEMO_CREDENTIALS.hq.user,
        password: 'NewHqCompat#2026',
      })).status, 200);
      assert.equal((await srv2.call('/api/auth/me', undefined, bearer(logOld.token))).status, 200);
      await srv2.close();

      // 重启并停用配送入口（DISABLE_LOGISTICS_LOGIN=1）-> 原配送历史会话立即失效
      const srv3 = await startTestServer(t, {
        storageBackend: 'sqlite',
        sqlitePath,
        env: { ...baseEnv, DISABLE_LOGISTICS_LOGIN: '1' },
      });
      assert.equal((await srv3.call('/api/auth/me', undefined, bearer(logOld.token))).status, 401);
      assert.equal((await srv3.call('/api/supply/overview', undefined, bearer(logOld.token))).status, 403);
      await srv3.close();

      // 重启并关闭 DEMO_MODE（未配旧兼容 env）-> 原 demo 兼容历史会话立即失效
      const srv4 = await startTestServer(t, {
        storageBackend: 'sqlite',
        sqlitePath,
        env: { AUTH_USERS_JSON: JSON.stringify(personalUsers) },
      });
      assert.equal((await srv4.call('/api/auth/me', undefined, bearer(hqNew.data.token))).status, 401);
      assert.equal((await srv4.call('/api/auth/me', undefined, bearer(storeNew.data.token))).status, 401);
      // 个人账号不受兼容配置关闭影响，仍可登录
      assert.equal((await srv4.call('/api/auth/login', { username: 'p3-admin', password: 'P3Admin#2026' })).status, 200);
    }
  }
});

// ============================================================================
// 5. P1-04: 下单幂等重放完整归属隔离（JSON + SQLite）
// ============================================================================
test('PR19 P1-04 跨顾客下单幂等重放隔离（JSON 与 SQLite 双后端）：不返回对方订单、不误归属、不重复预占、匿名禁碰绑定单', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-p1-04-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'p1-04.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-idem-a', username: 'idem-cust-a', passwordHash: hashPassword('IdemCustA#1'), roles: ['customer'] },
      { id: 'usr-idem-b', username: 'idem-cust-b', passwordHash: hashPassword('IdemCustB#2'), roles: ['customer'] },
      { id: 'usr-idem-mgr', username: 'idem-lx-mgr', passwordHash: hashPassword('IdemMgr#3'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    ];
    const { call } = await startTestServer(t, {
      storageBackend: backend,
      sqlitePath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    });

    const custA = (await call('/api/auth/login', { username: 'idem-cust-a', password: 'IdemCustA#1' })).data;
    const custB = (await call('/api/auth/login', { username: 'idem-cust-b', password: 'IdemCustB#2' })).data;
    const mgr = (await call('/api/auth/login', { username: 'idem-lx-mgr', password: 'IdemMgr#3' })).data;

    const getAvailableRice = async () => {
      const ops = await call('/api/store/operations?storeId=longxu', undefined, bearer(mgr.token));
      assert.equal(ops.status, 200);
      return ops.data.stockGrams;
    };
    const riceBefore = await getAvailableRice();

    // 1) 顾客 A 使用 (clientId, requestId) 隐式幂等下单（常规碗消耗 200g）
    const sharedBody = {
      storeId: 'longxu',
      clientId: 'shared-kiosk-001',
      requestId: 'conflict-req-001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    };
    const ordA1 = await call('/api/orders', sharedBody, bearer(custA.token));
    assert.equal(ordA1.status, 200);
    assert.equal(ordA1.data.customerUserId, 'usr-idem-a');
    const riceAfterA1 = await getAvailableRice();
    assert.equal(riceBefore - riceAfterA1, 200, `${backend}: 顾客 A 下单应预占 200g`);

    // 顾客 A 隐式重放 -> 返回同一订单且不重复预占库存
    const ordA2 = await call('/api/orders', sharedBody, bearer(custA.token));
    assert.equal(ordA2.status, 200);
    assert.equal(ordA2.data.id, ordA1.data.id);
    assert.equal(await getAvailableRice(), riceAfterA1, `${backend}: 顾客 A 重放不得重复预占库存`);

    // 2) 顾客 B 使用完全相同的 (clientId, requestId) 下单 -> 绝不返回 A 的订单、正确归属 B
    const ordB1 = await call('/api/orders', sharedBody, bearer(custB.token));
    assert.equal(ordB1.status, 200);
    assert.notEqual(ordB1.data.id, ordA1.data.id, `${backend}: 顾客 B 严禁拿到顾客 A 的订单`);
    assert.equal(ordB1.data.customerUserId, 'usr-idem-b');
    const riceAfterB1 = await getAvailableRice();
    assert.equal(riceAfterA1 - riceAfterB1, 200);

    // 顾客 B 重放 -> 返回 B 自己的订单且不重复预占
    const ordB2 = await call('/api/orders', sharedBody, bearer(custB.token));
    assert.equal(ordB2.status, 200);
    assert.equal(ordB2.data.id, ordB1.data.id);
    assert.equal(await getAvailableRice(), riceAfterB1);

    // 3) 显式 Idempotency-Key 冲突隔离：顾客 A 与顾客 B 使用相同 Idempotency-Key
    const explicitBody = {
      storeId: 'longxu',
      clientId: 'shared-kiosk-002',
      requestId: 'conflict-req-002',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    };
    const expA = await call('/api/orders', explicitBody, { ...bearer(custA.token), 'idempotency-key': 'shared-explicit-key-01' });
    assert.equal(expA.status, 200);
    assert.equal(expA.data.customerUserId, 'usr-idem-a');

    const expB = await call('/api/orders', explicitBody, { ...bearer(custB.token), 'idempotency-key': 'shared-explicit-key-01' });
    assert.equal(expB.status, 200);
    assert.notEqual(expB.data.id, expA.data.id, `${backend}: 相同显式幂等键不得跨顾客返回对方订单`);
    assert.equal(expB.data.customerUserId, 'usr-idem-b');

    // 4) 历史匿名 DEMO 请求使用与顾客 A 相同的 (clientId, requestId) 与 Idempotency-Key，严禁返回已绑定内部用户的订单
    const anonRes = await call('/api/orders', sharedBody, { 'idempotency-key': 'shared-explicit-key-01' });
    assert.equal(anonRes.status, 200);
    assert.notEqual(anonRes.data.id, ordA1.data.id);
    assert.notEqual(anonRes.data.id, ordB1.data.id);
    assert.notEqual(anonRes.data.id, expA.data.id);
    assert.equal(anonRes.data.customerUserId, undefined);
  }
});

// ============================================================================
// 6. P1-05: 微信邀请并发使用、异步期状态变更拒绝与绑定失败不消耗邀请（JSON + SQLite）
// ============================================================================
test('PR19 P1-05 微信邀请并发原子消费与异步提交最终校验（JSON 与 SQLite 双后端）', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-p1-05-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'p1-05.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-inv-admin', username: 'inv-admin', passwordHash: hashPassword('InvAdmin#01'), roles: ['hq_admin'] },
      { id: 'usr-inv-s1', username: 'inv-staff-1', passwordHash: hashPassword('InvStaff1#01'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
      { id: 'usr-inv-s2', username: 'inv-staff-2', passwordHash: hashPassword('InvStaff2#02'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
      { id: 'usr-inv-s3', username: 'inv-staff-3', passwordHash: hashPassword('InvStaff3#03'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
      { id: 'usr-inv-s4', username: 'inv-staff-4', passwordHash: hashPassword('InvStaff4#04'), roleScopes: [{ role: 'store_kitchen', storeId: 'wanxiu' }] },
    ];

    // 可控异步微信上游 fetch（允许精确模拟并发与上游期间状态变更）
    let onUpstreamCalled = null;
    const delayedFetch = async url => {
      const parsed = new URL(url);
      const code = parsed.searchParams.get('js_code');
      if (typeof onUpstreamCalled === 'function') {
        await onUpstreamCalled(code);
      } else {
        await new Promise(r => setTimeout(r, 25));
      }
      if (code === 'fail-upstream') {
        return { ok: true, async json() { return { errcode: 40029, errmsg: 'invalid code' }; } };
      }
      return {
        ok: true,
        async json() {
          return { openid: `oReal_${code}`, session_key: 'sk_secret_never_leak' };
        },
      };
    };

    const { call, advanceMs } = await startTestServer(t, {
      initial: '2026-12-30T02:00:00.000Z',
      storageBackend: backend,
      sqlitePath,
      wechatFetch: delayedFetch,
      env: {
        ...TEST_DEMO_ENV, DEMO_MODE: '1',
        WECHAT_APPID: 'wx_p105_app',
        WECHAT_APPSECRET: 'wx_p105_secret',
        AUTH_USERS_JSON: JSON.stringify(personalUsers),
      },
    });

    const admin = (await call('/api/auth/login', { username: 'inv-admin', password: 'InvAdmin#01' })).data;
    const s1 = (await call('/api/auth/login', { username: 'inv-staff-1', password: 'InvStaff1#01' })).data;
    const s2 = (await call('/api/auth/login', { username: 'inv-staff-2', password: 'InvStaff2#02' })).data;
    const s3 = (await call('/api/auth/login', { username: 'inv-staff-3', password: 'InvStaff3#03' })).data;
    const s4 = (await call('/api/auth/login', { username: 'inv-staff-4', password: 'InvStaff4#04' })).data;

    // 1) 并发使用同一张无指定目标的一次性邀请：最多 1 次成功，另 1 次 409 INVITE_ALREADY_USED
    const invRace = await call('/api/hq/wechat/invites', { expiresInSeconds: 300 }, bearer(admin.token));
    assert.equal(invRace.status, 201);
    let releaseRace;
    const raceBarrier = new Promise(resolve => { releaseRace = resolve; });
    let arrived = 0;
    onUpstreamCalled = async () => {
      arrived += 1;
      if (arrived === 2) releaseRace();
      await raceBarrier;
    };
    const [r1, r2] = await Promise.all([
      call('/api/auth/wechat/bind-staff', { inviteToken: invRace.data.inviteToken, code: 'wx-s1' }, bearer(s1.token)),
      call('/api/auth/wechat/bind-staff', { inviteToken: invRace.data.inviteToken, code: 'wx-s2' }, bearer(s2.token)),
    ]);
    onUpstreamCalled = null;
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409], `${backend}: 并发绑定必须仅 1 成功 1 冲突`);
    const conflictResp = r1.status === 409 ? r1 : r2;
    assert.equal(conflictResp.data.code, 'INVITE_ALREADY_USED');
    const winnerCode = r1.status === 200 ? 'wx-s1' : 'wx-s2';

    // 2) 绑定失败（微信已绑定他人或上游失败）绝不错误消耗邀请
    const invReuse = await call('/api/hq/wechat/invites', { expiresInSeconds: 300 }, bearer(admin.token));
    assert.equal(invReuse.status, 201);
    // 尝试用已被占用的 openid 绑定 s3 -> 409 IDENTITY_ALREADY_BOUND
    const dupOpenid = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invReuse.data.inviteToken,
      code: winnerCode,
    }, bearer(s3.token));
    assert.equal(dupOpenid.status, 409);
    assert.equal(dupOpenid.data.code, 'IDENTITY_ALREADY_BOUND');
    // 上游返回错误 -> 401 WECHAT_CODE_INVALID
    const upstreamFail = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invReuse.data.inviteToken,
      code: 'fail-upstream',
    }, bearer(s3.token));
    assert.equal(upstreamFail.status, 401);
    // 同一邀请仍未被消耗，换有效新微信 code 绑定成功！
    const bindAfterFail = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invReuse.data.inviteToken,
      code: 'wx-s3-fresh',
    }, bearer(s3.token));
    assert.equal(bindAfterFail.status, 200);

    // 3) 异步上游期间邀请过期 -> 以最终提交时间判定 409 INVITE_EXPIRED
    const invExp = await call('/api/hq/wechat/invites', { targetUserId: 'usr-inv-s4', expiresInSeconds: 60 }, bearer(admin.token));
    assert.equal(invExp.status, 201);
    onUpstreamCalled = async () => { advanceMs(65 * 1000); };
    const expDuringCall = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invExp.data.inviteToken,
      code: 'wx-s4-exp',
    }, bearer(s4.token));
    onUpstreamCalled = null;
    assert.equal(expDuringCall.status, 409, `${backend}: 上游期间过期必须按最终提交时间拒绝对`);
    assert.equal(expDuringCall.data.code, 'INVITE_EXPIRED');

    // 4) 异步上游期间会话被撤销 -> 401 SESSION_REVOKED，且邀请不被消耗
    const invSessRev = await call('/api/hq/wechat/invites', { targetUserId: 'usr-inv-s4', expiresInSeconds: 300 }, bearer(admin.token));
    assert.equal(invSessRev.status, 201);
    onUpstreamCalled = async () => {
      await call('/api/hq/sessions/revoke', { userId: 'usr-inv-s4', reason: 'mid_flight_revoke' }, bearer(admin.token));
    };
    const sessRevRes = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invSessRev.data.inviteToken,
      code: 'wx-s4-sessrev',
    }, bearer(s4.token));
    onUpstreamCalled = null;
    assert.equal(sessRevRes.status, 401, `${backend}: 上游期间会话被撤销必须拒绝提交`);
    assert.equal(sessRevRes.data.code, 'SESSION_REVOKED');

    // 重新登录 s4，上游期间角色权限被撤销 -> 403 PERMISSION_DENIED
    const s4Fresh = (await call('/api/auth/login', { username: 'inv-staff-4', password: 'InvStaff4#04' })).data;
    onUpstreamCalled = async () => {
      await call('/api/hq/users/usr-inv-s4/roles/revoke', { role: 'store_kitchen', storeId: 'wanxiu' }, bearer(admin.token));
    };
    const roleRevRes = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invSessRev.data.inviteToken,
      code: 'wx-s4-rolerev',
    }, bearer(s4Fresh.token));
    onUpstreamCalled = null;
    assert.equal(roleRevRes.status, 403, `${backend}: 上游期间权限被撤销必须拒绝提交`);
    assert.equal(roleRevRes.data.code, 'PERMISSION_DENIED');

    // 恢复角色后，上游期间账号被停用 -> 403 USER_DISABLED
    await call('/api/hq/users/usr-inv-s4/roles/grant', { role: 'store_kitchen', storeId: 'wanxiu' }, bearer(admin.token));
    onUpstreamCalled = async () => {
      await call('/api/hq/users/usr-inv-s4/disable', { reason: 'mid_flight_disable' }, bearer(admin.token));
    };
    const disableRes = await call('/api/auth/wechat/bind-staff', {
      inviteToken: invSessRev.data.inviteToken,
      code: 'wx-s4-disabled',
    }, bearer(s4Fresh.token));
    onUpstreamCalled = null;
    assert.ok([401, 403].includes(disableRes.status), `${backend}: 上游期间账号停用必须拒绝提交`);
  }
});

// ============================================================================
// 7. P1-06: 组合限速（账号/可信来源防伪造头/入口/全局/微信限速/上游预算与超时/容量保护）
// ============================================================================
test('PR19 P1-06 登录组合限速：多账号来源限速且忽略伪造 XFF、入口与全局限速、微信限速/上游预算/超时与容量保护', async t => {
  // 1) 多账号同源撞库 -> 触发 source 维度 429，且伪造 X-Forwarded-For 无效，到期后正常恢复
  {
    const { call, advanceMs, server } = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath: join(makeTempDir(t, 'xunwei-p1-06-src-'), 'rl.sqlite'),
      env: {
        ...TEST_DEMO_ENV, DEMO_MODE: '1',
        AUTH_LOGIN_MAX_ATTEMPTS: '10',
        AUTH_SOURCE_MAX_ATTEMPTS: '4',
        AUTH_SOURCE_WINDOW_SECONDS: '300',
        AUTH_SOURCE_LOCK_SECONDS: '120',
        AUTH_ENTRY_MAX_ATTEMPTS: '20',
        AUTH_GLOBAL_MAX_ATTEMPTS: '50',
        AUTH_RATE_LIMIT_MAX_RECORDS: '12',
      },
    });

    // 4 个不同用户名依次失败，且每次伪造不同的 X-Forwarded-For（默认未信任代理，必须被忽略）
    for (let i = 1; i <= 3; i++) {
      const r = await call('/api/auth/hq/login', { username: `spray-user-${i}`, password: 'wrong' }, {
        'x-forwarded-for': `203.0.113.${i}`,
      });
      assert.equal(r.status, 401);
    }
    const locked = await call('/api/auth/hq/login', { username: 'spray-user-4', password: 'wrong' }, {
      'x-forwarded-for': '203.0.113.99',
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.code, 'LOGIN_RATE_LIMITED');
    assert.equal(locked.data.dimension, 'source');

    // 锁定期内正常账号即使换伪造 X-Forwarded-For 仍受来源锁定保护
    const blockedGood = await call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    }, { 'x-forwarded-for': '198.51.100.77' });
    assert.equal(blockedGood.status, 429);

    // 锁定期满后正常用户恢复登录
    advanceMs(125 * 1000);
    const recovered = await call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(recovered.status, 200);

    // 容量保护：持续写入超过 AUTH_RATE_LIMIT_MAX_RECORDS=12 的随机用户名，记录总数有界不膨胀
    advanceMs(400 * 1000);
    for (let i = 0; i < 25; i++) {
      advanceMs(130 * 1000);
      await call('/api/auth/hq/login', { username: `flood-u-${i}`, password: 'wrong' });
    }
    assert.ok(server.auth.inspectRateLimitCount() <= 16, `限速表记录数应受容量上限保护，实际: ${server.auth.inspectRateLimitCount()}`);
  }

  // 2) 入口维度（entry）与系统全局维度（global）限速
  {
    const { call } = await startTestServer(t, {
      env: {
        ...TEST_DEMO_ENV, DEMO_MODE: '1',
        AUTH_LOGIN_MAX_ATTEMPTS: '10',
        AUTH_SOURCE_MAX_ATTEMPTS: '20',
        AUTH_ENTRY_MAX_ATTEMPTS: '2',
        AUTH_ENTRY_LOCK_SECONDS: '60',
        AUTH_GLOBAL_MAX_ATTEMPTS: '3',
        AUTH_GLOBAL_LOCK_SECONDS: '60',
      },
    });
    assert.equal((await call('/api/auth/hq/login', { username: 'e-u1', password: 'bad' })).status, 401);
    const entryLock = await call('/api/auth/hq/login', { username: 'e-u2', password: 'bad' });
    assert.equal(entryLock.status, 429);
    assert.equal(entryLock.data.dimension, 'entry');

    // 换用另一个登录入口 /api/auth/store/login 触发全局维度（第 3 次失败达到 AUTH_GLOBAL_MAX_ATTEMPTS=3）
    const globalLock = await call('/api/auth/store/login', { storeId: 'longxu', username: 'e-u3', password: 'bad' });
    assert.equal(globalLock.status, 429);
    assert.equal(globalLock.data.dimension, 'global');
  }

  // 3) 微信入口限速、上游调用预算超限 429 与上游超时 504
  {
    let mode = 'ok';
    const slowOrOkFetch = async (url, opts) => {
      if (mode === 'hang') {
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        });
      }
      const code = new URL(url).searchParams.get('js_code');
      return { ok: true, async json() { return { openid: `wx_rl_${code}`, session_key: 'sk' }; } };
    };

    const { call, advanceMs } = await startTestServer(t, {
      wechatFetch: slowOrOkFetch,
      env: {
        WECHAT_APPID: 'wx_rl_app',
        WECHAT_APPSECRET: 'wx_rl_sec',
        WECHAT_SOURCE_MAX_REQUESTS: '10',
        WECHAT_UPSTREAM_MAX_CALLS: '2',
        WECHAT_UPSTREAM_WINDOW_SECONDS: '60',
        WECHAT_UPSTREAM_LOCK_SECONDS: '60',
        WECHAT_UPSTREAM_TIMEOUT_MS: '60',
      },
    });

    // 超时保护：上游挂起 > 60ms -> 504 WECHAT_UPSTREAM_TIMEOUT
    mode = 'hang';
    const timeoutRes = await call('/api/auth/wechat/login', { code: 'hang-code-1' });
    assert.equal(timeoutRes.status, 504);
    assert.equal(timeoutRes.data.code, 'WECHAT_UPSTREAM_TIMEOUT');

    // 上游调用预算：再成功 1 次（累计 2 次）后，第 3 次触发 429 WECHAT_UPSTREAM_BUDGET_EXCEEDED
    mode = 'ok';
    assert.equal((await call('/api/auth/wechat/login', { code: 'ok-code-2' })).status, 200);
    const budgetLock = await call('/api/auth/wechat/login', { code: 'ok-code-3' });
    assert.equal(budgetLock.status, 429);
    assert.equal(budgetLock.data.code, 'WECHAT_UPSTREAM_BUDGET_EXCEEDED');

    // 预算窗口/锁定期满后恢复
    advanceMs(65 * 1000);
    assert.equal((await call('/api/auth/wechat/login', { code: 'ok-code-4' })).status, 200);
  }
});

// ============================================================================
// 8. P1-07: 顾客与员工身份类型持续会话权限约束 + 模拟微信会话非演示环境失效
// ============================================================================
test('PR19 P1-07 顾客与员工身份持续约束：禁止跨类型授权、篡改角色/类型均不令微信顾客会话获员工权、模拟微信会话非 DEMO 失效', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-07-');
  const sqlitePath = join(dir, 'p1-07.sqlite');
  const personalUsers = [
    { id: 'usr-p7-admin', username: 'p7-admin', passwordHash: hashPassword('P7Admin#01'), roles: ['hq_admin'] },
    { id: 'usr-p7-sec', username: 'p7-sec', passwordHash: hashPassword('P7Sec#02'), roles: ['hq_security'] },
  ];
  const demoEnv = { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  const srv1 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, env: demoEnv });
  const admin = (await srv1.call('/api/auth/login', { username: 'p7-admin', password: 'P7Admin#01' })).data;
  const sec = (await srv1.call('/api/auth/login', { username: 'p7-sec', password: 'P7Sec#02' })).data;

  // 微信模拟顾客登录
  const wxCust = await srv1.call('/api/auth/wechat/login', { code: 'p7-cust-code' });
  assert.equal(wxCust.status, 200);
  assert.equal(wxCust.data.simulated, true);
  const custId = wxCust.data.userId;

  // 1) API 层面严禁给顾客账号授予任何员工角色（hq_ops / hq_finance / store_manager）
  const grantOpsToCust = await srv1.call(`/api/hq/users/${encodeURIComponent(custId)}/roles/grant`, { role: 'hq_ops' }, bearer(admin.token));
  assert.equal(grantOpsToCust.status, 400);
  assert.equal(grantOpsToCust.data.code, 'ROLE_USER_TYPE_MISMATCH');

  const grantFinToCust = await srv1.call(`/api/hq/users/${encodeURIComponent(custId)}/roles/grant`, { role: 'hq_finance' }, bearer(sec.token));
  assert.equal(grantFinToCust.status, 400);
  assert.equal(grantFinToCust.data.code, 'ROLE_USER_TYPE_MISMATCH');

  // 创建用户时也不允许 userType=customer 搭配员工角色
  const badCreate = await srv1.call('/api/hq/users', {
    username: 'bad-mix-type',
    password: 'BadMixPass#01',
    userType: 'customer',
    roles: ['hq_ops'],
  }, bearer(admin.token));
  assert.equal(badCreate.status, 400);
  assert.equal(badCreate.data.code, 'ROLE_USER_TYPE_MISMATCH');

  // 2) 模拟极端场景：绕过 API 直接在 SQLite 表给顾客强行写入 hq_finance 角色
  const db = srv1.server.sqliteService.db;
  db.run(
    `INSERT INTO user_role_scopes (id, user_id, role_id, organization_id, store_id, status, granted_by, granted_at, revoked_at)
     VALUES ('tamper-scope-1', ?, 'role:hq_finance', 'org-xunwei', NULL, 'active', NULL, '2026-12-30T02:00:00.000Z', NULL)`,
    [custId]
  );

  // 既有微信顾客会话持续受限：仅保留 customer 权限，绝不获得 hq_finance 或任何员工权限！
  const meAfterTamper = await srv1.call('/api/auth/me', undefined, bearer(wxCust.data.token));
  assert.equal(meAfterTamper.status, 200);
  assert.deepEqual(meAfterTamper.data.roles, ['customer']);
  assert.equal((await srv1.call('/api/hq', undefined, bearer(wxCust.data.token))).status, 403);
  assert.equal((await srv1.call('/api/hq/settle', { date: '2026-12-30' }, bearer(wxCust.data.token))).status, 403);

  // 3) 即使将 DB 中 users.user_type 强行改为 'staff'，既有微信顾客会话立刻失效，绝不自动升级为员工会话
  db.run("UPDATE users SET user_type = 'staff' WHERE id = ?", [custId]);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(wxCust.data.token))).status, 401);
  assert.equal((await srv1.call('/api/hq/settle', { date: '2026-12-30' }, bearer(wxCust.data.token))).status, 403);

  // 恢复另一名正常模拟微信顾客，验证重启到非 DEMO/生产环境后模拟微信会话立即失效
  const wxCust2 = await srv1.call('/api/auth/wechat/login', { code: 'p7-mock-sess-code' });
  assert.equal(wxCust2.status, 200);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(wxCust2.data.token))).status, 200);
  await srv1.close();

  const srvProd = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    env: { NODE_ENV: 'production', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
  });
  assert.equal((await srvProd.call('/api/auth/me', undefined, bearer(wxCust2.data.token))).status, 401, '模拟微信会话在非演示环境必须立即失效');
  assert.equal((await srvProd.call('/api/orders', undefined, bearer(wxCust2.data.token))).status, 401);
});

// ============================================================================
// 9. P1-08: SQLite 安全状态纳入批次D恢复保护 + 历史恢复后会话与未消费邀请强制失效
// ============================================================================
test('PR19 P1-08 SQLite 安全状态恢复保护：安全变更推进切流指纹、拒绝过时副本无提示恢复、授权恢复后会话与未消费邀请全部失效', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-08-');
  const sqlitePath = join(dir, 'p1-08.sqlite');
  const backupDir = join(dir, 'backups');
  const personalUsers = [
    { id: 'usr-p8-admin', username: 'p8-admin', passwordHash: hashPassword('P8Admin#01'), roles: ['hq_admin'] },
    { id: 'usr-p8-staff', username: 'p8-staff', passwordHash: hashPassword('P8Staff#02'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  const srv1 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, env });
  const adminLogin = (await srv1.call('/api/auth/login', { username: 'p8-admin', password: 'P8Admin#01' })).data;
  const staffLogin = (await srv1.call('/api/auth/login', { username: 'p8-staff', password: 'P8Staff#02' })).data;

  // 创建一张未消费邀请并保留活跃会话，此时先拍一份 T1 热备快照
  const inviteBeforeBackup = await srv1.call('/api/hq/wechat/invites', {
    targetUserId: 'usr-p8-staff',
    expiresInSeconds: 1800,
  }, bearer(adminLogin.token));
  assert.equal(inviteBeforeBackup.status, 201);

  const countBeforeBackup = JSON.parse(
    srv1.server.sqliteService.db.get("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'").metadata_json
  ).businessWriteCount;
  assert.ok(countBeforeBackup >= 1, '安全治理写操作（签发邀请）应纳入 businessWriteCount');

  await srv1.close();
  const snapT1 = runSqliteBackup({ source: sqlitePath, backupDir, now: new Date('2026-12-30T02:05:00.000Z') });
  assert.equal(snapT1.ok, true);

  // 重启后执行关键安全变更：撤销员工角色 + 停用员工账号 + 撤销会话
  const srv2 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, env });
  const disableRes = await srv2.call('/api/hq/users/usr-p8-staff/disable', { reason: 'compromised' }, bearer(adminLogin.token));
  assert.equal(disableRes.status, 200);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(staffLogin.token))).status, 401);

  const countAfterDisable = JSON.parse(
    srv2.server.sqliteService.db.get("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'").metadata_json
  ).businessWriteCount;
  assert.ok(countAfterDisable > countBeforeBackup, '停用账号必须推进 SQLite 恢复保护写入计数');
  await srv2.close();

  // 1) 静默替换回 T1 过时副本（试图复活已停用账号与已撤销会话）-> 服务启动必须拒绝 ERR_SQLITE_STATE_REGRESSION！
  const liveCopyPath = join(dir, 'live-before-tamper.sqlite');
  copyFileSync(sqlitePath, liveCopyPath);
  copyFileSync(snapT1.backupPath, sqlitePath);
  assert.throws(
    () => createDemoServer({ storageBackend: 'sqlite', sqlitePath, env }),
    err => err.code === 'ERR_SQLITE_STATE_REGRESSION',
    '安全状态变更后不得无提示接受过时副本'
  );
  // 还原现场
  copyFileSync(liveCopyPath, sqlitePath);

  // 2) 未带 --sync-manifest 的恢复同样不能绕过启动防回退校验（给出 manifestWarning 且启动仍被拒）
  const restoreNoSync = runSqliteRestore({
    from: snapT1.backupPath,
    target: sqlitePath,
    backupDir,
    syncManifest: false,
    now: new Date('2026-12-30T02:10:00.000Z'),
  });
  assert.equal(restoreNoSync.ok, true);
  assert.ok(restoreNoSync.manifestWarning);
  assert.throws(
    () => createDemoServer({ storageBackend: 'sqlite', sqlitePath, env }),
    err => err.code === 'ERR_SQLITE_STATE_REGRESSION'
  );

  // 3) 显式授权 --sync-manifest 正式历史恢复：即使恢复到 T1（当时员工会话活跃、邀请未消费），
  //    恢复过程必须将既有活跃会话与未消费邀请全部置为 revoked，绝不让已撤销会话重新有效！
  const restoreSynced = runSqliteRestore({
    from: snapT1.backupPath,
    target: sqlitePath,
    backupDir,
    syncManifest: true,
    now: new Date('2026-12-30T02:15:00.000Z'),
  });
  assert.equal(restoreSynced.ok, true);
  assert.equal(restoreSynced.manifestSynced, true);
  assert.ok(restoreSynced.securityInvalidation.invalidatedSessionsCount >= 2);
  assert.ok(restoreSynced.securityInvalidation.invalidatedInvitesCount >= 1);

  const srv3 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, env });
  // 恢复前签发的所有旧会话（含 staffLogin 与 adminLogin）全部失效 401
  assert.equal((await srv3.call('/api/auth/me', undefined, bearer(staffLogin.token))).status, 401, '历史恢复绝不得让已撤销/历史会话复活');
  assert.equal((await srv3.call('/api/auth/me', undefined, bearer(adminLogin.token))).status, 401);

  // 恢复前签发但未消费的邀请已被失效，即使重新登录也不可再使用
  const staffRelogin = (await srv3.call('/api/auth/login', { username: 'p8-staff', password: 'P8Staff#02' })).data;
  assert.ok(staffRelogin.token);
  const useOldInvite = await srv3.call('/api/auth/wechat/bind-staff', {
    inviteToken: inviteBeforeBackup.data.inviteToken,
    code: 'p8-rebind-attempt',
  }, bearer(staffRelogin.token));
  assert.equal(useOldInvite.status, 409, '历史恢复后未消费邀请必须失效');
  assert.equal(useOldInvite.data.code, 'INVITE_ALREADY_USED');
});

// ============================================================================
// 10. P1-09: SQLite 会话创建/登出/撤销与安全审计同事务 + 审计故障时行为与补偿验证
// ============================================================================
test('PR19 P1-09 安全审计事务一致性：审计故障回滚登录与建用户（零未审计成功），登出与紧急撤销仍生效并落可靠补偿可重放', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-09-');
  const sqlitePath = join(dir, 'p1-09.sqlite');
  const auditLogPath = join(dir, 'p1-09-audit.log');
  const personalUsers = [
    { id: 'usr-p9-admin', username: 'p9-admin', passwordHash: hashPassword('P9Admin#01'), roles: ['hq_admin'] },
    { id: 'usr-p9-staff1', username: 'p9-staff-1', passwordHash: hashPassword('P9Staff1#02'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-p9-staff2', username: 'p9-staff-2', passwordHash: hashPassword('P9Staff2#03'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
  ];
  const { call, server } = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
  });

  // 正常态先登录 admin 与两名员工
  const admin = (await call('/api/auth/login', { username: 'p9-admin', password: 'P9Admin#01' })).data;
  const s1 = (await call('/api/auth/login', { username: 'p9-staff-1', password: 'P9Staff1#02' })).data;
  const s2 = (await call('/api/auth/login', { username: 'p9-staff-2', password: 'P9Staff2#03' })).data;
  assert.ok(admin.token && s1.token && s2.token);

  const db = server.sqliteService.db;
  const activeBeforeFault = server.auth.sessionCount();
  assert.equal(activeBeforeFault, 3);

  // 注入模拟 SQLite 审计表写入故障触发器
  db.exec(`
    CREATE TRIGGER trg_test_fail_audit_insert
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'simulated_audit_storage_fault');
    END;
  `);

  // 1) 审计故障期间：新密码登录与微信登录均必须失败回滚（500），绝不签发未审计会话！
  const failedLogin = await call('/api/auth/login', { username: 'p9-staff-1', password: 'P9Staff1#02' });
  assert.equal(failedLogin.status, 500);
  assert.equal(failedLogin.data.code, 'AUDIT_WRITE_FAILED');

  const failedWxLogin = await call('/api/auth/wechat/login', { code: 'p9-wx-during-fault' });
  assert.equal(failedWxLogin.status, 500);
  assert.equal(failedWxLogin.data.code, 'AUDIT_WRITE_FAILED');

  // 创建用户同样必须回滚，不得留下未审计用户
  const failedCreate = await call('/api/hq/users', {
    username: 'unaudited-user',
    password: 'Unaudited#2026',
    roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }],
  }, bearer(admin.token));
  assert.equal(failedCreate.status, 500);
  assert.equal(failedCreate.data.code, 'AUDIT_WRITE_FAILED');
  assert.equal(db.get("SELECT id FROM users WHERE username = 'unaudited-user'"), null);
  assert.equal(server.auth.sessionCount(), 3, '审计故障下登录回滚，活跃会话数不得增加');

  // 1.5) 审计故障期间：登录失败的限速计数仍必须原子落库并留补偿记录
  const badAttempt = await call('/api/auth/login', { username: 'p9-staff-1', password: 'wrong-password' });
  assert.equal(badAttempt.status, 401);
  assert.ok(server.auth.inspectRateLimitCount() >= 1, '审计故障期间登录失败限速状态仍须持久记录');
  assert.ok(server.auth.getPendingAuditCompensations().some(c => c.action === 'auth.login.failure'));

  // 2) 审计故障期间：主动登出仍必须立即撤销会话（不因审计故障保留旧会话），且留可靠补偿记录
  const logoutRes = await call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(logoutRes.status, 200);
  assert.equal(logoutRes.data.ok, true);
  assert.equal(logoutRes.data.auditRecorded, false);
  assert.ok(logoutRes.data.auditCompensationId);
  assert.equal((await call('/api/auth/me', undefined, bearer(s1.token))).status, 401, '审计故障时登出仍必须令旧会话失效');

  // 3) 审计故障期间：管理员紧急撤销会话仍必须立即生效，且留可靠补偿记录
  const emergencyRevoke = await call('/api/hq/sessions/revoke', { userId: 'usr-p9-staff2', reason: 'emergency_during_fault' }, bearer(admin.token));
  assert.equal(emergencyRevoke.status, 200);
  assert.equal(emergencyRevoke.data.revokedCount, 1);
  assert.equal(emergencyRevoke.data.auditRecorded, false);
  assert.ok(emergencyRevoke.data.auditCompensationId);
  assert.equal((await call('/api/auth/me', undefined, bearer(s2.token))).status, 401, '审计故障时紧急撤销仍必须令旧会话失效');

  // 校验补偿记录已持久落盘且内存待补队列可查
  const pending = server.auth.getPendingAuditCompensations();
  assert.ok(pending.some(c => c.action === 'auth.logout'));
  assert.ok(pending.some(c => c.action === 'auth.session.revoke'));
  const compPath = `${auditLogPath}.compensation.jsonl`;
  assert.equal(existsSync(compPath), true);
  const compLines = readFileSync(compPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(compLines.some(c => c.action === 'auth.logout'));
  assert.ok(compLines.some(c => c.action === 'auth.session.revoke'));

  // 4) 模拟审计存储恢复后，补偿队列可重放补录进 SQLite audit_logs
  db.exec('DROP TRIGGER trg_test_fail_audit_insert;');
  const flushed = server.auth.flushAuditCompensations();
  assert.ok(flushed.flushed >= 2);
  assert.equal(flushed.remaining, 0);
  const dbLogs = server.sqliteService.listAuditLogs({ limit: 50 });
  assert.ok(dbLogs.some(l => l.action === 'auth.logout'));
  assert.ok(dbLogs.some(l => l.action === 'auth.session.revoke' && l.targetId === 'usr-p9-staff2'));
});
