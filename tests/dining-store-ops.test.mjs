import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';


const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: i => [...m.keys()][i] ?? null,
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: k => { m.delete(k); },
  };
}

function makePortalEnv(origin) {
  const screen = { innerHTML: '' };
  const message = { textContent: '' };
  const sessionBar = { innerHTML: '' };
  const handlers = {};
  const dom = {
    querySelector: q => (q === '#screen' ? screen : q === '#session-bar' ? sessionBar : message),
    querySelectorAll: () => [],
    addEventListener: (k, f) => (handlers[k] ??= []).push(f),
  };
  const ctx = vm.createContext({
    document: dom,
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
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
    fetch: (path, init) => fetch(origin + path, init),
  });
  ctx.globalThis = ctx;
  return { screen, message, sessionBar, handlers, ctx };
}

async function waitFor(pred) {
  for (let i = 0; i < 80 && !pred(); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
}

async function startServer(t, { initial = '2026-12-16T04:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' } } = {}) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env });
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
  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const r = await call('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(r.status, 200);
    return { authorization: 'Bearer ' + r.data.token };
  };
  return { origin, setTime, call, login };
}

const sampleItem = { productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 };

test('XW-402 堂食桌号校验、订单字段(diningType/tableNo/pickupNo)与幂等性', async t => {
  const { call } = await startServer(t);

  // 堂食不填桌号 / 纯空格 / 超长均被服务端拒绝（400）
  for (const badTable of [undefined, '', '   ', '桌号超过二十个字符长度限制1234567890']) {
    const res = await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'xw402-client-01',
      requestId: 'xw402-bad-table-' + String(badTable).length,
      diningType: 'dine_in',
      ...(badTable !== undefined ? { tableNo: badTable } : {}),
      items: [sampleItem],
    });
    assert.equal(res.status, 400);
  }

  // 非法就餐方式被拒绝（400）
  const badDining = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-client-01',
    requestId: 'xw402-bad-dining',
    diningType: 'delivery',
    items: [sampleItem],
  });
  assert.equal(badDining.status, 400);

  // 正常堂食下单：trim 桌号、生成 A001、金额为整数分（1800 + 200 = 2000）
  const dinePayload = {
    storeId: 'longxu',
    clientId: 'xw402-client-01',
    requestId: 'xw402-dine-in-001',
    diningType: 'dine_in',
    tableNo: '  A08  ',
    items: [sampleItem],
  };
  const created = await call('/api/orders', dinePayload);
  assert.equal(created.status, 200);
  assert.equal(created.data.diningType, 'dine_in');
  assert.equal(created.data.tableNo, 'A08');
  assert.equal(created.data.pickupNo, 'A001');
  assert.equal(created.data.totalFen, 2000);
  assert.ok(Number.isInteger(created.data.totalFen));

  // 幂等重放：返回同一订单，pickupNo 不重复递增
  const replay = await call('/api/orders', dinePayload);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, created.data.id);
  assert.equal(replay.data.pickupNo, 'A001');

  // 复用同一 requestId 但篡改桌号或就餐方式 -> 409 冲突
  const conflictTable = await call('/api/orders', { ...dinePayload, tableNo: 'B09' });
  assert.equal(conflictTable.status, 409);
  const conflictType = await call('/api/orders', { ...dinePayload, diningType: 'pickup', tableNo: '' });
  assert.equal(conflictType.status, 409);

  // 下一笔新单才递增到 A002
  const nextOrder = await call('/api/orders', {
    ...dinePayload,
    requestId: 'xw402-dine-in-002',
    tableNo: '9号桌',
  });
  assert.equal(nextOrder.status, 200);
  assert.equal(nextOrder.data.pickupNo, 'A002');
  assert.equal(nextOrder.data.tableNo, '9号桌');
});

