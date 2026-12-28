import { catalog as defaultCatalog, BUILTIN_CATALOG } from './catalog.mjs';
import {
  bizDate,
  checkDate,
  storeById,
  requireThat,
  safeAdd,
  safeSub,
  safeSum,
} from './model.mjs';
import { supplyPayables } from './supply.mjs';
import { inventoryView } from './inventory.mjs';

const TIMEZONE = 'Asia/Shanghai';

export const REPORT_CSV_TYPES = Object.freeze([
  'sales',
  'sales_daily',
  'sales_store',
  'procurement',
  'inventory',
  'low_stock',
  'comparison',
]);

const REPORT_TYPE_LABELS = Object.freeze({
  sales: '销售报表（按日/门店明细）',
  sales_daily: '销售报表（按日汇总）',
  sales_store: '销售报表（按门店汇总）',
  procurement: '采购报表（按门店应付及差异）',
  inventory: '库存报表（原料库存明细）',
  low_stock: '库存报表（低库存预警清单）',
  comparison: '门店对比（营收/单量/客单价排行）',
});

export function formatFenYuan(fen) {
  requireThat(Number.isSafeInteger(fen), '金额必须为安全整数分', 400);
  const sign = fen < 0 ? '-' : '';
  const abs = Math.abs(fen);
  return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
}

function formatBpPercent(bp) {
  requireThat(Number.isSafeInteger(bp), '占比基点必须为安全整数', 400);
  const sign = bp < 0 ? '-' : '';
  const abs = Math.abs(bp);
  return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0') + '%';
}

function cnDateTime(date) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

function normalizeFilters(options = {}, catalog = defaultCatalog) {
  const startRaw = typeof options.startDate === 'string' ? options.startDate.trim() : '';
  const endRaw = typeof options.endDate === 'string' ? options.endDate.trim() : '';
  const storeRaw = typeof options.storeId === 'string' ? options.storeId.trim() : '';

  const startDate = startRaw ? checkDate(startRaw) : null;
  const endDate = endRaw ? checkDate(endRaw) : null;
  if (startDate && endDate) {
    requireThat(startDate <= endDate, '开始日期不能晚于结束日期', 400);
  }
  const store = storeRaw ? storeById(storeRaw, catalog) : null;
  return { startDate, endDate, storeId: store ? store.id : null };
}

function inDateRange(dateStr, startDate, endDate) {
  if (!dateStr) return false;
  if (startDate && dateStr < startDate) return false;
  if (endDate && dateStr > endDate) return false;
  return true;
}

function calcAvgOrderFen(salesFen, orderCount) {
  requireThat(Number.isSafeInteger(salesFen) && salesFen >= 0, '营业额必须为安全非负整数分', 400);
  requireThat(Number.isSafeInteger(orderCount) && orderCount >= 0, '订单数必须为安全非负整数', 400);
  if (orderCount === 0) return 0;
  return Math.round(salesFen / orderCount);
}

function aggregateLedgerEntries(entries) {
  let orderCount = 0;
  let refundCount = 0;
  let salesFen = 0;
  let refundsFen = 0;
  for (const row of entries) {
    if (row.type === 'sale') {
      requireThat(Number.isSafeInteger(row.amountFen) && row.amountFen >= 0, '收款账本金额无效', 400);
      orderCount = safeAdd(orderCount, 1, '付款订单数');
      salesFen = safeAdd(salesFen, row.amountFen, '营业额汇总');
    } else if (row.type === 'refund') {
      requireThat(Number.isSafeInteger(row.amountFen) && row.amountFen <= 0, '退款账本金额无效', 400);
      refundCount = safeAdd(refundCount, 1, '退款订单数');
      refundsFen = safeAdd(refundsFen, safeSub(0, row.amountFen, '退款金额'), '退款总额汇总');
    }
  }
  const netSalesFen = safeSub(salesFen, refundsFen, '净营业额');
  const avgOrderFen = calcAvgOrderFen(salesFen, orderCount);
  return { orderCount, refundCount, salesFen, refundsFen, netSalesFen, avgOrderFen };
}

