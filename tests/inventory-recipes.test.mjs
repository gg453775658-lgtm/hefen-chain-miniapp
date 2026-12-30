import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  BUILTIN_CATALOG, DEFAULT_CATALOG_PATH, loadCatalog,
  MAX_PRICE_FEN, MAX_ORDER_TOTAL_FEN, MAX_RECIPE_QTY, MAX_CASE_GRAMS, MAX_STOCK_QTY,
} from '../server/catalog.mjs';
import {
  emptyState, createOrder, payOrder, refundOrder, changeStatus,
  createProcurement, settle, hqView,
} from '../server/model.mjs';
import {
  reserveRetail, consumeRetail, restoreRetail, consumeOrderUsage,
  acceptProcurementStock, inventoryView, visibleCatalog,
} from '../server/inventory.mjs';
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

async function startServer(t, { initial = '2026-12-16T04:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, catalogPath, catalog } = {}) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env, catalogPath, catalog });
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

function makeCustomConfig(mutator) {
  const cfg = structuredClone(BUILTIN_CATALOG);
  mutator(cfg);
  return cfg;
}

test('XW-403 配置化配方与安全库存阈值（整数单位校验与损坏回退）', t => {
  const loaded = loadCatalog(DEFAULT_CATALOG_PATH);
  assert.equal(loaded.source, 'file');
  assert.equal(loaded.fallback, false);
  assert.deepEqual(loaded.inventory, BUILTIN_CATALOG.inventory);
  for (const ing of loaded.inventory.ingredients) {
    assert.ok(Number.isInteger(ing.lowStockThreshold) && ing.lowStockThreshold >= 0);
    for (const qty of Object.values(ing.initialStock)) {
      assert.ok(Number.isInteger(qty) && qty >= 0);
    }
  }
  for (const recipe of Object.values(loaded.inventory.toppingRecipes)) {
    for (const qty of Object.values(recipe)) {
      assert.ok(Number.isInteger(qty) && qty >= 1);
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'xw403-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 自定义整数配方与阈值正常加载
  const validPath = join(dir, 'valid.json');
  const custom = makeCustomConfig(c => {
    c.inventory.ingredients.find(x => x.id === 'egg').lowStockThreshold = 3;
    c.inventory.ingredients.find(x => x.id === 'egg').initialStock.longxu = 10;
    c.inventory.toppingRecipes.tofu = { tofu: 4 };
  });
  writeFileSync(validPath, JSON.stringify(custom, null, 2));
  const okLoaded = loadCatalog(validPath);
  assert.equal(okLoaded.fallback, false);
  assert.equal(okLoaded.inventory.ingredients.find(x => x.id === 'egg').lowStockThreshold, 3);
  assert.equal(okLoaded.inventory.toppingRecipes.tofu.tofu, 4);

  // 2) 非整数用量、负阈值或引用未知原料均触发安全回退
  const badCases = [
    ['float-recipe', c => { c.inventory.toppingRecipes.egg.egg = 1.5; }],
    ['zero-recipe', c => { c.inventory.toppingRecipes.tofu.tofu = 0; }],
    ['negative-threshold', c => { c.inventory.ingredients[0].lowStockThreshold = -1; }],
    ['unknown-ingredient', c => { c.inventory.toppingRecipes.egg = { nonexistent: 1 }; }],
    ['float-initial', c => { c.inventory.ingredients[0].initialStock.longxu = 2.5; }],
  ];
  for (const [name, fn] of badCases) {
    const p = join(dir, name + '.json');
    writeFileSync(p, JSON.stringify(makeCustomConfig(fn)));
    const res = loadCatalog(p);
    assert.equal(res.fallback, true, name + ' 非法库存配方配置应回退内置默认');
  }
});

test('XW-403 配方扣减：下单占用、超时释放、付款实扣（河粉与卤蛋/油豆腐/青菜/牛肉同步扣减）', async t => {
  const { setTime, call, login } = await startServer(t, { initial: '2026-12-16T04:00:00Z' });
  const lxAuth = await login('store', 'longxu');
  const wxAuth = await login('store', 'wanxiu');
  const getInv = async (auth) => (await call('/api/procurement', undefined, auth)).data.inventory;
  const findIng = (inv, id) => inv.ingredients.find(x => x.ingredientId === id);

  // 初始库存快照（龙圩：河粉1500g, 卤蛋20颗, 油豆腐30块, 青菜1200g, 牛肉1000g）
  const initLx = await getInv(lxAuth);
  assert.equal(initLx.riceGrams, 1500);
  assert.equal(findIng(initLx, 'egg').stockQty, 20);
  assert.equal(findIng(initLx, 'tofu').stockQty, 30);
  assert.equal(findIng(initLx, 'greens').stockQty, 1200);
  assert.equal(findIng(initLx, 'beef').stockQty, 1000);

  // 1) 顾客下单：2 碗大碗牛肉河粉 + 卤蛋 + 油豆腐 + 时令青菜 + 加牛肉
  // 预计用量：河粉 300*2=600g；牛肉 (50+40)*2=180g；卤蛋 1*2=2颗；油豆腐 3*2=6块；青菜 50*2=100g
  // 金额整数分：(1800 + 300 + 200 + 300 + 300 + 600) * 2 = 7000 分
  const created = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-client-01',
    requestId: 'xw403-recipe-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg', 'tofu', 'greens', 'beef'], qty: 2 }],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.totalFen, 7000);
  assert.ok(Number.isInteger(created.data.totalFen));

  // 下单后未付款 -> 账面不变，占用增加，可用减少
  const afterHold = await getInv(lxAuth);
  assert.equal(afterHold.riceGrams, 1500);
  assert.equal(afterHold.heldRiceGrams, 600);
  assert.equal(afterHold.availableRiceGrams, 900);
  assert.equal(findIng(afterHold, 'egg').stockQty, 20);
  assert.equal(findIng(afterHold, 'egg').heldQty, 2);
  assert.equal(findIng(afterHold, 'egg').availableQty, 18);
  assert.equal(findIng(afterHold, 'tofu').heldQty, 6);
  assert.equal(findIng(afterHold, 'tofu').availableQty, 24);
  assert.equal(findIng(afterHold, 'greens').heldQty, 100);
  assert.equal(findIng(afterHold, 'greens').availableQty, 1100);
  assert.equal(findIng(afterHold, 'beef').heldQty, 180);
  assert.equal(findIng(afterHold, 'beef').availableQty, 820);

  // 2) 付款实扣 -> 占用清零，账面与可用同步扣减，且写入库存流水
  const paid = await call('/api/orders/' + created.data.id + '/pay', { clientId: 'xw403-client-01' });
  assert.equal(paid.status, 200);
  const afterPay = await getInv(lxAuth);
  assert.equal(afterPay.riceGrams, 900);
  assert.equal(afterPay.heldRiceGrams, 0);
  assert.equal(afterPay.availableRiceGrams, 900);
  assert.equal(findIng(afterPay, 'egg').stockQty, 18);
  assert.equal(findIng(afterPay, 'egg').heldQty, 0);
  assert.equal(findIng(afterPay, 'tofu').stockQty, 24);
  assert.equal(findIng(afterPay, 'greens').stockQty, 1100);
  assert.equal(findIng(afterPay, 'beef').stockQty, 820);
  assert.ok(afterPay.movements.some(m => m.kind === 'retail_debit' && m.grams === -600));
  assert.ok(afterPay.movements.some(m => m.kind === 'recipe_debit' && m.ingredientId === 'tofu' && m.qty === -6));

  // 万秀店库存完全隔离不受影响
  const wxInv = await getInv(wxAuth);
  assert.equal(wxInv.riceGrams, 1000);
  assert.equal(findIng(wxInv, 'egg').stockQty, 16);
  assert.equal(findIng(wxInv, 'tofu').stockQty, 24);

  // 3) 另建一笔未付款订单，16 分钟后超时自动释放河粉与配菜占用
  const expOrder = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-client-02',
    requestId: 'xw403-expire-order-01',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: ['egg', 'tofu'], qty: 2 }],
  });
  assert.equal(expOrder.status, 200);
  const held2 = await getInv(lxAuth);
  assert.equal(held2.heldRiceGrams, 400);
  assert.equal(findIng(held2, 'egg').heldQty, 2);
  assert.equal(findIng(held2, 'tofu').heldQty, 6);
  assert.equal(findIng(held2, 'greens').heldQty, 60); // tomato-pho 基础青菜 30*2

  setTime('2026-12-16T04:16:00Z');
  const afterExpire = await getInv(lxAuth);
  assert.equal(afterExpire.heldRiceGrams, 0);
  assert.equal(afterExpire.availableRiceGrams, 900);
  assert.equal(findIng(afterExpire, 'egg').heldQty, 0);
  assert.equal(findIng(afterExpire, 'egg').availableQty, 18);
  assert.equal(findIng(afterExpire, 'tofu').heldQty, 0);
  assert.equal(findIng(afterExpire, 'greens').heldQty, 0);
  assert.equal((await call('/api/orders/' + expOrder.data.id + '/pay', { clientId: 'xw403-client-02' })).status, 409);
});