test('XW-402 自提取餐号按门店当日递增，跨店独立计数，跨北京时间营业日重置', async t => {
  const { setTime, call } = await startServer(t, { initial: '2026-12-16T15:50:00Z' }); // 北京时间 2026-12-16 23:50

  // 龙圩店当日依次创建自提、自提、堂食 -> A001, A002, A003
  const lx1 = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-pickup-01',
    requestId: 'xw402-lx-seq-1',
    diningType: 'pickup',
    items: [sampleItem],
  });
  const lx2 = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-pickup-01',
    requestId: 'xw402-lx-seq-2',
    diningType: 'pickup',
    items: [sampleItem],
  });
  const lx3 = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-pickup-01',
    requestId: 'xw402-lx-seq-3',
    diningType: 'dine_in',
    tableNo: '3号桌',
    items: [sampleItem],
  });
  assert.equal(lx1.status, 200);
  assert.equal(lx1.data.diningType, 'pickup');
  assert.equal(lx1.data.tableNo, null);
  assert.equal(lx1.data.pickupNo, 'A001');
  assert.equal(lx2.data.pickupNo, 'A002');
  assert.equal(lx3.data.pickupNo, 'A003');
  assert.equal(lx3.data.tableNo, '3号桌');

  // 万秀店独立计数，从 A001 开始
  const wx1 = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw402-pickup-02',
    requestId: 'xw402-wx-seq-1',
    diningType: 'pickup',
    items: [sampleItem],
  });
  const wx2 = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw402-pickup-02',
    requestId: 'xw402-wx-seq-2',
    diningType: 'pickup',
    items: [sampleItem],
  });
  assert.equal(wx1.status, 200);
  assert.equal(wx1.data.pickupNo, 'A001');
  assert.equal(wx2.data.pickupNo, 'A002');

  // 跨北京时间营业日（2026-12-16T16:00:00Z = 北京 2026-12-17 00:00）-> 当日重置为 A001
  setTime('2026-12-16T16:00:01Z');
  const lxDay2 = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-pickup-01',
    requestId: 'xw402-lx-day2-1',
    diningType: 'pickup',
    items: [sampleItem],
  });
  assert.equal(lxDay2.status, 200);
  assert.equal(lxDay2.data.businessDate, '2026-12-17');
  assert.equal(lxDay2.data.pickupNo, 'A001');
});

test('XW-402 打烊拦截：本店门店账号关闭营业，顾客端看到打烊且服务端强制拦截下单', async t => {
  const { call, login } = await startServer(t);
  const lxAuth = await login('store', 'longxu');

  // 默认营业中
  const catOpen = await call('/api/catalog?storeId=longxu');
  assert.equal(catOpen.status, 200);
  assert.equal(catOpen.data.isOpen, true);

  // 龙圩门店设为打烊
  const closed = await call('/api/store/status', { storeId: 'longxu', isOpen: false }, lxAuth);
  assert.equal(closed.status, 200);
  assert.equal(closed.data.isOpen, false);

  const catClosed = await call('/api/catalog?storeId=longxu');
  assert.equal(catClosed.data.isOpen, false);
  const stockBefore = catClosed.data.stockGrams;

  // 顾客绕过前端直接调 POST /api/orders -> 服务端强制 409 STORE_CLOSED 拦截
  const blockedMini = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-closed-cust',
    requestId: 'xw402-closed-attempt-1',
    diningType: 'pickup',
    items: [sampleItem],
  });
  assert.equal(blockedMini.status, 409);
  assert.equal(blockedMini.data.code, 'STORE_CLOSED');

  // 门店自身在打烊状态开 POS 单同样被拦截，且库存与订单不受影响
  const blockedPos = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-closed-pos',
    requestId: 'xw402-closed-attempt-2',
    channel: 'pos',
    diningType: 'pickup',
    items: [sampleItem],
  }, lxAuth);
  assert.equal(blockedPos.status, 409);
  assert.equal(blockedPos.data.code, 'STORE_CLOSED');
  assert.equal((await call('/api/catalog?storeId=longxu')).data.stockGrams, stockBefore);
  assert.equal((await call('/api/orders?clientId=xw402-closed-cust')).data.orders.length, 0);

  // 万秀店未打烊 -> 顾客仍可在万秀店正常下单
  const wxOk = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw402-closed-cust',
    requestId: 'xw402-wx-still-open',
    diningType: 'pickup',
    items: [sampleItem],
  });
  assert.equal(wxOk.status, 200);
  assert.equal(wxOk.data.pickupNo, 'A001');

  // 龙圩店恢复营业 -> 顾客恢复下单，且被拦截请求未消耗取餐号（首单仍为 A001）
  const reopened = await call('/api/store/status', { storeId: 'longxu', isOpen: true }, lxAuth);
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.isOpen, true);

  const lxOk = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-closed-cust',
    requestId: 'xw402-lx-reopened',
    diningType: 'pickup',
    items: [sampleItem],
  });
  assert.equal(lxOk.status, 200);
  assert.equal(lxOk.data.pickupNo, 'A001');
});

