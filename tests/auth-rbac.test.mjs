import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';
import { createAuth, DEFAULT_SESSION_TTL_SECONDS, hashPassword } from '../server/auth.mjs';
import { bizDate } from '../server/model.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function startServer(t, { initial = '2026-12-16T04:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, storeAccounts } = {}) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env, ...(storeAccounts ? { storeAccounts } : {}) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const setTime = iso => { time = new Date(iso); };
  const advanceMs = ms => { time = new Date(time.getTime() + ms); };
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { origin, setTime, advanceMs, call };
}

test('越权校验：无令牌/旧x-demo-role/顾客令牌/门店令牌跨权与跨店全部返回403', async t => {
  const { call } = await startServer(t);

  // 登录两家门店与总部（每店独立账号）
  const loginLongxu = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const loginWanxiu = await call('/api/auth/store/login', {
    storeId: 'wanxiu',
    username: DEMO_CREDENTIALS.stores.wanxiu.user,
    password: DEMO_CREDENTIALS.stores.wanxiu.pass,
  });
  const loginHq = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(loginLongxu.status, 200);
  assert.equal(loginWanxiu.status, 200);
  assert.equal(loginHq.status, 200);

  const longxuAuth = { authorization: 'Bearer ' + loginLongxu.data.token };
  const wanxiuAuth = { authorization: 'Bearer ' + loginWanxiu.data.token };
  const hqAuth = { authorization: 'Bearer ' + loginHq.data.token };
  const customerTokenAuth = { authorization: 'Bearer customer-self-token-001' };

  // 先由顾客 A 在龙圩店下并支付一笔订单，以及龙圩店建一笔采购单
  const { status: cStatus, data: longxuOrder } = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-alpha-001',
    requestId: 'rbac-order-001',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(cStatus, 200);
  assert.equal((await call('/api/orders/' + longxuOrder.id + '/pay', { clientId: 'client-alpha-001' })).status, 200);
  const { data: po } = await call('/api/procurement', {
    requestId: 'rbac-po-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, longxuAuth);
  assert.ok(po.id);

  // 1. 无令牌调总部 403
  assert.equal((await call('/api/hq')).status, 403);
  assert.equal((await call('/api/hq/settle', { date: '2026-12-16' })).status, 403);
  assert.equal((await call('/api/hq/banner', { active: true, kicker: 'k', title: 't', subtitle: 's', cta: 'c' })).status, 403);
  assert.equal((await call('/api/supply/overview')).status, 403);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' })).status, 403);

  // 2. 旧 x-demo-role 自报头不得放行（均 403）
  assert.equal((await call('/api/hq', undefined, { 'x-demo-role': 'hq' })).status, 403);
  assert.equal((await call('/api/supply/overview', undefined, { 'x-demo-role': 'hq' })).status, 403);
  assert.equal((await call('/api/supply/overview', undefined, { 'x-demo-role': 'logistics' })).status, 403);
  assert.equal((await call('/api/procurement', undefined, { 'x-demo-role': 'store', 'x-demo-store': 'longxu' })).status, 403);
  assert.equal((await call('/api/orders?storeId=longxu', undefined, { 'x-demo-role': 'store', 'x-demo-store': 'longxu' })).status, 403);
  assert.equal((await call('/api/orders/' + longxuOrder.id + '/status', { status: 'preparing' }, { 'x-demo-role': 'store', 'x-demo-store': 'longxu' })).status, 403);

  // 3. 门店令牌调总部 403
  assert.equal((await call('/api/hq', undefined, longxuAuth)).status, 403);
  assert.equal((await call('/api/hq/settle', { date: '2026-12-16' }, longxuAuth)).status, 403);
  assert.equal((await call('/api/hq/banner', { active: true, kicker: 'k', title: 't', subtitle: 's', cta: 'c' }, longxuAuth)).status, 403);
  assert.equal((await call('/api/supply/overview', undefined, longxuAuth)).status, 403);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, longxuAuth)).status, 403);

  // 4. 门店跨店 403（万秀店令牌操作龙圩店资源）
  assert.equal((await call('/api/orders?storeId=longxu', undefined, wanxiuAuth)).status, 403);
  assert.equal((await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pos-wanxiu-001',
    requestId: 'cross-store-pos-001',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, wanxiuAuth)).status, 403);
  assert.equal((await call('/api/orders/' + longxuOrder.id + '/status', { status: 'preparing' }, wanxiuAuth)).status, 403);
  assert.equal((await call('/api/orders/' + longxuOrder.id + '/refund', {}, wanxiuAuth)).status, 403);
  assert.equal((await call('/api/procurement?storeId=longxu', undefined, wanxiuAuth)).status, 403);
  assert.equal((await call('/api/procurement', {
    storeId: 'longxu',
    requestId: 'cross-store-po-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, wanxiuAuth)).status, 403);
  // 万秀店省略 storeId 查订单也只看到万秀店，看不到龙圩店
  const wanxiuOrders = await call('/api/orders', undefined, wanxiuAuth);
  assert.equal(wanxiuOrders.status, 200);
  assert.ok(wanxiuOrders.data.orders.every(o => o.storeId === 'wanxiu'));

  // 5. 顾客（无令牌及顾客令牌）调门店 403
  for (const h of [{}, customerTokenAuth]) {
    assert.equal((await call('/api/orders?storeId=longxu', undefined, h)).status, 403);
    assert.equal((await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'client-alpha-001',
      requestId: 'cust-pos-attempt-' + Object.keys(h).length,
      channel: 'pos',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, h)).status, 403);
    assert.equal((await call('/api/orders/' + longxuOrder.id + '/status', { status: 'preparing' }, h)).status, 403);
    assert.equal((await call('/api/orders/' + longxuOrder.id + '/refund', {}, h)).status, 403);
    assert.equal((await call('/api/procurement', undefined, h)).status, 403);
    assert.equal((await call('/api/procurement', { requestId: 'cust-po-001', items: [{ productId: 'rice-pho', qty: 1 }] }, h)).status, 403);
    assert.equal((await call('/api/hq', undefined, h)).status, 403);
  }

  // 6. 顾客端按 clientId 过滤匹配订单（仅验证不同 clientId 的过滤匹配，不代表真实身份隔离）
  const ownList = await call('/api/orders?clientId=client-alpha-001');
  assert.equal(ownList.status, 200);
  assert.equal(ownList.data.orders.length, 1);
  assert.equal(ownList.data.orders[0].id, longxuOrder.id);

  const otherList = await call('/api/orders?clientId=client-beta-002');
  assert.equal(otherList.status, 200);
  assert.equal(otherList.data.orders.length, 0);

  // 总部可看全部两店数据
  const hqAll = await call('/api/orders', undefined, hqAuth);
  assert.equal(hqAll.status, 200);
  assert.ok(hqAll.data.orders.some(o => o.storeId === 'longxu'));
  assert.ok(hqAll.data.orders.some(o => o.storeId === 'wanxiu'));
});

test('环境变量自定义账号密码、错密码401、登出后令牌失效403与正常三端全流程', async t => {
  const customEnv = {
    STORE_LONGXU_USER: 'custom-longxu-user',
    STORE_LONGXU_PASS: 'custom-longxu-secret',
    STORE_WANXIU_USER: 'custom-wanxiu-user',
    STORE_WANXIU_PASS: 'custom-wanxiu-secret',
    HQ_USER: 'custom-hq-user',
    HQ_PASS: 'custom-hq-secret',
    AUTH_USERS_JSON: JSON.stringify([
      {
        username: 'custom-customer-e2e',
        passwordHash: hashPassword('custom-cust-secret-01'),
        roles: ['customer'],
      },
    ]),
  };
  const { setTime, call } = await startServer(t, { initial: '2026-12-16T04:00:00Z', env: customEnv });

  // 默认密码在配置了环境变量后应被拒绝（401）
  assert.equal((await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  })).status, 401);
  assert.equal((await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  })).status, 401);

  // 自定义环境变量账号登录成功
  const sLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: customEnv.STORE_LONGXU_USER,
    password: customEnv.STORE_LONGXU_PASS,
  });
  const hLogin = await call('/api/auth/hq/login', {
    username: customEnv.HQ_USER,
    password: customEnv.HQ_PASS,
  });
  assert.equal(sLogin.status, 200);
  assert.equal(hLogin.status, 200);
  const storeAuth = { authorization: 'Bearer ' + sLogin.data.token };
  let hqAuth = { authorization: 'Bearer ' + hLogin.data.token };

  // 正常三端流程：
  // 1) 非演示模式下顾客先登录顾客会话，再下单并模拟付款
  const cLogin = await call('/api/auth/login', {
    role: 'customer',
    username: 'custom-customer-e2e',
    password: 'custom-cust-secret-01',
  });
  assert.equal(cLogin.status, 200);
  const custAuth = { authorization: 'Bearer ' + cLogin.data.token };
  const { data: order } = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-e2e-001',
    requestId: 'e2e-order-001',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  }, custAuth);
  assert.equal(order.totalFen, 2300);
  assert.equal((await call('/api/orders/' + order.id + '/pay', { clientId: 'client-e2e-001' }, custAuth)).data.status, 'paid');
  assert.equal((await call('/api/orders?clientId=client-e2e-001', undefined, custAuth)).data.orders[0].status, 'paid');

  // 2) 门店工作台接单推进并提交采购单与模拟余额付款
  for (const st of ['preparing', 'ready', 'completed']) {
    assert.equal((await call('/api/orders/' + order.id + '/status', { status: st }, storeAuth)).data.status, st);
  }
  const { data: po } = await call('/api/procurement', {
    requestId: 'e2e-po-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, storeAuth);
  assert.equal(po.approvalStatus, 'pending');
  assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, storeAuth)).status, 409);
  assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hqAuth)).data.approvalStatus, 'approved');
  assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, storeAuth)).data.paymentStatus, 'paid');

  // 3) 总部推进供货配送、修改宣传文案并次日执行 T+1 模拟结算
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hqAuth)).data.deliveryStatus, 'packed');
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hqAuth)).data.deliveryStatus, 'in_transit');
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, hqAuth)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, hqAuth)).data.deliveryStatus, 'delivered');
  assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', { items: [{ productId: 'rice-pho', acceptedQty: 1 }] }, storeAuth)).data.order.deliveryStatus, 'received');

  setTime('2026-12-17T04:00:00Z');
  // 跨 24h 后原会话已过期，重新登录后继续次日结算
  const hLoginDay2 = await call('/api/auth/hq/login', {
    username: customEnv.HQ_USER,
    password: customEnv.HQ_PASS,
  });
  assert.equal(hLoginDay2.status, 200);
  hqAuth = { authorization: 'Bearer ' + hLoginDay2.data.token };
  const settled = await call('/api/hq/settle', { date: bizDate(new Date('2026-12-17T04:00:00Z')) }, hqAuth);
  assert.equal(settled.status, 200);
  assert.ok(settled.data.batches.some(b => b.storeId === 'longxu'));

  // 登出后原令牌立即失效（403）
  assert.equal((await call('/api/auth/logout', {}, hqAuth)).status, 200);
  assert.equal((await call('/api/hq', undefined, hqAuth)).status, 403);
  assert.equal((await call('/api/auth/me', undefined, hqAuth)).status, 401);
});

