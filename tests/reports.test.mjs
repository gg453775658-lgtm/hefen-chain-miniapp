import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';

import { emptyState, createOrder, payOrder, refundOrder } from '../server/model.mjs';
import { reserveRetail, consumeRetail } from '../server/inventory.mjs';
import {
  placeSupplyOrder,
  supplyApproval,
  supplyPayment,
  supplyDispatch,
  supplyReceipt,
  supplyResolveDiscrepancy,
  supplyCancel,
} from '../server/supply.mjs';
import {
  buildReportsView,
  exportReportCsv,
  formatFenYuan,
  REPORT_CSV_TYPES,
} from '../server/reports.mjs';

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

async function startDemo(t, { initial = '2026-12-16T04:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' } } = {}) {
  let time = new Date(initial);
  const server = createDemoServer({ db: null, now: () => time, env });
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
    const raw = Buffer.from(await res.arrayBuffer());
    const text = raw.toString('utf8');
    const data = contentType.includes('application/json') ? JSON.parse(text) : text;
    return { status: res.status, headers: res.headers, data, text, raw };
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
    advanceMs: ms => { time = new Date(time.getTime() + ms); },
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
  const downloads = [];
  const sessionStorage = makeStorage();
  const dom = {
    querySelector: q => (q === '#screen' ? screen : q === '#session-bar' ? sessionBar : message),
    querySelectorAll: () => [],
    addEventListener: (k, f) => (handlers[k] ??= []).push(f),
    createElement: tag => ({
      tag,
      href: '',
      download: '',
      click() { downloads.push({ href: this.href, download: this.download }); },
      remove() {},
    }),
    body: { appendChild() {} },
  };
  const ctx = vm.createContext({
    document: dom,
    localStorage: makeStorage(),
    sessionStorage,
    crypto,
    Intl,
    URLSearchParams,
    Blob: class FakeBlob {
      constructor(parts, opts) { this.parts = parts; this.opts = opts; }
    },
    URL: {
      createObjectURL: blob => 'blob:sim/' + blob.parts.join('').length,
      revokeObjectURL: () => {},
    },
    FormData: class FakeFormData {
      constructor(form) { this.entriesMap = form._fields || {}; }
      get(k) { return this.entriesMap[k] ?? null; }
      getAll(k) { return Array.isArray(this.entriesMap[k]) ? this.entriesMap[k] : (this.entriesMap[k] !== undefined ? [this.entriesMap[k]] : []); }
      has(k) { return Object.prototype.hasOwnProperty.call(this.entriesMap, k); }
      entries() { return Object.entries(this.entriesMap)[Symbol.iterator](); }
    },
    console,
    confirm: () => true,
    prompt: () => '说明',
    fetch: (path, init = {}) => {
      fetchLog.push({ path, method: init.method || 'GET', auth: init.headers?.Authorization || null });
      return fetch(origin + path, init);
    },
  });
  ctx.globalThis = ctx;
  return { screen, message, sessionBar, handlers, fetchLog, downloads, sessionStorage, ctx };
}

