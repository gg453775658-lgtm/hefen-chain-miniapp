import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';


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
  for (let i = 0; i < 60 && !pred(); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
}

test('三个独立网页入口（顾客/门店/总部）分别渲染、登录后显示采购与配送且使用人民币元显示', async t => {
  const server = createDemoServer({ db: null, now: () => new Date('2026-12-16T04:00:00Z'), env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  // Login as store longxu to create a procurement order for rendering assertions
  const loginRes = await fetch(origin + '/api/auth/store/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ storeId: 'longxu', username: DEMO_CREDENTIALS.stores.longxu.user, password: DEMO_CREDENTIALS.stores.longxu.pass }),
  });
  assert.equal(loginRes.status, 200);
  const { token: storeToken } = await loginRes.json();
  const postStore = (url, data) => fetch(origin + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + storeToken },
    body: JSON.stringify(data),
  }).then(r => r.json());
  const po = await postStore('/api/procurement', { requestId: 'workbench-supply-001', items: [{ productId: 'rice-pho', qty: 1 }] });
  assert.ok(po.id);
  assert.equal(po.approvalStatus, 'pending');

  // HQ approves the procurement order so store can view payment actions
  const hqLoginRes = await fetch(origin + '/api/auth/hq/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass }),
  });
  assert.equal(hqLoginRes.status, 200);
  const { token: hqToken } = await hqLoginRes.json();
  const approveRes = await fetch(origin + '/api/supply/orders/' + po.id + '/approval', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + hqToken },
    body: JSON.stringify({ action: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

  const [customerHtml, storeHtml, hqHtml, commonJs, appJs, storeJs, hqJs] = await Promise.all([
    fetch(origin + '/').then(r => r.text()),
    fetch(origin + '/store').then(r => r.text()),
    fetch(origin + '/hq').then(r => r.text()),
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/app.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);

  // Verify strict separation: no role switcher or cross-portal links
  for (const html of [customerHtml, storeHtml, hqHtml]) {
    assert.match(html, /id="screen"/);
    assert.doesNotMatch(html, /data-mode=/);
    assert.doesNotMatch(html, /业务入口/);
    assert.doesNotMatch(html, /¥/);
  }
  assert.doesNotMatch(customerHtml, /门店工作台|总部运营/);
  assert.doesNotMatch(storeHtml, /顾客点单|总部运营/);
  assert.doesNotMatch(hqHtml, /顾客点单|门店工作台/);

  // 1) Customer portal
  const cEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, cEnv.ctx);
  vm.runInContext(appJs, cEnv.ctx);
  await waitFor(() => /招牌鲜汤牛肉河粉/.test(cEnv.screen.innerHTML));
  assert.match(cEnv.screen.innerHTML, /18\.00元/);
  assert.match(cEnv.screen.innerHTML, /人民币 RMB/);
  assert.doesNotMatch(cEnv.screen.innerHTML, /¥/);
  assert.doesNotMatch(cEnv.screen.innerHTML, /工厂采购商城|总部运营|T\+1 结算/);

  // 2) Store portal: shows login first, then store workbench after login
  const sEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, sEnv.ctx);
  vm.runInContext(storeJs, sEnv.ctx);
  await waitFor(() => /门店工作台登录/.test(sEnv.screen.innerHTML));
  assert.doesNotMatch(sEnv.screen.innerHTML, /工厂采购商城/);
  await sEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'store-login',
      matches: () => false,
      _fields: { storeId: 'longxu', username: DEMO_CREDENTIALS.stores.longxu.user, password: DEMO_CREDENTIALS.stores.longxu.pass },
    },
  });
  assert.match(sEnv.screen.innerHTML, /工厂采购商城/);
  assert.match(sEnv.screen.innerHTML, /人民币 RMB/);
  assert.match(sEnv.screen.innerHTML, /500\.00元/);
  assert.match(sEnv.screen.innerHTML, /龙圩分拨站/);
  assert.match(sEnv.screen.innerHTML, /生成扫码付款单/);
  assert.doesNotMatch(sEnv.screen.innerHTML, /¥/);
  assert.doesNotMatch(sEnv.screen.innerHTML, /T\+1 结算演示|首页宣传管理/);

  // Pay procurement order so HQ can pack it
  await postStore('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' });

  // 3) HQ portal: shows login first, then HQ operations after login
  const hEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, hEnv.ctx);
  vm.runInContext(hqJs, hEnv.ctx);
  await waitFor(() => /总部运营登录/.test(hEnv.screen.innerHTML));
  assert.doesNotMatch(hEnv.screen.innerHTML, /工厂供货与配送/);
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  assert.match(hEnv.screen.innerHTML, /工厂供货与配送/);
  assert.match(hEnv.screen.innerHTML, /确认备货/);
  assert.match(hEnv.screen.innerHTML, /人民币 RMB/);
  assert.match(hEnv.screen.innerHTML, /元/);
  assert.doesNotMatch(hEnv.screen.innerHTML, /¥/);
  assert.doesNotMatch(hEnv.screen.innerHTML, /工厂采购商城|提交门店采购单/);
});

