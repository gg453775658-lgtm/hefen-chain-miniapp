import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';

import { emptyState } from '../server/model.mjs';
import {
  placeSupplyOrder,
  supplyApproval,
  supplyPayment,
  supplyCancel,
  supplyDispatch,
  supplyReceipt,
  supplyResolveDiscrepancy,
  supplyPayables,
  supplyDiscrepancies,
  supplyView,
} from '../server/supply.mjs';

async function startDemo(t, initial = '2026-12-16T04:00:00Z') {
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
    return { status: res.status, data: await res.json() };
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

function makePortalEnv(origin, { promptValue = '测试说明', confirmValue = true } = {}) {
  const screen = { innerHTML: '' };
  const message = { textContent: '' };
  const sessionBar = { innerHTML: '' };
  const handlers = {};
  const fetchLog = [];
  const sessionStorage = makeStorage();
  const state = { promptValue, confirmValue };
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
    confirm: () => state.confirmValue,
    prompt: () => state.promptValue,
    fetch: (path, init = {}) => {
      fetchLog.push({ path, method: init.method || 'GET', auth: init.headers?.Authorization || null });
      return fetch(origin + path, init);
    },
  });
  ctx.globalThis = ctx;
  return { screen, message, sessionBar, handlers, fetchLog, sessionStorage, ctx, state };
}

async function waitFor(pred) {
  for (let i = 0; i < 80 && !pred(); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
}

test('v0.5 采购审批流转：待审/批准/驳回（驳回必填原因且门店可见）、未批准严禁付款/备货、状态机与幂等', async t => {
  const { call, login } = await startDemo(t);
  const hq = await login('hq');
  const lx = await login('store', 'longxu');

  // 1) 新建采购单默认待审批，未批准不得付款或备货
  const po1Res = await call('/api/procurement', {
    requestId: 'apv-flow-001',
    items: [{ productId: 'rice-pho', qty: 2 }],
  }, lx.headers);
  assert.equal(po1Res.status, 200);
  const po1 = po1Res.data;
  assert.equal(po1.approvalStatus, 'pending');
  assert.equal(po1.totalFen, 9600);
  assert.ok(Number.isSafeInteger(po1.totalFen));

  const payBeforeApv = await call('/api/supply/orders/' + po1.id + '/pay', { action: 'wallet' }, lx.headers);
  assert.equal(payBeforeApv.status, 409);
  assert.equal(payBeforeApv.data.code, 'APPROVAL_REQUIRED');

  const qrBeforeApv = await call('/api/supply/orders/' + po1.id + '/pay', { action: 'qr_intent' }, lx.headers);
  assert.equal(qrBeforeApv.status, 409);

  const packBeforeApv = await call('/api/supply/orders/' + po1.id + '/dispatch', { action: 'pack' }, hq.headers);
  assert.equal(packBeforeApv.status, 409);
  assert.equal(packBeforeApv.data.code, 'APPROVAL_REQUIRED');

  // 2) 总部批准：支持幂等，批准后不可再驳回；批准后门店可付款，付款后总部可备货
  const apvOk = await call('/api/supply/orders/' + po1.id + '/approval', { action: 'approve', reason: '按日耗核准' }, hq.headers);
  assert.equal(apvOk.status, 200);
  assert.equal(apvOk.data.approvalStatus, 'approved');
  assert.equal(apvOk.data.approvedBy, DEMO_CREDENTIALS.hq.user);
  assert.ok(apvOk.data.approvedAt);

  // 幂等重复批准
  const apvRepeat = await call('/api/supply/orders/' + po1.id + '/approval', { action: 'approve' }, hq.headers);
  assert.equal(apvRepeat.status, 200);
  assert.equal(apvRepeat.data.approvalStatus, 'approved');
  assert.equal(apvRepeat.data.events.filter(e => e.type === 'approved').length, 1);

  // 已批准不可驳回
  const rejectAfterApprove = await call('/api/supply/orders/' + po1.id + '/approval', { action: 'reject', reason: '反悔' }, hq.headers);
  assert.equal(rejectAfterApprove.status, 409);

  // 批准但未付款前仍不可备货
  assert.equal((await call('/api/supply/orders/' + po1.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 409);

  // 门店付款 -> 总部备货成功
  const paid1 = await call('/api/supply/orders/' + po1.id + '/pay', { action: 'wallet' }, lx.headers);
  assert.equal(paid1.status, 200);
  assert.equal(paid1.data.paymentStatus, 'paid');
  const packed1 = await call('/api/supply/orders/' + po1.id + '/dispatch', { action: 'pack' }, hq.headers);
  assert.equal(packed1.status, 200);
  assert.equal(packed1.data.deliveryStatus, 'packed');

  // 3) 总部驳回：驳回必须填原因，驳回后门店可见原因且不得付款/备货/再批准/取消
  const { data: po2 } = await call('/api/procurement', {
    requestId: 'apv-flow-002',
    items: [{ productId: 'broth-base', qty: 1 }],
  }, lx.headers);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'reject' }, hq.headers)).status, 400);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'reject', reason: '   ' }, hq.headers)).status, 400);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'invalid' }, hq.headers)).status, 400);

  const rejectRes = await call('/api/supply/orders/' + po2.id + '/approval', { action: 'reject', reason: '库存充足，本周暂缓采购汤底' }, hq.headers);
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.data.approvalStatus, 'rejected');
  assert.equal(rejectRes.data.approvalReason, '库存充足，本周暂缓采购汤底');
  assert.ok(rejectRes.data.rejectedAt);

  // 同原因幂等驳回成功，改原因拒绝
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'reject', reason: '库存充足，本周暂缓采购汤底' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'reject', reason: '另一个原因' }, hq.headers)).status, 409);

  // 门店侧读取可见驳回状态与原因
  const storePoList = await call('/api/procurement', undefined, lx.headers);
  const storePo2 = storePoList.data.orders.find(x => x.id === po2.id);
  assert.equal(storePo2.approvalStatus, 'rejected');
  assert.equal(storePo2.approvalReason, '库存充足，本周暂缓采购汤底');

  // 驳回后不可付款、不可备货、不可再批准、不可取消
  const payRejected = await call('/api/supply/orders/' + po2.id + '/pay', { action: 'wallet' }, lx.headers);
  assert.equal(payRejected.status, 409);
  assert.equal(payRejected.data.code, 'APPROVAL_REJECTED');
  assert.equal((await call('/api/supply/orders/' + po2.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 409);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/approval', { action: 'approve' }, hq.headers)).status, 409);
  assert.equal((await call('/api/supply/orders/' + po2.id + '/cancel', {}, lx.headers)).status, 409);

  // 4) 待审采购单门店可取消，取消后总部不可再审批
  const { data: po3 } = await call('/api/procurement', {
    requestId: 'apv-flow-003',
    items: [{ productId: 'pickles', qty: 1 }],
  }, lx.headers);
  assert.equal((await call('/api/supply/orders/' + po3.id + '/cancel', { note: '门店撤单' }, lx.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po3.id + '/approval', { action: 'approve' }, hq.headers)).status, 409);
  assert.equal((await call('/api/supply/orders/' + po3.id + '/approval', { action: 'reject', reason: '驳回已取消单' }, hq.headers)).status, 409);
});