test('网页与小程序全站不再裸用 ¥ 符号且使用「元」与「人民币 RMB」', () => {
  const files = [
    'web/index.html',
    'web/store.html',
    'web/hq.html',
    'web/common.js',
    'web/app.js',
    'web/store.js',
    'web/hq.js',
    'miniprogram/pages/home/index.js',
    'miniprogram/pages/home/index.wxml',
  ];
  for (const rel of files) {
    const content = readFileSync(resolve(root, rel), 'utf8');
    assert.doesNotMatch(content, /[¥￥]/, rel + ' 不得包含裸 ¥/￥ 符号');
  }
  const mpWxml = readFileSync(resolve(root, 'miniprogram/pages/home/index.wxml'), 'utf8');
  assert.match(mpWxml, /元/);
  assert.match(mpWxml, /人民币 RMB/);
});

test('P0-01 门店账号绑定：按店独立配置与映射、龙圩登万秀403、篡改storeId403、失败不发令牌', async t => {
  const env = {
    STORE_LONGXU_USER: 'lx-manager',
    STORE_LONGXU_PASS: 'lx-secret-901',
    STORE_WANXIU_USER: 'wx-manager',
    STORE_WANXIU_PASS: 'wx-secret-902',
  };
  const { call } = await startServer(t, { env });

  // 龙圩账号登录龙圩 -> 200
  const okLx = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: env.STORE_LONGXU_USER,
    password: env.STORE_LONGXU_PASS,
  });
  assert.equal(okLx.status, 200);
  assert.equal(okLx.data.storeId, 'longxu');
  assert.ok(okLx.data.token);

  // 龙圩账号尝试登录万秀 -> 403 且不发令牌
  const crossWx = await call('/api/auth/store/login', {
    storeId: 'wanxiu',
    username: env.STORE_LONGXU_USER,
    password: env.STORE_LONGXU_PASS,
  });
  assert.equal(crossWx.status, 403);
  assert.equal(crossWx.data.token, undefined);

  // 龙圩账号通过统一登录口尝试登录万秀 -> 403 且不发令牌
  const crossUnified = await call('/api/auth/login', {
    role: 'store',
    storeId: 'wanxiu',
    username: env.STORE_LONGXU_USER,
    password: env.STORE_LONGXU_PASS,
  });
  assert.equal(crossUnified.status, 403);
  assert.equal(crossUnified.data.token, undefined);

  // 篡改 storeId（不存在门店/非法门店）-> 403 且不发令牌
  const tampered = await call('/api/auth/store/login', {
    storeId: 'tampered-store-id',
    username: env.STORE_LONGXU_USER,
    password: env.STORE_LONGXU_PASS,
  });
  assert.equal(tampered.status, 403);
  assert.equal(tampered.data.token, undefined);

  // 万秀账号登录龙圩 -> 403 且不发令牌
  const crossLx = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: env.STORE_WANXIU_USER,
    password: env.STORE_WANXIU_PASS,
  });
  assert.equal(crossLx.status, 403);
  assert.equal(crossLx.data.token, undefined);

  // 服务端配置映射 STORE_ACCOUNTS 同样严格校验授权门店，且失败时 sessions 数量不增加
  const auth = createAuth({
    STORE_ACCOUNTS: JSON.stringify({
      longxu: { user: 'map-lx', pass: 'map-lx-pass-01' },
      wanxiu: { user: 'map-wx', pass: 'map-wx-pass-02' },
    }),
  });
  assert.equal(auth.sessionCount(), 0);
  assert.throws(
    () => auth.login('store', { storeId: 'wanxiu', username: 'map-lx', password: 'map-lx-pass-01' }),
    err => err.status === 403
  );
  assert.throws(
    () => auth.login('store', { storeId: 'forged', username: 'map-lx', password: 'map-lx-pass-01' }),
    err => err.status === 403
  );
  assert.throws(
    () => auth.login('store', { storeId: 'longxu', username: 'map-lx', password: 'wrong-password' }),
    err => err.status === 401
  );
  assert.equal(auth.sessionCount(), 0);
  const issued = auth.login('store', { storeId: 'longxu', username: 'map-lx', password: 'map-lx-pass-01' });
  assert.equal(issued.storeId, 'longxu');
  assert.equal(auth.sessionCount(), 1);
});