export function buildSalesReport(state, filters = {}, catalog = defaultCatalog) {
  const { startDate, endDate, storeId } = normalizeFilters(filters, catalog);
  const targetStores = storeId ? [storeById(storeId, catalog)] : catalog.stores;
  const targetStoreIds = new Set(targetStores.map(s => s.id));
  const storeMap = new Map(catalog.stores.map(s => [s.id, s]));

  const scopedLedger = (state.ledger || []).filter(
    row => targetStoreIds.has(row.storeId) && inDateRange(row.businessDate, startDate, endDate)
  );

  // 按日汇总
  const byDateMap = new Map();
  for (const row of scopedLedger) {
    if (!byDateMap.has(row.businessDate)) byDateMap.set(row.businessDate, []);
    byDateMap.get(row.businessDate).push(row);
  }
  const sortedDates = [...byDateMap.keys()].sort();
  const byDate = sortedDates.map(date => ({
    date,
    ...aggregateLedgerEntries(byDateMap.get(date)),
  }));

  // 按门店汇总
  const byStore = targetStores.map(store => {
    const storeRows = scopedLedger.filter(r => r.storeId === store.id);
    return {
      storeId: store.id,
      storeName: store.name,
      storeKind: store.kind || '',
      ...aggregateLedgerEntries(storeRows),
    };
  });

  // 按日×门店明细
  const byDateStore = [];
  for (const date of sortedDates) {
    const dayRows = byDateMap.get(date);
    for (const store of targetStores) {
      const pairRows = dayRows.filter(r => r.storeId === store.id);
      if (!pairRows.length) continue;
      byDateStore.push({
        date,
        storeId: store.id,
        storeName: storeMap.get(store.id)?.name || store.id,
        storeKind: storeMap.get(store.id)?.kind || '',
        ...aggregateLedgerEntries(pairRows),
      });
    }
  }

  const totals = aggregateLedgerEntries(scopedLedger);

  return {
    currency: 'CNY',
    avgOrderFormula: 'round(salesFen / orderCount)',
    byDate,
    byStore,
    byDateStore,
    totals,
  };
}

export function buildProcurementReport(state, filters = {}, now = new Date(), catalog = defaultCatalog) {
  const { startDate, endDate, storeId } = normalizeFilters(filters, catalog);
  const filteredProcurement = (state.procurement || []).filter(
    o => inDateRange(o.businessDate, startDate, endDate)
  );
  const scopedState = { ...state, procurement: filteredProcurement };
  return supplyPayables(scopedState, storeId, now, catalog);
}

