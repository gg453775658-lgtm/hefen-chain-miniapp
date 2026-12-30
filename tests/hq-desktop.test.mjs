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

// 架构 V1 规定的十二模块（编号与顺序固定）
const MODULES = [
  ['overview', '01', '经营总览'],
  ['stores', '02', '门店管理'],
  ['products', '03', '商品菜单'],
  ['inventory', '04', '库存供应链'],
  ['purchase', '05', '采购管理'],
  ['orders', '06', '订单管理'],
  ['finance', '07', '财务结算'],
  ['members', '08', '会员营销'],
  ['staff', '09', '员工权限'],
  ['reports', '10', '经营报表'],
  ['settings', '11', '系统设置'],
  ['audit', '12', '审计中心'],
];
const LIVE = ['overview', 'stores', 'inventory', 'purchase', 'orders', 'finance', 'reports'];
const PROTO = ['products', 'members', 'staff', 'settings', 'audit'];

function makeStorage() {
  const m = new Map();
  return {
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
  const fetchLog = [];
  const sessionStorage = makeStorage();
  const dom = {
    querySelector: q => (q === '#screen' ? screen : q === '#session-bar' ? sessionBar : message),
    querySelectorAll: () => [],
    addEventListener: (k, f) => (handlers[k] ??= []).push(f),
  };
  const ctx = vm.createContext({
    document: dom,
    localStorage: makeStorage(),
    sessionStorage,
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
    confirm: () => true,
    prompt: () => '测试说明',
    fetch: (path, init = {}) => {
      fetchLog.push({ path, method: init.method || 'GET', auth: init.headers?.Authorization || null });
      return fetch(origin + path, init);
    },
  });
  ctx.globalThis = ctx;
  return { screen, message, sessionBar, handlers, fetchLog, sessionStorage, ctx };
}

async function waitFor(pred) {
  for (let i = 0; i < 80 && !pred(); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
}

async function startServer(t) {
  const server = createDemoServer({ db: null, now: () => new Date('2026-12-16T04:00:00Z'), env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(r => server.close(r)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const [commonJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);
  const post = (url, data, token) => fetch(origin + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(data),
  }).then(async r => ({ status: r.status, data: await r.json() }));
  const openHq = async () => {
    const env = makePortalEnv(origin);
    vm.runInContext(commonJs, env.ctx);
    vm.runInContext(hqJs, env.ctx);
    await waitFor(() => /总部运营登录/.test(env.screen.innerHTML));
    return env;
  };
  return { origin, post, openHq };
}

const login = env => env.handlers.submit[0]({
  preventDefault() {},
  target: { id: 'hq-login', matches: () => false, _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass } },
});
const click = (env, button) => env.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: {}, ...button }) } });
const nav = (env, id) => click(env, { dataset: { nav: id } });
const navItems = html => [...html.matchAll(/<button type="button" class="hq-nav-item[^"]*" data-nav="([a-z]+)"[^>]*><span class="nav-no">(\d{2})<\/span><span class="nav-name">([^<]+)<\/span>/g)].map(m => [m[1], m[2], m[3]]);

test('v0.5 总部电脑版：未登录只见登录页，不渲染十二模块导航、不请求业务接口', async t => {
  const { origin, openHq } = await startServer(t);
  const env = await openHq();
  const html = env.screen.innerHTML;
  assert.match(html, /总部运营登录/);
  assert.doesNotMatch(html, /hq-shell|hq-nav|data-nav=/);
  for (const [, , name] of MODULES.slice(1)) assert.doesNotMatch(html, new RegExp(name), '未登录不应出现模块 ' + name);
  assert.doesNotMatch(html, /配置版本|门店汇总|T\+1 结算演示|工厂供货与配送/);
  assert.ok(!env.fetchLog.some(x => /^\/api\/(hq|supply|orders)/.test(x.path)), '未登录不应请求业务接口');

  // 伪造导航点击、日期变更、横幅提交与供货操作（无会话）均不产生业务请求，仍停留在登录页
  await nav(env, 'finance');
  await nav(env, 'orders');
  await env.handlers.change[0]({ target: { id: 'date', value: '2026-12-16' } });
  await env.handlers.submit[0]({
    preventDefault() {},
    target: { id: 'banner', _fields: { kicker: 'k', title: 't', subtitle: 's', cta: 'c', active: 'on' } },
  });
  await env.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'pack', id: 'fake-id' } }) } });
  assert.match(env.screen.innerHTML, /总部运营登录/);
  assert.ok(!env.fetchLog.some(x => /^\/api\/(hq|supply|orders)/.test(x.path)));

  // 静态外壳 hq.html 不内嵌模块或业务数据；服务端接口未登录仍拒绝（不改服务端权限逻辑）
  const shell = await fetch(origin + '/hq').then(r => r.text());
  assert.doesNotMatch(shell, /data-nav=|hq-shell|门店汇总|配置版本：/);
  assert.match(shell, /模拟\/演示/);
  assert.equal((await fetch(origin + '/api/hq')).status, 403);
  assert.equal((await fetch(origin + '/api/hq/reports')).status, 403);
  assert.equal((await fetch(origin + '/api/hq/reports/export?type=sales')).status, 403);
  assert.equal((await fetch(origin + '/api/supply/overview')).status, 403);
  assert.equal((await fetch(origin + '/api/orders?channel=pos')).status, 403);
});

