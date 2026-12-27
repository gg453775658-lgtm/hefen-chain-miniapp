'use strict';
// 浔味总部电脑版 v0.5：桌面宽屏管理软件框架（左侧十二模块导航 + 表格 + 下钻）。
// 经营总览 / 门店管理 / 库存供应链 / 采购管理 / 订单管理 / 财务结算 复用现有本地 API 真数据（登录后携带会话令牌）；
// 其余模块为界面原型，页面内以「界面原型 · 未接真实数据」模拟标记明确标注，示例数据不写入任何接口。
(function initHq(root) {
  const {
    fmt, E, O, rowsOf, cDate, cnTime, state, approvalState, discrepancyType, discrepancyState,
    createApi, diagnoseAuthError, safeStorage, section, blank,
    diningLabel, orderCards, formatStockQty, inventoryView, supplyOrders
  } = root.HF;

  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const sessionBar = document.querySelector('#session-bar');
  const storage = safeStorage('sessionStorage');
  const SESSION_KEY = 'hfHqSession';

  // 十二模块（与《浔味总部电脑版连锁管理系统-架构V1》编号一致）
  // data: live = 已接本地 API 真数据；proto = 界面原型（未接真实数据）；mixed = 部分接口 + 部分原型
  const MODULES = [
    { id: 'overview', no: '01', name: '经营总览', data: 'live', api: '/api/hq · /api/supply/overview' },
    { id: 'stores', no: '02', name: '门店管理', data: 'live', api: '/api/hq · /api/supply/overview' },
    { id: 'products', no: '03', name: '商品菜单', data: 'proto' },
    { id: 'inventory', no: '04', name: '库存供应链', data: 'live', api: '/api/supply/overview' },
    { id: 'purchase', no: '05', name: '采购管理', data: 'live', api: '/api/supply/overview' },
    { id: 'orders', no: '06', name: '订单管理', data: 'live', api: '/api/orders' },
    { id: 'finance', no: '07', name: '财务结算', data: 'live', api: '/api/hq · /api/supply/overview' },
    { id: 'members', no: '08', name: '会员营销', data: 'mixed', api: '/api/hq/banner（仅首页宣传横幅）' },
    { id: 'staff', no: '09', name: '员工权限', data: 'proto' },
    { id: 'reports', no: '10', name: '经营报表', data: 'proto' },
    { id: 'settings', no: '11', name: '系统设置', data: 'proto' },
    { id: 'audit', no: '12', name: '审计中心', data: 'proto' }
  ];
  const MODULE_BY_ID = Object.fromEntries(MODULES.map(m => [m.id, m]));
  const SUPPLY_MODULES = new Set(['overview', 'stores', 'inventory', 'purchase', 'finance']);
  const ORDER_MODULES = new Set(['orders']);
  const TERMINAL_SUPPLY = ['received', 'completed', 'cancelled', 'canceled', 'partial', 'partially_received', 'received_with_issue'];

  let session = null;
  try {
    const raw = storage.getItem(SESSION_KEY);
    if (raw) session = JSON.parse(raw);
  } catch { session = null; }

  const api = createApi(() => session?.token || null);

  let stores = [];
  let date = '';
  let selectedStoreId = null;
  let activeModule = 'overview';
  let purchaseFilter = 'all';
  const orderFilter = { storeId: '', status: '', channel: '' };
  let busy = false;
  const intents = Object.create(null);

  const names = id => stores.find(x => x.id === id)?.name || id;
  const kg = grams => E((Number(grams || 0) / 1000).toFixed(2)) + ' kg';
  const sumFen = (xs, f) => xs.reduce((a, x) => a + (Number.isInteger(f(x)) ? f(x) : 0), 0);

  function readHashModule() {
    try {
      const m = String(root.location?.hash || '').replace(/^#\/?/, '');
      return MODULE_BY_ID[m] ? m : null;
    } catch { return null; }
  }
  function writeHashModule(id) {
    try {
      if (root.history?.replaceState && root.location) root.history.replaceState(null, '', id ? '#/' + id : (root.location.pathname || '/hq'));
    } catch {}
  }
  activeModule = readHashModule() || 'overview';

  function saveSession(next) {
    session = next;
    if (next) storage.setItem(SESSION_KEY, JSON.stringify(next));
    else storage.removeItem(SESSION_KEY);
  }

  function clearSensitiveData() {
    saveSession(null);
    stores = [];
    date = '';
    selectedStoreId = null;
    activeModule = 'overview';
    purchaseFilter = 'all';
    orderFilter.storeId = ''; orderFilter.status = ''; orderFilter.channel = '';
    for (const k of Object.keys(intents)) delete intents[k];
    if (screen) screen.innerHTML = '';
    writeHashModule(null);
    renderSessionBar();
  }

  function renderSessionBar() {
    if (!sessionBar) return;
    if (!session) {
      sessionBar.innerHTML = '<span class="small">请先登录总部账号</span>';
      return;
    }
    sessionBar.innerHTML = '<span class="pill pill-ink">总部管理员</span>'
      + '<span class="small">账号：' + E(session.username) + '</span>'
      + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
  }

  function loginView() {
    return '<div class="auth-wrap">'
      + '<form id="hq-login" class="card auth-card stack field-full">'
      + '<div>'
      + '<h1>总部运营登录</h1>'
      + '<p class="soft">登录后进入总部电脑版：查看全部门店账本、执行 T+1 模拟结算与工厂供货调度。</p>'
      + '</div>'
      + '<label>总部账号<input name="username" required autocomplete="username" placeholder="请输入总部账号"></label>'
      + '<label>登录密码<input name="password" type="password" required autocomplete="current-password" placeholder="请输入登录密码"></label>'
      + '<div class="info-box small">总部账号通过环境变量 <code>HQ_USER</code> / <code>HQ_PASS</code> 独立配置（不得与门店、配送共用密码）；未配置时仅在开启 <code>DEMO_MODE=1</code> 的本机演示模式下启用默认账号，详见项目 README。</div>'
      + '<button type="submit" class="primary">登录总部运营端</button>'
      + '</form>'
      + '</div>';
  }

  // ---------- 通用桌面组件 ----------

  function table(heads, rows, empty, attrs = '') {
    if (!rows.length) return blank(empty || '暂无数据。');
    return '<div class="table-wrap"><table class="hq-table"' + attrs + '><thead><tr>'
      + heads.map(x => '<th>' + x + '</th>').join('')
      + '</tr></thead><tbody>'
      + rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('')
      + '</tbody></table></div>';
  }

  const kpi = (label, value, extra = '') => '<div class="card kpi-card"><span class="small">' + label + '</span><div class="kpi-value">' + value + '</div>' + extra + '</div>';

  function dataTag(m) {
    if (m.data === 'live') {
      return '<span class="data-tag" data-source="live">已接本地接口 ' + E(m.api) + ' · 模拟/演示数据</span>';
    }
    if (m.data === 'mixed') {
      return '<span class="data-tag" data-source="live">部分已接本地接口 ' + E(m.api) + '</span>'
        + '<span class="sim-tag proto-tag" data-proto="1">其余为界面原型 · 未接真实数据</span>';
    }
    return '<span class="sim-tag proto-tag" data-proto="1">界面原型 · 未接真实数据</span>';
  }

  function protoBanner(text) {
    return '<div class="sim-banner proto-banner" data-proto="1" role="note">'
      + '<span class="sim-tag">模拟/演示</span><span class="sim-tag">界面原型 · 未接真实数据</span>'
      + '<span>' + text + ' 页面所列均为<b>示例数据</b>，仅演示 v0.5 界面布局，未连接任何真实接口，操作按钮不可提交；金额按整数分示例、以人民币 RMB（元）显示。</span>'
      + '</div>';
  }

  const protoSection = (title, content) => section(title + ' <span class="sim-tag proto-tag" data-proto="1">原型 · 示例数据</span>', content);
  const liveBadge = text => '<span class="data-tag" data-source="live">' + text + '</span>';
  const protoButton = label => '<button type="button" class="ghost" disabled title="界面原型，未接真实接口">' + E(label) + '（原型）</button>';

  function navView() {
    return '<nav class="hq-nav" aria-label="总部十二模块导航">'
      + '<div class="hq-nav-title"><b>总部电脑版</b><span class="small">v0.5 框架 · 本地模拟</span></div>'
      + MODULES.map(m => {
        const on = m.id === activeModule;
        return '<button type="button" class="hq-nav-item' + (on ? ' is-active' : '') + '" data-nav="' + m.id + '"' + (on ? ' aria-current="page"' : '') + '>'
          + '<span class="nav-no">' + m.no + '</span>'
          + '<span class="nav-name">' + E(m.name) + '</span>'
          + (m.data === 'proto' ? '<span class="nav-tag">原型</span>' : m.data === 'mixed' ? '<span class="nav-tag">部分原型</span>' : '')
          + '</button>';
      }).join('')
      + '<p class="hq-nav-legend small">「原型」= 界面原型，未接真实数据；其余模块读取本地 API（模拟/演示数据）。</p>'
      + '</nav>';
  }

  function moduleHead(m) {
    return '<div class="hq-crumb row" data-module-head="' + m.id + '">'
      + '<span class="small">总部电脑版 / ' + m.no + ' ' + E(m.name) + '</span>'
      + dataTag(m)
      + '</div>';
  }

  function headerCard(title, h, subtitle, { withDate = true } = {}) {
    const configVersion = h.configVersion || '—';
    return '<div class="row-between card">'
      + '<div>'
      + '<div class="row"><h1>' + title + '</h1><span class="pill" id="config-version" data-config-version="' + E(configVersion) + '">配置版本：' + E(configVersion) + '</span></div>'
      + '<span class="soft">' + subtitle + '</span>'
      + '</div>'
      + (withDate ? '<label class="row" style="margin:0"><span class="soft">对账日期</span><input type="date" id="date" value="' + E(h.date || date) + '"></label>' : '')
      + '</div>';
  }

  // ---------- 门店汇总与下钻 ----------

  function summarizeStore(store, h) {
    const orders = rowsOf(h.orders).filter(x => x.storeId === store.id);
    const ledger = rowsOf(h.ledger).filter(x => x.storeId === store.id);
    const serverStat = rowsOf(h.storeSummaries).find(x => x.storeId === store.id);
    const viewDate = h.date || date;
    const paidOrderCount = serverStat?.paidOrderCount ?? orders.filter(x => x.paidBusinessDate === viewDate).length;
    const salesFen = serverStat?.salesFen ?? ledger.filter(x => x.type === 'sale').reduce((a, x) => a + x.amountFen, 0);
    const refundsFen = serverStat?.refundsFen ?? (-ledger.filter(x => x.type === 'refund').reduce((a, x) => a + x.amountFen, 0) || 0);
    const netSalesFen = serverStat?.netSalesFen ?? (salesFen - refundsFen);
    const pendingFen = serverStat?.pendingFen ?? 0;
    const carryFen = serverStat?.carryFen ?? 0;
    const settledFen = serverStat?.settledFen ?? 0;
    return {
      store,
      orders,
      ledger,
      paidOrderCount,
      orderCount: serverStat?.orderCount ?? orders.length,
      eligibleEntryCount: serverStat?.eligibleEntryCount ?? 0,
      salesFen,
      refundsFen,
      netSalesFen,
      pendingFen,
      carryFen,
      settledFen
    };
  }

  function storeSummaryCard(stat) {
    const meta = [stat.store.kind, stat.store.address].filter(Boolean).map(E).join(' · ');
    return '<button type="button" class="card store-summary-card" data-store-detail="' + E(stat.store.id) + '">'
      + '<div class="store-summary-head">'
      + '<div>'
      + '<div class="store-summary-title">' + E(stat.store.name) + '</div>'
      + (meta ? '<div class="small">' + meta + '</div>' : '')
      + '</div>'
      + '<span class="store-summary-link">查看明细 →</span>'
      + '</div>'
      + '<div class="store-summary-metrics">'
      + '<div class="store-metric"><span class="small">当日付款订单数</span><span class="store-metric-val">' + E(stat.paidOrderCount) + ' 单</span></div>'
      + '<div class="store-metric"><span class="small">有效收银（元）</span><span class="store-metric-val price">' + fmt(stat.netSalesFen) + '</span></div>'
      + '<div class="store-metric"><span class="small">模拟退款</span><span class="store-metric-val">' + fmt(stat.refundsFen) + '</span></div>'
      + '<div class="store-metric"><span class="small">待结算金额</span><span class="store-metric-val price">' + fmt(stat.pendingFen) + '</span>'
      + (stat.carryFen > 0 ? '<span class="small">待下期抵扣 ' + fmt(stat.carryFen) + '</span>' : '')
      + '</div>'
      + '</div>'
      + '</button>';
  }

  function storeDetailView(h, stat, supply) {
    const configVersion = h.configVersion || '—';
    const meta = [stat.store.kind, stat.store.address].filter(Boolean).map(E).join(' · ');
    const backLabel = activeModule === 'stores' ? '← 返回门店管理' : '← 返回总部首页';
    const inv = rowsOf(supply?.inventory).find(x => x.storeId === stat.store.id);
    return '<div class="row-between card">'
      + '<div class="row">'
      + '<button type="button" class="ghost" id="back-hq" data-back-hq="1">' + backLabel + '</button>'
      + '<div>'
      + '<div class="row"><h1>' + E(stat.store.name) + ' · 门店详情</h1><span class="pill" id="config-version" data-config-version="' + E(configVersion) + '">配置版本：' + E(configVersion) + '</span></div>'
      + '<span class="soft">' + (meta ? meta + ' · ' : '') + '对账日期 ' + E(h.date || date) + '（结算币种：人民币 RMB；订单数按当日付款口径，待结算含前序未结与跨日退款抵扣）</span>'
      + '</div>'
      + '</div>'
      + '<label class="row" style="margin:0"><span class="soft">对账日期</span><input type="date" id="date" value="' + E(h.date || date) + '"></label>'
      + '</div>'
      + '<div class="grid-4 pad">'
      + '<div class="card kpi-card"><span class="small">当日付款订单数</span><div class="kpi-value">' + E(stat.paidOrderCount) + ' 单</div></div>'
      + '<div class="card kpi-card"><span class="small">有效收银（人民币 RMB）</span><div class="kpi-value price">' + fmt(stat.netSalesFen) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">模拟退款（人民币 RMB）</span><div class="kpi-value">' + fmt(stat.refundsFen) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">待结算金额（人民币 RMB）</span><div class="kpi-value price">' + fmt(stat.pendingFen) + '</div>'
      + (stat.carryFen > 0 ? '<span class="small">待下期抵扣退款：' + fmt(stat.carryFen) + '</span>' : '')
      + '</div>'
      + '</div>'
      + (inv ? section('该店库存（只读）', inventoryView(inv, names), liveBadge('/api/supply/overview')) : '')
      + section('该店收银流水（账本）', stat.ledger.length
        ? '<div class="stack">' + stat.ledger.map(x => '<div class="card row">'
          + '<b>' + E(names(x.storeId)) + '</b>'
          + '<span>' + O(x, 'orderNumber') + '</span>'
          + '<span class="pill' + (x.type === 'refund' ? ' pill-accent' : '') + '">' + (x.type === 'refund' ? '模拟退款' : '模拟收款') + '</span>'
          + '<span class="pill">' + (x.allocatedBatchId ? '已入模拟批次' : '待模拟结算') + '</span>'
          + '<span class="soft">' + O(x, 'businessDate') + '</span>'
          + '<span class="price push">' + fmt(x.amountFen) + '</span>'
          + '</div>').join('') + '</div>'
        : blank('该门店所选账期暂无收银流水。'), '<span class="pill">' + E(stat.store.name) + ' · 人民币 RMB</span>')
      + section('该店订单明细', orderCards(stat.orders, 'hq', names), '<span class="pill">' + E(stat.store.name) + ' · 人民币 RMB</span>');
  }

  function t1Section(h) {
    const batches = rowsOf(h.batches);
    return section('T+1 结算演示',
      '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>结算币种：人民币 RMB（元）。T+1 模拟结算按门店处理符合条件的前序未结流水及退款抵扣（含历史未结与跨日退款冲销/结转），而非仅所选对账日订单；当日新收款预计于次日（预计结算日：' + O(h, 'nextDate') + '）纳入待结算，模拟生成结算批次，非真实到账。</span></div>'
      + '<div class="info-box small t1-explain"><strong>T+1 结算说明：</strong>运行模拟结算时，系统按门店汇总并处理全部符合条件的前序未结营业日流水（含历史未结）及退款抵扣（结算前退款同批冲销，结算后跨日退款在后续批次按门店抵扣；净额为负时不生成批次并结转下期抵扣），并非仅处理所选对账日订单。运行仅模拟生成结算批次，不代表真实资金划拨或真实到账（非真实到账）。'
      + (h.summary?.pendingFen > 0 ? ' 当前所选日期可模拟结算合计：<b>' + fmt(h.summary.pendingFen) + '</b>。' : '')
      + (h.summary?.carryFen > 0 ? ' 待下期抵扣退款负额合计：<b>' + fmt(h.summary.carryFen) + '</b>。' : '')
      + '</div>'
      + '<button type="button" class="primary" id="settle">运行今日模拟结算</button>'
      + '<div class="stack pad">'
      + (batches.length
        ? batches.map(x => '<div class="card row">'
          + '<b>' + E(names(x.storeId)) + '</b>'
          + '<span>' + E(x.date || x.settleDate || x.settlementDate || '') + '</span>'
          + '<span class="pill">' + state(x.status) + '</span>'
          + '<span class="price push">' + fmt(x.netFen ?? x.amountFen ?? x.totalFen) + '</span>'
          + '</div>').join('')
        : blank('暂无模拟结算批次。'))
      + '</div>', '<span class="pill">人民币 RMB</span>');
  }

  function supplyBuckets(orders) {
    const xs = rowsOf(orders);
    const ds = o => o.deliveryStatus || o.delivery?.status;
    const ap = o => o.approvalStatus || 'pending';
    const cancelled = o => ds(o) === 'cancelled' || ds(o) === 'canceled' || o.status === 'cancelled';
    const openIssue = o => (o.discrepancy && o.discrepancy.status === 'pending') || (o.issue && !o.discrepancy && !o.issueResolution);
    const pendingApproval = o => ap(o) === 'pending' && !cancelled(o);
    const actionable = o => pendingApproval(o)
      || openIssue(o)
      || (ap(o) === 'approved' && o.paymentStatus === 'paid' && !TERMINAL_SUPPLY.includes(ds(o)) && ['await_dispatch', 'pending', 'packed', 'in_transit'].includes(ds(o)));
    return {
      all: xs,
      pending_approval: xs.filter(pendingApproval),
      todo: xs.filter(actionable),
      unpaid: xs.filter(o => ap(o) === 'approved' && ds(o) === 'await_pay' && !cancelled(o)),
      awaitDispatch: xs.filter(o => ap(o) === 'approved' && o.paymentStatus === 'paid' && ['await_dispatch', 'pending'].includes(ds(o))),
      transit: xs.filter(o => ['packed', 'in_transit', 'delivered'].includes(ds(o))),
      done: xs.filter(o => TERMINAL_SUPPLY.includes(ds(o))),
      rejected: xs.filter(o => ap(o) === 'rejected'),
      issue: xs.filter(openIssue)
    };
  }

  // ---------- 01 经营总览 ----------

  function overviewView(h, supply) {
    const total = h.orders?.filter(x => ['paid', 'preparing', 'ready', 'completed'].includes(x.status)).reduce((a, x) => a + x.totalFen, 0) || 0;
    const paidOrderTotal = h.summary?.paidOrderCount
      ?? rowsOf(h.orders).filter(x => x.paidBusinessDate === (h.date || date)).length;
    const storeStats = stores.map(st => summarizeStore(st, h));
    const b = supplyBuckets(supply?.orders);

    return headerCard('经营总览', h, '总部运营 · 按门店汇总收银对账、T+1 模拟结算与工厂供货调度（结算币种：人民币 RMB；订单数按当日付款口径，待结算含前序未结与跨日退款抵扣）')
      + '<div class="grid-4 pad">'
      + '<div class="card kpi-card"><span class="small">当日有效收银金额（人民币 RMB）</span><div class="kpi-value price">' + fmt(h.summary?.netSalesFen ?? total) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">当日付款订单数</span><div class="kpi-value">' + E(paidOrderTotal) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">当日模拟退款（人民币 RMB）</span><div class="kpi-value">' + fmt(h.summary?.refundsFen || 0) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">预计次日结算日（模拟）</span><div class="kpi-value">' + O(h, 'nextDate') + '</div></div>'
      + '</div>'
      + section('门店汇总', storeStats.length
        ? '<div class="grid">' + storeStats.map(storeSummaryCard).join('') + '</div>'
        : blank('暂无门店汇总数据。'), '<span class="pill">共 ' + E(storeStats.length) + ' 家门店 · 点击查看流水与订单 · 人民币 RMB</span>')
      + section('经营待办',
        '<div class="grid-4 todo-grid">'
        + '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="todo"><span class="small">待总部处理采购单</span><b class="kpi-value">' + E(b.todo.length) + '</b><span class="small">进入采购管理 →</span></button>'
        + '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="transit"><span class="small">配送在途 / 待签收</span><b class="kpi-value">' + E(b.transit.length) + '</b><span class="small">查看配送进度 →</span></button>'
        + '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="issue"><span class="small">未结配送异常</span><b class="kpi-value">' + E(b.issue.length) + '</b><span class="small">处理异常 →</span></button>'
        + '<button type="button" class="card todo-card" data-nav="finance"><span class="small">全门店待结算（人民币 RMB）</span><b class="kpi-value price">' + fmt(h.summary?.pendingFen || 0) + '</b><span class="small">进入财务结算 →</span></button>'
        + '</div>', liveBadge('实时读取本地接口'))
      + t1Section(h)
      + section('工厂供货与配送',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>原材料采购（模拟余额/模拟扫码付款，非真实收款；人民币 RMB）与顾客收银对账独立。计划时间为模拟时效，完成情况以门店签收为准。总览仅列待总部处理的采购单，全部采购单见「采购管理」。</span></div>'
        + inventoryView(supply?.inventory, names)
        + '<div class="pad">' + (b.todo.length ? supplyOrders(b.todo, 'hq', names, intents) : blank('暂无待总部处理的原料采购单。')) + '</div>'
        + '<div class="pad"><button type="button" class="ghost" data-nav="purchase">查看全部采购单 →</button></div>', '<span class="pill">人民币 RMB</span>');
  }

  // ---------- 02 门店管理 ----------

  function storesView(h, supply) {
    const invs = rowsOf(supply?.inventory);
    const stats = stores.map(st => summarizeStore(st, h));
    const byKind = {};
    for (const s of stats) (byKind[s.store.kind || '未分类'] ??= []).push(s);
    return headerCard('门店管理', h, '全部门店档案与当日经营指标；点击「查看详情」下钻到门店收银流水、订单与库存（人民币 RMB）')
      + '<div class="grid-4 pad">'
      + kpi('门店总数', E(stats.length) + ' 家')
      + Object.entries(byKind).map(([k, xs]) => kpi(E(k), E(xs.length) + ' 家')).join('')
      + kpi('当日付款订单（全部门店）', E(stats.reduce((a, s) => a + s.paidOrderCount, 0)) + ' 单')
      + kpi('全门店待结算（人民币 RMB）', '<span class="price">' + fmt(h.summary?.pendingFen || 0) + '</span>')
      + '</div>'
      + section('门店列表', table(
        ['门店', '类型', '地址', '当日付款订单', '有效收银', '模拟退款', '待结算', '可售河粉', '操作'],
        stats.map(s => {
          const inv = invs.find(x => x.storeId === s.store.id);
          return [
            '<b>' + E(s.store.name) + '</b><div class="small">' + E(s.store.id) + '</div>',
            '<span class="pill">' + E(s.store.kind || '—') + '</span>',
            E(s.store.address || '—'),
            '<span class="num">' + E(s.paidOrderCount) + ' 单</span>',
            '<span class="num price">' + fmt(s.netSalesFen) + '</span>',
            '<span class="num">' + fmt(s.refundsFen) + '</span>',
            '<span class="num price">' + fmt(s.pendingFen) + '</span>' + (s.carryFen > 0 ? '<div class="small">待下期抵扣 ' + fmt(s.carryFen) + '</div>' : ''),
            inv ? '<span class="num">' + kg(inv.availableRiceGrams) + '</span>' : '—',
            '<button type="button" class="primary" data-store-detail="' + E(s.store.id) + '">查看详情</button>'
          ];
        }), '暂无门店。', ' data-table="stores"'), liveBadge('/api/hq 门店汇总 · 人民币 RMB'))
      + section('门店档案说明',
        '<div class="info-box small">当前门店档案由服务端配置文件（配置版本：' + E(h.configVersion || '—') + '）只读加载，本页展示实时汇总指标与门店下钻入口；新增门店、直营/加盟切换、区域分级授权与开店审批流规划于 v0.6（数据库事务 + 真实 RBAC）。</div>',
        liveBadge('配置只读'));
  }

  // ---------- 04 库存供应链 ----------

  const MOVEMENT_LABELS = {
    retail_debit: '零售付款扣减',
    retail_refund: '零售退款回补',
    recipe_debit: '配方配菜扣减',
    recipe_refund: '配方配菜回补',
    supply_receipt: '采购签收入库',
  };

  function inventoryModuleView(h, supply) {
    const invs = rowsOf(supply?.inventory);
    const products = rowsOf(supply?.products);
    const supplyNames = invs[0]?.supplies?.map(x => x.name) || [];
    const ingredientDefs = rowsOf(invs[0]?.ingredients);
    const productName = id => products.find(p => p.id === id)?.name || id;
    const lowAlerts = supply?.lowStockAlerts || {
      totalAlertCount: invs.reduce((n, x) => n + rowsOf(x.lowStockItems).length, 0),
      soldOutCount: invs.flatMap(x => rowsOf(x.lowStockItems)).filter(x => x.soldOut).length,
      affectedStoreCount: invs.filter(x => rowsOf(x.lowStockItems).length > 0).length,
      items: invs.flatMap(x => rowsOf(x.lowStockItems)),
    };
    const lowItems = rowsOf(lowAlerts.items);
    const movementItemLabel = m => {
      if (m.ingredientId) return m.ingredientName || m.ingredientId;
      if (m.productId) return productName(m.productId);
      return m.kind === 'retail_refund' ? '工厂鲜切河粉（退款回补）' : '工厂鲜切河粉（零售扣减）';
    };
    const movementDeltaLabel = m => {
      if (m.grams) return (m.grams > 0 ? '+' : '') + kg(m.grams);
      if (m.ingredientId) return (m.qty > 0 ? '+' : '') + E(m.qty) + ' ' + E(m.unit || '');
      return (m.qty > 0 ? '+' : '') + E(m.qty);
    };
    return headerCard('库存供应链', h, '各门店河粉与配菜配方库存、安全阈值低库存汇总、待付款占用与只读库存流水', { withDate: false })
      + '<div class="grid-3 pad">'
      + kpi('全部门店河粉账面库存', kg(invs.reduce((a, x) => a + (x.riceGrams || 0), 0)))
      + kpi('待付款占用', kg(invs.reduce((a, x) => a + (x.heldRiceGrams || 0), 0)))
      + kpi('当前可销售河粉', '<span class="price">' + kg(invs.reduce((a, x) => a + (x.availableRiceGrams || 0), 0)) + '</span>')
      + '</div>'
      + section('各店低库存汇总提醒',
        '<div class="grid-3" style="margin-bottom:12px" data-hq-low-stock="' + (lowItems.length ? '1' : '0') + '">'
        + kpi('低库存预警总数', '<span class="' + (lowItems.length ? 'price' : '') + '">' + E(lowAlerts.totalAlertCount) + ' 项</span>')
        + kpi('已售罄项数', '<span class="' + (lowAlerts.soldOutCount ? 'price' : '') + '">' + E(lowAlerts.soldOutCount) + ' 项</span>')
        + kpi('涉及门店数', E(lowAlerts.affectedStoreCount) + ' 家')
        + '</div>'
        + (lowItems.length
          ? table(
            ['门店', '原料/品目', '当前可用', '待付款占用', '安全阈值', '状态'],
            lowItems.map(item => [
              '<b>' + E(item.storeName || names(item.storeId)) + '</b>',
              E(item.name),
              '<span class="num price">' + formatStockQty(item.availableQty, item.unit, item.itemType) + '</span>',
              '<span class="num">' + formatStockQty(item.heldQty, item.unit, item.itemType) + '</span>',
              '<span class="num">' + formatStockQty(item.lowStockThreshold, item.unit, item.itemType) + '</span>',
              '<span class="pill ' + (item.soldOut ? 'pill-accent' : 'pill-warn') + '">' + (item.soldOut ? '已售罄' : '低库存预警') + '</span>',
            ]), '暂无低库存提醒。', ' data-table="low-stock"')
          : blank('当前全部门店鲜切河粉与配菜原料库存均高于安全阈值，暂无低库存提醒。')),
        liveBadge('/api/supply/overview · 安全阈值汇总'))
      + section('门店库存总表', table(
        ['门店', '河粉账面库存', '待付款占用', '可销售', '低库存项', ...supplyNames.map(E)],
        invs.map(x => [
          '<b>' + E(names(x.storeId)) + '</b>',
          '<span class="num">' + kg(x.riceGrams) + '</span>',
          '<span class="num">' + kg(x.heldRiceGrams) + '</span>',
          '<span class="num price">' + kg(x.availableRiceGrams) + '</span>',
          x.lowStockCount > 0 ? '<span class="pill pill-accent">' + E(x.lowStockCount) + ' 项</span>' : '<span class="pill pill-open">正常</span>',
          ...rowsOf(x.supplies).map(s => '<span class="num">' + E(s.qty) + '</span> <span class="small">' + E(s.unit) + '</span>')
        ]), '暂无库存数据。', ' data-table="inventory"'), liveBadge('/api/supply/overview'))
      + (ingredientDefs.length
        ? section('各门店配菜/配方原料库存总表', table(
          ['门店', ...ingredientDefs.map(ing => E(ing.name) + '（' + E(ing.unit) + '）')],
          invs.map(x => [
            '<b>' + E(names(x.storeId)) + '</b>',
            ...rowsOf(x.ingredients).map(ing => '<span class="num' + (ing.lowStock ? ' price' : '') + '">' + E(ing.availableQty) + '</span>'
              + '<span class="small"> / 账面 ' + E(ing.stockQty) + '（阈值 ' + E(ing.lowStockThreshold) + '）</span>'
              + (ing.soldOut ? ' <span class="pill pill-accent">售罄</span>' : (ing.lowStock ? ' <span class="pill pill-warn">低库存</span>' : '')))
          ]), '暂无配菜原料库存。', ' data-table="ingredient-inventory"'), liveBadge('整数单位配方库存'))
        : '')
      + invs.map(x => section(E(names(x.storeId)) + ' · 库存流水（最近 30 条）', table(
        ['时间', '类型', '单号', '品目', '变动'],
        rowsOf(x.movements).map(m => [
          E(cnTime(m.at)),
          '<span class="pill">' + E(MOVEMENT_LABELS[m.kind] || m.kind) + '</span>',
          E(m.number || '—'),
          E(movementItemLabel(m)),
          '<span class="num">' + movementDeltaLabel(m) + '</span>'
        ]), '该门店暂无库存流水。'), liveBadge('只读流水'))).join('')
      + section('工厂供货品目', table(
        ['品目', '规格', '说明', '采购单价', '起订量'],
        products.map(p => [
          '<b>' + E(p.name) + '</b>', E(p.unit), '<span class="small">' + E(p.description || '') + '</span>',
          '<span class="num price">' + fmt(p.priceFen) + '</span>', E(p.minimum ?? 1)
        ]), '暂无供货品目。'), '<span class="pill">人民币 RMB</span>');
  }

  // ---------- 05 采购管理 ----------

  const PURCHASE_FILTERS = [
    ['all', '全部'], ['pending_approval', '待审批'], ['todo', '待总部处理'], ['unpaid', '已批准待付款'], ['transit', '配送中'], ['done', '已签收/已关闭'], ['rejected', '已驳回'], ['issue', '待处理差异/异常']
  ];

  function purchaseView(h, supply) {
    const b = supplyBuckets(supply?.orders);
    const filter = b[purchaseFilter] ? purchaseFilter : 'all';
    const list = b[filter];
    const ap = supply?.accountsPayable || { stores: [], totals: {} };
    const apStores = rowsOf(ap.stores);
    const apTotals = ap.totals || {};
    const discrepancies = rowsOf(supply?.discrepancies);
    const pendingDiscrepancies = discrepancies.filter(d => d.status === 'pending');

    return headerCard('采购管理', h, '门店原料采购单（B2B，与顾客收银独立）：总部审批流、按门店应付账款汇总（人民币 RMB）、签收差异闭环与配送调度', { withDate: false })
      + '<div class="grid-4 pad">'
      + kpi('待总部审批', '<span class="' + (b.pending_approval.length ? 'price' : '') + '">' + E(b.pending_approval.length) + ' 单</span>', '<span class="small">未批准不得付款/备货</span>')
      + kpi('采购总额（已批准 · 人民币 RMB）', '<span class="price">' + fmt(apTotals.totalPurchaseFen || 0) + '</span>', '<span class="small">有效采购 ' + E(apTotals.approvedOrderCount || 0) + ' 单</span>')
      + kpi('应付待付（人民币 RMB）', '<span class="price">' + fmt(apTotals.unpaidFen || 0) + '</span>', '<span class="small">净已付 ' + fmt(apTotals.paidFen || 0) + '</span>')
      + kpi('待处理签收差异', '<span class="' + (pendingDiscrepancies.length ? 'price' : '') + '">' + E(pendingDiscrepancies.length) + ' 单</span>', '<span class="small">差异总额 ' + fmt(apTotals.discrepancyFen || 0) + '</span>')
      + '</div>'
      + section('采购审批列表',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>门店采购单提交后默认处于「待总部审批」状态，未经总部批准不得执行模拟付款或工厂备货；驳回时须填写原因并实时向门店展示。</span></div>'
        + table(
          ['采购单号', '门店', '采购商品', '采购金额（元）', '提交时间', '审批状态', '审批操作'],
          b.pending_approval.map(o => [
            '<b>' + E(o.number || o.id) + '</b>',
            E(names(o.storeId)),
            '<span class="small">' + rowsOf(o.items).map(x => E(x.name || x.productId) + ' × ' + E(x.qty)).join('、') + '</span>',
            '<span class="num price">' + fmt(o.totalFen) + '</span>',
            E(cnTime(o.createdAt)),
            '<span class="pill pill-warn">' + approvalState(o.approvalStatus || 'pending') + '</span>',
            '<div class="row">'
              + '<button type="button" class="primary" data-supply="approve" data-id="' + O(o, 'id') + '">批准采购</button>'
              + '<button type="button" class="danger" data-supply="reject" data-id="' + O(o, 'id') + '">驳回采购</button>'
              + '</div>'
          ]),
          '当前无待总部审批的门店采购单。',
          ' data-table="purchase-approvals"'
        ),
        liveBadge('/api/supply/overview · 总部审批流'))
      + section('应付账款汇总（按门店 · 人民币 RMB）',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>口径说明：仅统计总部已批准且未取消的 B2B 采购单（待审批、已驳回与已取消不计入应付）；净已付 = 累计模拟实付 − 已确认冲销；净应付 = 采购总额 − 已确认冲销 = 已付 + 待付。金额内部以整数分记账，以人民币 RMB（元）展示，非真实资金划拨。</span></div>'
        + table(
          ['门店', '类型', '有效单数', '采购总额', '已付（净）', '待付', '差异金额', '差异处理明细'],
          apStores.map(r => [
            '<b>' + E(r.storeName || names(r.storeId)) + '</b>'
              + (r.pendingApprovalCount > 0 ? '<div class="small">另有待审 ' + E(r.pendingApprovalCount) + ' 单（' + fmt(r.pendingApprovalFen) + '）</div>' : ''),
            '<span class="pill">' + E(r.storeKind || '—') + '</span>',
            '<span class="num">' + E(r.approvedOrderCount) + ' 单</span>',
            '<span class="num price">' + fmt(r.totalPurchaseFen) + '</span>',
            '<span class="num">' + fmt(r.paidFen) + '</span>',
            '<span class="num price">' + fmt(r.unpaidFen) + '</span>',
            '<span class="num">' + fmt(r.discrepancyFen) + '</span>',
            '<span class="small">待处理 ' + fmt(r.pendingDiscrepancyFen)
              + ' · 已冲销 ' + fmt(r.offsetConfirmedFen)
              + ' · 已补发 ' + fmt(r.reshippedDiscrepancyFen) + '</span>'
          ]).concat(apStores.length ? [[
            '<b>全门店合计</b>',
            '<span class="pill">人民币 RMB</span>',
            '<span class="num"><b>' + E(apTotals.approvedOrderCount || 0) + ' 单</b></span>',
            '<span class="num price"><b>' + fmt(apTotals.totalPurchaseFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(apTotals.paidFen || 0) + '</b></span>',
            '<span class="num price"><b>' + fmt(apTotals.unpaidFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(apTotals.discrepancyFen || 0) + '</b></span>',
            '<span class="small">待处理 ' + fmt(apTotals.pendingDiscrepancyFen || 0)
              + ' · 已冲销 ' + fmt(apTotals.offsetConfirmedFen || 0)
              + ' · 已补发 ' + fmt(apTotals.reshippedDiscrepancyFen || 0) + '</span>'
          ]] : []),
          '暂无应付账款数据。',
          ' data-table="purchase-ap"'
        ),
        liveBadge('/api/supply/overview · 人民币 RMB'))
      + section('签收差异处理闭环（短少/破损）',
        table(
          ['采购单号', '门店', '差异类型', '差异明细', '差异金额', '差异状态', '说明与结论', '总部处理'],
          discrepancies.map(d => [
            '<b>' + E(d.orderNumber || d.orderId) + '</b>',
            E(d.storeName || names(d.storeId)),
            '<span class="pill pill-accent">' + discrepancyType(d.type) + '</span>',
            '<span class="small">' + rowsOf(d.items).map(x => E(x.name || x.productId) + ' 差 ' + E(x.diffQty) + ' ' + E(x.unit || '') + '（' + fmt(x.diffFen) + '）').join('、') + '</span>',
            '<span class="num price">' + fmt(d.amountFen) + '</span>',
            '<span class="pill ' + (d.status === 'pending' ? 'pill-warn' : 'pill-open') + '">' + discrepancyState(d.status) + '</span>',
            '<div class="small">门店：' + E(d.note || '—') + '</div>'
              + (d.resolutionNote ? '<div class="small">总部：' + E(d.resolutionNote) + '</div>' : ''),
            d.status === 'pending'
              ? '<div class="row">'
                + (d.paymentStatus === 'paid'
                  ? '<button type="button" class="danger" data-supply="offset_confirmed" data-id="' + O(d, 'orderId') + '">确认冲销</button>'
                  : '')
                + '<button type="button" class="primary" data-supply="reshipped" data-id="' + O(d, 'orderId') + '">已补发</button>'
                + '</div>'
              : '<span class="small">已闭环' + (d.resolvedAt ? ' · ' + E(cnTime(d.resolvedAt)) : '') + '</span>'
          ]),
          '当前无短少或破损签收差异单。',
          ' data-table="purchase-discrepancies"'
        ),
        liveBadge('待处理 / 已确认冲销 / 已补发'))
      + section('全部采购单与配送调度',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>模拟余额/模拟扫码付款（非真实收款；人民币 RMB）。配送节点为模拟时效，完成以门店签收为准。</span></div>'
        + '<div class="row filter-bar" role="tablist" aria-label="采购单筛选">'
        + PURCHASE_FILTERS.map(([id, label]) => '<button type="button" class="' + (id === filter ? 'on' : 'ghost') + '" data-purchase-filter="' + id + '"' + (id === filter ? ' aria-pressed="true"' : '') + '>' + label + '（' + E(b[id].length) + '）</button>').join('')
        + '</div>'
        + '<div class="pad">' + supplyOrders(list, 'hq', names, intents) + '</div>', liveBadge('/api/supply/overview · 人民币 RMB'));
  }

  // ---------- 06 订单管理 ----------

  const ORDER_STATUSES = ['pending_payment', 'expired', 'paid', 'preparing', 'ready', 'completed', 'refunded'];

  function ordersView(h, res) {
    const all = rowsOf(res?.orders);
    const f = orderFilter;
    const list = all.filter(o => (!f.storeId || o.storeId === f.storeId) && (!f.status || o.status === f.status) && (!f.channel || o.channel === f.channel));
    const refundable = ['paid', 'preparing', 'ready', 'completed'];
    const option = (v, label, cur) => '<option value="' + E(v) + '"' + (v === cur ? ' selected' : '') + '>' + label + '</option>';
    return headerCard('订单管理', h, '全部门店顾客点单与线下收银订单（全部营业日）；支持按门店、状态、渠道筛选与模拟退款（人民币 RMB）', { withDate: false })
      + '<div class="grid-4 pad">'
      + kpi('订单总数', E(all.length) + ' 单')
      + kpi('已付款履约中', E(all.filter(o => ['paid', 'preparing', 'ready'].includes(o.status)).length) + ' 单')
      + kpi('已完成', E(all.filter(o => o.status === 'completed').length) + ' 单')
      + kpi('已模拟退款', E(all.filter(o => o.status === 'refunded').length) + ' 单')
      + '</div>'
      + section('订单列表',
        '<div class="row filter-bar">'
        + '<label class="row" style="margin:0"><span class="soft">门店</span><select id="order-store-filter">' + option('', '全部门店', f.storeId) + stores.map(s => option(s.id, E(s.name), f.storeId)).join('') + '</select></label>'
        + '<label class="row" style="margin:0"><span class="soft">状态</span><select id="order-status-filter">' + option('', '全部状态', f.status) + ORDER_STATUSES.map(s => option(s, state(s), f.status)).join('') + '</select></label>'
        + '<label class="row" style="margin:0"><span class="soft">渠道</span><select id="order-channel-filter">' + option('', '全部渠道', f.channel) + option('mini', '顾客点单', f.channel) + option('pos', '线下收银', f.channel) + '</select></label>'
        + '<span class="pill push">筛选结果 ' + E(list.length) + ' 单</span>'
        + '</div>'
        + '<div class="pad">' + table(
          ['订单号', '门店', '渠道', '状态', '商品', '下单时间', '付款营业日', '金额', '操作'],
          list.map(o => [
            '<b>' + E(o.number || o.id) + '</b>'
              + ((o.pickupNo || o.diningType)
                ? '<div class="small">' + (o.pickupNo ? '取餐号 ' + E(o.pickupNo) + ' · ' : '') + E(diningLabel(o)) + '</div>'
                : ''),
            E(names(o.storeId)),
            o.channel === 'pos' ? '线下收银' : '顾客点单',
            '<span class="pill pill-accent">' + state(o.status) + '</span>',
            '<span class="small">' + rowsOf(o.items).map(i => E(i.name || i.productId) + ' × ' + E(i.qty)).join('、') + '</span>',
            E(cnTime(o.createdAt)),
            E(o.paidBusinessDate || '—'),
            '<span class="num price">' + fmt(o.totalFen) + '</span>',
            refundable.includes(o.status) ? '<button type="button" class="danger" data-refund="' + O(o, 'id') + '">模拟退款</button>' : '<span class="small">—</span>'
          ]), '没有符合筛选条件的订单。', ' data-table="orders"') + '</div>', liveBadge('/api/orders · 人民币 RMB'));
  }

  // ---------- 07 财务结算 ----------

  function financeView(h, supply) {
    const sum = h.summary || {};
    const stats = stores.map(st => summarizeStore(st, h));
    const kinds = [...new Set(stats.map(s => s.store.kind || '未分类'))];
    const ledger = rowsOf(h.ledger);
    const sup = rowsOf(supply?.orders);
    const supPaid = sup.filter(o => o.paidAt);
    const supPaidFen = sumFen(supPaid, o => o.totalFen);
    const supRefundFen = sumFen(sup, o => o.refundAmountFen);
    return headerCard('财务结算', h, '顾客收银账本、按门店 T+1 模拟结算与批次、原料采购资金（B2B）分账展示；全部金额为整数分记账、以人民币 RMB（元）显示')
      + '<div class="grid-3 pad">'
      + kpi('当日模拟收款（人民币 RMB）', '<span class="price">' + fmt(sum.salesFen || 0) + '</span>')
      + kpi('当日模拟退款', fmt(sum.refundsFen || 0))
      + kpi('当日有效收银', '<span class="price">' + fmt(sum.netSalesFen || 0) + '</span>')
      + kpi('全门店待结算（含前序未结）', '<span class="price">' + fmt(sum.pendingFen || 0) + '</span>')
      + kpi('待下期抵扣退款', fmt(sum.carryFen || 0))
      + kpi('当日已模拟结算批次合计', fmt(sum.settledFen || 0))
      + '</div>'
      + section('门店结算对账（直营/加盟分别列示）', table(
        ['门店', '类型', '当日收款', '当日退款', '有效收银', '待结算', '待下期抵扣', '可结算流水条数'],
        kinds.flatMap(k => {
          const xs = stats.filter(s => (s.store.kind || '未分类') === k);
          return xs.map(s => [
            '<b>' + E(s.store.name) + '</b>', '<span class="pill">' + E(k) + '</span>',
            '<span class="num">' + fmt(s.salesFen) + '</span>', '<span class="num">' + fmt(s.refundsFen) + '</span>',
            '<span class="num price">' + fmt(s.netSalesFen) + '</span>', '<span class="num price">' + fmt(s.pendingFen) + '</span>',
            '<span class="num">' + fmt(s.carryFen) + '</span>', '<span class="num">' + E(s.eligibleEntryCount) + '</span>'
          ]).concat([[
            '<b>' + E(k) + ' 小计</b>', '', '<span class="num">' + fmt(sumFen(xs, s => s.salesFen)) + '</span>',
            '<span class="num">' + fmt(sumFen(xs, s => s.refundsFen)) + '</span>', '<span class="num price">' + fmt(sumFen(xs, s => s.netSalesFen)) + '</span>',
            '<span class="num price">' + fmt(sumFen(xs, s => s.pendingFen)) + '</span>', '<span class="num">' + fmt(sumFen(xs, s => s.carryFen)) + '</span>', ''
          ]]);
        }), '暂无门店结算数据。', ' data-table="finance-stores"'), liveBadge('/api/hq 服务端结算口径'))
      + t1Section(h)
      + section('当日收银流水（账本）', table(
        ['门店', '订单号', '类型', '营业日', '结算状态', '金额'],
        ledger.map(x => [
          E(names(x.storeId)), E(x.orderNumber || '—'),
          '<span class="pill' + (x.type === 'refund' ? ' pill-accent' : '') + '">' + (x.type === 'refund' ? '模拟退款' : '模拟收款') + '</span>',
          E(x.businessDate || ''), x.allocatedBatchId ? '已入模拟批次' : '待模拟结算',
          '<span class="num price">' + fmt(x.amountFen) + '</span>'
        ]), '所选账期暂无收银流水。', ' data-table="ledger"'), '<span class="pill">人民币 RMB</span>')
      + section('原料采购资金（B2B，与顾客收银独立）',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>门店向工厂的原料采购款为模拟余额/模拟扫码付款，非真实收款；以下为按采购单只读汇总，不参与顾客收银 T+1 结算。</span></div>'
        + '<div class="grid-3">'
        + kpi('已模拟付款采购单', E(supPaid.length) + ' 单')
        + kpi('采购付款合计', fmt(supPaidFen))
        + kpi('短少/取消模拟冲销合计', fmt(supRefundFen))
        + '</div>', liveBadge('/api/supply/overview'));
  }

  // ---------- 原型模块（示例数据，未接真实数据） ----------

  const MOCK_PRODUCTS = [
    ['示例·招牌汤粉 A', '招牌汤粉', 1800, '全部门店', '在售'],
    ['示例·干捞粉 B', '干捞拌粉', 1600, '全部门店', '在售'],
    ['示例·季节限定 C', '季节限定', 2200, '直营试点', '待上架'],
    ['示例·小食 D', '小食饮品', 600, '全部门店', '停售']
  ];

  function productsView(h) {
    return headerCard('商品菜单', h, '菜品 SKU、规格加价、配菜与门店上下架（v0.5 界面原型）', { withDate: false })
      + protoBanner('商品菜单模块为界面原型。顾客端真实菜单目前由配置文件（只读，配置版本见上）提供，本页不读写该配置。')
      + protoSection('菜品 SKU 列表', table(
        ['菜品', '分类', '基础价', '适用门店', '状态'],
        MOCK_PRODUCTS.map(([n, c, p, s, st]) => [E(n), '<span class="pill">' + E(c) + '</span>', '<span class="num">' + fmt(p) + '</span>', E(s), '<span class="pill">' + E(st) + '</span>'])
      ) + '<div class="row pad">' + protoButton('新增菜品') + protoButton('批量调价') + protoButton('门店上下架') + '</div>')
      + protoSection('规格与配菜模板', table(
        ['模板', '项目', '加价'],
        [['示例·碗型', '标准碗 / 大碗', fmt(0) + ' / +' + fmt(300)], ['示例·配菜', '卤蛋 / 青菜', '+' + fmt(200) + ' / +' + fmt(300)]].map(r => r.map(E))
      ));
  }

  function membersView(h) {
    const b = h.banner || {};
    return headerCard('会员营销', h, '顾客端首页宣传（已接本地接口）与会员体系、优惠券活动（界面原型）', { withDate: false })
      + section('首页宣传管理',
        '<form class="card banner-editor stack" id="banner">'
        + [['kicker', '眉题'], ['title', '主标题'], ['subtitle', '副标题'], ['cta', '按钮文字']].map(([k, t]) =>
          '<label>' + t + '<input required name="' + k + '" maxlength="80" value="' + O(b, k) + '"></label>').join('')
        + '<label class="check-line"><input type="checkbox" name="active" ' + (b.active ? 'checked' : '') + '> <span>展示顾客端首页品牌横幅</span></label>'
        + '<div><button type="submit" class="primary">保存宣传设置</button></div>'
        + '</form>', liveBadge('已接本地接口 /api/hq/banner'))
      + protoBanner('会员等级、积分与优惠券为界面原型；真实微信用户身份认证规划于 v0.6，当前顾客端无会员账户。')
      + protoSection('会员等级', table(
        ['等级', '升级条件（示例）', '权益（示例）', '会员数（示例）'],
        [['示例·普通会员', '注册即得', '生日赠卤蛋', '—'], ['示例·银卡', '累计消费满 ' + fmt(20000), '9.5 折', '—'], ['示例·金卡', '累计消费满 ' + fmt(80000), '9 折 + 免费加粉', '—']].map(r => r.map(E))
      ))
      + protoSection('优惠券活动', table(
        ['活动', '面额（示例）', '门槛（示例）', '适用门店', '状态'],
        [['示例·新客立减', fmt(300), '满 ' + fmt(2000), '全部门店', '草稿'], ['示例·周三粉丝日', fmt(500), '满 ' + fmt(3000), '直营试点', '草稿']].map(r => r.map(E))
      ) + '<div class="row pad">' + protoButton('新建活动') + protoButton('发放优惠券') + '</div>');
  }

  function staffView(h) {
    const roles = [
      ['总部管理员', '全部门店', '✓', '✓', '✓', '✓'],
      ['区域经理（v0.6）', '所辖区域', '✓', '只读', '只读', '—'],
      ['店长（v0.6）', '本店', '✓', '本店', '—', '—'],
      ['店员', '本店', '收银/后厨', '—', '—', '—'],
      ['配送员', '配送路线', '—', '—', '—', '配送节点']
    ];
    return headerCard('员工权限', h, '员工账号、角色与数据范围矩阵（v0.5 界面原型）', { withDate: false })
      + protoBanner('员工权限模块为界面原型。当前真实权限仍由服务端校验：总部账号为全门店管理员、门店账号仅限本店、配送账号仅限配送节点；区域分级与真实 RBAC 规划于 v0.6。')
      + protoSection('角色权限矩阵（示例）', table(
        ['角色', '数据范围', '订单', '财务', '采购调度', '配送'],
        roles.map(r => r.map(E))
      ))
      + protoSection('员工账号（示例）', table(
        ['姓名', '角色', '所属', '状态'],
        [['示例·员工甲', '店长', '示例门店', '启用'], ['示例·员工乙', '店员', '示例门店', '启用'], ['示例·员工丙', '配送员', '工厂配送', '停用']].map(r => r.map(E))
      ) + '<div class="row pad">' + protoButton('新增员工') + protoButton('重置密码') + '</div>');
  }

  function reportsView(h) {
    const days = [['周一', 128000], ['周二', 116000], ['周三', 142000], ['周四', 109000], ['周五', 168000], ['周六', 196000], ['周日', 184000]];
    const max = Math.max(...days.map(d => d[1]));
    return headerCard('经营报表', h, '营收趋势、门店排行、品类结构与采购成本（v0.5 界面原型）', { withDate: false })
      + protoBanner('经营报表模块为界面原型，图表数字均为示例；真实报表将在 v0.6 数据库与账本落地后按服务端口径生成。')
      + protoSection('近 7 日营收趋势（示例）',
        '<div class="card bar-chart" aria-label="示例营收趋势">'
        + days.map(([d, v]) => '<div class="bar-col"><div class="bar" style="height:' + Math.round(v / max * 100) + '%"></div><span class="small">' + E(d) + '</span><span class="small num">' + fmt(v) + '</span></div>').join('')
        + '</div>')
      + protoSection('门店排行（示例）', table(
        ['排名', '门店', '营收（示例）', '客单价（示例）'],
        [['1', '示例门店 甲', fmt(512000), fmt(2350)], ['2', '示例门店 乙', fmt(438000), fmt(2180)]].map(r => r.map(E))
      ) + '<div class="row pad">' + protoButton('导出 Excel') + protoButton('订阅日报') + '</div>');
  }

  function settingsView(h) {
    return headerCard('系统设置', h, '品牌、营业日、结算规则与配置版本（v0.5 界面原型 + 只读配置版本）', { withDate: false })
      + section('当前生效参数（只读）', table(
        ['参数', '当前值', '说明'],
        [
          ['配置版本', E(h.configVersion || '—'), '由服务端配置文件加载，只读'],
          ['结算币种', '人民币 RMB（元）', '全站金额以整数分记账'],
          ['结算周期', 'T+1（模拟）', '模拟结算批次，非真实到账'],
          ['营业日时区', 'Asia/Shanghai（北京时间）', '营业日按北京时间切换']
        ]
      ), liveBadge('只读 /api/hq configVersion'))
      + protoBanner('系统设置的可编辑项为界面原型，不会保存。')
      + protoSection('可编辑设置（示例，不可保存）',
        '<form class="card stack field-full" id="settings-proto">'
        + '<label>品牌名称（示例）<input disabled value="示例品牌"></label>'
        + '<label>营业日切换时间（示例）<input disabled value="04:00"></label>'
        + '<label>小票页脚（示例）<input disabled value="示例：欢迎再次光临"></label>'
        + '<div class="row">' + protoButton('保存设置') + '</div>'
        + '</form>');
  }

  function auditView(h) {
    const rows = [
      ['示例 2026-12-27 09:12', '示例·总部管理员', '运行模拟结算', '示例门店 甲', '成功'],
      ['示例 2026-12-27 10:03', '示例·总部管理员', '模拟退款', '示例订单 HF-0000', '成功'],
      ['示例 2026-12-27 11:40', '示例·配送员', '登记配送异常', '示例采购单 CG-0000', '待处理'],
      ['示例 2026-12-27 12:05', '示例·门店账号', '跨店访问被拒', '示例门店 乙', '403 拒绝']
    ];
    return headerCard('审计中心', h, '登录、资金、库存与权限操作留痕（v0.5 界面原型）', { withDate: false })
      + protoBanner('审计中心为界面原型，以下日志为示例；真实审计日志（不可篡改、可追溯）规划于 v0.6。')
      + protoSection('操作日志（示例）', table(
        ['时间', '操作人', '动作', '对象', '结果'],
        rows.map(r => r.map(E))
      ) + '<div class="row pad">' + protoButton('按时间筛选') + protoButton('导出审计报告') + '</div>');
  }

  // ---------- 视图分发 ----------

  function moduleView(h, supply, ordersRes) {
    if (selectedStoreId && (activeModule === 'overview' || activeModule === 'stores')) {
      const activeStore = stores.find(s => s.id === selectedStoreId);
      if (activeStore) return storeDetailView(h, summarizeStore(activeStore, h), supply);
      selectedStoreId = null;
    }
    switch (activeModule) {
      case 'stores': return storesView(h, supply);
      case 'products': return productsView(h);
      case 'inventory': return inventoryModuleView(h, supply);
      case 'purchase': return purchaseView(h, supply);
      case 'orders': return ordersView(h, ordersRes);
      case 'finance': return financeView(h, supply);
      case 'members': return membersView(h);
      case 'staff': return staffView(h);
      case 'reports': return reportsView(h);
      case 'settings': return settingsView(h);
      case 'audit': return auditView(h);
      default: return overviewView(h, supply);
    }
  }

  function hqView(h, supply, ordersRes) {
    stores = rowsOf(h.stores || supply?.stores || stores);
    const m = MODULE_BY_ID[activeModule] || MODULE_BY_ID.overview;
    return '<div class="hq-shell">'
      + navView()
      + '<div class="hq-main" data-module="' + m.id + '" data-data="' + m.data + '">'
      + moduleHead(m)
      + moduleView(h, supply, ordersRes)
      + '</div>'
      + '</div>';
  }

  async function render() {
    if (session?.token) {
      try {
        const me = await api('/auth/me');
        if (me.role !== 'hq') clearSensitiveData();
        else {
          session = { ...session, ...me };
          storage.setItem(SESSION_KEY, JSON.stringify(session));
        }
      } catch {
        clearSensitiveData();
      }
    }
    renderSessionBar();
    if (!session) {
      screen.innerHTML = loginView();
      return;
    }

    if (!MODULE_BY_ID[activeModule]) activeModule = 'overview';
    const [h, s, o] = await Promise.all([
      api('/hq?date=' + encodeURIComponent(date || cDate())),
      SUPPLY_MODULES.has(activeModule) ? api('/supply/overview') : null,
      ORDER_MODULES.has(activeModule) ? api('/orders') : null
    ]);
    screen.innerHTML = hqView(h, s, o);
  }

  async function run(f) {
    if (busy) return;
    busy = true;
    message.textContent = '';
    try {
      const msg = await f();
      await render();
      message.textContent = msg || '';
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        const diag = await diagnoseAuthError(api, e, { hasSession: Boolean(session?.token), expectedRole: 'hq' });
        if (diag.kind === 'expired') {
          clearSensitiveData();
          try { await render(); } catch {}
        }
        message.textContent = diag.message;
      } else {
        message.textContent = e.message;
      }
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form) || b.disabled) return;
    if (b.id === 'logout-btn') {
      return run(async () => {
        let logoutErr = null;
        try {
          await api('/auth/logout', {});
        } catch (err) {
          logoutErr = err;
        }
        clearSensitiveData();
        if (logoutErr) {
          return '服务端退出未确认（' + (logoutErr.message || '网络异常') + '），已清除本机登录凭证与敏感数据；请在网络恢复后核查或重新登录再退出。';
        }
        return '已退出总部登录。';
      });
    }
    const d = b.dataset || {};
    if (!session) return;
    if (d.nav) {
      if (!MODULE_BY_ID[d.nav]) return;
      return run(() => {
        activeModule = d.nav;
        selectedStoreId = null;
        if (d.purchaseFilter) purchaseFilter = d.purchaseFilter;
        writeHashModule(activeModule);
      });
    }
    if (d.purchaseFilter) {
      return run(() => { purchaseFilter = PURCHASE_FILTERS.some(([id]) => id === d.purchaseFilter) ? d.purchaseFilter : 'all'; });
    }
    if (d.storeDetail) {
      return run(() => {
        if (activeModule !== 'stores') activeModule = 'overview';
        selectedStoreId = d.storeDetail;
      });
    }
    if (b.id === 'back-hq' || d.backHq) {
      return run(() => { selectedStoreId = null; });
    }
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async () => {
      const refunded = await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return refunded.inventoryRestored
        ? '已完成模拟退款（未制作订单，原料库存已自动回补）。'
        : '已完成模拟退款（已制作/已完成订单仅记财务退款，原料库存不自动回补）。';
    });
    if (b.id === 'settle') return run(async () => {
      const r = await api('/hq/settle', { date: cDate() });
      return '模拟结算已完成，生成 ' + (r.batches?.length || 0) + ' 条模拟批次。';
    });
  });

  document.addEventListener('click', e => {
    if (!session) return;
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action, nodeId] = b.dataset.supply.split(':');
    const id = b.dataset.id;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
    if (action === 'approve') {
      return run(async () => {
        await api(rootPath + '/approval', { action: 'approve' });
        return '采购单已批准，门店现可执行模拟付款。';
      });
    }
    if (action === 'reject') {
      const reason = prompt('请填写驳回原因（必填，门店可见）');
      if (!reason || !String(reason).trim()) return;
      return run(async () => {
        await api(rootPath + '/approval', { action: 'reject', reason: String(reason).trim() });
        return '采购单已驳回，门店可查看驳回原因。';
      });
    }
    if (action === 'offset_confirmed' || action === 'reshipped') {
      const note = prompt(
        action === 'offset_confirmed'
          ? '请填写确认冲销说明（模拟退款，非真实资金）'
          : '请填写补发处理说明'
      );
      if (!note || !String(note).trim()) return;
      if (action === 'offset_confirmed' && !confirm('确认按实收差额执行模拟冲销退款（非真实资金）？')) return;
      return run(async () => {
        await api(rootPath + '/discrepancy', { action, note: String(note).trim() });
        return action === 'offset_confirmed' ? '差异单已确认冲销（模拟退款已登记）。' : '差异单已标记为已补发。';
      });
    }
    let note;
    if (['exception', 'resolve_issue', 'refund_shortage'].includes(action)) {
      note = prompt(
        action === 'exception' ? '填写配送异常说明'
          : action === 'refund_shortage' ? '填写短少模拟冲销原因（非真实退款）'
            : '填写异常处理结论'
      );
      if (!note) return;
    }
    if (action === 'refund_shortage' && !confirm('确认按实收差额执行模拟退款？')) return;
    return run(async () => {
      await api(rootPath + '/dispatch', {
        action: action === 'refund_shortage' ? 'resolve_issue' : action,
        nodeId,
        note,
        ...(action === 'refund_shortage' ? { refundShortage: true } : {})
      });
      return '配送进度已更新。';
    });
  }, true);

  document.addEventListener('change', e => {
    if (!session) return;
    const t = e.target;
    if (t?.id === 'date' && t.value) return run(() => { date = t.value; });
    const key = { 'order-store-filter': 'storeId', 'order-status-filter': 'status', 'order-channel-filter': 'channel' }[t?.id];
    if (key) return run(() => { orderFilter[key] = String(t.value || ''); });
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.id === 'hq-login') {
      return run(async () => {
        const res = await api('/auth/hq/login', {
          username: String(fd.get('username') || ''),
          password: String(fd.get('password') || '')
        });
        saveSession(res);
        return '已登录总部运营端。';
      });
    }
    if (f.id === 'banner') {
      if (!session) return;
      return run(async () => {
        const payload = Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'active').concat([['active', fd.has('active')]]));
        await api('/hq/banner', payload);
        return '首页宣传横幅已保存。';
      });
    }
  });

  run(() => {});
})(globalThis);