export function buildInventoryReport(state, filters = {}, now = new Date(), catalog = defaultCatalog) {
  const { storeId } = normalizeFilters(filters, catalog);
  const targetStores = storeId ? [storeById(storeId, catalog)] : catalog.stores;
  const invCfg = catalog?.inventory ?? defaultCatalog.inventory ?? BUILTIN_CATALOG.inventory;
  const riceUnit = invCfg?.rice?.unit || '克';

  const stores = targetStores.map(store => {
    const inv = inventoryView(state, store.id, now, catalog);
    return {
      ...inv,
      storeKind: store.kind || '',
    };
  });

  const items = [];
  for (const inv of stores) {
    const riceSoldOut = inv.availableRiceGrams <= 0;
    items.push({
      storeId: inv.storeId,
      storeName: inv.storeName,
      itemType: 'rice',
      itemId: 'rice-pho',
      name: '工厂鲜切河粉',
      unit: riceUnit,
      stockQty: inv.riceGrams,
      heldQty: inv.heldRiceGrams,
      availableQty: inv.availableRiceGrams,
      lowStockThreshold: inv.riceLowStockThreshold,
      deficitQty: Math.max(0, safeSub(inv.riceLowStockThreshold, inv.availableRiceGrams, '河粉低库存缺口')),
      lowStock: inv.riceLowStock,
      soldOut: riceSoldOut,
      status: riceSoldOut ? 'sold_out' : (inv.riceLowStock ? 'low_stock' : 'normal'),
    });
    for (const ing of inv.ingredients) {
      items.push({
        storeId: inv.storeId,
        storeName: inv.storeName,
        itemType: 'ingredient',
        itemId: ing.ingredientId,
        name: ing.name,
        unit: ing.unit,
        stockQty: ing.stockQty,
        heldQty: ing.heldQty,
        availableQty: ing.availableQty,
        lowStockThreshold: ing.lowStockThreshold,
        deficitQty: Math.max(0, safeSub(ing.lowStockThreshold, ing.availableQty, '原料低库存缺口')),
        lowStock: ing.lowStock,
        soldOut: ing.soldOut,
        status: ing.soldOut ? 'sold_out' : (ing.lowStock ? 'low_stock' : 'normal'),
      });
    }
  }

  const lowStockItems = stores.flatMap(inv => inv.lowStockItems);
  const summary = {
    asOf: now.toISOString(),
    businessDate: bizDate(now),
    storeCount: stores.length,
    totalRiceGrams: safeSum(stores.map(x => x.riceGrams), '全门店河粉账面库存'),
    totalHeldRiceGrams: safeSum(stores.map(x => x.heldRiceGrams), '全门店河粉占用库存'),
    totalAvailableRiceGrams: safeSum(stores.map(x => x.availableRiceGrams), '全门店河粉可用库存'),
    lowStockCount: lowStockItems.length,
    soldOutCount: lowStockItems.filter(x => x.soldOut).length,
    affectedStoreCount: stores.filter(x => x.lowStockCount > 0).length,
  };

  return { summary, stores, items, lowStockItems };
}

export function buildStoreComparison(state, filters = {}, catalog = defaultCatalog) {
  const { startDate, endDate } = normalizeFilters(filters, catalog);
  // 门店对比始终横向比较全连锁门店（仅按日期区间筛选）
  const salesAll = buildSalesReport(state, { startDate, endDate }, catalog);
  const baseRows = salesAll.byStore.map(r => ({ ...r }));

  const totalPositiveNetFen = safeSum(
    baseRows.map(r => Math.max(0, r.netSalesFen)),
    '正净营收汇总'
  );
  for (const row of baseRows) {
    row.revenueShareBp = row.netSalesFen > 0 && totalPositiveNetFen > 0
      ? Math.round((row.netSalesFen * 10000) / totalPositiveNetFen)
      : 0;
  }

  const cmpRevenue = (a, b) => (
    b.netSalesFen - a.netSalesFen
    || b.salesFen - a.salesFen
    || b.orderCount - a.orderCount
    || a.storeId.localeCompare(b.storeId)
  );
  const cmpOrders = (a, b) => (
    b.orderCount - a.orderCount
    || b.netSalesFen - a.netSalesFen
    || b.salesFen - a.salesFen
    || a.storeId.localeCompare(b.storeId)
  );
  const cmpAvgOrder = (a, b) => (
    b.avgOrderFen - a.avgOrderFen
    || b.netSalesFen - a.netSalesFen
    || b.orderCount - a.orderCount
    || a.storeId.localeCompare(b.storeId)
  );

  const byRevenueSorted = [...baseRows].sort(cmpRevenue);
  const byOrderSorted = [...baseRows].sort(cmpOrders);
  const byAvgSorted = [...baseRows].sort(cmpAvgOrder);

  byRevenueSorted.forEach((r, idx) => { r.revenueRank = idx + 1; });
  byOrderSorted.forEach((r, idx) => { r.orderCountRank = idx + 1; });
  byAvgSorted.forEach((r, idx) => { r.avgOrderRank = idx + 1; });

  return {
    currency: 'CNY',
    scope: 'all_stores',
    stores: byRevenueSorted.map(r => ({ ...r })),
    rankings: {
      byRevenue: byRevenueSorted.map(r => ({ ...r })),
      byOrderCount: byOrderSorted.map(r => ({ ...r })),
      byAvgOrder: byAvgSorted.map(r => ({ ...r })),
    },
    totals: {
      storeCount: baseRows.length,
      ...salesAll.totals,
    },
  };
}

