const BASE = 'http://127.0.0.1:8787';

const MAX_LINE_QTY = 20;
const MAX_CART_LINES = 25;
// Same inclusive per-line/cart limit as server/catalog.mjs; do not estimate a
// historical order with current menu prices. A free line can accompany a paid line.
const MAX_ORDER_TOTAL_FEN = 1000000000;
function checkoutAmount(cart) {
  let total=0;
  if (!Array.isArray(cart) || !cart.length) return null;
  for(const line of cart) {
    if (!line || !Number.isSafeInteger(line.qty) || line.qty<1 || line.qty>MAX_LINE_QTY
        || ![line.baseFen,line.sizeFen,line.toppingsFen,line.unitFen].every(x=>Number.isSafeInteger(x)&&x>=0)
        || line.baseFen+line.sizeFen+line.toppingsFen!==line.unitFen) return null;
    const subtotal=line.unitFen*line.qty;
    if (subtotal!==line.subtotalFen || !Number.isSafeInteger(subtotal) || subtotal>MAX_ORDER_TOTAL_FEN) return null;
    total+=subtotal;
    if(!Number.isSafeInteger(total) || total>MAX_ORDER_TOTAL_FEN) return null;
  }
  return total>0?total:null;
}
const STORAGE_ORDERS_KEY = 'hefen-demo-orders-v1';
const STORAGE_CLIENT_KEY = 'hefen-client-v1';
// A future authorized login flow may supply this credential. This page does not
// obtain a WeChat code, create a credential, or implement automatic login.
const CUSTOMER_SESSION_KEY = 'hefen-customer-session-v1';
const AUTH_REQUIRED_KEY = 'hefen-customer-auth-required-v1';
const PENDING_PREFIX = 'hefen-pending-order-v1:';
const CONFIRMED_STATUSES = ['paid', 'preparing', 'ready', 'completed', 'refunded', 'expired', 'cancelled'];
const NO_CREATE_CODES = ['STORE_CLOSED', 'PRODUCT_SOLD_OUT', 'INSUFFICIENT_STOCK'];

function sessionToken() {
  const value = wx.getStorageSync(CUSTOMER_SESSION_KEY);
  if (value === '' || value == null) return '';
  // A malformed credential must not turn into an anonymous session.
  if (!value || typeof value.token !== 'string' || !value.token.trim()) {
    throw new Error('登录凭据无效，请重新登录后核对订单');
  }
  return value.token;
}

function pendingKey(scope, storeId) {
  return PENDING_PREFIX + encodeURIComponent(scope) + ':' + encodeURIComponent(storeId);
}

function readPending(ctx, storeId = ctx.storeId) {
  const record = wx.getStorageSync(pendingKey(ctx.scope, storeId));
  if (record === '' || record == null) return null;
  if (!record || record.v !== 1 || record.scope !== ctx.scope || record.storeId !== storeId
      || typeof record.requestId !== 'string'
      || (record.body && (!record.requestId || record.body.requestId !== record.requestId
        || record.body.storeId !== storeId || !Array.isArray(record.body.items)))
      || (record.orderId != null && (typeof record.orderId !== 'string' || !record.orderId))
      || !validIntentId(record.requestId) || !canonicalOrder(record.body)
      || Object.keys(record.body).some(k=>!['storeId','clientId','requestId','channel','diningType','tableNo','items','note'].includes(k))
      || record.body.items.some(i=>Object.keys(i).some(k=>!['productId','sizeId','toppingIds','qty'].includes(k)))
      || (record.draft !== null && record.body.clientId!==ctx.client)
      || (!ctx.token && record.body.clientId !== ctx.client)
      || !Array.isArray(record.prices) || record.prices.length !== record.body.items.length
      || !record.prices.every(p=>Number.isSafeInteger(p) && p>=0)
      || (record.draft != null && (!Array.isArray(record.draft) || record.draft.length !== record.prices.length
        || !record.draft.every((line,i) => plain(line) && line.id === record.body.items[i].productId
          && line.sizeId === record.body.items[i].sizeId && line.qty === record.body.items[i].qty
          && line.unitFen === record.prices[i] && samePayload(line.toppingIds,record.body.items[i].toppingIds))))) {
    throw new Error('本机未决订单记录异常，请保留记录并核实订单');
  }
  return record;
}

function samePending(a, b) {
  return Boolean(a && b && a.requestId === b.requestId
    && (!a.orderId || !b.orderId || a.orderId === b.orderId));
}

function writePending(ctx, record) {
  const current = readPending(ctx, record.storeId);
  if (current && (!samePending(current, record) || !samePayload(current.body,record.body) || !samePayload(current.prices,record.prices) || !samePayload(current.draft,record.draft) || (current.orderId && !record.orderId))) {
    throw new Error('本门店已有结果待核实的订单，请先核对原单');
  }
  readback(pendingKey(ctx.scope, record.storeId), record);
  const saved = readPending(ctx, record.storeId);
  if (!samePending(saved, record) || saved.orderId !== record.orderId
      || JSON.stringify(saved.body) !== JSON.stringify(record.body)) {
    throw new Error('本机未决记录未能保存，暂不提交');
  }
}

const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = v => typeof v === 'string' && v.length > 0;
const validIntentId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{8,90}$/.test(v);
const timeValid = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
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
  function validOrder(order) {
    const payload = canonicalOrder(order);
    if (!payload
      || !validIntentId(order.id) || !nonempty(order.number) || !timeValid(order.createdAt)
      || !Number.isSafeInteger(order.totalFen) || order.totalFen <= 0 || order.totalFen > MAX_ORDER_TOTAL_FEN
      || (order.status !== 'pending_payment' && !CONFIRMED_STATUSES.includes(order.status))) return false;
    // Check the server's own snapshot arithmetic, not today's catalog price.
    let sum=0;
    for (const item of order.items) {
      if (!Number.isSafeInteger(item.unitFen) || item.unitFen < 0 || !Number.isSafeInteger(item.totalFen)
        || item.totalFen !== item.unitFen*item.qty) return false;
      sum+=item.totalFen;
      if (!Number.isSafeInteger(sum)) return false;
    }
    if (sum!==order.totalFen) return false;
    if (['paid','preparing','ready','completed'].includes(order.status)) return timeValid(order.paidAt) && !order.refundedAt;
    if (order.status==='refunded') return timeValid(order.paidAt) && timeValid(order.refundedAt);
    if (order.status==='cancelled') return (!order.paidAt || timeValid(order.paidAt)) && (!order.refundedAt || timeValid(order.refundedAt));
    return !order.paidAt && !order.refundedAt;
  }

function visibleTo(ctx,o) {
  return plain(o) && o.storeId===ctx.storeId && o.channel==='mini' && !o.createdByUserId
    && (ctx.token ? o.customerUserId === ctx.scope.slice(5) : !o.customerUserId && o.clientId===ctx.client);
}
function belongs(ctx, o) {
  if (!validOrder(o) || o.storeId !== ctx.storeId || o.createdByUserId) return false;
  return ctx.token ? (o.customerUserId === ctx.scope.slice(5) && o.demoAnonymous !== true)
    : (o.demoAnonymous === true && !o.customerUserId && o.clientId === ctx.client);
}
function uniqueOrder(ctx, list, orderId, requestId) {
  const ri = list.filter(o => o.requestId === requestId);
  if (ri.length !== 1 || !belongs(ctx, ri[0]) || (orderId && ri[0].id !== orderId)) return null;
  return list.filter(o => o.id === ri[0].id).length === 1 ? ri[0] : null;
}
function storeGate(ctx, list) {
  if (!Array.isArray(list) || list.some(o => !plain(o) || !nonempty(o.storeId) || !nonempty(o.status)
    || (o.storeId === ctx.storeId && o.status === 'pending_payment' && !uniqueOrder(ctx,list,o.id,o.requestId)))) {
    throw new Error('本门店有无法确认归属或编号的订单，保留原意图，只能核对');
  }
}
const priceProof = o => o.items.map(i=>i.unitFen);
function matchesPending(record, order, ctx) {
  return belongs(ctx,order) && record.storeId === ctx.storeId && record.requestId === order.requestId
    && (!record.orderId || record.orderId === order.id)
    && samePayload(canonicalOrder(record.body),canonicalOrder(order))
    && samePayload(record.prices,priceProof(order));
}
function readback(k, value) {
  wx.setStorageSync(k, value);
  if (!samePayload(wx.getStorageSync(k),value)) throw new Error('本机记录写入未确认，暂不提交');
}

