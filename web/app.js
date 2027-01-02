'use strict';
(function initCustomer(root) {
  const {
    E, O, uuid, createApi, scopedPortalApi, resultUnknown, intentStorageError, validIntentId,
    durableLocalRead, durableLocalKeys, durableLocalWrite, durableIntentJournal,
    section, heroArt, menuGrid, cartSection, addCartItem, syncProductCardPrice, orderCards
  } = root.HF;
  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const CLIENT_KEY = 'hfClient';
  const INTENT_PREFIX = 'hfCustomerIntent:v1:';
  const PAID = new Set(['paid', 'preparing', 'ready', 'completed']);
  const TERMINAL = new Set([...PAID, 'expired', 'cancelled', 'refunded']);
  const STATE_LABEL = { expired: '已超时', cancelled: '已取消', refunded: '已退款' };
  const CLOSED = new Set(['resolved', 'rejected']);

  let clientId = null;
  let identityNotice = '';
  let storeId = 'longxu';
  let cart = [];
  let cartIntentId = null;
  let diningType = 'pickup';
  let tableNo = '';
  let busy = false;
  let generation = 0;
  let catalog;
  let orders = [];
  let pending = [];
  let editable = false;
  const names = id => catalog?.stores?.find(x => x.id === id)?.name || id;
  const nonempty = x => typeof x === 'string' && x.length > 0;
  const plain = x => !!x && typeof x === 'object' && !Array.isArray(x);
  const timeValid = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) && Number.isFinite(Date.parse(x));

  // Anonymous Web is an explicitly local demonstration identity, not a
  // substitute for the real WeChat/customer login required outside demo mode.
  const missingAnchorError=()=>intentStorageError('本机旧请求待核对或保存记录无法可靠核验，只能浏览菜单。');
  function closedNamespaceSnapshot() {
    // Validate the union of indexes and independent records across ALL old
    // customer-demo contexts. This private snapshot is never rendered/logged.
    const keys=durableLocalKeys().filter(k=>k==='hfCustomerIntent' || k.startsWith('hfCustomerIntent:')).sort();
    const raw=new Map(), contexts=new Map();
    for (const key of keys) {
      if (!key.startsWith(INTENT_PREFIX)) throw missingAnchorError();
      const parts=key.slice(INTENT_PREFIX.length).split(':');
      if (parts.length!==3 && parts.length!==4) throw missingAnchorError();
      const oldClient=decodeURIComponent(parts[0]), oldStore=decodeURIComponent(parts[1]);
      if (!validIntentId(oldClient) || !nonempty(oldStore) || encodeURIComponent(oldClient)!==parts[0]
        || encodeURIComponent(oldStore)!==parts[1]) throw missingAnchorError();
      const contextKey=INTENT_PREFIX+parts[0]+':'+parts[1];
      const value=durableLocalRead(key);
      if (typeof value!=='string') throw missingAnchorError();
      raw.set(key,value);
      const oldOwner={portal:'customer-demo',clientId:oldClient,storeId:oldStore};
      let context=contexts.get(contextKey);
      if (!context) {
        context={index:null,records:new Set()};
        contexts.set(contextKey,context);
      }
      const data=JSON.parse(value);
      if (parts.length===3 && parts[2]==='index') {
        if (!Array.isArray(data) || !data.every(validIntentId) || new Set(data).size!==data.length) throw missingAnchorError();
        context.index=data;
      } else if (parts.length===4 && parts[2]==='record' && validIntentId(parts[3])) {
        if (!plain(data) || data.id!==parts[3] || !validClosedRecord(data,oldOwner)) throw missingAnchorError();
        context.records.add(parts[3]);
      } else throw missingAnchorError();
    }
    for (const context of contexts.values()) {
      if (context.index && context.index.some(id=>!context.records.has(id))) throw missingAnchorError();
    }
    return JSON.stringify([...raw.entries()]);
  }
  function getClient() {
    const existing = durableLocalRead(CLIENT_KEY);
    if (existing === null) {
      try {
        const before=closedNamespaceSnapshot();
        if (before!==closedNamespaceSnapshot() || durableLocalRead(CLIENT_KEY)!==null) throw missingAnchorError();
      } catch { throw missingAnchorError(); }
      const id = uuid();
      durableLocalWrite(CLIENT_KEY, id);
      return id;
    }
    if (!validIntentId(existing)) throw intentStorageError('本机演示身份无法核验，只能浏览菜单。');
    return existing;
  }
  let menuBrowse = { query: '', category: '' };
  function resetView() {
    menuBrowse = { query: '', category: '' };
    cart = [];
    cartIntentId = null;
    tableNo = '';
    diningType = 'pickup';
    catalog = null;
    orders = [];
    pending = [];
    editable = false;
    screen.innerHTML = '';
  }
  function syncClient() {
    let next = null;
    identityNotice='';
    try { next = getClient(); } catch (e) { identityNotice=e.message; }
    if (next === clientId) return false;
    const hadClient = clientId !== null;
    clientId = next;
    resetView();
    return hadClient;
  }

  function scopeFor(id) {
    const owner = { portal: 'customer-demo', clientId, storeId };
    const key = owner.clientId ? INTENT_PREFIX + encodeURIComponent(owner.clientId) + ':' + encodeURIComponent(owner.storeId) : null;
    const current = () => {
      if (id !== generation || owner.storeId !== storeId || owner.clientId !== clientId) return false;
      if (!owner.clientId) return true;
      try { return durableLocalRead(CLIENT_KEY) === owner.clientId; } catch { return false; }
    };
    const scoped = scopedPortalApi(() => null, current);
    return { ...scoped, current, owner, key, journal: key ? durableIntentJournal(key) : null };
  }

  // Normalize only the actual business identifiers/options/quantities and
  // text according to current server semantics. No historical price estimation.
  function canonicalOrder(value) {
    if (!plain(value) || !nonempty(value.storeId) || !validIntentId(value.clientId)
      || !validIntentId(value.requestId) || value.channel !== 'mini'
      || !['pickup','dine_in'].includes(value.diningType)
      || typeof value.note !== 'string' || value.note.trim().length > 120
      || !Array.isArray(value.items) || value.items.length === 0 || value.items.length > 25) {
      return null;
    }
    const table = value.diningType === 'dine_in' ? (typeof value.tableNo === 'string' ? value.tableNo.trim() : '') : null;
    if (value.diningType === 'dine_in' && (!table || table.length > 20)) return null;
    if (value.diningType === 'pickup' && value.tableNo != null && value.tableNo !== '') return null;
    const items = [];
    for (const row of value.items) {
      if (!plain(row) || !nonempty(row.productId) || !nonempty(row.sizeId)
        || !Array.isArray(row.toppingIds) || !row.toppingIds.every(nonempty)
        || new Set(row.toppingIds).size !== row.toppingIds.length
        || !Number.isSafeInteger(row.qty) || row.qty < 1 || row.qty > 20) return null;
      items.push({ productId: row.productId, sizeId: row.sizeId, toppingIds: [...row.toppingIds], qty: row.qty });
    }
    return {
      storeId: value.storeId, clientId: value.clientId, requestId: value.requestId, channel: 'mini',
      diningType: value.diningType, tableNo: table, items, note: value.note.trim()
    };
  }
  const samePayload = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function validOrder(order, scope) {
    const payload = canonicalOrder(order);
    if (!payload || payload.clientId !== scope.owner.clientId || order.customerUserId || order.createdByUserId
      || !validIntentId(order.id) || !nonempty(order.number) || !timeValid(order.createdAt)
      || !Number.isSafeInteger(order.totalFen) || order.totalFen <= 0
      || (order.status !== 'pending_payment' && !TERMINAL.has(order.status))) return false;
    // Check the server's own snapshot arithmetic, not today's catalog price.
    let sum=0;
    for (const item of order.items) {
      if (!Number.isSafeInteger(item.unitFen) || item.unitFen < 0 || !Number.isSafeInteger(item.totalFen)
        || item.totalFen !== item.unitFen*item.qty) return false;
      sum+=item.totalFen;
      if (!Number.isSafeInteger(sum)) return false;
    }
    if (sum!==order.totalFen) return false;
    if (PAID.has(order.status)) return timeValid(order.paidAt) && !order.refundedAt;
    if (order.status==='refunded') return timeValid(order.paidAt) && timeValid(order.refundedAt);
    if (order.status==='cancelled') return (!order.paidAt || timeValid(order.paidAt)) && (!order.refundedAt || timeValid(order.refundedAt));
    return !order.paidAt && !order.refundedAt;
  }
  function matchesRecord(record, order, scope) {
    return validOrder(order, scope) && order.storeId === scope.owner.storeId
      && (!record.orderId || record.orderId === order.id)
      && order.demoAnonymous === true
      && samePayload(canonicalOrder(order), record.payload);
  }

  function validClosedRecord(rec, owner) {
    if (!plain(rec) || !validIntentId(rec.id) || rec.v!==1 || !samePayload(rec.owner,owner)
      || !['checkout','pay'].includes(rec.operation)
      || Object.keys(rec).sort().join(',')!=='id,operation,orderId,owner,phase,status,v') return false;
    if (rec.phase==='resolved') return TERMINAL.has(rec.status) && validIntentId(rec.orderId);
    if (rec.phase==='rejected') return rec.status==='rejected'
      && (rec.orderId===null || (rec.operation==='pay' && validIntentId(rec.orderId)));
    return false;
  }
  function readRecords(scope, includeClosed = false) {
    scope.check();
    if (!scope.journal) throw intentStorageError(identityNotice || '本机演示身份无法可靠保存，只能浏览菜单。');
    const records = scope.journal.read();
    for (const rec of records) {
      if (!plain(rec) || !validIntentId(rec.id) || rec.v !== 1 || !samePayload(rec.owner, scope.owner)
        || !['checkout', 'pay'].includes(rec.operation)
        || !['create_pending','order_known','pay_pending','resolved','rejected'].includes(rec.phase)) throw intentStorageError();
      if (CLOSED.has(rec.phase)) {
        if (!validClosedRecord(rec,scope.owner)) throw intentStorageError();
        continue;
      }
      const payload = canonicalOrder(rec.payload);
      if (!payload || !samePayload(payload,rec.payload) || payload.clientId !== scope.owner.clientId
        || payload.storeId !== scope.owner.storeId
        || (rec.operation === 'checkout' && payload.requestId !== rec.id)
        || (rec.attemptId !== null && !validIntentId(rec.attemptId))
        || (rec.phase !== 'create_pending' && !validIntentId(rec.orderId))
        || (rec.phase === 'create_pending' && (rec.orderId !== null || rec.operation !== 'checkout'))) throw intentStorageError();
    }
    return includeClosed ? records : records.filter(rec => !CLOSED.has(rec.phase));
  }
  function saveRecord(scope, record, previous) {
    scope.check();
    const result = scope.journal.save(record, previous);
    scope.check();
    return result;
  }
  function closeRecord(scope, record, status, orderId = record.orderId) {
    // Drop the user's note and options once the operation is conclusively
    // resolved. The tombstone prevents silently treating an old intent as new.
    const closed = { v:1, id:record.id, owner:record.owner, operation:record.operation,
      phase: status === 'rejected' ? 'rejected' : 'resolved', orderId, status };
    saveRecord(scope, closed, record);
    if (cartIntentId === record.id) {
      if (status !== 'rejected') {
        cart = [];
        tableNo = '';
      }
      cartIntentId = null;
    }
  }
  function paidMessage(order) {
    return '模拟付款已完成（非真实收款），取餐号 ' + (order.pickupNo || '—') + '，订单号 ' + order.number + '。';
  }
  function finish(scope, record, order) {
    if (!matchesRecord(record, order, scope) || !TERMINAL.has(order.status)) throw resultUnknown();
    closeRecord(scope, record, order.status, order.id);
    return PAID.has(order.status) ? paidMessage(order)
      : '已核对原订单 ' + order.number + '：' + STATE_LABEL[order.status] + '（模拟/演示），未自动付款或重下单。';
  }

  async function fetchOrders(scope) {
    if (!scope.owner.clientId) throw intentStorageError();
    // An anonymous request must not send an employee-style storeId parameter.
    const res = await scope.api('/orders?channel=mini&clientId=' + encodeURIComponent(scope.owner.clientId),
      undefined, value => Array.isArray(value.orders) && value.orders.every(o => validOrder(o, scope)));
    return res.orders;
  }
  function uniqueDemoOrder(list, id, requestId, scope) {
    // BOTH identifiers must be unique across the FULL authorized GET result
    // before filtering by store or status, and refer to the same proven row.
    const byId=list.filter(o=>o.id===id);
    if (byId.length!==1) return null;
    const order=byId[0];
    const req=requestId??order.requestId;
    const byRequest=list.filter(o=>o.requestId===req);
    if (byRequest.length!==1 || byRequest[0]!==order || order.requestId!==req
      || !validOrder(order,scope) || order.storeId!==scope.owner.storeId || order.demoAnonymous!==true) return null;
    return order;
  }
  const pendingConflictNotice = '部分历史待付单的编号或演示归属尚未确认，仅供只读核对。';
  function hasUnconfirmedPending(list, scope) {
    return list.some(o => o.storeId===scope.owner.storeId && o.status==='pending_payment'
      && uniqueDemoOrder(list,o.id,o.requestId,scope)!==o);
  }
  function requireConfirmedPending(list, scope) {
    scope.check();
    if (hasUnconfirmedPending(list,scope)) throw Error(pendingConflictNotice);
  }
  function findProof(record, list, scope) {
    const byRequest=list.filter(o=>o.requestId===record.payload.requestId);
    const byId=record.orderId?list.filter(o=>o.id===record.orderId):[];
    if (!byRequest.length && !byId.length) return {kind:'absent',retry:record.operation==='checkout' && !record.orderId};
    if (byRequest.length!==1) return {kind:'conflict'};
    const candidate=uniqueDemoOrder(list,record.orderId||byRequest[0].id,record.payload.requestId,scope);
    if (!candidate || !matchesRecord(record,candidate,scope)) return {kind:'conflict'};
    return {kind:'found',order:candidate};
  }
  function reconcile(scope, list) {
    let notice = '';
    const remaining = [];
    for (let record of readRecords(scope)) {
      const proof = findProof(record,list,scope);
      if (proof.kind === 'found') {
        const order = proof.order;
        if (TERMINAL.has(order.status)) {
          notice = finish(scope,record,order);
          continue;
        }
        if (!record.orderId) {
          const next={ ...record, orderId:order.id, phase:'order_known' };
          record=saveRecord(scope,next,record);
        }
        notice = '已查到原订单 ' + order.number + '，仍待模拟付款；请核对后手动继续，不自动付款。';
      } else {
        notice = proof.kind === 'conflict'
          ? '原请求匹配结果不唯一或信息不一致，暂不重新下单或付款。'
          : '原请求结果未确认，未查到可确认的原订单；不会自动重新下单或付款。';
      }
      remaining.push({ record, proof });
    }
    return { remaining, notice };
  }

  function intentPanel(entries, readable) {
    if (!entries.length) return '';
    const only = entries.length === 1;
    return '<aside class="card bag-sticky" aria-label="待核对购物袋">'
      + '<div class="section-head"><h2>购物袋 · 待核对</h2><span class="sim-tag">模拟/演示</span></div>'
      + '<p class="notice">原请求尚未确认，已保留原商品与请求编号；不自动重下单，不自动付款。请先核对同门店原订单。</p>'
      + entries.map(({record,proof}) => '<div class="card stack">'
        + '<p class="small">原请求编号：' + E(record.payload.requestId) + '</p>'
        + '<p class="small">' + (record.payload.diningType === 'dine_in' ? '堂食 · 桌号 ' + E(record.payload.tableNo) : '自提') + '</p>'
        + '<p class="soft">' + record.payload.items.map(x => {
          const p = catalog?.products?.find(y => y.id === x.productId);
          const size = p?.sizes?.find(y => y.id === x.sizeId);
          return E(p?.name || x.productId) + ' · ' + E(size?.name || x.sizeId) + ' × ' + E(x.qty)
            + (x.toppingIds.length ? '（' + E(x.toppingIds.join(' / ')) + '）' : '');
        }).join('、') + '</p>'
        + (record.payload.note ? '<p class="small">备注：' + E(record.payload.note) + '</p>' : '')
        + (proof?.kind === 'found' ? '<p>原订单：' + E(proof.order.number) + ' · 待模拟付款 · ' + root.HF.fmt(proof.order.totalFen) + '</p>' : '')
        + (only && readable && proof?.kind === 'found'
          ? '<button type="button" class="primary" data-pay="' + E(proof.order.id) + '">继续模拟付款（非真实收款）</button>' : '')
        + (only && readable && proof?.kind === 'absent' && proof.retry
          ? '<button type="button" class="ghost" data-retry-intent="' + E(record.id) + '">明确重试原下单请求（同一编号，不自动付款）</button>' : '')
        + '</div>').join('')
      + '<button type="button" class="ghost" id="refresh-intent">仅查证原订单状态</button>'
      + '</aside>';
  }

  const storeSelect = () => '<select id="store" aria-label="选择门店">'
    + catalog.stores.map(x => '<option value="' + O(x, 'id') + '" ' + (storeId === x.id ? 'selected' : '') + '>' + O(x, 'name') + '</option>').join('')
    + '</select>';
  function hero(b) {
    if (!b?.active) return '';
    return '<section class="hero">'
      + '<div>'
      + '<div class="hero-kicker">' + O(b, 'kicker') + '</div>'
      + '<h1>' + O(b, 'title') + '</h1>'
      + '<p class="hero-sub">' + O(b, 'subtitle') + '</p>'
      + '<a class="hero-cta" href="#menu">' + O(b, 'cta') + '</a>'
      + '</div>'
      + '<div class="hero-art">' + heroArt + '</div>'
      + '</section>';
  }

  // Browse only the already-visible catalog. Never rebuild a product form on filter
  // changes: hiding a card must not discard a bowl size or selected toppings.
  function mountMenuBrowse(products) {
    const heading = screen.querySelector?.('#menu');
    const template = document.querySelector('#customer-menu-tools');
    if (!heading || !template?.content) return;
    const panel = template.content.firstElementChild.cloneNode(true);
    const input = panel.querySelector('input');
    const clear = panel.querySelector('[data-clear-menu]');
    const count = panel.querySelector('[role=status]');
    const categories = panel.querySelector('[role=group]');
    const empty = panel.querySelector('.menu-discovery-empty');
    const normalize = text => String(text ?? '').normalize('NFKC').trim().toLowerCase();
    const byId = new Map(products.map(p => [p.id, p]));
    const cards = [...screen.querySelectorAll('form.product-card')].map(card => {
      const product = byId.get(card.dataset.id);
      const search = [product?.name, ...(product?.toppings || []).map(t => t.name)].map(normalize);
      return { card, category: product?.category || '', search };
    });
    const groups = [...new Set(cards.map(x => x.category).filter(Boolean))];
    if (!groups.includes(menuBrowse.category)) menuBrowse.category = '';
    input.value = menuBrowse.query;
    for (const category of ['', ...groups]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = category || '全部分类';
      button.dataset.category = category;
      button.addEventListener('click', () => { menuBrowse.category = category; apply(); });
      categories.append(button);
    }
    function apply() {
      const query = normalize(input.value);
      let visible = 0;
      for (const { card, category, search } of cards) {
        card.hidden = Boolean((menuBrowse.category && category !== menuBrowse.category)
          || (query && !search.some(value => value.includes(query))));
        if (!card.hidden) visible++;
      }
      for (const button of categories.children) {
        button.setAttribute('aria-pressed', String(button.dataset.category === menuBrowse.category));
      }
      count.textContent = visible + ' / ' + cards.length + ' 款';
      clear.disabled = !input.value && !menuBrowse.category;
      empty.hidden = visible > 0;
      if (!visible) empty.textContent = cards.length
        ? '没有匹配的河粉。试试其他菜名、配菜或清除筛选。' : '本店暂无菜单。';
    }
    input.addEventListener('input', () => { menuBrowse.query = input.value; apply(); });
    clear.addEventListener('click', () => {
      menuBrowse = { query: '', category: '' };
      input.value = '';
      apply();
      input.focus();
    });
    mountDishComparison(panel, cards, byId);
    heading.after(panel);
    apply();
  }

  // Scope all comparison state to this freshly rendered menu, not storage or cart.
  function mountDishComparison(panel, cards, byId) {
    const details = panel.querySelector('[data-dish-compare]');
    if (!details) return;
    const dishes = new Map();
    for (const { card } of cards) {
      const dish = byId.get(card.dataset.id);
      if (dish) dishes.set(dish.id, { dish, soldOut: card.classList.contains('is-sold-out') });
    }
    if (dishes.size < 2) return;
    const selects = [...details.querySelectorAll('select')];
    const previous = [];
    for (const [side, select] of selects.entries()) {
      for (const [id, { dish }] of dishes) {
        const option = document.createElement('option');
        option.value = id;
        option.textContent = dish.name;
        select.append(option);
      }
      select.selectedIndex = side;
      select.addEventListener('change', () => {
        // Choosing the other bowl swaps columns rather than comparing a dish with itself.
        const peer = selects[1 - side];
        if (peer.value === select.value) peer.value = previous[side];
        update();
      });
    }
    function optionNames(options, fallback) {
      return options.map(o => o.name + (o.available === false ? '（已售罄）' : '')).join('、') || fallback;
    }
    function update() {
      for (const [side, select] of selects.entries()) {
        previous[side] = select.value;
        const { dish, soldOut } = dishes.get(select.value);
        const row = {
          name: dish.name, state: soldOut ? '菜品已售罄' : '见本店点单卡',
          sizes: optionNames(dish.sizes, '未列碗型'),
          toppings: optionNames(dish.toppings, '未列可选配菜')
        };
        for (const [key, value] of Object.entries(row)) {
          details.querySelectorAll('[data-compare-field="' + key + '"]')[side].textContent = value;
        }
      }
    }
    update();
    details.hidden = false;
  }

  async function render(scope) {
    const cat = await scope.api('/catalog?storeId=' + encodeURIComponent(scope.owner.storeId), undefined,
      x => x.store?.id === scope.owner.storeId && Array.isArray(x.stores) && Array.isArray(x.products));
    scope.check();
    let readable = false, storageOK = false, list = [], notice = '', recovery = '';
    let entries = [];
    try {
      entries = readRecords(scope).map(record => ({record, proof:null}));
      storageOK = true;
    } catch (e) { scope.check(); notice = e.message; }
    if (scope.owner.clientId) {
      try { list = await fetchOrders(scope); readable = true; }
      catch (e) { scope.check(); notice = notice || (e.status === 401 || e.status === 403
        ? '当前顾客身份未获演示查单权限，只能浏览；待核对原请求不会自动重发。' : e.message); }
    }
    if (storageOK && readable) {
      try {
        const confirmed = reconcile(scope,list);
        entries=confirmed.remaining;
        recovery=confirmed.notice;
        // A different window may have concluded our own basket intent.
        // Never submit the same visible basket anew before a fresh GET
        // establishes its old terminal result.
        if (cartIntentId && !entries.some(x=>x.record.id===cartIntentId)) {
          const old=readRecords(scope,true).find(x=>x.id===cartIntentId);
          if (old?.phase==='rejected') cartIntentId=null;
          else if (old?.phase==='resolved') {
            const proven=old.operation==='checkout'?uniqueDemoOrder(list,old.orderId,old.id,scope):null;
            if (proven && TERMINAL.has(proven.status)) {
              cart=[]; tableNo=''; cartIntentId=null;
              recovery=PAID.has(proven.status)?paidMessage(proven)
                :'已核对原订单 '+proven.number+'：'+STATE_LABEL[proven.status]+'（模拟/演示）。';
            } else { storageOK=false; notice='本机旧购物袋仍待核对，不重新下单。'; }
          } else { storageOK=false; notice='原购物袋记录不再完整，须先核对原订单。'; }
        }
      } catch (e) { scope.check(); storageOK=false; notice=e.message; }
    }
    scope.check();
    catalog = cat;
    orders = list.filter(o=>o.storeId === scope.owner.storeId);
    const pendingConflict = readable && hasUnconfirmedPending(list,scope);
    if (pendingConflict) notice=notice || pendingConflictNotice;
    pending = entries;
    const writable = storageOK && readable && !pendingConflict;
    editable = writable && !pending.length;
    const stockKg = (Number(catalog.stockGrams || 0) / 1000).toFixed(2);
    const storeClosed = catalog.isOpen === false;
    const sidebar = pending.length ? intentPanel(pending, writable)
      : editable ? cartSection(cart, { inSidebar: true, submitLabel: '提交订单并模拟付款', diningType, tableNo, storeClosed, catalog })
        : '<aside class="card bag-sticky"><h2>购物袋</h2><p class="notice">当前只能浏览；请先确认本机记录与演示点单权限。</p>'
          + cart.map(x=>'<p class="soft">'+E(x.name)+' · '+E(x.spec)+' × '+E(x.qty)+'</p>').join('')
          + '<button type="button" class="ghost" id="refresh-intent">重新核对</button></aside>';
    screen.innerHTML = hero(catalog.banner)
      + '<div class="card store-bar">'
      + '<div class="store-bar-left">'
      + '<b>当前点单门店</b>'
      + storeSelect()
      + '<span class="pill">' + O(catalog.store, 'kind') + '</span>'
      + (storeClosed ? '<span class="pill pill-accent">已打烊</span>' : '<span class="pill pill-open">营业中</span>')
      + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
      + '</div>'
      + '<span class="pill">河粉可售余量 ' + E(stockKg) + ' kg</span>'
      + '</div>'
      + '<div class="sim-banner"><span class="sim-tag">模拟/演示 · 非实名</span><span>本机演示点单，非真实身份认证或真实收款。</span></div>'
      + (notice ? '<div class="notice" role="alert">' + E(notice) + '</div>' : '')
      + (storeClosed ? '<div class="notice" role="alert">当前门店已打烊，暂不接单；请切换其他营业门店或稍后再来。</div>' : '')
      + '<div class="consumer-layout">'
      + '<div>' + menuGrid(catalog, { intentLocked:!editable }) + '</div>'
      + sidebar
      + '</div>'
      + section('我的订单', orderCards(orders, null, names, (_perm,o) => editable && uniqueDemoOrder(list,o.id,o.requestId,scope)===o), '<span class="pill">人民币 RMB</span>');
    mountMenuBrowse(catalog.products);
    return { recovery, notice };
  }

  function showUnconfirmed(scope) {
    scope.check();
    editable=false;
    let entries=pending;
    try { entries=readRecords(scope).map(record=>({record,proof:null})); } catch {}
    pending=entries;
    const notice='<div class="notice" role="alert">暂无法读取当前菜单或订单状态。原购物袋及待核对请求不会自动重发或付款。</div>';
    screen.innerHTML=notice+(entries.length?intentPanel(entries,false)
      :'<div class="card"><button type="button" class="ghost" id="refresh-intent">重新核对当前门店</button></div>');
  }

  async function run(f) {
    if (busy) return;
    const changed = syncClient();
    busy = true;
    const id = ++generation;
    const scope = scopeFor(id);
    message.textContent = '';
    try {
      let msg = '', err = null;
      try {
        msg = changed ? '本机演示会话已切换，请重新选择商品。' : await f(scope);
      } catch (e) { err = e; }
      if (!scope.current()) return;
      let rendered = {};
      try { rendered = await render(scope); }
      catch (e) {
        if (!scope.current()) return;
        showUnconfirmed(scope);
        if (!err) err = e;
      }
      if (scope.current()) {
        // A fresh, verified GET may establish a more precise result than a
        // transport error; never replace it by a fabricated "paid" message.
        message.textContent = (!scope.owner.clientId && identityNotice) || rendered.recovery || err?.message || msg || rendered.notice || '';
      }
    } finally {
      if (id === generation) {
        busy = false;
        if (!scope.current()) {
          resetView();
          clientId = null;
          message.textContent = '本机演示会话已变化，请重新核对。';
          void run(() => '本机演示会话已变化，请重新核对。');
        }
      }
    }
  }

  function requireEditable(scope) {
    scope.check();
    if (!editable || cartIntentId || readRecords(scope).length) throw Error('请先核对原请求状态，再明确开始新订单。');
  }
  async function withIntentLock(scope, callback) {
    if (scope.key && typeof root.navigator?.locks?.request === 'function') {
      return root.navigator.locks.request(scope.key, async () => { scope.check(); return callback(); });
    }
    scope.check();
    return callback();
  }
  function requireCurrentRecord(scope, record) {
    const current=readRecords(scope);
    if (current.length!==1 || !samePayload(current[0],record)) {
      throw Object.assign(Error('待核对记录已变化，请重新查证。'), { code:'INTENT_STATE_CHANGED' });
    }
  }
  function startRecord(scope, payload, operation, orderId=null) {
    if (readRecords(scope).length) throw Error('已有待核对原请求，请先核对。');
    const rec={ v:1, id:operation==='checkout'?payload.requestId:uuid(), owner:scope.owner, operation,
      phase:orderId?'order_known':'create_pending', attemptId:null, payload, orderId };
    saveRecord(scope,rec,null);
    // Separate keys ensure that concurrent local windows cannot overwrite
    // another unresolved request. Do not submit our record if another wins.
    const after=readRecords(scope);
    if (after.length!==1 || after[0].id!==rec.id) {
      closeRecord(scope,rec,'rejected');
      throw Error('另一窗口存在待核对操作，未提交本次新请求。');
    }
    return rec;
  }
  async function payOriginal(scope, record, list) {
    requireCurrentRecord(scope,record);
    requireConfirmedPending(list,scope);
    if (!record.orderId) throw resultUnknown();
    const proof = findProof(record,list,scope);
    if (proof.kind!=='found') throw resultUnknown();
    if (TERMINAL.has(proof.order.status)) return finish(scope,record,proof.order);
    // The attempt nonce only fences late local callbacks. The original order
    // ID and the server's payment idempotency remain the business identity.
    record=saveRecord(scope,{...record,phase:'pay_pending',attemptId:uuid()},record);
    requireCurrentRecord(scope,record);
    const o=await scope.api('/orders/'+encodeURIComponent(record.orderId)+'/pay',
      {clientId:scope.owner.clientId}, value=>matchesRecord(record,value,scope));
    if (!TERMINAL.has(o.status)) throw resultUnknown();
    return finish(scope,record,o);
  }
  async function createOriginal(scope, record, first, list) {
    requireCurrentRecord(scope,record);
    requireConfirmedPending(list,scope);
    // A later explicit same-request retry in another window must not let the
    // older response release or overwrite this local intent.
    record=saveRecord(scope,{...record,attemptId:uuid()},record);
    requireCurrentRecord(scope,record);
    let o;
    try {
      o=await scope.api('/orders',record.payload,value=>matchesRecord(record,value,scope));
    } catch (e) {
      scope.check();
      // These three authoritative first-create rejections are pre-commit
      // business failures. Preserve the basket for correction; unknown or a
      // replay outcome is never dismissed on the strength of a later error.
      if (first && e.status===409 && ['INSUFFICIENT_STOCK','STORE_CLOSED','PRODUCT_SOLD_OUT'].includes(e.code)) {
        closeRecord(scope,record,'rejected');
      }
      throw e;
    }
    scope.check();
    if (TERMINAL.has(o.status)) return finish(scope,record,o);
    // Before any follow-on POST, durably remember the authoritative original
    // order ID. Failed persistence leaves this attempt frozen for GET recovery.
    record=saveRecord(scope,{...record,orderId:o.id,phase:'order_known'},record);
    if (first && o.status==='pending_payment') {
      // Even a valid creation reply is not a fresh read of all currently
      // pending orders. Persist the ID, then confirm scope and the complete
      // authorized list before the original explicit click may continue.
      const fresh = await fetchOrders(scope);
      return payOriginal(scope,record,fresh);
    }
    return '已查到原订单 ' + o.number + '，请核对后手动继续模拟付款。';
  }

  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus)) return;
    const d = b.dataset || {};
    if (b.id==='refresh-intent') return run(()=>{});
    if (d.minus !== undefined) return run(scope => {
      requireEditable(scope);
      const n = Number(d.minus);
      if (cart[n] && --cart[n].qty <= 0) cart.splice(n, 1);
    });
    if (d.plus !== undefined) return run(scope => {
      requireEditable(scope);
      const n = Number(d.plus);
      if (cart[n] && cart[n].qty < 20) cart[n].qty++;
    });
    if (d.retryIntent) return run(scope=>withIntentLock(scope,async()=>{
      const list=await fetchOrders(scope);
      requireConfirmedPending(list,scope);
      const {remaining,notice}=reconcile(scope,list);
      if (remaining.length!==1 || remaining[0].record.id!==d.retryIntent
        || remaining[0].proof.kind!=='absent' || !remaining[0].proof.retry) return notice || '原请求状态已变化，请核对。';
      return createOriginal(scope,remaining[0].record,false,list);
    }));
    if (d.pay) return run(scope=>withIntentLock(scope,async()=>{
      const list=await fetchOrders(scope);
      requireConfirmedPending(list,scope);
      const {remaining,notice}=reconcile(scope,list);
      if (remaining.length) {
        if (remaining.length!==1 || remaining[0].proof.kind!=='found' || remaining[0].proof.order.id!==d.pay) {
          return notice || '请先查证原订单，不自动付款。';
        }
        return payOriginal(scope,remaining[0].record,list);
      }
      const order=uniqueDemoOrder(list,d.pay,null,scope);
      if (!order || order.status!=='pending_payment') return notice || '原订单编号、演示归属或待付状态未确认，暂不模拟付款。';
      const payload=canonicalOrder(order);
      if (!payload) throw resultUnknown();
      return payOriginal(scope,startRecord(scope,payload,'pay',order.id),list);
    }));
  });

  document.addEventListener('input', e => {
    const t = e.target;
    if (!busy && editable && t?.name === 'tableNo') tableNo = String(t.value || '').slice(0, 20);
  });
  document.addEventListener('change', e => {
    const t = e.target;
    if (!t) return;
    if (t.id === 'store') {
      if (t.value===storeId) return run(()=>{});
      if (!catalog?.stores?.some(x=>x.id===t.value)) return;
      // Store selection is allowed during an in-flight request: the old
      // generation may finish server-side, but cannot resume payment or paint.
      generation++;
      busy=false;
      storeId=t.value;
      resetView();
      return run(()=>{});
    }
    if (t.name === 'diningType' && (t.value === 'dine_in' || t.value === 'pickup')) {
      return run(scope => { requireEditable(scope); diningType = t.value; });
    }
    const addForm = t.closest?.('form.add');
    if (addForm && editable && !busy) syncProductCardPrice(addForm, catalog);
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.matches('.add')) return run(scope=>{requireEditable(scope);return addCartItem(cart,catalog,f,fd);});
    if (f.id === 'checkout') return run(scope=>withIntentLock(scope,async()=>{
      requireEditable(scope);
      // A rendered enabled button is not proof of the current server state.
      // Re-read inside the intent lock before even allocating a request ID.
      const list=await fetchOrders(scope);
      requireConfirmedPending(list,scope);
      requireEditable(scope);
      if (catalog?.isOpen === false) throw Error('当前门店已打烊，暂不接单。');
      const chosenDiningType = String(fd.get('diningType') || diningType || 'pickup');
      const chosenTableNo = chosenDiningType === 'dine_in' ? String(fd.get('tableNo') ?? tableNo ?? '').trim() : null;
      if (chosenDiningType === 'dine_in' && !chosenTableNo) throw Error('堂食请填写桌号。');
      const payload=canonicalOrder({ storeId:scope.owner.storeId, clientId:scope.owner.clientId,
        requestId:uuid(), channel:'mini', diningType:chosenDiningType, tableNo:chosenTableNo,
        items:cart.map(({productId,sizeId,toppingIds,qty})=>({productId,sizeId,toppingIds,qty})),
        note:String(fd.get('note')??'') });
      if (!payload) throw Error('购物袋或备注不合法，请重新核对。');
      const record=startRecord(scope,payload,'checkout');
      cartIntentId=record.id;
      return createOriginal(scope,record,true,list);
    }));
  });

  // Another window may clear/replace the anonymous demonstration identity.
  // Do not let a previously authorized callback keep drawing that old context.
  root.addEventListener?.('storage', e=>{
    if (e.key!==CLIENT_KEY && e.key!==null) return;
    generation++;
    busy=false;
    clientId=null;
    resetView();
    void run(()=> '本机演示会话已变化，请重新核对。');
  });
  run(() => {});
})(globalThis);