test('XW-402 手动售罄拦截：本店标记售罄后按门店独立生效，服务端强制拦截且可恢复', async t => {
  const { call, login } = await startServer(t);
  const lxAuth = await login('store', 'longxu');

  // 龙圩店手动售罄 beef-pho（重复调用保持幂等）
  const s1 = await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, lxAuth);
  const s2 = await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, lxAuth);
  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);
  assert.deepEqual(s2.data.soldOutProductIds, ['beef-pho']);

  const catLx = await call('/api/catalog?storeId=longxu');
  const beefLx = catLx.data.products.find(p => p.id === 'beef-pho');
  const tomatoLx = catLx.data.products.find(p => p.id === 'tomato-pho');
  assert.equal(beefLx.manualSoldOut, true);
  assert.equal(beefLx.available, false);
  assert.equal(tomatoLx.manualSoldOut, false);
  assert.equal(tomatoLx.available, true);
  const stockBefore = catLx.data.stockGrams;

  // 顾客绕过前端直接下单购买 beef-pho -> 服务端强制 409 PRODUCT_SOLD_OUT
  const blocked = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-soldout-cust',
    requestId: 'xw402-soldout-attempt-1',
    diningType: 'dine_in',
    tableNo: '5号桌',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'PRODUCT_SOLD_OUT');
  assert.equal((await call('/api/catalog?storeId=longxu')).data.stockGrams, stockBefore);

  // 龙圩店购买未售罄商品 tomato-pho 成功，且取餐号为 A001
  const otherOk = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-soldout-cust',
    requestId: 'xw402-other-dish-ok',
    diningType: 'pickup',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(otherOk.status, 200);
  assert.equal(otherOk.data.pickupNo, 'A001');

  // 万秀店不受龙圩手动售罄影响，beef-pho 仍可下单
  const wxOk = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw402-soldout-cust',
    requestId: 'xw402-wx-beef-ok',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(wxOk.status, 200);
  assert.equal(wxOk.data.pickupNo, 'A001');

  // 龙圩店恢复 beef-pho 售卖 -> 顾客可正常下单，取餐号递增为 A002
  const restore = await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: false }, lxAuth);
  assert.equal(restore.status, 200);
  assert.deepEqual(restore.data.soldOutProductIds, []);

  const restoredOk = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw402-soldout-cust',
    requestId: 'xw402-lx-beef-restored',
    diningType: 'dine_in',
    tableNo: '5号桌',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(restoredOk.status, 200);
  assert.equal(restoredOk.data.pickupNo, 'A002');
});

test('XW-402 跨店操作拒绝与三端权限隔离：仅本店账号可操作营业状态与手动售罄', async t => {
  const { call, login } = await startServer(t);
  const lxAuth = await login('store', 'longxu');
  const wxAuth = await login('store', 'wanxiu');
  const hqAuth = await login('hq');
  const courierAuth = await login('logistics');

  // 1) 万秀店跨店操作龙圩店的营业状态、手动售罄与运营查询 -> 全部 403
  assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, wxAuth)).status, 403);
  assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, wxAuth)).status, 403);
  assert.equal((await call('/api/store/operations?storeId=longxu', undefined, wxAuth)).status, 403);

  // 2) 顾客（无令牌/伪造自报头）、总部账号、配送账号操作门店营业状态与售罄 -> 全部 403
  const forbiddenHeaders = [
    {},
    { 'x-demo-role': 'store', 'x-demo-store': 'longxu' },
    hqAuth,
    courierAuth,
  ];
  for (const h of forbiddenHeaders) {
    assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, h)).status, 403);
    assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, h)).status, 403);
    assert.equal((await call('/api/store/operations?storeId=longxu', undefined, h)).status, 403);
  }

  // 确认龙圩店状态未被越权请求篡改
  const opsLx = await call('/api/store/operations', undefined, lxAuth);
  assert.equal(opsLx.status, 200);
  assert.equal(opsLx.data.storeId, 'longxu');
  assert.equal(opsLx.data.isOpen, true);
  assert.deepEqual(opsLx.data.soldOutProductIds, []);
});