test('XW-403 退款回补与幂等防重复扣/防重复回补（领域层 + HTTP 层）', async t => {
  // 1) 领域层直接多次调用 reserveRetail / consumeRetail / restoreRetail 保证幂等
  const now = new Date('2026-12-16T04:00:00Z');
  const st = emptyState();
  const o = createOrder(st, {
    storeId: 'longxu',
    clientId: 'xw403-domain-01',
    requestId: 'xw403-domain-req-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg', 'tofu'], qty: 2 }],
  }, now);
  assert.equal(reserveRetail(st, o, now), true);
  assert.equal(reserveRetail(st, o, now), false);
  assert.equal(consumeRetail(st, o, now), true);
  // 即使在状态尚未改变时重复调 consumeRetail，也绝不重复扣减
  assert.equal(consumeRetail(st, o, now), false);
  payOrder(st, o, now);
  const invAfterPay = inventoryView(st, 'longxu', now);
  assert.equal(invAfterPay.riceGrams, 1100); // 1500 - 400
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'egg').stockQty, 18); // 20 - 2
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'tofu').stockQty, 24); // 30 - 6
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'beef').stockQty, 900); // 1000 - 100

  refundOrder(st, o, now);
  assert.equal(restoreRetail(st, o, now), true);
  assert.equal(restoreRetail(st, o, now), false);
  const invAfterRefund = inventoryView(st, 'longxu', now);
  assert.equal(invAfterRefund.riceGrams, 1500);
  assert.equal(invAfterRefund.ingredients.find(i => i.ingredientId === 'egg').stockQty, 20);
  assert.equal(invAfterRefund.ingredients.find(i => i.ingredientId === 'tofu').stockQty, 30);
  assert.equal(invAfterRefund.ingredients.find(i => i.ingredientId === 'beef').stockQty, 1000);

  // 2) HTTP 层重放下单、重放付款、重放退款均严格幂等
  const { call, login } = await startServer(t);
  const lxAuth = await login('store', 'longxu');
  const hqAuth = await login('hq');
  const getInv = async () => (await call('/api/procurement', undefined, lxAuth)).data.inventory;

  const payload = {
    storeId: 'longxu',
    clientId: 'xw403-http-idem-01',
    requestId: 'xw403-http-idem-req-01',
    items: [{ productId: 'sour-pho', sizeId: 'large', toppingIds: ['egg', 'tofu', 'greens'], qty: 3 }],
  };
  const r1 = await call('/api/orders', payload);
  const r2 = await call('/api/orders', payload);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.data.id, r2.data.id);
  const invHeld = await getInv();
  assert.equal(invHeld.heldRiceGrams, 900);
  assert.equal(invHeld.ingredients.find(i => i.ingredientId === 'egg').heldQty, 3);
  assert.equal(invHeld.ingredients.find(i => i.ingredientId === 'tofu').heldQty, 9);
  assert.equal(invHeld.ingredients.find(i => i.ingredientId === 'greens').heldQty, 150);

  // 连续重放 3 次付款：只扣 1 次库存、记 1 条收款流水
  for (let i = 0; i < 3; i++) {
    const payRes = await call('/api/orders/' + r1.data.id + '/pay', { clientId: 'xw403-http-idem-01' });
    assert.equal(payRes.status, 200);
    assert.equal(payRes.data.status, 'paid');
  }
  const invPaid = await getInv();
  assert.equal(invPaid.riceGrams, 600);
  assert.equal(invPaid.ingredients.find(i => i.ingredientId === 'egg').stockQty, 17);
  assert.equal(invPaid.ingredients.find(i => i.ingredientId === 'tofu').stockQty, 21);
  assert.equal(invPaid.ingredients.find(i => i.ingredientId === 'greens').stockQty, 1050);
  assert.equal(invPaid.movements.filter(m => m.orderId === r1.data.id && m.kind === 'retail_debit').length, 1);
  assert.equal(invPaid.movements.filter(m => m.orderId === r1.data.id && m.kind === 'recipe_debit').length, 3);

  // 连续重放退款（门店退一次、总部再退一次）：只回补 1 次库存、记 1 条退款流水
  assert.equal((await call('/api/orders/' + r1.data.id + '/refund', {}, lxAuth)).status, 200);
  assert.equal((await call('/api/orders/' + r1.data.id + '/refund', {}, hqAuth)).status, 200);
  const invRestored = await getInv();
  assert.equal(invRestored.riceGrams, 1500);
  assert.equal(invRestored.ingredients.find(i => i.ingredientId === 'egg').stockQty, 20);
  assert.equal(invRestored.ingredients.find(i => i.ingredientId === 'tofu').stockQty, 30);
  assert.equal(invRestored.ingredients.find(i => i.ingredientId === 'greens').stockQty, 1200);
  assert.equal(invRestored.movements.filter(m => m.orderId === r1.data.id && m.kind === 'retail_refund').length, 1);
  assert.equal(invRestored.movements.filter(m => m.orderId === r1.data.id && m.kind === 'recipe_refund').length, 3);

  const hqDay = await call('/api/hq?date=2026-12-16', undefined, hqAuth);
  assert.equal(hqDay.data.ledger.filter(e => e.orderId === r1.data.id && e.type === 'sale').length, 1);
  assert.equal(hqDay.data.ledger.filter(e => e.orderId === r1.data.id && e.type === 'refund').length, 1);
});