test('v0.5 采购审批与差异/应付越权校验：三端隔离、无令牌/门店/配送/伪造头访问审批、应付汇总与差异处理全部返回403', async t => {
  const { call, login } = await startDemo(t);
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const wx = await login('store', 'wanxiu');
  const courier = await login('logistics');

  // 龙圩建单并推进至签收差异（破损）
  const { data: po } = await call('/api/procurement', {
    requestId: 'rbac-apv-001',
    items: [{ productId: 'rice-pho', qty: 2 }],
  }, lx.headers);

  // 1) 未登录 / 顾客伪造令牌 / 旧 x-demo-role / 本店门店 / 跨店门店 / 配送 均无权审批（全部 403）
  const nonHqHeaders = [
    {},
    { authorization: 'Bearer forged-customer-token' },
    { 'x-demo-role': 'hq' },
    lx.headers,
    wx.headers,
    courier.headers,
  ];
  for (const h of nonHqHeaders) {
    assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, h)).status, 403);
    assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'reject', reason: '越权驳回' }, h)).status, 403);
    assert.equal((await call('/api/supply/payables', undefined, h)).status, 403);
    assert.equal((await call('/api/supply/orders/' + po.id + '/discrepancy', { action: 'reshipped', note: '越权补发' }, h)).status, 403);
  }

  // 总部正常批准、门店付款、推进送达并签收差异
  assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, lx.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hq.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, courier.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, courier.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + po.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    issueType: 'damaged',
    note: '外箱进水破损 1 件',
  }, lx.headers)).status, 200);

  // 2) 产生差异单后，非总部账号再次尝试处理差异均返回 403
  for (const h of nonHqHeaders) {
    assert.equal((await call('/api/supply/orders/' + po.id + '/discrepancy', { action: 'offset_confirmed', note: '越权冲销' }, h)).status, 403);
    assert.equal((await call('/api/supply/orders/' + po.id + '/discrepancy', { action: 'reshipped', note: '越权补发' }, h)).status, 403);
  }

  // 3) 跨店隔离：万秀店不能看龙圩采购/应付/差异，配送员 /api/supply/overview 不泄露应付/金额/差异单
  assert.equal((await call('/api/procurement?storeId=longxu', undefined, wx.headers)).status, 403);
  const wxView = await call('/api/procurement', undefined, wx.headers);
  assert.equal(wxView.status, 200);
  assert.equal(wxView.data.accountsPayable.storeId, 'wanxiu');
  assert.equal(wxView.data.accountsPayable.totalPurchaseFen, 0);
  assert.equal(wxView.data.discrepancies.length, 0);
  assert.ok(wxView.data.orders.every(o => o.storeId === 'wanxiu'));

  const courierView = await call('/api/supply/overview', undefined, courier.headers);
  assert.equal(courierView.status, 200);
  assert.equal(courierView.data.accountsPayable, undefined);
  assert.equal(courierView.data.discrepancies, undefined);
  assert.ok(courierView.data.orders.every(o => o.totalFen === undefined));
});