async function waitFor(pred) {
  for (let i = 0; i < 80 && !pred(); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
}

test('v0.5 经营报表领域口径：销售（按日/门店、客单价、跨日退款）、采购（已付/待付/差异）、库存（含低库存）、门店对比三维度排行与整数分', () => {
  const s = emptyState();
  const day1 = new Date('2026-12-15T04:00:00Z'); // 北京时间 2026-12-15
  const day2 = new Date('2026-12-16T04:00:00Z'); // 北京时间 2026-12-16

  // 1) 销售数据设计，使两家门店在不同排行维度分列第一：
  // 龙圩店（高客单、单量少）：
  //   Day1: 1 单大碗牛肉粉+卤蛋+加牛肉 = (1800+300+200+600)*2 = 5800 分（已付）
  //   Day2: 1 单标准牛肉粉+卤蛋 = 2000 分（已付），另 1 单未付款待支付（2000 分，不应计入销售报表）
  //   Day2: 龙圩合计 2 付款单，营业额 7800，退款 0，净营收 7800，客单价 3900
  const lx1 = createOrder(s, {
    storeId: 'longxu', clientId: 'rep-cli-lx-01', requestId: 'rep-req-lx-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg', 'beef'], qty: 2 }],
  }, day1);
  reserveRetail(s, lx1, day1);
  consumeRetail(s, lx1, day1);
  payOrder(s, lx1, day1);

  const lx2 = createOrder(s, {
    storeId: 'longxu', clientId: 'rep-cli-lx-02', requestId: 'rep-req-lx-02',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, day2);
  reserveRetail(s, lx2, day2);
  consumeRetail(s, lx2, day2);
  payOrder(s, lx2, day2);

  // 未付款订单（保留库存，但不计入销售收款/单量）
  const lxPending = createOrder(s, {
    storeId: 'longxu', clientId: 'rep-cli-lx-03', requestId: 'rep-req-lx-03',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  }, day2);
  reserveRetail(s, lxPending, day2);

  // 万秀店（单量多、客单较低、含跨日退款）：
  //   Day1: 2 单：wx1 = 1500 分（酸笋干捞粉标准碗），wx2 = 1600 分（番茄粉标准碗） -> 3100 分
  //   Day2: 2 单：wx3 = 1800 分（牛肉粉标准碗），wx4 = 1500 分（菌菇粉标准碗） -> 3300 分
  //   Day2: 对 Day1 的 wx1（1500 分）执行跨日退款！
  //   万秀总计：4 付款单，营业额 6400，退款 1500（1 退单），净营收 4900，客单价 1600
  //   此外万秀消耗河粉：200+200+200+200 = 800g，初始 1000g -> 可用 200g <= 阈值 600g（触发低库存！）
  const wxOrders = [
    ['rep-req-wx-01', day1, [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 1 }]],
    ['rep-req-wx-02', day1, [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }]],
    ['rep-req-wx-03', day2, [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }]],
    ['rep-req-wx-04', day2, [{ productId: 'mushroom-pho', sizeId: 'regular', toppingIds: [], qty: 1 }]],
  ];
  const createdWx = [];
  for (const [reqId, at, items] of wxOrders) {
    const o = createOrder(s, { storeId: 'wanxiu', clientId: 'rep-cli-wx-01', requestId: reqId, items }, at);
    reserveRetail(s, o, at);
    consumeRetail(s, o, at);
    payOrder(s, o, at);
    createdWx.push(o);
  }
  refundOrder(s, createdWx[0], day2); // 跨日退款 1500 分记在 Day2

  // 2) 采购数据：
  // 龙圩：
  //   - 待审批 4800（不计入应付）
  //   - 已驳回 16800（不计入应付）
  //   - 已批准待付 6900
  //   - 已批准已付 9600，签收短少 1 件（差异 4800），总部已确认冲销 4800 -> 净已付 4800，净应付 11700
  // 万秀：
  //   - 已批准后付款再取消 4800（不计入应付）
  //   - 已批准已付 19200，签收破损 1 箱（差异 9600），总部标记已补发（不冲销） -> 净已付 19200，待付 0，差异 9600
  placeSupplyOrder(s, 'longxu', { requestId: 'rep-po-lx-pending', items: [{ productId: 'rice-pho', qty: 1 }] }, day1);
  const lxRej = placeSupplyOrder(s, 'longxu', { requestId: 'rep-po-lx-rej', items: [{ productId: 'broth-base', qty: 1 }] }, day1);
  supplyApproval(s, lxRej.id, { action: 'reject', reason: '超预算' }, day1);
  const lxUnpaid = placeSupplyOrder(s, 'longxu', { requestId: 'rep-po-lx-unpaid', items: [{ productId: 'bowls', qty: 1 }] }, day2);
  supplyApproval(s, lxUnpaid.id, { action: 'approve' }, day2);

  const lxShort = placeSupplyOrder(s, 'longxu', { requestId: 'rep-po-lx-short', items: [{ productId: 'rice-pho', qty: 2 }] }, day1);
  supplyApproval(s, lxShort.id, { action: 'approve' }, day1);
  supplyPayment(s, 'longxu', lxShort.id, { action: 'wallet' }, day1);
  supplyDispatch(s, lxShort.id, { action: 'pack' }, day1);
  supplyDispatch(s, lxShort.id, { action: 'dispatch' }, day1);
  supplyDispatch(s, lxShort.id, { action: 'arrive', nodeId: 'longxu-hub' }, day1);
  supplyDispatch(s, lxShort.id, { action: 'deliver' }, day1);
  supplyReceipt(s, 'longxu', lxShort.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'shortage', note: '少 1 件' }, day1);
  supplyResolveDiscrepancy(s, lxShort.id, { action: 'offset_confirmed', note: '核实冲销 48.00元' }, day2);

  const wxCan = placeSupplyOrder(s, 'wanxiu', { requestId: 'rep-po-wx-can', items: [{ productId: 'rice-pho', qty: 1 }] }, day1);
  supplyApproval(s, wxCan.id, { action: 'approve' }, day1);
  supplyPayment(s, 'wanxiu', wxCan.id, { action: 'wallet' }, day1);
  supplyCancel(s, 'wanxiu', wxCan.id, { note: '取消' }, day1);

  const wxDmg = placeSupplyOrder(s, 'wanxiu', { requestId: 'rep-po-wx-dmg', items: [{ productId: 'pickles', qty: 2 }] }, day2);
  supplyApproval(s, wxDmg.id, { action: 'approve' }, day2);
  supplyPayment(s, 'wanxiu', wxDmg.id, { action: 'wallet' }, day2);
  supplyDispatch(s, wxDmg.id, { action: 'pack' }, day2);
  supplyDispatch(s, wxDmg.id, { action: 'dispatch' }, day2);
  supplyDispatch(s, wxDmg.id, { action: 'arrive', nodeId: 'wanxiu-hub' }, day2);
  supplyDispatch(s, wxDmg.id, { action: 'deliver' }, day2);
  supplyReceipt(s, 'wanxiu', wxDmg.id, { items: [{ productId: 'pickles', acceptedQty: 1 }], issueType: 'damaged', note: '破损 1 箱' }, day2);
  supplyResolveDiscrepancy(s, wxDmg.id, { action: 'reshipped', note: '已补发 1 箱' }, day2);

  const report = buildReportsView(s, {}, day2);
  assert.equal(report.mode, 'simulation');
  assert.equal(report.currency, 'CNY');

  // --- A. 销售报表口径校验 ---
  assert.equal(report.sales.byDate.length, 2);
  const d1 = report.sales.byDate[0];
  const d2 = report.sales.byDate[1];
  assert.equal(d1.date, '2026-12-15');
  assert.equal(d1.orderCount, 3); // lx1 + wx1 + wx2
  assert.equal(d1.refundCount, 0);
  assert.equal(d1.salesFen, 8900); // 5800 + 3100
  assert.equal(d1.refundsFen, 0);
  assert.equal(d1.netSalesFen, 8900);
  assert.equal(d1.avgOrderFen, Math.round(8900 / 3)); // 2967

  assert.equal(d2.date, '2026-12-16');
  assert.equal(d2.orderCount, 3); // lx2 + wx3 + wx4（不含 lxPending）
  assert.equal(d2.refundCount, 1); // 跨日退款 wx1
  assert.equal(d2.salesFen, 5300); // 2000 + 3300
  assert.equal(d2.refundsFen, 1500);
  assert.equal(d2.netSalesFen, 3800); // 5300 - 1500
  assert.equal(d2.avgOrderFen, Math.round(5300 / 3)); // 1767

  assert.equal(report.sales.totals.orderCount, 6);
  assert.equal(report.sales.totals.refundCount, 1);
  assert.equal(report.sales.totals.salesFen, 14200);
  assert.equal(report.sales.totals.refundsFen, 1500);
  assert.equal(report.sales.totals.netSalesFen, 12700);
  assert.equal(report.sales.totals.avgOrderFen, Math.round(14200 / 6)); // 2367

  const lxSales = report.sales.byStore.find(x => x.storeId === 'longxu');
  const wxSales = report.sales.byStore.find(x => x.storeId === 'wanxiu');
  assert.equal(lxSales.orderCount, 2);
  assert.equal(lxSales.salesFen, 7800);
  assert.equal(lxSales.refundsFen, 0);
  assert.equal(lxSales.netSalesFen, 7800);
  assert.equal(lxSales.avgOrderFen, 3900);

  assert.equal(wxSales.orderCount, 4);
  assert.equal(wxSales.refundCount, 1);
  assert.equal(wxSales.salesFen, 6400);
  assert.equal(wxSales.refundsFen, 1500);
  assert.equal(wxSales.netSalesFen, 4900);
  assert.equal(wxSales.avgOrderFen, 1600);

  // 按日期区间筛选（仅看 Day2）
  const day2Only = buildReportsView(s, { startDate: '2026-12-16', endDate: '2026-12-16' }, day2);
  assert.equal(day2Only.sales.byDate.length, 1);
  assert.equal(day2Only.sales.totals.salesFen, 5300);
  assert.equal(day2Only.sales.totals.refundsFen, 1500);
  assert.equal(day2Only.sales.totals.netSalesFen, 3800);
  // 采购也随日期筛选：Day2 仅 lxUnpaid (6900) 与 wxDmg (19200)
  assert.equal(day2Only.procurement.totals.totalPurchaseFen, 26100);

  // --- B. 采购报表口径校验 ---
  const lxProc = report.procurement.stores.find(x => x.storeId === 'longxu');
  const wxProc = report.procurement.stores.find(x => x.storeId === 'wanxiu');
  assert.equal(lxProc.totalPurchaseFen, 16500);
  assert.equal(lxProc.paidFen, 4800);
  assert.equal(lxProc.unpaidFen, 6900);
  assert.equal(lxProc.discrepancyFen, 4800);
  assert.equal(lxProc.offsetConfirmedFen, 4800);
  assert.equal(lxProc.netPayableFen, 11700);
  assert.equal(wxProc.totalPurchaseFen, 19200);
  assert.equal(wxProc.paidFen, 19200);
  assert.equal(wxProc.unpaidFen, 0);
  assert.equal(wxProc.discrepancyFen, 9600);
  assert.equal(wxProc.reshippedDiscrepancyFen, 9600);
  assert.equal(report.procurement.totals.totalPurchaseFen, 35700);
  assert.equal(report.procurement.totals.paidFen, 24000);
  assert.equal(report.procurement.totals.unpaidFen, 6900);
  assert.equal(report.procurement.totals.discrepancyFen, 14400);
  assert.equal(report.procurement.totals.netPayableFen, 30900);

  // --- C. 库存报表口径校验（含未付款占用与低库存清单） ---
  const lxRice = report.inventory.items.find(i => i.storeId === 'longxu' && i.itemType === 'rice');
  const wxRice = report.inventory.items.find(i => i.storeId === 'wanxiu' && i.itemType === 'rice');
  // 龙圩初始 1500g - lx1(600g) - lx2(200g) = 700g 账面，lxPending 占用 300g -> 可用 400g <= 阈值 600g -> 低库存！
  assert.equal(lxRice.stockQty, 700);
  assert.equal(lxRice.heldQty, 300);
  assert.equal(lxRice.availableQty, 400);
  assert.equal(lxRice.lowStock, true);
  assert.equal(lxRice.deficitQty, 200);
  // 万秀初始 1000g - 4*200g = 200g 账面，占用 0 -> 可用 200g <= 阈值 600g -> 低库存！
  assert.equal(wxRice.stockQty, 200);
  assert.equal(wxRice.availableQty, 200);
  assert.equal(wxRice.lowStock, true);
  assert.ok(report.inventory.lowStockItems.some(x => x.storeId === 'longxu' && x.itemType === 'rice'));
  assert.ok(report.inventory.lowStockItems.some(x => x.storeId === 'wanxiu' && x.itemType === 'rice'));
  assert.equal(report.inventory.summary.affectedStoreCount, 2);

  // --- D. 门店对比三维度排行校验 ---
  // 营收排行：龙圩 7800 > 万秀 4900 -> 龙圩 #1，万秀 #2
  // 单量排行：万秀 4单 > 龙圩 2单 -> 万秀 #1，龙圩 #2
  // 客单价排行：龙圩 3900 > 万秀 1600 -> 龙圩 #1，万秀 #2
  assert.equal(report.comparison.rankings.byRevenue[0].storeId, 'longxu');
  assert.equal(report.comparison.rankings.byRevenue[1].storeId, 'wanxiu');
  assert.equal(report.comparison.rankings.byOrderCount[0].storeId, 'wanxiu');
  assert.equal(report.comparison.rankings.byOrderCount[1].storeId, 'longxu');
  assert.equal(report.comparison.rankings.byAvgOrder[0].storeId, 'longxu');
  assert.equal(report.comparison.rankings.byAvgOrder[1].storeId, 'wanxiu');

  const compLx = report.comparison.stores.find(x => x.storeId === 'longxu');
  const compWx = report.comparison.stores.find(x => x.storeId === 'wanxiu');
  assert.equal(compLx.revenueRank, 1);
  assert.equal(compLx.orderCountRank, 2);
  assert.equal(compLx.avgOrderRank, 1);
  assert.equal(compWx.revenueRank, 2);
  assert.equal(compWx.orderCountRank, 1);
  assert.equal(compWx.avgOrderRank, 2);

  // 所有金额字段均为安全整数分
  for (const num of [
    report.sales.totals.salesFen, report.sales.totals.refundsFen, report.sales.totals.netSalesFen, report.sales.totals.avgOrderFen,
    report.procurement.totals.totalPurchaseFen, report.procurement.totals.paidFen, report.procurement.totals.unpaidFen,
    report.procurement.totals.discrepancyFen, report.procurement.totals.netPayableFen,
    compLx.revenueShareBp, compWx.revenueShareBp,
  ]) {
    assert.ok(Number.isSafeInteger(num), '报表数值必须为安全整数: ' + num);
  }
  assert.equal(formatFenYuan(12700), '127.00');
  assert.equal(formatFenYuan(-1500), '-15.00');
  assert.equal(formatFenYuan(5), '0.05');
});