test('XW-403 配菜售罄联动与服务端校验：配菜不足时配菜/对应菜品不可选、服务端409拦截、退款后自动恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw403-soldout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 定制极少量库存以精准验证配菜售罄与菜品基础配方售罄：
  // 龙圩：河粉 5000g（充足），卤蛋 2 颗（阈值 1），油豆腐 5 块（每份需 3 块，扣 1 份后剩 2 块 < 3 即售罄），牛肉 90g（牛肉河粉基础需 50g，加牛肉需 40g）
  const customCfg = makeCustomConfig(c => {
    c.inventory.rice.initialStock.longxu = 5000;
    c.inventory.ingredients = [
      { id: 'egg', name: '卤蛋', unit: '颗', lowStockThreshold: 1, initialStock: { longxu: 2, wanxiu: 10 } },
      { id: 'tofu', name: '油豆腐', unit: '块', lowStockThreshold: 3, initialStock: { longxu: 5, wanxiu: 20 } },
      { id: 'greens', name: '时令青菜', unit: '克', lowStockThreshold: 100, initialStock: { longxu: 600, wanxiu: 600 } },
      { id: 'beef', name: '现切牛肉', unit: '克', lowStockThreshold: 60, initialStock: { longxu: 90, wanxiu: 500 } },
    ];
  });
  const cfgPath = join(dir, 'catalog.json');
  writeFileSync(cfgPath, JSON.stringify(customCfg));

  const { call, login } = await startServer(t, { catalogPath: cfgPath });
  const lxAuth = await login('store', 'longxu');
  const getCat = async (storeId = 'longxu') => (await call('/api/catalog?storeId=' + storeId)).data;

  // 1) 龙圩下 1 单：酸笋粉 + 卤蛋(×2) -> 卤蛋耗尽(0)；另下 1 单：酸笋粉 + 油豆腐(×1) -> 油豆腐剩 2 块(<3 块用量)
  const oEgg = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-01',
    requestId: 'xw403-so-egg',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
  });
  assert.equal(oEgg.status, 200);
  assert.equal((await call('/api/orders/' + oEgg.data.id + '/pay', { clientId: 'xw403-so-01' })).status, 200);

  const oTofu = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-01',
    requestId: 'xw403-so-tofu',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['tofu'], qty: 1 }],
  });
  assert.equal(oTofu.status, 200);
  assert.equal((await call('/api/orders/' + oTofu.data.id + '/pay', { clientId: 'xw403-so-01' })).status, 200);

  // 检查目录联动：卤蛋与油豆腐配菜不可选，但酸笋粉本身仍可选（无基础配方依赖）
  const cat1 = await getCat('longxu');
  const sour1 = cat1.products.find(p => p.id === 'sour-pho');
  assert.equal(sour1.available, true);
  assert.equal(sour1.toppings.find(x => x.id === 'egg').available, false);
  assert.equal(sour1.toppings.find(x => x.id === 'tofu').available, false);
  assert.equal(sour1.toppings.find(x => x.id === 'greens').available, true);

  // 服务端强制拦截：绕过前端直接传已售罄配菜（卤蛋或油豆腐）-> 409 INSUFFICIENT_STOCK
  const blockedEgg = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-02',
    requestId: 'xw403-blocked-egg',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(blockedEgg.status, 409);
  assert.equal(blockedEgg.data.code, 'INSUFFICIENT_STOCK');
  assert.match(blockedEgg.data.error, /卤蛋/);

  const blockedTofu = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-02',
    requestId: 'xw403-blocked-tofu',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['tofu'], qty: 1 }],
  });
  assert.equal(blockedTofu.status, 409);
  assert.equal(blockedTofu.data.code, 'INSUFFICIENT_STOCK');
  assert.match(blockedTofu.data.error, /油豆腐/);

  // 2) 牛肉基础配方 + 加牛肉配菜联动：
  // 牛肉初始 90g -> 下 1 碗牛肉河粉（用 50g）后剩 40g：
  //   - 招牌牛肉河粉基础需 50g -> 40 < 50 -> 牛肉河粉整道菜品自动售罄（ingredientSoldOut=true, available=false）
  //   - 酸笋粉上的“加牛肉”配菜需 40g -> 40 >= 40 -> 仍可选！
  const oBeef = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-03',
    requestId: 'xw403-so-beef-1',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(oBeef.status, 200);
  assert.equal((await call('/api/orders/' + oBeef.data.id + '/pay', { clientId: 'xw403-so-03' })).status, 200);

  const cat2 = await getCat('longxu');
  const beefDish = cat2.products.find(p => p.id === 'beef-pho');
  const sourDish = cat2.products.find(p => p.id === 'sour-pho');
  assert.equal(beefDish.ingredientSoldOut, true);
  assert.equal(beefDish.available, false);
  assert.ok(beefDish.sizes.every(s => s.available === false));
  assert.equal(sourDish.available, true);
  assert.equal(sourDish.toppings.find(x => x.id === 'beef').available, true);

  // 绕过前端直接点牛肉河粉 -> 409 INSUFFICIENT_STOCK
  const blockedBeefDish = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-so-03',
    requestId: 'xw403-blocked-beef-dish',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(blockedBeefDish.status, 409);
  assert.equal(blockedBeefDish.data.code, 'INSUFFICIENT_STOCK');
  assert.match(blockedBeefDish.data.error, /现切牛肉/);

  // 万秀店完全不受龙圩配菜售罄影响
  const wxCat = await getCat('wanxiu');
  assert.equal(wxCat.products.find(p => p.id === 'beef-pho').available, true);
  assert.equal(wxCat.products.find(p => p.id === 'sour-pho').toppings.find(x => x.id === 'egg').available, true);

  // 3) 退款回补后，牛肉河粉与卤蛋配菜自动恢复可售
  assert.equal((await call('/api/orders/' + oBeef.data.id + '/refund', {}, lxAuth)).status, 200);
  assert.equal((await call('/api/orders/' + oEgg.data.id + '/refund', {}, lxAuth)).status, 200);
  const cat3 = await getCat('longxu');
  assert.equal(cat3.products.find(p => p.id === 'beef-pho').available, true);
  assert.equal(cat3.products.find(p => p.id === 'beef-pho').ingredientSoldOut, false);
  assert.equal(cat3.products.find(p => p.id === 'sour-pho').toppings.find(x => x.id === 'egg').available, true);
});