test('v0.5 应付账款汇总口径：按门店统计采购总额/已付/待付/差异金额（整数分、排除待审/驳回/取消、冲销与补发勾稽一致）', () => {
  const s = emptyState();
  const n = new Date('2026-12-16T04:00:00Z');

  // 龙圩店构造完整口径组合：
  // A: 待审 9600分（不计入应付，单独列于 pendingApprovalFen）
  placeSupplyOrder(s, 'longxu', { requestId: 'ap-lx-pending', items: [{ productId: 'rice-pho', qty: 2 }] }, n);

  // B: 已驳回 16800分（不计入应付）
  const lxRej = placeSupplyOrder(s, 'longxu', { requestId: 'ap-lx-rejected', items: [{ productId: 'broth-base', qty: 1 }] }, n);
  supplyApproval(s, lxRej.id, { action: 'reject', reason: '超预算驳回' }, n, undefined, 'fixture-hq-actor');

  // C: 已批准且付款后取消 4800分（已全额退回，不计入应付）
  const lxCancel = placeSupplyOrder(s, 'longxu', { requestId: 'ap-lx-cancelled', items: [{ productId: 'rice-pho', qty: 1 }] }, n);
  supplyApproval(s, lxCancel.id, { action: 'approve' }, n);
  supplyPayment(s, 'longxu', lxCancel.id, { action: 'wallet' }, n);
  supplyCancel(s, 'longxu', lxCancel.id, { note: '取消单' }, n);

  // D: 已批准待付 6900分 -> 采购总额 +6900, 待付 +6900
  const lxUnpaid = placeSupplyOrder(s, 'longxu', { requestId: 'ap-lx-unpaid', items: [{ productId: 'bowls', qty: 1 }] }, n);
  supplyApproval(s, lxUnpaid.id, { action: 'approve' }, n);

  // E: 已批准已付 9600分，签收短少 1 件（差异 4800分）-> 冲销前/冲销后口径验证
  const lxShort = placeSupplyOrder(s, 'longxu', { requestId: 'ap-lx-shortage', items: [{ productId: 'rice-pho', qty: 2 }] }, n);
  supplyApproval(s, lxShort.id, { action: 'approve' }, n);
  supplyPayment(s, 'longxu', lxShort.id, { action: 'wallet' }, n);
  supplyDispatch(s, lxShort.id, { action: 'pack' }, n);
  supplyDispatch(s, lxShort.id, { action: 'dispatch' }, n);
  supplyDispatch(s, lxShort.id, { action: 'arrive', nodeId: 'longxu-hub' }, n);
  supplyDispatch(s, lxShort.id, { action: 'deliver' }, n);
  supplyReceipt(s, 'longxu', lxShort.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'shortage', note: '少到 1 件' }, n);

  // 万秀店：已批准已付 19200分（酸笋 2 箱），签收破损 1 箱（差异 9600分），总部标记已补发（不冲销账款）
  const wxDmg = placeSupplyOrder(s, 'wanxiu', { requestId: 'ap-wx-damaged', items: [{ productId: 'pickles', qty: 2 }] }, n);
  supplyApproval(s, wxDmg.id, { action: 'approve' }, n);
  supplyPayment(s, 'wanxiu', wxDmg.id, { action: 'wallet' }, n);
  supplyDispatch(s, wxDmg.id, { action: 'pack' }, n);
  supplyDispatch(s, wxDmg.id, { action: 'dispatch' }, n);
  supplyDispatch(s, wxDmg.id, { action: 'arrive', nodeId: 'wanxiu-hub' }, n);
  supplyDispatch(s, wxDmg.id, { action: 'deliver' }, n);
  supplyReceipt(s, 'wanxiu', wxDmg.id, { items: [{ productId: 'pickles', acceptedQty: 1 }], issueType: 'damaged', note: '1 箱破损漏液' }, n);

  // 冲销/补发处理前快照
  const before = supplyPayables(s, null, n);
  assert.equal(before.currency, 'CNY');
  const lxBefore = before.stores.find(x => x.storeId === 'longxu');
  const wxBefore = before.stores.find(x => x.storeId === 'wanxiu');

  assert.equal(lxBefore.approvedOrderCount, 2);
  assert.equal(lxBefore.pendingApprovalCount, 1);
  assert.equal(lxBefore.pendingApprovalFen, 9600);
  assert.equal(lxBefore.rejectedOrderCount, 1);
  assert.equal(lxBefore.totalPurchaseFen, 16500); // 6900 + 9600
  assert.equal(lxBefore.paidFen, 9600);
  assert.equal(lxBefore.unpaidFen, 6900);
  assert.equal(lxBefore.discrepancyFen, 4800);
  assert.equal(lxBefore.pendingDiscrepancyFen, 4800);
  assert.equal(lxBefore.offsetConfirmedFen, 0);
  assert.equal(lxBefore.netPayableFen, lxBefore.paidFen + lxBefore.unpaidFen);

  assert.equal(wxBefore.totalPurchaseFen, 19200);
  assert.equal(wxBefore.paidFen, 19200);
  assert.equal(wxBefore.unpaidFen, 0);
  assert.equal(wxBefore.discrepancyFen, 9600);
  assert.equal(wxBefore.pendingDiscrepancyFen, 9600);

  // 总部处理：龙圩短少「已确认冲销」（退 4800分），万秀破损「已补发」（不退款）
  supplyResolveDiscrepancy(s, lxShort.id, { action: 'offset_confirmed', note: '核实少件，确认冲销 48.00元' }, n, undefined, 'fixture-hq-actor');
  supplyResolveDiscrepancy(s, wxDmg.id, { action: 'reshipped', note: '工厂次日随车补发 1 箱酸笋' }, n, undefined, 'fixture-hq-actor');

  const after = supplyPayables(s, null, n);
  const lxAfter = after.stores.find(x => x.storeId === 'longxu');
  const wxAfter = after.stores.find(x => x.storeId === 'wanxiu');

  // 龙圩：总采购 16500，已冲销 4800 -> 净已付 4800（9600-4800），待付 6900，净应付 11700 = 4800 + 6900
  assert.equal(lxAfter.totalPurchaseFen, 16500);
  assert.equal(lxAfter.grossPaidFen, 9600);
  assert.equal(lxAfter.offsetConfirmedFen, 4800);
  assert.equal(lxAfter.paidFen, 4800);
  assert.equal(lxAfter.unpaidFen, 6900);
  assert.equal(lxAfter.discrepancyFen, 4800);
  assert.equal(lxAfter.pendingDiscrepancyFen, 0);
  assert.equal(lxAfter.netPayableFen, 11700);
  assert.equal(lxAfter.totalPurchaseFen - lxAfter.offsetConfirmedFen, lxAfter.paidFen + lxAfter.unpaidFen);

  // 万秀：已补发不冲销账款 -> 采购总额 19200，已付 19200，待付 0，差异金额 9600（已补发 9600，待处理 0）
  assert.equal(wxAfter.totalPurchaseFen, 19200);
  assert.equal(wxAfter.paidFen, 19200);
  assert.equal(wxAfter.unpaidFen, 0);
  assert.equal(wxAfter.discrepancyFen, 9600);
  assert.equal(wxAfter.pendingDiscrepancyFen, 0);
  assert.equal(wxAfter.offsetConfirmedFen, 0);
  assert.equal(wxAfter.reshippedDiscrepancyFen, 9600);
  assert.equal(wxAfter.netPayableFen, 19200);

  // 全门店合计严格等于各店之和，且全部为安全整数分
  assert.equal(after.totals.totalPurchaseFen, 35700);
  assert.equal(after.totals.paidFen, 24000);
  assert.equal(after.totals.unpaidFen, 6900);
  assert.equal(after.totals.discrepancyFen, 14400);
  assert.equal(after.totals.offsetConfirmedFen, 4800);
  assert.equal(after.totals.reshippedDiscrepancyFen, 9600);
  assert.equal(after.totals.pendingDiscrepancyFen, 0);
  assert.equal(after.totals.netPayableFen, 30900);
  for (const val of Object.values(after.totals)) {
    assert.ok(Number.isSafeInteger(val), '应付汇总字段必须为安全整数');
  }
  assert.equal(supplyDiscrepancies(s, null, n).length, 2);
  assert.equal(supplyView(s, 'longxu', n).accountsPayable.netPayableFen, 11700);
});

