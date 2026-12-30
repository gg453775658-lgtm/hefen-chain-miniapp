import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDemoServer } from '../server/index.mjs';

import { emptyState, createOrder, payOrder, refundOrder, settle, hqView, bizDate } from '../server/model.mjs';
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
test('历史未结流水纳入、当日付款订单数口径与汇总待结算同实际结算批次金额一致', () => {
  const state = emptyState();
  // Day 1: 龙圩付 1 笔(4600分) + 创建 1 笔待付(1600分，次日才付)，万秀付 1 笔(3200分)
  const lxDay1 = createOrder(state, { ...normalOrder, requestId: 'hist-lx-day1-paid' }, t1);
  payOrder(state, lxDay1, t1);
  const lxCrossPay = createOrder(state, {
    storeId: 'longxu', clientId: 'consumer-longxu', requestId: 'hist-lx-cross-pay',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, t1);
  const wxDay1 = createOrder(state, {
    storeId: 'wanxiu', clientId: 'consumer-wanxiu', requestId: 'hist-wx-day1-paid',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
  }, t1);
  payOrder(state, wxDay1, t1);

  // Day 2: 不运行结算；龙圩完成跨日付款(1600分) + 新付 1 笔(2300分) + 留 1 笔待付款(不计入付款订单数)
  payOrder(state, lxCrossPay, t2);
  const lxDay2 = createOrder(state, {
    ...normalOrder, requestId: 'hist-lx-day2-paid',
    items: [{ ...normalOrder.items[0], qty: 1 }],
  }, t2);
  payOrder(state, lxDay2, t2);
  createOrder(state, {
    ...normalOrder, requestId: 'hist-lx-day2-unpaid',
    items: [{ ...normalOrder.items[0], qty: 1 }],
  }, t2);

  // 校验当日付款订单数口径与收银金额一致（按 paidBusinessDate，不含未付款订单）
  const view1 = hqView(state, bizDate(t1));
  assert.equal(view1.storeSummaries.find(s => s.storeId === 'longxu').paidOrderCount, 1);
  assert.equal(view1.storeSummaries.find(s => s.storeId === 'wanxiu').paidOrderCount, 1);
  assert.equal(view1.summary.paidOrderCount, 2);

  const view2 = hqView(state, bizDate(t2));
  const lxView2 = view2.storeSummaries.find(s => s.storeId === 'longxu');
  assert.equal(lxView2.paidOrderCount, 2);
  assert.equal(lxView2.orderCount, 3);
  assert.equal(lxView2.salesFen, 3900);
  assert.equal(lxView2.pendingFen, 4600);

  // Day 3: 历史未结流水（Day 1 + Day 2）全部纳入各门店待结算金额
  const before3 = hqView(state, bizDate(t3));
  const lxBefore3 = before3.storeSummaries.find(s => s.storeId === 'longxu');
  const wxBefore3 = before3.storeSummaries.find(s => s.storeId === 'wanxiu');
  assert.equal(lxBefore3.pendingFen, 8500);
  assert.equal(wxBefore3.pendingFen, 3200);
  assert.equal(before3.summary.pendingFen, 11700);
  assert.ok(Number.isInteger(lxBefore3.pendingFen) && Number.isInteger(wxBefore3.pendingFen));

  // 执行 Day 3 结算：各门店实际批次净额与汇总待结算金额完全一致
  const batches3 = settle(state, bizDate(t3), t3);
  assert.equal(batches3.length, 2);
  for (const storeStat of before3.storeSummaries) {
    const batch = batches3.find(b => b.storeId === storeStat.storeId);
    assert.ok(batch);
    assert.equal(batch.netFen, storeStat.pendingFen);
  }
  assert.equal(batches3.reduce((a, b) => a + b.netFen, 0), before3.summary.pendingFen);

  // 结算后当日待结算归零，已结算金额与批次一致
  const after3 = hqView(state, bizDate(t3));
  assert.equal(after3.summary.pendingFen, 0);
  assert.equal(after3.summary.settledFen, 11700);
  assert.equal(after3.storeSummaries.find(s => s.storeId === 'longxu').settledFen, 8500);
  assert.equal(after3.storeSummaries.find(s => s.storeId === 'wanxiu').settledFen, 3200);
});
test('跨日退款抵扣（结算前冲销与结算后负额结转抵扣）下汇总待结算与实际结算批次一致', () => {
  const state = emptyState();
  // Day 1: 龙圩两笔付款 4600 + 2300
  const o1 = createOrder(state, { ...normalOrder, requestId: 'xref-lx-o1' }, t1);
  payOrder(state, o1, t1);
  const o2 = createOrder(state, {
    ...normalOrder, requestId: 'xref-lx-o2',
    items: [{ ...normalOrder.items[0], qty: 1 }],
  }, t1);
  payOrder(state, o2, t1);

  // Day 2 结算前：跨日退掉 o1(4600)，汇总待结算应自动抵扣为 2300
  refundOrder(state, o1, t2);
  const view2 = hqView(state, bizDate(t2));
  const lxView2 = view2.storeSummaries.find(s => s.storeId === 'longxu');
  assert.equal(lxView2.pendingFen, 2300);
  assert.equal(lxView2.carryFen, 0);
  const b2 = settle(state, bizDate(t2), t2);
  assert.equal(b2.length, 1);
  assert.equal(b2[0].netFen, lxView2.pendingFen);
  assert.equal(b2[0].salesFen, 6900);
  assert.equal(b2[0].refundsFen, 4600);

  // Day 2 结算后：再退已结算订单 o2(2300)，同日万秀付款 3200
  refundOrder(state, o2, t2);
  const wx = createOrder(state, {
    storeId: 'wanxiu', clientId: 'consumer-wanxiu', requestId: 'xref-wx-o1',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
  }, t2);
  payOrder(state, wx, t2);

  // Day 3: 龙圩净额为负(-2300)不打款并结转 carryFen=2300，万秀待结算 3200
  const view3 = hqView(state, bizDate(t3));
  const lxView3 = view3.storeSummaries.find(s => s.storeId === 'longxu');
  const wxView3 = view3.storeSummaries.find(s => s.storeId === 'wanxiu');
  assert.equal(lxView3.pendingFen, 0);
  assert.equal(lxView3.carryFen, 2300);
  assert.equal(wxView3.pendingFen, 3200);
  assert.equal(view3.summary.pendingFen, 3200);
  assert.equal(view3.summary.carryFen, 2300);

  const b3 = settle(state, bizDate(t3), t3);
  assert.deepEqual(b3.map(b => b.storeId), ['wanxiu']);
  assert.equal(b3[0].netFen, wxView3.pendingFen);

  // Day 3 龙圩新付 6900，Day 4 抵扣结转退款 2300 后待结算与实际批次均为 4600
  const o3 = createOrder(state, {
    ...normalOrder, requestId: 'xref-lx-o3',
    items: [{ ...normalOrder.items[0], qty: 3 }],
  }, t3);
  payOrder(state, o3, t3);

  const view4 = hqView(state, bizDate(t4));
  const lxView4 = view4.storeSummaries.find(s => s.storeId === 'longxu');
  assert.equal(lxView4.pendingFen, 4600);
  assert.equal(lxView4.carryFen, 0);
  const b4 = settle(state, bizDate(t4), t4);
  assert.equal(b4.length, 1);
  assert.equal(b4[0].storeId, 'longxu');
  assert.equal(b4[0].netFen, lxView4.pendingFen);
  assert.equal(b4[0].salesFen, 6900);
  assert.equal(b4[0].refundsFen, 2300);
  assert.equal(b2[0].netFen, 2300);
});
test('走真实 HTTP 入口完成点单、POS、后厨、采购、首页配置、次日模拟批次和退款', async () => {
  let now = t1;
  const server = createDemoServer({ db: null, now: () => now, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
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
