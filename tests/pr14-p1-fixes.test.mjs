import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';

import { emptyState } from '../server/model.mjs';
import { acceptProcurementStock, inventoryView, hqLowStockSummary } from '../server/inventory.mjs';
import {
  placeSupplyOrder,
  supplyApproval,
  supplyPayment,
  supplyDispatch,
  supplyReceipt,
  supplyPayables,
} from '../server/supply.mjs';

function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function parseCsv(text) {
  const stripped = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = stripped.replace(/\r\n$/, '').split('\r\n');
  return lines.map(parseCsvLine);
}

async function startDemo(t, initial = '2026-12-28T02:00:00Z') {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const res = await fetch(
      origin + path,
      body === undefined
        ? { headers }
        : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    const data = contentType.includes('application/json') ? JSON.parse(text) : text;
    return { status: res.status, headers: res.headers, data, text };
  };
  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const { status, data } = await call('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(status, 200);
    return { token: data.token, headers: { authorization: 'Bearer ' + data.token } };
  };
  return {
    origin,
    at: iso => { time = new Date(iso); },
    call,
    login,
  };
}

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
    URLSearchParams,
    FormData: class FakeFormData {
      constructor(form) { this.entriesMap = form._fields || {}; }
      get(k) { return this.entriesMap[k] ?? null; }
      getAll(k) { return Array.isArray(this.entriesMap[k]) ? this.entriesMap[k] : (this.entriesMap[k] !== undefined ? [this.entriesMap[k]] : []); }
      has(k) { return Object.prototype.hasOwnProperty.call(this.entriesMap, k); }
      entries() { return Object.entries(this.entriesMap)[Symbol.iterator](); }
    },
    console,
    confirm: () => true,
    prompt: () => '总部核实说明',
    fetch: (path, init = {}) => {
      fetchLog.push({
        path,
        method: init.method || 'GET',
        auth: init.headers?.Authorization || null,
        body: init.body ? JSON.parse(init.body) : null,
      });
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

async function deliverProcurement({ call, hq, store, courier, storeId, requestId, items }) {
  const { status: poStatus, data: po } = await call('/api/procurement', { requestId, items }, store.headers);
  assert.equal(poStatus, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, store.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: storeId + '-hub' }, courier.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, courier.headers)).status, 200);
  return po;
}