const DEFAULT_STORES = [
  { id: 'longxu', name: '梧州龙圩店', address: '梧州 · 龙圩区（演示）', kind: '加盟店' },
  { id: 'wanxiu', name: '梧州万秀店', address: '梧州 · 万秀区（演示）', kind: '加盟店' },
];

const DEFAULT_BANNER = {
  kicker: '广西梧州 · 河粉工厂',
  title: '一口鲜汤，一碗好粉',
  subtitle: '梧州风味，点好到店吃',
  cta: '开始点单',
  active: true,
};

const DEFAULT_SIZES = [
  { id: 'regular', name: '标准碗', priceFen: 0, available: true },
  { id: 'large', name: '大碗', priceFen: 300, available: true },
];

const DEFAULT_TOPPINGS = [
  { id: 'egg', name: '卤蛋', priceFen: 200 },
  { id: 'beef', name: '加牛肉', priceFen: 600 },
  { id: 'greens', name: '时令青菜', priceFen: 300 },
  { id: 'tofu', name: '油豆腐', priceFen: 300 },
];

const DEFAULT_CATALOG = [
  {
    id: 'beef-pho',
    name: '招牌鲜汤牛肉河粉',
    description: '清亮鲜汤，薄切牛肉配滑嫩河粉',
    category: '招牌汤粉',
    badge: '招牌',
    priceFen: 1800,
    sizes: DEFAULT_SIZES,
    toppings: DEFAULT_TOPPINGS,
    available: true,
  },
  {
    id: 'tomato-pho',
    name: '番茄鲜汤河粉',
    description: '酸甜番茄汤，搭配卤蛋和青菜',
    category: '招牌汤粉',
    badge: '人气',
    priceFen: 1600,
    sizes: DEFAULT_SIZES,
    toppings: DEFAULT_TOPPINGS,
    available: true,
  },
  {
    id: 'sour-pho',
    name: '酸笋肉末干捞粉',
    description: '广西酸笋配香辣肉末，拌匀更入味',
    category: '梧州干捞',
    badge: '梧州风味',
    priceFen: 1500,
    sizes: DEFAULT_SIZES,
    toppings: DEFAULT_TOPPINGS,
    available: true,
  },
  {
    id: 'mushroom-pho',
    name: '菌菇清汤河粉',
    description: '清汤搭时令蔬菜和鲜菌',
    category: '招牌汤粉',
    badge: '清爽',
    priceFen: 1500,
    sizes: DEFAULT_SIZES,
    toppings: DEFAULT_TOPPINGS.filter(x => x.id !== 'beef'),
    available: true,
  },
];

const ORDER_STATUS_TEXT = {
  pending_payment: '待模拟付款',
  paid: '已模拟付款',
  preparing: '制作中',
  ready: '待取餐',
  completed: '已完成',
  refunded: '已模拟退款',
  expired: '已超时',
  cancelled: '已取消',
};

