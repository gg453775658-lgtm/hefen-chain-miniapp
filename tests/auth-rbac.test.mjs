import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';
import { bizDate } from '../server/model.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function startServer(t, { initial = '2026-12-16T04:00:00Z', env } = {}) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, ...(env ? { env } : {}) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const setTime = iso => { time = new Date(iso); };
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { origin, setTime, call };
}

test('越权校验：无令牌/旧x-demo-role/顾客令牌/门店令牌跨权与跨店全部返回403', async t => {
  const { call } = await startServer(t);

  // 登录两家门店与总部
  const loginLongxu = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.store.user,
    password: DEMO_CREDENTIALS.store.pass,
  });
  const loginWanxiu = await call('/api/auth/store/login', {
    storeId: 'wanxiu',
    username: DEMO_CREDENTIALS.store.user,
    password: DEMO_CREDENTIALS.store.pass,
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

  // 6. 顾客只能查自己 clientId 的订单，不能查他人也不能代付他人订单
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
    STORE_USER: 'custom-store-user',
    STORE_PASS: 'custom-store-secret',
    HQ_USER: 'custom-hq-user',
    HQ_PASS: 'custom-hq-secret',
  };
  const { setTime, call } = await startServer(t, { initial: '2026-12-16T04:00:00Z', env: customEnv });

  // 默认密码在配置了环境变量后应被拒绝（401）
  assert.equal((await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.store.user,
    password: DEMO_CREDENTIALS.store.pass,
  })).status, 401);
  assert.equal((await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  })).status, 401);

  // 自定义环境变量账号登录成功
  const sLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: customEnv.STORE_USER,
    password: customEnv.STORE_PASS,
  });
  const hLogin = await call('/api/auth/hq/login', {
    username: customEnv.HQ_USER,
    password: customEnv.HQ_PASS,
  });
  assert.equal(sLogin.status, 200);
  assert.equal(hLogin.status, 200);
  const storeAuth = { authorization: 'Bearer ' + sLogin.data.token };
  const hqAuth = { authorization: 'Bearer ' + hLogin.data.token };

  // 正常三端流程：
  // 1) 顾客下单并模拟付款
  const { data: order } = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-e2e-001',
    requestId: 'e2e-order-001',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(order.totalFen, 2300);
  assert.equal((await call('/api/orders/' + order.id + '/pay', { clientId: 'client-e2e-001' })).data.status, 'paid');
  assert.equal((await call('/api/orders?clientId=client-e2e-001')).data.orders[0].status, 'paid');

  // 2) 门店工作台接单推进并提交采购单与模拟余额付款
  for (const st of ['preparing', 'ready', 'completed']) {
    assert.equal((await call('/api/orders/' + order.id + '/status', { status: st }, storeAuth)).data.status, st);
  }
  const { data: po } = await call('/api/procurement', {
    requestId: 'e2e-po-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, storeAuth);
  assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, storeAuth)).data.paymentStatus, 'paid');

  // 3) 总部推进供货配送、修改宣传文案并次日执行 T+1 模拟结算
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hqAuth)).data.deliveryStatus, 'packed');
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hqAuth)).data.deliveryStatus, 'in_transit');
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, hqAuth)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, hqAuth)).data.deliveryStatus, 'delivered');
  assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', { items: [{ productId: 'rice-pho', acceptedQty: 1 }] }, storeAuth)).data.order.deliveryStatus, 'received');

  setTime('2026-12-17T04:00:00Z');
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
