'use strict';
// 浔味总部电脑版 v0.5：桌面宽屏管理软件框架（左侧十二模块导航 + 表格 + 下钻）。
// 经营总览 / 门店管理 / 库存供应链 / 采购管理 / 订单管理 / 财务结算 / 经营报表 复用本地 API 真数据（登录后携带会话令牌）；
// 其余模块为界面原型，页面内以「界面原型 · 未接真实数据」模拟标记明确标注，示例数据不写入任何接口。
(function initHq(root) {
  const {
    fmt, E, O, rowsOf, cDate, cnTime, state, approvalState, discrepancyType, discrepancyState,
    createApi, diagnoseAuthError, hasPermission, portalIdentity, scopedPortalApi, supplyActionAllowed, safeStorage, section, blank,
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
    { id: 'reports', no: '10', name: '经营报表', data: 'live', api: '/api/hq/reports' },
    { id: 'settings', no: '11', name: '系统设置', data: 'proto' },
    { id: 'audit', no: '12', name: '审计中心', data: 'proto' }
  ];
  const MODULE_BY_ID = Object.fromEntries(MODULES.map(m => [m.id, m]));
  const SUPPLY_MODULES = new Set(['overview', 'stores', 'inventory', 'purchase', 'finance']);
  const ORDER_MODULES = new Set(['orders']);
  const modulePermission = {
    overview: 'hq:read', stores: 'hq:read', products: 'hq:read',
    inventory: 'supply:read', purchase: 'supply:read', orders: 'orders:read',
    finance: 'hq:read', members: 'hq:read', staff: 'auth:manage_users',
    reports: 'hq:reports', settings: 'hq:read', audit: 'audit:read'
  };
  const visibleModules = () => MODULES.filter(m => can(modulePermission[m.id]));
  const REPORT_MODULES = new Set(['reports']);
  const TERMINAL_SUPPLY = ['received', 'completed', 'cancelled', 'canceled', 'partial', 'partially_received', 'received_with_issue'];

  let session = null;
  try {
    const raw = storage.getItem(SESSION_KEY);
    if (raw) session = JSON.parse(raw);
  } catch { session = null; }

  let verified = false;
  let generation = 0;
  const can = permission => verified && hasPermission(session, permission);
  const demand = (...permissions) => {
    if (!permissions.every(can)) throw Object.assign(Error('当前操作权限不足'), { status: 403 });
  };

  let stores = [];
  let date = '';
  let selectedStoreId = null;
  let activeModule = 'overview';
  let purchaseFilter = 'all';
  const orderFilter = { storeId: '', status: '', channel: '' };
  const reportFilter = { startDate: '', endDate: '', storeId: '', tab: 'all', compareSort: 'revenue' };
  let busy = false;
  const intents = Object.create(null);

  const names = id => stores.find(x => x.id === id)?.name || id;
  const kg = grams => E((Number(grams || 0) / 1000).toFixed(2)) + ' kg';
  const sumFen = (xs, f) => xs.reduce((a, x) => a + (Number.isInteger(f(x)) ? f(x) : 0), 0);
  const fmtBp = bp => {
    const n = Number.isInteger(bp) ? bp : 0;
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    return sign + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0') + '%';
  };

  function reportQueryParams(extra = {}) {
    const parts = [];
    const push = (k, v) => {
      if (v !== undefined && v !== null && v !== '') {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
      }
    };
    push('startDate', reportFilter.startDate);
    push('endDate', reportFilter.endDate);
    push('storeId', reportFilter.storeId);
    for (const [k, v] of Object.entries(extra)) push(k, v);
    return parts.length ? '?' + parts.join('&') : '';
  }

  async function downloadReportCsv(type, check) {
    check();
    demand('hq:reports');
    if (!session?.token) throw Object.assign(Error('仅供已登录总部账号导出报表'), { status: 403 });
    const res = await fetch('/api/hq/reports/export' + reportQueryParams({ type }), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + session.token }
    });
    if (!res.ok) {
      let payload = {};
      try { payload = await res.json(); } catch {}
      const err = Error(payload.error || '导出报表 CSV 失败');
      err.status = res.status;
      err.code = payload.code;
      throw err;
    }
    const csvText = await res.text();
    check();
    const cd = res.headers?.get?.('content-disposition') || '';
    const m = cd.match(/filename="([^"]+)"/i);
    const filename = m ? m[1] : ('xunwei-sim-' + type + '.csv');
    if (typeof root.Blob === 'function' && root.URL?.createObjectURL && document.createElement) {
      try {
        const blob = new root.Blob([csvText], { type: 'text/csv;charset=utf-8' });
        const url = root.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body?.appendChild?.(a);
        a.click?.();
        a.remove?.();
        root.URL.revokeObjectURL?.(url);
      } catch {}
    }
    return { filename, csvText };
  }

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
    verified = false;
    resetWorkspace();
  }

  function resetWorkspace() {
    stores = [];
    date = '';
    selectedStoreId = null;
    activeModule = 'overview';
    purchaseFilter = 'all';
    orderFilter.storeId = ''; orderFilter.status = ''; orderFilter.channel = '';
    reportFilter.startDate = ''; reportFilter.endDate = ''; reportFilter.storeId = ''; reportFilter.tab = 'all'; reportFilter.compareSort = 'revenue';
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
    if (!verified) {
      sessionBar.innerHTML = '<span class="small" role="status">正在核验权限</span>'
        + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
      return;
    }
    sessionBar.innerHTML = '<span class="pill pill-ink">总部账号</span>'
      + '<span class="small">账号：' + E(session.username) + '</span>'
      + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
  }

  function showVerification() {
    if (session?.token && !verified) {
      renderSessionBar();
      screen.innerHTML = '<div class="auth-wrap"><div class="card auth-card stack" role="status">正在核验权限，请稍候。</div></div>';
    }
  }

  function loginView() {
    return '<div class="auth-wrap">'
      + '<form id="hq-login" class="card auth-card stack field-full">'
      + '<div>'
      + '<h1>总部运营登录</h1>'
      + '<p class="soft">登录后按照服务端授予的权限进入总部电脑版。</p>'
      + '</div>'
      + '<label>总部账号<input name="username" required autocomplete="username" placeholder="请输入总部账号"></label>'
      + '<label>登录密码<input name="password" type="password" required autocomplete="current-password" placeholder="请输入登录密码"></label>'
      + '<div class="info-box small">总部账号通过环境变量 <code>HQ_USER</code> / <code>HQ_PASS</code> 独立配置（不得与门店、配送共用密码）；<code>DEMO_MODE=1</code> 仅开启模拟业务；演示登录仍需显式配置 <code>DEMO_HQ_USER / DEMO_HQ_PASS</code>，缺少凭证不启用登录。详见项目 README。</div>'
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
      + visibleModules().map(m => {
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
      + (can('orders:read') ? section('该店订单明细', orderCards(stat.orders, 'hq', names, can), '<span class="pill">' + E(stat.store.name) + ' · 人民币 RMB</span>') : '');
  }

  function t1Section(h) {
    const batches = rowsOf(h.batches);
    return section('T+1 结算演示',
      '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>结算币种：人民币 RMB（元）。T+1 模拟结算按门店处理符合条件的前序未结流水及退款抵扣（含历史未结与跨日退款冲销/结转），而非仅所选对账日订单；当日新收款预计于次日（预计结算日：' + O(h, 'nextDate') + '）纳入待结算，模拟生成结算批次，非真实到账。</span></div>'
      + '<div class="info-box small t1-explain"><strong>T+1 结算说明：</strong>运行模拟结算时，系统按门店汇总并处理全部符合条件的前序未结营业日流水（含历史未结）及退款抵扣（结算前退款同批冲销，结算后跨日退款在后续批次按门店抵扣；净额为负时不生成批次并结转下期抵扣），并非仅处理所选对账日订单。运行仅模拟生成结算批次，不代表真实资金划拨或真实到账（非真实到账）。'
      + (h.summary?.pendingFen > 0 ? ' 当前所选日期可模拟结算合计：<b>' + fmt(h.summary.pendingFen) + '</b>。' : '')
      + (h.summary?.carryFen > 0 ? ' 待下期抵扣退款负额合计：<b>' + fmt(h.summary.carryFen) + '</b>。' : '')
      + '</div>'
      + (can('hq:settle') ? '<button type="button" class="primary" id="settle">运行今日模拟结算</button>' : '')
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
    const openIssue = o => (o.discrepancy && !o.discrepancy.closed && ['pending', 'reship_pending'].includes(o.discrepancy.status))
      || (o.issue && !o.discrepancy && !o.issueResolution);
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
         + (can('supply:read') ? '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="todo"><span class="small">待总部处理采购单</span><b class="kpi-value">' + E(b.todo.length) + '</b><span class="small">进入采购管理 →</span></button>'
        + '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="transit"><span class="small">配送在途 / 待签收</span><b class="kpi-value">' + E(b.transit.length) + '</b><span class="small">查看配送进度 →</span></button>'
        + '<button type="button" class="card todo-card" data-nav="purchase" data-purchase-filter="issue"><span class="small">未结配送异常</span><b class="kpi-value">' + E(b.issue.length) + '</b><span class="small">处理异常 →</span></button>'
         + '' : '')
        + '<button type="button" class="card todo-card" data-nav="finance"><span class="small">全门店待结算（人民币 RMB）</span><b class="kpi-value price">' + fmt(h.summary?.pendingFen || 0) + '</b><span class="small">进入财务结算 →</span></button>'
        + '</div>', liveBadge('实时读取本地接口'))
      + t1Section(h)
      + (can('supply:read') ? section('工厂供货与配送',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>原材料采购（模拟余额/模拟扫码付款，非真实收款；人民币 RMB）与顾客收银对账独立。计划时间为模拟时效，完成情况以门店签收为准。总览仅列待总部处理的采购单，全部采购单见「采购管理」。</span></div>'
        + inventoryView(supply?.inventory, names)
        + '<div class="pad">' + (b.todo.length ? supplyOrders(b.todo, 'hq', names, intents, can) : blank('暂无待总部处理的原料采购单。')) + '</div>'
        + '<div class="pad"><button type="button" class="ghost" data-nav="purchase">查看全部采购单 →</button></div>', '<span class="pill">人民币 RMB</span>') : '');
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
    supply_reship_receipt: '补发签收入库',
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
      + section('入库批次记录与临期/过期预警（模拟）',
        (() => {
          const bs = invs.flatMap(x => rowsOf(x.batches).map(b => ({ ...b, storeName: names(x.storeId) })));
          const alerts = Array.isArray(lowAlerts.expiringBatches)
            ? lowAlerts.expiringBatches.map(b => ({ ...b, storeName: b.storeName || names(b.storeId) }))
            : invs.flatMap(x => rowsOf(x.expiringBatches).map(b => ({ ...b, storeName: names(x.storeId) })));
          const batchRow = b => [
            '<b>' + E(b.storeName) + '</b>',
            E(b.name),
            E(b.batchNo),
            '<span class="num">' + E(b.receivedQty ?? b.qty) + ' ' + E(b.unit || '') + '</span>',
            E(b.productionDate),
            E(b.shelfLifeDays) + '天',
            E(b.expiryDate),
            '<span class="pill ' + (b.expired ? 'pill-accent' : b.expiringSoon ? 'pill-warn' : 'pill-open') + '">'
              + (b.expired ? '已过期' : b.expiringSoon ? '临期 ' + E(b.daysLeft) + '天' : '距到期 ' + E(b.daysLeft) + '天')
              + '</span>'
          ];
          const cols = ['门店', '品目', '批次号', '入库数量（记录）', '生产日期', '保质期', '到期日期', '保质期状态'];
          return '<div class="info-box small" style="margin-bottom:12px">以下为采购签收生成的<b>入库批次记录</b>（模拟，按北京时间计算生产/到期日期）。预警基于全部有效入库批次计算，不受最近 50 条展示上限影响；数量为历史入库记录量，不代表批次实际剩余库存。</div>'
            + (alerts.length
              ? '<div class="card" style="margin-bottom:12px" data-hq-expiring-alerts="' + E(alerts.length) + '"><span class="pill pill-accent">临期/过期入库批次记录 ' + E(alerts.length) + ' 批（全量统计）</span></div>'
                + table(cols, alerts.map(batchRow), '暂无临期或过期入库批次记录。', ' data-table="expiring-batches"')
              : '')
            + (bs.length
              ? '<h3 style="margin:12px 0 8px">最近入库批次记录（各店最多展示最近 50 条）</h3>'
                + table(cols, bs.map(batchRow), '暂无入库批次记录。', ' data-table="batches"')
              : blank('暂无入库批次记录（模拟），采购签收后自动生成。'));
        })(),
        liveBadge('/api/supply/overview · 全量入库批次记录'))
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
    const reshipPendingDiscrepancies = discrepancies.filter(d => d.status === 'reship_pending');

    return headerCard('采购管理', h, '门店原料采购单（B2B，与顾客收银独立）：总部审批流、按门店应付账款汇总（人民币 RMB）、签收差异闭环与配送调度', { withDate: false })
      + '<div class="grid-4 pad">'
      + kpi('待总部审批', '<span class="' + (b.pending_approval.length ? 'price' : '') + '">' + E(b.pending_approval.length) + ' 单</span>', '<span class="small">未批准不得付款/备货</span>')
      + kpi('采购总额（已批准 · 人民币 RMB）', '<span class="price">' + fmt(apTotals.totalPurchaseFen || 0) + '</span>', '<span class="small">有效采购 ' + E(apTotals.approvedOrderCount || 0) + ' 单</span>')
      + kpi('应付待付（人民币 RMB）', '<span class="price">' + fmt(apTotals.unpaidFen || 0) + '</span>', '<span class="small">净已付 ' + fmt(apTotals.paidFen || 0) + '</span>')
      + kpi('待处理签收差异', '<span class="' + (pendingDiscrepancies.length ? 'price' : '') + '">' + E(pendingDiscrepancies.length) + ' 单</span>', '<span class="small">差异总额 ' + fmt(apTotals.discrepancyFen || 0) + (reshipPendingDiscrepancies.length ? ' · 待门店补发签收 ' + E(reshipPendingDiscrepancies.length) + ' 单' : '') + '</span>')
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
              + (can('procurement:approve') ? '<button type="button" class="primary" data-supply="approve" data-id="' + O(o, 'id') + '">批准采购</button>'
              + '<button type="button" class="danger" data-supply="reject" data-id="' + O(o, 'id') + '">驳回采购</button>' : '')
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
              + ' · 已确认冲销 ' + fmt(r.offsetConfirmedFen)
              + ' · 已补发待签收 ' + fmt(r.reshipPendingFen)
              + ' · 补发已签收 ' + fmt(r.reshipReceivedFen)
              + ' · 核实闭环（不冲销） ' + fmt(r.closedNoOffsetDiscrepancyFen) + '</span>'
          ]).concat(apStores.length ? [[
            '<b>全门店合计</b>',
            '<span class="pill">人民币 RMB</span>',
            '<span class="num"><b>' + E(apTotals.approvedOrderCount || 0) + ' 单</b></span>',
            '<span class="num price"><b>' + fmt(apTotals.totalPurchaseFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(apTotals.paidFen || 0) + '</b></span>',
            '<span class="num price"><b>' + fmt(apTotals.unpaidFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(apTotals.discrepancyFen || 0) + '</b></span>',
            '<span class="small">待处理 ' + fmt(apTotals.pendingDiscrepancyFen || 0)
              + ' · 已确认冲销 ' + fmt(apTotals.offsetConfirmedFen || 0)
              + ' · 已补发待签收 ' + fmt(apTotals.reshipPendingFen || 0)
              + ' · 补发已签收 ' + fmt(apTotals.reshipReceivedFen || 0)
              + ' · 核实闭环（不冲销） ' + fmt(apTotals.closedNoOffsetDiscrepancyFen || 0) + '</span>'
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
            '<span class="pill ' + ((d.status === 'pending' || d.status === 'reship_pending') ? 'pill-warn' : 'pill-open') + '">' + discrepancyState(d.status) + '</span>',
            '<div class="small">门店：' + E(d.note || '—') + '</div>'
              + (d.resolutionNote ? '<div class="small">总部：' + E(d.resolutionNote) + '</div>' : '')
              + (d.reshipReceivedAt ? '<div class="small">补发签收：' + E(cnTime(d.reshipReceivedAt)) + (d.reshipReceiptNote ? ' · ' + E(d.reshipReceiptNote) : '') + '</div>' : ''),
            d.status === 'pending'
              ? '<div class="row">'
                + (d.paymentStatus === 'paid' && supplyActionAllowed(can, 'offset_confirmed')
                  ? '<button type="button" class="danger" data-supply="offset_confirmed" data-id="' + O(d, 'orderId') + '">确认冲销</button>'
                  : '')
                + (supplyActionAllowed(can, 'reshipped') ? '<button type="button" class="primary" data-supply="reshipped" data-id="' + O(d, 'orderId') + '">已补发</button>' : '')
                + '</div>'
              : (d.status === 'reship_pending'
                ? '<span class="small">已补发 · 待门店签收入库后闭环</span>'
                : '<span class="small">已闭环' + (d.resolvedAt ? ' · ' + E(cnTime(d.resolvedAt)) : '') + '</span>')
          ]),
          '当前无短少或破损签收差异单。',
          ' data-table="purchase-discrepancies"'
        ),
        liveBadge('待处理 / 已确认冲销 / 已补发待签收 / 补发已签收 / 核实闭环（不冲销）'))
      + section('全部采购单与配送调度',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>模拟余额/模拟扫码付款（非真实收款；人民币 RMB）。配送节点为模拟时效，完成以门店签收为准。</span></div>'
        + '<div class="row filter-bar" role="tablist" aria-label="采购单筛选">'
        + PURCHASE_FILTERS.map(([id, label]) => '<button type="button" class="' + (id === filter ? 'on' : 'ghost') + '" data-purchase-filter="' + id + '"' + (id === filter ? ' aria-pressed="true"' : '') + '>' + label + '（' + E(b[id].length) + '）</button>').join('')
        + '</div>'
        + '<div class="pad">' + supplyOrders(list, 'hq', names, intents, can) + '</div>', liveBadge('/api/supply/overview · 人民币 RMB'));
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
            can('orders:refund') && refundable.includes(o.status) ? '<button type="button" class="danger" data-refund="' + O(o, 'id') + '">模拟退款</button>' : '<span class="small">—</span>'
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
      + (can('supply:read') ? section('原料采购资金（B2B，与顾客收银独立）',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>门店向工厂的原料采购款为模拟余额/模拟扫码付款，非真实收款；以下为按采购单只读汇总，不参与顾客收银 T+1 结算。</span></div>'
        + '<div class="grid-3">'
        + kpi('已模拟付款采购单', E(supPaid.length) + ' 单')
        + kpi('采购付款合计', fmt(supPaidFen))
        + kpi('短少/取消模拟冲销合计', fmt(supRefundFen))
        + '</div>', liveBadge('/api/supply/overview')) : '');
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
        '<form class="card banner-editor stack" id="banner">' + (can('hq:banner') ? '' : '<fieldset disabled><legend>只读 · 无宣传编辑权限</legend>')
        + [['kicker', '眉题'], ['title', '主标题'], ['subtitle', '副标题'], ['cta', '按钮文字']].map(([k, t]) =>
          '<label>' + t + '<input required name="' + k + '" maxlength="80" value="' + O(b, k) + '"></label>').join('')
        + '<label class="check-line"><input type="checkbox" name="active" ' + (b.active ? 'checked' : '') + '> <span>展示顾客端首页品牌横幅</span></label>'
        + '<div><button type="submit" class="primary">保存宣传设置</button></div>'
        + (can('hq:banner') ? '' : '</fieldset>') + '</form>', liveBadge('已接本地接口 /api/hq/banner'))
      + protoBanner('会员等级、积分与优惠券为界面原型；真实微信用户身份认证规划于 v0.6，当前顾客端无会员账户。')
      + protoSection('会员等级', table(
        ['等级', '升级条件（示例）', '权益（示例）', '会员数（示例）'],
        [['示例·普通会员', '注册即得', '生日赠卤蛋', '—'], ['示例·银卡', '累计消费满 ' + fmt(20000), '9.5 折', '—'], ['示例·金卡', '累计消费满 ' + fmt(80000), '9 折 + 免费加粉', '—']].map(r => r.map(E))
      ))
      + protoSection('优惠券活动 · 规则草案', table(
        ['活动', '面额（示例）', '门槛（示例）', '适用门店（示例）', '有效期口径（示例）', '状态'],
        [['示例·新客立减', fmt(300), '满 ' + fmt(2000), '全部门店', '领取后 7 天', '草稿 · 未发放'], ['示例·周三粉丝日', fmt(500), '满 ' + fmt(3000), '直营试点', '每周三营业时段', '草稿 · 未发放']].map(r => r.map(E))
      ) + '<div class="card stack"><b>上线前待确认的经营规则</b><p class="soft">上表仅供规则讨论：不是已批准的优惠，也不代表系统已具备发券、核销或储值能力。</p>'
        + '<ul><li>发券主体及适用门店清单：待业主确认，不默认直营和加盟通用。</li><li>有效期：固定时间或领取后相对期限；时区、活动截止及营业时段边界待确认。</li>'
        + '<li>叠加、适用商品、每人限领/限用、退款后权益处理：待确认。</li><li>发放记录、锁定、核销和释放：未接真实服务；尚无真实会员账户或券实例可查。</li></ul></div>'
        + '<div class="row pad">' + protoButton('新建活动') + protoButton('发放优惠券') + '</div>');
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
      + protoBanner('员工权限模块为界面原型。当前真实权限由服务端已授权角色与数据范围决定；总部管理员不默认拥有资金权限。本模块示例不是授权依据，不修改真实角色。')
      + protoSection('角色权限矩阵（示例）', table(
        ['角色', '数据范围', '订单', '财务', '采购调度', '配送'],
        roles.map(r => r.map(E))
      ))
      + protoSection('员工账号（示例）', table(
        ['姓名', '角色', '所属', '状态'],
        [['示例·员工甲', '店长', '示例门店', '启用'], ['示例·员工乙', '店员', '示例门店', '启用'], ['示例·员工丙', '配送员', '工厂配送', '停用']].map(r => r.map(E))
      ) + '<div class="row pad">' + protoButton('新增员工') + protoButton('重置密码') + '</div>');
  }

  const REPORT_TABS = [
    ['all', '全部报表'],
    ['sales', '销售报表'],
    ['procurement', '采购报表'],
    ['inventory', '库存报表'],
    ['comparison', '门店对比']
  ];
  const COMPARE_SORTS = [
    ['revenue', '按营收排行'],
    ['orders', '按单量排行'],
    ['avgOrder', '按客单价排行']
  ];

  function reportsView(h, report) {
    const r = report || {};
    const sales = r.sales || { byDate: [], byStore: [], byDateStore: [], totals: {} };
    const salesTotals = sales.totals || {};
    const byDate = rowsOf(sales.byDate);
    const byStore = rowsOf(sales.byStore);
    const procurement = r.procurement || { stores: [], totals: {} };
    const procStores = rowsOf(procurement.stores);
    const procTotals = procurement.totals || {};
    const inv = r.inventory || { summary: {}, stores: [], items: [], lowStockItems: [] };
    const invSummary = inv.summary || {};
    const invItems = rowsOf(inv.items);
    const lowStockItems = rowsOf(inv.lowStockItems);
    const comp = r.comparison || { stores: [], rankings: {}, totals: {} };
    const compTotals = comp.totals || {};
    const compRows = reportFilter.compareSort === 'orders'
      ? rowsOf(comp.rankings?.byOrderCount)
      : reportFilter.compareSort === 'avgOrder'
        ? rowsOf(comp.rankings?.byAvgOrder)
        : rowsOf(comp.rankings?.byRevenue || comp.stores);

    const tab = REPORT_TABS.some(([id]) => id === reportFilter.tab) ? reportFilter.tab : 'all';
    const show = id => tab === 'all' || tab === id;
    const option = (v, label, cur) => '<option value="' + E(v) + '"' + (v === cur ? ' selected' : '') + '>' + label + '</option>';
    const exportBtn = (type, label) => '<button type="button" class="ghost" data-export-csv="' + E(type) + '">' + E(label) + '</button>';

    const maxDaily = Math.max(1, ...byDate.map(d => Math.max(0, d.netSalesFen || 0)));
    const salesTrendHtml = byDate.length
      ? '<div class="card bar-chart" aria-label="按日净营业额趋势（真实模拟数据）" style="margin-bottom:14px">'
        + byDate.map(d => {
          const pct = d.netSalesFen > 0 ? Math.max(6, Math.round((d.netSalesFen / maxDaily) * 100)) : 4;
          return '<div class="bar-col">'
            + '<div class="bar bar-live" style="height:' + pct + '%"></div>'
            + '<span class="small">' + E(d.date) + '</span>'
            + '<span class="small num">' + fmt(d.netSalesFen) + '</span>'
            + '</div>';
        }).join('')
        + '</div>'
      : '';

    const salesSection = show('sales')
      ? section('销售报表（按日 / 按门店 · 人民币 RMB）',
        '<div class="row-between" style="margin-bottom:12px">'
        + '<span class="small">口径：付款订单数与营业额按收银账本收款营业日统计，退款按退款营业日统计；客单价 = 营业额 ÷ 付款订单数（四舍五入至整数分）。</span>'
        + '<div class="row">'
        + exportBtn('sales_daily', '导出按日销售 CSV')
        + exportBtn('sales_store', '导出按门店销售 CSV')
        + exportBtn('sales', '导出按日门店明细 CSV')
        + '</div>'
        + '</div>'
        + salesTrendHtml
        + '<h3 style="margin:8px 0">按日汇总</h3>'
        + table(
          ['营业日期', '付款订单数', '退款单数', '营业额（元）', '退款金额（元）', '净营业额（元）', '客单价（元）'],
          byDate.map(d => [
            '<b>' + E(d.date) + '</b>',
            '<span class="num">' + E(d.orderCount) + ' 单</span>',
            '<span class="num">' + E(d.refundCount) + ' 单</span>',
            '<span class="num">' + fmt(d.salesFen) + '</span>',
            '<span class="num">' + fmt(d.refundsFen) + '</span>',
            '<span class="num price">' + fmt(d.netSalesFen) + '</span>',
            '<span class="num">' + fmt(d.avgOrderFen) + '</span>'
          ]).concat(byDate.length ? [[
            '<b>合计</b>',
            '<span class="num"><b>' + E(salesTotals.orderCount || 0) + ' 单</b></span>',
            '<span class="num"><b>' + E(salesTotals.refundCount || 0) + ' 单</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.salesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.refundsFen || 0) + '</b></span>',
            '<span class="num price"><b>' + fmt(salesTotals.netSalesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.avgOrderFen || 0) + '</b></span>'
          ]] : []),
          '所选筛选条件下暂无按日销售数据。',
          ' data-table="report-sales-daily"'
        )
        + '<h3 style="margin:16px 0 8px">按门店汇总</h3>'
        + table(
          ['门店', '类型', '付款订单数', '退款单数', '营业额（元）', '退款金额（元）', '净营业额（元）', '客单价（元）'],
          byStore.map(s => [
            '<b>' + E(s.storeName || names(s.storeId)) + '</b>',
            '<span class="pill">' + E(s.storeKind || '—') + '</span>',
            '<span class="num">' + E(s.orderCount) + ' 单</span>',
            '<span class="num">' + E(s.refundCount) + ' 单</span>',
            '<span class="num">' + fmt(s.salesFen) + '</span>',
            '<span class="num">' + fmt(s.refundsFen) + '</span>',
            '<span class="num price">' + fmt(s.netSalesFen) + '</span>',
            '<span class="num">' + fmt(s.avgOrderFen) + '</span>'
          ]).concat(byStore.length ? [[
            '<b>合计</b>',
            '<span class="pill">人民币 RMB</span>',
            '<span class="num"><b>' + E(salesTotals.orderCount || 0) + ' 单</b></span>',
            '<span class="num"><b>' + E(salesTotals.refundCount || 0) + ' 单</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.salesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.refundsFen || 0) + '</b></span>',
            '<span class="num price"><b>' + fmt(salesTotals.netSalesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(salesTotals.avgOrderFen || 0) + '</b></span>'
          ]] : []),
          '暂无门店销售数据。',
          ' data-table="report-sales-store"'
        ),
        liveBadge('/api/hq/reports · 销售口径'))
      : '';

    const procurementSection = show('procurement')
      ? section('采购报表（按门店采购额、已付待付、差异 · 人民币 RMB）',
        '<div class="row-between" style="margin-bottom:12px">'
        + '<span class="small">口径：仅统计总部已批准且未取消的原料采购单（待审批、已驳回与已取消不计入应付）；净已付 = 累计实付 − 已确认冲销，净应付 = 已付 + 待付。</span>'
        + '<div class="row">' + exportBtn('procurement', '导出采购报表 CSV') + '</div>'
        + '</div>'
        + table(
          ['门店', '类型', '有效单数', '采购总额（元）', '已付净额（元）', '待付金额（元）', '差异总额（元）', '差异状态明细', '净应付（元）'],
          procStores.map(p => [
            '<b>' + E(p.storeName || names(p.storeId)) + '</b>'
              + (p.pendingApprovalCount > 0 ? '<div class="small">另有待审 ' + E(p.pendingApprovalCount) + ' 单（' + fmt(p.pendingApprovalFen) + '）</div>' : ''),
            '<span class="pill">' + E(p.storeKind || '—') + '</span>',
            '<span class="num">' + E(p.approvedOrderCount) + ' 单</span>',
            '<span class="num price">' + fmt(p.totalPurchaseFen) + '</span>',
            '<span class="num">' + fmt(p.paidFen) + '</span>',
            '<span class="num price">' + fmt(p.unpaidFen) + '</span>',
            '<span class="num">' + fmt(p.discrepancyFen) + '</span>',
            '<span class="small">待处理 ' + fmt(p.pendingDiscrepancyFen)
              + ' · 已确认冲销 ' + fmt(p.offsetConfirmedFen)
              + ' · 已补发待签收 ' + fmt(p.reshipPendingFen)
              + ' · 补发已签收 ' + fmt(p.reshipReceivedFen)
              + ' · 核实闭环（不冲销） ' + fmt(p.closedNoOffsetDiscrepancyFen) + '</span>',
            '<span class="num price">' + fmt(p.netPayableFen) + '</span>'
          ]).concat(procStores.length ? [[
            '<b>全门店合计</b>',
            '<span class="pill">人民币 RMB</span>',
            '<span class="num"><b>' + E(procTotals.approvedOrderCount || 0) + ' 单</b></span>',
            '<span class="num price"><b>' + fmt(procTotals.totalPurchaseFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(procTotals.paidFen || 0) + '</b></span>',
            '<span class="num price"><b>' + fmt(procTotals.unpaidFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(procTotals.discrepancyFen || 0) + '</b></span>',
            '<span class="small">待处理 ' + fmt(procTotals.pendingDiscrepancyFen || 0)
              + ' · 已确认冲销 ' + fmt(procTotals.offsetConfirmedFen || 0)
              + ' · 已补发待签收 ' + fmt(procTotals.reshipPendingFen || 0)
              + ' · 补发已签收 ' + fmt(procTotals.reshipReceivedFen || 0)
              + ' · 核实闭环（不冲销） ' + fmt(procTotals.closedNoOffsetDiscrepancyFen || 0) + '</span>',
            '<span class="num price"><b>' + fmt(procTotals.netPayableFen || 0) + '</b></span>'
          ]] : []),
          '暂无采购报表数据。',
          ' data-table="report-procurement"'
        ),
        liveBadge('/api/hq/reports · B2B 采购应付口径'))
      : '';

    const inventorySection = show('inventory')
      ? section('库存报表（原料库存与低库存清单 · 实时快照）',
        '<div class="row-between" style="margin-bottom:12px">'
        + '<span class="small">口径：按门店统计鲜切河粉（克）与配菜/配方原料（整数单位）的账面库存、待付款占用、当前可用及安全阈值预警。</span>'
        + '<div class="row">'
        + exportBtn('inventory', '导出原料库存 CSV')
        + exportBtn('low_stock', '导出低库存清单 CSV')
        + '</div>'
        + '</div>'
        + '<div class="grid-4" style="margin-bottom:12px">'
        + kpi('河粉账面总量', kg(invSummary.totalRiceGrams || 0))
        + kpi('河粉当前可用', '<span class="price">' + kg(invSummary.totalAvailableRiceGrams || 0) + '</span>')
        + kpi('低库存预警项', '<span class="' + (lowStockItems.length ? 'price' : '') + '">' + E(invSummary.lowStockCount || 0) + ' 项</span>')
        + kpi('已售罄 / 涉及门店', E(invSummary.soldOutCount || 0) + ' 项 / ' + E(invSummary.affectedStoreCount || 0) + ' 店')
        + '</div>'
        + '<h3 style="margin:8px 0">原料库存明细</h3>'
        + table(
          ['门店', '原料类型', '原料名称', '账面库存', '待付款占用', '当前可用', '安全阈值', '状态'],
          invItems.map(item => [
            '<b>' + E(item.storeName || names(item.storeId)) + '</b>',
            item.itemType === 'rice' ? '主料（河粉）' : '配菜/配方原料',
            E(item.name),
            '<span class="num">' + formatStockQty(item.stockQty, item.unit, item.itemType) + '</span>',
            '<span class="num">' + formatStockQty(item.heldQty, item.unit, item.itemType) + '</span>',
            '<span class="num' + (item.lowStock ? ' price' : '') + '">' + formatStockQty(item.availableQty, item.unit, item.itemType) + '</span>',
            '<span class="num">' + formatStockQty(item.lowStockThreshold, item.unit, item.itemType) + '</span>',
            item.soldOut
              ? '<span class="pill pill-accent">已售罄</span>'
              : (item.lowStock ? '<span class="pill pill-warn">低库存预警</span>' : '<span class="pill pill-open">正常</span>')
          ]),
          '暂无原料库存数据。',
          ' data-table="report-inventory"'
        )
        + '<h3 style="margin:16px 0 8px">低库存预警清单</h3>'
        + (lowStockItems.length
          ? table(
            ['门店', '原料名称', '当前可用', '待付款占用', '安全阈值', '缺口', '预警级别'],
            lowStockItems.map(item => [
              '<b>' + E(item.storeName || names(item.storeId)) + '</b>',
              E(item.name),
              '<span class="num price">' + formatStockQty(item.availableQty, item.unit, item.itemType) + '</span>',
              '<span class="num">' + formatStockQty(item.heldQty, item.unit, item.itemType) + '</span>',
              '<span class="num">' + formatStockQty(item.lowStockThreshold, item.unit, item.itemType) + '</span>',
              '<span class="num">' + formatStockQty(item.deficitQty, item.unit, item.itemType) + '</span>',
              '<span class="pill ' + (item.soldOut ? 'pill-accent' : 'pill-warn') + '">' + (item.soldOut ? '已售罄' : '低库存预警') + '</span>'
            ]),
            '暂无低库存预警。',
            ' data-table="report-low-stock"'
          )
          : blank('当前所选门店原料库存均高于安全阈值，暂无低库存预警项。')),
        liveBadge('/api/hq/reports · 实时库存快照'))
      : '';

    const comparisonSection = show('comparison')
      ? section('门店对比（营收 / 单量 / 客单价排行 · 人民币 RMB）',
        '<div class="row-between" style="margin-bottom:12px">'
        + '<div class="row filter-bar" role="tablist" aria-label="门店排行维度">'
        + COMPARE_SORTS.map(([id, label]) => '<button type="button" class="' + (reportFilter.compareSort === id ? 'on' : 'ghost') + '" data-compare-sort="' + id + '"' + (reportFilter.compareSort === id ? ' aria-pressed="true"' : '') + '>' + label + '</button>').join('')
        + '</div>'
        + '<div class="row">' + exportBtn('comparison', '导出门店对比 CSV') + '</div>'
        + '</div>'
        + table(
          ['营收排行', '单量排行', '客单价排行', '门店', '类型', '净营收（元）', '营业额（元）', '退款（元）', '付款单量', '客单价（元）', '营收占比'],
          compRows.map(c => [
            '<span class="pill' + (c.revenueRank === 1 ? ' pill-accent' : '') + '">#' + E(c.revenueRank) + '</span>',
            '<span class="pill">#' + E(c.orderCountRank) + '</span>',
            '<span class="pill">#' + E(c.avgOrderRank) + '</span>',
            '<b>' + E(c.storeName || names(c.storeId)) + '</b>',
            '<span class="pill">' + E(c.storeKind || '—') + '</span>',
            '<span class="num price">' + fmt(c.netSalesFen) + '</span>',
            '<span class="num">' + fmt(c.salesFen) + '</span>',
            '<span class="num">' + fmt(c.refundsFen) + '</span>',
            '<span class="num">' + E(c.orderCount) + ' 单</span>',
            '<span class="num">' + fmt(c.avgOrderFen) + '</span>',
            '<span class="num">' + E(fmtBp(c.revenueShareBp)) + '</span>'
          ]).concat(compRows.length ? [[
            '—', '—', '—',
            '<b>全门店合计</b>',
            '<span class="pill">人民币 RMB</span>',
            '<span class="num price"><b>' + fmt(compTotals.netSalesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(compTotals.salesFen || 0) + '</b></span>',
            '<span class="num"><b>' + fmt(compTotals.refundsFen || 0) + '</b></span>',
            '<span class="num"><b>' + E(compTotals.orderCount || 0) + ' 单</b></span>',
            '<span class="num"><b>' + fmt(compTotals.avgOrderFen || 0) + '</b></span>',
            '<span class="num"><b>' + ((compTotals.netSalesFen || 0) > 0 ? '100.00%' : '0.00%') + '</b></span>'
          ]] : []),
          '暂无门店对比数据。',
          ' data-table="report-comparison"'
        ),
        liveBadge('/api/hq/reports · 全门店横向对比'))
      : '';

    return headerCard('经营报表', h, '销售报表、采购报表、库存报表与门店对比排行；全部数据来自本地接口真数据，支持仅总部权限 CSV 导出（人民币 RMB）', { withDate: false })
      + '<div class="sim-banner pad" role="note">'
      + '<span class="sim-tag">模拟/演示</span>'
      + '<span>本报表读取本地模拟账本、B2B 采购应付及实时库存真数据（非真实营收或资金划拨）；所有金额内部以整数分记账、以人民币 RMB（元）展示，导出的 CSV 文件首行附带模拟/演示标记行且仅限已登录总部账号导出。</span>'
      + '</div>'
      + '<div class="card row filter-bar">'
      + '<label class="row" style="margin:0"><span class="soft">开始日期</span><input type="date" id="report-start-date" value="' + E(reportFilter.startDate) + '"></label>'
      + '<label class="row" style="margin:0"><span class="soft">结束日期</span><input type="date" id="report-end-date" value="' + E(reportFilter.endDate) + '"></label>'
      + '<label class="row" style="margin:0"><span class="soft">门店</span><select id="report-store-filter">' + option('', '全部门店', reportFilter.storeId) + stores.map(s => option(s.id, E(s.name), reportFilter.storeId)).join('') + '</select></label>'
      + '<button type="button" class="ghost" id="report-reset-filter">重置筛选</button>'
      + '<div class="row push" role="tablist" aria-label="报表模块切换">'
      + REPORT_TABS.map(([id, label]) => '<button type="button" class="' + (tab === id ? 'on' : 'ghost') + '" data-report-tab="' + id + '"' + (tab === id ? ' aria-pressed="true"' : '') + '>' + label + '</button>').join('')
      + '</div>'
      + '</div>'
      + '<div class="grid-4 pad">'
      + kpi('区间净营业额（人民币 RMB）', '<span class="price">' + fmt(salesTotals.netSalesFen || 0) + '</span>', '<span class="small">收款 ' + fmt(salesTotals.salesFen || 0) + ' · 退款 ' + fmt(salesTotals.refundsFen || 0) + '</span>')
      + kpi('付款订单数 / 客单价', E(salesTotals.orderCount || 0) + ' 单 / ' + fmt(salesTotals.avgOrderFen || 0), '<span class="small">退款单数 ' + E(salesTotals.refundCount || 0) + ' 单</span>')
      + kpi('采购总额 / 待付（人民币 RMB）', '<span class="price">' + fmt(procTotals.totalPurchaseFen || 0) + '</span>', '<span class="small">待付 ' + fmt(procTotals.unpaidFen || 0) + ' · 差异 ' + fmt(procTotals.discrepancyFen || 0) + '</span>')
      + kpi('低库存预警（含售罄）', '<span class="' + (lowStockItems.length ? 'price' : '') + '">' + E(invSummary.lowStockCount || 0) + ' 项</span>', '<span class="small">已售罄 ' + E(invSummary.soldOutCount || 0) + ' 项 · 涉及 ' + E(invSummary.affectedStoreCount || 0) + ' 店</span>')
      + '</div>'
      + salesSection
      + procurementSection
      + inventorySection
      + comparisonSection;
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

  function moduleView(h, supply, ordersRes, reportRes) {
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
      case 'reports': return reportsView(h, reportRes);
      case 'settings': return settingsView(h);
      case 'audit': return auditView(h);
      default: return overviewView(h, supply);
    }
  }

  function hqView(h, supply, ordersRes, reportRes) {
    stores = rowsOf(h.stores || supply?.stores || stores);
    const m = MODULE_BY_ID[activeModule] || MODULE_BY_ID.overview;
    return '<div class="hq-shell">'
      + navView()
      + '<div class="hq-main" data-module="' + m.id + '" data-data="' + m.data + '">'
      + moduleHead(m)
      + moduleView(h, supply, ordersRes, reportRes)
      + '</div>'
      + '</div>';
  }

  async function render(api, check) {
    if (session && !session.token) clearSensitiveData();
    showVerification();
    if (session?.token) {
      try {
        const me = await api('/auth/me');
        check();
        if (me.authenticated !== true || me.role !== 'hq' || !Array.isArray(me.permissions)) clearSensitiveData();
        else {
          if (portalIdentity(session) !== portalIdentity(me)) resetWorkspace();
          session = { ...session, ...me, token: session.token };
          verified = true;
          storage.setItem(SESSION_KEY, JSON.stringify(session));
        }
      } catch {
        check();
        clearSensitiveData();
      }
    }
    renderSessionBar();
    if (!session) {
      screen.innerHTML = loginView();
      return;
    }

    const modules = visibleModules();
    if (!modules.length) {
      screen.innerHTML = blank('当前账号暂无可用总部模块，请联系管理员。');
      return;
    }
    if (!modules.some(m => m.id === activeModule)) {
      activeModule = modules[0].id;
      selectedStoreId = null;
      writeHashModule(activeModule);
    }
    const [h, s, o, rep] = await Promise.all([
      can('hq:read') ? api('/hq?date=' + encodeURIComponent(date || cDate())) : {},
      can('supply:read') && SUPPLY_MODULES.has(activeModule) ? api('/supply/overview') : null,
      can('orders:read') && ORDER_MODULES.has(activeModule) ? api('/orders') : null,
      can('hq:reports') && REPORT_MODULES.has(activeModule) ? api('/hq/reports' + reportQueryParams()) : null
    ]);
    check();
    screen.innerHTML = hqView(h, s, o, rep);
  }

  async function run(f) {
    if (busy) return;
    busy = true;
    const id = ++generation;
    const isCurrent = () => id === generation;
    const { api, check } = scopedPortalApi(() => session?.token || null, isCurrent);
    message.textContent = '';
    try {
      const msg = await f(api, check);
      check();
      const verifying = Boolean(session && !verified);
      await render(api, check);
      check();
      message.textContent = verifying && !verified ? '权限核验失败，请重新登录。' : msg || '';
    } catch (e) {
      if (!isCurrent()) return;
      if (e.status === 401 || e.status === 403) {
        const diag = await diagnoseAuthError(api, e, { hasSession: Boolean(session?.token), expectedRole: 'hq' });
        if (!isCurrent()) return;
        if (diag.kind === 'expired') {
          clearSensitiveData();
          try { await render(api, check); } catch {}
        } else if (diag.kind === 'forbidden') {
          // A live session may have had its permissions narrowed; replace the view
          // from the current server authority rather than retaining stale controls.
          try { await render(api, check); } catch {}
        } else if (diag.kind === 'unknown') {
          // A denied action followed by an unverified /me must not leave private
          // controls and data of a possibly revoked account on screen.
          clearSensitiveData();
          screen.innerHTML = loginView();
        }
        if (isCurrent()) message.textContent = diag.message;
      } else {
        message.textContent = e.message;
      }
    } finally {
      if (isCurrent()) busy = false;
    }
  }

  async function logout() {
    // Logout is never queued behind slow reads or an already submitted mutation.
    // Revoke exactly the old token and clear the local screen immediately.
    const oldToken = session?.token;
    const id = ++generation;
    busy = false;
    clearSensitiveData();
    screen.innerHTML = loginView();
    let logoutErr = null;
    try {
      if (oldToken) await createApi(() => oldToken)('/auth/logout', {});
    } catch (err) { logoutErr = err; }
    if (id !== generation) return;
    message.textContent = logoutErr
      ? '服务端退出未确认（' + (logoutErr.message || '网络异常') + '），已清除本机登录凭证与敏感数据；请在网络恢复后核查或重新登录再退出。'
      : '已退出总部登录。';
  }


  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form) || b.disabled) return;
    if (b.id === 'logout-btn') return logout();
    const d = b.dataset || {};
    if (!verified) return;
    if (d.nav) {
      if (!visibleModules().some(m => m.id === d.nav)) return;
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
    if (d.reportTab) {
      return run(() => { reportFilter.tab = REPORT_TABS.some(([id]) => id === d.reportTab) ? d.reportTab : 'all'; });
    }
    if (d.compareSort) {
      return run(() => { reportFilter.compareSort = COMPARE_SORTS.some(([id]) => id === d.compareSort) ? d.compareSort : 'revenue'; });
    }
    if (b.id === 'report-reset-filter') {
      return run(() => {
        reportFilter.startDate = '';
        reportFilter.endDate = '';
        reportFilter.storeId = '';
        reportFilter.tab = 'all';
        reportFilter.compareSort = 'revenue';
      });
    }
    if (d.exportCsv) {
      return run(async (api, check) => {
        const out = await downloadReportCsv(d.exportCsv, check);
        return '已导出 CSV 报表（模拟/演示 · 人民币元）：' + out.filename;
      });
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
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async (api, check) => {
      demand('orders:refund');
      const refunded = await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return refunded.inventoryRestored
        ? '已完成模拟退款（未制作订单，原料库存已自动回补）。'
        : '已完成模拟退款（已制作/已完成订单仅记财务退款，原料库存不自动回补）。';
    });
    if (b.id === 'settle') return run(async (api, check) => {
      demand('hq:settle');
      const r = await api('/hq/settle', { date: cDate() });
      return '模拟结算已完成，生成 ' + (r.batches?.length || 0) + ' 条模拟批次。';
    });
  });

  document.addEventListener('click', e => {
    if (!verified) return;
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action, nodeId] = b.dataset.supply.split(':');
    if (!supplyActionAllowed(can, action)) return;
    const id = b.dataset.id;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
    if (action === 'approve') {
      return run(async (api, check) => {
        await api(rootPath + '/approval', { action: 'approve' });
        return '采购单已批准，门店现可执行模拟付款。';
      });
    }
    if (action === 'reject') {
      const reason = prompt('请填写驳回原因（必填，门店可见）');
      if (!reason || !String(reason).trim()) return;
      return run(async (api, check) => {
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
      return run(async (api, check) => {
        await api(rootPath + '/discrepancy', { action, note: String(note).trim() });
        return action === 'offset_confirmed'
          ? '差异单已确认冲销（模拟退款已登记）。'
          : '差异单已标记为已补发（待门店签收入库后闭环）。';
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
    return run(async (api, check) => {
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
    if (!verified) return;
    const t = e.target;
    if (t?.id === 'date' && t.value) return run(() => { date = t.value; });
    const key = { 'order-store-filter': 'storeId', 'order-status-filter': 'status', 'order-channel-filter': 'channel' }[t?.id];
    if (key) return run(() => { orderFilter[key] = String(t.value || ''); });
    const repKey = { 'report-start-date': 'startDate', 'report-end-date': 'endDate', 'report-store-filter': 'storeId' }[t?.id];
    if (repKey) return run(() => { reportFilter[repKey] = String(t.value || ''); });
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.id === 'hq-login') {
      return run(async (api, check) => {
        const res = await api('/auth/hq/login', {
          username: String(fd.get('username') || ''),
          password: String(fd.get('password') || '')
        });
        verified = false;
        resetWorkspace();
        saveSession(res);
        showVerification();
        return '已登录总部运营端。';
      });
    }
    if (f.id === 'banner') {
      if (!verified) return;
      return run(async (api, check) => {
        const payload = Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'active').concat([['active', fd.has('active')]]));
        demand('hq:banner');
        await api('/hq/banner', payload);
        return '首页宣传横幅已保存。';
      });
    }
  });

  run(() => {});
})(globalThis);