export function buildReportsView(state, options = {}, now = new Date(), catalog = defaultCatalog) {
  const filters = normalizeFilters(options, catalog);
  const sales = buildSalesReport(state, filters, catalog);
  const procurement = buildProcurementReport(state, filters, now, catalog);
  const inventory = buildInventoryReport(state, filters, now, catalog);
  const comparison = buildStoreComparison(state, filters, catalog);

  return {
    mode: 'simulation',
    currency: 'CNY',
    generatedAt: now.toISOString(),
    businessDate: bizDate(now),
    configVersion: catalog.version,
    stores: catalog.stores,
    filters,
    sales,
    procurement,
    inventory,
    comparison,
  };
}

function csvCell(value, { numeric = false } = {}) {
  let text = value === null || value === undefined ? '' : String(value);
  if (!numeric && /^[=+\-@\t\r]/.test(text)) {
    text = "'" + text;
  }
  if (/[",\r\n]/.test(text)) {
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return text;
}

function csvRow(cells) {
  return cells.map(cell => {
    if (cell && typeof cell === 'object' && 'v' in cell) {
      return csvCell(cell.v, { numeric: Boolean(cell.numeric) });
    }
    return csvCell(cell);
  }).join(',');
}

const numCell = v => ({ v, numeric: true });

function stockStatusText(status) {
  if (status === 'sold_out') return '已售罄';
  if (status === 'low_stock') return '低库存预警';
  return '正常';
}

function itemTypeText(itemType) {
  return itemType === 'rice' ? '主料（河粉）' : '配菜/配方原料';
}

export function exportReportCsv(state, type, options = {}, now = new Date(), catalog = defaultCatalog) {
  const reportType = typeof type === 'string' ? type.trim() : '';
  requireThat(REPORT_CSV_TYPES.includes(reportType), '不支持的报表导出类型', 400);

  const report = buildReportsView(state, options, now, catalog);
  const { startDate, endDate, storeId } = report.filters;
  const storeLabel = storeId
    ? (catalog.stores.find(s => s.id === storeId)?.name || storeId)
    : '全部门店';
  const rangeLabel = (startDate || endDate)
    ? ((startDate || '最早') + ' 至 ' + (endDate || '最新'))
    : '全部营业日';

  const simBannerRow = [
    '模拟/演示标记',
    '本报表为本地模拟/演示环境导出，不代表真实营收或资金划拨',
    '报表：' + REPORT_TYPE_LABELS[reportType],
    '币种：人民币 RMB（元）',
    '门店范围：' + (reportType === 'comparison' ? '全部门店（横向对比）' : storeLabel),
    '日期范围：' + (['inventory', 'low_stock'].includes(reportType) ? '实时库存快照（' + report.businessDate + '）' : rangeLabel),
    '导出时间（北京时间）：' + cnDateTime(now),
  ];

  let headers = [];
  let rows = [];

  if (reportType === 'sales') {
    headers = [
      '营业日期', '门店编号', '门店名称', '付款订单数', '退款单数',
      '营业额（人民币元）', '退款金额（人民币元）', '净营业额（人民币元）', '客单价（人民币元）',
    ];
    rows = report.sales.byDateStore.map(r => [
      r.date,
      r.storeId,
      r.storeName,
      numCell(r.orderCount),
      numCell(r.refundCount),
      numCell(formatFenYuan(r.salesFen)),
      numCell(formatFenYuan(r.refundsFen)),
      numCell(formatFenYuan(r.netSalesFen)),
      numCell(formatFenYuan(r.avgOrderFen)),
    ]);
    const t = report.sales.totals;
    rows.push([
      '合计',
      'ALL',
      storeLabel,
      numCell(t.orderCount),
      numCell(t.refundCount),
      numCell(formatFenYuan(t.salesFen)),
      numCell(formatFenYuan(t.refundsFen)),
      numCell(formatFenYuan(t.netSalesFen)),
      numCell(formatFenYuan(t.avgOrderFen)),
    ]);
  } else if (reportType === 'sales_daily') {
    headers = [
      '营业日期', '付款订单数', '退款单数',
      '营业额（人民币元）', '退款金额（人民币元）', '净营业额（人民币元）', '客单价（人民币元）',
    ];
    rows = report.sales.byDate.map(r => [
      r.date,
      numCell(r.orderCount),
      numCell(r.refundCount),
      numCell(formatFenYuan(r.salesFen)),
      numCell(formatFenYuan(r.refundsFen)),
      numCell(formatFenYuan(r.netSalesFen)),
      numCell(formatFenYuan(r.avgOrderFen)),
    ]);
    const t = report.sales.totals;
    rows.push([
      '合计',
      numCell(t.orderCount),
      numCell(t.refundCount),
      numCell(formatFenYuan(t.salesFen)),
      numCell(formatFenYuan(t.refundsFen)),
      numCell(formatFenYuan(t.netSalesFen)),
      numCell(formatFenYuan(t.avgOrderFen)),
    ]);
  } else if (reportType === 'sales_store') {
    headers = [
      '门店编号', '门店名称', '门店类型', '付款订单数', '退款单数',
      '营业额（人民币元）', '退款金额（人民币元）', '净营业额（人民币元）', '客单价（人民币元）',
    ];
    rows = report.sales.byStore.map(r => [
      r.storeId,
      r.storeName,
      r.storeKind,
      numCell(r.orderCount),
      numCell(r.refundCount),
      numCell(formatFenYuan(r.salesFen)),
      numCell(formatFenYuan(r.refundsFen)),
      numCell(formatFenYuan(r.netSalesFen)),
      numCell(formatFenYuan(r.avgOrderFen)),
    ]);
    const t = report.sales.totals;
    rows.push([
      'ALL',
      '合计',
      '',
      numCell(t.orderCount),
      numCell(t.refundCount),
      numCell(formatFenYuan(t.salesFen)),
      numCell(formatFenYuan(t.refundsFen)),
      numCell(formatFenYuan(t.netSalesFen)),
      numCell(formatFenYuan(t.avgOrderFen)),
    ]);
  } else if (reportType === 'procurement') {
    headers = [
      '门店编号', '门店名称', '门店类型', '有效采购单数', '待审批单数',
      '采购总额（人民币元）', '已付净额（人民币元）', '待付金额（人民币元）',
      '差异总额（人民币元）', '待处理（人民币元）', '已确认冲销（人民币元）',
      '已补发待签收（人民币元）', '补发已签收（人民币元）', '核实闭环（不冲销）（人民币元）',
      '净应付（人民币元）',
    ];
    rows = report.procurement.stores.map(r => [
      r.storeId,
      r.storeName,
      r.storeKind,
      numCell(r.approvedOrderCount),
      numCell(r.pendingApprovalCount),
      numCell(formatFenYuan(r.totalPurchaseFen)),
      numCell(formatFenYuan(r.paidFen)),
      numCell(formatFenYuan(r.unpaidFen)),
      numCell(formatFenYuan(r.discrepancyFen)),
      numCell(formatFenYuan(r.pendingDiscrepancyFen)),
      numCell(formatFenYuan(r.offsetConfirmedFen)),
      numCell(formatFenYuan(r.reshipPendingFen)),
      numCell(formatFenYuan(r.reshipReceivedFen)),
      numCell(formatFenYuan(r.closedNoOffsetDiscrepancyFen)),
      numCell(formatFenYuan(r.netPayableFen)),
    ]);
    const t = report.procurement.totals;
    rows.push([
      'ALL',
      '全门店合计',
      '',
      numCell(t.approvedOrderCount),
      numCell(t.pendingApprovalCount),
      numCell(formatFenYuan(t.totalPurchaseFen)),
      numCell(formatFenYuan(t.paidFen)),
      numCell(formatFenYuan(t.unpaidFen)),
      numCell(formatFenYuan(t.discrepancyFen)),
      numCell(formatFenYuan(t.pendingDiscrepancyFen)),
      numCell(formatFenYuan(t.offsetConfirmedFen)),
      numCell(formatFenYuan(t.reshipPendingFen)),
      numCell(formatFenYuan(t.reshipReceivedFen)),
      numCell(formatFenYuan(t.closedNoOffsetDiscrepancyFen)),
      numCell(formatFenYuan(t.netPayableFen)),
    ]);
  } else if (reportType === 'inventory') {
    headers = [
      '门店编号', '门店名称', '原料类型', '原料名称', '计量单位',
      '账面库存', '待付款占用', '当前可用', '安全阈值', '低库存缺口', '库存状态',
    ];
    rows = report.inventory.items.map(item => [
      item.storeId,
      item.storeName,
      itemTypeText(item.itemType),
      item.name,
      item.unit,
      numCell(item.stockQty),
      numCell(item.heldQty),
      numCell(item.availableQty),
      numCell(item.lowStockThreshold),
      numCell(item.deficitQty),
      stockStatusText(item.status),
    ]);
  } else if (reportType === 'low_stock') {
    headers = [
      '门店编号', '门店名称', '原料类型', '原料名称', '计量单位',
      '账面库存', '待付款占用', '当前可用', '安全阈值', '低库存缺口', '预警级别',
    ];
    rows = report.inventory.lowStockItems.map(item => [
      item.storeId,
      item.storeName,
      itemTypeText(item.itemType),
      item.name,
      item.unit,
      numCell(item.stockQty),
      numCell(item.heldQty),
      numCell(item.availableQty),
      numCell(item.lowStockThreshold),
      numCell(item.deficitQty),
      item.soldOut ? '已售罄' : '低库存预警',
    ]);
  } else if (reportType === 'comparison') {
    headers = [
      '营收排行', '单量排行', '客单价排行', '门店编号', '门店名称', '门店类型',
      '付款单量', '退款单数', '营业额（人民币元）', '退款金额（人民币元）',
      '净营收（人民币元）', '客单价（人民币元）', '营收占比',
    ];
    rows = report.comparison.stores.map(r => [
      numCell(r.revenueRank),
      numCell(r.orderCountRank),
      numCell(r.avgOrderRank),
      r.storeId,
      r.storeName,
      r.storeKind,
      numCell(r.orderCount),
      numCell(r.refundCount),
      numCell(formatFenYuan(r.salesFen)),
      numCell(formatFenYuan(r.refundsFen)),
      numCell(formatFenYuan(r.netSalesFen)),
      numCell(formatFenYuan(r.avgOrderFen)),
      formatBpPercent(r.revenueShareBp),
    ]);
    const t = report.comparison.totals;
    rows.push([
      '—',
      '—',
      '—',
      'ALL',
      '全门店合计',
      '',
      numCell(t.orderCount),
      numCell(t.refundCount),
      numCell(formatFenYuan(t.salesFen)),
      numCell(formatFenYuan(t.refundsFen)),
      numCell(formatFenYuan(t.netSalesFen)),
      numCell(formatFenYuan(t.avgOrderFen)),
      t.netSalesFen > 0 ? '100.00%' : '0.00%',
    ]);
  }

  const lines = [csvRow(simBannerRow), csvRow(headers), ...rows.map(csvRow)];
  const csv = '\uFEFF' + lines.join('\r\n') + '\r\n';
  const filename = 'xunwei-sim-' + reportType + '-' + report.businessDate + '.csv';

  return {
    reportType,
    filename,
    contentType: 'text/csv; charset=utf-8',
    csv,
  };
}