test('XW-403 低库存提醒（门店端显示本店低库存清单、总部库存模块汇总各店低库存、三端隔离与前端渲染）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw403-lowstock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 设定清晰阈值：
  // 龙圩：卤蛋初始 6 颗（阈值 5），点 1 颗即触发低库存(5<=5)；油豆腐初始 12 块（阈值 8）
  // 万秀：卤蛋初始 16 颗（阈值 5），油豆腐初始 9 块（阈值 8），点 1 份(3块)后剩 6 块触发低库存
  const cfg = makeCustomConfig(c => {
    c.inventory.ingredients = [
      { id: 'egg', name: '卤蛋', unit: '颗', lowStockThreshold: 5, initialStock: { longxu: 6, wanxiu: 16 } },
      { id: 'tofu', name: '油豆腐', unit: '块', lowStockThreshold: 8, initialStock: { longxu: 12, wanxiu: 9 } },
      { id: 'greens', name: '时令青菜', unit: '克', lowStockThreshold: 300, initialStock: { longxu: 1200, wanxiu: 900 } },
      { id: 'beef', name: '现切牛肉', unit: '克', lowStockThreshold: 250, initialStock: { longxu: 1000, wanxiu: 800 } },
    ];
  });
  const cfgPath = join(dir, 'catalog.json');
  writeFileSync(cfgPath, JSON.stringify(cfg));

  const { origin, call, login } = await startServer(t, { catalogPath: cfgPath });
  const lxAuth = await login('store', 'longxu');
  const wxAuth = await login('store', 'wanxiu');
  const hqAuth = await login('hq');
  const courierAuth = await login('logistics');

  // 龙圩点 1 颗卤蛋（剩余 5 <= 5 -> 低库存）；万秀点 1 份油豆腐（剩余 6 <= 8 -> 低库存）
  const lxOrd = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'xw403-ls-lx',
    requestId: 'xw403-ls-lx-01',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal((await call('/api/orders/' + lxOrd.data.id + '/pay', { clientId: 'xw403-ls-lx' })).status, 200);

  const wxOrd = await call('/api/orders', {
    storeId: 'wanxiu',
    clientId: 'xw403-ls-wx',
    requestId: 'xw403-ls-wx-01',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['tofu'], qty: 1 }],
  });
  assert.equal((await call('/api/orders/' + wxOrd.data.id + '/pay', { clientId: 'xw403-ls-wx' })).status, 200);

  // API 层验证：门店只看本店低库存；总部汇总两店低库存；配送员与顾客隔离
  const lxProc = await call('/api/procurement', undefined, lxAuth);
  assert.equal(lxProc.status, 200);
  assert.equal(lxProc.data.inventory.lowStockCount, 1);
  assert.equal(lxProc.data.inventory.lowStockItems[0].id, 'egg');
  assert.equal(lxProc.data.inventory.lowStockItems[0].storeId, 'longxu');

  const wxProc = await call('/api/procurement', undefined, wxAuth);
  assert.equal(wxProc.status, 200);
  assert.equal(wxProc.data.inventory.lowStockCount, 1);
  assert.equal(wxProc.data.inventory.lowStockItems[0].id, 'tofu');
  assert.equal(wxProc.data.inventory.lowStockItems[0].storeId, 'wanxiu');

  // 跨店与越权隔离
  assert.equal((await call('/api/procurement?storeId=wanxiu', undefined, lxAuth)).status, 403);
  assert.equal((await call('/api/supply/overview', undefined, lxAuth)).status, 403);
  assert.equal((await call('/api/supply/overview')).status, 403);
  const courierView = await call('/api/supply/overview', undefined, courierAuth);
  assert.equal(courierView.status, 200);
  assert.equal(courierView.data.lowStockAlerts, undefined);
  assert.equal(courierView.data.inventory, undefined);

  const hqSupply = await call('/api/supply/overview', undefined, hqAuth);
  assert.equal(hqSupply.status, 200);
  assert.equal(hqSupply.data.lowStockAlerts.totalAlertCount, 2);
  assert.equal(hqSupply.data.lowStockAlerts.affectedStoreCount, 2);
  assert.ok(hqSupply.data.lowStockAlerts.items.some(i => i.storeId === 'longxu' && i.id === 'egg'));
  assert.ok(hqSupply.data.lowStockAlerts.items.some(i => i.storeId === 'wanxiu' && i.id === 'tofu'));

  // Web 前端渲染验证（门店端显示本店低库存清单 + 总部 04 库存供应链汇总各店低库存）
  const [commonJs, storeJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);

  // 龙圩门店工作台：仅显示龙圩本店低库存（卤蛋），不泄露万秀低库存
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
  const storeHtml = sEnv.screen.innerHTML;
  assert.match(storeHtml, /本店低库存提醒/);
  assert.match(storeHtml, /data-store-low-stock="1"/);
  assert.match(storeHtml, /卤蛋/);
  assert.match(storeHtml, /低库存提醒/);
  assert.match(storeHtml, /配菜\/配方原料库存（整数单位）/);
  assert.doesNotMatch(storeHtml, /梧州万秀店/);
  assert.match(storeHtml, /模拟\/演示/);
  assert.match(storeHtml, /人民币 RMB/);
  assert.doesNotMatch(storeHtml, /[¥￥]/);

  // 总部电脑版 04 库存供应链：汇总龙圩与万秀两店低库存、显示配菜库存表与配方流水
  const hEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, hEnv.ctx);
  vm.runInContext(hqJs, hEnv.ctx);
  await waitFor(() => /总部运营登录/.test(hEnv.screen.innerHTML));
  await hEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: 'hq-login',
      matches: () => false,
      _fields: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
    },
  });
  await hEnv.handlers.click[0]({
    target: { closest: () => ({ type: 'button', dataset: { nav: 'inventory' } }) },
  });
  const hqInvHtml = hEnv.screen.innerHTML;
  assert.match(hqInvHtml, /各店低库存汇总提醒/);
  assert.match(hqInvHtml, /data-hq-low-stock="1"/);
  assert.match(hqInvHtml, /data-table="low-stock"/);
  assert.match(hqInvHtml, /data-table="ingredient-inventory"/);
  assert.match(hqInvHtml, /梧州龙圩店[\s\S]*?卤蛋/);
  assert.match(hqInvHtml, /梧州万秀店[\s\S]*?油豆腐/);
  assert.match(hqInvHtml, /配方配菜扣减/);
  assert.match(hqInvHtml, /人民币 RMB/);
  assert.doesNotMatch(hqInvHtml, /[¥￥]/);
  assert.doesNotMatch(hqInvHtml, /data-proto="1"/);
});