test('PR14 P1-05 回归（HTTP重放与前端传参）：初次签收重放不得触发补发入库，仅显式补发签收可入库且同阶段幂等', async t => {
  const { origin, call, login } = await startDemo(t, '2026-12-28T02:00:00Z');
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const courier = await login('logistics');

  // 1) 门店采购 2 件河粉，送达后首次签收 1 件（旧客户端不带 receiptStage）
  const po = await deliverProcurement({
    call, hq, store: lx, courier, storeId: 'longxu',
    requestId: 'p105-replay-po-01',
    items: [{ productId: 'rice-pho', qty: 2 }],
  });
  const initialPayload = {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    issueType: 'shortage',
    note: '首次签收少到 1 件',
  };
  const firstRes = await call('/api/supply/orders/' + po.id + '/receipt', initialPayload, lx.headers);
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.data.applied, true);
  assert.equal(firstRes.data.receiptStage, 'initial');
  assert.equal(firstRes.data.order.deliveryStatus, 'received_with_issue');
  assert.equal(firstRes.data.order.discrepancy.status, 'pending');

  const invAfterFirst = (await call('/api/procurement', undefined, lx.headers)).data.inventory;
  assert.equal(invAfterFirst.riceGrams, 11500); // 1500 + 10000
  assert.equal(invAfterFirst.batches.length, 1);

  // 未进入 reship_pending 前直接发补发签收 -> 409 拒绝
  const prematureReship = await call('/api/supply/orders/' + po.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    note: '提前补发签收',
    receiptStage: 'reship',
  }, lx.headers);
  assert.equal(prematureReship.status, 409);

  // 2) 总部标记已补发 -> 进入 reship_pending
  const reshipMark = await call('/api/supply/orders/' + po.id + '/discrepancy', {
    action: 'reshipped',
    note: '次日补发 1 件河粉',
  }, hq.headers);
  assert.equal(reshipMark.status, 200);
  assert.equal(reshipMark.data.discrepancy.status, 'reship_pending');
  assert.equal(reshipMark.data.deliveryStatus, 'reship_pending');

  // 3) 关键复现：原样重放第一次签收请求（不带阶段参数）-> 不得认定为补发签收，库存保持 11500g，差异单保持 reship_pending
  const replayNoStage = await call('/api/supply/orders/' + po.id + '/receipt', initialPayload, lx.headers);
  assert.equal(replayNoStage.status, 200);
  assert.equal(replayNoStage.data.applied, false);
  assert.equal(replayNoStage.data.receiptStage, 'initial');
  assert.equal(replayNoStage.data.order.discrepancy.status, 'reship_pending');
  assert.equal(replayNoStage.data.order.deliveryStatus, 'reship_pending');

  const invAfterReplay1 = (await call('/api/procurement', undefined, lx.headers)).data.inventory;
  assert.equal(invAfterReplay1.riceGrams, 11500);
  assert.equal(invAfterReplay1.batches.length, 1);

  // 显式带 receiptStage: 'initial' 重放 -> 同样幂等不加库存、不闭环
  const replayInitial = await call('/api/supply/orders/' + po.id + '/receipt', {
    ...initialPayload,
    receiptStage: 'initial',
  }, lx.headers);
  assert.equal(replayInitial.status, 200);
  assert.equal(replayInitial.data.applied, false);
  assert.equal(replayInitial.data.order.discrepancy.status, 'reship_pending');
  assert.equal((await call('/api/procurement', undefined, lx.headers)).data.inventory.riceGrams, 11500);

  // 非法或冲突阶段参数返回 400
  assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', {
    ...initialPayload,
    receiptStage: 'unknown',
  }, lx.headers)).status, 400);
  assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', {
    ...initialPayload,
    receiptStage: 'initial',
    phase: 'reship',
  }, lx.headers)).status, 400);

  // 4) 前端 web/store.js 补发签收表单显式传 receiptStage: 'reship' -> 才真正入库至 21500g 并闭环
  const [commonJs, storeJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
  ]);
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
  assert.match(sEnv.screen.innerHTML, /data-reship="1"/);

  sEnv.fetchLog.length = 0;
  await sEnv.handlers.submit[0]({
    preventDefault() {},
    target: {
      id: '',
      dataset: { id: po.id, reship: '1' },
      matches: sel => sel === '.receipt',
      _fields: { 'rice-pho': '1', note: '前端补发签收' },
    },
  });
  const receiptCall = sEnv.fetchLog.find(x => x.path === '/api/supply/orders/' + po.id + '/receipt');
  assert.ok(receiptCall, '前端应提交补发签收请求');
  assert.equal(receiptCall.body.receiptStage, 'reship');

  const invAfterReship = (await call('/api/procurement', undefined, lx.headers)).data.inventory;
  assert.equal(invAfterReship.riceGrams, 21500);
  assert.equal(invAfterReship.batches.length, 2);
  const orderAfterReship = (await call('/api/procurement', undefined, lx.headers)).data.orders.find(x => x.id === po.id);
  assert.equal(orderAfterReship.discrepancy.status, 'reship_received');
  assert.equal(orderAfterReship.deliveryStatus, 'received');

  // 5) 补发阶段同参数重放幂等不重复入库、不生成新批次；初次签收重放同样幂等不报错不加库存
  const replayReship = await call('/api/supply/orders/' + po.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    note: '前端补发签收',
    receiptStage: 'reship',
  }, lx.headers);
  assert.equal(replayReship.status, 200);
  assert.equal(replayReship.data.applied, false);

  const replayInitialAfterClosed = await call('/api/supply/orders/' + po.id + '/receipt', initialPayload, lx.headers);
  assert.equal(replayInitialAfterClosed.status, 200);
  assert.equal(replayInitialAfterClosed.data.applied, false);

  const finalInv = (await call('/api/procurement', undefined, lx.headers)).data.inventory;
  assert.equal(finalInv.riceGrams, 21500);
  assert.equal(finalInv.batches.length, 2);
});

