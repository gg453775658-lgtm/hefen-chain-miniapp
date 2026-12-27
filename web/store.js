'use strict';
(function initStore(root) {
  const {
    fmt, E, O, rowsOf, uuid, cnTime, createApi, diagnoseAuthError, safeStorage, section,
    menuGrid, cartSection, addCartItem, syncProductCardPrice,
    orderCards, inventoryView, supplyOrders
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

  const api = createApi(() => session?.token || null);

  let stores = [];
  let catalog = null;
  let cart = [];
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
    catalog = null;
    cart = [];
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
    sessionBar.innerHTML = '<span class="pill">' + E(session.storeName || names(session.storeId)) + '</span>'
      + '<span class="small">操作员：' + E(session.username) + '</span>'
      + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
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
      + '<div class="info-box small">每家门店须使用独立账号凭证（如 <code>STORE_LONGXU_USER</code> / <code>STORE_LONGXU_PASS</code>、<code>STORE_WANXIU_USER</code> / <code>STORE_WANXIU_PASS</code> 或 <code>STORE_ACCOUNTS</code>）；未配置时仅在开启 <code>DEMO_MODE=1</code> 的本机演示模式下启用默认账号，详见项目 README。</div>'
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

  function procurement(p) {
    procProducts = rowsOf(p.products);
    const { count, totalFen } = calcProcTotals();
    return '<div class="stack">'
      + '<div class="grid">' + walletView(p.wallet) + quoteView(p.quote) + '</div>'
      + inventoryView(p.inventory, names)
      + '<form id="purchase" class="stack">'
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
      + '<div class="small" style="margin-top:4px">提交后可选模拟余额/模拟扫码付款（非真实收款）。</div>'
      + '</div>'
      + '<button type="submit" class="primary" data-proc-submit>提交门店采购单 · ' + fmt(totalFen) + '</button>'
      + '</div>'
      + '</form>'
      + '<div class="section-head pad"><h3>本店采购记录</h3><span class="soft">点击「采购订单详情」查看配送 5 节点 · 人民币 RMB</span></div>'
      + supplyOrders(p.orders, 'store', names, intents)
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

  async function render() {
    if (!stores.length) {
      const s = await api('/stores');
      stores = rowsOf(s.stores);
    }
    if (session?.token) {
      try {
        const me = await api('/auth/me');
        if (me.role !== 'store' || !me.storeId) {
          clearSensitiveData();
        } else {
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

    const storeId = session.storeId;
    catalog = await api('/catalog?storeId=' + encodeURIComponent(storeId));
    const [k, p] = await Promise.all([
      api('/orders?storeId=' + encodeURIComponent(storeId)),
      api('/procurement')
    ]);
    screen.innerHTML = '<div class="card store-bar">'
      + '<div class="store-bar-left">'
      + '<h1>' + O(catalog.store, 'name') + ' · 工作台</h1>'
      + '<span class="pill">' + O(catalog.store, 'kind') + '</span>'
      + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
      + '</div>'
      + '<div class="row">'
      + '<span class="pill">已锁定本店会话</span>'
      + '<span class="sim-tag">模拟/演示 · 人民币 RMB</span>'
      + '</div>'
      + '</div>'
      + section('后厨订单 · 本店接单', orderCards(k.orders, 'store', names), '<span class="pill">人民币 RMB</span>')
      + section('工厂采购商城', procurement(p), '<span class="sim-tag">模拟余额/模拟扫码付款（非真实收款） · 人民币 RMB</span>')
      + '<details id="pos" class="pad" ' + (posOpen ? 'open' : '') + '>'
      + '<summary>线下柜台开单 · 模拟收银（非真实收款 · 人民币 RMB）</summary>'
      + '<div class="pad">' + menuGrid(catalog) + cartSection(cart, { inSidebar: false, submitLabel: '线下模拟收银（非真实收款）' }) + '</div>'
      + '</details>';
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
        const diag = await diagnoseAuthError(api, e, { hasSession: Boolean(session?.token), expectedRole: 'store' });
        if (diag.kind === 'expired') {
          clearSensitiveData();
          try { await render(); } catch {}
        }
        message.textContent = diag.message;
      } else if (e.code === 'INSUFFICIENT_STOCK') {
        try { await render(); } catch {}
        message.textContent = e.message;
      } else {
        message.textContent = e.message;
      }
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus && !b.dataset.procStep)) return;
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
        return '已退出门店登录。';
      });
    }
    const d = b.dataset || {};
    if (d.minus !== undefined) return run(() => {
      const n = Number(d.minus);
      if (cart[n] && --cart[n].qty <= 0) cart.splice(n, 1);
    });
    if (d.plus !== undefined) return run(() => {
      const n = Number(d.plus);
      if (cart[n] && cart[n].qty < 20) cart[n].qty++;
    });
    if (d.procStep !== undefined && d.procId) {
      const id = d.procId;
      const nextQty = Math.max(0, Math.min(99, Math.floor(Number(proc[id] || 0)) + Number(d.procStep)));
      proc[id] = nextQty;
      document.querySelectorAll('[data-proc="' + id + '"]').forEach(el => { el.value = String(nextQty); });
      syncProcurementSummary();
      return;
    }
    if (d.status) return run(async () => {
      await api('/orders/' + encodeURIComponent(d.id) + '/status', { status: d.status });
      return '订单状态已更新。';
    });
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async () => {
      await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return '已完成模拟退款。';
    });
  });

  document.addEventListener('click', e => {
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action] = b.dataset.supply.split(':');
    const id = b.dataset.id;
    if (!['wallet', 'qr_intent', 'qr_confirm', 'cancel'].includes(action)) return;
    if (action === 'cancel' && !confirm('确认取消该采购单？')) return;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
    return run(async () => {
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
    const t = e.target;
    if (t?.dataset?.proc) {
      const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
      proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
      syncProcurementSummary();
    }
  });

  document.addEventListener('change', e => {
    const t = e.target;
    if (!t) return;
    if (t.dataset?.proc) {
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
      return run(async () => {
        const res = await api('/auth/store/login', {
          storeId: String(fd.get('storeId') || ''),
          username: String(fd.get('username') || ''),
          password: String(fd.get('password') || '')
        });
        saveSession(res);
        cart = [];
        proc = {};
        return '已登录门店工作台：' + (res.storeName || res.storeId);
      });
    }
    if (f.matches('.add')) {
      return run(() => addCartItem(cart, catalog, f, fd));
    }
    if (f.id === 'checkout') {
      return run(async () => {
        const payload = {
          storeId: session.storeId,
          clientId,
          requestId: uuid(),
          channel: 'pos',
          items: cart.map(({ productId, sizeId, toppingIds, qty }) => ({ productId, sizeId, toppingIds, qty })),
          note: fd.get('note')
        };
        const o = await api('/orders', payload);
        cart = [];
        if (o.status === 'pending_payment') {
          await api('/orders/' + encodeURIComponent(o.id) + '/pay', {});
        }
        return '线下模拟收银已完成（非真实收款），订单号 ' + (o.number || o.id) + '。';
      });
    }
    if (f.id === 'purchase') {
      return run(async () => {
        const items = Object.entries(proc).filter(([, qty]) => qty > 0).map(([productId, qty]) => ({ productId, qty }));
        if (!items.length) throw Error('请先填写采购数量。');
        await api('/procurement', { items, requestId: uuid() });
        proc = {};
        return '本店采购单已提交，请选择模拟余额或模拟扫码付款（非真实收款）。';
      });
    }
    if (f.matches('.receipt')) {
      const note = String(fd.get('note') || '');
      const items = [...fd.entries()].filter(([k]) => k !== 'note').map(([productId, n]) => ({ productId, acceptedQty: Number(n) }));
      return run(async () => {
        await api('/supply/orders/' + encodeURIComponent(f.dataset.id) + '/receipt', { items, note });
        return '门店签收已登记，实收数量已入库。';
      });
    }
  });

  run(() => {});
})(globalThis);