test('v0.5 CSV 导出内容校验：BOM、模拟标记行、人民币元表头、金额精度、无裸¥、防公式注入', () => {
  const s = emptyState();
  const at = new Date('2026-12-16T04:00:00Z');
  const o = createOrder(s, {
    storeId: 'longxu', clientId: 'csv-cli-001', requestId: 'csv-req-001',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  }, at);
  reserveRetail(s, o, at);
  consumeRetail(s, o, at);
  payOrder(s, o, at);

  const po = placeSupplyOrder(s, 'longxu', { requestId: 'csv-po-001', items: [{ productId: 'rice-pho', qty: 2 }] }, at);
  supplyApproval(s, po.id, { action: 'approve' }, at);

  for (const type of REPORT_CSV_TYPES) {
    const out = exportReportCsv(s, type, {}, at);
    assert.equal(out.contentType, 'text/csv; charset=utf-8');
    assert.match(out.filename, /^xunwei-sim-[a-z_]+-2026-12-16\.csv$/);
    assert.ok(out.csv.startsWith('\uFEFF'), type + ' CSV 应含 UTF-8 BOM');
    assert.doesNotMatch(out.csv, /[¥￥]/, type + ' CSV 不得出现裸 ¥/￥');

    const rows = parseCsv(out.csv);
    assert.ok(rows.length >= 2, type + ' CSV 至少包含模拟标记行与表头行');
    // 第一行：模拟标记行
    assert.equal(rows[0][0], '模拟/演示标记');
    assert.match(rows[0].join(','), /模拟\/演示/);
    assert.match(rows[0].join(','), /人民币 RMB（元）/);
    // 第二行：表头
    const headerLine = rows[1].join(',');
    if (['sales', 'sales_daily', 'sales_store', 'procurement', 'comparison'].includes(type)) {
      assert.match(headerLine, /人民币元/, type + ' 财务报表表头应标明人民币元');
    }
  }

  // 逐字段核对 sales_daily CSV
  const dailyRows = parseCsv(exportReportCsv(s, 'sales_daily', {}, at).csv);
  assert.deepEqual(dailyRows[1], [
    '营业日期', '付款订单数', '退款单数',
    '营业额（人民币元）', '退款金额（人民币元）', '净营业额（人民币元）', '客单价（人民币元）',
  ]);
  assert.deepEqual(dailyRows[2], ['2026-12-16', '1', '0', '23.00', '0.00', '23.00', '23.00']);
  assert.deepEqual(dailyRows[3], ['合计', '1', '0', '23.00', '0.00', '23.00', '23.00']);

  // 逐字段核对 procurement CSV
  const procRows = parseCsv(exportReportCsv(s, 'procurement', {}, at).csv);
  assert.equal(procRows[1][5], '采购总额（人民币元）');
  const lxRow = procRows.find(r => r[0] === 'longxu');
  assert.ok(lxRow);
  assert.equal(lxRow[5], '96.00'); // 采购总额
  assert.equal(lxRow[6], '0.00');  // 已付净额
  assert.equal(lxRow[7], '96.00'); // 待付金额

  // 逐字段核对 comparison CSV
  const cmpRows = parseCsv(exportReportCsv(s, 'comparison', {}, at).csv);
  assert.equal(cmpRows[1][0], '营收排行');
  assert.equal(cmpRows[1][1], '单量排行');
  assert.equal(cmpRows[1][2], '客单价排行');
  assert.equal(cmpRows[2][3], 'longxu');
  assert.equal(cmpRows[2][10], '23.00');
  assert.equal(cmpRows[2][12], '100.00%');

  // 公式注入防护：若门店名称以 = 开头，CSV 自动转义前缀单引号
  const evilCatalog = {
    version: '1.0.0',
    stores: [{ id: 'longxu', name: '=CMD()恶意门店', address: '测试', kind: '加盟店' }],
    products: [],
    supplies: [],
    inventory: { rice: { unit: '克', caseGrams: 10000, lowStockThreshold: 600, sizeUsage: { regular: 200 }, initialStock: { longxu: 1000 } }, ingredients: [], toppingRecipes: {}, productRecipes: {} },
  };
  const evilCsv = exportReportCsv(s, 'sales_store', {}, at, evilCatalog).csv;
  const evilRows = parseCsv(evilCsv);
  assert.equal(evilRows[2][1], "'=CMD()恶意门店");

  // 非法导出类型拒绝 400
  assert.throws(() => exportReportCsv(s, 'unknown_type', {}, at), err => err.status === 400);
});