test('PR14 P1-07 回归：同一采购单首次与补发批次号不同、幂等不增批次，且生产/到期/临期天数统一按 Asia/Shanghai 计算', () => {
  const state = emptyState();
  const order = { id: 'po-tz-01', number: 'CG261228-0001', storeId: 'longxu' };

  // 北京时间 2026-12-28 00:30（UTC 仍为 2026-12-27 16:30）
  const bjMidnightInitial = new Date('2026-12-28T00:30:00+08:00');
  assert.equal(
    acceptProcurementStock(state, order, [
      { productId: 'rice-pho', acceptedQty: 1 },
      { productId: 'pickles', acceptedQty: 1 },
    ], bjMidnightInitial, undefined, { receiptKey: order.id, receiptStage: 'initial' }),
    true
  );
  // 首次签收幂等重放不产生新批次
  assert.equal(
    acceptProcurementStock(state, order, [{ productId: 'rice-pho', acceptedQty: 1 }], bjMidnightInitial, undefined, {
      receiptKey: order.id,
      receiptStage: 'initial',
    }),
    false
  );

  // 北京时间 2026-12-29 00:30 补发签收同一采购单（UTC 仍为 2026-12-28 16:30）
  const bjMidnightReship = new Date('2026-12-29T00:30:00+08:00');
  assert.equal(
    acceptProcurementStock(state, order, [{ productId: 'rice-pho', acceptedQty: 1 }], bjMidnightReship, undefined, {
      receiptKey: order.id + ':reship',
      receiptStage: 'reship',
      movementKind: 'supply_reship_receipt',
    }),
    true
  );
  // 补发签收幂等重放不产生新批次
  assert.equal(
    acceptProcurementStock(state, order, [{ productId: 'rice-pho', acceptedQty: 1 }], bjMidnightReship, undefined, {
      receiptKey: order.id + ':reship',
      receiptStage: 'reship',
      movementKind: 'supply_reship_receipt',
    }),
    false
  );

  const invInitialDay = inventoryView(state, 'longxu', bjMidnightInitial);
  const riceInit = invInitialDay.batches.find(b => b.productId === 'rice-pho' && b.receiptStage === 'initial');
  const riceReship = invInitialDay.batches.find(b => b.productId === 'rice-pho' && b.receiptStage === 'reship');
  const picklesInit = invInitialDay.batches.find(b => b.productId === 'pickles');

  assert.equal(invInitialDay.totalBatchCount, 3);
  assert.ok(riceInit && riceReship);
  assert.notEqual(riceInit.batchNo, riceReship.batchNo, '首次与补发批次号必须不同');
  assert.equal(riceInit.batchNo, 'CG261228-0001-rice-pho-initial');
  assert.equal(riceReship.batchNo, 'CG261228-0001-rice-pho-reship');

  // 北京时间 2026-12-28 00:30 签收 -> 生产日期必须为 2026-12-28（绝非 UTC 2026-12-27）
  assert.equal(riceInit.productionDate, '2026-12-28');
  assert.equal(riceInit.expiryDate, '2026-12-31'); // 3 天保质期
  assert.equal(riceInit.daysLeft, 3);
  assert.equal(riceInit.expiringSoon, true);
  assert.equal(riceInit.expired, false);

  assert.equal(picklesInit.productionDate, '2026-12-28');
  assert.equal(picklesInit.expiryDate, '2027-01-27'); // 30 天保质期
  assert.equal(picklesInit.daysLeft, 30);

  assert.equal(riceReship.productionDate, '2026-12-29');
  assert.equal(riceReship.expiryDate, '2027-01-01');

  // 验证跨零点临期/过期判断按 Asia/Shanghai：
  // 北京时间 2026-12-31 23:30（UTC 2026-12-31 15:30）-> 当天到期，daysLeft=0，未过期
  const endOfExpiryDay = inventoryView(state, 'longxu', new Date('2026-12-31T23:30:00+08:00'));
  const riceAtEnd = endOfExpiryDay.batches.find(b => b.batchNo === riceInit.batchNo);
  assert.equal(riceAtEnd.daysLeft, 0);
  assert.equal(riceAtEnd.expiringSoon, true);
  assert.equal(riceAtEnd.expired, false);

  // 北京时间 2027-01-01 00:30（UTC 仍为 2026-12-31 16:30）-> 按北京时间已过期，daysLeft=-1
  const justExpiredBj = inventoryView(state, 'longxu', new Date('2027-01-01T00:30:00+08:00'));
  const riceExpired = justExpiredBj.batches.find(b => b.batchNo === riceInit.batchNo);
  assert.equal(riceExpired.daysLeft, -1);
  assert.equal(riceExpired.expiringSoon, false);
  assert.equal(riceExpired.expired, true);
});