test('P0-02 付款越权与渠道绕过：按角色判权、门店以mini渠道跨店下单403、拒绝后订单/库存/流水不变', async t => {
  const env = {
    ...TEST_DEMO_ENV, DEMO_MODE: '1',
  };
  const { call } = await startServer(t, { initial: '2026-12-16T04:00:00Z', env });

  const login = async (path, body) => {
    const r = await call(path, body);
    assert.equal(r.status, 200);
    return { authorization: 'Bearer ' + r.data.token };
  };
  const lxAuth = await login('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const wxAuth = await login('/api/auth/store/login', {
    storeId: 'wanxiu',
    username: DEMO_CREDENTIALS.stores.wanxiu.user,
    password: DEMO_CREDENTIALS.stores.wanxiu.pass,
  });
  const hqAuth = await login('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const logisticsAuth = await login('/api/auth/logistics/login', {
    username: DEMO_CREDENTIALS.logistics.user,
    password: DEMO_CREDENTIALS.logistics.pass,
  });

  // 顾客 A 在龙圩店下未付款 mini 单；顾客 B 在万秀店下未付款 mini 单；龙圩店建未付款 pos 单（故意复用顾客 A 的 clientId）
  const lxMini = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'cust-a-0001',
    requestId: 'p002-lx-mini-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;
  const wxMini = (await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'cust-b-0002',
    requestId: 'p002-wx-mini-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;
  const lxPos = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'cust-a-0001',
    requestId: 'p002-lx-pos-01',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxAuth)).data;

  // 记录拒绝前的快照（订单状态、库存、当日流水）
  const snap = async () => {
    const [lxCat, wxCat, lxOrders, wxOrders, hqDay] = await Promise.all([
      call('/api/catalog?storeId=longxu'),
      call('/api/catalog?storeId=wanxiu'),
      call('/api/orders?storeId=longxu', undefined, lxAuth),
      call('/api/orders?storeId=wanxiu', undefined, wxAuth),
      call('/api/hq?date=2026-12-16', undefined, hqAuth),
    ]);
    return {
      lxStock: lxCat.data.stockGrams,
      wxStock: wxCat.data.stockGrams,
      lxOrderCount: lxOrders.data.orders.length,
      wxOrderCount: wxOrders.data.orders.length,
      lxMiniStatus: lxOrders.data.orders.find(o => o.id === lxMini.id)?.status,
      lxPosStatus: lxOrders.data.orders.find(o => o.id === lxPos.id)?.status,
      wxMiniStatus: wxOrders.data.orders.find(o => o.id === wxMini.id)?.status,
      ledgerCount: hqDay.data.ledger.length,
    };
  };
  const before = await snap();
  assert.equal(before.lxMiniStatus, 'pending_payment');
  assert.equal(before.lxPosStatus, 'pending_payment');
  assert.equal(before.wxMiniStatus, 'pending_payment');
  assert.equal(before.ledgerCount, 0);

  // 1) 配送员禁止零售付款（即使携带本人 clientId 也 403）
  assert.equal((await call('/api/orders/' + lxMini.id + '/pay', { clientId: 'cust-a-0001' }, logisticsAuth)).status, 403);
  // 2) 万秀门店不能代付龙圩 mini 订单（即使携带顾客 clientId 也 403）
  assert.equal((await call('/api/orders/' + lxMini.id + '/pay', { clientId: 'cust-a-0001' }, wxAuth)).status, 403);
  // 3) 万秀门店不能代付龙圩 pos 订单
  assert.equal((await call('/api/orders/' + lxPos.id + '/pay', {}, wxAuth)).status, 403);
  // 4) 不同 clientId 不能代付他人 mini 订单（仅验证 clientId 匹配，不代表真实身份隔离）
  assert.equal((await call('/api/orders/' + lxMini.id + '/pay', { clientId: 'cust-b-0002' })).status, 403);
  // 5) 顾客端不能支付 POS 订单（即使 clientId 相同也 403）
  assert.equal((await call('/api/orders/' + lxPos.id + '/pay', { clientId: 'cust-a-0001' })).status, 403);
  // 6) 已认证万秀门店不得改 channel='mini' 或省略 channel 绕过门店归属建龙圩订单（403）
  assert.equal((await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'bypass-attempt-01',
    requestId: 'bypass-mini-01',
    channel: 'mini',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, wxAuth)).status, 403);
  assert.equal((await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'bypass-attempt-02',
    requestId: 'bypass-default-02',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, wxAuth)).status, 403);
  // 7) 配送员不能以 mini 渠道建单（403）
  assert.equal((await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'courier-attempt-01',
    requestId: 'courier-mini-01',
    channel: 'mini',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, logisticsAuth)).status, 403);

  // 全部越权被拒后，订单、库存、流水必须严格不变
  const after = await snap();
  assert.deepEqual(after, before);

  // 正向验证：龙圩门店付龙圩 POS、总部（全门店管理员）付龙圩 mini、顾客携带匹配 clientId 付万秀 mini 均成功
  assert.equal((await call('/api/orders/' + lxPos.id + '/pay', {}, lxAuth)).status, 200);
  assert.equal((await call('/api/orders/' + lxMini.id + '/pay', {}, hqAuth)).status, 200);
  assert.equal((await call('/api/orders/' + wxMini.id + '/pay', { clientId: 'cust-b-0002' })).status, 200);
});

