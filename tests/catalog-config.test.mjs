import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { BUILTIN_CATALOG, DEFAULT_CATALOG_PATH, loadCatalog } from '../server/catalog.mjs';
import { createDemoServer } from '../server/index.mjs';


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

async function startServer(t, opts = {}) {
  const server = createDemoServer({
    db: null,
    now: () => new Date('2026-12-16T04:00:00Z'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    ...opts,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { origin, call };
}

test('XW-401 默认 config/catalog.json 加载生效且与原有数据与接口字段完全一致', async t => {
  const loaded = loadCatalog(DEFAULT_CATALOG_PATH);
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.fallback, false);
  assert.equal(loaded.version, '1.0.0');
  assert.deepEqual(loaded.stores, BUILTIN_CATALOG.stores);
  assert.deepEqual(loaded.defaultBanner, BUILTIN_CATALOG.defaultBanner);
  assert.deepEqual(loaded.products, BUILTIN_CATALOG.products);
  assert.deepEqual(loaded.supplies, BUILTIN_CATALOG.supplies);

  const { call } = await startServer(t);
  const { status: sStatus, data: storesRes } = await call('/api/stores');
  assert.equal(sStatus, 200);
  assert.deepEqual(storesRes.stores, BUILTIN_CATALOG.stores);

  const { status: cStatus, data: catRes } = await call('/api/catalog?storeId=longxu');
  assert.equal(cStatus, 200);
  assert.deepEqual(catRes.store, BUILTIN_CATALOG.stores[0]);
  assert.equal(catRes.products.length, 4);
  assert.equal(catRes.products[0].priceFen, 1800);
  assert.ok(Number.isInteger(catRes.products[0].priceFen));

  const hqLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(hqLogin.status, 200);
  const hqAuth = { authorization: 'Bearer ' + hqLogin.data.token };
  const { status: hqStatus, data: hqRes } = await call('/api/hq?date=2026-12-16', undefined, hqAuth);
  assert.equal(hqStatus, 200);
  assert.equal(hqRes.configVersion, '1.0.0');
  assert.ok(hqRes.summary && typeof hqRes.summary.netSalesFen === 'number');
});

test('XW-401 自定义 catalog.json 配置加载生效（门店/菜单/价格/采购品/版本）并保持整数分金额逻辑', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw401-custom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const customConfig = structuredClone(BUILTIN_CATALOG);
  customConfig.version = '2.4.1-pilot';
  customConfig.stores[0].name = '梧州龙圩旗舰店（配置化）';
  customConfig.products[0].name = '特选鲜汤牛肉河粉';
  customConfig.products[0].priceFen = 2100;
  customConfig.products[0].sizes[1].priceFen = 400;
  customConfig.products[0].toppings[0].priceFen = 250;
  customConfig.supplies[0].name = '工厂鲜切河粉（特供）';
  customConfig.supplies[0].priceFen = 5200;

  const customPath = join(dir, 'catalog.json');
  writeFileSync(customPath, JSON.stringify(customConfig, null, 2));

  const loaded = loadCatalog(customPath);
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.fallback, false);
  assert.equal(loaded.version, '2.4.1-pilot');
  assert.equal(loaded.stores[0].name, '梧州龙圩旗舰店（配置化）');
  assert.equal(loaded.products[0].priceFen, 2100);
  assert.equal(loaded.supplies[0].priceFen, 5200);

  // 通过环境变量 CATALOG_CONFIG_PATH 注入并走真实 HTTP 验证
  const { call } = await startServer(t, {
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', CATALOG_CONFIG_PATH: customPath },
  });

  const { data: cat } = await call('/api/catalog?storeId=longxu');
  assert.equal(cat.store.name, '梧州龙圩旗舰店（配置化）');
  assert.equal(cat.products[0].name, '特选鲜汤牛肉河粉');
  assert.equal(cat.products[0].priceFen, 2100);

  // 零售下单按配置整数分计算：(2100 + 400 + 250) * 2 = 5500 分
  const { status: ordStatus, data: order } = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw401-client-01',
    requestId: 'xw401-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 2 }],
  });
  assert.equal(ordStatus, 200);
  assert.equal(order.totalFen, 5500);
  assert.equal(order.items[0].name, '特选鲜汤牛肉河粉');
  assert.equal(order.items[0].unitFen, 2750);

  // 采购下单按配置整数分计算：5200 * 2 = 10400 分
  const storeLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(storeLogin.status, 200);
  const storeAuth = { authorization: 'Bearer ' + storeLogin.data.token };
  const { status: poStatus, data: po } = await call('/api/procurement', {
    requestId: 'xw401-po-01',
    items: [{ productId: 'rice-pho', qty: 2 }],
  }, storeAuth);
  assert.equal(poStatus, 200);
  assert.equal(po.totalFen, 10400);
  assert.equal(po.items[0].name, '工厂鲜切河粉（特供）');

  // 总部接口返回自定义配置版本
  const hqLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(hqLogin.status, 200);
  const { data: hq } = await call('/api/hq?date=2026-12-16', undefined, {
    authorization: 'Bearer ' + hqLogin.data.token,
  });
  assert.equal(hq.configVersion, '2.4.1-pilot');
  assert.equal(hq.stores[0].name, '梧州龙圩旗舰店（配置化）');
});