function toIntFen(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function fmtFen(fen) {
  const n = toIntFen(fen);
  const abs = Math.abs(n);
  const yuan = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return (n < 0 ? '-' : '') + yuan + '.' + cents;
}

function fmtKg(grams) {
  const g = Math.max(0, Math.trunc(Number(grams) || 0));
  const whole = Math.floor(g / 1000);
  const frac = String(Math.floor((g % 1000) / 10)).padStart(2, '0');
  return whole + '.' + frac;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function normalizeProduct(p) {
  const priceFen = toIntFen(p.priceFen);
  const rawSizes = Array.isArray(p.sizes) && p.sizes.length ? p.sizes : DEFAULT_SIZES;
  const rawToppings = Array.isArray(p.toppings) ? p.toppings : DEFAULT_TOPPINGS;
  const sizes = rawSizes.map(s => {
    const sFen = toIntFen(s.priceFen);
    return {
      id: s.id,
      name: s.name,
      priceFen: sFen,
      priceDisplay: fmtFen(sFen),
      totalDisplay: fmtFen(priceFen + sFen),
      available: s.available !== false,
    };
  });
  const toppings = rawToppings.map(t => {
    const tFen = toIntFen(t.priceFen);
    return {
      id: t.id,
      name: t.name,
      priceFen: tFen,
      priceDisplay: fmtFen(tFen),
      available: t.available !== false,
      soldOut: t.available === false,
      checked: false,
    };
  });
  const manualSoldOut = Boolean(p.manualSoldOut);
  const ingredientSoldOut = Boolean(p.ingredientSoldOut);
  const soldOut = manualSoldOut || p.available === false || (sizes.length > 0 && sizes.every(s => s.available === false));
  return {
    id: p.id,
    name: p.name,
    description: p.description || '',
    category: p.category || '招牌河粉',
    badge: p.badge || p.category || '门店现切',
    priceFen,
    display: fmtFen(priceFen),
    sizes,
    toppings,
    manualSoldOut,
    ingredientSoldOut,
    available: !soldOut,
    soldOut,
  };
}

function formatDiningLabel(diningType, tableNo) {
  if (diningType === 'dine_in') {
    return '堂食 · 桌号 ' + (tableNo || '未填');
  }
  return '自提';
}

function normalizeBanner(b) {
  const src = b && typeof b === 'object' ? b : DEFAULT_BANNER;
  return {
    kicker: src.kicker || DEFAULT_BANNER.kicker,
    title: src.title || DEFAULT_BANNER.title,
    subtitle: src.subtitle || DEFAULT_BANNER.subtitle,
    cta: src.cta || DEFAULT_BANNER.cta,
    active: src.active !== false,
  };
}

function normalizeLocalOrder(o) {
  const lines = Array.isArray(o.lines)
    ? o.lines.map((l, idx) => ({
      key: l.key != null ? l.key : idx,
      name: l.name || '',
      qty: l.qty || 1,
      options: l.options || '',
      subtotalDisplay: l.subtotalDisplay || l.subtotal || (l.subtotalFen != null ? fmtFen(l.subtotalFen) : ''),
    }))
    : [];
  const totalDisplay = o.total != null ? String(o.total) : fmtFen(o.totalFen);
  const diningType = o.diningType === 'dine_in' ? 'dine_in' : 'pickup';
  const tableNo = diningType === 'dine_in' ? (o.tableNo || '') : '';
  return {
    id: o.id,
    rawId: o.id,
    time: o.time || '',
    shop: o.shop || '',
    storeId:o.storeId || null,
    status: o.status || 'local',
    statusLabel: o.statusLabel || '本机模拟订单',
    diningType,
    tableNo,
    pickupNo: o.pickupNo || '',
    diningLabel: formatDiningLabel(diningType, tableNo),
    canPay: false,
    isLocal: true,
    note: o.note || '',
    total: totalDisplay,
    lines,
  };
}

function request(path, method = 'GET', data, token = '') {
  return new Promise((resolve, reject) => {
    wx.request({
      url: BASE + path,
      method,
      data,
      ...(token ? { header: { Authorization: 'Bearer ' + token } } : {}),
      timeout: 5000,
      success: r => {
        if (r.statusCode >= 200 && r.statusCode < 300) {
          resolve(r.data);
          return;
        }
        const err = new Error((r.data && r.data.error) || '请求失败');
        err.code = r.data && r.data.code;
        err.status = r.statusCode;
        reject(err);
      },
      fail: reject,
    });
  });
}

function buildCartLine(product, size, chosenToppings, qty) {
  const baseFen = toIntFen(product.priceFen);
  const sizeFen = toIntFen(size.priceFen);
  const toppingsFen = chosenToppings.reduce((sum, t) => sum + toIntFen(t.priceFen), 0);
  const unitFen = baseFen + sizeFen + toppingsFen;
  const subtotalFen = unitFen * qty;
  const sortedIds = chosenToppings.map(t => t.id).sort();
  const key = [product.id, size.id, sortedIds.join(',')].join(':');
  return {
    key,
    id: product.id,
    name: product.name,
    sizeId: size.id,
    sizeName: size.name,
    toppingIds: sortedIds,
    toppings: chosenToppings.map(t => ({
      id: t.id,
      name: t.name,
      priceFen: toIntFen(t.priceFen),
      priceDisplay: fmtFen(t.priceFen),
    })),
    toppingsSummary: chosenToppings.length
      ? chosenToppings.map(t => t.name + ' +' + fmtFen(t.priceFen) + '元').join('、')
      : '无配菜',
    options: [size.name, ...chosenToppings.map(t => t.name)].join(' · '),
    baseFen,
    sizeFen,
    toppingsFen,
    unitFen,
    qty,
    subtotalFen,
    baseDisplay: fmtFen(baseFen),
    sizeDisplay: fmtFen(sizeFen),
    toppingsDisplay: fmtFen(toppingsFen),
    unitDisplay: fmtFen(unitFen),
    subtotalDisplay: fmtFen(subtotalFen),
    unavailable: false,
  };
}

const FALLBACK_CATALOG = DEFAULT_CATALOG.map(normalizeProduct);

Page({
  data: {
    stores: DEFAULT_STORES,
    shopNames: DEFAULT_STORES.map(s => s.name),
    shop: 0,
    currentStore: DEFAULT_STORES[0],
    online: false,
    storeOpen: true,
    loading: true,
    busy: false,
    stockBlocked: false,
    stockError: '',
    menuStale: false,
    stockKg: '',
    catalog: FALLBACK_CATALOG,
    menuBrowse: { query: '', term: '', category: '' },
    compareDishes: { open: false, indices: [0, 1] },
    sizes: FALLBACK_CATALOG[0].sizes,
    extras: FALLBACK_CATALOG[0].toppings,
    banner: normalizeBanner(DEFAULT_BANNER),
    cart: [],
    diningType: 'pickup',
    tableNo: '',
    note: '',
    orders: [],
    authNotice:'', authChecking:false, basketBound:false, closedDraft:false,
    verifyNotice: '',
    pendingNotice: '',
    canRetryPending: false,
    baseTotal: '0.00',
    sizeTotal: '0.00',
    toppingsTotal: '0.00',
    hasSizeExtra: false,
    hasToppingsExtra: false,
    totalFen: 0,
    total: '0.00',
    count: 0,
    tab: 'home',
    config: null,
  },

  onLoad() {
    this.epoch = 0;
    this.identitySeq = 0;
    this.orderSeq = 0;
    this.operationSeq = 0;
    this.closed = false;
    this.hidden = false;
    this.identity = null;
    this.parkedDrafts = new Map();
    this.cartBinding = null;
    this.closedBinding=null; this.authPending=false;
    this.rawOrders = [];
    try {
      const stored = wx.getStorageSync(STORAGE_ORDERS_KEY);
      this.localOrders = Array.isArray(stored) ? stored.map(normalizeLocalOrder) : [];
      this.client = wx.getStorageSync(STORAGE_CLIENT_KEY);
      if (this.client === '' || this.client == null) {
        const keys = typeof wx.getStorageInfoSync === 'function' ? wx.getStorageInfoSync().keys : [];
        if (!Array.isArray(keys) || keys.some(k=>typeof k==='string' && k.startsWith(PENDING_PREFIX)))
          throw new Error('原本机身份缺失，保留订单记录，仅可浏览');
        this.client = 'wx-' + Date.now() + '-' + Math.random().toString(36).slice(2);
        readback(STORAGE_CLIENT_KEY, this.client);
      }
      if (typeof this.client !== 'string' || !/^[\w-]{8,90}$/.test(this.client)) {
        throw new Error('本机编号无效，请保留记录并核实订单');
      }
    } catch (e) {
      this.localOrders = [];
      this.blockIdentity(e.message || '无法读取本机订单记录');
    }
    return this.loadCatalog();
  },

  onShow() {
    this.hidden = false;
    if (this.client && !this.data.loading && !this.data.busy) {
      return this.loadCatalog();
    }
  },

  onHide() {
    this.hidden = true;
    // Returning later must never resume an interrupted create/pay chain.
    // Durable pending survives; late replies cannot affect the new view.
    this.epoch += 1;
    this.identitySeq += 1;
    this.orderSeq += 1;
    this.operationSeq += 1;
    this.catalogToken = (this.catalogToken || 0) + 1;
    this.rawOrders = [];
    this.authPending=false;
    this.setData({ busy: false, loading: false, authChecking:false,
      ...(this.identity && this.identity.token ? { orders: [], pendingNotice: '', canRetryPending: false } : {}) });
  },

  onUnload() {
    this.closed = true;
    if(this.parkedDrafts) this.parkedDrafts.clear();
    this.identity=null;this.cartBinding=null;
    this.epoch += 1;
    this.identitySeq += 1;
    this.orderSeq += 1;
    this.operationSeq += 1;
    this.catalogToken = (this.catalogToken || 0) + 1;
  },

  // Only process memory keeps an unsubmitted draft during a temporary /me
  // transport outage. Never persist a token or reveal a draft before a fresh
  // proof for its original credential, internal customer and selected store.
  parkVerifiedDraft() {
    const owner=this.identity;
    if (!owner || !owner.token || !this.data.cart.length) return;
    this.parkedDrafts.set(pendingKey(owner.scope,this.data.currentStore.id), {
      token:owner.token, cart:this.data.cart, diningType:this.data.diningType,tableNo:this.data.tableNo,
      note:this.data.note, binding:this.cartBinding,closed:this.closedBinding
    });
  },

  blockIdentity(message, invalidate = true, temporary = false) {
    if (temporary) this.parkVerifiedDraft();
    else if (this.parkedDrafts) this.parkedDrafts.clear();
    this.cartBinding=null;this.closedBinding=null;
    this.epoch += 1;
    this.operationSeq += 1;
    if (invalidate) this.identitySeq += 1;
    this.orderSeq += 1;
    this.identity = null;
    this.rawOrders = [];
    this.editCart([]);
    this.authPending=false;
    this.setData({ busy:false, authChecking:false, basketBound:false, closedDraft:false, authNotice: message, verifyNotice:'', orders: [], pendingNotice: '', canRetryPending: false,
      tableNo: '', note: '', config: null, diningType: 'pickup', stockError: '' });
  },

  async verifyIdentity() {
    const seq = ++this.identitySeq;
    let temporary=false;
    try {
      if (this.closed || typeof this.client !== 'string' || !/^[\w-]{8,90}$/.test(this.client)
          || wx.getStorageSync(STORAGE_CLIENT_KEY) !== this.client) {
        throw new Error('本机身份已变化，请重新打开后核对订单');
      }
      const supplied = wx.getStorageSync(CUSTOMER_SESSION_KEY);
      if (supplied !== '' && supplied != null) readback(AUTH_REQUIRED_KEY, true);
      const token = sessionToken();
      let scope;
      if (this.parkedDrafts && [...this.parkedDrafts.values()].some(d=>d.token!==token)) this.parkedDrafts.clear();
      if (this.identity && token !== this.identity.token) {
        this.blockIdentity('登录状态已变化，正在重新核实', false);
      }
      if (token) {
        // Persist the fact that authentication is required, not the credential.
        // A missing/revoked token on a later launch cannot become demo checkout.
        readback(AUTH_REQUIRED_KEY, true);
        // Do not display stale authenticated orders while revalidating.
        this.orderSeq += 1;
        this.authPending=true;
        this.setData({ orders: [], authChecking:true, canRetryPending: false });
        let me;
        try { me=await request('/api/auth/me','GET',undefined,token); }
        catch (err) {
          temporary = !err.status || err.status===408 || err.status===429 || err.status>=500;
          throw err;
        }
        if (seq !== this.identitySeq || this.closed || this.hidden) return false;
        if (sessionToken()!==token) throw new Error('登录凭据已变化，请重新核实后继续');
        if (!me || me.authenticated !== true || me.role !== 'customer'
            || typeof me.userId !== 'string' || !me.userId) {
          throw new Error('顾客登录状态未确认，请重新登录后核对订单');
        }
        scope = 'user:' + me.userId;
      } else {
        if (wx.getStorageSync(AUTH_REQUIRED_KEY)) {
          throw new Error('登录已失效，请重新登录后核对订单；不会改为匿名下单');
        }
        scope = 'demo:' + this.client;
      }
      if (seq !== this.identitySeq || this.closed) return false;
      if (!this.identity || this.identity.scope !== scope || this.identity.token !== token) {
        this.epoch += 1;
        this.rawOrders = [];
        this.setData({ verifyNotice:'', orders: token ? [] : this.localOrders.filter(o=>o.storeId===this.data.currentStore.id || (!o.storeId && o.shop===this.data.currentStore.name)), pendingNotice: '', canRetryPending: false });
      }
      if(this.identity && this.identity.scope!==scope) this.blockIdentity('顾客身份已变化',false);
      this.identity = { token, scope };
      const draftKey=pendingKey(scope,this.data.currentStore.id);
      const saved=this.parkedDrafts && this.parkedDrafts.get(draftKey);
      if (saved && saved.token===token) {
        this.cartBinding=saved.binding;this.closedBinding=saved.closed || null;
        this.editCart(saved.cart,Boolean(saved.binding));
        this.setData({diningType:saved.diningType,tableNo:saved.tableNo,note:saved.note});
        this.parkedDrafts.delete(draftKey);
      }
      this.authPending=false;
      this.setData({authChecking:false,authNotice:''});
      this.presentPending();
      return true;
    } catch (e) {
      if (seq === this.identitySeq && !this.closed) {
        this.blockIdentity(e.message || '暂无法确认登录状态，请稍后重试',true,temporary);
      }
      return false;
    }
  },

  captureContext() {
    if (!this.identity || this.closed || this.hidden) return null;
    return { ...this.identity, epoch: this.epoch, client:this.client, storeId: this.data.currentStore.id };
  },

  activeContext(ctx) {
    if (!ctx || this.closed || this.hidden || !this.identity || ctx.epoch !== this.epoch
        || ctx.scope !== this.identity.scope || ctx.token !== this.identity.token
        || ctx.storeId !== this.data.currentStore.id) return false;
    try {
      if (wx.getStorageSync(STORAGE_CLIENT_KEY) === this.client && sessionToken() === ctx.token
          && (ctx.token || !wx.getStorageSync(AUTH_REQUIRED_KEY))) return true;
    } catch (_) {}
    this.blockIdentity('身份已变化，请重新核实登录后查看订单');
    return false;
  },

  presentPending(ctx = this.captureContext()) {
    if (!this.activeContext(ctx)) return;
    try {
      const record = readPending(ctx);
      if (record && record.draft && !this.data.cart.length) {
        this.cartBinding={scope:ctx.scope,storeId:ctx.storeId,requestId:record.requestId};
        this.editCart(record.draft,true);
        this.setData({diningType:record.body.diningType,tableNo:record.body.tableNo || '',note:record.body.note});
      }
      this.setData({
        basketBound:Boolean(this.cartBinding || record),
        closedDraft:Boolean(!record && this.closedBinding && this.cartBinding && this.closedBinding===this.cartBinding.requestId),
        pendingNotice: record ? '本门店有结果待核实的模拟订单。请先查看原单，勿重复下单。' : '',
        canRetryPending: Boolean(record && record.body && !record.orderId),
      });
    } catch (e) {
      this.setData({ basketBound:true, closedDraft:false, pendingNotice: e.message, canRetryPending: false });
    }
  },

  // Notice text is presentation, not the business lock. Recheck durable
  // state synchronously for every user edit/checkout, including slow /me.
  cartLocked() {
    if (this.closed || this.hidden || this.authPending || this.data.busy || this.cartBinding) return true;
    const ctx=this.captureContext();
    if (!this.activeContext(ctx)) return true;
    try { return !!readPending(ctx); } catch (_) { return true; }
  },

  discardClosedBag() {
    const ctx=this.captureContext(), bound=this.cartBinding;
    const allowed=()=>{
      if (!this.activeContext(ctx) || this.authPending || this.data.busy || !bound
          || this.cartBinding!==bound || this.closedBinding!==bound.requestId || bound.scope!==ctx.scope
          || bound.storeId!==ctx.storeId) return false;
      try { return !readPending(ctx); } catch (_) {return false;}
    };
    if (!allowed()) return;
    wx.showModal({title:'清空购物袋另开？',content:'原订单已核实，不会重付。仅清空当前购物袋。',
      confirmText:'清空另开',confirmColor:'#C82820',success:r=>{
        if(!r.confirm || !allowed()) return;
        this.cartBinding=null;this.closedBinding=null;this.editCart([]);
        this.setData({tableNo:'',note:'',diningType:'pickup',stockError:''});
        this.presentPending(ctx);
      }});
  },

  clearCartForIntent(ctx, record) {
    const binding=this.cartBinding;
    if (!this.activeContext(ctx) || !record.draft || !binding || binding.scope!==ctx.scope
        || binding.storeId!==ctx.storeId || binding.requestId!==record.requestId || record.storeId !== ctx.storeId) return;
    const diningType = this.data.diningType === 'dine_in' ? 'dine_in' : 'pickup';
    const items = this.data.cart.map(i => ({ productId: i.id, sizeId: i.sizeId,
      toppingIds: i.toppingIds, qty: i.qty }));
    if (diningType === record.body.diningType
        && (diningType !== 'dine_in' || (this.data.tableNo || '').trim() === record.body.tableNo)
        && (this.data.note || '').trim() === record.body.note
        && JSON.stringify(items) === JSON.stringify(record.body.items)) {
      this.cartBinding=null; this.closedBinding=null;
      this.editCart([]);
      this.setData({ tab: 'orders', tableNo: '', note: '', stockError: '' });
    }
  },

  reconcileRecord(ctx, record, order) {
    if (!this.activeContext(ctx) || !matchesPending(record, order, ctx) || !order.id) return;
    const current = readPending(ctx, record.storeId);
    if (!samePending(current, record) || (current.orderId && current.orderId !== order.id)) return;
    if (CONFIRMED_STATUSES.includes(order.status)) {
      // Clear only an exact record whose server result has been confirmed.
      readback(pendingKey(ctx.scope, record.storeId), '');
      if (current.draft && this.cartBinding && this.cartBinding.scope===ctx.scope && this.cartBinding.storeId===ctx.storeId
          && this.cartBinding.requestId===current.requestId) this.closedBinding=current.requestId;
      this.clearCartForIntent(ctx,current);
    } else {
      writePending(ctx, { ...current, orderId: order.id });
    }
  },

  identityFailure(ctx, e) {
    if (!this.activeContext(ctx)) return;
    if (e.status === 401 || e.status === 403 || e.code === 'CUSTOMER_AUTH_REQUIRED') {
      try { readback(AUTH_REQUIRED_KEY, true); } catch (_) {}
      this.blockIdentity('登录或订单权限已失效，请重新登录后核对订单');
    }
  },

  storeName(storeId) {
    const list = this.data.stores || DEFAULT_STORES;
    const found = list.find(s => s.id === storeId);
    return found ? found.name : storeId;
  },

  async loadCatalog() {
    const storeList = this.data.stores || DEFAULT_STORES;
    const shopIdx = this.data.shop;
    const current = storeList[shopIdx] || DEFAULT_STORES[0];
    const token = (this.catalogToken || 0) + 1;
    this.catalogToken = token;
    this.setData({ loading: true, config: null });
    await this.verifyIdentity();
    if (this.closed || token !== this.catalogToken) return false;

    try {
      const r = await request('/api/catalog?storeId=' + encodeURIComponent(current.id));
      if (token !== this.catalogToken) return false;
      if (!r || !r.store || r.store.id !== current.id || !Array.isArray(r.products) || !Array.isArray(r.stores)
          || !r.stores.some(s=>s.id===current.id)) throw new Error('门店目录未核实');

      const nextStores = Array.isArray(r.stores) && r.stores.length ? r.stores : DEFAULT_STORES;
      let nextShopIdx = nextStores.findIndex(s => s.id === (r.store ? r.store.id : current.id));
      if (nextShopIdx < 0) nextShopIdx = 0;

      this.products = Array.isArray(r.products) ? r.products.map(normalizeProduct) : [];
      this.setData({
        stores: nextStores,
        shopNames: nextStores.map(s => s.name),
        shop: nextShopIdx,
        currentStore: r.store || nextStores[nextShopIdx],
        online: true,
        storeOpen: r.isOpen !== false,
        menuStale: false,
        loading: false,
        stockKg: Number.isFinite(Number(r.stockGrams)) ? fmtKg(r.stockGrams) : '',
        catalog: this.products,
        compareDishes: { open: false, indices: [0, 1] },
        banner: normalizeBanner(r.banner),
      });
      this.editCart(this.data.cart,Boolean(this.cartBinding));
      if (this.identity) {
        this.presentPending();
        this.refreshOrders();
      }
      return true;
    } catch (e) {
      if (token !== this.catalogToken) return false;
      if (this.data.online) {
        this.setData({ loading: false, menuStale: true });
        return false;
      }
      this.products = null;
      this.setData({
        online: false,
        storeOpen: true,
        menuStale: false,
        loading: false,
        stockKg: '',
        catalog: FALLBACK_CATALOG,
        compareDishes: { open: false, indices: [0, 1] },
        banner: normalizeBanner(DEFAULT_BANNER),
      });
      return false;
    }
  },

  async refreshOrders(ctx = this.captureContext()) {
    if (!this.activeContext(ctx)) return null;
    const seq = ++this.orderSeq;
    try {
      const path = ctx.token ? '/api/orders?channel=mini' : '/api/orders?channel=mini&clientId=' + encodeURIComponent(this.client);
      const r = await request(path, 'GET', undefined, ctx.token);
      if (!this.activeContext(ctx) || seq !== this.orderSeq) return null;
      if (!r || !Array.isArray(r.orders)) throw new Error('订单返回异常，请稍后核对');
      let gateNotice='';
      try { storeGate(ctx,r.orders); }
      catch (e) { gateNotice=e.message || '历史订单编号或归属待核对'; }
      this.setData({verifyNotice:gateNotice});
      const record = readPending(ctx);
      if (record && !gateNotice) {
        const proven = uniqueOrder(ctx,r.orders,record.orderId,record.requestId);
        if (proven && matchesPending(record,proven,ctx)) this.reconcileRecord(ctx,record,proven);
      }
      const onlineOrders = r.orders.filter(o=>visibleTo(ctx,o) && validOrder(o)).map(o => {
        const diningType = o.diningType === 'dine_in' ? 'dine_in' : 'pickup';
        const tableNo = diningType === 'dine_in' ? (o.tableNo || '') : '';
        return {
          id: o.number || o.id,
          rawId: o.id,
          storeId: o.storeId,
          requestId: o.requestId,
          time: fmtTime(o.createdAt),
          status: o.status,
          statusLabel: ORDER_STATUS_TEXT[o.status] || '处理中',
          diningType,
          tableNo,
          pickupNo: o.pickupNo || '',
          diningLabel: formatDiningLabel(diningType, tableNo),
          canPay: !gateNotice && o.status === 'pending_payment' && uniqueOrder(ctx,r.orders,o.id,o.requestId) === o,
          isLocal: false,
          note: o.note || '',
          shop: this.storeName(o.storeId),
          total: fmtFen(o.totalFen),
          lines: (Array.isArray(o.items) ? o.items : []).map((i, idx) => ({
            key: idx,
            name: i.name || i.productName || i.productId,
            qty: i.qty,
            options: [i.sizeName, ...(i.toppingNames || [])].filter(Boolean).join(' · '),
            subtotalDisplay: i.totalFen != null ? fmtFen(i.totalFen) : '',
          })),
        };
      });
      this.setData({ orders: [...onlineOrders, ...(ctx.token ? [] : this.localOrders.filter(o=>o.storeId===ctx.storeId || (!o.storeId && o.shop===this.storeName(ctx.storeId))))] });
      this.presentPending(ctx);
      return gateNotice ? null : r.orders;
    } catch (e) {
      if (this.activeContext(ctx) && seq === this.orderSeq) {
        this.identityFailure(ctx, e);
        if (this.activeContext(ctx)) {
          this.setData({ verifyNotice:'订单列表暂未核实，请保持原单并重新核对。',orders:this.data.orders.map(o=>({...o,canPay:false})) });
          this.presentPending(ctx);
        }
      }
      return null;
    }
  },

  retryCatalog() {
    if (this.data.busy || this.data.loading) return;
    this.loadCatalog();
  },

  setShop(shop) {
    const list = this.data.stores || DEFAULT_STORES;
    const nextStore = list[shop] || DEFAULT_STORES[0];
    if (this.data.busy || this.closed) return;
    this.products = null;
    this.cartBinding=null;this.closedBinding=null;
    this.epoch += 1;
    this.identitySeq += 1;
    this.orderSeq += 1;
    this.setData({
      shop,
      verifyNotice:'', orders:[], basketBound:false, closedDraft:false,
      currentStore: nextStore,
      pendingNotice: '',
      canRetryPending: false,
      config: null,
      cart: [],
      tableNo: '',
      note: '',
      count: 0,
      baseTotal: '0.00',
      sizeTotal: '0.00',
      toppingsTotal: '0.00',
      hasSizeExtra: false,
      hasToppingsExtra: false,
      totalFen: 0,
      total: '0.00',
      online: false,
      storeOpen: true,
      menuStale: false,
      stockBlocked: false,
      stockError: '',
      stockKg: '',
      loading: true,
      catalog: [],
      menuBrowse: { query: '', term: '', category: '' },
      compareDishes: { open: false, indices: [0, 1] },
    });
    this.loadCatalog();
  },

  switchTab(tab) {
    if (this.data.busy) return;
    this.setData({ tab, config: null });
    if ((tab === 'home' || tab === 'menu') && !this.data.loading) {
      this.loadCatalog();
    } else if (tab === 'orders' && this.data.online && !this.data.loading) {
      this.refreshOrders();
    }
  },

  tab(e) {
    this.switchTab(e.currentTarget.dataset.tab);
  },

  goMenu() {
    this.switchTab('menu');
  },

  goCart() {
    this.switchTab('cart');
  },

  goOrders() {
    this.switchTab('orders');
  },

  chooseShop(e) {
    if (this.data.busy) return;
    const shop = Number(e.detail.value);
    if (shop === this.data.shop) return;
    if (!this.data.cart.length) {
      this.setShop(shop);
      return;
    }
    const promptEpoch=this.epoch;
    wx.showModal({
      title: '切换门店？',
      content: '切换后当前购物袋将清空。',
      success: r => {
        if (r.confirm && !this.data.busy && !this.closed && !this.hidden && promptEpoch===this.epoch) this.setShop(shop);
      },
    });
  },

  // Only presentation state; original catalog and product IDs stay authoritative.
  browseInput(e) {
    const query = String(e.detail.value || '').slice(0, 80);
    this.setData({ menuBrowse: { ...this.data.menuBrowse, query, term: query.trim().toLowerCase() } });
  },

  browseCategory(e) {
    const category = e.currentTarget.dataset.category || '';
    this.setData({ menuBrowse: { ...this.data.menuBrowse, category } });
  },

  clearBrowse() {
    this.setData({ menuBrowse: { query: '', term: '', category: '' } });
  },

  toggleDishCompare() {
    if (this.data.catalog.length < 2 || this.data.loading) return;
    this.setData({ compareDishes: { ...this.data.compareDishes, open: !this.data.compareDishes.open } });
  },

  chooseCompareDish(e) {
    if (this.data.loading || !this.data.compareDishes.open) return;
    const side = Number(e.currentTarget.dataset.side);
    const index = Number(e.detail.value);
    const catalog = this.data.catalog;
    if (catalog.length < 2 || (side !== 0 && side !== 1) ||
        !Number.isInteger(index) || index < 0 || index >= catalog.length) return;
    const indices = [...this.data.compareDishes.indices];
    if (indices[1 - side] === index) indices[1 - side] = indices[side];
    indices[side] = index;
    this.setData({ compareDishes: { open: true, indices } });
  },

  open(e) {
    if (this.data.loading || this.data.menuStale) return;
    if (!this.data.storeOpen) {
      wx.showToast({ title: '当前门店已打烊', icon: 'none' });
      return;
    }
    const list = this.products || FALLBACK_CATALOG;
    const item = list.find(x => x.id === e.currentTarget.dataset.id);
    if (!item || item.soldOut) return;

    const sizeIdx = item.sizes.findIndex(s => s.available !== false);
    if (sizeIdx < 0) return;

    const extras = item.toppings.map(t => ({ ...t, checked: false }));
    this.setData({ sizes: item.sizes, extras });
    this.updateConfig({ item, size: sizeIdx, extraIds: [] });
  },

  close() {
    this.setData({ config: null });
  },

  noop() {},

  updateConfig(c) {
    const selectedSize = this.data.sizes[c.size] || this.data.sizes[0];
    const selectedSet = new Set(c.extraIds || []);
    const extras = this.data.extras.map(t => ({ ...t, checked: selectedSet.has(t.id) }));
    const chosenToppings = extras.filter(t => t.checked);

    const baseFen = toIntFen(c.item.priceFen);
    const sizeFen = toIntFen(selectedSize ? selectedSize.priceFen : 0);
    const toppingsFen = chosenToppings.reduce((sum, t) => sum + toIntFen(t.priceFen), 0);
    const unitFen = baseFen + sizeFen + toppingsFen;

    this.setData({
      extras,
      config: {
        item: c.item,
        size: c.size,
        extraIds: chosenToppings.map(t => t.id),
        sizeName: selectedSize ? selectedSize.name : '',
        baseFen,
        sizeFen,
        toppingsFen,
        unitFen,
        baseDisplay: fmtFen(baseFen),
        sizeDisplay: fmtFen(sizeFen),
        toppingsDisplay: fmtFen(toppingsFen),
        unitDisplay: fmtFen(unitFen),
        toppingsCount: chosenToppings.length,
      },
    });
  },

  size(e) {
    if (this.cartLocked()) return;
    const c = this.data.config;
    const i = Number(e.currentTarget.dataset.i);
    if (c && this.data.sizes[i] && this.data.sizes[i].available !== false) {
      this.updateConfig({ ...c, size: i });
    }
  },

  toggleExtra(e) {
    if (this.cartLocked()) return;
    const c = this.data.config;
    const id = e.currentTarget.dataset.id;
    if (!c || !id) return;
    const target = this.data.extras.find(t => t.id === id);
    if (!target || target.available === false) {
      wx.showToast({ title: '该配菜已售罄', icon: 'none' });
      return;
    }
    const current = new Set(c.extraIds || []);
    if (current.has(id)) current.delete(id);
    else current.add(id);
    this.updateConfig({ ...c, extraIds: Array.from(current) });
  },

  editCart(rawCart, frozen = false) {
    const cart = rawCart.map(line => {
      if (frozen || !this.products) {
        const subtotalFen = toIntFen(line.unitFen) * line.qty;
        return {
          ...line,
          subtotalFen,
          subtotalDisplay: fmtFen(subtotalFen),
        };
      }
      const p = this.products.find(y => y.id === line.id);
      const s = p && p.sizes.find(sz => sz.id === line.sizeId);
      const toppingsValid = Boolean(p) && (line.toppingIds || []).every(tid => {
        const opt = p.toppings.find(t => t.id === tid);
        return Boolean(opt) && opt.available !== false;
      });
      const unavailable = !p || p.soldOut || !s || s.available === false || !toppingsValid;
      if (p && s && (line.toppingIds || []).every(tid => p.toppings.some(t => t.id === tid))) {
        const chosenToppings = (line.toppingIds || []).map(tid => p.toppings.find(t => t.id === tid));
        return {
          ...buildCartLine(p, s, chosenToppings, line.qty),
          unavailable,
        };
      }
      const subtotalFen = toIntFen(line.unitFen) * line.qty;
      return {
        ...line,
        subtotalFen,
        subtotalDisplay: fmtFen(subtotalFen),
        unavailable,
      };
    });

    const baseTotalFen = cart.reduce((sum, x) => sum + toIntFen(x.baseFen) * x.qty, 0);
    const sizeTotalFen = cart.reduce((sum, x) => sum + toIntFen(x.sizeFen) * x.qty, 0);
    const toppingsTotalFen = cart.reduce((sum, x) => sum + toIntFen(x.toppingsFen) * x.qty, 0);
    const totalFen = cart.reduce((sum, x) => sum + toIntFen(x.unitFen) * x.qty, 0);
    const count = cart.reduce((sum, x) => sum + x.qty, 0);

    this.setData({
      cart,
      stockBlocked: cart.some(x => x.unavailable),
      count,
      baseTotal: fmtFen(baseTotalFen),
      sizeTotal: fmtFen(sizeTotalFen),
      toppingsTotal: fmtFen(toppingsTotalFen),
      hasSizeExtra: sizeTotalFen > 0,
      hasToppingsExtra: toppingsTotalFen > 0,
      totalFen,
      total: fmtFen(totalFen),
    });
  },

  add() {
    if (this.cartLocked()) return;
    const c = this.data.config;
    const selectedSize = c && this.data.sizes[c.size];
    if (!c || !selectedSize || this.data.menuStale || this.data.loading || selectedSize.available === false) {
      return;
    }

    this.setData({ stockError: '' });
    const chosenToppings = this.data.extras.filter(t => t.checked);
    const line = buildCartLine(c.item, selectedSize, chosenToppings, 1);
    const existing = this.data.cart.find(x => x.key === line.key);

    if (existing) {
      if (existing.qty >= MAX_LINE_QTY) {
        wx.showToast({ title: '每规格最多 ' + MAX_LINE_QTY + ' 份', icon: 'none' });
        return;
      }
      const nextCart = this.data.cart.map(x => {
        if (x.key !== line.key) return x;
        const nextQty = x.qty + 1;
        const subtotalFen = toIntFen(x.unitFen) * nextQty;
        return { ...x, qty: nextQty, subtotalFen, subtotalDisplay: fmtFen(subtotalFen) };
      });
      this.editCart(nextCart);
    } else {
      if (this.data.cart.length >= MAX_CART_LINES) {
        wx.showToast({ title: '购物袋最多 ' + MAX_CART_LINES + ' 种规格', icon: 'none' });
        return;
      }
      this.editCart([...this.data.cart, line]);
    }

    this.close();
    wx.showToast({ title: '已加入购物袋', icon: 'none' });
  },

  quantity(e) {
    if (this.cartLocked()) return;
    if (this.data.busy) return;
    const key = e.currentTarget.dataset.key;
    const by = Number(e.currentTarget.dataset.by);
    const target = this.data.cart.find(x => x.key === key);
    if (!target) return;

    if (by > 0 && target.unavailable) {
      wx.showToast({ title: '该规格已售罄，请移除', icon: 'none' });
      return;
    }
    if (by > 0 && target.qty >= MAX_LINE_QTY) {
      wx.showToast({ title: '每规格最多 ' + MAX_LINE_QTY + ' 份', icon: 'none' });
      return;
    }

    this.setData({ stockError: '' });
    const nextCart = this.data.cart
      .map(x => {
        if (x.key !== key) return x;
        const nextQty = Math.min(MAX_LINE_QTY, x.qty + by);
        const subtotalFen = toIntFen(x.unitFen) * nextQty;
        return { ...x, qty: nextQty, subtotalFen, subtotalDisplay: fmtFen(subtotalFen) };
      })
      .filter(x => x.qty > 0);
    this.editCart(nextCart);
  },

  chooseDiningType(e) {
    if (this.cartLocked()) return;
    const nextType = e.currentTarget.dataset.type;
    if (nextType !== 'dine_in' && nextType !== 'pickup') return;
    this.setData({ diningType: nextType, stockError: '' });
  },

  onTableNoInput(e) {
    if (this.cartLocked()) {
      this.setData({tableNo:this.data.tableNo});
      return this.data.tableNo;
    }
    this.setData({ tableNo: String(e.detail.value || '').slice(0, 20) });
  },

  onNoteInput(e) {
    if (this.cartLocked()) {
      this.setData({note:this.data.note});
      return this.data.note;
    }
    this.setData({ note: String(e.detail.value || '').slice(0, 120) });
  },

  order() {
    if (this.cartLocked()) { this.presentPending(); return; }
    if (this.data.authNotice || !this.activeContext(this.captureContext())) {
      wx.showToast({ title: this.data.authNotice || '请先核实登录状态', icon: 'none' });
      return;
    }
    if (
      !this.data.cart.length
      || this.data.busy
      || this.data.loading
      || this.data.menuStale
      || this.data.stockBlocked
      || this.data.stockError
    ) {
      return;
    }
    if (!this.data.storeOpen) {
      wx.showModal({
        title: '门店已打烊',
        content: '当前门店已打烊，暂不接单，请切换其他营业门店或稍后再来。',
        showCancel: false,
        confirmColor: '#C82820',
      });
      return;
    }

    const chosenDiningType = this.data.diningType === 'dine_in' ? 'dine_in' : 'pickup';
    const tableNoText = chosenDiningType === 'dine_in' ? (this.data.tableNo || '').trim().slice(0, 20) : '';
    if (chosenDiningType === 'dine_in' && !tableNoText) {
      wx.showToast({ title: '堂食请填写桌号', icon: 'none' });
      return;
    }

    const contextAtPrompt = this.captureContext();
    const cartAtPrompt = JSON.stringify(this.data.cart);
    const noteAtPrompt = this.data.note;
    const onlineAtPrompt = this.data.online;
    wx.showModal({
      title: '确认模拟扫码付款',
      content: this.data.online
        ? '模拟扫码付款（非真实收款）：将写入演示后台流水，不会产生真实扣款。'
        : '模拟/演示（离线模式）：仅保存在本设备，不同步收银流水，不会产生真实扣款。',
      confirmText: '确认模拟付款',
      confirmColor: '#C82820',
      success: async r => {
        if (
          !r.confirm
          || this.cartLocked()
          || !this.activeContext(contextAtPrompt)
          || this.data.online !== onlineAtPrompt
          || JSON.stringify(this.data.cart) !== cartAtPrompt
          || this.data.note !== noteAtPrompt
          || (this.data.diningType === 'dine_in' ? 'dine_in' : 'pickup') !== chosenDiningType
          || (chosenDiningType === 'dine_in' && (this.data.tableNo || '').trim().slice(0, 20) !== tableNoText)
          || !this.data.cart.length
          || this.data.busy
          || this.data.loading
          || this.data.menuStale
          || !this.data.storeOpen
          || this.data.stockBlocked
          || this.data.stockError
        ) {
          return;
        }

        const currentStore = this.data.currentStore || DEFAULT_STORES[0];
        const noteText = (this.data.note || '').trim().slice(0, 120);
        try {
          if (readPending(contextAtPrompt)) {
            this.setData({ tab: 'orders' });
            this.presentPending(contextAtPrompt);
            wx.showToast({ title: '请先核对本门店未决订单', icon: 'none' });
            this.refreshOrders(contextAtPrompt);
            return;
          }
          if (!this.data.online && contextAtPrompt.token) {
            wx.showToast({ title: '已登录订单须联网核实', icon: 'none' });
            return;
          }
        } catch (e) {
          wx.showToast({ title: e.message || '无法核实本机订单', icon: 'none' });
          return;
        }

        const confirmedTotal=checkoutAmount(this.data.cart);
        if (confirmedTotal===null || confirmedTotal!==this.data.totalFen) {
          wx.showToast({title:'订单金额为零或超限，请调整购物袋',icon:'none'});
          return;
        }
        if (this.data.online) {
          return this.createAndMaybePay(contextAtPrompt, {
            storeId: currentStore.id, channel:'mini',
            clientId: this.client,
            diningType: chosenDiningType,
            ...(chosenDiningType === 'dine_in' ? { tableNo: tableNoText } : {}),
            note: noteText,
            items: this.data.cart.map(i => ({
              productId: i.id,
              sizeId: i.sizeId,
              toppingIds: i.toppingIds,
              qty: i.qty,
            })),
          });
        }

        const now = new Date();
        const localSeq = this.localOrders.filter(o => o.shop === currentStore.name).length + 1;
        const localPickupNo = 'A' + String(localSeq).padStart(3, '0');
        const localOrder = normalizeLocalOrder({
          id: 'D' + now.getTime(), storeId: currentStore.id,
          time: fmtTime(now.toISOString()),
          shop: currentStore.name,
          status: 'local',
          statusLabel: '本机模拟订单',
          diningType: chosenDiningType,
          tableNo: tableNoText,
          pickupNo: localPickupNo,
          note: noteText,
          totalFen: this.data.totalFen,
          total: this.data.total,
          lines: this.data.cart.map(item => ({
            key: item.key,
            name: item.name,
            qty: item.qty,
            options: item.options,
            subtotalFen: item.subtotalFen,
            subtotalDisplay: item.subtotalDisplay,
          })),
        });
        const nextLocalOrders = [localOrder, ...this.localOrders].slice(0, 100);
        try {
          readback(STORAGE_ORDERS_KEY, nextLocalOrders);
        } catch (e) {
          wx.showToast({ title: '订单未保存，请重试', icon: 'none' });
          return;
        }
        this.localOrders = nextLocalOrders;
        this.editCart([]);
        this.setData({ orders: nextLocalOrders.filter(o=>o.storeId===currentStore.id || (!o.storeId && o.shop===currentStore.name)), tableNo: '', note: '', tab: 'orders' });
        wx.showToast({ title: '取餐号 ' + localPickupNo, icon: 'none' });
      },
    });
  },

  async createAndMaybePay(promptCtx, body) {
    if (this.data.busy || !this.activeContext(promptCtx)) return;
    const operation = ++this.operationSeq;
    const ownsOperation = current => operation === this.operationSeq && this.activeContext(current);
    this.setData({ busy: true });
    let ctx;
    let record;
    try {
      if (!await this.verifyIdentity() || !ownsOperation(promptCtx)) return;
      ctx = this.captureContext();
      // Check the currently authorized online order list before writing another
      // intent. This also prevents anonymous fallback on CUSTOMER_AUTH_REQUIRED.
      if (!await this.refreshOrders(ctx) || !ownsOperation(ctx)) {
        throw new Error('暂无法核对原订单，请稍后重试');
      }
      if (this.cartBinding || readPending(ctx)) throw new Error('请先核对本门店未决订单');
      const currentTotal=checkoutAmount(this.data.cart);
      if (currentTotal===null || currentTotal!==this.data.totalFen) {
        wx.showToast({title:'订单金额为零或超限，请调整购物袋',icon:'none'});
        return;
      }
      const requestId = 'wx-order-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      record = { v: 1, scope: ctx.scope, storeId: ctx.storeId, requestId,
        body: { ...body, requestId }, orderId: null, draft: this.data.cart, prices: this.data.cart.map(l=>l.unitFen) };
      // Fail closed if the durable intent cannot be saved before POST.
      writePending(ctx, record);
      this.cartBinding={scope:ctx.scope,storeId:ctx.storeId,requestId:record.requestId};
      this.presentPending(ctx);
      const created = await request('/api/orders', 'POST', record.body, ctx.token);
      if (!ownsOperation(ctx)) return;
      if (!matchesPending(record, created,ctx) || !created.id) throw new Error('订单响应待核实');
      if (!samePending(readPending(ctx),record)) throw new Error('原意图状态已变化，先核对原单');
      writePending(ctx,{...record,orderId:created.id});
      const fresh = await this.refreshOrders(ctx);
      if (!ownsOperation(ctx) || !fresh) throw new Error('原单未获确认');
      const proven=uniqueOrder(ctx,fresh,created.id,record.requestId);
      if (!proven || !matchesPending(record,proven,ctx)) throw new Error('原单未获确认');
      // The original, uninterrupted confirmation covers this simulated pay.
      // Any resumed/retried intent only recovers the order; never auto-pays.
      if (proven.status === 'pending_payment' && created.status === 'pending_payment') {
        const pending = readPending(ctx);
        if (!pending || pending.orderId !== created.id) throw new Error('订单未能保存，请核对原单');
        const paid = await request('/api/orders/' + encodeURIComponent(created.id) + '/pay', 'POST',
          { clientId: this.client }, ctx.token);
        if (!ownsOperation(ctx)) return;
        if (!matchesPending(pending, paid,ctx) || !CONFIRMED_STATUSES.includes(paid.status)) {
          throw new Error('模拟付款结果待核实');
        }
        const final = await this.refreshOrders(ctx);
        if (!ownsOperation(ctx) || !final || !final.some(o=>o.status===paid.status && matchesPending(pending,o,ctx))
            || readPending(ctx)) throw new Error('模拟付款结果待核实');
      } else if (!CONFIRMED_STATUSES.includes(proven.status)) {
        throw new Error('订单结果待核实');
      }
      if (!ownsOperation(ctx)) return;
      this.clearCartForIntent(ctx, record);
      this.setData({ tab: 'orders' });
      await this.refreshOrders(ctx);
      if (ownsOperation(ctx)) {
        await this.loadCatalog();
      }
      if (ownsOperation(ctx)) {
        wx.showToast({ title: '模拟订单已核实，请查看订单状态', icon: 'none' });
      }
    } catch (e) {
      if (!ownsOperation(ctx || promptCtx)) return;
      const active = ctx || promptCtx;
      this.identityFailure(active, e);
      if (!ownsOperation(active)) return;
      const orders = await this.refreshOrders(active);
      if (!ownsOperation(active)) return;
      // Only a specific server-side rejected creation may be released, with an
      // authoritative list confirming absence. Ambiguous errors retain the key.
      if (record && Array.isArray(orders)) {
        const matched = uniqueOrder(active,orders,record.orderId,record.requestId);
        if (matched && matchesPending(record,matched,active)) {
          this.setData({ tab: 'orders' });
        } else if (e.status===409 && NO_CREATE_CODES.includes(e.code) && !orders.some(o=>o.requestId===record.requestId || (record.orderId && o.id===record.orderId))) {
          try {
            const current = readPending(active);
            if (samePending(current, record) && !current.orderId) {
              readback(pendingKey(active.scope, active.storeId), '');
              this.cartBinding=null;this.closedBinding=null;
            }
          } catch (_) {}
        }
      }
      if (e.code === 'STORE_CLOSED') {
        await this.loadCatalog();
        if (!ownsOperation(active)) return;
        wx.showModal({ title: '门店已打烊', content: e.message || '当前门店已打烊，暂不接单。',
          showCancel: false, confirmColor: '#C82820' });
      } else if (e.code === 'PRODUCT_SOLD_OUT' || e.code === 'INSUFFICIENT_STOCK'
          || /库存|售罄|余量|insufficient.*stock|sold.out/i.test(e.message || '')) {
        this.setData({ stockError: e.code === 'PRODUCT_SOLD_OUT'
          ? (e.message || '部分商品已售罄，请调整购物袋后再试。')
          : '门店余量有变，请调整购物袋数量后再试。' });
        await this.loadCatalog();
        if (!ownsOperation(active)) return;
        wx.showModal({ title: e.code === 'PRODUCT_SOLD_OUT' ? '商品已售罄' : '库存不足',
          content: e.message === '请求失败' ? this.data.stockError : (e.message || this.data.stockError),
          showCancel: false, confirmColor: '#C82820' });
      } else {
        this.setData({ tab: 'orders' });
        this.presentPending(active);
        wx.showToast({ title: '结果待核实，请查看原单；不要重复下单', icon: 'none' });
      }
    } finally {
      if (ownsOperation(ctx || promptCtx)) {
        this.setData({busy:false});
        this.presentPending(ctx || promptCtx);
      }
    }
  },

  async retryPendingOrder() {
    if (this.data.busy || this.data.loading || !this.data.online) return;
    const ctx = this.captureContext();
    if (!this.activeContext(ctx)) return;
    const operation = ++this.operationSeq;
    const ownsOperation = current => operation === this.operationSeq && this.activeContext(current);
    this.setData({ busy: true });
    let original;
    try {
      if (!await this.verifyIdentity() || !ownsOperation(ctx)) return;
      original = readPending(ctx);
      if (!original || original.orderId || !original.body) return;
      const orders = await this.refreshOrders(ctx);
      if (!orders || !ownsOperation(ctx)) return;
      if (orders.some(o => o.requestId===original.requestId)) {
        this.setData({ tab: 'orders' });
        return;
      }
      const current = readPending(ctx);
      if (!current || !samePayload(current,original) || current.orderId) return;
      if (!this.data.storeOpen || this.data.menuStale) {
        throw new Error('门店当前不可下单，请先向门店核对原单');
      }
      const created = await request('/api/orders', 'POST', current.body, ctx.token);
      if (!ownsOperation(ctx)) return;
      if (!matchesPending(current, created,ctx) || !created.id) throw new Error('订单响应待核实');
      if (!samePending(readPending(ctx),current)) throw new Error('原意图状态已变化，先核对原单');
      writePending(ctx,{...current,orderId:created.id});
      // Recovery only restores the original order. No automatic payment.
      this.setData({ tab: 'orders' });
      await this.refreshOrders(ctx);
    } catch (e) {
      if (ownsOperation(ctx)) {
        this.identityFailure(ctx, e);
        if (ownsOperation(ctx)) {
          const orders = await this.refreshOrders(ctx);
          if (ownsOperation(ctx) && original && Array.isArray(orders)) {
            if (orders.some(o => matchesPending(original,o,ctx))) this.setData({tab:'orders'});
            // Rejection of a later retry cannot release an earlier uncertain POST.
          }
          if (!ownsOperation(ctx)) return;
          wx.showToast({ title: '模拟订单结果待核实，请稍后查看原单', icon: 'none' });
        }
      }
    } finally {
      if (ownsOperation(ctx)) {
        this.setData({busy:false});
        this.presentPending(ctx);
      }
    }
  },

  async payPendingOrder(e) {
    if (this.data.busy || !this.data.online) return;
    const ctx = this.captureContext();
    const orderId = e.currentTarget.dataset.id;
    if (!this.activeContext(ctx) || !orderId) return;
    const operation = ++this.operationSeq;
    const ownsOperation = current => operation === this.operationSeq && this.activeContext(current);
    this.setData({ busy: true });
    try {
      if (!await this.verifyIdentity() || !ownsOperation(ctx)) return;
      const orders = await this.refreshOrders(ctx);
      if (!orders || !ownsOperation(ctx)) return;
      const candidate=orders.find(o=>o.id===orderId);
      const order = candidate && uniqueOrder(ctx,orders,orderId,candidate.requestId);
      if (!order || order.status !== 'pending_payment') return;
      if (!order.storeId) throw new Error('订单所属门店待核实');
      const prior = readPending(ctx, order.storeId);
      if (prior && !matchesPending(prior, order,ctx)) throw new Error('该门店已有未决订单，请先处理原单');
      const record = prior ? { ...prior, orderId } : { v: 1, scope: ctx.scope, storeId: order.storeId,
        requestId:order.requestId, body:canonicalOrder(order), prices:priceProof(order), draft:null, orderId };
      writePending(ctx, record);
      const paid = await request('/api/orders/' + encodeURIComponent(orderId) + '/pay', 'POST',
        { clientId: this.client }, ctx.token);
      if (!ownsOperation(ctx)) return;
      if (!matchesPending(record, paid,ctx) || !CONFIRMED_STATUSES.includes(paid.status)) {
        throw new Error('模拟付款结果待核实');
      }
      const final=await this.refreshOrders(ctx);
      if (!ownsOperation(ctx) || !final || readPending(ctx)) throw new Error('原单未获确认');
      if (ownsOperation(ctx)) await this.loadCatalog();
      if (ownsOperation(ctx)) wx.showToast({ title: '模拟订单状态已核实', icon: 'none' });
    } catch (e) {
      if (ownsOperation(ctx)) {
        this.identityFailure(ctx, e);
        if (ownsOperation(ctx)) {
          await this.refreshOrders(ctx);
          if (!ownsOperation(ctx)) return;
          wx.showModal({ title: '模拟付款结果待核实', content: e.message || '请查看原单，不要重新下单',
            showCancel: false, confirmColor: '#C82820' });
        }
      }
    } finally {
      if (ownsOperation(ctx)) {
        this.setData({busy:false});
        this.presentPending(ctx);
      }
    }
  },
});