test('v0.5 总部电脑版：登录后左侧十二模块导航按架构顺序完整渲染且可逐一切换', async t => {
  const { openHq } = await startServer(t);
  const env = await openHq();
  await login(env);
  let html = env.screen.innerHTML;
  assert.match(html, /class="hq-shell"/);
  assert.match(html, /aria-label="总部十二模块导航"/);
  assert.deepEqual(navItems(html), MODULES, '导航应为 12 个模块且编号、名称、顺序与架构一致');
  assert.match(html, /data-module="overview"/);
  assert.match(html, /data-nav="overview" aria-current="page"/);
  // 原型模块在导航上即标注
  for (const id of PROTO) {
    assert.match(html, new RegExp('data-nav="' + id + '"[^>]*>.*?<span class="nav-tag">(原型|部分原型)</span>'), id + ' 导航应标注原型');
  }
  for (const id of LIVE) {
    assert.doesNotMatch(html, new RegExp('data-nav="' + id + '"[^>]*><span class="nav-no">\\d+</span><span class="nav-name">[^<]+</span><span class="nav-tag">'), id + ' 为真数据模块不应标注原型');
  }

  for (const [id, no, name] of MODULES) {
    await nav(env, id);
    html = env.screen.innerHTML;
    assert.match(html, new RegExp('data-module="' + id + '"'), name + ' 应切换成功');
    assert.match(html, new RegExp('data-nav="' + id + '" aria-current="page"'));
    assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
    assert.match(html, new RegExp('总部电脑版 / ' + no + ' ' + name));
    assert.equal(navItems(html).length, 12);
    assert.match(html, /模拟\/演示/);
    assert.doesNotMatch(html, /[¥￥]/);
  }

  // 非法模块名不改变当前模块
  await nav(env, 'not-a-module');
  assert.match(env.screen.innerHTML, /data-module="audit"/);
});