test('P0-03 总部明确为全门店管理员（已移除HQ_STORES），保留门店严格归属隔离与角色隔离', async t => {
  // 即便环境仍残留 HQ_STORES=longxu，也不再生效；总部统一为全门店管理员（区域分级授权留待 v0.6 RBAC）
  const { call } = await startServer(t, {
    initial: '2026-12-16T04:00:00Z',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', HQ_STORES: 'longxu' },
  });

  const loginLx = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const loginWx = await call('/api/auth/store/login', {
    storeId: 'wanxiu',
    username: DEMO_CREDENTIALS.stores.wanxiu.user,
    password: DEMO_CREDENTIALS.stores.wanxiu.pass,
  });
  const loginHq = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const loginLogistics = await call('/api/auth/logistics/login', {
    username: DEMO_CREDENTIALS.logistics.user,
    password: DEMO_CREDENTIALS.logistics.pass,
  });
  assert.equal(loginLx.status, 200);
  assert.equal(loginWx.status, 200);
  assert.equal(loginHq.status, 200);
  assert.equal(loginLogistics.status, 200);
  assert.equal(loginHq.data.storeIds, undefined, '总部登录响应不应再暴露 HQ_STORES 范围字段');

  const lxAuth = { authorization: 'Bearer ' + loginLx.data.token };
  const wxAuth = { authorization: 'Bearer ' + loginWx.data.token };
  const hqAuth = { authorization: 'Bearer ' + loginHq.data.token };
  const logisticsAuth = { authorization: 'Bearer ' + loginLogistics.data.token };

  const hqMe = await call('/api/auth/me', undefined, hqAuth);
  assert.equal(hqMe.status, 200);
  assert.equal(hqMe.data.role, 'hq');
  assert.equal(hqMe.data.storeIds, undefined, '总部 /api/auth/me 不应再暴露 storeIds 限制');

  // 总部作为全门店管理员，可在龙圩与万秀两店均完成查询、下单、付款、改态、退款及供货/账本管理
  const wxOrderByHq = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'hq-pos-wanxiu-01',
    requestId: 'p003-hq-wx-01',
    channel: 'pos',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, hqAuth);
  assert.equal(wxOrderByHq.status, 200);
  assert.equal((await call('/api/orders/' + wxOrderByHq.data.id + '/pay', {}, hqAuth)).status, 200);
  assert.equal((await call('/api/orders/' + wxOrderByHq.data.id + '/status', { status: 'preparing' }, hqAuth)).status, 200);
  assert.equal((await call('/api/orders/' + wxOrderByHq.data.id + '/refund', {}, hqAuth)).status, 200);

  const hqWxOrders = await call('/api/orders?storeId=wanxiu', undefined, hqAuth);
  assert.equal(hqWxOrders.status, 200);
  assert.ok(hqWxOrders.data.orders.some(o => o.id === wxOrderByHq.data.id));
  assert.equal((await call('/api/hq?date=2026-12-16', undefined, hqAuth)).status, 200);
  assert.equal((await call('/api/supply/overview', undefined, hqAuth)).status, 200);

  // 角色隔离保留：总部禁止调用门店专属采购/付款/签收/取消接口（403）
  const lxPo = await call('/api/procurement', {
    requestId: 'p003-lx-po-01',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, lxAuth);
  assert.equal(lxPo.status, 200);
  assert.equal((await call('/api/procurement', undefined, hqAuth)).status, 403);
  assert.equal((await call('/api/procurement', { requestId: 'p003-hq-po-01', items: [{ productId: 'rice-pho', qty: 1 }] }, hqAuth)).status, 403);
  assert.equal((await call('/api/supply/orders/' + lxPo.data.id + '/pay', { action: 'wallet' }, hqAuth)).status, 403);
  assert.equal((await call('/api/supply/orders/' + lxPo.data.id + '/cancel', {}, hqAuth)).status, 403);
  assert.equal((await call('/api/supply/orders/' + lxPo.data.id + '/receipt', { items: [{ productId: 'rice-pho', acceptedQty: 1 }] }, hqAuth)).status, 403);

  // 门店严格归属隔离与配送角色隔离均完整保留（403）
  assert.equal((await call('/api/orders?storeId=wanxiu', undefined, lxAuth)).status, 403);
  assert.equal((await call('/api/orders/' + wxOrderByHq.data.id + '/status', { status: 'ready' }, lxAuth)).status, 403);
  assert.equal((await call('/api/procurement?storeId=longxu', undefined, wxAuth)).status, 403);
  assert.equal((await call('/api/hq', undefined, lxAuth)).status, 403);
  assert.equal((await call('/api/hq', undefined, logisticsAuth)).status, 403);
  assert.equal((await call('/api/orders', undefined, logisticsAuth)).status, 403);

  // README 已移除 HQ_STORES 说明，并明确总部为全门店管理员、区域分级授权留待 v0.6 RBAC
  const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /HQ_STORES/);
  assert.match(readme, /全门店管理员/);
  assert.match(readme, /区域分级授权.*v0\.6\s*RBAC/);
});