test('PR14 P1-08 回归：超过 50 条批次时历史临期/过期批次仍保留在门店与总部预警中，且如实标注为入库批次记录', async t => {
  // 1) 领域层验证：1 个过期批次 + 1 个临期批次 + 55 个正常批次 = 57 条
  const state = emptyState();
  const expiredAt = new Date('2026-12-20T10:00:00+08:00');
  const soonAt = new Date('2026-12-26T10:00:00+08:00');
  const normalAt = new Date('2026-12-28T10:00:00+08:00');

  assert.equal(
    acceptProcurementStock(state, { id: 'po-exp-old', number: 'CG261220-0001', storeId: 'longxu' }, [{ productId: 'rice-pho', acceptedQty: 1 }], expiredAt),
    true
  );
  assert.equal(
    acceptProcurementStock(state, { id: 'po-soon-old', number: 'CG261226-0001', storeId: 'longxu' }, [{ productId: 'rice-pho', acceptedQty: 1 }], soonAt),
    true
  );
  for (let i = 1; i <= 55; i++) {
    assert.equal(
      acceptProcurementStock(
        state,
        { id: 'po-norm-' + i, number: 'CG261228-' + String(i).padStart(4, '0'), storeId: 'longxu' },
        [{ productId: 'pickles', acceptedQty: 1 }],
        normalAt
      ),
      true
    );
  }

  const inv = inventoryView(state, 'longxu', normalAt);
  assert.equal(inv.totalBatchCount, 57);
  assert.equal(inv.batches.length, 50, '展示列表仍按最近 50 条截断');
  assert.equal(inv.batches.some(b => b.orderId === 'po-exp-old'), false, '过期老批次已不在最近 50 条展示列表内');
  assert.equal(inv.expiringCount, 2, '预警总数必须基于全部有效批次计算');
  assert.equal(inv.expiredCount, 1);
  assert.equal(inv.expiringSoonCount, 1);
  assert.equal(inv.expiringBatches.length, 2);
  assert.ok(inv.expiringBatches.some(b => b.orderId === 'po-exp-old' && b.expired === true));
  assert.ok(inv.expiringBatches.some(b => b.orderId === 'po-soon-old' && b.expiringSoon === true));
  assert.equal(inv.expiringBatches[0].recordType, 'inbound_batch_history');
  assert.equal(inv.expiringBatches[0].receivedQty, 1);
  assert.match(inv.batchTrackingNote, /入库批次记录/);

  const hqSummary = hqLowStockSummary(state, normalAt);
  assert.equal(hqSummary.expiringBatchCount, 2);
  assert.equal(hqSummary.expiringBatches.length, 2);
  assert.ok(hqSummary.expiringBatches.some(b => b.orderId === 'po-exp-old' && b.storeId === 'longxu'));
  assert.equal(hqSummary.byStore.find(x => x.storeId === 'longxu').expiringCount, 2);

  // 2) 真实 HTTP + 门店端与总部端渲染验证（>50 条批次时前端预警依然显示过期老批次，且如实标注「入库批次记录」）
  const { origin, at, call, login } = await startDemo(t, '2026-12-20T02:00:00Z');
  let hq = await login('hq');
  let lx = await login('store', 'longxu');
  let courier = await login('logistics');

  // 第 1 条：2026-12-20 签收 1 件鲜切河粉（3 天保质期，12-23 到期）
  const oldPo = await deliverProcurement({
    call, hq, store: lx, courier, storeId: 'longxu',
    requestId: 'p108-http-old-expired',
    items: [{ productId: 'rice-pho', qty: 1 }],
  });
  assert.equal((await call('/api/supply/orders/' + oldPo.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    receiptStage: 'initial',
  }, lx.headers)).status, 200);

  // 推进至 2026-12-28，再签收 51 个正常酸笋批次（30 天保质期），把老过期批次挤出最近 50 条
  at('2026-12-28T02:00:00Z');
  hq = await login('hq');
  lx = await login('store', 'longxu');
  courier = await login('logistics');

  // 每次采购 1 箱酸笋需 96.00元，用模拟扫码付款（不扣余额）连做 51 单
  for (let i = 1; i <= 51; i++) {
    const { data: po } = await call('/api/procurement', {
      requestId: 'p108-http-norm-' + i,
      items: [{ productId: 'pickles', qty: 1 }],
    }, lx.headers);
    assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hq.headers)).status, 200);
    const { data: intent } = await call('/api/supply/orders/' + po.id + '/pay', { action: 'qr_intent' }, lx.headers);
    assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'qr_confirm', intentId: intent.paymentIntentId }, lx.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, courier.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, courier.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', {
      items: [{ productId: 'pickles', acceptedQty: 1 }],
      receiptStage: 'initial',
    }, lx.headers)).status, 200);
  }

  const [commonJs, storeJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);

  // 门店端渲染：必须仍预警老过期批次且明确标注「入库批次记录」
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
  assert.match(storeHtml, /data-store-expiring-alerts="1"/);
  assert.match(storeHtml, /临期\/过期入库批次记录提醒 1 批/);
  assert.match(storeHtml, new RegExp(oldPo.number + '-rice-pho-initial'));
  assert.match(storeHtml, /入库批次记录/);
  assert.match(storeHtml, /不代表批次实际剩余库存/);

  // 总部端库存模块渲染：必须仍预警老过期批次且明确标注「入库批次记录」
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
  await hEnv.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'inventory' } }) } });
  const hqHtml = hEnv.screen.innerHTML;
  assert.match(hqHtml, /data-hq-expiring-alerts="1"/);
  assert.match(hqHtml, /data-table="expiring-batches"/);
  assert.match(hqHtml, new RegExp(oldPo.number + '-rice-pho-initial'));
  assert.match(hqHtml, /入库批次记录/);
  assert.match(hqHtml, /不代表批次实际剩余库存/);
});