test('v0.5 总部电脑版：经营总览看板保留门店汇总卡、T+1、配置版本，并支持门店下钻与返回（含门店管理入口）', async t => {
  const { post, openHq } = await startServer(t);
  const { data: o } = await post('/api/orders', {
    storeId: 'longxu', clientId: 'hq-desktop-client-01', requestId: 'hq-desktop-drill-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal((await post('/api/orders/' + o.id + '/pay', { clientId: 'hq-desktop-client-01' })).status, 200);

  const env = await openHq();
  await login(env);
  await env.handlers.change[0]({ target: { id: 'date', value: '2026-12-16' } });
  const home = env.screen.innerHTML;
  assert.match(home, /<h1>经营总览<\/h1>/);
  assert.match(home, /id="config-version"[^>]*>配置版本：1\.0\.0<\/span>/);
  assert.match(home, /门店汇总/);
  assert.match(home, /经营待办/);
  assert.match(home, /T\+1 结算演示/);
  assert.match(home, /id="settle"/);
  assert.match(home, /工厂供货与配送/);
  assert.match(home, /data-source="live"/);
  const lxCard = home.match(/data-store-detail="longxu"[\s\S]*?<\/button>/);
  assert.ok(lxCard);
  assert.match(lxCard[0], /有效收银（元）<\/span><span class="store-metric-val price">23\.00元<\/span>/);
  assert.match(lxCard[0], /待结算金额<\/span><span class="store-metric-val price">40\.00元<\/span>/);
  assert.doesNotMatch(home, new RegExp(o.number), '总览不平铺订单明细');

  // 下钻：龙圩门店详情（含只读配置版本、库存、流水、订单）
  await click(env, { dataset: { storeDetail: 'longxu' } });
  let detail = env.screen.innerHTML;
  assert.match(detail, /data-module="overview"/);
  assert.match(detail, /梧州龙圩店 · 门店详情/);
  assert.match(detail, /配置版本：1\.0\.0/);
  assert.match(detail, /返回总部首页/);
  assert.match(detail, /该店库存（只读）/);
  assert.match(detail, /该店收银流水（账本）/);
  assert.match(detail, new RegExp(o.number));
  await click(env, { id: 'back-hq', dataset: { backHq: '1' } });
  assert.match(env.screen.innerHTML, /<h1>经营总览<\/h1>/);
  assert.doesNotMatch(env.screen.innerHTML, /门店详情/);

  // 经营待办卡片跳转到采购管理并带筛选
  await click(env, { dataset: { nav: 'purchase', purchaseFilter: 'transit' } });
  assert.match(env.screen.innerHTML, /data-module="purchase"/);
  assert.match(env.screen.innerHTML, /class="on" data-purchase-filter="transit"/);

  // 门店管理：表格列出全部门店并可下钻，返回回到门店管理
  await nav(env, 'stores');
  const storesHtml = env.screen.innerHTML;
  assert.match(storesHtml, /data-table="stores"/);
  assert.match(storesHtml, /梧州龙圩店/);
  assert.match(storesHtml, /梧州万秀店/);
  assert.match(storesHtml, /加盟店/);
  assert.match(storesHtml, /<button type="button" class="primary" data-store-detail="wanxiu">查看详情<\/button>/);
  await click(env, { dataset: { storeDetail: 'wanxiu' } });
  detail = env.screen.innerHTML;
  assert.match(detail, /data-module="stores"/);
  assert.match(detail, /梧州万秀店 · 门店详情/);
  assert.match(detail, /返回门店管理/);
  assert.doesNotMatch(detail, new RegExp(o.number), '万秀详情不混入龙圩订单');
  await click(env, { id: 'back-hq', dataset: { backHq: '1' } });
  assert.match(env.screen.innerHTML, /data-table="stores"/);

  // 切换模块会清除下钻状态
  await click(env, { dataset: { storeDetail: 'longxu' } });
  await nav(env, 'overview');
  assert.doesNotMatch(env.screen.innerHTML, /门店详情/);
});

test('v0.5 总部电脑版：订单/采购/库存/财务模块渲染现有 API 真数据并携带会话令牌', async t => {
  const { origin, post, openHq } = await startServer(t);
  // 顾客订单（龙圩，23.00元，已模拟付款）
  const { data: order } = await post('/api/orders', {
    storeId: 'longxu', clientId: 'hq-desktop-client-02', requestId: 'hq-desktop-live-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal((await post('/api/orders/' + order.id + '/pay', { clientId: 'hq-desktop-client-02' })).status, 200);
  // 门店原料采购单（龙圩，余额模拟付款）
  const { data: storeLogin } = await post('/api/auth/store/login', {
    storeId: 'longxu', username: DEMO_CREDENTIALS.stores.longxu.user, password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const { data: po } = await post('/api/procurement', { requestId: 'hq-desktop-po-01', items: [{ productId: 'rice-pho', qty: 2 }] }, storeLogin.token);
  assert.ok(po.id && Number.isInteger(po.totalFen));
  assert.equal(po.approvalStatus, 'pending');
  const { data: hqSeedLogin } = await post('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal((await post('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hqSeedLogin.token)).status, 200);
  assert.equal((await post('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, storeLogin.token)).status, 200);

  const env = await openHq();
  await login(env);
  const token = JSON.parse(env.sessionStorage.getItem('hfHqSession')).token;
  assert.ok(token);
  await env.handlers.change[0]({ target: { id: 'date', value: '2026-12-16' } });

  // 06 订单管理：/api/orders 真数据，按门店筛选，支持模拟退款
  env.fetchLog.length = 0;
  await nav(env, 'orders');
  let html = env.screen.innerHTML;
  const ordersCall = env.fetchLog.find(x => x.path === '/api/orders');
  assert.ok(ordersCall, '订单管理应请求 /api/orders');
  assert.equal(ordersCall.auth, 'Bearer ' + token, '应携带总部会话令牌');
  assert.match(html, /data-table="orders"/);
  assert.match(html, new RegExp(order.number));
  assert.match(html, /23\.00元/);
  assert.match(html, new RegExp('data-refund="' + order.id + '"'));
  assert.doesNotMatch(html, /界面原型 · 未接真实数据/);
  await env.handlers.change[0]({ target: { id: 'order-store-filter', value: 'wanxiu' } });
  assert.doesNotMatch(env.screen.innerHTML, new RegExp(order.number), '筛选万秀后不显示龙圩订单');
  assert.match(env.screen.innerHTML, /<option value="wanxiu" selected>/);
  await env.handlers.change[0]({ target: { id: 'order-store-filter', value: '' } });
  await click(env, { dataset: { refund: order.id } });
  assert.match(env.message.textContent, /已完成模拟退款/);
  assert.match(env.screen.innerHTML, new RegExp(order.number + '[\\s\\S]*?已退款'));

  // 05 采购管理：/api/supply/overview 真数据 + 总部调度动作
  env.fetchLog.length = 0;
  await nav(env, 'purchase');
  html = env.screen.innerHTML;
  const supplyCall = env.fetchLog.find(x => x.path === '/api/supply/overview');
  assert.ok(supplyCall);
  assert.equal(supplyCall.auth, 'Bearer ' + token);
  assert.match(html, new RegExp(po.number));
  assert.match(html, /确认备货/);
  assert.match(html, /data-purchase-filter="todo"/);
  await click(env, { dataset: { purchaseFilter: 'done' } });
  assert.doesNotMatch(env.screen.innerHTML, new RegExp(po.number), '已签收筛选下不显示待备货单');
  await click(env, { dataset: { purchaseFilter: 'all' } });
  await env.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'pack', id: po.id } }) } });
  assert.match(env.message.textContent, /配送进度已更新/);
  assert.match(env.screen.innerHTML, /发车配送/);

  // 04 库存供应链：门店库存总表、流水与供货品目
  await nav(env, 'inventory');
  html = env.screen.innerHTML;
  assert.match(html, /data-table="inventory"/);
  assert.match(html, /河粉账面库存/);
  assert.match(html, /梧州龙圩店 · 库存流水/);
  assert.match(html, /零售付款扣减/);
  assert.match(html, /工厂鲜切河粉/);
  assert.match(html, /48\.00元/);
  assert.match(html, / kg/);

  // 07 财务结算：与 /api/hq 服务端口径一致
  await nav(env, 'finance');
  html = env.screen.innerHTML;
  const hqData = await fetch(origin + '/api/hq?date=2026-12-16', { headers: { authorization: 'Bearer ' + token } }).then(r => r.json());
  const yuan = fen => (fen / 100).toFixed(2).replace('.', '\\.') + '元';
  assert.ok(Number.isInteger(hqData.summary.salesFen) && Number.isInteger(hqData.summary.pendingFen));
  assert.match(html, new RegExp('当日模拟收款（人民币 RMB）</span><div class="kpi-value"><span class="price">' + yuan(hqData.summary.salesFen)));
  assert.match(html, new RegExp('当日模拟退款</span><div class="kpi-value">' + yuan(hqData.summary.refundsFen)));
  assert.match(html, new RegExp('全门店待结算（含前序未结）</span><div class="kpi-value"><span class="price">' + yuan(hqData.summary.pendingFen)));
  assert.match(html, /data-table="finance-stores"/);
  assert.match(html, /加盟店 小计/);
  assert.match(html, /T\+1 结算演示/);
  assert.match(html, /data-table="ledger"/);
  assert.match(html, new RegExp(order.number));
  assert.match(html, /模拟退款/);
  assert.match(html, /原料采购资金（B2B，与顾客收银独立）/);
  assert.match(html, new RegExp('采购付款合计</span><div class="kpi-value">' + (po.totalFen / 100).toFixed(2).replace('.', '\\.') + '元'));
  assert.match(html, /人民币 RMB/);
  assert.doesNotMatch(html, /[¥￥]/);
  assert.doesNotMatch(html, /界面原型 · 未接真实数据/);
  // 财务结算内保留 #settle 按钮并携带总部令牌调用 /api/hq/settle；结算后批次与合计同步展示
  assert.match(html, /id="settle"/);
  env.fetchLog.length = 0;
  await click(env, { id: 'settle' });
  const settleCall = env.fetchLog.find(x => x.path === '/api/hq/settle' && x.method === 'POST');
  assert.ok(settleCall, '点击结算按钮应调用 /api/hq/settle');
  assert.equal(settleCall.auth, 'Bearer ' + token);
  const settled = await post('/api/hq/settle', { date: '2026-12-16' }, token);
  assert.equal(settled.status, 200);
  assert.equal(settled.data.batches.length, 2);
  await nav(env, 'finance');
  assert.match(env.screen.innerHTML, /已模拟结算/);
  assert.match(env.screen.innerHTML, new RegExp('当日已模拟结算批次合计</span><div class="kpi-value">' + yuan(hqData.summary.pendingFen)));
});

test('v0.5 总部电脑版：原型模块明确标注模拟标记且不请求业务接口，会员营销横幅仍走真实接口', async t => {
  const { openHq } = await startServer(t);
  const env = await openHq();
  await login(env);

  for (const id of PROTO) {
    env.fetchLog.length = 0;
    await nav(env, id);
    const html = env.screen.innerHTML;
    assert.match(html, new RegExp('data-module="' + id + '" data-data="(proto|mixed)"'));
    assert.match(html, /class="sim-tag proto-tag" data-proto="1"/, id + ' 模块头应有原型标记');
    assert.match(html, /界面原型 · 未接真实数据/);
    assert.match(html, /class="sim-banner proto-banner" data-proto="1"/, id + ' 应有原型说明横幅');
    assert.match(html, /示例数据/);
    assert.match(html, /示例/);
    assert.match(html, /模拟\/演示/);
    assert.doesNotMatch(html, /[¥￥]/);
    for (const m of html.matchAll(/(-?\d+(?:\.\d+)?)元/g)) assert.match(m[1], /^-?\d+\.\d{2}$/, '金额统一两位小数「元」');
    // 原型模块不读业务数据接口（仅会话校验与只读配置版本）
    assert.ok(!env.fetchLog.some(x => /^\/api\/(supply|orders)/.test(x.path)), id + ' 不应请求采购/订单接口');
    assert.ok(!env.fetchLog.some(x => x.method === 'POST'), id + ' 不应提交任何接口');
    // 原型操作按钮禁用
    for (const b of html.matchAll(/<button[^>]*>[^<]*（原型）<\/button>/g)) assert.match(b[0], /disabled/);
  }

  // 真数据模块不带原型标记
  for (const id of LIVE) {
    await nav(env, id);
    assert.match(env.screen.innerHTML, new RegExp('data-module="' + id + '" data-data="live"'));
    assert.doesNotMatch(env.screen.innerHTML, /data-proto="1"/, id + ' 不应出现原型标记');
  }

  // 会员营销：首页宣传横幅为真实接口（/api/hq/banner），其余为原型
  await nav(env, 'members');
  assert.match(env.screen.innerHTML, /id="banner"/);
  assert.match(env.screen.innerHTML, /已接本地接口 \/api\/hq\/banner/);
  env.fetchLog.length = 0;
  await env.handlers.submit[0]({
    preventDefault() {},
    target: { id: 'banner', _fields: { kicker: '眉题测试', title: '桌面版横幅', subtitle: '副标题', cta: '去点单', active: 'on' } },
  });
  assert.match(env.message.textContent, /首页宣传横幅已保存/);
  assert.ok(env.fetchLog.some(x => x.path === '/api/hq/banner' && x.method === 'POST'));
  assert.match(env.screen.innerHTML, /value="桌面版横幅"/);

  // 退出后清空模块状态，重新登录回到经营总览
  await click(env, { id: 'logout-btn' });
  assert.match(env.screen.innerHTML, /总部运营登录/);
  assert.doesNotMatch(env.screen.innerHTML, /data-nav=/);
  await login(env);
  assert.match(env.screen.innerHTML, /data-module="overview"/);
});

test('v0.5 总部电脑版：源码不含裸 ¥ 符号，原型示例金额以整数分定义', () => {
  const src = readFileSync(resolve(root, 'web/hq.js'), 'utf8');
  assert.doesNotMatch(src, /[¥￥]/);
  // fmt(...) 内直接写入的示例金额均为整数分字面量
  for (const m of src.matchAll(/fmt\((\d[\d.]*)\)/g)) assert.match(m[1], /^\d+$/, '示例金额必须为整数分：' + m[1]);
  for (const m of src.matchAll(/\['示例[^\]]*?(\d+(?:\.\d+)?),\s*'(?:全部门店|直营试点)'/g)) assert.match(m[1], /^\d+$/);
});
