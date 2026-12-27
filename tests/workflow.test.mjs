import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';
import { emptyState, createOrder, payOrder, refundOrder, settle, bizDate } from '../server/model.mjs';
import { once } from 'node:events';

const t1 = new Date('2026-12-16T04:00:00Z');
const t2 = new Date('2026-12-17T04:00:00Z');
const t3 = new Date('2026-12-18T04:00:00Z');
const t4 = new Date('2026-12-19T04:00:00Z');
const normalOrder = {
  storeId: 'longxu', clientId: 'consumer-longxu', requestId: 'unique-noodle-order',
  items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 2, unitFen: 1 }],
};

test('中国营业日分界采用北京时间', () => {
  assert.equal(bizDate(new Date('2026-12-15T15:59:59Z')), '2026-12-15');
  assert.equal(bizDate(new Date('2026-12-15T16:00:00Z')), '2026-12-16');
});
test('以实际模拟付款日期为 T，而不是下单日', () => {
  const state = emptyState(); const order = createOrder(state, normalOrder, t1);
  payOrder(state, order, t2);
  assert.equal(settle(state, bizDate(t2), t2).length, 0);
  assert.equal(settle(state, bizDate(t3), t3)[0].netFen, 4600);
});
test('结算前全额退款冲销，重复结算不重复记账', () => {
  const state = emptyState(); const order = createOrder(state, normalOrder, t1);
  payOrder(state, order, t1); refundOrder(state, order, t2);
  const a = settle(state, bizDate(t2), t2);
  const [b] = settle(state, bizDate(t2), t2);
  assert.equal(a[0].netFen, 0);
  assert.equal(a[0].id, b.id);
  assert.equal(state.batches.length, 1);
});
test('结算后退款留在新期间，负额不打款且下一批按门店抵扣', () => {
  const state = emptyState(); const order = createOrder(state, normalOrder, t1);
  payOrder(state, order, t1);
  assert.equal(settle(state, bizDate(t2), t2)[0].netFen, 4600);
  refundOrder(state, order, t2);
  const different = createOrder(state, { ...normalOrder, storeId: 'wanxiu', requestId: 'unique-new-order-a' }, t2);
  payOrder(state, different, t2);
  assert.deepEqual(settle(state, bizDate(t3), t3).map(b => b.storeId), ['wanxiu']);
  const newOrder = createOrder(state, { ...normalOrder, requestId: 'unique-new-order-b', items: [{ ...normalOrder.items[0], qty: 3 }] }, t3);
  payOrder(state, newOrder, t3);
  assert.equal(settle(state, bizDate(t4), t4)[0].netFen, 2300);
  assert.equal(state.batches[0].netFen, 4600);
});
test('走真实 HTTP 入口完成点单、POS、后厨、采购、首页配置、次日模拟批次和退款', async () => {
  let now = t1;
  const server = createDemoServer({ db: null, now: () => now, env: { DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (path, body, headers = {}) => {
    const res = await fetch(base + path, body === undefined ? { headers } : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const { status, data } = await api('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(status, 200);
    return { authorization: 'Bearer ' + data.token };
  };
  try {
    let hq = await login('hq');
    let staff = await login('store', 'longxu');
    const other = await login('store', 'wanxiu');

    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/store')).status, 200);
    assert.equal((await fetch(base + '/hq')).status, 200);
    assert.equal((await fetch(base + '/app.js')).status, 200);
    assert.equal((await fetch(base + '/store.js')).status, 200);
    assert.equal((await fetch(base + '/hq.js')).status, 200);

    const { data: menu } = await api('/api/catalog?storeId=longxu');
    assert.equal(menu.store.name, '梧州龙圩店'); assert.equal(menu.products.length, 4);
    assert.equal((await api('/api/orders', { ...normalOrder, items: [{ ...normalOrder.items[0], toppingIds: ['egg', 'egg'] }] })).status, 400);
    const { data: order } = await api('/api/orders', normalOrder);
    assert.equal(order.totalFen, 4600);
    assert.equal((await api('/api/orders', normalOrder)).data.id, order.id);
    assert.equal((await api('/api/orders', { ...normalOrder, note: '改备注' })).status, 409);
    assert.equal((await api('/api/orders/' + order.id + '/pay', { clientId: 'another-client' })).status, 403);
    assert.equal((await api('/api/orders/' + order.id + '/pay', { clientId: normalOrder.clientId })).data.status, 'paid');
    await api('/api/orders/' + order.id + '/pay', { clientId: normalOrder.clientId });
    assert.equal((await api('/api/orders?clientId=' + normalOrder.clientId)).data.orders.length, 1);
    assert.equal((await api('/api/orders?storeId=longxu', undefined, other)).status, 403);
    assert.equal((await api('/api/orders/' + order.id + '/status', { status: 'ready' }, staff)).status, 409);
    for (const status of ['preparing', 'ready', 'completed']) {
      assert.equal((await api('/api/orders/' + order.id + '/status', { status }, staff)).data.status, status);
    }
    const pos = { ...normalOrder, channel: 'pos', requestId: 'unique-pos-order' };
    assert.equal((await api('/api/orders', pos)).status, 403);
    const { data: posOrder } = await api('/api/orders', pos, staff);
    assert.equal(posOrder.channel, 'pos');
    assert.equal((await api('/api/orders/' + posOrder.id + '/pay', {}, staff)).data.status, 'paid');
    const { data: po } = await api('/api/procurement', { requestId: 'procurement-demo-001', items: [{ productId: 'rice-pho', qty: 2 }] }, staff);
    assert.equal(po.totalFen, 9600);
    assert.equal((await api('/api/procurement', undefined, other)).data.orders.length, 0);
    const promo = { active: true, title: '本周招牌鲜汤河粉', kicker: '工厂上新', subtitle: '点好直接取粉', cta: '看菜单' };
    assert.equal((await api('/api/hq/banner', promo, hq)).data.title, promo.title);
    assert.equal((await api('/api/catalog')).data.banner.title, promo.title);
    const today = await api('/api/hq?date=' + bizDate(t1), undefined, hq);
    assert.equal(today.data.summary.salesFen, 9200);
    assert.equal(today.data.ledger.filter(e => e.orderId === order.id).length, 1);
    assert.equal((await api('/api/hq/settle', { date: bizDate(t2) }, hq)).status, 409);
    now = t2;
    hq = await login('hq');
    staff = await login('store', 'longxu');
    const batches = (await api('/api/hq/settle', { date: bizDate(t2) }, hq)).data.batches;
    assert.equal(batches.find(x => x.storeId === 'longxu').netFen, 13200);
    assert.equal((await api('/api/hq/settle', { date: bizDate(t2) }, hq)).data.batches[0].id, batches[0].id);
    assert.equal((await api('/api/orders/' + order.id + '/refund', {}, staff)).data.status, 'refunded');
    assert.equal((await api('/api/orders/' + order.id + '/refund', {}, staff)).data.status, 'refunded');
    assert.equal((await api('/api/hq', undefined, hq)).data.summary.refundsFen, 4600);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