test('XW-305 总部端信息架构：首页展示门店汇总卡与T+1说明、不平铺流水订单，点击门店卡进入详情并支持返回', async t => {
  let now = new Date('2026-12-16T04:00:00Z');
  const server = createDemoServer({ db: null, now: () => now, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const post = (url, data, token) => fetch(origin + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(data),
  }).then(async r => ({ status: r.status, data: await r.json() }));

  // 登录总部账号以辅助构造退款等演示数据
  const { data: hqLogin } = await post('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.ok(hqLogin.token);

  // 龙圩店 3 笔订单：1 笔已付(23.00元)、1 笔已付后模拟退款(18.00元)、1 笔待付款(15.00元)
  const { data: lxPaid } = await post('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw305-client-001',
    requestId: 'xw305-lx-paid',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal((await post('/api/orders/' + lxPaid.id + '/pay', { clientId: 'xw305-client-001' })).status, 200);

  const { data: lxRefunded } = await post('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw305-client-001',
    requestId: 'xw305-lx-refunded',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal((await post('/api/orders/' + lxRefunded.id + '/pay', { clientId: 'xw305-client-001' })).status, 200);
  assert.equal((await post('/api/orders/' + lxRefunded.id + '/refund', {}, hqLogin.token)).status, 200);

  const { data: lxPending } = await post('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw305-client-001',
    requestId: 'xw305-lx-pending',
    items: [{ productId: 'mushroom-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(lxPending.status, 'pending_payment');

  // 万秀店 1 笔已付订单(32.00元)
  const { data: wxPaid } = await post('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw305-client-002',
    requestId: 'xw305-wx-paid',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
  });
  assert.equal((await post('/api/orders/' + wxPaid.id + '/pay', { clientId: 'xw305-client-002' })).status, 200);

  const [commonJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);

  const hEnv = makePortalEnv(origin);
  hEnv.ctx.confirm = () => true;
  vm.runInContext(commonJs, hEnv.ctx);
  vm.runInContext(hqJs, hEnv.ctx);
  await waitFor(() => /总部运营登录/.test(hEnv.screen.innerHTML));

  // 登录总部运营端
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });

  // 切换对账日期到 2026-12-16
  await hEnv.handlers.change[0]({ target: { id: 'date', value: '2026-12-16' } });

  const homeHtml = hEnv.screen.innerHTML;
  // 1) 总部首页显示门店汇总卡与 4 项核心指标（明确标注当日付款订单数口径）
  assert.match(homeHtml, /门店汇总/);
  assert.match(homeHtml, /data-store-detail="longxu"/);
  assert.match(homeHtml, /data-store-detail="wanxiu"/);
  assert.match(homeHtml, /当日付款订单数/);
  assert.match(homeHtml, /有效收银（元）/);
  assert.match(homeHtml, /模拟退款/);
  assert.match(homeHtml, /待结算金额/);

  // 校验两家门店卡片各自的数值：
  // 龙圩店 12-16 付款订单 2 单（未付款 lxPending 不计入付款订单数），有效收银 23.00元，退款 18.00元；
  // 12-16 视角下待结算金额按服务端 T+1 规则计算前序未结流水（12-15 演示种子：龙圩 40.00元、万秀 54.00元）
  const lxCardMatch = homeHtml.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  const wxCardMatch = homeHtml.match(/data-store-detail="wanxiu"[\s\S]*?<\/button>/);
  assert.ok(lxCardMatch, '应渲染龙圩店汇总卡');
  assert.ok(wxCardMatch, '应渲染万秀店汇总卡');
  assert.match(lxCardMatch[0], /梧州龙圩店/);
  assert.match(lxCardMatch[0], /当日付款订单数<\/span><span class="store-metric-val">2 单<\/span>/);
  assert.match(lxCardMatch[0], /有效收银（元）<\/span><span class="store-metric-val price">23\.00元<\/span>/);
  assert.match(lxCardMatch[0], /模拟退款<\/span><span class="store-metric-val">18\.00元<\/span>/);
  assert.match(lxCardMatch[0], /待结算金额<\/span><span class="store-metric-val price">40\.00元<\/span>/);
  assert.match(wxCardMatch[0], /梧州万秀店/);
  assert.match(wxCardMatch[0], /当日付款订单数<\/span><span class="store-metric-val">1 单<\/span>/);
  assert.match(wxCardMatch[0], /有效收银（元）<\/span><span class="store-metric-val price">32\.00元<\/span>/);
  assert.match(wxCardMatch[0], /模拟退款<\/span><span class="store-metric-val">0\.00元<\/span>/);
  assert.match(wxCardMatch[0], /待结算金额<\/span><span class="store-metric-val price">54\.00元<\/span>/);

  // 2) 首页不再平铺全部收银流水与订单明细
  assert.doesNotMatch(homeHtml, /各门店收银流水（账本）/);
  assert.doesNotMatch(homeHtml, /<h2>订单明细<\/h2>/);
  assert.doesNotMatch(homeHtml, new RegExp(lxPaid.number));
  assert.doesNotMatch(homeHtml, new RegExp(lxRefunded.number));
  assert.doesNotMatch(homeHtml, new RegExp(wxPaid.number));

  // 3) T+1 结算区保留并修正说明文案（前序未结流水及退款抵扣、非仅对账日订单、模拟非真实到账）
  assert.match(homeHtml, /T\+1 结算演示/);
  assert.match(homeHtml, /按门店处理符合条件的前序未结流水及退款抵扣/);
  assert.match(homeHtml, /而非仅所选对账日订单|并非仅处理所选对账日订单/);
  assert.doesNotMatch(homeHtml, /结算对象为对账日已付款未退款订单/);
  assert.match(homeHtml, /模拟生成结算批次/);
  assert.match(homeHtml, /预计结算日：2026-12-17/);
  assert.match(homeHtml, /非真实到账/);
  assert.match(homeHtml, /模拟\/演示/);
  assert.match(homeHtml, /人民币 RMB/);
  assert.doesNotMatch(homeHtml, /[¥￥]/);

  // 4) 点击龙圩门店卡进入该店详情视图，仅显示龙圩店收银流水与订单明细
  await hEnv.handlers.click[0]({
    target: { closest: () => ({ type: 'button', dataset: { storeDetail: 'longxu' } }) },
  });
  const detailHtml = hEnv.screen.innerHTML;
  assert.match(detailHtml, /梧州龙圩店 · 门店详情/);
  assert.match(detailHtml, /当日付款订单数/);
  assert.match(detailHtml, /id="back-hq"/);
  assert.match(detailHtml, /返回总部首页/);
  assert.match(detailHtml, /该店收银流水（账本）/);
  assert.match(detailHtml, /该店订单明细/);
  assert.match(detailHtml, new RegExp(lxPaid.number));
  assert.match(detailHtml, new RegExp(lxRefunded.number));
  assert.match(detailHtml, new RegExp(lxPending.number));
  assert.doesNotMatch(detailHtml, new RegExp(wxPaid.number), '龙圩店详情不应混入万秀店订单');
  assert.match(detailHtml, /人民币 RMB/);
  assert.doesNotMatch(detailHtml, /[¥￥]/);

  // 5) 点击返回按钮回到总部首页
  await hEnv.handlers.click[0]({
    target: { closest: () => ({ id: 'back-hq', type: 'button', dataset: { backHq: '1' } }) },
  });
  assert.match(hEnv.screen.innerHTML, /门店汇总/);
  assert.match(hEnv.screen.innerHTML, /T\+1 结算演示/);
  assert.doesNotMatch(hEnv.screen.innerHTML, new RegExp(lxPaid.number));

  // 6) 次日（2026-12-17）结算前汇总待结算纳入 12-15 与 12-16 历史未结流水，结算后归零并与批次一致
  now = new Date('2026-12-17T04:00:00Z');
  const { data: hqLoginDay2 } = await post('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const day2Before = await fetch(origin + '/api/hq?date=2026-12-17', {
    headers: { authorization: 'Bearer ' + hqLoginDay2.token },
  }).then(r => r.json());
  assert.equal(day2Before.storeSummaries.find(s => s.storeId === 'longxu').pendingFen, 6300);
  assert.equal(day2Before.storeSummaries.find(s => s.storeId === 'wanxiu').pendingFen, 8600);

  const settleRes = await post('/api/hq/settle', { date: '2026-12-17' }, hqLoginDay2.token);
  assert.equal(settleRes.status, 200);
  assert.equal(settleRes.data.batches.find(b => b.storeId === 'longxu').netFen, 6300);
  assert.equal(settleRes.data.batches.find(b => b.storeId === 'wanxiu').netFen, 8600);

  // 重新登录总部前端并切换到 2026-12-16 对账日
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  await hEnv.handlers.change[0]({ target: { id: 'date', value: '2026-12-16' } });
  const settledHomeHtml = hEnv.screen.innerHTML;
  const settledWxCard = settledHomeHtml.match(/data-store-detail="wanxiu"[\s\S]*?<\/button>/);
  assert.ok(settledWxCard);
  assert.match(settledWxCard[0], /待结算金额<\/span><span class="store-metric-val price">0\.00元<\/span>/);
  assert.match(settledWxCard[0], /有效收银（元）<\/span><span class="store-metric-val price">32\.00元<\/span>/);

  // 7) 在详情视图中退出登录后重新登录应回到总部首页
  await hEnv.handlers.click[0]({
    target: { closest: () => ({ type: 'button', dataset: { storeDetail: 'wanxiu' } }) },
  });
  assert.match(hEnv.screen.innerHTML, /梧州万秀店 · 门店详情/);
  await hEnv.handlers.click[0]({
    target: { closest: () => ({ id: 'logout-btn', type: 'button', dataset: {} }) },
  });
  assert.match(hEnv.screen.innerHTML, /总部运营登录/);
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  assert.match(hEnv.screen.innerHTML, /门店汇总/);
  assert.doesNotMatch(hEnv.screen.innerHTML, /梧州万秀店 · 门店详情/);
});

test('XW-305 审查修复：总部汇总待结算纳入历史未结流水与跨日退款抵扣，并与实际结算批次金额对账一致', async t => {
  let now = new Date('2026-12-16T04:00:00Z');
  const server = createDemoServer({ db: null, now: () => now, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const post = (url, data, token) => fetch(origin + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(data),
  }).then(async r => ({ status: r.status, data: await r.json() }));
  const get = (url, token) => fetch(origin + url, {
    headers: token ? { authorization: 'Bearer ' + token } : {},
  }).then(async r => ({ status: r.status, data: await r.json() }));
  const loginHq = async () => {
    const { status, data } = await post('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(status, 200);
    return data.token;
  };

  // Day 1 (2026-12-16): 龙圩付 46.00元、万秀付 32.00元；前一日 (12-15) 演示种子未结：龙圩 40.00元、万秀 54.00元
  const { data: lxOrder1 } = await post('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw305-fix-client-01',
    requestId: 'xw305-fix-lx-d1',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 2 }],
  });
  assert.equal((await post('/api/orders/' + lxOrder1.id + '/pay', { clientId: 'xw305-fix-client-01' })).status, 200);

  const { data: wxOrder1 } = await post('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw305-fix-client-02',
    requestId: 'xw305-fix-wx-d1',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
  });
  assert.equal((await post('/api/orders/' + wxOrder1.id + '/pay', { clientId: 'xw305-fix-client-02' })).status, 200);

  const [commonJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);

  const openHqOnDate = async targetDate => {
    const env = makePortalEnv(origin);
    env.ctx.confirm = () => true;
    vm.runInContext(commonJs, env.ctx);
    vm.runInContext(hqJs, env.ctx);
    await waitFor(() => /总部运营登录/.test(env.screen.innerHTML));
    await env.handlers.submit[0]({
      preventDefault() {},
      target: {
        id: 'hq-login',
        matches: () => false,
        _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
      },
    });
    await env.handlers.change[0]({ target: { id: 'date', value: targetDate } });
    return env.screen.innerHTML;
  };

  // Day 2 (2026-12-17): 未在 12-16 结算 -> 12-15 与 12-16 历史未结流水均纳入待结算（龙圩 86.00元、万秀 86.00元）
  now = new Date('2026-12-17T04:00:00Z');
  let hqToken = await loginHq();
  const hqDay2Before = (await get('/api/hq?date=2026-12-17', hqToken)).data;
  assert.equal(hqDay2Before.storeSummaries.find(s => s.storeId === 'longxu').pendingFen, 8600);
  assert.equal(hqDay2Before.storeSummaries.find(s => s.storeId === 'wanxiu').pendingFen, 8600);

  const htmlDay2 = await openHqOnDate('2026-12-17');
  const lxCardDay2 = htmlDay2.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  const wxCardDay2 = htmlDay2.match(/data-store-detail="wanxiu"[\s\S]*?<\/button>/);
  assert.ok(lxCardDay2 && wxCardDay2);
  assert.match(lxCardDay2[0], /待结算金额<\/span><span class="store-metric-val price">86\.00元<\/span>/);
  assert.match(wxCardDay2[0], /待结算金额<\/span><span class="store-metric-val price">86\.00元<\/span>/);

  // 执行 Day 2 结算并验证实际批次与汇总待结算完全对账一致
  const settleDay2 = (await post('/api/hq/settle', { date: '2026-12-17' }, hqToken)).data;
  assert.equal(settleDay2.batches.length, 2);
  for (const s of hqDay2Before.storeSummaries) {
    assert.equal(settleDay2.batches.find(b => b.storeId === s.storeId).netFen, s.pendingFen);
  }

  // Day 2 结算后，对 12-16 已结算的龙圩订单 lxOrder1(46.00元) 发起跨日退款
  assert.equal((await post('/api/orders/' + lxOrder1.id + '/refund', {}, hqToken)).status, 200);

  // Day 3 (2026-12-18): 龙圩产生 46.00元 负额待下期抵扣，待结算为 0.00元；当日不生成龙圩批次
  now = new Date('2026-12-18T04:00:00Z');
  hqToken = await loginHq();
  const hqDay3 = (await get('/api/hq?date=2026-12-18', hqToken)).data;
  const lxDay3Stat = hqDay3.storeSummaries.find(s => s.storeId === 'longxu');
  assert.equal(lxDay3Stat.pendingFen, 0);
  assert.equal(lxDay3Stat.carryFen, 4600);

  const htmlDay3 = await openHqOnDate('2026-12-18');
  const lxCardDay3 = htmlDay3.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  assert.ok(lxCardDay3);
  assert.match(lxCardDay3[0], /待结算金额<\/span><span class="store-metric-val price">0\.00元<\/span>/);
  assert.match(lxCardDay3[0], /待下期抵扣 46\.00元/);
  assert.match(htmlDay3, /待下期抵扣退款负额合计：<b>46\.00元<\/b>/);

  const settleDay3 = (await post('/api/hq/settle', { date: '2026-12-18' }, hqToken)).data;
  assert.equal(settleDay3.batches.length, 0);

  // Day 3 龙圩新付 69.00元（3 份大碗牛肉河粉加煎蛋）
  const { data: lxOrder2 } = await post('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw305-fix-client-01',
    requestId: 'xw305-fix-lx-d3',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 3 }],
  });
  assert.equal((await post('/api/orders/' + lxOrder2.id + '/pay', { clientId: 'xw305-fix-client-01' })).status, 200);

  // Day 4 (2026-12-19): 69.00元 抵扣跨日退款 46.00元 -> 汇总待结算 23.00元，实际结算批次亦为 23.00元
  now = new Date('2026-12-19T04:00:00Z');
  hqToken = await loginHq();
  const hqDay4Before = (await get('/api/hq?date=2026-12-19', hqToken)).data;
  const lxDay4Before = hqDay4Before.storeSummaries.find(s => s.storeId === 'longxu');
  assert.equal(lxDay4Before.pendingFen, 2300);
  assert.equal(lxDay4Before.carryFen, 0);
  assert.ok(Number.isInteger(lxDay4Before.pendingFen));

  const htmlDay4Before = await openHqOnDate('2026-12-19');
  const lxCardDay4Before = htmlDay4Before.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  assert.ok(lxCardDay4Before);
  assert.match(lxCardDay4Before[0], /待结算金额<\/span><span class="store-metric-val price">23\.00元<\/span>/);
  assert.match(htmlDay4Before, /模拟\/演示/);
  assert.match(htmlDay4Before, /非真实到账/);
  assert.match(htmlDay4Before, /人民币 RMB/);
  assert.doesNotMatch(htmlDay4Before, /[¥￥]/);

  const settleDay4 = (await post('/api/hq/settle', { date: '2026-12-19' }, hqToken)).data;
  assert.equal(settleDay4.batches.length, 1);
  assert.equal(settleDay4.batches[0].storeId, 'longxu');
  assert.equal(settleDay4.batches[0].salesFen, 6900);
  assert.equal(settleDay4.batches[0].refundsFen, 4600);
  assert.equal(settleDay4.batches[0].netFen, lxDay4Before.pendingFen);

  const htmlDay4After = await openHqOnDate('2026-12-19');
  const lxCardDay4After = htmlDay4After.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  assert.ok(lxCardDay4After);
  assert.match(lxCardDay4After[0], /待结算金额<\/span><span class="store-metric-val price">0\.00元<\/span>/);
  assert.match(htmlDay4After, /已模拟结算[\s\S]*?23\.00元/);
});
