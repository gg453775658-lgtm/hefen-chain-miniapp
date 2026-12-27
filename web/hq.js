'use strict';
(function initHq(root) {
  const {
    fmt, E, O, rowsOf, cDate, state, createApi, diagnoseAuthError, safeStorage, section, blank,
    orderCards, inventoryView, supplyOrders
  } = root.HF;

  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const sessionBar = document.querySelector('#session-bar');
  const storage = safeStorage('sessionStorage');
  const SESSION_KEY = 'hfHqSession';

  let session = null;
  try {
    const raw = storage.getItem(SESSION_KEY);
    if (raw) session = JSON.parse(raw);
  } catch { session = null; }

  const api = createApi(() => session?.token || null);

  let stores = [];
  let date = '';
  let selectedStoreId = null;
  let busy = false;
  const intents = Object.create(null);

  const names = id => stores.find(x => x.id === id)?.name || id;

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
    for (const k of Object.keys(intents)) delete intents[k];
    if (screen) screen.innerHTML = '';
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
      + '<p class="soft">登录后可查看全部门店账本、执行 T+1 模拟结算与工厂供货调度。</p>'
      + '</div>'
      + '<label>总部账号<input name="username" required autocomplete="username" placeholder="请输入总部账号"></label>'
      + '<label>登录密码<input name="password" type="password" required autocomplete="current-password" placeholder="请输入登录密码"></label>'
      + '<div class="info-box small">总部账号通过环境变量 <code>HQ_USER</code> / <code>HQ_PASS</code> 独立配置（不得与门店、配送共用密码）；未配置时仅在开启 <code>DEMO_MODE=1</code> 的本机演示模式下启用默认账号，详见项目 README。</div>'
      + '<button type="submit" class="primary">登录总部运营端</button>'
      + '</form>'
      + '</div>';
  }

  function summarizeStore(store, h) {
    const orders = rowsOf(h.orders).filter(x => x.storeId === store.id);
    const ledger = rowsOf(h.ledger).filter(x => x.storeId === store.id);
    const salesFen = ledger.filter(x => x.type === 'sale').reduce((a, x) => a + x.amountFen, 0);
    const refundsFen = -ledger.filter(x => x.type === 'refund').reduce((a, x) => a + x.amountFen, 0) || 0;
    const netSalesFen = salesFen - refundsFen;
    const orderStatusById = new Map(orders.map(o => [o.id, o.status]));
    const refundedIdsInLedger = new Set(ledger.filter(x => x.type === 'refund').map(x => x.orderId));
    const unallocatedNetFen = ledger.reduce((sumFen, row) => {
      if (row.allocatedBatchId) return sumFen;
      if (row.type === 'sale' && orderStatusById.get(row.orderId) === 'refunded' && !refundedIdsInLedger.has(row.orderId)) {
        return sumFen;
      }
      return sumFen + row.amountFen;
    }, 0);
    const pendingFen = Math.max(0, unallocatedNetFen);
    return {
      store,
      orders,
      ledger,
      orderCount: orders.length,
      salesFen,
      refundsFen,
      netSalesFen,
      pendingFen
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
      + '<div class="store-metric"><span class="small">当日订单数</span><span class="store-metric-val">' + E(stat.orderCount) + ' 单</span></div>'
      + '<div class="store-metric"><span class="small">有效收银（元）</span><span class="store-metric-val price">' + fmt(stat.netSalesFen) + '</span></div>'
      + '<div class="store-metric"><span class="small">模拟退款</span><span class="store-metric-val">' + fmt(stat.refundsFen) + '</span></div>'
      + '<div class="store-metric"><span class="small">待结算金额</span><span class="store-metric-val price">' + fmt(stat.pendingFen) + '</span></div>'
      + '</div>'
      + '</button>';
  }

  function storeDetailView(h, stat) {
    const meta = [stat.store.kind, stat.store.address].filter(Boolean).map(E).join(' · ');
    return '<div class="row-between card">'
      + '<div class="row">'
      + '<button type="button" class="ghost" id="back-hq" data-back-hq="1">← 返回总部首页</button>'
      + '<div>'
      + '<h1>' + E(stat.store.name) + ' · 门店详情</h1>'
      + '<span class="soft">' + (meta ? meta + ' · ' : '') + '对账日期 ' + E(h.date || date) + '（结算币种：人民币 RMB）</span>'
      + '</div>'
      + '</div>'
      + '<label class="row" style="margin:0"><span class="soft">对账日期</span><input type="date" id="date" value="' + E(h.date || date) + '"></label>'
      + '</div>'
      + '<div class="grid-4 pad">'
      + '<div class="card kpi-card"><span class="small">当日订单数</span><div class="kpi-value">' + E(stat.orderCount) + ' 单</div></div>'
      + '<div class="card kpi-card"><span class="small">有效收银（人民币 RMB）</span><div class="kpi-value price">' + fmt(stat.netSalesFen) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">模拟退款（人民币 RMB）</span><div class="kpi-value">' + fmt(stat.refundsFen) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">待结算金额（人民币 RMB）</span><div class="kpi-value price">' + fmt(stat.pendingFen) + '</div></div>'
      + '</div>'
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

  function hqHomeView(h, supply) {
    const b = h.banner || {};
    const batches = rowsOf(h.batches);
    const total = h.orders?.filter(x => ['paid', 'preparing', 'ready', 'completed'].includes(x.status)).reduce((a, x) => a + x.totalFen, 0) || 0;
    const storeStats = stores.map(st => summarizeStore(st, h));

    return '<div class="row-between card">'
      + '<div><h1>总部运营</h1><span class="soft">按门店汇总收银对账、T+1 模拟结算与工厂供货调度（结算币种：人民币 RMB）</span></div>'
      + '<label class="row" style="margin:0"><span class="soft">对账日期</span><input type="date" id="date" value="' + E(h.date || date) + '"></label>'
      + '</div>'
      + '<div class="grid-4 pad">'
      + '<div class="card kpi-card"><span class="small">当日有效收银金额（人民币 RMB）</span><div class="kpi-value price">' + fmt(h.summary?.netSalesFen ?? total) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">当日订单数</span><div class="kpi-value">' + E(h.orders?.length || 0) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">当日模拟退款（人民币 RMB）</span><div class="kpi-value">' + fmt(h.summary?.refundsFen || 0) + '</div></div>'
      + '<div class="card kpi-card"><span class="small">预计次日结算日（模拟）</span><div class="kpi-value">' + O(h, 'nextDate') + '</div></div>'
      + '</div>'
      + section('门店汇总', storeStats.length
        ? '<div class="grid">' + storeStats.map(storeSummaryCard).join('') + '</div>'
        : blank('暂无门店汇总数据。'), '<span class="pill">共 ' + E(storeStats.length) + ' 家门店 · 点击查看流水与订单 · 人民币 RMB</span>')
      + section('T+1 结算演示',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>结算币种：人民币 RMB（元）。结算对象为对账日已付款未退款订单，模拟生成结算批次，次日（预计结算日：' + O(h, 'nextDate') + '）为预计结算日，非真实到账。</span></div>'
        + '<div class="info-box small t1-explain"><strong>T+1 结算说明：</strong>结算对象为对账日已付款未退款订单，运行后按门店模拟生成结算批次，次日为预计结算日，非真实到账；总部流水与模拟批次可见不代表真实资金划拨。'
        + (h.summary?.pendingFen > 0 ? ' 当前前序未结营业日待模拟结算合计：<b>' + fmt(h.summary.pendingFen) + '</b>。' : '')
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
        + '</div>', '<span class="pill">人民币 RMB</span>')
      + section('工厂供货与配送',
        '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>原材料采购（模拟余额/模拟扫码付款，非真实收款；人民币 RMB）与顾客收银对账独立。计划时间为模拟时效，完成情况以门店签收为准。</span></div>'
        + inventoryView(supply?.inventory, names)
        + '<div class="pad">' + supplyOrders(supply?.orders, 'hq', names, intents) + '</div>', '<span class="pill">人民币 RMB</span>')
      + section('首页宣传管理',
        '<form class="card banner-editor stack" id="banner">'
        + [['kicker', '眉题'], ['title', '主标题'], ['subtitle', '副标题'], ['cta', '按钮文字']].map(([k, t]) =>
          '<label>' + t + '<input required name="' + k + '" maxlength="80" value="' + O(b, k) + '"></label>').join('')
        + '<label class="check-line"><input type="checkbox" name="active" ' + (b.active ? 'checked' : '') + '> <span>展示顾客端首页品牌横幅</span></label>'
        + '<div><button type="submit" class="primary">保存宣传设置</button></div>'
        + '</form>');
  }

  function hqView(h, supply) {
    stores = rowsOf(h.stores || supply?.stores || stores);
    if (selectedStoreId) {
      const activeStore = stores.find(s => s.id === selectedStoreId);
      if (activeStore) return storeDetailView(h, summarizeStore(activeStore, h));
      selectedStoreId = null;
    }
    return hqHomeView(h, supply);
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

    const [h, s] = await Promise.all([
      api('/hq?date=' + encodeURIComponent(date || cDate())),
      api('/supply/overview')
    ]);
    screen.innerHTML = hqView(h, s);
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
    if (!b || (b.type === 'submit' && b.form)) return;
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
    if (d.storeDetail) {
      return run(() => { selectedStoreId = d.storeDetail; });
    }
    if (b.id === 'back-hq' || d.backHq) {
      return run(() => { selectedStoreId = null; });
    }
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async () => {
      await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return '已完成模拟退款。';
    });
    if (b.id === 'settle') return run(async () => {
      const r = await api('/hq/settle', { date: cDate() });
      return '模拟结算已完成，生成 ' + (r.batches?.length || 0) + ' 条模拟批次。';
    });
  });

  document.addEventListener('click', e => {
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action, nodeId] = b.dataset.supply.split(':');
    const id = b.dataset.id;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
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
    const t = e.target;
    if (t?.id === 'date' && t.value) return run(() => { date = t.value; });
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
      return run(async () => {
        const payload = Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'active').concat([['active', fd.has('active')]]));
        await api('/hq/banner', payload);
        return '首页宣传横幅已保存。';
      });
    }
  });

  run(() => {});
})(globalThis);