test('XW-403 顾客端网页与小程序端联动：配菜售罄时不可选且阻止加入/提交购物袋', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xw403-ui-so-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = makeCustomConfig(c => {
    c.inventory.ingredients.find(x => x.id === 'egg').initialStock.longxu = 0;
  });
  const cfgPath = join(dir, 'catalog.json');
  writeFileSync(cfgPath, JSON.stringify(cfg));

  const { origin } = await startServer(t, { catalogPath: cfgPath });
  const [commonJs, appJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/app.js').then(r => r.text()),
  ]);

  // 1) 顾客端网页：卤蛋配菜禁用并标注「已售罄」，尝试提交加入被前端拦截
  const cEnv = makePortalEnv(origin);
  vm.runInContext(commonJs, cEnv.ctx);
  vm.runInContext(appJs, cEnv.ctx);
  await waitFor(() => /招牌鲜汤牛肉河粉/.test(cEnv.screen.innerHTML));
  assert.match(cEnv.screen.innerHTML, /卤蛋 · 已售罄/);
  assert.match(cEnv.screen.innerHTML, /value="egg" disabled/);
  assert.doesNotMatch(cEnv.screen.innerHTML, /[¥￥]/);

  await cEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: '',
      dataset: { id: 'sour-pho' },
      matches: s => s === '.add',
      _fields: { size: 'regular', topping: ['egg'] },
    },
  });
  assert.match(cEnv.message.textContent, /配菜「卤蛋」已售罄/);

  // 2) 小程序端：同步配菜 available=false，点击售罄配菜提示已售罄且不选中
  const mpJs = readFileSync(resolve(root, 'miniprogram/pages/home/index.js'), 'utf8')
    .replace("const BASE = 'http://127.0.0.1:8787';", "const BASE = '" + origin + "';");
  const mpWxml = readFileSync(resolve(root, 'miniprogram/pages/home/index.wxml'), 'utf8');
  assert.match(mpWxml, /item\.available === false \? ' · 已售罄' : ''/);
  assert.doesNotMatch(mpWxml, /[¥￥]/);
  assert.doesNotMatch(mpJs, /[¥￥]/);

  const storage = new Map();
  const toasts = [];
  let pageInstance = null;
  const wx = {
    getStorageSync: k => storage.get(k) ?? '',
    setStorageSync: (k, v) => storage.set(k, v),
    showToast: opts => toasts.push(opts.title),
    showModal: opts => { if (opts.success) opts.success({ confirm: true }); },
    request: ({ url, method = 'GET', data, success, fail }) => {
      fetch(url, method === 'POST'
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
        : {})
        .then(async res => success({ statusCode: res.status, data: await res.json() }))
        .catch(fail);
    },
  };
  const ctx = vm.createContext({
    wx, console, Date, Math, JSON, Set, Array, Number, String, Boolean, Promise, Error, encodeURIComponent,
    Page(def) {
      pageInstance = { ...def, data: structuredClone(def.data), setData(patch) { Object.assign(this.data, patch); } };
    },
  });
  vm.runInContext(mpJs, ctx);
  pageInstance.onLoad();
  await waitFor(() => pageInstance.data.online && !pageInstance.data.loading);

  pageInstance.open({ currentTarget: { dataset: { id: 'sour-pho' } } });
  const eggOpt = pageInstance.data.extras.find(x => x.id === 'egg');
  assert.equal(eggOpt.available, false);
  pageInstance.toggleExtra({ currentTarget: { dataset: { id: 'egg' } } });
  assert.ok(toasts.includes('该配菜已售罄'));
  assert.deepEqual(pageInstance.data.config.extraIds, []);
});

test('PR14 P1-1 回归：区分财务退款与库存退回（未制作退款可回补，已制作/待取餐/已完成退款不得自动回补原料库存）', async t => {
  // 1) 领域层验证：preparing / ready / completed 与无前置状态的旧退款单均不得自动回补
  const now = new Date('2026-12-16T04:00:00Z');
  for (const targetStatus of ['preparing', 'ready', 'completed']) {
    const st = emptyState();
    const o = createOrder(st, {
      storeId: 'longxu',
      clientId: 'pr14-p1-dom-' + targetStatus,
      requestId: 'pr14-p1-dom-req-' + targetStatus,
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg', 'tofu'], qty: 1 }],
    }, now);
    assert.equal(reserveRetail(st, o, now), true);
    assert.equal(consumeRetail(st, o, now), true);
    payOrder(st, o, now);
    for (const step of ['preparing', 'ready', 'completed']) {
      changeStatus(o, step, now);
      if (step === targetStatus) break;
    }
    const beforeInv = inventoryView(st, 'longxu', now);
    refundOrder(st, o, now);
    assert.equal(o.status, 'refunded');
    assert.equal(o.refundedFromStatus, targetStatus);
    assert.equal(restoreRetail(st, o, now), false, targetStatus + ' 订单退款不得回补库存');
    const afterInv = inventoryView(st, 'longxu', now);
    assert.equal(afterInv.riceGrams, beforeInv.riceGrams);
    assert.deepEqual(afterInv.ingredients, beforeInv.ingredients);
    assert.equal(afterInv.movements.some(m => m.kind === 'retail_refund' || m.kind === 'recipe_refund'), false);
  }

  // 缺失 refundedFromStatus 的未知历史退款单同样不得自动回补
  {
    const st = emptyState();
    const o = createOrder(st, {
      storeId: 'longxu',
      clientId: 'pr14-p1-unknown-01',
      requestId: 'pr14-p1-unknown-req-01',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
    }, now);
    consumeRetail(st, o, now);
    payOrder(st, o, now);
    o.status = 'refunded';
    assert.equal(restoreRetail(st, o, now), false);
    assert.equal(inventoryView(st, 'longxu', now).riceGrams, 1300);
  }

  // 2) HTTP 层验证：未制作(paid)退款回补库存；制作中(preparing)、待取餐(ready)、已完成(completed)退款仅财务退款不回补
  const { call, login } = await startServer(t, { initial: '2026-12-16T04:00:00Z' });
  const lxAuth = await login('store', 'longxu');
  const hqAuth = await login('hq');
  const getInv = async () => (await call('/api/procurement', undefined, lxAuth)).data.inventory;
  const findIng = (inv, id) => inv.ingredients.find(x => x.ingredientId === id);

  const placeAndPay = async (tag) => {
    const c = await call('/api/orders', {
      storeId: 'longxu',
      clientId: 'pr14-p1-http-' + tag,
      requestId: 'pr14-p1-http-req-' + tag,
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg', 'tofu'], qty: 1 }],
    });
    assert.equal(c.status, 200);
    const p = await call('/api/orders/' + c.data.id + '/pay', { clientId: 'pr14-p1-http-' + tag });
    assert.equal(p.status, 200);
    return p.data;
  };

  // A) 未制作（paid）-> 退款：财务退款 + 自动回补原料库存
  const unmade = await placeAndPay('unmade');
  const invBeforeUnmadeRefund = await getInv();
  assert.equal(invBeforeUnmadeRefund.riceGrams, 1300);
  assert.equal(findIng(invBeforeUnmadeRefund, 'beef').stockQty, 950);
  assert.equal(findIng(invBeforeUnmadeRefund, 'egg').stockQty, 19);
  assert.equal(findIng(invBeforeUnmadeRefund, 'tofu').stockQty, 27);

  const unmadeRef = await call('/api/orders/' + unmade.id + '/refund', {}, lxAuth);
  assert.equal(unmadeRef.status, 200);
  assert.equal(unmadeRef.data.status, 'refunded');
  assert.equal(unmadeRef.data.refundedFromStatus, 'paid');
  assert.equal(unmadeRef.data.inventoryRestored, true);
  assert.equal(unmadeRef.data.inventoryReturnReason, 'unmade_auto_restored');
  // 重放退款保持幂等与原标记
  const unmadeReplay = await call('/api/orders/' + unmade.id + '/refund', {}, hqAuth);
  assert.equal(unmadeReplay.status, 200);
  assert.equal(unmadeReplay.data.inventoryRestored, true);
  const invAfterUnmadeRefund = await getInv();
  assert.equal(invAfterUnmadeRefund.riceGrams, 1500);
  assert.equal(findIng(invAfterUnmadeRefund, 'beef').stockQty, 1000);
  assert.equal(findIng(invAfterUnmadeRefund, 'egg').stockQty, 20);
  assert.equal(findIng(invAfterUnmadeRefund, 'tofu').stockQty, 30);

  // B) preparing / ready / completed -> 退款：均记财务退款，但均不自动回补原料库存
  for (const [idx, targetStatus] of ['preparing', 'ready', 'completed'].entries()) {
    const ord = await placeAndPay(targetStatus);
    for (const st of ['preparing', 'ready', 'completed']) {
      const upd = await call('/api/orders/' + ord.id + '/status', { status: st }, lxAuth);
      assert.equal(upd.status, 200);
      if (st === targetStatus) break;
    }
    const invBefore = await getInv();
    const ref = await call('/api/orders/' + ord.id + '/refund', {}, lxAuth);
    assert.equal(ref.status, 200);
    assert.equal(ref.data.status, 'refunded');
    assert.equal(ref.data.refundedFromStatus, targetStatus);
    assert.equal(ref.data.inventoryRestored, false);
    assert.equal(ref.data.inventoryReturnReason, 'prepared_no_auto_restore');
    // 重放退款仍不回补
    const refReplay = await call('/api/orders/' + ord.id + '/refund', {}, hqAuth);
    assert.equal(refReplay.status, 200);
    assert.equal(refReplay.data.inventoryRestored, false);

    const invAfter = await getInv();
    assert.equal(invAfter.riceGrams, invBefore.riceGrams, targetStatus + ' 退款不得回补河粉');
    assert.equal(findIng(invAfter, 'beef').stockQty, findIng(invBefore, 'beef').stockQty);
    assert.equal(findIng(invAfter, 'egg').stockQty, findIng(invBefore, 'egg').stockQty);
    assert.equal(findIng(invAfter, 'tofu').stockQty, findIng(invBefore, 'tofu').stockQty);
    assert.equal(invAfter.movements.filter(m => m.orderId === ord.id && (m.kind === 'retail_refund' || m.kind === 'recipe_refund')).length, 0);

    // 校验财务账本确实记入退款流水（区分财务退款与库存退回）
    const hqDay = await call('/api/hq?date=2026-12-16', undefined, hqAuth);
    const refundEntries = hqDay.data.ledger.filter(e => e.orderId === ord.id && e.type === 'refund');
    assert.equal(refundEntries.length, 1);
    assert.equal(refundEntries[0].amountFen, -ord.totalFen);
    assert.equal(hqDay.data.summary.refundsFen, ord.totalFen * (idx + 2));
  }
});

