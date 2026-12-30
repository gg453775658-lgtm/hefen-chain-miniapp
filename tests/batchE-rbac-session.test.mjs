import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import {
  hashPassword,
  isScryptHash,
  sha256Hex,
  verifyPassword,
} from '../server/auth.mjs';
import {
  FINANCIAL_PERMISSIONS,
  ROLE_PERMISSION_MATRIX,
  evaluateAuthorization,
} from '../server/rbac.mjs';

function makeTempDir(t, prefix = 'xunwei-batchE-') {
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

test('XW-502 scrypt 密码哈希校验：参数编码入串、不含明文、防篡改且 AUTH_USERS_JSON 拒绝明文与重复', t => {
  const plain = 'Xunwei#Prod2026!';
  const hash1 = hashPassword(plain);
  const hash2 = hashPassword(plain);

  assert.equal(isScryptHash(hash1), true);
  assert.notEqual(hash1, hash2, '随机盐应使同密码产生不同哈希');
  assert.ok(!hash1.includes(plain), '哈希串绝不得包含明文');
  assert.match(hash1, /^scrypt\$N=\d+\$r=\d+\$p=\d+\$[0-9a-f]+\$[0-9a-f]+$/);
  assert.equal(verifyPassword(plain, hash1), true);
  assert.equal(verifyPassword('wrong-password', hash1), false);
  assert.equal(verifyPassword(plain, hash1.slice(0, -2) + '00'), false);
  assert.equal(verifyPassword(plain, 'plain-not-a-hash'), false);

  // hq_admin 角色权限矩阵默认不含任何资金权限
  for (const fp of FINANCIAL_PERMISSIONS) {
    assert.equal(
      ROLE_PERMISSION_MATRIX.hq_admin.includes(fp),
      false,
      `hq_admin 不得默认包含资金权限 ${fp}`
    );
  }
  assert.equal(ROLE_PERMISSION_MATRIX.hq_finance.includes('hq:settle'), true);
  assert.equal(ROLE_PERMISSION_MATRIX.hq_finance.includes('procurement:pay'), true);
  assert.equal(ROLE_PERMISSION_MATRIX.hq_finance.includes('orders:refund'), true);

  // 未知角色/未知权限默认拒绝
  const unknownRoleDecision = evaluateAuthorization(
    { authenticated: true, userId: 'u1', roles: ['super_god'], roleScopes: [{ role: 'super_god', scopeLevel: 'organization', organizationId: 'org-default', storeId: null }] },
    'hq:read'
  );
  assert.equal(unknownRoleDecision.allowed, false);
  assert.equal(unknownRoleDecision.code, 'PERMISSION_DENIED');

  const unknownPermDecision = evaluateAuthorization(
    { authenticated: true, userId: 'u1', roles: ['hq_admin'], roleScopes: [{ role: 'hq_admin', scopeLevel: 'organization', organizationId: 'org-default', storeId: null }] },
    'nonexistent:perm'
  );
  assert.equal(unknownPermDecision.allowed, false);
  assert.equal(unknownPermDecision.code, 'PERMISSION_DENIED');

  // AUTH_USERS_JSON 拒绝明文 password 字段
  assert.throws(() => createDemoServer({
    db: null,
    env: {
      AUTH_USERS_JSON: JSON.stringify([{ username: 'bad-plain', password: 'plaintext-password', roles: ['hq_admin'] }]),
    },
  }), /明文密码/);

  // AUTH_USERS_JSON 拒绝重复用户名
  assert.throws(() => createDemoServer({
    db: null,
    env: {
      AUTH_USERS_JSON: JSON.stringify([
        { username: 'dup-user', passwordHash: hashPassword('PassOne1234!'), roles: ['hq_admin'] },
        { username: 'DUP-USER', passwordHash: hashPassword('PassTwo1234!'), roles: ['auditor'] },
      ]),
    },
  }), /重复用户名/);

  // AUTH_USERS_JSON 拒绝不同个人账号复用相同密码哈希
  const sharedHash = hashPassword('SharedHashPass123!');
  assert.throws(() => createDemoServer({
    db: null,
    env: {
      AUTH_USERS_JSON: JSON.stringify([
        { username: 'user-a', passwordHash: sharedHash, roles: ['hq_admin'] },
        { username: 'user-b', passwordHash: sharedHash, roles: ['auditor'] },
      ]),
    },
  }), /相同密码哈希/);
});

test('XW-502 RBAC 职责分离与默认拒绝：hq_admin 无资金权、hq_finance 可结算/退款/采购付款、门店三角色拆分、跨店隔离、auditor 只读', async t => {
  const dir = makeTempDir(t);
  const auditPath = join(dir, 'rbac-audit.log');
  const personalUsers = [
    { id: 'usr-admin', username: 'alice-admin', passwordHash: hashPassword('AdminPass#01'), roles: ['hq_admin'] },
    { id: 'usr-fin', username: 'bob-finance', passwordHash: hashPassword('FinancePass#02'), roles: ['hq_finance'] },
    { id: 'usr-sup', username: 'carol-supply', passwordHash: hashPassword('SupplyPass#03'), roles: ['hq_supply'] },
    { id: 'usr-ops', username: 'dave-ops', passwordHash: hashPassword('OpsPass#04'), roles: ['hq_ops'] },
    { id: 'usr-aud', username: 'eve-auditor', passwordHash: hashPassword('AuditPass#05'), roles: ['auditor'] },
    { id: 'usr-lx-mgr', username: 'lx-mgr', passwordHash: hashPassword('LxMgrPass#06'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-wx-mgr', username: 'wx-mgr', passwordHash: hashPassword('WxMgrPass#07'), roleScopes: [{ role: 'store_manager', storeId: 'wanxiu' }] },
    { id: 'usr-lx-cash', username: 'lx-cashier', passwordHash: hashPassword('LxCashPass#08'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
    { id: 'usr-lx-kit', username: 'lx-kitchen', passwordHash: hashPassword('LxKitPass#09'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
  ];

  const { call } = await startTestServer(t, {
    initial: '2026-12-30T02:00:00.000Z',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    auditLogPath: auditPath,
  });

  const loginPersonal = async (username, password, extra = {}) => {
    const res = await call('/api/auth/login', { username, password, ...extra });
    assert.equal(res.status, 200, `登录 ${username} 应成功: ${JSON.stringify(res.data)}`);
    return { token: res.data.token, data: res.data, headers: bearer(res.data.token) };
  };

  const admin = await loginPersonal('alice-admin', 'AdminPass#01');
  const finance = await loginPersonal('bob-finance', 'FinancePass#02');
  const supply = await loginPersonal('carol-supply', 'SupplyPass#03');
  const ops = await loginPersonal('dave-ops', 'OpsPass#04');
  const auditor = await loginPersonal('eve-auditor', 'AuditPass#05');
  const lxMgr = await loginPersonal('lx-mgr', 'LxMgrPass#06', { role: 'store', storeId: 'longxu' });
  const wxMgr = await loginPersonal('wx-mgr', 'WxMgrPass#07', { role: 'store', storeId: 'wanxiu' });
  const lxCash = await loginPersonal('lx-cashier', 'LxCashPass#08', { role: 'store', storeId: 'longxu' });
  const lxKit = await loginPersonal('lx-kitchen', 'LxKitPass#09', { role: 'store', storeId: 'longxu' });

  // 演示账号保留 demo:true 标记，个人账号 demo:false
  assert.equal(admin.data.demo, false);
  const demoHq = await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass });
  assert.equal(demoHq.status, 200);
  assert.equal(demoHq.data.demo, true);

  // 1) 龙圩店长建一笔采购单，供应链批准
  const poRes = await call('/api/procurement', {
    requestId: 'rbac-mat-po-01',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, lxMgr.headers);
  assert.equal(poRes.status, 200);
  const poId = poRes.data.id;

  // hq_admin 与 hq_finance 无采购审批权 -> 403 PERMISSION_DENIED
  const adminApprove = await call(`/api/supply/orders/${poId}/approval`, { action: 'approve' }, admin.headers);
  assert.equal(adminApprove.status, 403);
  assert.equal(adminApprove.data.code, 'PERMISSION_DENIED');
  const finApprove = await call(`/api/supply/orders/${poId}/approval`, { action: 'approve' }, finance.headers);
  assert.equal(finApprove.status, 403);
  // hq_supply 批准成功
  assert.equal((await call(`/api/supply/orders/${poId}/approval`, { action: 'approve' }, supply.headers)).status, 200);

  // 2) hq_admin 默认无资金权：采购付款、T+1 结算、订单退款全部 403 PERMISSION_DENIED
  const adminPoPay = await call(`/api/supply/orders/${poId}/pay`, { action: 'wallet' }, admin.headers);
  assert.equal(adminPoPay.status, 403);
  assert.equal(adminPoPay.data.code, 'PERMISSION_DENIED');

  const adminSettle = await call('/api/hq/settle', { date: '2026-12-30' }, admin.headers);
  assert.equal(adminSettle.status, 403);
  assert.equal(adminSettle.data.code, 'PERMISSION_DENIED');

  // 创建一笔龙圩 POS 订单并由收银员收款
  const posOrd = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pos-lx-mat-01',
    requestId: 'rbac-mat-ord-01',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxCash.headers);
  assert.equal(posOrd.status, 200);
  assert.equal((await call(`/api/orders/${posOrd.data.id}/pay`, {}, lxCash.headers)).status, 200);

  // hq_admin 退款被拒，hq_ops 退款被拒，hq_supply 退款被拒
  assert.equal((await call(`/api/orders/${posOrd.data.id}/refund`, {}, admin.headers)).status, 403);
  assert.equal((await call(`/api/orders/${posOrd.data.id}/refund`, {}, ops.headers)).status, 403);
  assert.equal((await call(`/api/orders/${posOrd.data.id}/refund`, {}, supply.headers)).status, 403);

  // hq_finance 可执行资金操作：采购付款、T+1 结算、订单退款全部 200！
  const finPoPay = await call(`/api/supply/orders/${poId}/pay`, { action: 'wallet' }, finance.headers);
  assert.equal(finPoPay.status, 200);
  assert.equal(finPoPay.data.paymentStatus, 'paid');

  const finSettle = await call('/api/hq/settle', { date: '2026-12-30' }, finance.headers);
  assert.equal(finSettle.status, 200);
  assert.ok(Array.isArray(finSettle.data.batches));

  const finRefund = await call(`/api/orders/${posOrd.data.id}/refund`, {}, finance.headers);
  assert.equal(finRefund.status, 200);
  assert.equal(finRefund.data.status, 'refunded');

  // hq_finance 不能管用户或改 Banner
  assert.equal((await call('/api/hq/users', undefined, finance.headers)).status, 403);
  assert.equal((await call('/api/hq/banner', { active: true, kicker: 'k', title: 't', subtitle: 's', cta: 'c' }, finance.headers)).status, 403);
  assert.equal((await call('/api/hq/banner', { active: true, kicker: 'k', title: 't', subtitle: 's', cta: 'c' }, ops.headers)).status, 200);

  // 3) 门店三角色拆分：收银 vs 后厨 vs 店长
  const posOrd2 = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pos-lx-mat-02',
    requestId: 'rbac-mat-ord-02',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxCash.headers);
  assert.equal(posOrd2.status, 200);

  // 后厨不能建单、不能收款、不能退款、不能开关营业、不能采购
  assert.equal((await call('/api/orders', {
    storeId: 'longxu', clientId: 'kit-attempt', requestId: 'kit-ord-01', channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxKit.headers)).status, 403);
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/pay`, {}, lxKit.headers)).status, 403);
  assert.equal((await call('/api/store/status', { isOpen: false }, lxKit.headers)).status, 403);
  assert.equal((await call('/api/procurement', undefined, lxKit.headers)).status, 403);

  // 收银完成收款，收银不能改制作状态、不能改营业开关/售罄、不能采购
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/pay`, {}, lxCash.headers)).status, 200);
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/status`, { status: 'preparing' }, lxCash.headers)).status, 403);
  assert.equal((await call('/api/store/status', { isOpen: false }, lxCash.headers)).status, 403);
  assert.equal((await call('/api/store/sold-out', { productId: 'beef-pho', soldOut: true }, lxCash.headers)).status, 403);
  assert.equal((await call('/api/procurement', undefined, lxCash.headers)).status, 403);

  // 后厨可推进制作状态与设置商品售罄，但不能退款
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/status`, { status: 'preparing' }, lxKit.headers)).status, 200);
  assert.equal((await call('/api/store/sold-out', { productId: 'beef-pho', soldOut: true }, lxKit.headers)).status, 200);
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/refund`, {}, lxKit.headers)).status, 403);

  // 4) 跨店隔离：万秀店长伪造 storeId=longxu 读写均 403
  assert.equal((await call('/api/orders?storeId=longxu', undefined, wxMgr.headers)).status, 403);
  assert.equal((await call('/api/procurement?storeId=longxu', undefined, wxMgr.headers)).status, 403);
  assert.equal((await call('/api/store/operations?storeId=longxu', undefined, wxMgr.headers)).status, 403);
  assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, wxMgr.headers)).status, 403);
  assert.equal((await call(`/api/orders/${posOrd2.data.id}/refund`, {}, wxMgr.headers)).status, 403);

  // 5) auditor 只读 + 审计：全部只读 200，全部写操作 403
  assert.equal((await call('/api/hq', undefined, auditor.headers)).status, 200);
  assert.equal((await call('/api/hq/reports', undefined, auditor.headers)).status, 200);
  assert.equal((await call('/api/orders', undefined, auditor.headers)).status, 200);
  assert.equal((await call('/api/supply/overview', undefined, auditor.headers)).status, 200);
  assert.equal((await call('/api/hq/storage/status', undefined, auditor.headers)).status, 200);
  const auditView = await call('/api/hq/audit', undefined, auditor.headers);
  assert.equal(auditView.status, 200);
  assert.ok(auditView.data.logs.some(l => l.action === 'rbac.permission.denied' && l.detail?.permission === 'hq:settle'));
  assert.equal((await call('/api/hq/settle', { date: '2026-12-30' }, auditor.headers)).status, 403);
  assert.equal((await call('/api/hq/users', { username: 'x', password: 'Password#99', roles: ['auditor'] }, auditor.headers)).status, 403);
});

test('XW-502 一人多角色与采购自审拦截（JSON 与 SQLite 双后端）：兼店长+供应链自审被拒 403 SELF_APPROVAL_FORBIDDEN 且入审计', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-selfapp-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'selfapp.sqlite') : undefined;
    const auditLogPath = join(dir, 'audit.log');
    const personalUsers = [
      {
        id: 'usr-dual',
        username: 'dual-mgr-supply',
        passwordHash: hashPassword('DualPass#2026'),
        roleScopes: [
          { role: 'store_manager', storeId: 'longxu' },
          { role: 'hq_supply' },
        ],
      },
      {
        id: 'usr-other-supply',
        username: 'other-supply',
        passwordHash: hashPassword('OtherSup#2026'),
        roleScopes: [{ role: 'hq_supply' }],
      },
      {
        id: 'usr-other-mgr',
        username: 'other-lx-mgr',
        passwordHash: hashPassword('OtherMgr#2026'),
        roleScopes: [{ role: 'store_manager', storeId: 'longxu' }],
      },
    ];

    const { call, server } = await startTestServer(t, {
      storageBackend: backend,
      sqlitePath,
      auditLogPath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    });

    const dualLogin = await call('/api/auth/login', { username: 'dual-mgr-supply', password: 'DualPass#2026' });
    const otherSupLogin = await call('/api/auth/login', { username: 'other-supply', password: 'OtherSup#2026' });
    const otherMgrLogin = await call('/api/auth/login', { username: 'other-lx-mgr', password: 'OtherMgr#2026' });
    assert.equal(dualLogin.status, 200);
    assert.deepEqual(dualLogin.data.roles.sort(), ['hq_supply', 'store_manager']);
    assert.deepEqual(dualLogin.data.storeIds, ['longxu']);

    // 多角色用户作为店长提交采购单
    const ownPo = await call('/api/procurement', {
      requestId: `self-po-${backend}-01`,
      items: [{ productId: 'rice-pho', qty: 1 }],
    }, bearer(dualLogin.data.token));
    assert.equal(ownPo.status, 200);
    assert.equal(ownPo.data.createdByUserId, 'usr-dual');

    // 本人以供应链角色尝试批准或驳回自己提交的采购单 -> 均被 403 SELF_APPROVAL_FORBIDDEN 拦截
    const selfApprove = await call(`/api/supply/orders/${ownPo.data.id}/approval`, { action: 'approve' }, bearer(dualLogin.data.token));
    assert.equal(selfApprove.status, 403, `${backend}: 自审批准应被拦截`);
    assert.equal(selfApprove.data.code, 'SELF_APPROVAL_FORBIDDEN');

    const selfReject = await call(`/api/supply/orders/${ownPo.data.id}/approval`, { action: 'reject', reason: '试图自驳' }, bearer(dualLogin.data.token));
    assert.equal(selfReject.status, 403, `${backend}: 自审驳回应被拦截`);
    assert.equal(selfReject.data.code, 'SELF_APPROVAL_FORBIDDEN');

    // 另一位供应链人员可正常批准该采购单
    const peerApprove = await call(`/api/supply/orders/${ownPo.data.id}/approval`, { action: 'approve' }, bearer(otherSupLogin.data.token));
    assert.equal(peerApprove.status, 200);
    assert.equal(peerApprove.data.approvalStatus, 'approved');

    // 多角色用户可正常审批其他人提交的采购单
    const otherPo = await call('/api/procurement', {
      requestId: `other-po-${backend}-01`,
      items: [{ productId: 'rice-pho', qty: 1 }],
    }, bearer(otherMgrLogin.data.token));
    assert.equal(otherPo.status, 200);
    const crossApprove = await call(`/api/supply/orders/${otherPo.data.id}/approval`, { action: 'approve' }, bearer(dualLogin.data.token));
    assert.equal(crossApprove.status, 200);
    assert.equal(crossApprove.data.approvalStatus, 'approved');

    // 验证自审拦截已入审计（文件 + SQLite）
    const fileLogs = readFileSync(auditLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(fileLogs.some(l => l.action === 'supply.approval.self_blocked' && l.detail.code === 'SELF_APPROVAL_FORBIDDEN'));
    if (backend === 'sqlite') {
      const dbLogs = server.sqliteService.listAuditLogs({ action: 'supply.approval.self_blocked' });
      assert.ok(dbLogs.length >= 2);
      assert.equal(dbLogs[0].outcome, 'denied');
    }
  }
});

test('XW-502 顾客归属不靠 clientId 与非 DEMO 匿名下单拦截（JSON 与 SQLite 双后端）', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-custown-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'custown.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-cust-a', username: 'cust-alpha', passwordHash: hashPassword('CustAlpha#1'), roles: ['customer'] },
      { id: 'usr-cust-b', username: 'cust-beta', passwordHash: hashPassword('CustBeta#2'), roles: ['customer'] },
    ];

    // 1) 非 DEMO_MODE：匿名下单/查单/支付全部被拒 401 CUSTOMER_AUTH_REQUIRED
    const { call } = await startTestServer(t, {
      storageBackend: backend,
      sqlitePath,
      env: { AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    });

    const anonCreate = await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'spoof-anon-001',
      requestId: `anon-blocked-${backend}`,
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    assert.equal(anonCreate.status, 401);
    assert.equal(anonCreate.data.code, 'CUSTOMER_AUTH_REQUIRED');

    const anonList = await call('/api/orders?clientId=spoof-anon-001');
    assert.equal(anonList.status, 401);
    assert.equal(anonList.data.code, 'CUSTOMER_AUTH_REQUIRED');

    // 2) 已登录顾客 A 下单 -> 写入 customerUserId
    const loginA = await call('/api/auth/login', { username: 'cust-alpha', password: 'CustAlpha#1' });
    const loginB = await call('/api/auth/login', { username: 'cust-beta', password: 'CustBeta#2' });
    assert.equal(loginA.status, 200);
    assert.equal(loginB.status, 200);
    assert.equal(loginA.data.ttlSeconds, 7 * 24 * 60 * 60);

    const ordA = await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'shared-device-client-01',
      requestId: `custA-ord-${backend}`,
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, bearer(loginA.data.token));
    assert.equal(ordA.status, 200);
    assert.equal(ordA.data.customerUserId, 'usr-cust-a');

    // 顾客 B 即使伪造完全相同的 clientId，也看不到且不能支付顾客 A 的订单
    const listB = await call('/api/orders?clientId=shared-device-client-01', undefined, bearer(loginB.data.token));
    assert.equal(listB.status, 200);
    assert.equal(listB.data.orders.length, 0);

    const payB = await call(`/api/orders/${ordA.data.id}/pay`, { clientId: 'shared-device-client-01' }, bearer(loginB.data.token));
    assert.equal(payB.status, 403);
    assert.equal(payB.data.code, 'ORDER_OWNERSHIP_DENIED');

    // 顾客 A 本人无需依赖 clientId 即可查看并支付本人订单
    const listA = await call('/api/orders', undefined, bearer(loginA.data.token));
    assert.equal(listA.status, 200);
    assert.equal(listA.data.orders.length, 1);
    assert.equal(listA.data.orders[0].id, ordA.data.id);

    const payA = await call(`/api/orders/${ordA.data.id}/pay`, {}, bearer(loginA.data.token));
    assert.equal(payA.status, 200);
    assert.equal(payA.data.status, 'paid');
  }
});

test('XW-502 会话安全：SHA-256 摘要存储、8h 截断、30min 闲置超时、顾客 7 天、SQLite 持久化与各类撤销不复活', async t => {
  const dir = makeTempDir(t);
  const sqlitePath = join(dir, 'sessions.sqlite');
  const auditLogPath = join(dir, 'sessions-audit.log');
  const personalUsers = [
    { id: 'usr-admin-s', username: 'sess-admin', passwordHash: hashPassword('SessAdmin#1'), roles: ['hq_admin'] },
    { id: 'usr-staff-s', username: 'sess-staff', passwordHash: hashPassword('SessStaff#2'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-cust-s', username: 'sess-cust', passwordHash: hashPassword('SessCust#3'), roles: ['customer'] },
  ];

  // 故意配置 SESSION_TTL_SECONDS=86400 (24h)，验证员工会话被截断至 8h (28800s)
  const env = {
    ...TEST_DEMO_ENV, DEMO_MODE: '1',
    SESSION_TTL_SECONDS: '86400',
    AUTH_USERS_JSON: JSON.stringify(personalUsers),
  };

  const srv1 = await startTestServer(t, {
    initial: '2026-12-30T00:00:00.000Z',
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    env,
  });

  const adminLogin = await srv1.call('/api/auth/login', { username: 'sess-admin', password: 'SessAdmin#1' });
  const staffLogin = await srv1.call('/api/auth/login', { username: 'sess-staff', password: 'SessStaff#2' });
  const custLogin = await srv1.call('/api/auth/login', { username: 'sess-cust', password: 'SessCust#3' });
  assert.equal(adminLogin.status, 200);
  assert.equal(staffLogin.status, 200);
  assert.equal(custLogin.status, 200);

  // 1) 员工 TTL 被截断为 8h、闲置 30min；顾客为 7 天
  assert.equal(staffLogin.data.ttlSeconds, 8 * 60 * 60);
  assert.equal(staffLogin.data.idleTtlSeconds, 30 * 60);
  assert.equal(custLogin.data.ttlSeconds, 7 * 24 * 60 * 60);

  // 2) 令牌仅存 SHA-256 摘要（64 hex 且 !== 原文），SQLite sessions 表中绝无原文
  const db = srv1.server.sqliteService.db;
  const rows = db.all('SELECT token_digest, status FROM sessions');
  assert.equal(rows.length, 3);
  const rawTokens = [adminLogin.data.token, staffLogin.data.token, custLogin.data.token];
  for (const rawTok of rawTokens) {
    const expectedDigest = sha256Hex(rawTok);
    assert.equal(expectedDigest.length, 64);
    assert.notEqual(expectedDigest, rawTok);
    assert.ok(rows.some(r => r.token_digest === expectedDigest), 'sessions 表应存令牌的 SHA-256 摘要');
    assert.ok(rows.every(r => r.token_digest !== rawTok), 'sessions 表绝不得存令牌原文');
  }

  // 3) 闲置滑动刷新与 30min 闲置超时
  // 前进 20min，admin 活跃刷新，staff 保持闲置
  srv1.advanceMs(20 * 60 * 1000);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(adminLogin.data.token))).status, 200);
  // 再前进 11min（距登录 31min，admin 距上次活跃 11min < 30min，staff 已闲置 31min > 30min）
  srv1.advanceMs(11 * 60 * 1000);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(adminLogin.data.token))).status, 200);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(staffLogin.data.token))).status, 401);
  assert.equal((await srv1.call('/api/procurement', undefined, bearer(staffLogin.data.token))).status, 403);

  // 4) 管理员撤销某用户全部会话 + SQLite 重启持久化验证（未撤销会话仍有效、已撤销不复活）
  const staff2 = await srv1.call('/api/auth/login', { username: 'sess-staff', password: 'SessStaff#2' });
  const staff3 = await srv1.call('/api/auth/login', { username: 'sess-staff', password: 'SessStaff#2' });
  assert.equal(staff2.status, 200);
  assert.equal(staff3.status, 200);
  const revokeRes = await srv1.call('/api/hq/sessions/revoke', { username: 'sess-staff', reason: 'lost_device' }, bearer(adminLogin.data.token));
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.data.revokedCount, 2);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(staff2.data.token))).status, 401);
  assert.equal((await srv1.call('/api/auth/me', undefined, bearer(staff3.data.token))).status, 401);

  // 关闭服务并在同一 SQLite 文件重启（时间仅过 5 分钟）
  await srv1.close();
  const srv2 = await startTestServer(t, {
    initial: '2026-12-30T00:36:00.000Z',
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    env,
  });

  // 未过期的 admin 与 customer 会话在重启后依然有效
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(adminLogin.data.token))).status, 200);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(custLogin.data.token))).status, 200);
  // 已撤销的 staff2/staff3 会话在重启后绝不复活
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(staff2.data.token))).status, 401);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(staff3.data.token))).status, 401);

  // 5) 管理员建用户 + 授角色 + 改密撤销会话 + 停用撤销会话 + 审计留存
  const createdUser = await srv2.call('/api/hq/users', {
    username: 'temp-cashier',
    displayName: '临时收银员',
    password: 'InitPassword#88',
    roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }],
  }, bearer(adminLogin.data.token));
  assert.equal(createdUser.status, 201);
  const tempId = createdUser.data.id;

  const tempLogin1 = await srv2.call('/api/auth/login', { username: 'temp-cashier', password: 'InitPassword#88' });
  assert.equal(tempLogin1.status, 200);

  // 改密后旧会话立即失效，且旧密码失效、新密码有效
  const pwRes = await srv2.call(`/api/hq/users/${tempId}/password`, { password: 'NewPassword#99' }, bearer(adminLogin.data.token));
  assert.equal(pwRes.status, 200);
  assert.equal(pwRes.data.revokedSessions, 1);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(tempLogin1.data.token))).status, 401);
  assert.equal((await srv2.call('/api/auth/login', { username: 'temp-cashier', password: 'InitPassword#88' })).status, 401);

  const tempLogin2 = await srv2.call('/api/auth/login', { username: 'temp-cashier', password: 'NewPassword#99' });
  assert.equal(tempLogin2.status, 200);

  // 授/撤角色立即生效并落审计
  assert.equal((await srv2.call(`/api/hq/users/${tempId}/roles/grant`, { role: 'store_kitchen', storeId: 'longxu' }, bearer(adminLogin.data.token))).status, 200);
  const meAfterGrant = await srv2.call('/api/auth/me', undefined, bearer(tempLogin2.data.token));
  assert.ok(meAfterGrant.data.roles.includes('store_kitchen'));
  assert.equal((await srv2.call(`/api/hq/users/${tempId}/roles/revoke`, { role: 'store_kitchen', storeId: 'longxu' }, bearer(adminLogin.data.token))).status, 200);

  // 停用用户后其会话立即失效且无法再登录
  const disableRes = await srv2.call(`/api/hq/users/${tempId}/disable`, { reason: 'resigned' }, bearer(adminLogin.data.token));
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.data.revokedSessions, 1);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(tempLogin2.data.token))).status, 401);
  assert.equal((await srv2.call('/api/auth/login', { username: 'temp-cashier', password: 'NewPassword#99' })).status, 403);

  // 6) 顾客会话跨 1 天仍有效，满 7 天后过期
  srv2.advanceMs(24 * 60 * 60 * 1000);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(custLogin.data.token))).status, 200);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(adminLogin.data.token))).status, 401, '员工会话超 8h 必须失效');
  srv2.advanceMs(6 * 24 * 60 * 60 * 1000);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(custLogin.data.token))).status, 401, '顾客会话满 7 天必须失效');

  // 7) SQLite 审计与 JSONL 文件不含任何密码/令牌原文，且记录全量治理事件
  const dbLogs = srv2.server.sqliteService.listAuditLogs({ limit: 100 });
  const actions = new Set(dbLogs.map(l => l.action));
  for (const required of [
    'auth.session.revoke',
    'rbac.user.create',
    'rbac.user.password_change',
    'rbac.role.grant',
    'rbac.role.revoke',
    'rbac.user.disable',
  ]) {
    assert.ok(actions.has(required), `SQLite audit_logs 应包含 ${required}`);
  }
  const rawAudit = readFileSync(auditLogPath, 'utf8');
  for (const secret of [
    'SessAdmin#1', 'SessStaff#2', 'InitPassword#88', 'NewPassword#99',
    adminLogin.data.token, staffLogin.data.token, custLogin.data.token, tempLogin1.data.token, tempLogin2.data.token,
  ]) {
    assert.ok(!rawAudit.includes(secret), '审计日志绝不得出现密码或会话令牌原文');
  }
});

test('XW-502 登录限速：连续失败触发 429 LOGIN_RATE_LIMITED + 入审计，成功登录清零计数，锁定期满恢复', async t => {
  const dir = makeTempDir(t);
  const auditLogPath = join(dir, 'ratelimit-audit.log');
  const { call, advanceMs } = await startTestServer(t, {
    initial: '2026-12-30T02:00:00.000Z',
    auditLogPath,
    env: {
      ...TEST_DEMO_ENV, DEMO_MODE: '1',
      AUTH_LOGIN_MAX_ATTEMPTS: '3',
      AUTH_LOGIN_WINDOW_SECONDS: '600',
      AUTH_LOGIN_LOCK_SECONDS: '600',
    },
  });

  // 失败 2 次（未达阈值 3）后成功登录 -> 计数清零
  assert.equal((await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: 'bad-1' })).status, 401);
  assert.equal((await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: 'bad-2' })).status, 401);
  assert.equal((await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass })).status, 200);

  // 清零后再错 2 次仍返回 401，第 3 次触发 429 锁定
  assert.equal((await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: 'bad-3' })).status, 401);
  assert.equal((await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: 'bad-4' })).status, 401);
  const locked = await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: 'bad-5' });
  assert.equal(locked.status, 429);
  assert.equal(locked.data.code, 'LOGIN_RATE_LIMITED');

  // 锁定期内即使输入正确密码也返回 429
  const lockedCorrect = await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass });
  assert.equal(lockedCorrect.status, 429);
  assert.equal(lockedCorrect.data.code, 'LOGIN_RATE_LIMITED');

  // 锁定事件写入审计且不含密码原文
  const rawAudit = readFileSync(auditLogPath, 'utf8');
  assert.ok(!rawAudit.includes('bad-5'));
  assert.ok(!rawAudit.includes(DEMO_CREDENTIALS.hq.pass));
  const records = rawAudit.trim().split('\n').map(l => JSON.parse(l));
  assert.ok(records.some(r => r.action === 'auth.login.locked' && r.detail.code === 'LOGIN_RATE_LIMITED'));

  // 10 分钟锁定期满后恢复登录
  advanceMs(601 * 1000);
  const recovered = await call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass });
  assert.equal(recovered.status, 200);
});

test('XW-502 微信登录地基与员工邀请绑定：未配置 503、生产禁 mock、mock 标记+不回传 OpenID、可注入 code2Session 不泄漏密钥、邀请单次/过期/禁顾客升权', async t => {
  // 1) 未配置 AppID/Secret 且未开 mock -> 503 WECHAT_NOT_CONFIGURED
  {
    const { call } = await startTestServer(t, { env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
    const res = await call('/api/auth/wechat/login', { code: 'wx-code-unconfigured' });
    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'WECHAT_NOT_CONFIGURED');
  }

  // 2) 非 DEMO/生产配置开启 WECHAT_MOCK=1 -> 必须拒绝 503 WECHAT_MOCK_FORBIDDEN_IN_PRODUCTION
  {
    const { call } = await startTestServer(t, { env: { WECHAT_MOCK: '1' } });
    const res = await call('/api/auth/wechat/login', { code: 'wx-code-prod-mock' });
    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'WECHAT_MOCK_FORBIDDEN_IN_PRODUCTION');
  }

  // 3) 可注入 fetch 测试真实 code2Session 路径：AppSecret/session_key/OpenID 绝不出服务端或入审计
  {
    const dir = makeTempDir(t, 'xunwei-wx-real-');
    const auditLogPath = join(dir, 'wx-real-audit.log');
    const SECRET_VAL = 'wx_super_app_secret_98765';
    const SESSION_KEY_VAL = 'wx_session_key_secret_43210';
    const RAW_OPENID = 'oXunweiRealOpenId_ABC123456';
    let capturedUrl = null;
    const fakeFetch = async url => {
      capturedUrl = url;
      return {
        ok: true,
        async json() {
          return { openid: RAW_OPENID, session_key: SESSION_KEY_VAL, unionid: 'uXunweiUnion_999' };
        },
      };
    };

    const { call } = await startTestServer(t, {
      env: { WECHAT_APPID: 'wx_test_appid_001', WECHAT_APPSECRET: SECRET_VAL },
      auditLogPath,
      wechatFetch: fakeFetch,
    });
    const login = await call('/api/auth/wechat/login', { code: 'real-code-001' });
    assert.equal(login.status, 200);
    assert.ok(capturedUrl.includes('appid=wx_test_appid_001'));
    assert.ok(capturedUrl.includes(`secret=${SECRET_VAL}`));
    assert.equal(login.data.role, 'customer');
    assert.equal(login.data.authMethod, 'wechat_miniapp');
    assert.equal(login.data.simulated, undefined);

    // 响应与审计中绝不包含 OpenID、UnionID、session_key、AppSecret
    const respStr = JSON.stringify(login.data);
    assert.ok(!respStr.includes(RAW_OPENID));
    assert.ok(!respStr.includes('uXunweiUnion_999'));
    assert.ok(!respStr.includes(SESSION_KEY_VAL));
    assert.ok(!respStr.includes(SECRET_VAL));
    const auditStr = readFileSync(auditLogPath, 'utf8');
    assert.ok(!auditStr.includes(RAW_OPENID));
    assert.ok(!auditStr.includes(SESSION_KEY_VAL));
    assert.ok(!auditStr.includes(SECRET_VAL));
  }

  // 4) SQLite + DEMO_MODE + WECHAT_MOCK=1 全链路：顾客登录（幂等复用用户+不回传 OpenID）+ 员工邀请绑定（摘要存储/单次性/过期/禁顾客升权/解绑）
  {
    const dir = makeTempDir(t, 'xunwei-wx-sqlite-');
    const sqlitePath = join(dir, 'wx.sqlite');
    const auditLogPath = join(dir, 'wx-audit.log');
    const personalUsers = [
      { id: 'usr-wx-admin', username: 'wx-admin', passwordHash: hashPassword('WxAdmin#2026'), roles: ['hq_admin'] },
      { id: 'usr-wx-staff', username: 'wx-staff', passwordHash: hashPassword('WxStaff#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    ];

    const { call, advanceMs, server } = await startTestServer(t, {
      initial: '2026-12-30T02:00:00.000Z',
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: {
        ...TEST_DEMO_ENV, DEMO_MODE: '1',
        WECHAT_MOCK: '1',
        AUTH_USERS_JSON: JSON.stringify(personalUsers),
      },
    });

    // 顾客 mock 登录
    const wxCust1 = await call('/api/auth/wechat/login', { code: 'mock-cust-code-alpha' });
    assert.equal(wxCust1.status, 200);
    assert.equal(wxCust1.data.simulated, true);
    assert.equal(wxCust1.data.authMethod, 'wechat_mock');
    assert.equal(wxCust1.data.role, 'customer');
    assert.ok(wxCust1.data.userId);
    assert.equal(wxCust1.data.openid, undefined);
    assert.ok(!JSON.stringify(wxCust1.data).includes('mock_openid_'));

    // 同一 code 再次登录复用同一内部顾客 userId
    const wxCust2 = await call('/api/auth/wechat/login', { code: 'mock-cust-code-alpha' });
    assert.equal(wxCust2.status, 200);
    assert.equal(wxCust2.data.userId, wxCust1.data.userId);

    // 管理员签发员工绑定一次性邀请
    const adminLogin = await call('/api/auth/login', { username: 'wx-admin', password: 'WxAdmin#2026' });
    const staffLogin = await call('/api/auth/login', { username: 'wx-staff', password: 'WxStaff#2026' });
    assert.equal(adminLogin.status, 200);
    assert.equal(staffLogin.status, 200);

    const inv1 = await call('/api/hq/wechat/invites', {
      targetUserId: 'usr-wx-staff',
      expiresInSeconds: 300,
      note: '龙圩店长绑定',
    }, bearer(adminLogin.data.token));
    assert.equal(inv1.status, 201);
    assert.ok(inv1.data.inviteToken);
    assert.equal(inv1.data.singleUse, true);

    // 验证 user_invites 表仅存 SHA-256 摘要，不存邀请令牌原文
    const db = server.sqliteService.db;
    const invRow = db.get('SELECT token_digest, status FROM user_invites WHERE id = ?', [inv1.data.inviteId]);
    assert.equal(invRow.token_digest, sha256Hex(inv1.data.inviteToken));
    assert.notEqual(invRow.token_digest, inv1.data.inviteToken);

    // 顾客微信会话禁止调用员工绑定接口升级为员工 -> 403 CUSTOMER_CANNOT_ELEVATE_TO_STAFF
    const custElevate = await call('/api/auth/wechat/bind-staff', {
      inviteToken: inv1.data.inviteToken,
      code: 'mock-cust-code-alpha',
    }, bearer(wxCust1.data.token));
    assert.equal(custElevate.status, 403);
    assert.equal(custElevate.data.code, 'CUSTOMER_CANNOT_ELEVATE_TO_STAFF');

    // 员工本人携带邀请 + 微信 code 绑定成功，且响应不回传 OpenID
    const bindOk = await call('/api/auth/wechat/bind-staff', {
      inviteToken: inv1.data.inviteToken,
      code: 'mock-staff-code-001',
    }, bearer(staffLogin.data.token));
    assert.equal(bindOk.status, 200);
    assert.equal(bindOk.data.bound, true);
    assert.equal(bindOk.data.provider, 'invite_bind');
    assert.equal(bindOk.data.simulated, true);
    assert.ok(!JSON.stringify(bindOk.data).includes('mock_openid_'));

    // 同一邀请重复使用被拒 -> 409 INVITE_ALREADY_USED
    const bindReplay = await call('/api/auth/wechat/bind-staff', {
      inviteToken: inv1.data.inviteToken,
      code: 'mock-staff-code-002',
    }, bearer(staffLogin.data.token));
    assert.equal(bindReplay.status, 409);
    assert.equal(bindReplay.data.code, 'INVITE_ALREADY_USED');

    // 过期邀请被拒 -> 409 INVITE_EXPIRED
    const inv2 = await call('/api/hq/wechat/invites', {
      targetUserId: 'usr-wx-staff',
      expiresInSeconds: 60,
    }, bearer(adminLogin.data.token));
    assert.equal(inv2.status, 201);
    advanceMs(61 * 1000);
    const bindExpired = await call('/api/auth/wechat/bind-staff', {
      inviteToken: inv2.data.inviteToken,
      code: 'mock-staff-code-003',
    }, bearer(staffLogin.data.token));
    assert.equal(bindExpired.status, 409);
    assert.equal(bindExpired.data.code, 'INVITE_EXPIRED');

    // 解绑员工微信身份 -> 200 且入审计
    const unbindRes = await call('/api/auth/wechat/unbind-staff', {}, bearer(staffLogin.data.token));
    assert.equal(unbindRes.status, 200);
    assert.equal(unbindRes.data.unbound, true);
    assert.equal(unbindRes.data.revokedCount, 1);

    // 校验审计不含邀请原文或 OpenID 原文
    const rawAudit = readFileSync(auditLogPath, 'utf8');
    assert.ok(!rawAudit.includes(inv1.data.inviteToken));
    assert.ok(!rawAudit.includes(inv2.data.inviteToken));
    assert.ok(!rawAudit.includes('mock_openid_'));
    const dbActions = new Set(server.sqliteService.listAuditLogs({ limit: 100 }).map(l => l.action));
    assert.ok(dbActions.has('auth.wechat.login.success'));
    assert.ok(dbActions.has('wechat.invite.create'));
    assert.ok(dbActions.has('wechat.staff.bind'));
    assert.ok(dbActions.has('wechat.staff.unbind'));
  }
});

test('XW-502 JSON 内存会话仅存 SHA-256 摘要 + 登出撤销 + SQLite 服务层资金权限双层复核', async t => {
  // 1) JSON 模式内存 Map 仅以 64-hex SHA-256 摘要为键，绝不存原文，且登出立即撤销
  const { call, server } = await startTestServer(t, {
    storageBackend: 'json',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const login = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(login.status, 200);
  const rawToken = login.data.token;
  const expectedDigest = sha256Hex(rawToken);
  const keys = server.auth.inspectSessionKeys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0].tokenDigest, expectedDigest);
  assert.equal(keys[0].tokenDigest.length, 64);
  assert.notEqual(keys[0].tokenDigest, rawToken);

  assert.equal((await call('/api/auth/logout', {}, bearer(rawToken))).status, 200);
  assert.equal(server.auth.inspectSessionKeys().length, 0);
  assert.equal((await call('/api/auth/me', undefined, bearer(rawToken))).status, 401);

  // 2) SQLite 服务层双层校验：直接调用 store-service 时，仅 hq_admin 的 actor 仍被拒绝资金操作，hq_finance 通过
  const dir = makeTempDir(t, 'xunwei-svc-rbac-');
  const sq = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath: join(dir, 'svc.sqlite'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const hqAdminActor = {
    authenticated: true,
    userId: 'usr:svc:admin',
    username: 'svc-admin',
    role: 'hq',
    roles: ['hq_admin'],
    roleScopes: [{ role: 'hq_admin', scopeLevel: 'organization', organizationId: 'org-default', storeId: null }],
  };
  const hqFinanceActor = {
    authenticated: true,
    userId: 'usr:svc:fin',
    username: 'svc-fin',
    role: 'hq',
    roles: ['hq_finance'],
    roleScopes: [{ role: 'hq_finance', scopeLevel: 'organization', organizationId: 'org-default', storeId: null }],
  };
  assert.throws(
    () => sq.server.sqliteService.settleDay(hqAdminActor, { date: '2026-12-30' }, new Date('2026-12-30T02:00:00Z')),
    err => err.status === 403 && err.code === 'PERMISSION_DENIED'
  );
  const finSettled = sq.server.sqliteService.settleDay(hqFinanceActor, { date: '2026-12-30' }, new Date('2026-12-30T02:00:00Z'));
  assert.ok(Array.isArray(finSettled.result.batches));
});

// R2: current authority at request completion, independent of when the request began.
test('XW-502-R2 当前会话到期或撤权时业务拒绝且宣传内容不变', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, 'xunwei-r2-current-');
    const password = DEMO_CREDENTIALS.hq.pass;
    const person = { id: 'usr-r2-current', username: 'fixture-current', passwordHash: hashPassword(password), roles: ['hq_ops'] };
    const ctx = await startTestServer(t, { storageBackend: backend, sqlitePath: backend === 'sqlite' ? join(dir, 'state.sqlite') : undefined, env: { DEMO_MODE: '1', SESSION_TTL_SECONDS: '60', AUTH_USERS_JSON: JSON.stringify([person]) } });
    const login = await ctx.call('/api/auth/hq/login', { username: person.username, password });
    assert.equal(login.status, 200);
    const before = (await ctx.call('/api/catalog')).data.banner;
    const change = { active: true, kicker: '示例', title: '验收样稿', subtitle: '', cta: '点单' };
    const expireAtBodyEnd = req => {
      if (req.method === 'POST' && req.url === '/api/hq/banner') req.once('end', () => ctx.advanceMs(61_000));
    };
    ctx.server.prependListener('request', expireAtBodyEnd);
    assert.equal((await ctx.call('/api/hq/banner', change, bearer(login.data.token))).status, 403);
    ctx.server.removeListener('request', expireAtBodyEnd);
    assert.deepEqual((await ctx.call('/api/catalog')).data.banner, before);
    const current = await ctx.call('/api/auth/hq/login', { username: person.username, password });
    assert.equal(current.status, 200);
    const revokeAtBodyEnd = req => {
      if (req.method === 'POST' && req.url === '/api/hq/banner') req.once('end', () => ctx.server.auth.revokeUserRole(person.id, { role: 'hq_ops' }));
    };
    ctx.server.prependListener('request', revokeAtBodyEnd);
    assert.equal((await ctx.call('/api/hq/banner', change, bearer(current.data.token))).status, 403);
    ctx.server.removeListener('request', revokeAtBodyEnd);
    assert.deepEqual((await ctx.call('/api/catalog')).data.banner, before);
  }
});

test('XW-502-R2 专用入口会话跨重启仍只包含合法选店或总部授权，个人组合保留', async t => {
  const dir = makeTempDir(t, 'xunwei-r2-portals-');
  const password = DEMO_CREDENTIALS.hq.pass;
  const member = { id: 'usr-r2-portals', username: 'fixture-portals', passwordHash: hashPassword(password), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }, { role: 'store_cashier', storeId: 'wanxiu' }, { role: 'hq_supply' }] };
  const env = { DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify([member]) };
  for (const backend of ['json', 'sqlite']) {
    const opts = { storageBackend: backend, sqlitePath: backend === 'sqlite' ? join(dir, 'state.sqlite') : undefined, env };
    let srv = await startTestServer(t, opts);
    const login = (path, storeId) => srv.call(path, { username: member.username, password, ...(storeId ? { storeId } : {}) });
    const store = await login('/api/auth/store/login', 'longxu');
    const hq = await login('/api/auth/hq/login');
    const personal = await login('/api/auth/login');
    assert.equal(store.status, 200); assert.equal(hq.status, 200); assert.equal(personal.status, 200);
    assert.deepEqual(store.data.roles, ['store_manager']);
    assert.deepEqual(store.data.storeIds, ['longxu']);
    assert.deepEqual(hq.data.roles, ['hq_supply']);
    assert.deepEqual(personal.data.roles.sort(), ['hq_supply', 'store_cashier', 'store_manager']);
    if (backend === 'sqlite') { await srv.close(); srv = await startTestServer(t, opts); }
    for (const issued of [store, hq, personal]) {
      const current = await srv.call('/api/auth/me', undefined, bearer(issued.data.token));
      assert.equal(current.status, 200);
      assert.deepEqual(current.data.roleScopes, issued.data.roleScopes);
      assert.deepEqual(current.data.permissions, issued.data.permissions);
    }
    srv.server.auth.revokeUserRole(member.id, { role: 'store_manager', storeId: 'longxu' });
    const limited = await srv.call('/api/auth/me', undefined, bearer(store.data.token));
    assert.equal(limited.status, 200);
    assert.equal(limited.data.role, 'none');
    assert.deepEqual(limited.data.permissions, []);
    assert.deepEqual(limited.data.roleScopes, []);
  }
});

test('XW-502-R2 模拟模式不自动开放账号，配置移除后旧会话不复活', async t => {
  const credentials = { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass };
  const absent = await startTestServer(t, { env: { DEMO_MODE: '1' } });
  assert.equal((await absent.call('/api/auth/hq/login', credentials)).status, 503);
  const dir = makeTempDir(t, 'xunwei-r2-demo-config-');
  const fullEnv = { DEMO_MODE: '1', ...TEST_DEMO_ENV };
  const srv = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath: join(dir, 'state.sqlite'), env: fullEnv });
  const old = await srv.call('/api/auth/hq/login', credentials);
  assert.equal(old.status, 200);
  srv.server.auth.reloadCompatConfig({ DEMO_MODE: '1' });
  assert.equal((await srv.call('/api/auth/me', undefined, bearer(old.data.token))).status, 401);
  assert.equal((await srv.call('/api/auth/hq/login', credentials)).status, 503);
  srv.server.auth.reloadCompatConfig(fullEnv);
  assert.equal((await srv.call('/api/auth/me', undefined, bearer(old.data.token))).status, 401);
  assert.equal((await srv.call('/api/auth/hq/login', credentials)).status, 200);
});

test('XW-502-R2 微信上游正文消费共用请求预算，仅使用注入的本地替身', async t => {
  let aborted = false;
  const srv = await startTestServer(t, {
    env: { WECHAT_APPID: 'fixture-app', WECHAT_APPSECRET: DEMO_CREDENTIALS.hq.pass, WECHAT_UPSTREAM_TIMEOUT_MS: '40' },
    wechatFetch: async (_url, options) => ({ ok: true, json: () => new Promise(() => {
      options.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    }) }),
  });
  const out = await srv.call('/api/auth/wechat/login', { code: 'fixture-code' });
  assert.equal(out.status, 504);
  assert.equal(out.data.code, 'WECHAT_UPSTREAM_TIMEOUT');
  assert.equal(aborted, true);
});

test('XW-502-R2 重复微信顾客登录与 me 均遵守实时撤权，旧凭据不转匿名订单', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, 'xunwei-r2-wechat-scope-');
    const srv = await startTestServer(t, { storageBackend: backend, sqlitePath: backend === 'sqlite' ? join(dir, 'state.sqlite') : undefined, env: { DEMO_MODE: '1', WECHAT_MOCK: '1' } });
    const first = await srv.call('/api/auth/wechat/login', { code: 'fixture-customer' });
    assert.equal(first.status, 200);
    srv.server.auth.revokeUserRole(first.data.userId, { role: 'customer' });
    const again = await srv.call('/api/auth/wechat/login', { code: 'fixture-customer' });
    assert.equal(again.status, 200);
    assert.equal(again.data.userId, first.data.userId);
    assert.equal(again.data.role, 'none');
    assert.deepEqual(again.data.roleScopes, []);
    assert.deepEqual(again.data.permissions, []);
    const me = await srv.call('/api/auth/me', undefined, bearer(again.data.token));
    assert.equal(me.status, 200);
    assert.equal(me.data.role, again.data.role);
    assert.deepEqual(me.data.permissions, again.data.permissions);
    await srv.call('/api/auth/logout', {}, bearer(again.data.token));
    const item = { storeId: 'longxu', clientId: 'fixture-order-client', requestId: 'fixture-order-id', items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] };
    const rejected = await srv.call('/api/orders', item, bearer(again.data.token));
    assert.equal(rejected.status, 401);
    assert.equal(rejected.data.code, 'CUSTOMER_AUTH_REQUIRED');
    assert.equal((await srv.call('/api/orders?clientId=fixture-order-client', undefined, bearer(again.data.token))).status, 401);
    assert.equal((await srv.call('/api/orders?clientId=fixture-order-client')).data.orders.length, 0);
  }
});

test('XW-502-R3 mock关闭、恢复与在途结果配置代际隔离，旧身份与邀请不被新增或消费', async t => {
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, 'xunwei-r3-mock-policy-');
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1' };
    const srv = await startTestServer(t, { storageBackend: backend, sqlitePath: backend === 'sqlite' ? join(dir, 'state.sqlite') : undefined, env });
    const auth = srv.server.auth;
    const wx = srv.server.wechatAuth;
    const old = await srv.call('/api/auth/wechat/login', { code: 'fixture-original-customer' });
    assert.equal(old.status, 200);
    const countCustomers = () => auth.listUsers().filter(u => u.userType === 'customer').length;
    const before = countCustomers();
    const db = srv.server.sqliteService?.db;
    const count = sql => db?.get(sql).n;
    const customerIdentityRows = () => count("SELECT COUNT(*) AS n FROM user_identities WHERE provider = 'wechat_miniapp'");
    const customerSessionRows = () => count("SELECT COUNT(*) AS n FROM sessions WHERE session_type = 'customer'");
    const customerSuccessAudits = () => count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'auth.wechat.login.success'");
    const beforeRows = [customerIdentityRows(), customerSessionRows(), customerSuccessAudits()];
    const pending = wx.loginCustomer({ code: 'fixture-pending-customer' });
    const rejectedPending = assert.rejects(pending, err => err.code === 'WECHAT_CONFIG_CHANGED' && err.status === 503);
    auth.reloadCompatConfig({ ...env, WECHAT_MOCK: '0' });
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(old.data.token))).status, 401);
    // No real credentials are configured: disabling mock refuses new logins without any external call.
    assert.equal((await srv.call('/api/auth/wechat/login', { code: 'fixture-disabled-customer' })).status, 503);
    auth.reloadCompatConfig(env);
    await rejectedPending;
    assert.equal(countCustomers(), before);
    assert.deepEqual([customerIdentityRows(), customerSessionRows(), customerSuccessAudits()], beforeRows);
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(old.data.token))).status, 401);
    const fresh = await srv.call('/api/auth/wechat/login', { code: 'fixture-pending-customer' });
    assert.equal(fresh.status, 200);
    assert.equal(countCustomers(), before + 1);

    const hq = await srv.call('/api/auth/hq/login', { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass });
    assert.equal(hq.status, 200);
    const invite = await srv.call('/api/hq/wechat/invites', { targetUserId: hq.data.userId, expiresInSeconds: 300 }, bearer(hq.data.token));
    assert.equal(invite.status, 201);
    const request = { headers: bearer(hq.data.token) };
    const actor = auth.actor(request);
    const pendingBind = wx.bindStaffWechat({ inviteToken: invite.data.inviteToken, code: 'fixture-staff-policy', req: request }, actor);
    auth.reloadCompatConfig({ ...env, WECHAT_MOCK: '0' });
    auth.reloadCompatConfig(env);
    await assert.rejects(pendingBind, err => err.code === 'WECHAT_CONFIG_CHANGED' && err.status === 503);
    assert.equal(wx.inspectInviteDigests().find(i => (i.token_digest ?? i.tokenDigest) === sha256Hex(invite.data.inviteToken)).status, 'active');
    if (backend === 'sqlite') {
      assert.equal(srv.server.sqliteService.db.get("SELECT COUNT(*) AS n FROM user_identities WHERE provider = 'invite_bind'").n, 0);
      assert.equal(count("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'wechat.staff.bind' AND outcome = 'success'"), 0);
    }
    // Reusing the same invitation for a new, current request is permitted; the rejected attempt did not consume it.
    assert.equal((await srv.call('/api/auth/wechat/bind-staff', { inviteToken: invite.data.inviteToken, code: 'fixture-staff-policy' }, bearer(hq.data.token))).status, 200);
  }
});

test('XW-502-R3 仅注入替身的在途微信响应遇正式配置切换再恢复不签发旧代会话', async t => {
  const env = { WECHAT_APPID: 'fixture-current-app', WECHAT_APPSECRET: DEMO_CREDENTIALS.hq.pass };
  let upstreamReady;
  const begun = new Promise(resolve => { upstreamReady = resolve; });
  let finish;
  const srv = await startTestServer(t, {
    env,
    wechatFetch: () => new Promise(resolve => {
      finish = () => resolve({ ok: true, async json() { return { openid: 'fixture-policy-customer' }; } });
      upstreamReady();
    }),
  });
  const auth = srv.server.auth;
  const wx = srv.server.wechatAuth;
  const pending = wx.loginCustomer({ code: 'fixture-old-generation' });
  await begun;
  auth.reloadCompatConfig({ ...env, WECHAT_APPID: 'fixture-next-app' });
  auth.reloadCompatConfig(env);
  finish();
  await assert.rejects(pending, err => err.code === 'WECHAT_CONFIG_CHANGED' && err.status === 503);
  assert.equal(auth.listUsers().filter(u => u.userType === 'customer').length, 0);

  // Explicit direct environment mutation is read at request time, not from constructor caches.
  env.WECHAT_MOCK = '1';
  env.DEMO_MODE = '0';
  assert.equal((await srv.call('/api/auth/wechat/login', { code: 'fixture-disabled-mode' })).status, 503);
  for (const file of ['hq.js', 'store.js']) {
    const source = readFileSync(new URL('../web/' + file, import.meta.url), 'utf8');
    assert.match(source, /演示登录仍需显式配置/);
    assert.doesNotMatch(source, /启用默认账号/);
  }
});
