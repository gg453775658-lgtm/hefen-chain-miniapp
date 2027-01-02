'use strict';
(function initCommon(root) {
  const fmt = n => {
    const v = Number(n || 0);
    return (v < 0 ? '-' : '') + (Math.abs(v) / 100).toFixed(2) + '元';
  };
  const E = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  const O = (o, key) => E(o?.[key]);
  const rowsOf = s => (Array.isArray(s) ? s : []);
  const uuid = () => crypto.randomUUID();
  const cDate = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const cnTime = s => (s && Number.isFinite(Date.parse(s))
    ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' }).format(new Date(s))
    : (s || ''));

  const cn = {
    expired: '已超时',
    cancelled: '已取消',
    pending_payment: '待付款',
    paid: '已付款',
    preparing: '制作中',
    ready: '待取餐',
    completed: '已完成',
    refunded: '已退款',
    settled: '已模拟结算',
    simulated: '已模拟结算',
    shipped: '已发货',
    submitted: '已提交',
    placed: '已提交'
  };
  const state = s => E(cn[s] || s);

  const eventLabels = {
    schedule_updated: '付款后配送窗口已更新',
    placed: '采购单创建',
    approved: '总部审批通过',
    rejected: '总部驳回采购单',
    qr_intent: '创建模拟扫码付款单',
    cancelled: '采购单取消',
    received_with_issue: '差异签收',
    packed: '工厂备货完成',
    dispatched: '工厂已发车',
    arrived: '抵达分拨节点',
    delivered: '已送达门店',
    received: '门店签收入库',
    exception: '配送异常登记',
    resolve_issue: '异常结论已记录',
    discrepancy_offset: '差异单已确认冲销（模拟退款）',
    discrepancy_reshipped: '差异单已安排补发（待门店签收）',
    discrepancy_reship_received: '门店补发签收入库（差异单闭环）',
    discrepancy_closed_no_offset: '差异单已核实闭环（无冲销补发）',
    resolved: '异常已解除',
    paid: '已完成模拟付款',
    created: '采购单创建'
  };
  const eventState = s => eventLabels[s] || s;

  const approvalLabels = {
    pending: '待总部审批',
    approved: '已批准',
    rejected: '已驳回'
  };
  const approvalState = s => E(approvalLabels[s] || s || '待总部审批');

  const discrepancyTypeLabels = {
    shortage: '短少',
    damaged: '破损'
  };
  const discrepancyType = s => E(discrepancyTypeLabels[s] || s || '差异');

  const discrepancyStatusLabels = {
    pending: '待处理',
    offset_confirmed: '已确认冲销',
    reship_pending: '已补发待签收',
    reship_received: '补发已签收',
    reshipped: '已补发待签收',
    closed_no_offset: '核实闭环（不冲销）'
  };
  const discrepancyState = s => E(discrepancyStatusLabels[s] || s || '待处理');

  const supplyLabels = {
    await_pay: '待付款',
    await_dispatch: '待备货',
    received_with_issue: '部分签收',
    reship_pending: '待补发签收',
    unpaid: '待付款',
    paid: '已模拟付款',
    refunded: '已模拟冲销',
    partially_refunded: '部分模拟冲销',
    pending: '待备货',
    packed: '已备货',
    dispatched: '已发车',
    in_transit: '运输中',
    delivered: '已送达',
    received: '已签收',
    completed: '已完成',
    exception: '异常处理中',
    cancelled: '已取消',
    partial: '部分签收'
  };
  const supplyState = s => E(supplyLabels[s] || s || '—');

  function resultUnknown() {
    return Object.assign(Error('请求结果未确认，请核对原操作状态。'), { code: 'RESULT_UNKNOWN' });
  }

  function createApi(getToken) {
    return async function api(url, body, validateResult = null) {
      const headers = {};
      if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
      const token = typeof getToken === 'function' ? getToken() : null;
      if (token) headers.Authorization = 'Bearer ' + token;
      // The strict DTO callers have a deadline covering the response body.
      // Keep the existing timing of legacy portal actions until their
      // dedicated intent-recovery package; fetch interruption is still unknown.
      const controller = validateResult && typeof root.AbortController === 'function' ? new root.AbortController() : null;
      const timer = controller && typeof root.setTimeout === 'function'
        ? root.setTimeout(() => controller.abort(), 15000) : null;
      try {
        let res;
        try {
          res = await fetch('/api' + url, {
            headers,
            method: body !== undefined && body !== null ? 'POST' : 'GET',
            body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
            ...(controller ? { signal: controller.signal } : {})
          });
        } catch { throw resultUnknown(); }
        let result;
        try { result = await res.json(); } catch {
          if (res.ok) throw resultUnknown();
        }
        if (!res.ok) {
          const error = Error(result?.error || '请求失败');
          error.code = result?.code;
          error.status = res.status;
          throw error;
        }
        // A syntactically valid but empty/array/primitive response is not a
        // successful business acknowledgement. Callers may require a stricter DTO.
        if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.keys(result).length) {
          throw resultUnknown();
        }
        if (validateResult) {
          let valid = false;
          try { valid = validateResult(result) === true; } catch {}
          if (!valid) throw resultUnknown();
        }
        return result;
      } finally {
        if (timer !== null && typeof root.clearTimeout === 'function') root.clearTimeout(timer);
      }
    };
  }

  function intentStorageError(message = '本机待核对记录无法可靠保存或读取，本次操作已暂停。') {
    return Object.assign(Error(message), { code: 'INTENT_STORAGE_UNAVAILABLE' });
  }
  const validIntentId = x => typeof x === 'string' && /^[\w-]{8,90}$/.test(x);

  // No safeStorage/memory fallback: missing durable storage must stop a write.
  function durableLocalRead(key) {
    try {
      const storage = root.localStorage;
      if (!storage || typeof storage.getItem !== 'function') throw intentStorageError();
      return storage.getItem(key);
    } catch { throw intentStorageError(); }
  }
  // Missing-identity recovery requires complete real Storage enumeration.
  function durableLocalKeys() {
    try {
      const storage = root.localStorage;
      const count = storage?.length;
      if (!Number.isSafeInteger(count) || count < 0 || typeof storage.key !== 'function') throw intentStorageError();
      const keys = [], seen = new Set();
      for (let i=0; i<count; i++) {
        const k=storage.key(i);
        if (typeof k!=='string' || seen.has(k)) throw intentStorageError();
        seen.add(k); keys.push(k);
      }
      if (storage.length!==count) throw intentStorageError();
      return keys;
    } catch { throw intentStorageError(); }
  }

  function durableLocalWrite(key, value) {
    try {
      const storage = root.localStorage;
      storage.setItem(key, value);
      if (storage.getItem(key) !== value) throw intentStorageError();
    } catch { throw intentStorageError(); }
  }

  // One independent durable key per operation, with a context index. Browser
  // enumeration also recovers concurrent keys not yet present in the index.
  // A partially written index or malformed record fails closed rather than
  // silently forgetting an unresolved operation.
  function durableIntentJournal(contextKey) {
    const indexKey = contextKey + ':index';
    const prefix = contextKey + ':record:';
    function indexed() {
      const raw = durableLocalRead(indexKey);
      if (raw === null) return [];
      try {
        const ids = JSON.parse(raw);
        if (!Array.isArray(ids) || !ids.every(validIntentId) || new Set(ids).size !== ids.length) throw intentStorageError();
        return ids;
      } catch { throw intentStorageError(); }
    }
    function ids() {
      const result = new Set(indexed());
      try {
        const storage = root.localStorage;
        if (typeof storage.key === 'function' && Number.isSafeInteger(storage.length)) {
          for (let i = 0; i < storage.length; i++) {
            const k = storage.key(i);
            if (typeof k === 'string' && k.startsWith(prefix)) {
              const id = k.slice(prefix.length);
              if (!validIntentId(id)) throw intentStorageError();
              result.add(id);
            }
          }
        }
      } catch { throw intentStorageError(); }
      return [...result];
    }
    function read() {
      return ids().map(id => {
        try {
          const rec = JSON.parse(durableLocalRead(prefix + id));
          if (!rec || rec.id !== id || rec.v !== 1) throw intentStorageError();
          return rec;
        } catch { throw intentStorageError(); }
      });
    }
    function save(record, previous = null) {
      if (!validIntentId(record?.id) || record.v !== 1 || (previous && previous.id !== record.id)) throw intentStorageError();
      const key = prefix + record.id;
      const raw = durableLocalRead(key);
      if (raw !== (previous ? JSON.stringify(previous) : null)) {
        throw Object.assign(Error('待核对记录已变化，请重新查证。'), { code: 'INTENT_STATE_CHANGED' });
      }
      if (!previous) {
        const index = indexed();
        if (!index.includes(record.id)) {
          durableLocalWrite(indexKey, JSON.stringify([...index, record.id]));
        }
      }
      durableLocalWrite(key, JSON.stringify(record));
      return record;
    }
    return { read, save };
  }

  // UI capability checks are driven only by the server's current /auth/me.
  // Never infer a permission from a portal name or cache.
  const hasPermission = (me, permission) => Array.isArray(me?.permissions)
    && me.permissions.includes(permission);
  const portalIdentity = me => JSON.stringify([
    me?.userId, me?.role, me?.storeId, ...(Array.isArray(me?.permissions) ? [...me.permissions].sort() : [])
  ]);

  // A run's async work cannot use or write into a subsequent login/session.
  function scopedPortalApi(getToken, isCurrent) {
    const raw = createApi(getToken);
    const check = () => {
      if (!isCurrent()) throw Object.assign(Error('会话已切换'), { code: 'PORTAL_SCOPE_CHANGED' });
    };
    const api = async (...args) => {
      check();
      const result = await raw(...args);
      check();
      return result;
    };
    return { api, check };
  }

  function supplyActionAllowed(can, action) {
    const verb = action.split(':')[0];
    if (['wallet', 'qr_intent', 'qr_confirm'].includes(verb)) return can('procurement:pay');
    if (verb === 'cancel') return can('procurement:cancel');
    if (['approve', 'reject'].includes(verb)) return can('procurement:approve');
    if (verb === 'offset_confirmed' || verb === 'refund_shortage') return can('procurement:discrepancy') && can('procurement:discrepancy_offset');
    if (verb === 'reshipped') return can('procurement:discrepancy');
    return ['pack', 'dispatch', 'arrive', 'deliver', 'exception', 'resolve_issue'].includes(verb)
      && can('procurement:dispatch');
  }

  async function diagnoseAuthError(api, err, { hasSession, expectedRole }) {
    if (!hasSession) {
      return { kind: 'unauthenticated', message: err?.message || '请求失败' };
    }
    if (err?.status === 401) {
      return { kind: 'expired', message: '登录会话已失效或过期，已清除本机数据，请重新登录。' };
    }
    if (err?.status === 403) {
      try {
        const me = await api('/auth/me');
        const validRole = expectedRole === 'store'
          ? (me?.role === 'store' && Boolean(me?.storeId))
          : (me?.role === expectedRole);
        if (validRole) {
          return { kind: 'forbidden', message: '权限拒绝：' + (err.message || '无权执行该操作') };
        }
        return { kind: 'expired', message: '登录会话已失效，已清除本机数据，请重新登录。' };
      } catch (meErr) {
        if (meErr?.status === 401) {
          return { kind: 'expired', message: '登录会话已失效或过期，已清除本机数据，请重新登录。' };
        }
        return { kind: 'unknown', message: err.message || '请求被拒绝，请稍后重试。' };
      }
    }
    return { kind: 'other', message: err?.message || '请求失败' };
  }

  function safeStorage(kind) {
    try {
      const s = root[kind];
      if (s && typeof s.getItem === 'function' && typeof s.setItem === 'function') return s;
    } catch {}
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)); },
      removeItem: k => { map.delete(k); }
    };
  }

  const section = (title, content, extra = '') => '<section class="pad">'
    + (title ? '<div class="section-head"><h2>' + title + '</h2>' + extra + '</div>' : '')
    + content + '</section>';

  const blank = msg => '<p class="card soft">' + msg + '</p>';

  const heroArt = '<svg viewBox="0 0 320 230" role="img" aria-label="宽扁河粉与鲜汤及河粉工厂示意图">'
    + '<defs>'
    + '<linearGradient id="brothGold" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#D99B43"/><stop offset="100%" stop-color="#9A531E"/></linearGradient>'
    + '<linearGradient id="bowlBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#F7F5F0"/><stop offset="100%" stop-color="#DFD7C8"/></linearGradient>'
    + '</defs>'
    + '<path d="M22 86V56l26-14v14l26-14v14l26-14v44H22Z" fill="#FFFFFF" opacity=".08"/>'
    + '<rect x="34" y="64" width="12" height="10" rx="2" fill="#F7F5F0" opacity=".16"/>'
    + '<rect x="60" y="64" width="12" height="10" rx="2" fill="#F7F5F0" opacity=".16"/>'
    + '<path d="M126 62q-10-14 2-26t2-24M162 56q-10-14 2-26t2-22M198 62q-10-14 2-26t2-24" fill="none" stroke="#F7F5F0" stroke-width="3.5" stroke-linecap="round" opacity=".45"/>'
    + '<path d="M46 112h228c-10 68-52 96-114 96S56 180 46 112Z" fill="url(#bowlBody)"/>'
    + '<path d="M98 202h124c-4 10-18 15-62 15s-58-5-62-15Z" fill="#CFC6B6"/>'
    + '<ellipse cx="160" cy="112" rx="114" ry="34" fill="#FAF8F4" stroke="#E5DFD2" stroke-width="2"/>'
    + '<ellipse cx="160" cy="113" rx="98" ry="26" fill="url(#brothGold)"/>'
    + '<path d="M76 118c22-14 48-16 74-6s52 10 88-6l7 11c-38 16-66 15-94 5s-46-8-68 6Z" fill="#FBF9F4" stroke="#E6DFD0" stroke-width="1.2"/>'
    + '<path d="M84 128c26-12 52-6 80 0s52 2 76-10l5 10c-28 13-54 14-83 8s-49-10-72 2Z" fill="#FFFFFF" stroke="#E6DFD0" stroke-width="1.2"/>'
    + '<path d="M96 105c22-10 46-12 72-3s44 4 64-6l5 9c-23 11-45 12-71 3s-44-6-65 4Z" fill="#F4EFE3" stroke="#DED6C6" stroke-width="1"/>'
    + '<path d="M168 104c-4-24 10-44 26-48 8-2 15 3 16 12 2 14-6 28-14 38l-13-4c7-9 13-20 12-30-1-5-4-6-7-5-10 3-18 17-15 35Z" fill="#FFFDF9" stroke="#E4DDD0" stroke-width="1.2"/>'
    + '<path d="M174 68l114-36M177 82l116-24" stroke="#C9A87C" stroke-width="5.5" stroke-linecap="round"/>'
    + '<circle cx="118" cy="118" r="3" fill="#5D8C4A"/><circle cx="146" cy="126" r="2.8" fill="#5D8C4A"/><circle cx="206" cy="119" r="3" fill="#5D8C4A"/>'
    + '<rect x="264" y="168" width="32" height="32" rx="6" fill="#C82820"/>'
    + '<text x="280" y="191" text-anchor="middle" fill="#FFFFFF" font-size="18" font-weight="900" font-family="Songti SC,serif">浔</text>'
    + '</svg>';

  function dishArt(art) {
    const broth = {
      classic: '#B97834',
      tomato: '#C84B31',
      sour: '#C79B4B',
      mushroom: '#C8A96B'
    }[art] || '#B97834';
    const garnish = {
      classic: '<ellipse cx="32" cy="40" rx="10" ry="5" fill="#7D3E2B"/><ellipse cx="55" cy="42" rx="9" ry="4.5" fill="#8C4832"/><circle cx="44" cy="47" r="2.2" fill="#4E7E41"/>',
      tomato: '<path d="M25 43a11 11 0 0 1 16-4l-7 9Z" fill="#D93829"/><ellipse cx="56" cy="42" rx="8" ry="5.5" fill="#F2D28B"/><circle cx="44" cy="48" r="2.2" fill="#4E7E41"/>',
      sour: '<rect x="25" y="38" width="14" height="4.5" rx="2" fill="#E3C87D" transform="rotate(-12 32 40)"/><rect x="47" y="39" width="13" height="4.5" rx="2" fill="#DFBE6A" transform="rotate(14 53 41)"/><circle cx="42" cy="45" r="2.4" fill="#9A422B"/>',
      mushroom: '<path d="M25 43c0-6 12-6 12 0Z" fill="#8B6E52"/><path d="M49 44c0-6 12-6 12 0Z" fill="#7A5F45"/><circle cx="43" cy="47" r="2.2" fill="#4E7E41"/>'
    }[art] || '';
    return '<svg viewBox="0 0 88 88" aria-hidden="true">'
      + '<path d="M31 24q-4-5 1-10M44 22q-4-5 1-10M57 24q-4-5 1-10" fill="none" stroke="#C82820" stroke-width="2" stroke-linecap="round" opacity=".45"/>'
      + '<path d="M12 45h64c-3 21-15 30-32 30S15 66 12 45Z" fill="#141414"/>'
      + '<ellipse cx="44" cy="45" rx="32" ry="12" fill="#FFFFFF" stroke="#E2DDD2" stroke-width="1.5"/>'
      + '<ellipse cx="44" cy="45" rx="27" ry="9" fill="' + broth + '"/>'
      + '<path d="M21 47c9-5 18-5 27-1s16 3 23-3l2 4c-8 6-17 6-26 2s-16-4-24 2Z" fill="#FFFFFF" stroke="#E6DFD0" stroke-width=".8"/>'
      + '<path d="M24 51c8-4 17-2 25 0s14 1 20-3l2 4c-7 4-15 5-23 3s-15-4-22 0Z" fill="#FAF7F0" stroke="#E2DACB" stroke-width=".8"/>'
      + garnish
      + '</svg>';
  }

  function menuGrid(catalog, { intentLocked = false } = {}) {
    const storeClosed = catalog?.isOpen === false;
    return '<div id="menu" class="section-head"><h2>今日现切河粉菜单</h2><span class="soft">全称展示 · 规格与配菜实时计价（人民币 RMB）</span></div>'
      + '<div class="grid">'
      + catalog.products.map(p => {
        const manualSoldOut = Boolean(p.manualSoldOut);
        const soldOut = manualSoldOut || p.available === false || p.sizes.every(s => s.available === false);
        const disabled = soldOut || storeClosed || intentLocked;
        const defaultSize = p.sizes.find(s => s.available !== false) || p.sizes[0];
        const initPrice = p.priceFen + (defaultSize ? defaultSize.priceFen : 0);
        const btnLabel = manualSoldOut
          ? '已售罄（门店下架）'
          : (soldOut ? '本店售罄' : (storeClosed ? '门店已打烊' : (intentLocked ? '请先核对原请求' : '加入购物袋 · ' + fmt(initPrice))));
        return '<form class="card product-card add' + (soldOut ? ' is-sold-out' : '') + '" data-id="' + O(p, 'id') + '">'
          + '<div class="product-top">'
          + '<div>'
          + '<div class="row">'
          + '<span class="pill pill-accent">' + E(p.badge || p.category || '门店菜单') + '</span>'
          + (manualSoldOut
            ? '<span class="pill pill-accent">手动售罄</span>'
            : (p.ingredientSoldOut
              ? '<span class="pill pill-accent">配菜/原料售罄</span>'
              : (soldOut ? '<span class="pill pill-accent">已售罄</span>' : '')))
          + '</div>'
          + '<h3 class="product-name">' + O(p, 'name') + '</h3>'
          + '<p class="soft">' + O(p, 'description') + '</p>'
          + '<div class="price">基础价 ' + fmt(p.priceFen) + '</div>'
          + '</div>'
          + '<div class="dish-art">' + dishArt(p.art) + '</div>'
          + '</div>'
          + '<div>'
          + '<label class="field-label">碗型规格</label>'
          + '<select name="size" aria-label="' + O(p, 'name') + ' 规格" ' + (disabled ? 'disabled' : '') + '>'
          + p.sizes.map(s => '<option value="' + O(s, 'id') + '" '
            + (s.available === false ? 'disabled' : (defaultSize && s.id === defaultSize.id ? 'selected' : ''))
            + '>' + O(s, 'name') + (s.priceFen > 0 ? '（+' + fmt(s.priceFen) + '）' : '（基础价）')
            + ' · ' + fmt(p.priceFen + s.priceFen)
            + (s.available === false ? ' · 已售罄' : '') + '</option>').join('')
          + '</select>'
          + '</div>'
          + '<div>'
          + '<span class="field-label">加选配菜</span>'
          + '<div class="toppings-grid">'
          + p.toppings.map(t => {
            const tSoldOut = t.available === false;
            const tDisabled = disabled || tSoldOut;
            return '<label class="topping-opt' + (tSoldOut ? ' is-sold-out' : '') + '">'
              + '<input type="checkbox" name="topping" value="' + O(t, 'id') + '" ' + (tDisabled ? 'disabled' : '') + '>'
              + '<span>' + O(t, 'name') + (tSoldOut ? ' · 已售罄' : '') + '</span>'
              + '<span class="topping-price">+' + fmt(t.priceFen) + '</span>'
              + '</label>';
          }).join('')
          + '</div>'
          + '</div>'
          + '<div class="product-foot">'
          + '<button type="submit" class="primary" data-add-btn ' + (disabled ? 'disabled' : '') + '>'
          + btnLabel
          + '</button>'
          + '</div>'
          + '</form>';
      }).join('')
      + '</div>';
  }

  function cartSection(cart, { inSidebar = false, submitLabel = '提交订单并模拟付款', diningType = 'pickup', tableNo = '', storeClosed = false, catalog = null } = {}) {
    const totalQty = cart.reduce((a, x) => a + x.qty, 0);
    const sumBase = cart.reduce((a, x) => a + (x.baseFen ?? x.unit) * x.qty, 0);
    const sumSize = cart.reduce((a, x) => a + (x.sizeFen || 0) * x.qty, 0);
    const sumToppings = cart.reduce((a, x) => a + (x.toppingsFen || 0) * x.qty, 0);
    const sumTotal = cart.reduce((a, x) => a + x.unit * x.qty, 0);
    const lineIsBlocked = l => {
      if (!catalog?.products) return false;
      const p = catalog.products.find(x => x.id === l.productId);
      if (!p || p.manualSoldOut || p.available === false) return true;
      const s = Array.isArray(p.sizes) ? p.sizes.find(sz => sz.id === l.sizeId) : null;
      if (!s || s.available === false) return true;
      const topIds = Array.isArray(l.toppingIds) ? l.toppingIds : [];
      return topIds.some(tid => {
        const opt = Array.isArray(p.toppings) ? p.toppings.find(t => t.id === tid) : null;
        return !opt || opt.available === false;
      });
    };
    const hasSoldOut = cart.some(lineIsBlocked);
    const isDineIn = diningType === 'dine_in';
    const submitDisabled = storeClosed || hasSoldOut;
    const submitText = storeClosed
      ? '门店已打烊，暂不可下单'
      : (hasSoldOut ? '含已售罄商品或配菜，请先移除' : E(submitLabel) + ' · ' + fmt(sumTotal));

    const body = cart.length
      ? '<div class="stack">'
        + cart.map((l, i) => {
          const lineSoldOut = lineIsBlocked(l);
          const topsText = l.toppings?.length
            ? l.toppings.map(t => E(t.name) + ' +' + fmt(t.priceFen)).join('、')
            : '无配菜';
          return '<div class="cart-line' + (lineSoldOut ? ' cart-line-blocked' : '') + '">'
            + '<div class="row-between">'
            + '<strong>' + E(l.name) + (lineSoldOut ? ' <span class="pill pill-accent">已售罄</span>' : '') + '</strong>'
            + '<span class="price">' + fmt(l.unit * l.qty) + '</span>'
            + '</div>'
            + '<div class="breakdown-tags">'
            + '<span class="btag">基础价 ' + fmt(l.baseFen ?? l.unit) + '</span>'
            + '<span class="btag' + (l.sizeFen > 0 ? '' : ' btag-muted') + '">'
            + E(l.sizeName || '标准碗') + (l.sizeFen > 0 ? ' +' + fmt(l.sizeFen) : ' 0.00元') + '</span>'
            + '<span class="btag' + (l.toppingsFen > 0 ? '' : ' btag-muted') + '">配菜 '
            + (l.toppingsFen > 0 ? '+' + fmt(l.toppingsFen) + '（' + topsText + '）' : '0.00元') + '</span>'
            + '</div>'
            + '<div class="row-between">'
            + '<span class="small">单碗构成：' + fmt(l.baseFen ?? l.unit)
            + ' + ' + fmt(l.sizeFen || 0)
            + ' + ' + fmt(l.toppingsFen || 0)
            + ' = <b>' + fmt(l.unit) + '</b></span>'
            + '<div class="qty-box">'
            + '<button type="button" class="step-btn ghost" data-minus="' + i + '" aria-label="减少一份">−</button>'
            + '<span class="qty-val">' + l.qty + '</span>'
            + '<button type="button" class="step-btn ghost" data-plus="' + i + '" aria-label="增加一份" ' + (lineSoldOut ? 'disabled' : '') + '>+</button>'
            + '</div>'
            + '</div>'
            + '</div>';
        }).join('')
        + '<div class="bag-summary">'
        + '<div class="bag-row"><span class="small">计价币种</span><span class="pill">人民币 RMB</span></div>'
        + '<div class="bag-row"><span>基础价合计</span><span class="num">' + fmt(sumBase) + '</span></div>'
        + '<div class="bag-row"><span>规格加价（大碗）</span><span class="num">' + (sumSize > 0 ? '+' : '') + fmt(sumSize) + '</span></div>'
        + '<div class="bag-row"><span>配菜加价</span><span class="num">' + (sumToppings > 0 ? '+' : '') + fmt(sumToppings) + '</span></div>'
        + '<div class="bag-row bag-total"><span>购物袋合计（共 ' + totalQty + ' 碗）</span><span class="price">' + fmt(sumTotal) + '</span></div>'
        + '</div>'
        + (storeClosed ? '<div class="notice" style="margin:0">当前门店已打烊，暂不可下单。</div>' : '')
        + (hasSoldOut ? '<div class="notice" style="margin:0">购物袋内含已售罄商品或配菜，请先减少移除后再下单。</div>' : '')
        + '<form id="checkout" class="stack field-full">'
        + '<fieldset class="dining-fieldset">'
        + '<legend class="field-label">就餐方式</legend>'
        + '<div class="dining-toggle" role="radiogroup" aria-label="就餐方式">'
        + '<label class="dining-opt' + (!isDineIn ? ' is-selected' : '') + '">'
        + '<input type="radio" name="diningType" value="pickup" ' + (!isDineIn ? 'checked' : '') + '>'
        + '<span>自提（生成取餐号）</span>'
        + '</label>'
        + '<label class="dining-opt' + (isDineIn ? ' is-selected' : '') + '">'
        + '<input type="radio" name="diningType" value="dine_in" ' + (isDineIn ? 'checked' : '') + '>'
        + '<span>堂食（填桌号）</span>'
        + '</label>'
        + '</div>'
        + '</fieldset>'
        + (isDineIn
          ? '<label class="table-no-field">桌号（堂食必填）<input name="tableNo" maxlength="20" required value="' + E(tableNo) + '" placeholder="请输入桌号，如 A08 / 8号桌"></label>'
          : '')
        + '<label>订单备注<input name="note" maxlength="120" placeholder="如：少辣、不要葱、汤粉分装"></label>'
        + '<div class="sim-banner" style="margin:0">'
        + '<span class="sim-tag">模拟/演示</span>'
        + '<span class="small" style="color:var(--ink)">模拟扫码付款（非真实收款），金额单位为人民币 RMB（元），仅写入本地演示记录。</span>'
        + '</div>'
        + '<button type="submit" class="primary" ' + (submitDisabled ? 'disabled' : '') + '>' + submitText + '</button>'
        + '</form>'
        + '</div>'
      : '<p class="soft">购物袋暂无河粉。选好规格与配菜后即可加入购物袋，系统将自动展示基础价、大碗与配菜的价格构成（人民币 RMB）。</p>';

    if (inSidebar) {
      return '<aside class="card bag-sticky" aria-label="购物袋">'
        + '<div class="section-head"><h2>购物袋</h2><span class="pill">' + totalQty + ' 碗</span></div>'
        + body
        + '</aside>';
    }
    return section('购物袋', '<div class="card">' + body + '</div>', '<span class="pill">' + totalQty + ' 碗</span>');
  }

  function addCartItem(cart, catalog, form, fd) {
    if (catalog?.isOpen === false) return '当前门店已打烊，暂不接单。';
    const p = catalog.products.find(x => x.id === form.dataset.id);
    if (!p) return '';
    if (p.manualSoldOut || p.available === false) return '该商品已售罄，暂不可加入购物袋。';
    const s = p.sizes.find(x => x.id === fd.get('size'));
    if (!s || s.available === false) return '该规格已售罄，请刷新菜单。';
    const tops = p.toppings.filter(x => fd.getAll('topping').includes(x.id));
    const blockedTop = tops.find(x => x.available === false);
    if (blockedTop) return '配菜「' + blockedTop.name + '」已售罄，请重新选择。';
    const key = [p.id, s.id, ...tops.map(x => x.id)].join('|');
    const existing = cart.find(x => x.key === key);
    if (existing) {
      if (existing.qty < 20) existing.qty++;
    } else {
      const toppingsFen = tops.reduce((a, x) => a + x.priceFen, 0);
      cart.push({
        key,
        productId: p.id,
        sizeId: s.id,
        toppingIds: tops.map(x => x.id),
        qty: 1,
        name: p.name,
        sizeName: s.name,
        baseFen: p.priceFen,
        sizeFen: s.priceFen,
        toppings: tops.map(x => ({ id: x.id, name: x.name, priceFen: x.priceFen })),
        toppingsFen,
        spec: [s.name, ...tops.map(x => x.name)].join(' / '),
        unit: p.priceFen + s.priceFen + toppingsFen
      });
    }
    return '已加入购物袋：' + p.name;
  }

  function syncProductCardPrice(form, catalog) {
    if (!form || !catalog?.products) return;
    const p = catalog.products.find(x => x.id === form.dataset?.id);
    if (!p) return;
    const fd = new FormData(form);
    const s = p.sizes.find(x => x.id === fd.get('size')) || p.sizes[0];
    const chosen = fd.getAll('topping');
    const topsFen = p.toppings.filter(x => chosen.includes(x.id)).reduce((a, x) => a + x.priceFen, 0);
    const unit = p.priceFen + (s ? s.priceFen : 0) + topsFen;
    const btn = form.querySelector?.('[data-add-btn]');
    if (btn && !btn.disabled) btn.textContent = '加入购物袋 · ' + fmt(unit);
  }

  function diningLabel(o) {
    if (o?.diningType === 'dine_in') {
      return '堂食 · 桌号 ' + (o.tableNo || '未填');
    }
    return '自提';
  }

  const kitchenStages = [['paid', '待制作（已模拟付款）'], ['preparing', '制作中'], ['ready', '待取餐']];
  function itemLine(i) {
    const opts = [i.sizeName, ...(i.toppingNames || [])].filter(Boolean);
    return E(i.name || i.productName || i.productId) + ' × ' + E(i.qty)
      + (opts.length ? '（' + E(opts.join(' / ')) + '）' : '');
  }
  function kitchenSummary(xs) {
    const groups = new Map(kitchenStages.map(([status]) => [status, []]));
    for (const o of xs) if (groups.has(o.status)) groups.get(o.status).push(o);
    const queue = o => '<li><b>取餐号 ' + (O(o, 'pickupNo') || '未生成') + ' · ' + E(diningLabel(o)) + '</b>'
      + '<p class="small">订单 ' + E(o.number || o.id) + (o.createdAt ? ' · ' + E(cnTime(o.createdAt)) : '') + '</p>'
      + '<ul>' + (o.items || []).map(i => '<li>' + itemLine(i) + '</li>').join('') + '</ul>'
      + (o.note ? '<p>备注：' + O(o, 'note') + '</p>' : '') + '</li>';
    return '<div class="kds-snapshot"><div class="row"><b>后厨看板 · 当前订单快照</b><span class="sim-tag">模拟/演示</span></div>'
      + '<div class="kds-counts">' + kitchenStages.map(([status, label]) => '<details class="kds-queue" open data-stage="' + E(status) + '"><summary><span>' + label + '</span><strong>' + groups.get(status).length + ' 单</strong></summary>'
        + (groups.get(status).length ? '<ul class="kds-queue-list">' + groups.get(status).map(queue).join('') + '</ul>' : '<p class="small">本阶段暂无订单</p>') + '</details>').join('') + '</div>'
      + '<p class="small">展开或收起每个阶段，队列沿用本次快照顺序。只读辅助，非独立制作任务；下方原订单卡仍保留操作及纸单预览，未联接打印机或通知设备。标为待取餐只会更新订单状态，不会发送短信或微信提醒，请按门店流程叫号。</p></div>';
  }
  function kitchenTicket(o) {
    return '<details class="kds-ticket"><summary>后厨制作纸单预览（未打印）</summary><div class="kds-paper">'
      + '<b>浔味 · 制作单 [示例/模拟]</b><p>取餐号 ' + (O(o, 'pickupNo') || '未生成') + ' · ' + E(diningLabel(o)) + '</p>'
      + '<p>订单 ' + E(o.number || o.id) + ' · ' + E(cnTime(o.createdAt)) + '</p><ul>' + (o.items || []).map(i => '<li>' + itemLine(i) + '</li>').join('') + '</ul>'
      + (o.note ? '<p>备注：' + O(o, 'note') + '</p>' : '') + '<p class="small">纸单预览 · 无打印回执</p></div></details>';
  }

  function orderCards(xs, role, names, can = () => true) {
    const next = {
      paid: ['preparing', '开始制作'],
      preparing: ['ready', '标为待取餐'],
      ready: ['completed', '完成订单']
    };
    const snapshot = role === 'store' ? kitchenSummary(xs || []) : '';
    if (!xs?.length) return snapshot + blank('暂无订单记录。');
    return snapshot + '<div class="grid">' + xs.map(o => {
      const isDineIn = o.diningType === 'dine_in';
      const ticketBar = (o.pickupNo || o.diningType)
        ? '<div class="kitchen-ticket-bar">'
          + (o.pickupNo ? '<span class="pickup-badge">取餐号 ' + O(o, 'pickupNo') + '</span>' : '')
          + '<span class="pill' + (isDineIn ? ' pill-accent' : '') + '">' + E(diningLabel(o)) + '</span>'
          + '</div>'
        : '';
      return '<article class="card stack">'
        + ticketBar
        + '<div class="row">'
        + '<b>' + E(o.number || o.id) + '</b>'
        + '<span class="pill pill-accent">' + state(o.status) + '</span>'
        + '<span class="soft">' + E(names(o.storeId)) + ' · ' + (o.channel === 'pos' ? '线下收银' : '顾客点单') + '</span>'
        + '<span class="price push">' + fmt(o.totalFen) + '</span>'
        + '</div>'
        + '<p class="soft">' + (o.items || []).map(itemLine).join('、') + '</p>'
        + (o.note ? '<p class="small">备注：' + O(o, 'note') + '</p>' : '')
        + (o.createdAt ? '<p class="small">下单时间：' + E(cnTime(o.createdAt)) + '</p>' : '')
        + (role === 'store' && kitchenStages.some(([status]) => status === o.status) ? kitchenTicket(o) : '')
        + '<div class="row">'
        + (role === 'store' && can('orders:status') && next[o.status]
          ? '<button type="button" class="primary" data-status="' + next[o.status][0] + '" data-id="' + O(o, 'id') + '">' + next[o.status][1] + '</button>'
          : '')
        + (role && can('orders:refund') && ['paid', 'preparing', 'ready', 'completed'].includes(o.status)
          ? '<button type="button" class="danger" data-refund="' + O(o, 'id') + '">模拟退款</button>'
          : '')
        + (!role && can('orders:pay_own', o) && o.status === 'pending_payment'
          ? '<button type="button" class="primary" data-pay="' + O(o, 'id') + '">继续模拟付款</button>'
          : '')
        + '</div>'
        + '</article>';
    }).join('') + '</div>';
  }

  function formatStockQty(qty, unit, itemType) {
    const n = Number(qty || 0);
    if (itemType === 'rice') return E((n / 1000).toFixed(2)) + ' kg（' + E(n) + ' ' + E(unit || '克') + '）';
    return E(n) + ' ' + E(unit || '');
  }

  function inventoryView(data, names) {
    const stock = data?.inventory ?? data;
    const rows = Array.isArray(stock) ? stock : stock?.supplies;
    if (Array.isArray(rows)) {
      const riceHeader = Array.isArray(stock)
        ? ''
        : '<div class="grid-3" style="margin-bottom:12px">'
          + '<div class="card kpi-card"><span class="small">河粉账面库存</span><div class="kpi-value">' + E((Number(stock.riceGrams || 0) / 1000).toFixed(2)) + ' kg</div></div>'
          + '<div class="card kpi-card"><span class="small">待付款占用</span><div class="kpi-value">' + E((Number(stock.heldRiceGrams || 0) / 1000).toFixed(2)) + ' kg</div></div>'
          + '<div class="card kpi-card"><span class="small">当前可销售河粉</span><div class="kpi-value price">' + E((Number(stock.availableRiceGrams || 0) / 1000).toFixed(2)) + ' kg</div>'
          + (stock.riceLowStockThreshold != null
            ? '<div class="row" style="margin-top:4px"><span class="small">安全阈值 ' + E((Number(stock.riceLowStockThreshold) / 1000).toFixed(2)) + ' kg</span>'
              + (stock.riceLowStock ? '<span class="pill pill-accent">' + (Number(stock.availableRiceGrams || 0) <= 0 ? '已售罄' : '低库存') + '</span>' : '')
              + '</div>'
            : '')
          + '</div>'
          + '</div>';
      const ingredientsBlock = !Array.isArray(stock) && Array.isArray(stock.ingredients) && stock.ingredients.length
        ? '<div style="margin-bottom:12px">'
          + '<div class="row-between" style="margin-bottom:8px"><b>配菜/配方原料库存（整数单位）</b><span class="small">下单占用 · 付款实扣 · 未制作退款回补</span></div>'
          + '<div class="grid-4" data-ingredient-cards="1">'
          + stock.ingredients.map(ing => '<div class="card' + (ing.lowStock ? ' card-low-stock' : '') + '">'
            + '<div class="row-between"><b>' + E(ing.name) + '</b>'
            + (ing.soldOut
              ? '<span class="pill pill-accent">已售罄</span>'
              : (ing.lowStock ? '<span class="pill pill-warn">低库存</span>' : '<span class="pill pill-open">充足</span>'))
            + '</div>'
            + '<p class="soft" style="margin-top:6px">可用 <b class="num' + (ing.lowStock ? ' price' : '') + '">' + E(ing.availableQty) + ' ' + E(ing.unit) + '</b>'
            + (ing.heldQty > 0 ? ' · 占用 ' + E(ing.heldQty) + ' ' + E(ing.unit) : '') + '</p>'
            + '<p class="small">账面 ' + E(ing.stockQty) + ' ' + E(ing.unit) + ' · 安全阈值 ' + E(ing.lowStockThreshold) + ' ' + E(ing.unit) + '</p>'
            + '</div>').join('')
          + '</div>'
          + '</div>'
        : '';
      return riceHeader + ingredientsBlock + '<div class="grid-4">'
        + rows.map(x => '<div class="card">'
          + '<div class="row-between"><b>' + E(x.name || names(x.storeId) || x.productId) + '</b>'
          + (x.lowStockCount > 0 ? '<span class="pill pill-accent">低库存 ' + E(x.lowStockCount) + ' 项</span>' : '')
          + '</div>'
          + '<p class="soft" style="margin-top:4px">'
          + E(x.availableRiceGrams != null
            ? (x.availableRiceGrams / 1000).toFixed(2) + ' kg 可售'
            : ((x.qty ?? x.quantity ?? '—') + ' ' + (x.unit || '')))
          + '</p></div>').join('')
        + '</div>';
    }
    return stock && Number.isFinite(stock.stockGrams)
      ? '<p class="card">河粉可用原料：' + E((stock.stockGrams / 1000).toFixed(2)) + ' kg</p>'
      : '';
  }

  function supplyButton(action, id, label, cls = '') {
    return '<button type="button"' + (cls ? ' class="' + cls + '"' : '')
      + ' data-supply="' + E(action) + '" data-id="' + E(id) + '">' + E(label) + '</button>';
  }

  function deliveryFiveNodes(o, route, events, names) {
    const ds = o.deliveryStatus || o.delivery?.status;
    const cancelled = ds === 'cancelled' || ds === 'canceled' || o.status === 'cancelled';
    const findEv = (types, nodeId) => events.find(ev => {
      const t = ev.type || ev.action || ev.status;
      return types.includes(t) && (!nodeId || ev.nodeId === nodeId);
    });

    const packedEv = findEv(['packed']);
    const dispatchedEv = findEv(['dispatched']);
    const arrivedEv = findEv(['arrived'], route[1]?.id);
    const deliveredEv = findEv(['delivered']);
    const receivedEv = findEv(['received', 'received_with_issue', 'discrepancy_reship_received']);

    const reached1 = Boolean(packedEv) || ['packed', 'in_transit', 'delivered', 'received', 'received_with_issue', 'reship_pending', 'completed'].includes(ds);
    const reached2 = Boolean(dispatchedEv || o.dispatchedAt) || ['in_transit', 'delivered', 'received', 'received_with_issue', 'reship_pending', 'completed'].includes(ds);
    const reached3 = Boolean(arrivedEv) || ['delivered', 'received', 'received_with_issue', 'reship_pending', 'completed'].includes(ds);
    const reached4 = Boolean(deliveredEv || o.deliveredAt) || ['delivered', 'received', 'received_with_issue', 'reship_pending', 'completed'].includes(ds);
    const reached5 = Boolean(receivedEv || o.receivedAt) || ['received', 'received_with_issue', 'reship_pending', 'completed'].includes(ds);

    const steps = [
      { idx: 1, title: '工厂备货', place: route[0]?.name || '河粉工厂分拣仓', done: reached1, at: packedEv?.at },
      { idx: 2, title: '发车配送', place: '工厂冷链出车', done: reached2, at: dispatchedEv?.at || o.dispatchedAt },
      { idx: 3, title: '分拨中转', place: route[1]?.name || '区域分拨站', done: reached3, at: arrivedEv?.at },
      { idx: 4, title: '送达门店', place: route[2]?.name || names(o.storeId), done: reached4, at: deliveredEv?.at || o.deliveredAt },
      { idx: 5, title: ds === 'reship_pending' ? '待补发签收' : (ds === 'received_with_issue' ? '差异签收' : '门店签收'), place: '实收验收并入库', done: reached5, at: o.reshipReceivedAt || receivedEv?.at || o.receivedAt }
    ];

    const doneCount = steps.filter(s => s.done).length;
    let activeIdx = -1;
    if (!cancelled && doneCount < 5) activeIdx = doneCount;

    const html = '<ol class="stepper-5" aria-label="配送 5 节点进度">'
      + steps.map((s, i) => {
        const cls = s.done ? 'step-node done' : (i === activeIdx ? 'step-node active' : 'step-node');
        const timeLabel = s.done
          ? (s.at ? cnTime(s.at) : '已完成')
          : (cancelled ? '已取消' : (i === activeIdx ? '当前待推进' : '待到达'));
        return '<li class="' + cls + '">'
          + '<div class="step-head">'
          + '<span class="step-dot">' + (s.done ? '✓' : s.idx) + '</span>'
          + '<span class="step-title">' + E(s.title) + '</span>'
          + '</div>'
          + '<span class="step-place">' + E(s.place) + '</span>'
          + '<span class="step-time">' + E(timeLabel) + '</span>'
          + '</li>';
      }).join('')
      + '</ol>';

    return { html, doneCount };
  }

  function supplyOrders(xs, actor, names, intents, can = () => true) {
    const actionButton = (action, ...args) => supplyActionAllowed(can, action) ? supplyButton(action, ...args) : '';
    if (!xs?.length) return blank('暂无原料采购单。');
    return '<div class="stack">' + xs.map(o => {
      if (o.paymentIntentId) intents[o.id] = o.paymentIntentId;
      const approval = o.approvalStatus || 'pending';
      const pay = o.paymentStatus || o.payment?.status;
      const ds = o.deliveryStatus || o.delivery?.status;
      const delivery = o.delivery || {};
      const route = rowsOf(delivery.nodes || o.nodes || o.route?.nodes || delivery.route?.nodes || o.route);
      const events = rowsOf(delivery.timeline || o.timeline || o.events || delivery.events);
      const cancelled = ds === 'cancelled' || ds === 'canceled' || o.status === 'cancelled';
      const terminal = ['received', 'completed', 'cancelled', 'canceled', 'partial', 'partially_received', 'received_with_issue'].includes(ds)
        || ['cancelled', 'canceled'].includes(o.status)
        || approval === 'rejected';
      const approvalPillClass = approval === 'approved'
        ? 'pill pill-open'
        : (approval === 'rejected' ? 'pill pill-accent' : 'pill pill-warn');

      let actions = '';
      if (actor === 'store') {
        if (approval === 'approved' && pay === 'unpaid' && !terminal) {
          actions = actionButton('wallet', o.id, '余额模拟付款', 'primary')
            + actionButton('qr_intent', o.id, '生成扫码付款单')
            + ((intents[o.id] || o.paymentIntentId) ? actionButton('qr_confirm', o.id, '确认模拟扫码已付款', 'primary') : '')
            + actionButton('cancel', o.id, '取消采购', 'ghost');
        } else if (approval === 'pending' && pay === 'unpaid' && !cancelled) {
          actions = actionButton('cancel', o.id, '取消采购', 'ghost');
        }
        if (ds === 'delivered' && can('procurement:receipt')) {
          actions += '<form class="receipt stack card" style="width:100%;margin-top:8px" data-id="' + O(o, 'id') + '">'
            + '<b>门店到货实收确认</b>'
            + '<div class="grid">'
            + rowsOf(o.items).map(i => '<label>' + E(i.name || i.productId) + '（采购 ' + E(i.qty) + '）<br>'
              + '<input class="count" type="number" min="0" max="' + E(i.qty) + '" value="' + E(i.qty) + '" required name="' + O(i, 'productId') + '">'
              + '</label>').join('')
            + '</div>'
            + '<label class="field-full">如有差异，选择差异类型'
            + '<select name="issueType">'
            + '<option value="">足额签收（无差异）</option>'
            + '<option value="shortage">短少（实收少于采购数量）</option>'
            + '<option value="damaged">破损（到货破损不可用）</option>'
            + '</select>'
            + '</label>'
            + '<label class="field-full">短少或破损说明<input name="note" placeholder="如：外箱破损 1 件 / 少到 1 件" maxlength="100"></label>'
            + '<button type="submit" class="primary">确认签收并入库</button>'
            + '</form>';
        }
        if (o.discrepancy && o.discrepancy.status === 'reship_pending' && can('procurement:receipt')) {
          actions += '<form class="receipt reship-receipt stack card" style="width:100%;margin-top:8px" data-id="' + O(o, 'id') + '" data-reship="1">'
            + '<b>补发到货验收与入库（待门店签收）</b>'
            + '<div class="grid">'
            + rowsOf(o.discrepancy.items).map(d => '<label>' + E(d.name || d.productId) + '（待补发 ' + E(d.diffQty) + ' ' + E(d.unit || '') + '）<br>'
              + '<input class="count" type="number" min="0" max="' + E(d.diffQty) + '" value="' + E(d.diffQty) + '" required name="' + O(d, 'productId') + '">'
              + '</label>').join('')
            + '</div>'
            + '<label class="field-full">补发验收说明<input name="note" placeholder="如：补发商品已核验无误并入库" maxlength="100"></label>'
            + '<button type="submit" class="primary">确认补发签收并入库</button>'
            + '</form>';
        }
        if (pay === 'paid' && ds === 'await_dispatch') {
          actions += actionButton('cancel', o.id, '取消并模拟退款', 'danger');
        }
      } else if (actor === 'hq') {
        if (approval === 'pending' && !cancelled) {
          actions += actionButton('approve', o.id, '批准采购', 'primary')
            + actionButton('reject', o.id, '驳回采购', 'danger');
        }
        if (approval === 'approved' && pay === 'paid' && !terminal) {
          if (ds === 'await_dispatch' || ds === 'pending') actions += actionButton('pack', o.id, '确认备货', 'primary');
          if (ds === 'packed') actions += actionButton('dispatch', o.id, '发车配送', 'primary');
          if (ds === 'in_transit') {
            const node = route[1];
            const passed = node && events.some(ev => ev.type === 'arrived' && ev.nodeId === node.id);
            if (passed) actions += actionButton('deliver', o.id, '标记送达', 'primary');
            else if (node) actions += actionButton('arrive:' + node.id, o.id, '抵达 ' + node.name, 'primary');
          }
          if (['packed', 'in_transit', 'delivered'].includes(ds) && (!o.issue || o.issueResolution)) {
            actions += actionButton('exception', o.id, '登记配送异常', 'danger');
          }
        }
        if (o.discrepancy && o.discrepancy.status === 'pending') {
          if (pay === 'paid') {
            actions += actionButton('offset_confirmed', o.id, '确认冲销（模拟退款）', 'danger');
          }
          actions += actionButton('reshipped', o.id, '标记已补发', 'primary');
        } else if (o.issue && !o.discrepancy && !o.issueResolution) {
          actions += actionButton('resolve_issue', o.id, '记录异常结论');
        }
      }

      const { html: stepperHtml, doneCount } = deliveryFiveNodes(o, route, events, names);
      const activeDelivery = ['packed', 'in_transit', 'delivered'].includes(ds);
      const metaParts = [
        o.deliveryDate ? '配送日期 ' + o.deliveryDate : '',
        o.deliveryAddress ? '送至 ' + o.deliveryAddress : '',
        o.plannedStart && o.plannedEnd ? '预计 ' + cnTime(o.plannedStart) + ' 至 ' + cnTime(o.plannedEnd) : '',
        o.deliveredAt ? '实际送达 ' + cnTime(o.deliveredAt) : '',
        o.receivedAt ? '已签收 ' + cnTime(o.receivedAt) : ''
      ].filter(Boolean);

      const slaText = o.sla
        ? ({
          scheduled: '待按计划配送',
          await_approval: '待总部审批，批准后方可付款与备货',
          rejected: '总部已驳回，不可付款或备货',
          await_payment: '已批准待付款，预计窗口未锁定',
          overdue: '配送超时 ' + o.sla.lateMinutes + ' 分钟',
          late: '实际到店晚 ' + o.sla.lateMinutes + ' 分钟',
          on_time: '按时到店',
          cancelled: '已取消'
        }[o.sla.status] || '待更新') + (o.sla.transitMinutes != null ? ' · 实际运输 ' + o.sla.transitMinutes + ' 分钟' : '')
        : '';

      const disc = o.discrepancy;
      const discPillClass = disc?.status === 'pending'
        ? 'pill-accent'
        : (disc?.status === 'reship_pending' ? 'pill-warn' : 'pill-open');
      const discrepancyHtml = disc
        ? '<div class="notice stack" style="margin:0;gap:4px" data-discrepancy-status="' + E(disc.status) + '">'
          + '<div class="row">'
          + '<b>签收差异单（' + discrepancyType(disc.type) + '）</b>'
          + '<span class="pill ' + discPillClass + '">' + discrepancyState(disc.status) + '</span>'
          + '<span class="price push">差异金额 ' + fmt(disc.amountFen) + '</span>'
          + '</div>'
          + '<p class="small" style="color:var(--ink)">差异明细：'
          + rowsOf(disc.items).map(d => E(d.name || d.productId) + '（采 ' + E(d.orderedQty) + ' / 实收 ' + E(d.acceptedQty) + ' / 差 ' + E(d.diffQty) + '，' + fmt(d.diffFen) + '）').join('、')
          + '</p>'
          + '<p class="small" style="color:var(--ink)">门店说明：' + E(disc.note) + '</p>'
          + (disc.status === 'pending'
            ? '<p class="small">处理进度：待总部处理（确认冲销或安排补发）</p>'
            : (disc.status === 'reship_pending'
              ? '<p class="small" style="color:var(--ink)">总部补发说明（已补发待签收）：' + E(disc.resolutionNote || '')
                + (disc.reshippedAt ? ' · ' + E(cnTime(disc.reshippedAt)) : '')
                + ' · 待门店对补发部分签收入库后闭环</p>'
              : '<p class="small" style="color:var(--ink)">总部处理结论（' + discrepancyState(disc.status) + '）：' + E(disc.resolutionNote || '')
                + (disc.refundFen > 0 ? ' · 模拟冲销 ' + fmt(disc.refundFen) : '')
                + (disc.reshipReceivedAt ? ' · 门店补发签收 ' + E(cnTime(disc.reshipReceivedAt)) : '')
                + (disc.reshipReceiptNote ? '（' + E(disc.reshipReceiptNote) + '）' : '')
                + (!disc.reshipReceivedAt && disc.resolvedAt ? ' · ' + E(cnTime(disc.resolvedAt)) : '')
                + '</p>'))
          + '</div>'
        : (o.issue
          ? '<div class="notice" style="margin:0">异常说明：' + O(o.issue, 'note')
            + (o.issueResolution ? ' · 处理结论：' + O(o.issueResolution, 'note') : ' · 待总部处理') + '</div>'
          : '');

      return '<article class="card stack" data-approval-status="' + E(approval) + '">'
        + '<div class="row">'
        + '<b>' + E(o.number || o.id) + '</b>'
        + '<span class="soft">' + E(names(o.storeId)) + '</span>'
        + '<span class="' + approvalPillClass + '">' + approvalState(approval) + '</span>'
        + '<span class="pill">' + supplyState(pay) + '</span>'
        + '<span class="pill pill-accent">' + supplyState(ds) + '</span>'
        + '<span class="price push">' + fmt(o.totalFen) + '</span>'
        + '</div>'
        + '<p class="soft">' + rowsOf(o.items).map(x => E(x.name || x.productId) + ' × ' + E(x.qty)).join('、') + '</p>'
        + (approval === 'pending' && !cancelled
          ? '<div class="info-box small" style="margin:0">审批状态：<b>待总部审批</b>。未获总部批准前，不得模拟付款或备货。</div>'
          : '')
        + (approval === 'rejected'
          ? '<div class="notice" style="margin:0" data-rejection-reason="1"><b>总部已驳回</b> · 驳回原因：' + E(o.approvalReason || '未填写')
            + (o.rejectedAt ? '（' + E(cnTime(o.rejectedAt)) + '）' : '') + '</div>'
          : '')
        + (approval === 'approved' && o.approvedAt
          ? '<p class="small">总部审批：已批准' + (o.approvalReason ? '（备注：' + E(o.approvalReason) + '）' : '') + ' · ' + E(cnTime(o.approvedAt)) + '</p>'
          : '')
        + (slaText ? '<p class="small">时效状态：' + E(slaText) + '</p>' : '')
        + (o.refundAmountFen ? '<p class="small">模拟已冲销/退款（人民币 RMB）：' + fmt(o.refundAmountFen) + '</p>' : '')
        + ((intents[o.id] || o.paymentIntentId) && approval === 'approved' && pay === 'unpaid' && !terminal
          ? '<div class="sim-banner" style="margin:0"><span class="sim-tag">模拟/演示</span><span>模拟扫码付款单：'
            + E(intents[o.id] || o.paymentIntentId)
            + ' · 模拟余额/模拟扫码付款（非真实收款，人民币 RMB），仅作演示验证。</span></div>'
          : '')
        + discrepancyHtml
        + '<details class="order-detail"' + (activeDelivery ? ' open' : '') + '>'
        + '<summary>采购订单详情 · 配送 5 节点进度（已完成 ' + doneCount + '/5）</summary>'
        + '<div class="order-detail-body stack">'
        + stepperHtml
        + (route.length ? '<p class="small">配送路线：' + route.map(n => E(n.name || n.label || n)).join(' → ') + '</p>' : '')
        + (metaParts.length ? '<p class="small">' + metaParts.map(E).join(' · ') + '</p>' : '')
        + (o.receipt?.length
          ? '<p class="small">门店实收：' + o.receipt.map(r => E(o.items?.find(i => i.productId === r.productId)?.name || r.productId) + ' × ' + E(r.acceptedQty)).join('、') + '</p>'
          : '')
        + (o.reshipReceipt?.length
          ? '<p class="small">补发实收：' + o.reshipReceipt.map(r => E(o.items?.find(i => i.productId === r.productId)?.name || r.productId) + ' × ' + E(r.acceptedQty)).join('、') + '</p>'
          : '')
        + (events.length
          ? '<div><b class="small" style="color:var(--ink)">配送与流转记录（' + events.length + ' 条）</b>'
            + events.map(ev => '<p class="small">' + [
              cnTime(ev.at || ev.createdAt),
              eventState(ev.type || ev.action || ev.status),
              route.find(n => n.id === ev.nodeId)?.name,
              ev.note
            ].filter(Boolean).map(E).join(' · ') + '</p>').join('')
            + '</div>'
          : '')
        + '</div>'
        + '</details>'
        + (actions ? '<div class="row">' + actions + '</div>' : '')
        + '</article>';
    }).join('') + '</div>';
  }

  root.HF = {
    fmt, E, O, rowsOf, uuid, cDate, cnTime, state, eventState, supplyState,
    approvalState, discrepancyType, discrepancyState,
    createApi, resultUnknown, intentStorageError, validIntentId, durableLocalRead, durableLocalKeys, durableLocalWrite, durableIntentJournal,
    diagnoseAuthError, hasPermission, portalIdentity, scopedPortalApi, supplyActionAllowed,
    safeStorage, section, blank, heroArt, dishArt,
    menuGrid, cartSection, addCartItem, syncProductCardPrice,
    diningLabel, orderCards, formatStockQty, inventoryView, supplyOrders
  };
})(globalThis);
