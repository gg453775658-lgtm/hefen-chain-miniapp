import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';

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
  const server = createDemoServer({ db: null, now: () => new Date('2026-12-16T04:00:00Z'), env: { DEMO_MODE: '1' } });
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