test('P1-01 顾客查单仅返回mini渠道且禁止查POS，仅验证不同clientId过滤匹配（不代表真实身份隔离），README注明v0.6', async t => {
  const { call } = await startServer(t, { initial: '2026-12-16T04:00:00Z', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  const lxLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const lxAuth = { authorization: 'Bearer ' + lxLogin.data.token };
  const hqLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const hqAuth = { authorization: 'Bearer ' + hqLogin.data.token };

  // 顾客 A 下 mini 单并付款
  const orderA = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'customer-A-real-01',
    requestId: 'p101-order-a-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;
  assert.equal((await call('/api/orders/' + orderA.id + '/pay', { clientId: 'customer-A-real-01' })).status, 200);

  // 门店创建 POS 单（包括故意使用与顾客 A 相同 clientId 的 POS 单）
  const posSameClient = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'customer-A-real-01',
    requestId: 'p101-pos-same-client',
    channel: 'pos',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxAuth)).data;
  assert.equal((await call('/api/orders/' + posSameClient.id + '/pay', {}, lxAuth)).status, 200);

  const posOwnClient = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pos-counter-001',
    requestId: 'p101-pos-counter',
    channel: 'pos',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, lxAuth)).data;

  // 顾客 B 下未付款 mini 单
  const orderB = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'customer-B-real-02',
    requestId: 'p101-order-b-01',
    items: [{ productId: 'mushroom-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;

  // 传入 clientId A 查单：仅返回匹配 clientId A 的 mini 单，不返回 POS 单（哪怕同 clientId），也不返回 clientId B 的单（仅验证 clientId 过滤匹配，不代表真实身份隔离）
  const listA = await call('/api/orders?clientId=customer-A-real-01');
  assert.equal(listA.status, 200);
  assert.equal(listA.data.orders.length, 1);
  assert.equal(listA.data.orders[0].id, orderA.id);
  assert.equal(listA.data.orders[0].channel, 'mini');

  // 顾客直接传 POS clientId 查单也不得返回 POS 单
  const listPosClient = await call('/api/orders?clientId=pos-counter-001');
  assert.equal(listPosClient.status, 200);
  assert.equal(listPosClient.data.orders.length, 0);

  // 顾客显式查 channel=pos 返回 403
  assert.equal((await call('/api/orders?clientId=customer-A-real-01&channel=pos')).status, 403);

  // 传入 clientId B 查单：仅返回匹配 clientId B 的 mini 单
  const listB = await call('/api/orders?clientId=customer-B-real-02');
  assert.equal(listB.status, 200);
  assert.equal(listB.data.orders.length, 1);
  assert.equal(listB.data.orders[0].id, orderB.id);

  // 传入不匹配的 clientId（A）支付 clientId B 的订单返回 403，且订单与流水不变（仅验证 clientId 过滤匹配，不防冒用、不代表真实身份隔离）
  const ledgerBefore = (await call('/api/hq?date=2026-12-16', undefined, hqAuth)).data.ledger.length;
  assert.equal((await call('/api/orders/' + orderB.id + '/pay', { clientId: 'customer-A-real-01' })).status, 403);
  assert.equal((await call('/api/orders?clientId=customer-B-real-02')).data.orders[0].status, 'pending_payment');
  assert.equal((await call('/api/hq?date=2026-12-16', undefined, hqAuth)).data.ledger.length, ledgerBefore);

  // 顾客端携带与 POS 订单相同的 clientId 也无法支付 POS 订单（403）
  assert.equal((await call('/api/orders/' + posOwnClient.id + '/pay', { clientId: 'pos-counter-001' })).status, 403);

  // 校验 README：明确说明 clientId 非真实身份认证、注明微信身份规划 v0.6、包含三类账号改密说明
  const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
  assert.match(readme, /v0\.6/);
  assert.match(readme, /不是.*真实身份认证|非真实身份认证/);
  assert.match(readme, /STORE_LONGXU_USER/);
  assert.match(readme, /STORE_WANXIU_USER/);
  assert.match(readme, /HQ_USER/);
  assert.match(readme, /LOGISTICS_USER/);
  assert.match(readme, /DEMO_MODE/);
  assert.match(readme, /DISABLE_LOGISTICS_LOGIN/);
});