test('XW-401 配置缺失或损坏时自动回退内置默认且服务不崩溃', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw401-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 配置文件缺失
  const missingPath = join(dir, 'does-not-exist.json');
  const fromMissing = loadCatalog(missingPath);
  assert.equal(fromMissing.source, 'builtin');
  assert.equal(fromMissing.fallback, true);
  assert.equal(fromMissing.version, BUILTIN_CATALOG.version);
  assert.deepEqual(fromMissing.stores, BUILTIN_CATALOG.stores);
  assert.deepEqual(fromMissing.products, BUILTIN_CATALOG.products);
  assert.deepEqual(fromMissing.supplies, BUILTIN_CATALOG.supplies);

  // 2) JSON 语法损坏
  const brokenJsonPath = join(dir, 'broken.json');
  writeFileSync(brokenJsonPath, '{ "version": "1.0.0", "stores": [ broken');
  const fromBroken = loadCatalog(brokenJsonPath);
  assert.equal(fromBroken.source, 'builtin');
  assert.equal(fromBroken.fallback, true);
  assert.equal(fromBroken.version, BUILTIN_CATALOG.version);

  // 3) 结构损坏：缺少 version 或非整数分价格（浮点/负数）
  const badVersionPath = join(dir, 'no-version.json');
  const noVersion = structuredClone(BUILTIN_CATALOG);
  delete noVersion.version;
  writeFileSync(badVersionPath, JSON.stringify(noVersion));
  assert.equal(loadCatalog(badVersionPath).fallback, true);

  const floatPricePath = join(dir, 'float-price.json');
  const floatPrice = structuredClone(BUILTIN_CATALOG);
  floatPrice.version = '1.2.0';
  floatPrice.products[0].priceFen = 18.5;
  writeFileSync(floatPricePath, JSON.stringify(floatPrice));
  assert.equal(loadCatalog(floatPricePath).fallback, true);

  const negativeSupplyPath = join(dir, 'negative-supply.json');
  const negSupply = structuredClone(BUILTIN_CATALOG);
  negSupply.version = '1.2.0';
  negSupply.supplies[0].priceFen = -100;
  writeFileSync(negativeSupplyPath, JSON.stringify(negSupply));
  assert.equal(loadCatalog(negativeSupplyPath).fallback, true);

  // 4) 缺失或损坏配置启动真实 HTTP 服务均不崩溃，且可正常点单、查总部并展示回退版本
  for (const badPath of [missingPath, brokenJsonPath, floatPricePath]) {
    const { call } = await startServer(t, { catalogPath: badPath });
    const { status: catStatus, data: cat } = await call('/api/catalog?storeId=longxu');
    assert.equal(catStatus, 200);
    assert.equal(cat.store.name, '梧州龙圩店');
    assert.equal(cat.products[0].priceFen, 1800);

    const { status: ordStatus, data: ord } = await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'xw401-fallback-client',
      requestId: 'xw401-fallback-order',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    assert.equal(ordStatus, 200);
    assert.equal(ord.totalFen, 1800);

    const hqLogin = await call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(hqLogin.status, 200);
    const { status: hqStatus, data: hq } = await call('/api/hq?date=2026-12-16', undefined, {
      authorization: 'Bearer ' + hqLogin.data.token,
    });
    assert.equal(hqStatus, 200);
    assert.equal(hq.configVersion, BUILTIN_CATALOG.version);
  }
});

test('XW-401 总部端页面只读显示配置版本（含正常加载与回退），并保持登录隔离、人民币元与模拟标记', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw401-hq-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const customConfig = structuredClone(BUILTIN_CATALOG);
  customConfig.version = '3.1.0-rc1';
  const customPath = join(dir, 'custom.json');
  writeFileSync(customPath, JSON.stringify(customConfig));
  const missingPath = join(dir, 'missing.json');

  for (const [label, opts, expectedVersion] of [
    ['默认配置', {}, '1.0.0'],
    ['自定义配置', { catalogPath: customPath }, '3.1.0-rc1'],
    ['缺失回退', { catalogPath: missingPath }, BUILTIN_CATALOG.version],
  ]) {
    const { origin } = await startServer(t, opts);
    const [commonJs, hqJs] = await Promise.all([
      fetch(origin + '/common.js').then(r => r.text()),
      fetch(origin + '/hq.js').then(r => r.text()),
    ]);

    const hEnv = makePortalEnv(origin);
    vm.runInContext(commonJs, hEnv.ctx);
    vm.runInContext(hqJs, hEnv.ctx);

    // 登录前处于总部登录页，不暴露配置版本或业务数据（三端登录隔离）
    await waitFor(() => /总部运营登录/.test(hEnv.screen.innerHTML));
    assert.doesNotMatch(hEnv.screen.innerHTML, /配置版本/, label + ' 登录前不应显示配置版本');

    // 登录总部运营端
    await hEnv.handlers.submit[0]({
      preventDefault() {},
      target: {
        id: 'hq-login',
        matches: () => false,
        _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
      },
    });

    const homeHtml = hEnv.screen.innerHTML;
    assert.match(homeHtml, new RegExp('id="config-version"[^>]*>配置版本：' + expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '</span>'), label + ' 总部首页应只读显示配置版本');
    // 确认只读：不存在可编辑配置版本的 input/textarea/select
    assert.doesNotMatch(homeHtml, /<input[^>]+config[-_]?version/i, label + ' 配置版本必须为只读');
    assert.match(homeHtml, /模拟\/演示/);
    assert.match(homeHtml, /人民币 RMB/);
    assert.match(homeHtml, /元/);
    assert.doesNotMatch(homeHtml, /[¥￥]/);

    // 进入门店详情页后同样保留只读配置版本展示
    await hEnv.handlers.click[0]({
      target: { closest: () => ({ type: 'button', dataset: { storeDetail: 'longxu' } }) },
    });
    const detailHtml = hEnv.screen.innerHTML;
    assert.match(detailHtml, new RegExp('配置版本：' + expectedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});