test('PR14 P1-09 回归：网页报表、API、CSV 统一展示五类差异状态且五类之和严格等于差异总额', async t => {
  const { origin, call, login } = await startDemo(t, '2026-12-28T02:00:00Z');
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const wx = await login('store', 'wanxiu');
  const courier = await login('logistics');

  const createShortageOrder = async ({ store, storeId, requestId, productId, qty, acceptedQty, issueType = 'shortage' }) => {
    const { data: po } = await call('/api/procurement', { requestId, items: [{ productId, qty }] }, store.headers);
    assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hq.headers)).status, 200);
    const { data: intent } = await call('/api/supply/orders/' + po.id + '/pay', { action: 'qr_intent' }, store.headers);
    assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'qr_confirm', intentId: intent.paymentIntentId }, store.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: storeId + '-hub' }, courier.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, courier.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', {
      items: [{ productId, acceptedQty }],
      issueType,
      note: '差异测试',
      receiptStage: 'initial',
    }, store.headers)).status, 200);
    return po;
  };

  // 龙圩 5 笔差异单覆盖全部五类状态：
  // 1) pending: 48.00元 (rice-pho 差 1 件)
  await createShortageOrder({ store: lx, storeId: 'longxu', requestId: 'p109-lx-pending', productId: 'rice-pho', qty: 2, acceptedQty: 1 });

  // 2) offset_confirmed: 48.00元 (rice-pho 差 1 件)
  const poOffset = await createShortageOrder({ store: lx, storeId: 'longxu', requestId: 'p109-lx-offset', productId: 'rice-pho', qty: 2, acceptedQty: 1 });
  assert.equal((await call('/api/supply/orders/' + poOffset.id + '/discrepancy', {
    action: 'offset_confirmed',
    note: '确认冲销 48 元',
  }, hq.headers)).status, 200);

  // 3) reship_pending: 96.00元 (pickles 差 1 箱)
  const poReshipPend = await createShortageOrder({ store: lx, storeId: 'longxu', requestId: 'p109-lx-reship-p', productId: 'pickles', qty: 2, acceptedQty: 1, issueType: 'damaged' });
  assert.equal((await call('/api/supply/orders/' + poReshipPend.id + '/discrepancy', {
    action: 'reshipped',
    note: '已安排补发待门店签收',
  }, hq.headers)).status, 200);

  // 4) reship_received: 96.00元 (pickles 差 1 箱，补发已签收)
  const poReshipDone = await createShortageOrder({ store: lx, storeId: 'longxu', requestId: 'p109-lx-reship-r', productId: 'pickles', qty: 2, acceptedQty: 1, issueType: 'damaged' });
  assert.equal((await call('/api/supply/orders/' + poReshipDone.id + '/discrepancy', {
    action: 'reshipped',
    note: '已补发 1 箱酸笋',
  }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poReshipDone.id + '/receipt', {
    items: [{ productId: 'pickles', acceptedQty: 1 }],
    note: '补发酸笋已签收',
    receiptStage: 'reship',
  }, lx.headers)).status, 200);

  // 5) closed_no_offset: 69.00元 (bowls 差 1 箱，核实不冲销闭环)
  const poClosedNo = await createShortageOrder({ store: lx, storeId: 'longxu', requestId: 'p109-lx-closed-no', productId: 'bowls', qty: 2, acceptedQty: 1 });
  assert.equal((await call('/api/supply/orders/' + poClosedNo.id + '/discrepancy', {
    action: 'closed_no_offset',
    note: '核实门店盘点误差，不冲销闭环',
  }, hq.headers)).status, 200);

  // 万秀复现场景：1 笔 48.00元差异经总部核实不冲销闭环
  const wxClosedNo = await createShortageOrder({ store: wx, storeId: 'wanxiu', requestId: 'p109-wx-closed-no', productId: 'rice-pho', qty: 2, acceptedQty: 1 });
  assert.equal((await call('/api/supply/orders/' + wxClosedNo.id + '/discrepancy', {
    action: 'closed_no_offset',
    note: '核实不冲销闭环',
  }, hq.headers)).status, 200);

  // 1) API 校验（/api/hq/reports 与 /api/supply/payables）
  const repRes = await call('/api/hq/reports', undefined, hq.headers);
  assert.equal(repRes.status, 200);
  const proc = repRes.data.procurement;
  const lxAp = proc.stores.find(x => x.storeId === 'longxu');
  const wxAp = proc.stores.find(x => x.storeId === 'wanxiu');
  const tot = proc.totals;

  assert.equal(lxAp.discrepancyFen, 35700);
  assert.equal(lxAp.pendingDiscrepancyFen, 4800);
  assert.equal(lxAp.offsetConfirmedFen, 4800);
  assert.equal(lxAp.reshipPendingFen, 9600);
  assert.equal(lxAp.reshipReceivedFen, 9600);
  assert.equal(lxAp.closedNoOffsetDiscrepancyFen, 6900);
  assert.equal(
    lxAp.pendingDiscrepancyFen + lxAp.offsetConfirmedFen + lxAp.reshipPendingFen + lxAp.reshipReceivedFen + lxAp.closedNoOffsetDiscrepancyFen,
    lxAp.discrepancyFen
  );

  assert.equal(wxAp.discrepancyFen, 4800);
  assert.equal(wxAp.pendingDiscrepancyFen, 0);
  assert.equal(wxAp.offsetConfirmedFen, 0);
  assert.equal(wxAp.reshipPendingFen, 0);
  assert.equal(wxAp.reshipReceivedFen, 0);
  assert.equal(wxAp.closedNoOffsetDiscrepancyFen, 4800);
  assert.equal(
    wxAp.pendingDiscrepancyFen + wxAp.offsetConfirmedFen + wxAp.reshipPendingFen + wxAp.reshipReceivedFen + wxAp.closedNoOffsetDiscrepancyFen,
    wxAp.discrepancyFen
  );

  assert.equal(tot.discrepancyFen, 40500);
  assert.equal(
    tot.pendingDiscrepancyFen + tot.offsetConfirmedFen + tot.reshipPendingFen + tot.reshipReceivedFen + tot.closedNoOffsetDiscrepancyFen,
    tot.discrepancyFen
  );

  // 2) CSV 导出校验：五类分列清晰，与 API 严格勾稽一致，无裸 ¥
  const csvRes = await call('/api/hq/reports/export?type=procurement', undefined, hq.headers);
  assert.equal(csvRes.status, 200);
  assert.doesNotMatch(csvRes.text, /[¥￥]/);
  const rows = parseCsv(csvRes.text);
  assert.deepEqual(rows[1].slice(8, 15), [
    '差异总额（人民币元）',
    '待处理（人民币元）',
    '已确认冲销（人民币元）',
    '已补发待签收（人民币元）',
    '补发已签收（人民币元）',
    '核实闭环（不冲销）（人民币元）',
    '净应付（人民币元）',
  ]);
  const lxCsv = rows.find(r => r[0] === 'longxu');
  const wxCsv = rows.find(r => r[0] === 'wanxiu');
  const allCsv = rows.find(r => r[0] === 'ALL');
  assert.deepEqual(lxCsv.slice(8, 14), ['357.00', '48.00', '48.00', '96.00', '96.00', '69.00']);
  assert.deepEqual(wxCsv.slice(8, 14), ['48.00', '0.00', '0.00', '0.00', '0.00', '48.00']);
  assert.deepEqual(allCsv.slice(8, 14), ['405.00', '48.00', '48.00', '96.00', '96.00', '117.00']);

  // 3) 网页报表（10 经营报表 & 05 采购管理）渲染校验：五类全部展示且金额一致
  const [commonJs, hqJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
  ]);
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

  await hEnv.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'reports' } }) } });
  const repTable = hEnv.screen.innerHTML.match(/data-table="report-procurement"[\s\S]*?<\/table>/);
  assert.ok(repTable);
  assert.match(repTable[0], /待处理 48\.00元 · 已确认冲销 48\.00元 · 已补发待签收 96\.00元 · 补发已签收 96\.00元 · 核实闭环（不冲销） 69\.00元/);
  assert.match(repTable[0], /待处理 0\.00元 · 已确认冲销 0\.00元 · 已补发待签收 0\.00元 · 补发已签收 0\.00元 · 核实闭环（不冲销） 48\.00元/);
  assert.match(repTable[0], /待处理 48\.00元 · 已确认冲销 48\.00元 · 已补发待签收 96\.00元 · 补发已签收 96\.00元 · 核实闭环（不冲销） 117\.00元/);
  assert.doesNotMatch(repTable[0], /[¥￥]/);

  await hEnv.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'purchase' } }) } });
  const apTable = hEnv.screen.innerHTML.match(/data-table="purchase-ap"[\s\S]*?<\/table>/);
  assert.ok(apTable);
  assert.match(apTable[0], /待处理 48\.00元 · 已确认冲销 48\.00元 · 已补发待签收 96\.00元 · 补发已签收 96\.00元 · 核实闭环（不冲销） 117\.00元/);

  // 4) 遗留历史状态兼容迁移验证（旧 reshipped / resolved 自动归入五类之一，不遗漏不重复）
  const legacyState = emptyState();
  const at = new Date('2026-12-28T02:00:00Z');
  const legacyPo1 = placeSupplyOrder(legacyState, 'longxu', { requestId: 'p109-legacy-1', items: [{ productId: 'rice-pho', qty: 2 }] }, at);
  supplyApproval(legacyState, legacyPo1.id, { action: 'approve' }, at);
  supplyPayment(legacyState, 'longxu', legacyPo1.id, { action: 'wallet' }, at);
  supplyDispatch(legacyState, legacyPo1.id, { action: 'pack' }, at);
  supplyDispatch(legacyState, legacyPo1.id, { action: 'dispatch' }, at);
  supplyDispatch(legacyState, legacyPo1.id, { action: 'arrive', nodeId: 'longxu-hub' }, at);
  supplyDispatch(legacyState, legacyPo1.id, { action: 'deliver' }, at);
  supplyReceipt(legacyState, 'longxu', legacyPo1.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], receiptStage: 'initial' }, at);
  legacyPo1.discrepancy.status = 'reshipped'; // 模拟旧版数据

  const legacyPo2 = placeSupplyOrder(legacyState, 'wanxiu', { requestId: 'p109-legacy-2', items: [{ productId: 'rice-pho', qty: 2 }] }, at);
  supplyApproval(legacyState, legacyPo2.id, { action: 'approve' }, at);
  supplyPayment(legacyState, 'wanxiu', legacyPo2.id, { action: 'wallet' }, at);
  supplyDispatch(legacyState, legacyPo2.id, { action: 'pack' }, at);
  supplyDispatch(legacyState, legacyPo2.id, { action: 'dispatch' }, at);
  supplyDispatch(legacyState, legacyPo2.id, { action: 'arrive', nodeId: 'wanxiu-hub' }, at);
  supplyDispatch(legacyState, legacyPo2.id, { action: 'deliver' }, at);
  supplyReceipt(legacyState, 'wanxiu', legacyPo2.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], receiptStage: 'initial' }, at);
  legacyPo2.discrepancy.status = 'resolved'; // 模拟异常旧状态值

  const legacyAp = supplyPayables(legacyState, null, at);
  const legacyLx = legacyAp.stores.find(x => x.storeId === 'longxu');
  const legacyWx = legacyAp.stores.find(x => x.storeId === 'wanxiu');
  assert.equal(legacyLx.reshipPendingFen, 4800);
  assert.equal(legacyLx.discrepancyFen, 4800);
  assert.equal(legacyWx.closedNoOffsetDiscrepancyFen, 4800);
  assert.equal(legacyWx.discrepancyFen, 4800);
});
