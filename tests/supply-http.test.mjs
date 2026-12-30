import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createDemoServer } from '../server/index.mjs';


async function demo(t, initial) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const at = value => { time = new Date(value); };
  const call = async (path, body, headers = {}) => {
    const result = await fetch(origin + path, body === undefined ? { headers } : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return [result.status, await result.json()];
  };
  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const [status, data] = await call('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(status, 200);
    return { authorization: 'Bearer ' + data.token };
  };
  const hq = await login('hq');
  const courier = await login('logistics');
  const store = await login('store', 'longxu');
  const other = await login('store', 'wanxiu');
  return { at, call, login, hq, courier, store, other };
}

const order = (requestId, qty = 1) => ({ storeId: 'longxu', clientId: 'customer-test-01', requestId, items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: [], qty }] });

test('真实 HTTP：付款锁配送窗口、跨店隔离、采购签收入库联动与短少模拟冲销', async t => {
  let { at, call, login, hq, courier, store, other } = await demo(t, '2026-12-16T07:59:00Z');
  const cat = async (id = 'longxu') => (await call('/api/catalog?storeId=' + id))[1];
  const po = async () => (await call('/api/procurement', undefined, store))[1];
  const [_, retail] = await call('/api/orders', order('full-retail-basket', 5));
  assert.equal(retail.totalFen, 10500);
  assert.equal((await cat()).stockGrams, 0);
  const oversell = await call('/api/orders', order('blocked-new-basket'));
  assert.equal(oversell[0], 409); assert.equal(oversell[1].code, 'INSUFFICIENT_STOCK');
  assert.equal((await call('/api/orders?clientId=customer-test-01'))[1].orders.length, 1);
  assert.equal((await call('/api/orders/' + retail.id + '/pay', { clientId: 'customer-test-01' }))[0], 200);
  assert.equal((await cat('wanxiu')).stockGrams, 1000);
  const [status, supply] = await call('/api/procurement', { requestId: 'two-cases-raw-rice', items: [{ productId: 'rice-pho', qty: 2 }] }, store);
  assert.equal(status, 200); assert.equal(supply.deliveryDate, '2026-12-17');
  const path = '/api/supply/orders/' + supply.id;
  assert.equal(supply.approvalStatus, 'pending');
  assert.equal((await call(path + '/pay', { action: 'wallet' }, store))[0], 409);
  assert.equal((await call(path + '/dispatch', { action: 'pack' }, hq))[0], 409);
  assert.equal((await call(path + '/approval', { action: 'approve' }, hq))[0], 200);
  assert.equal((await call(path + '/dispatch', { action: 'pack' }, hq))[0], 409);
  assert.equal((await call(path + '/pay', { action: 'wallet' }, other))[0], 404);
  assert.equal((await call(path + '/pay', { action: 'wallet' }, hq))[0], 403);
  at('2026-12-16T08:01:00Z');
  const [, paid] = await call(path + '/pay', { action: 'wallet' }, store);
  assert.equal(paid.deliveryDate, '2026-12-18'); assert.equal(paid.previousDeliveryDate, '2026-12-17');
  assert.equal((await po()).wallet.balanceFen, 40400);
  assert.equal((await call(path + '/pay', { action: 'wallet' }, store))[0], 200);
  assert.equal((await po()).wallet.balanceFen, 40400);
  assert.equal((await call(path + '/dispatch', { action: 'pack' }, courier))[0], 403);
  assert.equal((await call(path + '/dispatch', { action: 'pack' }, hq))[0], 200);
  at('2026-12-18T02:00:00Z');
  hq = await login('hq');
  courier = await login('logistics');
  store = await login('store', 'longxu');
  other = await login('store', 'wanxiu');
  assert.equal((await call(path + '/dispatch', { action: 'dispatch' }, hq))[0], 200);
  const jobs = (await call('/api/supply/overview', undefined, courier))[1].orders;
  assert.ok(jobs.some(x => x.id === supply.id)); assert.ok(jobs.every(x => x.totalFen === undefined && x.paymentIntentId === undefined));
  assert.equal((await call(path + '/dispatch', { action: 'deliver' }, courier))[0], 409);
  assert.equal((await call(path + '/dispatch', { action: 'arrive', nodeId: 'wanxiu-hub' }, courier))[0], 409);
  at('2026-12-18T04:30:00Z');
  // 跨越 2.5h 超过员工 30min 闲置超时，重新登录后继续配送与签收流程
  hq = await login('hq');
  courier = await login('logistics');
  store = await login('store', 'longxu');
  other = await login('store', 'wanxiu');
  assert.equal((await call(path + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, courier))[0], 200);
  assert.equal((await call(path + '/dispatch', { action: 'deliver' }, courier))[0], 200);
  const shipped = (await po()).orders.find(x => x.id === supply.id);
  assert.equal(shipped.sla.status, 'late'); assert.equal(shipped.sla.lateMinutes, 30); assert.equal(shipped.sla.transitMinutes, 150);
  assert.equal((await cat()).stockGrams, 0);
  const detail = { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '少到一件' };
  assert.equal((await call(path + '/receipt', detail, other))[0], 404);
  const invalid = { ...detail, items: [{ productId: 'rice-pho', acceptedQty: 3 }] };
  assert.equal((await call(path + '/receipt', invalid, store))[0], 400);
  assert.equal((await cat()).stockGrams, 0);
  const [, receipt] = await call(path + '/receipt', detail, store);
  assert.equal(receipt.order.deliveryStatus, 'received_with_issue');
  assert.equal((await cat()).stockGrams, 10000);
  assert.equal((await cat()).products[0].sizes[1].available, true);
  const [, repeat] = await call(path + '/receipt', detail, store);
  assert.equal(repeat.applied, false);
  assert.equal((await cat()).stockGrams, 10000);
  const issue = { action: 'resolve_issue', note: '少件按差额冲销', refundShortage: true };
  assert.equal((await call(path + '/dispatch', issue, hq))[1].paymentStatus, 'partially_refunded');
  assert.equal((await po()).wallet.balanceFen, 45200);
  assert.equal((await call(path + '/dispatch', issue, hq))[0], 200);
  assert.equal((await po()).wallet.balanceFen, 45200);
  assert.equal((await call('/api/hq?date=2026-12-16', undefined, hq))[1].summary.salesFen, 10500);
  assert.equal((await cat('wanxiu')).stockGrams, 1000);
});