test('v0.5 签收差异闭环：短少与破损差异单（待处理/已确认冲销/已补发）总部处理、门店可见、库存与钱包精确联动', async t => {
  const { call, login } = await startDemo(t);
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const courier = await login('logistics');

  const deliverOrder = async (requestId, items) => {
    const { data: po } = await call('/api/procurement', { requestId, items }, lx.headers);
    assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/pay', { action: 'wallet' }, lx.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'pack' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'dispatch' }, hq.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, courier.headers)).status, 200);
    assert.equal((await call('/api/supply/orders/' + po.id + '/dispatch', { action: 'deliver' }, courier.headers)).status, 200);
    return po;
  };

  // 单 1：短少差异 -> 待处理 -> 已确认冲销（模拟退款）
  const poShort = await deliverOrder('disc-short-001', [{ productId: 'rice-pho', qty: 2 }]);
  const walletAfterPay1 = (await call('/api/procurement', undefined, lx.headers)).data.wallet.balanceFen;
  assert.equal(walletAfterPay1, 40400); // 50000 - 9600

  // 校验非法差异类型或足额签收申报差异被拒（400）
  assert.equal((await call('/api/supply/orders/' + poShort.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    issueType: 'unknown',
  }, lx.headers)).status, 400);
  assert.equal((await call('/api/supply/orders/' + poShort.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 2 }],
    issueType: 'damaged',
  }, lx.headers)).status, 400);

  const recShort = await call('/api/supply/orders/' + poShort.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    issueType: 'shortage',
    note: '到货少 1 件河粉',
  }, lx.headers);
  assert.equal(recShort.status, 200);
  assert.equal(recShort.data.order.discrepancy.type, 'shortage');
  assert.equal(recShort.data.order.discrepancy.status, 'pending');
  assert.equal(recShort.data.order.discrepancy.amountFen, 4800);
  // 仅实收 1 件入库（原 1500g + 10000g = 11500g）
  assert.equal((await call('/api/procurement', undefined, lx.headers)).data.inventory.riceGrams, 11500);

  // 差异处理缺少说明返回 400
  assert.equal((await call('/api/supply/orders/' + poShort.id + '/discrepancy', { action: 'offset_confirmed', note: '' }, hq.headers)).status, 400);

  // 总部执行已确认冲销 -> 余额退回 4800 分（40400 -> 45200）
  const offsetRes = await call('/api/supply/orders/' + poShort.id + '/discrepancy', {
    action: 'offset_confirmed',
    note: '确认短少 1 件，已模拟冲销 48.00元',
  }, hq.headers);
  assert.equal(offsetRes.status, 200);
  assert.equal(offsetRes.data.discrepancy.status, 'offset_confirmed');
  assert.equal(offsetRes.data.discrepancy.refundFen, 4800);
  assert.equal(offsetRes.data.paymentStatus, 'partially_refunded');
  assert.equal((await call('/api/procurement', undefined, lx.headers)).data.wallet.balanceFen, 45200);

  // 同参数幂等重复提交不重复退余额；切换为已补发返回 409
  assert.equal((await call('/api/supply/orders/' + poShort.id + '/discrepancy', {
    action: 'offset_confirmed',
    note: '确认短少 1 件，已模拟冲销 48.00元',
  }, hq.headers)).status, 200);
  assert.equal((await call('/api/procurement', undefined, lx.headers)).data.wallet.balanceFen, 45200);
  assert.equal((await call('/api/supply/orders/' + poShort.id + '/discrepancy', {
    action: 'reshipped',
    note: '尝试改为补发',
  }, hq.headers)).status, 409);

  // 单 2：破损差异 -> 待处理 -> 已补发（不退余额，不擅自加库存）
  const poDmg = await deliverOrder('disc-dmg-001', [{ productId: 'pickles', qty: 2 }]);
  const walletAfterPay2 = (await call('/api/procurement', undefined, lx.headers)).data.wallet.balanceFen;
  assert.equal(walletAfterPay2, 26000); // 45200 - 19200

  const recDmg = await call('/api/supply/orders/' + poDmg.id + '/receipt', {
    items: [{ productId: 'pickles', acceptedQty: 1 }],
    issueType: 'damaged',
    note: '1 箱酸笋包装破损',
  }, lx.headers);
  assert.equal(recDmg.status, 200);
  assert.equal(recDmg.data.order.discrepancy.type, 'damaged');
  assert.equal(recDmg.data.order.discrepancy.status, 'pending');
  assert.equal(recDmg.data.order.discrepancy.amountFen, 9600);

  const reshipRes = await call('/api/supply/orders/' + poDmg.id + '/discrepancy', {
    action: 'reshipped',
    note: '已安排工厂次日随车补发 1 箱酸笋',
  }, hq.headers);
  assert.equal(reshipRes.status, 200);
  assert.equal(reshipRes.data.discrepancy.status, 'reship_pending');
  assert.equal(reshipRes.data.discrepancy.refundFen, 0);
  assert.ok(reshipRes.data.discrepancy.reshippedAt);
  // 补发不退余额、不擅自增加未签收库存
  const storeAfterReship = (await call('/api/procurement', undefined, lx.headers)).data;
  assert.equal(storeAfterReship.wallet.balanceFen, 26000);
  assert.equal(storeAfterReship.inventory.supplies.find(x => x.productId === 'pickles').qty, 1);
  // 已补发后不可再改为确认冲销
  assert.equal((await call('/api/supply/orders/' + poDmg.id + '/discrepancy', {
    action: 'offset_confirmed',
    note: '尝试重复冲销',
  }, hq.headers)).status, 409);

  // P1-05 补发签收：门店须显式声明 receiptStage: 'reship' 对补发部分签收入库后才闭环，重复提交幂等不重复入库
  const reshipReceipt = await call('/api/supply/orders/' + poDmg.id + '/receipt', {
    items: [{ productId: 'pickles', acceptedQty: 1 }],
    note: '补发酸笋已签收',
    receiptStage: 'reship',
  }, lx.headers);
  assert.equal(reshipReceipt.status, 200);
  assert.equal(reshipReceipt.data.order.discrepancy.status, 'reship_received');
  assert.equal((await call('/api/supply/orders/' + poDmg.id + '/receipt', {
    items: [{ productId: 'pickles', acceptedQty: 1 }],
    note: '补发酸笋已签收',
    receiptStage: 'reship',
  }, lx.headers)).status, 200);
  const storeAfterReshipReceipt = (await call('/api/procurement', undefined, lx.headers)).data;
  assert.equal(storeAfterReshipReceipt.inventory.supplies.find(x => x.productId === 'pickles').qty, 2);
  assert.equal(storeAfterReshipReceipt.wallet.balanceFen, 26000);
  // 门店侧清晰可见两张差异单的最终闭环状态与处理结论
  const visibleShort = storeAfterReshipReceipt.orders.find(x => x.id === poShort.id);
  const visibleDmg = storeAfterReshipReceipt.orders.find(x => x.id === poDmg.id);
  assert.equal(visibleShort.discrepancy.status, 'offset_confirmed');
  assert.equal(visibleShort.discrepancy.resolutionNote, '确认短少 1 件，已模拟冲销 48.00元');
  assert.equal(visibleDmg.discrepancy.status, 'reship_received');
  assert.equal(visibleDmg.discrepancy.resolutionNote, '已安排工厂次日随车补发 1 箱酸笋');

  // /api/supply/payables 与 /api/supply/overview 口径一致
  const payablesRes = await call('/api/supply/payables', undefined, hq.headers);
  const overviewRes = await call('/api/supply/overview', undefined, hq.headers);
  assert.equal(payablesRes.status, 200);
  assert.deepEqual(payablesRes.data, overviewRes.data.accountsPayable);
  const lxAp = payablesRes.data.stores.find(x => x.storeId === 'longxu');
  assert.equal(lxAp.totalPurchaseFen, 28800); // 9600 + 19200
  assert.equal(lxAp.offsetConfirmedFen, 4800);
  assert.equal(lxAp.reshippedDiscrepancyFen, 9600);
  assert.equal(lxAp.paidFen, 24000); // 28800 - 4800
  assert.equal(lxAp.unpaidFen, 0);
  assert.equal(lxAp.discrepancyFen, 14400); // 4800 + 9600
});