test('v0.5 经营报表与 CSV 越权拒绝：仅已登录总部可查/导出，无令牌/伪造/旧头/门店/配送/URL传token/过期/登出全部返回403', async t => {
  const { call, login, advanceMs } = await startDemo(t, {
    initial: '2026-12-16T04:00:00Z',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', SESSION_TTL_SECONDS: '3600' },
  });
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const wx = await login('store', 'wanxiu');
  const courier = await login('logistics');

  // 非总部身份全部被服务端 403 拒绝（含报表查询与所有 CSV 导出）
  const forbiddenHeaders = [
    {},
    { authorization: 'Bearer forged-token-123' },
    { 'x-demo-role': 'hq' },
    { 'x-demo-role': 'store', 'x-demo-store': 'longxu' },
    lx.headers,
    wx.headers,
    courier.headers,
  ];
  for (const h of forbiddenHeaders) {
    assert.equal((await call('/api/hq/reports', undefined, h)).status, 403);
    assert.equal((await call('/api/hq/reports?storeId=longxu', undefined, h)).status, 403);
    for (const type of REPORT_CSV_TYPES) {
      const exp = await call('/api/hq/reports/export?type=' + type, undefined, h);
      assert.equal(exp.status, 403, '越权导出应返回 403: ' + type);
    }
  }

  // URL 查询参数夹带总部令牌不得放行（仅信任请求头会话令牌）
  assert.equal((await call('/api/hq/reports?token=' + hq.token)).status, 403);
  assert.equal((await call('/api/hq/reports/export?type=sales&token=' + hq.token)).status, 403);

  // 总部有效登录可正常查询报表并导出全部类型 CSV
  const okReport = await call('/api/hq/reports', undefined, hq.headers);
  assert.equal(okReport.status, 200);
  assert.equal(okReport.data.mode, 'simulation');
  assert.equal(okReport.data.currency, 'CNY');
  assert.ok(okReport.data.sales && okReport.data.procurement && okReport.data.inventory && okReport.data.comparison);

  for (const type of REPORT_CSV_TYPES) {
    const okCsv = await call('/api/hq/reports/export?type=' + type, undefined, hq.headers);
    assert.equal(okCsv.status, 200);
    assert.match(okCsv.headers.get('content-type') || '', /^text\/csv; charset=utf-8/i);
    assert.match(okCsv.headers.get('content-disposition') || '', /attachment; filename="xunwei-sim-/);
    assert.equal(okCsv.raw[0], 0xef);
    assert.equal(okCsv.raw[1], 0xbb);
    assert.equal(okCsv.raw[2], 0xbf);
    assert.ok(okCsv.text.startsWith('\uFEFF'));
    assert.match(okCsv.text, /模拟\/演示标记/);
    assert.doesNotMatch(okCsv.text, /[¥￥]/);
  }

  // 参数校验错误：非法导出类型 400、开始晚于结束 400、非法日期 400、未知门店 404
  assert.equal((await call('/api/hq/reports/export?type=bad', undefined, hq.headers)).status, 400);
  assert.equal((await call('/api/hq/reports/export', undefined, hq.headers)).status, 400);
  assert.equal((await call('/api/hq/reports?startDate=2026-12-20&endDate=2026-12-10', undefined, hq.headers)).status, 400);
  assert.equal((await call('/api/hq/reports?startDate=not-a-date', undefined, hq.headers)).status, 400);
  assert.equal((await call('/api/hq/reports?storeId=nonexistent', undefined, hq.headers)).status, 404);

  // 登出后原令牌立即拒绝导出（403）
  const hq2 = await login('hq');
  assert.equal((await call('/api/auth/logout', {}, hq2.headers)).status, 200);
  assert.equal((await call('/api/hq/reports', undefined, hq2.headers)).status, 403);
  assert.equal((await call('/api/hq/reports/export?type=sales', undefined, hq2.headers)).status, 403);

  // 会话过期后原令牌立即拒绝导出（403）
  advanceMs(3601 * 1000);
  assert.equal((await call('/api/hq/reports', undefined, hq.headers)).status, 403);
  assert.equal((await call('/api/hq/reports/export?type=comparison', undefined, hq.headers)).status, 403);
});

test('v0.5 总部电脑版「10 经营报表」接真数据渲染、筛选排序、CSV 导出交互与三端隔离', async t => {
  const { origin, call, login } = await startDemo(t);
  const hqAuth = await login('hq');
  const lxAuth = await login('store', 'longxu');

  // 构造当日真数据：龙圩一笔新零售付款（23.00元）+ 一笔批准采购单（96.00元待付）
  const { data: order } = await call('/api/orders', {
    storeId: 'longxu', clientId: 'ui-rep-cli-01', requestId: 'ui-rep-ord-01',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal((await call('/api/orders/' + order.id + '/pay', { clientId: 'ui-rep-cli-01' })).status, 200);
  const { data: po } = await call('/api/procurement', {
    requestId: 'ui-rep-po-01', items: [{ productId: 'rice-pho', qty: 2 }],
  }, lxAuth.headers);
  assert.equal((await call('/api/supply/orders/' + po.id + '/approval', { action: 'approve' }, hqAuth.headers)).status, 200);

  const [commonJs, hqJs, storeJs, appJs] = await Promise.all([
    fetch(origin + '/common.js').then(r => r.text()),
    fetch(origin + '/hq.js').then(r => r.text()),
    fetch(origin + '/store.js').then(r => r.text()),
    fetch(origin + '/app.js').then(r => r.text()),
  ]);

  // 顾客端与门店端源码不含总部报表导出接口（保持三端隔离）
  assert.doesNotMatch(storeJs, /\/hq\/reports/);
  assert.doesNotMatch(appJs, /\/hq\/reports/);

  // 总部电脑版登录并进入「10 经营报表」
  const env = makePortalEnv(origin);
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
  const token = JSON.parse(env.sessionStorage.getItem('hfHqSession')).token;

  env.fetchLog.length = 0;
  await env.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { nav: 'reports' } }) } });
  let html = env.screen.innerHTML;

  // 1) 确认已接真数据（非原型）且携带总部会话令牌请求 /api/hq/reports
  const repCall = env.fetchLog.find(x => x.path.startsWith('/api/hq/reports'));
  assert.ok(repCall, '经营报表应请求 /api/hq/reports');
  assert.equal(repCall.auth, 'Bearer ' + token);
  assert.match(html, /data-module="reports" data-data="live"/);
  assert.doesNotMatch(html, /data-proto="1"|界面原型 · 未接真实数据/);
  assert.match(html, /模拟\/演示/);
  assert.match(html, /人民币 RMB/);
  assert.doesNotMatch(html, /[¥￥]/);

  // 2) 四大真数据报表表格均渲染且金额口径正确
  assert.match(html, /data-table="report-sales-daily"/);
  assert.match(html, /data-table="report-sales-store"/);
  assert.match(html, /data-table="report-procurement"/);
  assert.match(html, /data-table="report-inventory"/);
  assert.match(html, /data-table="report-comparison"/);
  // 龙圩种子(40.00元) + 当日新单(23.00元) = 63.00元；采购待付 96.00元
  assert.match(html, /63\.00元/);
  assert.match(html, /96\.00元/);
  assert.match(html, /工厂鲜切河粉/);

  // 3) 切换门店对比排序维度 & 按门店筛选
  await env.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { compareSort: 'avgOrder' } }) } });
  assert.match(env.screen.innerHTML, /class="on" data-compare-sort="avgOrder"/);

  env.fetchLog.length = 0;
  await env.handlers.change[0]({ target: { id: 'report-store-filter', value: 'longxu' } });
  assert.ok(env.fetchLog.some(x => x.path.includes('/api/hq/reports?storeId=longxu')));

  // 4) 点击 CSV 导出按钮：携带总部令牌调用 /api/hq/reports/export 并触发下载
  env.fetchLog.length = 0;
  env.downloads.length = 0;
  await env.handlers.click[0]({ target: { closest: () => ({ type: 'button', dataset: { exportCsv: 'sales_daily' } }) } });
  const exportCall = env.fetchLog.find(x => x.path.startsWith('/api/hq/reports/export'));
  assert.ok(exportCall, '点击导出按钮应调用 /api/hq/reports/export');
  assert.equal(exportCall.auth, 'Bearer ' + token);
  assert.match(exportCall.path, /type=sales_daily/);
  assert.match(exportCall.path, /storeId=longxu/);
  assert.equal(env.downloads.length, 1);
  assert.match(env.downloads[0].download, /^xunwei-sim-sales_daily-2026-12-16\.csv$/);
  assert.match(env.message.textContent, /已导出 CSV 报表/);
});