test('P1-02 非演示模式拒绝默认密码、自定义后默认失效、禁用配送入口与三类不得共用密码', async t => {
  // 1) 未开启 DEMO_MODE 且无环境变量：三类登录全部拒绝（503），不回退默认密码、不发令牌
  const noDemo = await startServer(t, { env: {} });
  const rStore = await noDemo.call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const rHq = await noDemo.call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const rLog = await noDemo.call('/api/auth/logistics/login', {
    username: DEMO_CREDENTIALS.logistics.user,
    password: DEMO_CREDENTIALS.logistics.pass,
  });
  assert.equal(rStore.status, 503);
  assert.equal(rHq.status, 503);
  assert.equal(rLog.status, 503);
  assert.equal(rStore.data.token, undefined);
  assert.equal(rHq.data.token, undefined);
  assert.equal(rLog.data.token, undefined);

  // 2) DEMO_MODE=0 同样拒绝回退默认密码
  const demoOff = await startServer(t, { env: { DEMO_MODE: '0' } });
  assert.equal((await demoOff.call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  })).status, 503);

  // 3) 即使开启 DEMO_MODE=1，自定义覆盖后原默认密码立即失效（401），不完整配置也不回退默认密码（503）
  const customWithDemo = await startServer(t, {
    env: {
      ...TEST_DEMO_ENV, DEMO_MODE: '1',
      STORE_LONGXU_USER: 'lx-prod-1',
      STORE_LONGXU_PASS: 'lx-prod-pass-1',
      HQ_USER: 'hq-prod-1',
      HQ_PASS: 'hq-prod-pass-1',
      LOGISTICS_USER: 'log-only-user-no-pass',
    },
  });
  assert.equal((await customWithDemo.call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  })).status, 401);
  assert.equal((await customWithDemo.call('/api/auth/store/login', {
    storeId: 'longxu',
    username: 'lx-prod-1',
    password: 'lx-prod-pass-1',
  })).status, 200);
  assert.equal((await customWithDemo.call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  })).status, 401);
  assert.equal((await customWithDemo.call('/api/auth/hq/login', {
    username: 'hq-prod-1',
    password: 'hq-prod-pass-1',
  })).status, 200);
  // 仅设 LOGISTICS_USER 未设 LOGISTICS_PASS 不得静默回退默认密码
  assert.equal((await customWithDemo.call('/api/auth/logistics/login', {
    username: 'log-only-user-no-pass',
    password: DEMO_CREDENTIALS.logistics.pass,
  })).status, 503);

  // 4) 试点不用配送登录：DISABLE_LOGISTICS_LOGIN=1 禁用配送登录入口（403）
  const noLogistics = await startServer(t, {
    env: {
      ...TEST_DEMO_ENV, DEMO_MODE: '1',
      DISABLE_LOGISTICS_LOGIN: '1',
      LOGISTICS_USER: 'log-custom',
      LOGISTICS_PASS: 'log-custom-pass',
    },
  });
  const disabledRes1 = await noLogistics.call('/api/auth/logistics/login', {
    username: 'log-custom',
    password: 'log-custom-pass',
  });
  const disabledRes2 = await noLogistics.call('/api/auth/login', {
    role: 'logistics',
    username: 'log-custom',
    password: 'log-custom-pass',
  });
  assert.equal(disabledRes1.status, 403);
  assert.equal(disabledRes2.status, 403);
  assert.equal(disabledRes1.data.token, undefined);

  // 5) 三类账号及各门店之间不得共用密码
  const sharedPassServer = await startServer(t, {
    env: {
      STORE_LONGXU_USER: 'lx-u',
      STORE_LONGXU_PASS: 'shared-secret-xyz',
      HQ_USER: 'hq-u',
      HQ_PASS: 'shared-secret-xyz',
      LOGISTICS_USER: 'log-u',
      LOGISTICS_PASS: 'log-unique-secret',
    },
  });
  assert.equal((await sharedPassServer.call('/api/auth/store/login', {
    storeId: 'longxu',
    username: 'lx-u',
    password: 'shared-secret-xyz',
  })).status, 503);
  assert.equal((await sharedPassServer.call('/api/auth/hq/login', {
    username: 'hq-u',
    password: 'shared-secret-xyz',
  })).status, 503);
  assert.equal((await sharedPassServer.call('/api/auth/logistics/login', {
    username: 'log-u',
    password: 'log-unique-secret',
  })).status, 200);
});