test('XW-402 顾客端与门店端网页渲染联动：堂食/自提、取餐号、后厨显示与打烊/售罄开关', async t => {
  const { origin } = await startServer(t);
  const [commonJs, appJs, storeJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/app.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
  ]);

  // 1) 顾客端加载并下堂食单（填桌号 A08）与自提单
  const cEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, cEnv.ctx);
  vm.runInContext(appJs, cEnv.ctx);
  await waitFor(() => /招牌鲜汤牛肉河粉/.test(cEnv.screen.innerHTML));
  assert.match(cEnv.screen.innerHTML, /营业中/);
  assert.match(cEnv.screen.innerHTML, /模拟\/演示|人民币 RMB/);
  assert.doesNotMatch(cEnv.screen.innerHTML, /[¥￥]/);

  // 加入购物袋
  await cEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: '',
      dataset: { id: 'beef-pho' },
      matches: s => s === '.add',
      _fields: { size: 'regular', topping: ['egg'] },
    },
  });
  // 切换为堂食 -> 出现桌号输入框
  await cEnv.handlers.change[0]({ target: { name: 'diningType', value: 'dine_in' } });
  assert.match(cEnv.screen.innerHTML, /name="tableNo"/);
  assert.match(cEnv.screen.innerHTML, /桌号（堂食必填）/);

  // 提交堂食订单（桌号 A08）
  await cEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'checkout',
      matches: () => false,
      _fields: { diningType: 'dine_in', tableNo: 'A08', note: '少辣' },
    },
  });
  assert.match(cEnv.message.textContent, /取餐号 A001/);
  assert.match(cEnv.screen.innerHTML, /取餐号 A001/);
  assert.match(cEnv.screen.innerHTML, /堂食 · 桌号 A08/);

  // 再下一笔自提单 -> A002
  await cEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: '',
      dataset: { id: 'tomato-pho' },
      matches: s => s === '.add',
      _fields: { size: 'regular', topping: [] },
    },
  });
  await cEnv.handlers.change[0]({ target: { name: 'diningType', value: 'pickup' } });
  await cEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'checkout',
      matches: () => false,
      _fields: { diningType: 'pickup', note: '' },
    },
  });
  assert.match(cEnv.message.textContent, /取餐号 A002/);
  assert.match(cEnv.screen.innerHTML, /取餐号 A002/);
  assert.match(cEnv.screen.innerHTML, />自提</);

  // 2) 门店端登录龙圩店：后厨显示取餐号、堂食桌号与自提；支持操作手动售罄与打烊
  const sEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, sEnv.ctx);
  vm.runInContext(storeJs, sEnv.ctx);
  await waitFor(() => /门店工作台登录/.test(sEnv.screen.innerHTML));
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
  assert.match(sEnv.screen.innerHTML, /营业状态与菜品售罄（仅本店操作）/);
  assert.match(sEnv.screen.innerHTML, /取餐号 A001/);
  assert.match(sEnv.screen.innerHTML, /堂食 · 桌号 A08/);
  assert.match(sEnv.screen.innerHTML, /取餐号 A002/);
  assert.match(sEnv.screen.innerHTML, />自提</);
  assert.doesNotMatch(sEnv.screen.innerHTML, /[¥￥]/);

  // 门店点击标记 beef-pho 手动售罄
  await sEnv.handlers.click[0]({
    target: { closest: () => ({ type: 'button', dataset: { soldoutProduct: 'beef-pho', soldoutNext: 'true' } }) },
  });
  assert.match(sEnv.screen.innerHTML, /手动售罄/);
  assert.match(sEnv.screen.innerHTML, /恢复售卖/);

  // 顾客端刷新后看到手动售罄
  await cEnv.handlers.change[0]({ target: { id: 'store', value: 'longxu' } });
  assert.match(cEnv.screen.innerHTML, /手动售罄/);
  assert.match(cEnv.screen.innerHTML, /已售罄（门店下架）/);

  // 门店点击暂停营业（打烊）
  await sEnv.handlers.click[0]({
    target: { closest: () => ({ type: 'button', dataset: { storeOpen: 'false' } }) },
  });
  assert.match(sEnv.screen.innerHTML, /已打烊/);
  assert.match(sEnv.screen.innerHTML, /恢复营业/);

  // 顾客端刷新后看到已打烊提示且下单按钮被禁用
  await cEnv.handlers.change[0]({ target: { id: 'store', value: 'longxu' } });
  assert.match(cEnv.screen.innerHTML, /已打烊/);
  assert.match(cEnv.screen.innerHTML, /当前门店已打烊，暂不接单/);
  assert.match(cEnv.screen.innerHTML, /门店已打烊/);
});

