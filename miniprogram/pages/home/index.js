const BASE = 'http://127.0.0.1:8787';

const MAX_LINE_QTY = 20;
const MAX_CART_LINES = 25;
const STORAGE_ORDERS_KEY = 'hefen-demo-orders-v1';
const STORAGE_CLIENT_KEY = 'hefen-client-v1';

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

function request(path, method = 'GET', data) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: BASE + path,
      method,
      data,
      timeout: 5000,
      success: r => {
        if (r.statusCode >= 200 && r.statusCode < 300) {
          resolve(r.data);
          return;
        }
        const err = new Error((r.data && r.data.error) || '请求失败');
        err.code = r.data && r.data.code;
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
    sizes: FALLBACK_CATALOG[0].sizes,
    extras: FALLBACK_CATALOG[0].toppings,
    banner: normalizeBanner(DEFAULT_BANNER),
    cart: [],
    diningType: 'pickup',
    tableNo: '',
    note: '',
    orders: [],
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
    const stored = wx.getStorageSync(STORAGE_ORDERS_KEY);
    this.localOrders = Array.isArray(stored) ? stored.map(normalizeLocalOrder) : [];
    this.setData({ orders: this.localOrders });

    this.client = wx.getStorageSync(STORAGE_CLIENT_KEY)
      || ('wx-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    wx.setStorageSync(STORAGE_CLIENT_KEY, this.client);

    this.loadCatalog();
  },

  onShow() {
    if (this.client && !this.data.loading && !this.data.busy) {
      this.loadCatalog();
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

    try {
      const r = await request('/api/catalog?storeId=' + encodeURIComponent(current.id));
      if (token !== this.catalogToken) return false;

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
        banner: normalizeBanner(r.banner),
      });
      this.editCart(this.data.cart);
      this.refreshOrders();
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
        banner: normalizeBanner(DEFAULT_BANNER),
      });
      return false;
    }
  },

  async refreshOrders() {
    if (!this.client) return;
    try {
      const r = await request('/api/orders?clientId=' + encodeURIComponent(this.client));
      const onlineOrders = (Array.isArray(r.orders) ? r.orders : []).map(o => {
        const diningType = o.diningType === 'dine_in' ? 'dine_in' : 'pickup';
        const tableNo = diningType === 'dine_in' ? (o.tableNo || '') : '';
        return {
          id: o.number || o.id,
          rawId: o.id,
          time: fmtTime(o.createdAt),
          status: o.status,
          statusLabel: ORDER_STATUS_TEXT[o.status] || '处理中',
          diningType,
          tableNo,
          pickupNo: o.pickupNo || '',
          diningLabel: formatDiningLabel(diningType, tableNo),
          canPay: o.status === 'pending_payment',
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
      this.setData({ orders: [...onlineOrders, ...this.localOrders] });
    } catch (e) {
      // Keep existing orders when refresh fails
    }
  },

  retryCatalog() {
    if (this.data.busy || this.data.loading) return;
    this.loadCatalog();
  },

  setShop(shop) {
    const list = this.data.stores || DEFAULT_STORES;
    const nextStore = list[shop] || DEFAULT_STORES[0];
    this.products = null;
    this.pending = null;
    this.setData({
      shop,
      currentStore: nextStore,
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
    wx.showModal({
      title: '切换门店？',
      content: '切换后当前购物袋将清空。',
      success: r => {
        if (r.confirm) this.setShop(shop);
      },
    });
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
    const c = this.data.config;
    const i = Number(e.currentTarget.dataset.i);
    if (c && this.data.sizes[i] && this.data.sizes[i].available !== false) {
      this.updateConfig({ ...c, size: i });
    }
  },

  toggleExtra(e) {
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

  editCart(rawCart) {
    const cart = rawCart.map(line => {
      if (!this.products) {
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
    const nextType = e.currentTarget.dataset.type;
    if (nextType !== 'dine_in' && nextType !== 'pickup') return;
    this.setData({ diningType: nextType, stockError: '' });
  },

  onTableNoInput(e) {
    this.setData({ tableNo: String(e.detail.value || '').slice(0, 20) });
  },

  onNoteInput(e) {
    this.setData({ note: String(e.detail.value || '').slice(0, 120) });
  },

  order() {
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

        if (this.data.online) {
          this.setData({ busy: true });
          try {
            const body = {
              storeId: currentStore.id,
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
            };
            const key = JSON.stringify(body);
            if (!this.pending || this.pending.key !== key) {
              this.pending = {
                key,
                requestId: 'wx-order-' + Date.now() + '-' + Math.random().toString(36).slice(2),
              };
            }
            const created = await request('/api/orders', 'POST', {
              ...body,
              requestId: this.pending.requestId,
            });
            await request('/api/orders/' + encodeURIComponent(created.id) + '/pay', 'POST', {
              clientId: this.client,
            });
            this.pending = null;
            this.editCart([]);
            this.setData({ tab: 'orders', tableNo: '', note: '', stockError: '' });
            await this.loadCatalog();
            wx.showToast({
              title: created.pickupNo ? ('取餐号 ' + created.pickupNo) : '模拟订单已生成',
              icon: 'none',
            });
          } catch (e) {
            if (e.code === 'STORE_CLOSED') {
              await this.loadCatalog();
              wx.showModal({
                title: '门店已打烊',
                content: e.message || '当前门店已打烊，暂不接单。',
                showCancel: false,
                confirmColor: '#C82820',
              });
            } else if (
              e.code === 'PRODUCT_SOLD_OUT'
              || e.code === 'INSUFFICIENT_STOCK'
              || /库存|售罄|余量|insufficient.*stock|sold.out/i.test(e.message || '')
            ) {
              this.setData({ stockError: e.code === 'PRODUCT_SOLD_OUT' ? (e.message || '部分商品已售罄，请调整购物袋后再试。') : '门店余量有变，请调整购物袋数量后再试。' });
              await this.loadCatalog();
              wx.showModal({
                title: e.code === 'PRODUCT_SOLD_OUT' ? '商品已售罄' : '库存不足',
                content: e.message === '请求失败' ? this.data.stockError : e.message,
                showCancel: false,
                confirmColor: '#C82820',
              });
            } else {
              wx.showToast({ title: e.message || '未完成，请重试', icon: 'none' });
            }
          } finally {
            this.setData({ busy: false });
          }
          return;
        }

        const now = new Date();
        const localSeq = this.localOrders.filter(o => o.shop === currentStore.name).length + 1;
        const localPickupNo = 'A' + String(localSeq).padStart(3, '0');
        const localOrder = normalizeLocalOrder({
          id: 'D' + now.getTime(),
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
          wx.setStorageSync(STORAGE_ORDERS_KEY, nextLocalOrders);
        } catch (e) {
          wx.showToast({ title: '订单未保存，请重试', icon: 'none' });
          return;
        }
        this.localOrders = nextLocalOrders;
        this.editCart([]);
        this.setData({ orders: nextLocalOrders, tableNo: '', note: '', tab: 'orders' });
        wx.showToast({ title: '取餐号 ' + localPickupNo, icon: 'none' });
      },
    });
  },

  async payPendingOrder(e) {
    if (this.data.busy || !this.data.online) return;
    const orderId = e.currentTarget.dataset.id;
    if (!orderId) return;
    this.setData({ busy: true });
    try {
      await request('/api/orders/' + encodeURIComponent(orderId) + '/pay', 'POST', {
        clientId: this.client,
      });
      await this.loadCatalog();
      wx.showToast({ title: '已完成模拟付款', icon: 'none' });
    } catch (err) {
      wx.showModal({
        title: '无法完成模拟付款',
        content: err.message || '请稍后重试',
        showCancel: false,
        confirmColor: '#C82820',
      });
    } finally {
      this.setData({ busy: false });
    }
  },
});