test('v0.5 总部电脑版采购模块与门店端渲染联动：审批列表、应付汇总、差异处理真数据交互与审批状态展示', async t => {
  const { origin, call, login } = await startDemo(t);
  const hqAuth = await login('hq');
  const lxAuth = await login('store', 'longxu');
  const courierAuth = await login('logistics');

  const [commonJs, hqJs, storeJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
  ]);

  // 1) 龙圩提交 2 张新采购单：poApprove（待审批->批准->配送->破损签收->补发）与 poReject（待审批->驳回）
  const { data: poApprove } = await call('/api/procurement', {
    requestId: 'ui-apv-001',
    items: [{ productId: 'rice-pho', qty: 2 }],
  }, lxAuth.headers);
  const { data: poReject } = await call('/api/procurement', {
    requestId: 'ui-apv-002',
    items: [{ productId: 'broth-base', qty: 1 }],
  }, lxAuth.headers);

  // 2) 门店端登录渲染：待审批采购单显示「待总部审批」且不显示付款按钮，无总部审批按钮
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
  let storeHtml = sEnv.screen.innerHTML;
  assert.match(storeHtml, /data-store-ap="1"/);
  assert.match(storeHtml, /待总部审批/);
  assert.match(storeHtml, /未获总部批准前，不得模拟付款或备货/);
  assert.doesNotMatch(storeHtml, /余额模拟付款|生成扫码付款单/, '未批准采购单不应向门店展示付款按钮');
  assert.doesNotMatch(storeHtml, /data-supply="approve"|data-supply="reject"/, '门店端不得出现总部审批按钮');
  assert.doesNotMatch(storeHtml, /[¥￥]/);

  // 3) 总部电脑版登录进入「05 采购管理」：审批列表、应付汇总、差异处理真数据渲染
  const hEnv = makePortalEnv(origin, { promptValue: '库存已够，驳回本次汤底采购' });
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
  await hEnv.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'purchase' } }) } });
  let hqHtml = hEnv.screen.innerHTML;
  assert.match(hqHtml, /data-module="purchase" data-data="live"/);
  assert.doesNotMatch(hqHtml, /data-proto="1"|界面原型 · 未接真实数据/);
  assert.match(hqHtml, /data-table="purchase-approvals"/);
  assert.match(hqHtml, /data-table="purchase-ap"/);
  assert.match(hqHtml, /签收差异处理闭环（短少\/破损）/);
  assert.match(hqHtml, new RegExp(poApprove.number));
  assert.match(hqHtml, new RegExp(poReject.number));
  assert.match(hqHtml, /批准采购/);
  assert.match(hqHtml, /驳回采购/);
  assert.match(hqHtml, /模拟\/演示/);
  assert.match(hqHtml, /人民币 RMB/);
  assert.doesNotMatch(hqHtml, /[¥￥]/);

  // 总部在 UI 点击「批准采购」和「驳回采购」
  await hEnv.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'approve', id: poApprove.id } }) } });
  assert.match(hEnv.message.textContent, /采购单已批准/);
  await hEnv.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'reject', id: poReject.id } }) } });
  assert.match(hEnv.message.textContent, /采购单已驳回/);

  // 校验应付汇总表中龙圩已批准待付 96.00元（被驳回的 168.00元不计入应付）
  hqHtml = hEnv.screen.innerHTML;
  const apTable = hqHtml.match(/data-table="purchase-ap"[\s\S]*?<\/table>/);
  assert.ok(apTable);
  assert.match(apTable[0], /梧州龙圩店[\s\S]*?96\.00元[\s\S]*?0\.00元[\s\S]*?96\.00元/);
  assert.doesNotMatch(apTable[0], /168\.00元/, '已驳回采购单不得计入应付汇总');

  // 4) 门店端刷新：看到 poApprove「已批准」+ 付款按钮，看到 poReject「已驳回」+ 驳回原因
  await sEnv.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'qr_intent', id: poApprove.id } }) } });
  storeHtml = sEnv.screen.innerHTML;
  assert.match(storeHtml, /data-approval-status="approved"/);
  assert.match(storeHtml, /data-approval-status="rejected"/);
  assert.match(storeHtml, /库存已够，驳回本次汤底采购/);
  assert.match(storeHtml, /确认模拟扫码已付款/);

  // 5) 完成付款 -> 配送 -> 门店破损差异签收 -> 总部在 UI 点击「确认冲销」
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/pay', { action: 'wallet' }, lxAuth.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/dispatch', { action: 'pack' }, hqAuth.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/dispatch', { action: 'dispatch' }, hqAuth.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/dispatch', { action: 'arrive', nodeId: 'longxu-hub' }, courierAuth.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/dispatch', { action: 'deliver' }, courierAuth.headers)).status, 200);
  assert.equal((await call('/api/supply/orders/' + poApprove.id + '/receipt', {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    issueType: 'damaged',
    note: '包装破损 1 件',
  }, lxAuth.headers)).status, 200);

  // 总部刷新采购管理看到差异单（破损 · 待处理 · 48.00元），点击「确认冲销」
  hEnv.state.promptValue = '核实破损 1 件，确认模拟冲销 48.00元';
  await hEnv.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'purchase' } }) } });
  hqHtml = hEnv.screen.innerHTML;
  assert.match(hqHtml, /data-table="purchase-discrepancies"/);
  assert.match(hqHtml, /破损/);
  assert.match(hqHtml, /待处理/);
  assert.match(hqHtml, /48\.00元/);
  assert.match(hqHtml, /确认冲销/);
  assert.match(hqHtml, /已补发/);

  await hEnv.handlers.click[1]({ target: { closest: () => ({ dataset: { supply: 'offset_confirmed', id: poApprove.id } }) } });
  assert.match(hEnv.message.textContent, /差异单已确认冲销/);
  hqHtml = hEnv.screen.innerHTML;
  assert.match(hqHtml, /已确认冲销/);
  assert.match(hqHtml, /核实破损 1 件，确认模拟冲销 48\.00元/);
  const apTableAfter = hqHtml.match(/data-table="purchase-ap"[\s\S]*?<\/table>/);
  assert.ok(apTableAfter);
  // 冲销后龙圩：采购总额 96.00元、净已付 48.00元、待付 0.00元、差异金额 48.00元
  assert.match(apTableAfter[0], /梧州龙圩店[\s\S]*?96\.00元[\s\S]*?48\.00元[\s\S]*?0\.00元[\s\S]*?48\.00元/);

  // 门店端刷新后可见差异单闭环状态「已确认冲销」与总部处理结论
  const sEnv2 = makePortalEnv(origin);
  vm.runInContext(commonJs, sEnv2.ctx);
  vm.runInContext(storeJs, sEnv2.ctx);
  await waitFor(() => /门店工作台登录/.test(sEnv2.screen.innerHTML));
  await sEnv2.handlers.submit[0]({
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
  const finalStoreHtml = sEnv2.screen.innerHTML;
  assert.match(finalStoreHtml, /data-discrepancy-status="offset_confirmed"/);
  assert.match(finalStoreHtml, /签收差异单（破损）/);
  assert.match(finalStoreHtml, /已确认冲销/);
  assert.match(finalStoreHtml, /核实破损 1 件，确认模拟冲销 48\.00元/);
  assert.doesNotMatch(finalStoreHtml, /[¥￥]/);
});
