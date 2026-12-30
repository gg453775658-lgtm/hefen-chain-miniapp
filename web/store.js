'use strict';
(function initStore(root) {
  const {
    fmt, E, O, rowsOf, uuid, cnTime, createApi, diagnoseAuthError, hasPermission, portalIdentity, scopedPortalApi, supplyActionAllowed, safeStorage, section,
    menuGrid, cartSection, addCartItem, syncProductCardPrice,
    orderCards, formatStockQty, inventoryView, supplyOrders
  } = root.HF;

  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const sessionBar = document.querySelector('#session-bar');
  const storage = safeStorage('sessionStorage');
  const local = safeStorage('localStorage');
  const SESSION_KEY = 'hfStoreSession';

  let clientId = local.getItem('hfStoreClient');
  if (!clientId) {
    clientId = 'pos-' + uuid();
    local.setItem('hfStoreClient', clientId);
  }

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
  let catalog = null;
  let cart = [];
  let diningType = 'pickup';
  let tableNo = '';
  let proc = {};
  let procProducts = [];
  let busy = false;
  let posOpen = false;
  const intents = Object.create(null);

  const names = id => (catalog?.stores || stores).find(x => x.id === id)?.name || id;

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
    catalog = null;
    cart = [];
    diningType = 'pickup';
    tableNo = '';
    proc = {};
    procProducts = [];
    posOpen = false;
    for (const k of Object.keys(intents)) delete intents[k];
    if (screen) screen.innerHTML = '';
    renderSessionBar();
  }

  function renderSessionBar() {
    if (!sessionBar) return;
    if (!session) {
      sessionBar.innerHTML = '<span class="small">请先登录门店账号</span>';
      return;
    }
    if (!verified) {
      sessionBar.innerHTML = '<span class="small" role="status">正在核验权限</span>'
        + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
      return;
    }
    sessionBar.innerHTML = '<span class="pill">' + E(session.storeName || names(session.storeId)) + '</span>'
      + '<span class="small">操作员：' + E(session.username) + '</span>'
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
      + '<form id="store-login" class="card auth-card stack field-full">'
      + '<div>'
      + '<h1>门店工作台登录</h1>'
      + '<p class="soft">登录会话与所选门店绑定，仅可查看和操作本店订单、后厨与采购。</p>'
      + '</div>'
      + '<label>所属门店'
      + '<select name="storeId" required>'
      + stores.map(s => '<option value="' + O(s, 'id') + '">' + O(s, 'name') + ' · ' + O(s, 'address') + '</option>').join('')
      + '</select>'
      + '</label>'
      + '<label>门店账号<input name="username" required autocomplete="username" placeholder="请输入门店账号"></label>'
      + '<label>登录密码<input name="password" type="password" required autocomplete="current-password" placeholder="请输入登录密码"></label>'
      + '<div class="info-box small">每家门店须使用独立账号凭证（如 <code>STORE_LONGXU_USER</code> / <code>STORE_LONGXU_PASS</code>、<code>STORE_WANXIU_USER</code> / <code>STORE_WANXIU_PASS</code> 或 <code>STORE_ACCOUNTS</code>）；<code>DEMO_MODE=1</code> 仅开启模拟业务；演示登录仍需显式配置 <code>DEMO_STORE_&lt;门店ID&gt;_USER / DEMO_STORE_&lt;门店ID&gt;_PASS</code>，缺少凭证不启用登录。详见项目 README。</div>'
      + '<button type="submit" class="primary">登录门店工作台</button>'
      + '</form>'
      + '</div>';
  }

  function walletView(w) {
    const amount = typeof w === 'number' ? w : (w?.balanceFen ?? w?.availableFen);
    if (amount == null) return '';
    return '<div class="wallet-card">'
      + '<div class="row-between">'
      + '<span class="sim-tag">模拟/演示</span>'
      + '<span class="pill">人民币 RMB</span>'
      + '</div>'
      + '<div class="small" style="margin-top:8px;color:var(--ink)">门店采购模拟余额（人民币 RMB）</div>'
      + '<div class="wallet-amount">' + fmt(amount) + '</div>'
      + '<p class="small" style="color:var(--ink)">支持模拟余额/模拟扫码付款（非真实收款），与顾客收银及 T+1 演示流水独立。</p>'
      + (w?.entries?.length
        ? '<details class="order-detail"><summary>最近模拟余额变动（人民币 RMB · ' + w.entries.length + ' 条）</summary>'
          + w.entries.slice(-5).reverse().map(x => '<p class="small">'
            + E(cnTime(x.at)) + ' · ' + E(x.kind === 'refund' ? '采购模拟退款' : '采购模拟扣款') + ' · ' + fmt(x.amountFen) + '</p>').join('')
          + '</details>'
        : '')
      + '</div>';
  }

  function quoteView(q) {
    if (!q) return '';
    return '<div class="card">'
      + '<span class="pill">工厂直配排班</span>'
      + '<h3 style="margin-top:8px">预计到店：' + E(q.deliveryDate || '—') + '</h3>'
      + '<p class="soft">'
      + (q.plannedStart && q.plannedEnd ? E(cnTime(q.plannedStart) + ' 至 ' + cnTime(q.plannedEnd)) : '按付款时间锁定窗口')
      + '</p>'
      + '<p class="small">北京时间 · ' + E(q.cutoff || '16:00') + ' 截单</p>'
      + '<p class="small" style="margin-top:6px">配送路线：' + rowsOf(q.nodes).map(n => O(n, 'name')).join(' → ') + '</p>'
      + '</div>';
  }

  function calcProcTotals() {
    let count = 0;
    let totalFen = 0;
    for (const x of procProducts) {
      const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
      count += qty;
      totalFen += qty * x.priceFen;
    }
    return { count, totalFen };
  }

  function storePayablesCard(ap) {
    if (!ap) return '';
    return '<div class="card stack" data-store-ap="1">'
      + '<div class="row-between"><b>本店采购应付概览（人民币 RMB）</b><span class="sim-tag">模拟/演示 · 仅限本店</span></div>'
      + '<div class="grid-4">'
      + '<div><span class="small">已批准采购总额</span><div class="kpi-value price">' + fmt(ap.totalPurchaseFen || 0) + '</div></div>'
      + '<div><span class="small">已付（净）</span><div class="kpi-value">' + fmt(ap.paidFen || 0) + '</div></div>'
      + '<div><span class="small">待付</span><div class="kpi-value price">' + fmt(ap.unpaidFen || 0) + '</div></div>'
      + '<div><span class="small">签收差异金额</span><div class="kpi-value">' + fmt(ap.discrepancyFen || 0) + '</div></div>'
      + '</div>'
      + '<p class="small">仅计入总部已批准且未取消的采购单；待总部审批 ' + E(ap.pendingApprovalCount || 0) + ' 单（' + fmt(ap.pendingApprovalFen || 0) + '）暂不计入应付。</p>'
      + '</div>';
  }

  function procurement(p) {
    procProducts = rowsOf(p.products);
    const { count, totalFen } = calcProcTotals();
    return '<div class="stack">'
      + '<div class="grid">' + walletView(p.wallet) + quoteView(p.quote) + '</div>'
      + storePayablesCard(p.accountsPayable)
      + inventoryView(p.inventory, names)
      + (can('procurement:create') ? '<form id="purchase" class="stack">'
      + '<div class="grid">'
      + procProducts.map(x => {
        const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
        return '<div class="card stack">'
          + '<div>'
          + '<h3>' + O(x, 'name') + '</h3>'
          + '<p class="soft">' + O(x, 'description') + '</p>'
          + '<p class="price">' + fmt(x.priceFen) + ' <span class="small">/ ' + O(x, 'unit') + '</span></p>'
          + '</div>'
          + '<div class="row-between">'
          + '<div class="qty-box">'
          + '<button type="button" class="step-btn ghost" data-proc-step="-1" data-proc-id="' + O(x, 'id') + '" aria-label="减少采购数量">−</button>'
          + '<input class="count" type="number" min="0" max="99" step="1" inputmode="numeric" aria-label="' + O(x, 'name') + ' 采购数量" data-proc="' + O(x, 'id') + '" value="' + qty + '">'
          + '<button type="button" class="step-btn ghost" data-proc-step="1" data-proc-id="' + O(x, 'id') + '" aria-label="增加采购数量">+</button>'
          + '</div>'
          + '<span class="small">小计 <b class="num" data-proc-sub="' + O(x, 'id') + '">' + fmt(qty * x.priceFen) + '</b></span>'
          + '</div>'
          + '<small class="small">起订 ' + O(x, 'minimum') + ' ' + O(x, 'unit') + ' · 默认数量 0</small>'
          + '</div>';
      }).join('')
      + '</div>'
      + '<div class="proc-summary">'
      + '<div>'
      + '<div>已选采购数量：<b class="num" data-proc-count>' + count + '</b> 件 · 本次采购合计（人民币 RMB）：<b class="price" data-proc-total>' + fmt(totalFen) + '</b></div>'
      + '<div class="small" style="margin-top:4px">提交后须经总部审批通过，方可进行模拟余额或模拟扫码付款（非真实收款）。</div>'
      + '</div>'
      + '<button type="submit" class="primary" data-proc-submit>提交门店采购单 · ' + fmt(totalFen) + '</button>'
      + '</div>'
      + '</form>' : '')
      + '<div class="section-head pad"><h3>本店采购记录</h3><span class="soft">实时展示总部审批状态、驳回原因、差异处理进度与配送 5 节点 · 人民币 RMB</span></div>'
      + supplyOrders(p.orders, 'store', names, intents, can)
      + '</div>';
  }

  function syncProcurementSummary() {
    const { count, totalFen } = calcProcTotals();
    document.querySelectorAll('[data-proc-count]').forEach(el => { el.textContent = String(count); });
    document.querySelectorAll('[data-proc-total]').forEach(el => { el.textContent = fmt(totalFen); });
    document.querySelectorAll('[data-proc-submit]').forEach(el => { el.textContent = '提交门店采购单 · ' + fmt(totalFen); });
    for (const x of procProducts) {
      const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
      document.querySelectorAll('[data-proc-sub="' + x.id + '"]').forEach(el => { el.textContent = fmt(qty * x.priceFen); });
    }
  }

  function batchPanel(inv) {
    const batches = rowsOf(inv?.batches);
    const alerts = Array.isArray(inv?.expiringBatches)
      ? inv.expiringBatches
      : batches.filter(b => b.expiringSoon || b.expired);
    if (!batches.length && !alerts.length) {
      return '<div class="card"><span class="soft">暂无入库批次记录（模拟）。采购签收后自动生成批次号、生产日期与保质期（仅记录入库批次，暂不追踪批次消耗剩余量）。</span></div>';
    }
    const renderBatchRow = b => '<div class="card row-between"><div><b>' + E(b.name) + '</b> <span class="small">批次 ' + E(b.batchNo)
      + ' · 入库记录 ' + E(b.receivedQty ?? b.qty) + ' ' + E(b.unit || '')
      + ' · 生产 ' + E(b.productionDate) + ' · 保质期 ' + E(b.shelfLifeDays) + '天 · 到期 ' + E(b.expiryDate) + '（模拟）</span></div>'
      + '<span class="pill ' + (b.expired ? 'pill-accent' : b.expiringSoon ? 'pill-warn' : 'pill-open') + '">'
      + (b.expired ? '已过期' : b.expiringSoon ? '临期 ' + E(b.daysLeft) + '天' : '距到期 ' + E(b.daysLeft) + '天')
      + '</span></div>';
    return '<div class="stack" data-store-batches="1">'
      + '<div class="info-box small">以下为本店采购签收的<b>入库批次记录</b>（模拟，按北京时间计算）。预警基于全部有效入库批次统计，不受最近 50 条列表截断影响；所列数量为历史入库量，不代表批次实际剩余库存。</div>'
      + (alerts.length
        ? '<div class="low-stock-alert stack" data-store-expiring-alerts="1" role="alert">'
          + '<div class="row-between"><strong>临期/过期入库批次记录提醒 ' + E(alerts.length) + ' 批</strong><span class="pill pill-accent">基于全部入库批次</span></div>'
          + alerts.map(renderBatchRow).join('')
          + '</div>'
        : '')
      + (batches.length
        ? '<div class="small">最近入库批次记录（最多展示最近 50 条）</div>' + batches.map(renderBatchRow).join('')
        : '')
      + '</div>';
  }
  function lowStockPanel(inv) {
    const items = rowsOf(inv?.lowStockItems);
    if (!items.length) {
      return '<div class="card" data-store-low-stock="0">'
        + '<span class="pill pill-open">库存正常</span> '
        + '<span class="soft">本店鲜切河粉与配菜原料库存均高于安全阈值，暂无低库存提醒。</span>'
        + '</div>';
    }
    return '<div class="low-stock-alert stack" data-store-low-stock="1" role="alert">'
      + '<div class="row-between">'
      + '<strong>本店共有 ' + E(items.length) + ' 项低库存预警（已低于或等于安全库存阈值）</strong>'
      + '<span class="pill pill-accent">配菜不足时自动售罄联动</span>'
      + '</div>'
      + '<div class="grid">'
      + items.map(item => '<div class="card card-low-stock row-between">'
        + '<div>'
        + '<b>' + E(item.name) + '</b>'
        + '<div class="small" style="margin-top:4px">当前可用：<b>' + formatStockQty(item.availableQty, item.unit, item.itemType) + '</b>'
        + (item.heldQty > 0 ? ' · 待付款占用 ' + formatStockQty(item.heldQty, item.unit, item.itemType) : '')
        + ' · 安全阈值 ' + formatStockQty(item.lowStockThreshold, item.unit, item.itemType) + '</div>'
        + '</div>'
        + '<span class="pill ' + (item.soldOut ? 'pill-accent' : 'pill-warn') + '">' + (item.soldOut ? '已售罄' : '低库存提醒') + '</span>'
        + '</div>').join('')
      + '</div>'
      + '</div>';
  }

  function storeOpsPanel(cat) {
    const isOpen = cat?.isOpen !== false;
    const items = rowsOf(cat?.products);
    return '<div class="stack">'
      + '<div class="card row-between ops-bar">'
      + '<div class="stack" style="gap:4px">'
      + '<div class="row">'
      + '<strong>门店营业状态</strong>'
      + (isOpen ? '<span class="pill pill-open">营业中</span>' : '<span class="pill pill-accent">已打烊</span>')
      + '</div>'
      + '<span class="small">打烊后顾客端显示已打烊并由服务端强制拦截下单；仅当前已登录本店账号可切换。</span>'
      + '</div>'
      + (can('store:status') ? '<button type="button" class="' + (isOpen ? 'danger' : 'primary') + '" data-store-open="' + (isOpen ? 'false' : 'true') + '">'
      + (isOpen ? '暂停营业（打烊）' : '恢复营业')
      + '</button>' : '')
      + '</div>'
      + '<div class="grid">'
      + items.map(p => {
        const manual = Boolean(p.manualSoldOut);
        const stockEmpty = !manual && p.available === false;
        const soldOutToppings = rowsOf(p.toppings).filter(t => t.available === false).map(t => t.name);
        return '<div class="card row-between ops-product-row">'
          + '<div>'
          + '<b>' + O(p, 'name') + '</b>'
          + '<div class="row" style="margin-top:4px">'
          + '<span class="small">' + fmt(p.priceFen) + '</span>'
          + (manual
            ? '<span class="pill pill-accent">手动售罄</span>'
            : (p.ingredientSoldOut
              ? '<span class="pill pill-accent">配菜/原料不足</span>'
              : (stockEmpty ? '<span class="pill">原料不足</span>' : '<span class="pill pill-open">在售</span>')))
          + (soldOutToppings.length ? '<span class="small">售罄配菜：' + E(soldOutToppings.join('、')) + '</span>' : '')
          + '</div>'
          + '</div>'
          + (can('store:soldout') ? '<button type="button" class="' + (manual ? 'primary' : 'danger') + '" data-soldout-product="' + O(p, 'id') + '" data-soldout-next="' + (manual ? 'false' : 'true') + '">'
          + (manual ? '恢复售卖' : '标记售罄')
          + '</button>' : '')
          + '</div>';
      }).join('')
      + '</div>'
      + '</div>';
  }

  async function render(api, check) {
    if (session && !session.token) clearSensitiveData();
    showVerification();
    if (!stores.length) {
      const s = await api('/stores');
      stores = rowsOf(s.stores);
    }
    if (session?.token) {
      try {
        const me = await api('/auth/me');
        check();
        if (me.authenticated !== true || me.role !== 'store' || !me.storeId || !Array.isArray(me.permissions)) {
          clearSensitiveData();
        } else {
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

    const storeId = session.storeId;
    const [cat, k, p] = await Promise.all([
      api('/catalog?storeId=' + encodeURIComponent(storeId)),
      can('orders:read') ? api('/orders?storeId=' + encodeURIComponent(storeId)) : null,
      can('procurement:read') ? api('/procurement') : null
    ]);
    check();
    catalog = cat;
    if (!catalog || catalog.store?.id !== storeId) {
      clearSensitiveData();
      screen.innerHTML = loginView();
      throw Error('门店信息已变化，请重新登录。');
    }
    const storeClosed = catalog.isOpen === false;
    screen.innerHTML = '<div class="card store-bar">'
      + '<div class="store-bar-left">'
      + '<h1>' + O(catalog.store, 'name') + ' · 工作台</h1>'
      + '<span class="pill">' + O(catalog.store, 'kind') + '</span>'
      + (storeClosed ? '<span class="pill pill-accent">已打烊</span>' : '<span class="pill pill-open">营业中</span>')
      + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
      + '</div>'
      + '<div class="row">'
      + '<span class="pill">已锁定本店会话</span>'
      + '<span class="sim-tag">模拟/演示 · 人民币 RMB</span>'
      + '</div>'
      + '</div>'
      + (p ? section('本店低库存提醒', lowStockPanel(p.inventory), '<span class="pill">仅限本店 · 安全阈值联动</span>')
        + section('入库批次记录与保质期预警（模拟）', batchPanel(p.inventory), '<span class="pill">全量批次临期3天提醒 · 入库记录</span>') : '')
      + (can('store:ops_read') ? section('营业状态与菜品售罄（仅本店操作）', storeOpsPanel(catalog), '<span class="pill">服务端强制拦截</span>') : '')
      + (k ? section('后厨订单 · 本店接单', orderCards(k.orders, 'store', names, can), '<span class="pill">含取餐号与堂食桌号/自提 · 人民币 RMB</span>') : '')
      + (p ? section('工厂采购商城', procurement(p), '<span class="sim-tag">模拟余额/模拟扫码付款（非真实收款） · 人民币 RMB</span>') : '')
      + (can('orders:create') && can('orders:pay') ? '<details id="pos" class="pad" ' + (posOpen ? 'open' : '') + '>'
      + '<summary>线下柜台开单 · 模拟收银（非真实收款 · 人民币 RMB）</summary>'
      + '<div class="pad">' + menuGrid(catalog) + cartSection(cart, { inSidebar: false, submitLabel: '线下模拟收银（非真实收款）', diningType, tableNo, storeClosed, catalog }) + '</div>'
      + '</details>' : '');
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
        const diag = await diagnoseAuthError(api, e, { hasSession: Boolean(session?.token), expectedRole: 'store' });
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
      } else if (['INSUFFICIENT_STOCK', 'STORE_CLOSED', 'PRODUCT_SOLD_OUT'].includes(e.code)) {
        // Refresh current catalog and cart availability after a business rejection.
        // This must not revive the departed store/identity or its old error message.
        const identity = portalIdentity(session);
        try { await render(api, check); } catch {}
        if (isCurrent() && verified && portalIdentity(session) === identity) {
          message.textContent = e.message;
        }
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
    // On a cached-token startup the public store list may still have been in
    // flight. Refill the logout page without letting that old run write it.
    if (!stores.length) {
      try {
        const list = await createApi(() => null)('/stores');
        if (id !== generation) return;
        stores = rowsOf(list.stores);
        screen.innerHTML = loginView();
      } catch {}
    }
    if (id !== generation) return;
    message.textContent = logoutErr
      ? '服务端退出未确认（' + (logoutErr.message || '网络异常') + '），已清除本机登录凭证与敏感数据；请在网络恢复后核查或重新登录再退出。'
      : '已退出门店登录。';
  }


  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus && !b.dataset.procStep)) return;
    if (b.id === 'logout-btn') return logout();
    const d = b.dataset || {};
    if (!verified) return;
    if (can('orders:create') && can('orders:pay') && d.minus !== undefined) return run(() => {
      const n = Number(d.minus);
      if (cart[n] && --cart[n].qty <= 0) cart.splice(n, 1);
    });
    if (can('orders:create') && can('orders:pay') && d.plus !== undefined) return run(() => {
      const n = Number(d.plus);
      if (cart[n] && cart[n].qty < 20) cart[n].qty++;
    });
    if (can('procurement:create') && d.procStep !== undefined && d.procId) {
      const id = d.procId;
      const nextQty = Math.max(0, Math.min(99, Math.floor(Number(proc[id] || 0)) + Number(d.procStep)));
      proc[id] = nextQty;
      document.querySelectorAll('[data-proc="' + id + '"]').forEach(el => { el.value = String(nextQty); });
      syncProcurementSummary();
      return;
    }
    if (d.storeOpen !== undefined) return run(async (api, check) => {
      demand('store:status');
      const isOpen = d.storeOpen === 'true';
      await api('/store/status', { storeId: session.storeId, isOpen });
      return isOpen ? '已恢复本店营业，顾客端可正常下单。' : '本店已设为打烊，顾客端已拦截下单。';
    });
    if (d.soldoutProduct) return run(async (api, check) => {
      demand('store:soldout');
      const soldOut = d.soldoutNext === 'true';
      await api('/store/sold-out', { storeId: session.storeId, productId: d.soldoutProduct, soldOut });
      return soldOut ? '已将该菜品标记为手动售罄，顾客端已拦截下单。' : '已恢复该菜品售卖。';
    });
    if (d.status) return run(async (api, check) => {
      demand('orders:status');
      await api('/orders/' + encodeURIComponent(d.id) + '/status', { status: d.status });
      return '订单状态已更新。';
    });
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async (api, check) => {
      demand('orders:refund');
      const refunded = await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return refunded.inventoryRestored
        ? '已完成模拟退款（未制作订单，原料库存已自动回补）。'
        : '已完成模拟退款（已制作/已完成订单仅记财务退款，原料库存不自动回补）。';
    });
  });

  document.addEventListener('click', e => {
    if (!verified) return;
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action] = b.dataset.supply.split(':');
    const id = b.dataset.id;
    if (!['wallet', 'qr_intent', 'qr_confirm', 'cancel'].includes(action)) return;
    if (action === 'cancel' && !confirm('确认取消该采购单？')) return;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
    return run(async (api, check) => {
      if (!supplyActionAllowed(can, action)) throw Object.assign(Error('当前操作权限不足'), { status: 403 });
      const r = await api(
        rootPath + (action === 'cancel' ? '/cancel' : '/pay'),
        action === 'cancel' ? {} : { action, ...(action === 'qr_confirm' ? { intentId: intents[id] } : {}) }
      );
      if (action === 'qr_intent') {
        intents[id] = r.intentId || r.intent?.id || r.intent?.intentId || r.paymentIntent?.id || r.paymentIntentId || r.order?.paymentIntentId;
        return '模拟扫码付款单已生成，请继续确认模拟扫码已付款（非真实收款）。';
      }
      delete intents[id];
      return action === 'cancel' ? '采购单已取消。' : '模拟采购付款已完成（非真实收款）。';
    });
  }, true);

  document.addEventListener('toggle', e => {
    if (e.target.id === 'pos' && e.target.isConnected) posOpen = e.target.open;
  }, true);

  document.addEventListener('input', e => {
    if (!verified) return;
    const t = e.target;
    if (t?.name === 'tableNo') {
      tableNo = String(t.value || '').slice(0, 20);
      return;
    }
    if (t?.dataset?.proc) {
      const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
      proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
      syncProcurementSummary();
    }
  });

  document.addEventListener('change', e => {
    if (!verified) return;
    const t = e.target;
    if (!t) return;
    if (can('orders:create') && can('orders:pay') && t.name === 'diningType' && (t.value === 'dine_in' || t.value === 'pickup')) {
      return run(() => { diningType = t.value; });
    }
    if (can('procurement:create') && t.dataset?.proc) {
      const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
      proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
      t.value = String(proc[t.dataset.proc]);
      syncProcurementSummary();
      return;
    }
    const addForm = t.closest?.('form.add');
    if (addForm) syncProductCardPrice(addForm, catalog);
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.id === 'store-login') {
      return run(async (api, check) => {
        const res = await api('/auth/store/login', {
          storeId: String(fd.get('storeId') || ''),
          username: String(fd.get('username') || ''),
          password: String(fd.get('password') || '')
        });
        verified = false;
        resetWorkspace();
        saveSession(res);
        showVerification();
        return '已登录门店工作台：' + (res.storeName || res.storeId);
      });
    }
    if (!verified) return;
    if (f.matches('.add')) {
      return run(() => { demand('orders:create', 'orders:pay'); return addCartItem(cart, catalog, f, fd); });
    }
    if (f.id === 'checkout') {
      return run(async (api, check) => {
        demand('orders:create', 'orders:pay');
        const chosenDiningType = String(fd.get('diningType') || diningType || 'pickup');
        const chosenTableNo = chosenDiningType === 'dine_in'
          ? String(fd.get('tableNo') ?? tableNo ?? '').trim()
          : '';
        if (chosenDiningType === 'dine_in' && !chosenTableNo) {
          throw Error('堂食请填写桌号。');
        }
        const payload = {
          storeId: session.storeId,
          clientId,
          requestId: uuid(),
          channel: 'pos',
          diningType: chosenDiningType,
          ...(chosenDiningType === 'dine_in' ? { tableNo: chosenTableNo } : {}),
          items: cart.map(({ productId, sizeId, toppingIds, qty }) => ({ productId, sizeId, toppingIds, qty })),
          note: fd.get('note') ?? ''
        };
        const o = await api('/orders', payload);
        cart = [];
        tableNo = '';
        if (o.status === 'pending_payment') {
          await api('/orders/' + encodeURIComponent(o.id) + '/pay', {});
        }
        return '线下模拟收银已完成（非真实收款），取餐号 ' + (o.pickupNo || '—') + '，订单号 ' + (o.number || o.id) + '。';
      });
    }
    if (f.id === 'purchase') {
      return run(async (api, check) => {
        demand('procurement:create');
        const items = Object.entries(proc).filter(([, qty]) => qty > 0).map(([productId, qty]) => ({ productId, qty }));
        if (!items.length) throw Error('请先填写采购数量。');
        await api('/procurement', { items, requestId: uuid() });
        proc = {};
        return '本店采购单已提交，请等待总部审批通过后再模拟付款。';
      });
    }
    if (f.matches('.receipt')) {
      const isReship = f.dataset?.reship === '1';
      const note = String(fd.get('note') || '');
      const issueType = String(fd.get('issueType') || '').trim();
      const items = [...fd.entries()]
        .filter(([k]) => k !== 'note' && k !== 'issueType')
        .map(([productId, n]) => ({ productId, acceptedQty: Number(n) }));
      return run(async (api, check) => {
        demand('procurement:receipt');
        const payload = isReship
          ? { items, note, receiptStage: 'reship' }
          : { items, note, receiptStage: 'initial', ...(issueType ? { issueType } : {}) };
        await api('/supply/orders/' + encodeURIComponent(f.dataset.id) + '/receipt', payload);
        return isReship ? '补发商品已签收入库，差异单已闭环。' : '门店签收已登记，实收数量已入库。';
      });
    }
  });

  run(() => {});
})(globalThis);