test('PR14 P1-2 回归：旧版未付款订单占用无配方字段，升级后付款迁移旧占用或失效重下单，不得漏扣配菜', async t => {
  const now = new Date('2026-12-16T04:05:00Z');
  const createdAt = '2026-12-16T04:00:00.000Z';

  // 1) 领域层：库存充足时迁移旧占用并全量扣减河粉+配方配菜
  {
    const st = emptyState();
    const o = createOrder(st, {
      storeId: 'longxu',
      clientId: 'pr14-p2-dom-ok',
      requestId: 'pr14-p2-dom-req-ok',
      items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg', 'tofu'], qty: 1 }],
    }, new Date(createdAt));
    // 模拟旧版持久化占用：仅有 grams 与 expiresAt，无 ingredients 字段
    st.inventory = {
      longxu: {
        riceGrams: 1500,
        holds: { [o.id]: { grams: 300, expiresAt: Date.parse(createdAt) + 15 * 60 * 1000 } },
        receipts: {},
        supplies: {},
        movements: [],
      },
    };
    assert.equal(consumeRetail(st, o, now), true);
    const inv = inventoryView(st, 'longxu', now);
    assert.equal(inv.riceGrams, 1200);
    assert.equal(inv.ingredients.find(i => i.ingredientId === 'beef').stockQty, 950);
    assert.equal(inv.ingredients.find(i => i.ingredientId === 'egg').stockQty, 19);
    assert.equal(inv.ingredients.find(i => i.ingredientId === 'tofu').stockQty, 27);
    assert.deepEqual(st.inventory.longxu.debits[o.id].ingredients, { beef: 50, egg: 1, tofu: 3 });
  }

  // 2) 领域层：配菜不足时旧占用必须失效并拒绝付款（409 INSUFFICIENT_STOCK），不得漏扣配菜或残留河粉幽灵占用
  {
    const st = emptyState();
    const o = createOrder(st, {
      storeId: 'longxu',
      clientId: 'pr14-p2-dom-fail',
      requestId: 'pr14-p2-dom-req-fail',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
    }, new Date(createdAt));
    st.inventory = {
      longxu: {
        riceGrams: 1500,
        ingredients: { egg: 0, tofu: 30, greens: 1200, beef: 1000 },
        holds: { [o.id]: { grams: 200, expiresAt: Date.parse(createdAt) + 15 * 60 * 1000 } },
        debits: {},
        refunds: {},
        receipts: {},
        supplies: {},
        movements: [],
      },
    };
    assert.throws(
      () => consumeRetail(st, o, now),
      err => err.status === 409 && err.code === 'INSUFFICIENT_STOCK'
    );
    assert.equal(st.inventory.longxu.holds[o.id], undefined, '无法迁移的旧版占用必须失效清除');
    assert.equal(st.inventory.longxu.riceGrams, 1500);
    assert.equal(st.inventory.longxu.debits[o.id], undefined);
  }

  // 3) HTTP + 持久化文件升级：旧版 demo.json 含两笔无配方字段的待付款占用，仅够 1 颗卤蛋
  const dir = mkdtempSync(join(tmpdir(), 'pr14-p2-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy-demo.json');

  const legacyState = emptyState();
  const o1 = createOrder(legacyState, {
    storeId: 'longxu',
    clientId: 'pr14-p2-http-01',
    requestId: 'pr14-p2-http-req-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, new Date(createdAt));
  const o2 = createOrder(legacyState, {
    storeId: 'longxu',
    clientId: 'pr14-p2-http-02',
    requestId: 'pr14-p2-http-req-02',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, new Date(createdAt));
  legacyState.inventory = {
    longxu: {
      riceGrams: 400,
      ingredients: { egg: 1, tofu: 30, greens: 1200, beef: 1000 },
      holds: {
        [o1.id]: { grams: 200, expiresAt: Date.parse(createdAt) + 15 * 60 * 1000 },
        [o2.id]: { grams: 200, expiresAt: Date.parse(createdAt) + 15 * 60 * 1000 },
      },
      receipts: {},
      supplies: {},
      movements: [],
    },
  };
  writeFileSync(dbPath, JSON.stringify(legacyState, null, 2));

  const server = createDemoServer({ db: dbPath, now: () => now, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const lxLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const lxAuth = { authorization: 'Bearer ' + lxLogin.data.token };

  // 启动升级后：o1 旧占用迁移成功（占 200g 河粉 + 50g 牛肉 + 1 颗卤蛋）；o2 因卤蛋不足旧占用失效（释放 200g 河粉）
  const invAfterBoot = (await call('/api/procurement', undefined, lxAuth)).data.inventory;
  assert.equal(invAfterBoot.heldRiceGrams, 200);
  assert.equal(invAfterBoot.availableRiceGrams, 200);
  assert.equal(invAfterBoot.ingredients.find(i => i.ingredientId === 'egg').heldQty, 1);
  assert.equal(invAfterBoot.ingredients.find(i => i.ingredientId === 'beef').heldQty, 50);

  // o1 付款：成功且完整扣减河粉 + 牛肉 + 卤蛋
  const pay1 = await call('/api/orders/' + o1.id + '/pay', { clientId: 'pr14-p2-http-01' });
  assert.equal(pay1.status, 200);
  assert.equal(pay1.data.status, 'paid');
  const invAfterPay1 = (await call('/api/procurement', undefined, lxAuth)).data.inventory;
  assert.equal(invAfterPay1.riceGrams, 200);
  assert.equal(invAfterPay1.ingredients.find(i => i.ingredientId === 'egg').stockQty, 0);
  assert.equal(invAfterPay1.ingredients.find(i => i.ingredientId === 'beef').stockQty, 950);

  // o2 付款：因卤蛋不足必须被 409 拦截，不得漏扣配菜
  const pay2 = await call('/api/orders/' + o2.id + '/pay', { clientId: 'pr14-p2-http-02' });
  assert.equal(pay2.status, 409);
  assert.equal(pay2.data.code, 'INSUFFICIENT_STOCK');

  // o2 顾客改为不加卤蛋重新下单 -> 可正常占用剩余 200g 河粉并付款（旧无效占用未残留锁死库存）
  const reorder = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-p2-http-02',
    requestId: 'pr14-p2-http-reorder-02',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(reorder.status, 200);
  assert.equal((await call('/api/orders/' + reorder.data.id + '/pay', { clientId: 'pr14-p2-http-02' })).status, 200);
});

test('PR14 P1-3 回归：公开菜单接口不得返回 updatedBy 等内部操作员字段，只返回顾客所需状态', async t => {
  const customEnv = {
    STORE_LONGXU_USER: 'lx-internal-op-secret',
    STORE_LONGXU_PASS: 'lx-internal-pass-secret-01',
    STORE_WANXIU_USER: 'wx-internal-op-secret',
    STORE_WANXIU_PASS: 'wx-internal-pass-secret-02',
    HQ_USER: 'hq-internal-op-secret',
    HQ_PASS: 'hq-internal-pass-secret-03',
  };
  const { call } = await startServer(t, { env: customEnv });
  const lxLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: customEnv.STORE_LONGXU_USER,
    password: customEnv.STORE_LONGXU_PASS,
  });
  assert.equal(lxLogin.status, 200);
  const lxAuth = { authorization: 'Bearer ' + lxLogin.data.token };

  // 门店操作员执行手动售罄与打烊，使 state.storeOps 记录内部 updatedBy / updatedAt
  assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, lxAuth)).status, 200);
  assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, lxAuth)).status, 200);

  // 已认证本店管理接口 /api/store/operations 仍保留内部操作员审计字段（且未登录/跨店拒绝）
  assert.equal((await call('/api/store/operations?storeId=longxu')).status, 403);
  const opsRes = await call('/api/store/operations', undefined, lxAuth);
  assert.equal(opsRes.status, 200);
  assert.equal(opsRes.data.updatedBy, customEnv.STORE_LONGXU_USER);
  assert.ok(opsRes.data.updatedAt);

  // 公开菜单接口 /api/catalog 严禁泄露 updatedBy / updatedAt / 操作员账号 / 内部配方
  const catRes = await call('/api/catalog?storeId=longxu');
  assert.equal(catRes.status, 200);
  assert.equal(catRes.data.isOpen, false);
  assert.deepEqual(catRes.data.soldOutProductIds, ['beef-pho']);
  assert.deepEqual(catRes.data.storeStatus, {
    storeId: 'longxu',
    isOpen: false,
    soldOutProductIds: ['beef-pho'],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(catRes.data.storeStatus, 'updatedBy'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(catRes.data.storeStatus, 'updatedAt'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(catRes.data, 'updatedBy'), false);
  for (const prod of catRes.data.products) {
    for (const top of prod.toppings) {
      assert.equal(Object.prototype.hasOwnProperty.call(top, 'recipe'), false);
    }
  }
  const rawPayload = JSON.stringify(catRes.data);
  assert.doesNotMatch(rawPayload, /updatedBy/);
  assert.doesNotMatch(rawPayload, /updatedAt/);
  assert.doesNotMatch(rawPayload, /lx-internal-op-secret/);
});

test('PR14 P1-4 回归：金额/配方数量/汇总运算安全整数与上限校验，极端配置不得生成超安全整数金额', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pr14-p4-safeint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 配置文件极端数值均触发校验失败并安全回退内置默认
  const extremeConfigs = [
    ['unsafe-product-price', c => { c.products[0].priceFen = Number.MAX_SAFE_INTEGER; }],
    ['huge-product-price', c => { c.products[0].priceFen = MAX_PRICE_FEN + 1; }],
    ['huge-size-price', c => { c.products[0].sizes[1].priceFen = MAX_PRICE_FEN + 1; }],
    ['huge-topping-price', c => { c.products[0].toppings[0].priceFen = MAX_PRICE_FEN + 1; }],
    ['huge-supply-price', c => { c.supplies[0].priceFen = Number.MAX_SAFE_INTEGER; }],
    ['huge-supply-min', c => { c.supplies[0].minimum = 100; }],
    ['huge-case-grams', c => { c.inventory.rice.caseGrams = MAX_CASE_GRAMS + 1; }],
    ['huge-size-usage', c => { c.inventory.rice.sizeUsage.large = MAX_RECIPE_QTY + 1; }],
    ['huge-rice-init', c => { c.inventory.rice.initialStock.longxu = MAX_STOCK_QTY + 1; }],
    ['huge-ing-init', c => { c.inventory.ingredients[0].initialStock.longxu = MAX_STOCK_QTY + 1; }],
    ['huge-ing-threshold', c => { c.inventory.ingredients[0].lowStockThreshold = MAX_STOCK_QTY + 1; }],
    ['huge-topping-recipe', c => { c.inventory.toppingRecipes.egg.egg = MAX_RECIPE_QTY + 1; }],
    ['huge-product-recipe', c => { c.inventory.productRecipes['beef-pho'].beef = Number.MAX_SAFE_INTEGER; }],
    ['non-safe-float-int', c => { c.products[0].priceFen = 1e20; }],
  ];
  for (const [name, mutate] of extremeConfigs) {
    const p = join(dir, name + '.json');
    writeFileSync(p, JSON.stringify(makeCustomConfig(mutate)));
    const loaded = loadCatalog(p);
    assert.equal(loaded.fallback, true, name + ' 极端配置必须回退内置默认');
  }

  // 2) 运行时直接注入极端 catalog 对象也必须抛出 400 Fault，绝不生成超安全整数金额或用量
  const now = new Date('2026-12-16T04:00:00Z');
  const extremePriceCatalog = makeCustomConfig(c => {
    c.products[0].priceFen = Number.MAX_SAFE_INTEGER;
  });
  assert.throws(
    () => createOrder(emptyState(extremePriceCatalog), {
      storeId: 'longxu',
      clientId: 'pr14-p4-ext-01',
      requestId: 'pr14-p4-ext-req-01',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
    }, now, extremePriceCatalog),
    err => err.status === 400
  );

  // 即使单价在上限内，多行组合超出单笔订单总额上限也必须拒绝
  const capOrderCatalog = makeCustomConfig(c => {
    c.products[0].priceFen = MAX_PRICE_FEN;
    c.products[0].sizes[1].priceFen = MAX_PRICE_FEN;
    c.products[0].toppings[0].priceFen = MAX_PRICE_FEN;
  });
  assert.throws(
    () => createOrder(emptyState(capOrderCatalog), {
      storeId: 'longxu',
      clientId: 'pr14-p4-cap-01',
      requestId: 'pr14-p4-cap-req-01',
      items: [
        { productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 20 },
        { productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 20 },
      ],
    }, now, capOrderCatalog),
    err => err.status === 400
  );

  // 极端采购单价同样在运行时被拦截
  const extremeSupplyCatalog = makeCustomConfig(c => {
    c.supplies[0].priceFen = Number.MAX_SAFE_INTEGER;
  });
  assert.throws(
    () => createProcurement(emptyState(extremeSupplyCatalog), 'longxu', {
      requestId: 'pr14-p4-po-01',
      items: [{ productId: 'rice-pho', qty: 2 }],
    }, now, extremeSupplyCatalog),
    err => err.status === 400
  );

  // 极端配方数量与单件克重在运行时被拦截
  const extremeRecipeCatalog = makeCustomConfig(c => {
    c.inventory.toppingRecipes.egg.egg = Number.MAX_SAFE_INTEGER;
    c.inventory.rice.caseGrams = Number.MAX_SAFE_INTEGER;
  });
  assert.throws(
    () => consumeOrderUsage({ items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }] }, extremeRecipeCatalog),
    err => err.status === 400
  );
  assert.throws(
    () => acceptProcurementStock(emptyState(), { id: 'po-ext', number: 'CG-1', storeId: 'longxu' }, [{ productId: 'rice-pho', acceptedQty: 2 }], now, extremeRecipeCatalog),
    err => err.status === 400
  );

  // 汇总运算（hqView / settle）遇到超安全整数累加必须拒绝，不静默丢精度
  const overflowState = emptyState();
  overflowState.ledger.push(
    { id: 'l1', orderId: 'o1', orderNumber: 'HF-1', storeId: 'longxu', type: 'sale', amountFen: Number.MAX_SAFE_INTEGER, allocatedBatchId: null, createdAt: '2026-12-15T04:00:00Z', businessDate: '2026-12-15' },
    { id: 'l2', orderId: 'o2', orderNumber: 'HF-2', storeId: 'longxu', type: 'sale', amountFen: 100, allocatedBatchId: null, createdAt: '2026-12-15T05:00:00Z', businessDate: '2026-12-15' }
  );
  assert.throws(() => hqView(overflowState, '2026-12-15'), err => err.status === 400);
  assert.throws(() => settle(overflowState, '2026-12-16', now), err => err.status === 400);

  // 3) HTTP 层验证：极端配置文件自动回退；直接注入极端 catalog 返回 400 不生成超安全整数
  const badCfgPath = join(dir, 'unsafe-product-price.json');
  const fallbackSrv = await startServer(t, { catalogPath: badCfgPath });
  const okOrder = await fallbackSrv.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-p4-http-fb',
    requestId: 'pr14-p4-http-fb-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(okOrder.status, 200);
  assert.equal(okOrder.data.totalFen, 1800);
  assert.ok(Number.isSafeInteger(okOrder.data.totalFen) && okOrder.data.totalFen <= MAX_ORDER_TOTAL_FEN);

  // 直接注入极端 catalog：若种子商品非法则在启动阶段即拒绝；若其他商品非法则在下单接口返回 400 不生成超安全整数
  assert.throws(
    () => createDemoServer({ db: null, now: () => now, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, catalog: extremePriceCatalog }),
    err => err.status === 400
  );
  const partialExtremeCatalog = makeCustomConfig(c => {
    c.products.find(p => p.id === 'sour-pho').priceFen = Number.MAX_SAFE_INTEGER;
  });
  const injectedSrv = await startServer(t, { catalog: partialExtremeCatalog });
  const badOrder = await injectedSrv.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-p4-http-inj',
    requestId: 'pr14-p4-http-inj-01',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
  });
  assert.equal(badOrder.status, 400);
});