test('真实 HTTP：付款占用超时释放、模拟扫码误凭证不扣款、预发车取消只冲销一次', async t => {
  const { at, call, hq, store } = await demo(t, '2026-12-16T03:00:00Z');
  const [, r] = await call('/api/orders', order('will-expire-full-basket', 5));
  at('2026-12-16T03:16:00Z');
  assert.equal((await call('/api/catalog'))[1].stockGrams, 1500);
  assert.equal((await call('/api/orders/' + r.id + '/pay', { clientId: 'customer-test-01' }))[0], 409);
  assert.equal((await call('/api/orders?clientId=customer-test-01'))[1].orders[0].status, 'expired');
  const [, supply] = await call('/api/procurement', { requestId: 'qr-only-procurement', items: [{ productId: 'broth-base', qty: 1 }] }, store);
  const path = '/api/supply/orders/' + supply.id;
  assert.equal((await call(path + '/approval', { action: 'approve' }, hq))[0], 200);
  const [, intent] = await call(path + '/pay', { action: 'qr_intent' }, store);
  assert.equal(intent.paymentStatus, 'unpaid');
  assert.equal((await call(path + '/pay', { action: 'qr_confirm', intentId: 'wrong' }, store))[0], 409);
  assert.equal((await call(path + '/pay', { action: 'qr_confirm', intentId: intent.paymentIntentId }, store))[1].paymentStatus, 'paid');
  const [, cancel] = await call(path + '/cancel', { note: '取消演示' }, store);
  assert.equal(cancel.paymentStatus, 'refunded');
  assert.ok(cancel.refundId);
  assert.equal((await call(path + '/cancel', {}, store))[1].refundId, cancel.refundId);
  const [, list] = await call('/api/procurement', undefined, store);
  assert.equal(list.wallet.balanceFen, 50000); assert.equal(list.wallet.entries.length, 0);
  assert.equal((await call('/api/catalog'))[1].stockGrams, 1500);
});