test('XW-402 小程序端同步堂食/自提选择、取餐号显示与打烊/手动售罄拦截', async t => {
  const { origin, call, login } = await startServer(t);
  const lxAuth = await login('store', 'longxu');

  const mpJs = readFileSync(resolve(root, 'miniprogram/pages/home/index.js'), 'utf8')
    .replace("const BASE = 'http://127.0.0.1:8787';", "const BASE = '" + origin + "';");
  const mpWxml = readFileSync(resolve(root, 'miniprogram/pages/home/index.wxml'), 'utf8');

  // 模板包含堂食/自提选择、桌号输入、取餐号展示、打烊提示、人民币元与模拟标记且不含裸 ¥
  assert.match(mpWxml, /就餐方式/);
  assert.match(mpWxml, /data-type="dine_in"/);
  assert.match(mpWxml, /data-type="pickup"/);
  assert.match(mpWxml, /桌号（堂食必填）/);
  assert.match(mpWxml, /取餐号 \{\{order\.pickupNo\}\}/);
  assert.match(mpWxml, /当前门店已打烊，暂不接单/);
  assert.match(mpWxml, /模拟\/演示/);
  assert.match(mpWxml, /人民币 RMB/);
  assert.doesNotMatch(mpWxml, /[¥￥]/);
  assert.doesNotMatch(mpJs, /[¥￥]/);

  // 在 vm 中运行小程序页面逻辑对接真实本地服务
  const storage = new Map();
  const toasts = [];
  const modals = [];
  let pageInstance = null;

  const wx = {
    getStorageSync: k => storage.get(k) ?? '',
    setStorageSync: (k, v) => storage.set(k, v),
    showToast: opts => toasts.push(opts.title),
    showModal: opts => {
      modals.push(opts);
      if (opts.success) opts.success({ confirm: true });
    },
    request: ({ url, method = 'GET', data, success, fail }) => {
      fetch(url, method === 'POST'
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
        : {})
        .then(async res => success({ statusCode: res.status, data: await res.json() }))
        .catch(fail);
    },
  };
  const ctx = vm.createContext({
    wx,
    console,
    Date,
    Math,
    JSON,
    Set,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    encodeURIComponent,
    Page(def) {
      pageInstance = {
        ...def,
        data: structuredClone(def.data),
        setData(patch) { Object.assign(this.data, patch); },
      };
    },
  });
  vm.runInContext(mpJs, ctx);
  assert.ok(pageInstance);

  pageInstance.onLoad();
  await waitFor(() => pageInstance.data.online && !pageInstance.data.loading);
  assert.equal(pageInstance.data.storeOpen, true);

  // 1) 小程序堂食下单（不填桌号被拦截，填 6号桌 后成功并同步取餐号 A001）
  pageInstance.open({ currentTarget: { dataset: { id: 'beef-pho' } } });
  pageInstance.add();
  pageInstance.chooseDiningType({ currentTarget: { dataset: { type: 'dine_in' } } });
  pageInstance.order();
  assert.ok(toasts.includes('堂食请填写桌号'));

  pageInstance.onTableNoInput({ detail: { value: '6号桌' } });
  pageInstance.order();
  await waitFor(() => pageInstance.data.orders.length === 1 && !pageInstance.data.busy);
  assert.equal(pageInstance.data.orders[0].pickupNo, 'A001');
  assert.equal(pageInstance.data.orders[0].diningType, 'dine_in');
  assert.equal(pageInstance.data.orders[0].tableNo, '6号桌');
  assert.equal(pageInstance.data.orders[0].diningLabel, '堂食 · 桌号 6号桌');

  // 2) 小程序自提下单 -> 取餐号递增 A002
  pageInstance.open({ currentTarget: { dataset: { id: 'tomato-pho' } } });
  pageInstance.add();
  pageInstance.chooseDiningType({ currentTarget: { dataset: { type: 'pickup' } } });
  pageInstance.order();
  await waitFor(() => pageInstance.data.orders.length === 2 && !pageInstance.data.busy);
  assert.equal(pageInstance.data.orders[0].pickupNo, 'A002');
  assert.equal(pageInstance.data.orders[0].diningType, 'pickup');
  assert.equal(pageInstance.data.orders[0].diningLabel, '自提');

  // 3) 门店手动售罄 beef-pho 后，小程序同步看到售罄并拦截选规格
  assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, lxAuth)).status, 200);
  await pageInstance.loadCatalog();
  const beefMp = pageInstance.data.catalog.find(x => x.id === 'beef-pho');
  assert.equal(beefMp.manualSoldOut, true);
  assert.equal(beefMp.soldOut, true);
  pageInstance.open({ currentTarget: { dataset: { id: 'beef-pho' } } });
  assert.equal(pageInstance.data.config, null);

  // 4) 门店打烊后，小程序同步 storeOpen=false 并拦截点餐
  assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, lxAuth)).status, 200);
  await pageInstance.loadCatalog();
  assert.equal(pageInstance.data.storeOpen, false);
  pageInstance.open({ currentTarget: { dataset: { id: 'tomato-pho' } } });
  assert.equal(pageInstance.data.config, null);
  assert.ok(toasts.includes('当前门店已打烊'));
});