test('P1-03 后端会话：令牌有效期默认<=24h且可配置，过期后/auth/me返回401且受保护接口403', async t => {
  assert.ok(DEFAULT_SESSION_TTL_SECONDS > 0 && DEFAULT_SESSION_TTL_SECONDS <= 24 * 60 * 60);

  // 默认 TTL（<=24h）测试
  const defSrv = await startServer(t, { env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  const defLogin = await defSrv.call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(defLogin.status, 200);
  assert.ok(defLogin.data.ttlSeconds <= 24 * 60 * 60);
  const defAuth = { authorization: 'Bearer ' + defLogin.data.token };
  assert.equal((await defSrv.call('/api/auth/me', undefined, defAuth)).status, 200);
  defSrv.advanceMs(defLogin.data.ttlSeconds * 1000);
  assert.equal((await defSrv.call('/api/auth/me', undefined, defAuth)).status, 401);
  assert.equal((await defSrv.call('/api/hq', undefined, defAuth)).status, 403);

  // 自定义较短 TTL（60s）测试
  const shortSrv = await startServer(t, { env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', SESSION_TTL_SECONDS: '60' } });
  const shortLogin = await shortSrv.call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(shortLogin.status, 200);
  assert.equal(shortLogin.data.ttlSeconds, 60);
  const shortAuth = { authorization: 'Bearer ' + shortLogin.data.token };
  shortSrv.advanceMs(59 * 1000);
  assert.equal((await shortSrv.call('/api/auth/me', undefined, shortAuth)).status, 200);
  shortSrv.advanceMs(1000);
  assert.equal((await shortSrv.call('/api/auth/me', undefined, shortAuth)).status, 401);
  assert.equal((await shortSrv.call('/api/procurement', undefined, shortAuth)).status, 403);
});

test('P1-03 前端会话：登出失败提示未确认并清敏感数据；403校验/auth/me区分过期退登录页与权限拒绝留原页', async t => {
  function makeStorage() {
    const m = new Map();
    return {
      getItem: k => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: k => { m.delete(k); },
    };
  }
  function makePortal(origin, customFetch) {
    const screen = { innerHTML: '' };
    const message = { textContent: '' };
    const sessionBar = { innerHTML: '' };
    const handlers = {};
    const localStorage = makeStorage();
    const sessionStorage = makeStorage();
    const dom = {
      querySelector: q => (q === '#screen' ? screen : q === '#session-bar' ? sessionBar : message),
      querySelectorAll: () => [],
      addEventListener: (k, f) => (handlers[k] ??= []).push(f),
    };
    const ctx = vm.createContext({
      document: dom,
      localStorage,
      sessionStorage,
      crypto,
      Intl,
      confirm: () => true,
      FormData: class FakeFormData {
        constructor(form) { this.entriesMap = form._fields || {}; }
        get(k) { return this.entriesMap[k] ?? null; }
        getAll(k) { return Array.isArray(this.entriesMap[k]) ? this.entriesMap[k] : (this.entriesMap[k] !== undefined ? [this.entriesMap[k]] : []); }
        has(k) { return Object.prototype.hasOwnProperty.call(this.entriesMap, k); }
        entries() { return Object.entries(this.entriesMap)[Symbol.iterator](); }
      },
      console,
      fetch: customFetch || ((path, init) => fetch(origin + path, init)),
    });
    ctx.globalThis = ctx;
    return { screen, message, sessionBar, handlers, localStorage, sessionStorage, ctx };
  }
  async function waitFor(pred) {
    for (let i = 0; i < 80 && !pred(); i++) {
      await new Promise(r => setTimeout(r, 10));
    }
  }

  const srv = await startServer(t, {
    initial: '2026-12-16T04:00:00Z',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', SESSION_TTL_SECONDS: '60' },
  });
  const [commonJs, storeJs, hqJs] = await Promise.all([
    fetch(srv.origin + '/common.js').then(r => r.text()),
    fetch(srv.origin + '/store.js').then(r => r.text()),
    fetch(srv.origin + '/hq.js').then(r => r.text()),
  ]);

  // 准备一笔万秀店已支付订单，用于触发龙圩门店跨店操作的真实权限拒绝 403
  const wxOrder = (await srv.call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'cust-wx-for-403',
    requestId: 'p103-wx-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;
  assert.equal((await srv.call('/api/orders/' + wxOrder.id + '/pay', { clientId: 'cust-wx-for-403' })).status, 200);

  // --- 门店端测试 ---
  let failLogout = false;
  const storeFetchLog = [];
  const sEnv = makePortal(srv.origin, async (path, init) => {
    storeFetchLog.push(path);
    if (failLogout && path === '/api/auth/logout') {
      throw new Error('模拟网络中断');
    }
    return fetch(srv.origin + path, init);
  });
  vm.runInContext(commonJs, sEnv.ctx);
  vm.runInContext(storeJs, sEnv.ctx);
  await waitFor(() => /门店工作台登录/.test(sEnv.screen.innerHTML));

  // 登录龙圩门店
  await sEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'store-login',
      matches: () => false,
      _fields: {
        storeId: 'longxu',
        username: DEMO_CREDENTIALS.stores.longxu.user,
        password: DEMO_CREDENTIALS.stores.longxu.pass,
      },
    },
  });
  assert.ok(sEnv.sessionStorage.getItem('hfStoreSession'));
  assert.match(sEnv.screen.innerHTML, /工厂采购商城/);

  // 1) 门店端 403 但会话有效（尝试改万秀店订单状态）-> 校验 /auth/me(200)，不退登录页，保留会话并提示权限拒绝
  storeFetchLog.length = 0;
  await sEnv.handlers.click[0]({
    target: {
      closest: () => ({ type: 'button', dataset: { status: 'preparing', id: wxOrder.id } }),
    },
  });
  assert.ok(storeFetchLog.includes('/api/auth/me'), '门店端 403 时应调用 /api/auth/me 校验会话');
  assert.ok(sEnv.sessionStorage.getItem('hfStoreSession'), '权限拒绝时不得误清有效会话');
  assert.match(sEnv.screen.innerHTML, /工厂采购商城/, '权限拒绝时应留在工作台');
  assert.match(sEnv.message.textContent, /权限拒绝/);

  // 2) 门店端登出失败 -> 明确提示未确认，同时清除本地令牌与敏感画面
  failLogout = true;
  await sEnv.handlers.click[0]({
    target: {
      closest: () => ({ id: 'logout-btn', type: 'button', dataset: {} }),
    },
  });
  assert.equal(sEnv.sessionStorage.getItem('hfStoreSession'), null, '登出失败仍必须清除本地令牌');
  assert.match(sEnv.screen.innerHTML, /门店工作台登录/, '登出失败后应返回登录页清除工作台内容');
  assert.match(sEnv.message.textContent, /未确认/);
  assert.match(sEnv.message.textContent, /已清除/);
  failLogout = false;

  // 3) 门店端会话过期触发 403 -> 校验 /auth/me(401) -> 清除数据并退回登录页
  await sEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'store-login',
      matches: () => false,
      _fields: {
        storeId: 'longxu',
        username: DEMO_CREDENTIALS.stores.longxu.user,
        password: DEMO_CREDENTIALS.stores.longxu.pass,
      },
    },
  });
  assert.ok(sEnv.sessionStorage.getItem('hfStoreSession'));
  srv.advanceMs(61 * 1000);
  storeFetchLog.length = 0;
  await sEnv.handlers.click[0]({
    target: {
      closest: () => ({ type: 'button', dataset: { status: 'preparing', id: wxOrder.id } }),
    },
  });
  assert.ok(storeFetchLog.includes('/api/auth/me'), '门店端过期 403 时应调用 /api/auth/me');
  assert.equal(sEnv.sessionStorage.getItem('hfStoreSession'), null, '过期后应清除本地令牌');
  assert.match(sEnv.screen.innerHTML, /门店工作台登录/, '过期后应退回登录页');
  assert.match(sEnv.message.textContent, /失效|过期/);

  // --- 总部端测试 ---
  let failHqLogout = false;
  let forceHqForbidden = false;
  const hqFetchLog = [];
  const hEnv = makePortal(srv.origin, async (path, init) => {
    hqFetchLog.push(path);
    if (failHqLogout && path === '/api/auth/logout') {
      return new Response(JSON.stringify({ error: '网关超时' }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    if (forceHqForbidden && path === '/api/hq/settle') {
      return new Response(JSON.stringify({ error: '当前操作权限不足' }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return fetch(srv.origin + path, init);
  });
  vm.runInContext(commonJs, hEnv.ctx);
  vm.runInContext(hqJs, hEnv.ctx);
  await waitFor(() => /总部运营登录/.test(hEnv.screen.innerHTML));

  // 登录总部（全门店管理员）
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  assert.ok(hEnv.sessionStorage.getItem('hfHqSession'));
  assert.match(hEnv.screen.innerHTML, /工厂供货与配送/);

  // 1) 总部端收到 403 但会话仍有效 -> 校验真实 /api/auth/me(200)，留原页并提示权限拒绝
  forceHqForbidden = true;
  hqFetchLog.length = 0;
  await hEnv.handlers.click[0]({
    target: {
      closest: () => ({ id: 'settle', type: 'button', dataset: {} }),
    },
  });
  forceHqForbidden = false;
  assert.ok(hqFetchLog.includes('/api/auth/me'), '总部端 403 时应调用 /api/auth/me');
  assert.ok(hEnv.sessionStorage.getItem('hfHqSession'), '总部权限拒绝时不得误清有效会话');
  assert.match(hEnv.screen.innerHTML, /工厂供货与配送/);
  assert.match(hEnv.message.textContent, /权限拒绝/);

  // 2) 总部端登出失败 -> 提示未确认且清本地数据回登录页
  failHqLogout = true;
  await hEnv.handlers.click[0]({
    target: {
      closest: () => ({ id: 'logout-btn', type: 'button', dataset: {} }),
    },
  });
  assert.equal(hEnv.sessionStorage.getItem('hfHqSession'), null);
  assert.match(hEnv.screen.innerHTML, /总部运营登录/);
  assert.match(hEnv.message.textContent, /未确认/);
  assert.match(hEnv.message.textContent, /已清除/);
  failHqLogout = false;

  // 3) 总部端会话过期触发 403 -> 校验 /auth/me(401) -> 清数据退回登录页
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  assert.ok(hEnv.sessionStorage.getItem('hfHqSession'));
  srv.advanceMs(61 * 1000);
  hqFetchLog.length = 0;
  await hEnv.handlers.click[0]({
    target: {
      closest: () => ({ id: 'settle', type: 'button', dataset: {} }),
    },
  });
  assert.ok(hqFetchLog.includes('/api/auth/me'), '总部端过期 403 时应调用 /api/auth/me');
  assert.equal(hEnv.sessionStorage.getItem('hfHqSession'), null);
  assert.match(hEnv.screen.innerHTML, /总部运营登录/);
  assert.match(hEnv.message.textContent, /失效|过期/);
});