test('PR14 预留规则：已占用库存待付款单在手动售罄后仍可完成付款，新下单拦截且超时失效，保持权限隔离', async t => {
  const { setTime, call, login } = await startServer(t, { initial: '2026-12-16T04:00:00Z' });
  const lxAuth = await login('store', 'longxu');
  const wxAuth = await login('store', 'wanxiu');
  const hqAuth = await login('hq');
  const getInv = async () => (await call('/api/procurement', undefined, lxAuth)).data.inventory;

  // 1) 手动售罄前创建两笔待付款单（均已完成河粉与牛肉/卤蛋库存占用）
  const reservedOrder = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-resv-01',
    requestId: 'pr14-resv-req-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  const expiringOrder = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-resv-02',
    requestId: 'pr14-resv-req-02',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(reservedOrder.status, 200);
  assert.equal(expiringOrder.status, 200);

  // 2) 跨店权限隔离保持：万秀店不得操作龙圩店售罄或代付龙圩订单（403）
  assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, wxAuth)).status, 403);
  assert.equal((await call('/api/orders/' + reservedOrder.data.id + '/pay', {}, wxAuth)).status, 403);

  // 3) 龙圩本店标记 beef-pho 手动售罄 -> 新下单立即被 409 PRODUCT_SOLD_OUT 拦截
  assert.equal((await call('/api/store/sold-out', { storeId: 'longxu', productId: 'beef-pho', soldOut: true }, lxAuth)).status, 200);
  const newAttempt = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'pr14-resv-03',
    requestId: 'pr14-resv-req-03',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(newAttempt.status, 409);
  assert.equal(newAttempt.data.code, 'PRODUCT_SOLD_OUT');

  // 4) 预留规则：已占用库存的待付款单在 15 分钟有效期内仍允许付款，并正确实扣河粉与配菜、入账整数分
  setTime('2026-12-16T04:05:00Z');
  const paid = await call('/api/orders/' + reservedOrder.data.id + '/pay', { clientId: 'pr14-resv-01' });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.status, 'paid');
  assert.equal(paid.data.totalFen, 2000);
  assert.ok(Number.isSafeInteger(paid.data.totalFen));

  const invAfterPay = await getInv();
  assert.equal(invAfterPay.riceGrams, 1300);
  assert.equal(invAfterPay.heldRiceGrams, 200); // 仅剩 expiringOrder 占用
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'beef').stockQty, 950);
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'egg').stockQty, 19);

  const hqDay = await call('/api/hq?date=2026-12-16', undefined, hqAuth);
  assert.equal(hqDay.data.summary.salesFen, 2000);

  // 5) 另一笔待付款单超过 15 分钟保留期后占用自动释放，不得再付款（409）
  setTime('2026-12-16T04:16:00Z');
  const latePay = await call('/api/orders/' + expiringOrder.data.id + '/pay', { clientId: 'pr14-resv-02' });
  assert.equal(latePay.status, 409);
  const invAfterExpire = await getInv();
  assert.equal(invAfterExpire.heldRiceGrams, 0);
  assert.equal(invAfterExpire.ingredients.find(i => i.ingredientId === 'beef').heldQty, 0);
  assert.equal(invAfterExpire.ingredients.find(i => i.ingredientId === 'egg').heldQty, 0);

  // 文档已明确说明该预留规则
  const opsDoc = readFileSync(resolve(root, 'docs/store-operations.md'), 'utf8');
  assert.match(opsDoc, /预留规则/);
  assert.match(opsDoc, /不得自动回补原料库存/);
});
