import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { BUILTIN_CATALOG, DEFAULT_CATALOG_PATH, loadCatalog } from '../server/catalog.mjs';
import { emptyState, createOrder, payOrder, refundOrder } from '../server/model.mjs';
import { reserveRetail, consumeRetail, restoreRetail, inventoryView, visibleCatalog } from '../server/inventory.mjs';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

async function startServer(t, { initial = '2026-12-16T04:00:00Z', env = { DEMO_MODE: '1' }, catalogPath, catalog } = {}) {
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
