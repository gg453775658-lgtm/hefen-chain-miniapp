'use strict';
const screen = document.querySelector('#screen');
const message = document.querySelector('#message');
const clientId = localStorage.hfClient || (localStorage.hfClient = crypto.randomUUID());

let mode = 'consumer';
let storeId = 'longxu';
let cart = [];
let proc = {};
let procProducts = [];
let date = '';
let busy = false;
let posOpen = false;
let catalog;
let orders = [];
const intents = Object.create(null);

const fmt = n => {
  const v = Number(n || 0);
  return (v < 0 ? '-¥' : '¥') + (Math.abs(v) / 100).toFixed(2);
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
  resolved: '异常已解除',
  paid: '已完成模拟付款',
  created: '采购单创建'
};
const eventState = s => eventLabels[s] || s;

const supplyLabels = {
  await_pay: '待付款',
  await_dispatch: '待备货',
  received_with_issue: '部分签收',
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
const names = id => catalog?.stores?.find(x => x.id === id)?.name || id;

async function api(url, body, role) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (role) {
    headers['X-Demo-Role'] = role;
    if (role === 'store') headers['X-Demo-Store'] = storeId;
  }
  const res = await fetch('/api' + url, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined
  });
  const result = await res.json();
  if (!res.ok) {
    const error = Error(result.error || '请求失败');
    error.code = result.code;
    throw error;
  }
  return result;
}

/* Wide flat rice-noodle (宽扁河粉) + broth + factory SVG illustrations */
const heroArt = '<svg viewBox="0 0 320 230" role="img" aria-label="宽扁河粉与鲜汤及河粉工厂示意图">'
  + '<defs>'
  + '<linearGradient id="brothGold" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#D99B43"/><stop offset="100%" stop-color="#9A531E"/></linearGradient>'
  + '<linearGradient id="bowlBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#F7F5F0"/><stop offset="100%" stop-color="#DFD7C8"/></linearGradient>'
  + '</defs>'
  /* Subtle factory roofline & rice-sheet steam motif */
  + '<path d="M22 86V56l26-14v14l26-14v14l26-14v44H22Z" fill="#FFFFFF" opacity=".08"/>'
  + '<rect x="34" y="64" width="12" height="10" rx="2" fill="#F7F5F0" opacity=".16"/>'
  + '<rect x="60" y="64" width="12" height="10" rx="2" fill="#F7F5F0" opacity=".16"/>'
  + '<path d="M126 62q-10-14 2-26t2-24M162 56q-10-14 2-26t2-22M198 62q-10-14 2-26t2-24" fill="none" stroke="#F7F5F0" stroke-width="3.5" stroke-linecap="round" opacity=".45"/>'
  /* Ceramic bowl */
  + '<path d="M46 112h228c-10 68-52 96-114 96S56 180 46 112Z" fill="url(#bowlBody)"/>'
  + '<path d="M98 202h124c-4 10-18 15-62 15s-58-5-62-15Z" fill="#CFC6B6"/>'
  + '<ellipse cx="160" cy="112" rx="114" ry="34" fill="#FAF8F4" stroke="#E5DFD2" stroke-width="2"/>'
  + '<ellipse cx="160" cy="113" rx="98" ry="26" fill="url(#brothGold)"/>'
  /* Wide flat ribbon rice noodles (宽扁河粉条) */
  + '<path d="M76 118c22-14 48-16 74-6s52 10 88-6l7 11c-38 16-66 15-94 5s-46-8-68 6Z" fill="#FBF9F4" stroke="#E6DFD0" stroke-width="1.2"/>'
  + '<path d="M84 128c26-12 52-6 80 0s52 2 76-10l5 10c-28 13-54 14-83 8s-49-10-72 2Z" fill="#FFFFFF" stroke="#E6DFD0" stroke-width="1.2"/>'
  + '<path d="M96 105c22-10 46-12 72-3s44 4 64-6l5 9c-23 11-45 12-71 3s-44-6-65 4Z" fill="#F4EFE3" stroke="#DED6C6" stroke-width="1"/>'
  /* Chopsticks lifting a wide flat rice-noodle ribbon */
  + '<path d="M168 104c-4-24 10-44 26-48 8-2 15 3 16 12 2 14-6 28-14 38l-13-4c7-9 13-20 12-30-1-5-4-6-7-5-10 3-18 17-15 35Z" fill="#FFFDF9" stroke="#E4DDD0" stroke-width="1.2"/>'
  + '<path d="M174 68l114-36M177 82l116-24" stroke="#C9A87C" stroke-width="5.5" stroke-linecap="round"/>'
  /* Broth sheen & scallion accents */
  + '<circle cx="118" cy="118" r="3" fill="#5D8C4A"/><circle cx="146" cy="126" r="2.8" fill="#5D8C4A"/><circle cx="206" cy="119" r="3" fill="#5D8C4A"/>'
  /* Red seal stamp */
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
    /* Wide flat rice-noodle ribbons */
    + '<path d="M21 47c9-5 18-5 27-1s16 3 23-3l2 4c-8 6-17 6-26 2s-16-4-24 2Z" fill="#FFFFFF" stroke="#E6DFD0" stroke-width=".8"/>'
    + '<path d="M24 51c8-4 17-2 25 0s14 1 20-3l2 4c-7 4-15 5-23 3s-15-4-22 0Z" fill="#FAF7F0" stroke="#E2DACB" stroke-width=".8"/>'
    + garnish
    + '</svg>';
}

const storeSelect = () => '<select id="store" aria-label="选择门店">'
  + catalog.stores.map(x => '<option value="' + O(x, 'id') + '" ' + (storeId === x.id ? 'selected' : '') + '>' + O(x, 'name') + '</option>').join('')
  + '</select>';

const section = (title, content, extra = '') => '<section class="pad">'
  + (title ? '<div class="section-head"><h2>' + title + '</h2>' + extra + '</div>' : '')
  + content + '</section>';

const blank = msg => '<p class="card soft">' + msg + '</p>';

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

function menu() {
  return '<div id="menu" class="section-head"><h2>今日现切河粉菜单</h2><span class="soft">全称展示 · 规格与配菜实时计价</span></div>'
    + '<div class="grid">'
    + catalog.products.map(p => {
      const soldOut = p.available === false || p.sizes.every(s => s.available === false);
      const defaultSize = p.sizes.find(s => s.available !== false) || p.sizes[0];
      const initPrice = p.priceFen + (defaultSize ? defaultSize.priceFen : 0);
      return '<form class="card product-card add" data-id="' + O(p, 'id') + '">'
        + '<div class="product-top">'
        + '<div>'
        + '<span class="pill pill-accent">' + E(p.badge || p.category || '门店菜单') + '</span>'
        + '<h3 class="product-name">' + O(p, 'name') + '</h3>'
        + '<p class="soft">' + O(p, 'description') + '</p>'
        + '<div class="price">基础价 ' + fmt(p.priceFen) + '</div>'
        + '</div>'
        + '<div class="dish-art">' + dishArt(p.art) + '</div>'
        + '</div>'
        + '<div>'
        + '<label class="field-label">碗型规格</label>'
        + '<select name="size" aria-label="' + O(p, 'name') + ' 规格">'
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
        + p.toppings.map(t => '<label class="topping-opt">'
          + '<input type="checkbox" name="topping" value="' + O(t, 'id') + '">'
          + '<span>' + O(t, 'name') + '</span>'
          + '<span class="topping-price">+' + fmt(t.priceFen) + '</span>'
          + '</label>').join('')
        + '</div>'
        + '</div>'
        + '<div class="product-foot">'
        + '<button type="submit" class="primary" data-add-btn ' + (soldOut ? 'disabled' : '') + '>'
        + (soldOut ? '本店售罄' : '加入购物袋 · ' + fmt(initPrice))
        + '</button>'
        + '</div>'
        + '</form>';
    }).join('')
    + '</div>';
}

function cartView(inSidebar = false) {
  const totalQty = cart.reduce((a, x) => a + x.qty, 0);
  const sumBase = cart.reduce((a, x) => a + (x.baseFen ?? x.unit) * x.qty, 0);
  const sumSize = cart.reduce((a, x) => a + (x.sizeFen || 0) * x.qty, 0);
  const sumToppings = cart.reduce((a, x) => a + (x.toppingsFen || 0) * x.qty, 0);
  const sumTotal = cart.reduce((a, x) => a + x.unit * x.qty, 0);

  const body = cart.length
    ? '<div class="stack">'
      + cart.map((l, i) => {
        const topsText = l.toppings?.length
          ? l.toppings.map(t => E(t.name) + ' +' + fmt(t.priceFen)).join('、')
          : '无配菜';
        return '<div class="cart-line">'
          + '<div class="row-between">'
          + '<strong>' + E(l.name) + '</strong>'
          + '<span class="price">' + fmt(l.unit * l.qty) + '</span>'
          + '</div>'
          + '<div class="breakdown-tags">'
          + '<span class="btag">基础价 ' + fmt(l.baseFen ?? l.unit) + '</span>'
          + '<span class="btag' + (l.sizeFen > 0 ? '' : ' btag-muted') + '">'
          + E(l.sizeName || '标准碗') + (l.sizeFen > 0 ? ' +' + fmt(l.sizeFen) : ' ¥0.00') + '</span>'
          + '<span class="btag' + (l.toppingsFen > 0 ? '' : ' btag-muted') + '">配菜 '
          + (l.toppingsFen > 0 ? '+' + fmt(l.toppingsFen) + '（' + topsText + '）' : '¥0.00') + '</span>'
          + '</div>'
          + '<div class="row-between">'
          + '<span class="small">单碗构成：' + fmt(l.baseFen ?? l.unit)
          + ' + ' + fmt(l.sizeFen || 0)
          + ' + ' + fmt(l.toppingsFen || 0)
          + ' = <b>' + fmt(l.unit) + '</b></span>'
          + '<div class="qty-box">'
          + '<button type="button" class="step-btn ghost" data-minus="' + i + '" aria-label="减少一份">−</button>'
          + '<span class="qty-val">' + l.qty + '</span>'
          + '<button type="button" class="step-btn ghost" data-plus="' + i + '" aria-label="增加一份">+</button>'
          + '</div>'
          + '</div>'
          + '</div>';
      }).join('')
      + '<div class="bag-summary">'
      + '<div class="bag-row"><span>基础价合计</span><span class="num">' + fmt(sumBase) + '</span></div>'
      + '<div class="bag-row"><span>规格加价（大碗）</span><span class="num">' + (sumSize > 0 ? '+' : '') + fmt(sumSize) + '</span></div>'
      + '<div class="bag-row"><span>配菜加价</span><span class="num">' + (sumToppings > 0 ? '+' : '') + fmt(sumToppings) + '</span></div>'
      + '<div class="bag-row bag-total"><span>购物袋合计（共 ' + totalQty + ' 碗）</span><span class="price">' + fmt(sumTotal) + '</span></div>'
      + '</div>'
      + '<form id="checkout" class="stack field-full">'
      + '<label>订单备注<input name="note" maxlength="120" placeholder="如：少辣、不要葱、汤粉分装"></label>'
      + '<div class="sim-banner" style="margin:0">'
      + '<span class="sim-tag">模拟/演示</span>'
      + '<span class="small" style="color:var(--ink)">模拟余额/模拟扫码付款（非真实收款），仅写入本地演示记录。</span>'
      + '</div>'
      + '<button type="submit" class="primary">'
      + (mode === 'store' ? '线下模拟收银（非真实收款）' : '提交订单并模拟付款')
      + ' · ' + fmt(sumTotal)
      + '</button>'
      + '</form>'
      + '</div>'
    : '<p class="soft">购物袋暂无河粉。选好规格与配菜后即可加入购物袋，系统将自动展示基础价、大碗与配菜的价格构成。</p>';

  if (inSidebar) {
    return '<aside class="card bag-sticky" aria-label="购物袋">'
      + '<div class="section-head"><h2>购物袋</h2><span class="pill">' + totalQty + ' 碗</span></div>'
      + body
      + '</aside>';
  }
  return section('购物袋', '<div class="card">' + body + '</div>', '<span class="pill">' + totalQty + ' 碗</span>');
}

function orderCards(xs, role) {
  const next = {
    paid: ['preparing', '开始制作'],
    preparing: ['ready', '通知取餐'],
    ready: ['completed', '完成订单']
  };
  if (!xs?.length) return blank('暂无订单记录。');
  return '<div class="grid">' + xs.map(o => '<article class="card stack">'
    + '<div class="row">'
    + '<b>' + E(o.number || o.id) + '</b>'
    + '<span class="pill pill-accent">' + state(o.status) + '</span>'
    + '<span class="soft">' + E(names(o.storeId)) + ' · ' + (o.channel === 'pos' ? '线下收银' : '顾客点单') + '</span>'
    + '<span class="price push">' + fmt(o.totalFen) + '</span>'
    + '</div>'
    + '<p class="soft">' + (o.items || []).map(i => {
      const opts = [i.sizeName, ...(i.toppingNames || [])].filter(Boolean);
      return E(i.name || i.productName || i.productId) + ' × ' + E(i.qty)
        + (opts.length ? '（' + E(opts.join(' / ')) + '）' : '');
    }).join('、') + '</p>'
    + (o.note ? '<p class="small">备注：' + O(o, 'note') + '</p>' : '')
    + (o.createdAt ? '<p class="small">下单时间：' + E(cnTime(o.createdAt)) + '</p>' : '')
    + '<div class="row">'
    + (role === 'store' && next[o.status]
      ? '<button type="button" class="primary" data-status="' + next[o.status][0] + '" data-id="' + O(o, 'id') + '">' + next[o.status][1] + '</button>'
      : '')
    + (role && ['paid', 'preparing', 'ready', 'completed'].includes(o.status)
      ? '<button type="button" class="danger" data-refund="' + O(o, 'id') + '">模拟退款</button>'
      : '')
    + (!role && o.status === 'pending_payment'
      ? '<button type="button" class="primary" data-pay="' + O(o, 'id') + '">继续模拟付款</button>'
      : '')
    + '</div>'
    + '</article>').join('') + '</div>';
}

function walletView(w) {
  const amount = typeof w === 'number' ? w : (w?.balanceFen ?? w?.availableFen);
  if (amount == null) return '';
  return '<div class="wallet-card">'
    + '<div class="row-between">'
    + '<span class="sim-tag">模拟/演示</span>'
    + '<span class="small" style="color:var(--seal)">接口实时余额</span>'
    + '</div>'
    + '<div class="small" style="margin-top:8px;color:var(--ink)">门店采购模拟余额</div>'
    + '<div class="wallet-amount">' + fmt(amount) + '</div>'
    + '<p class="small" style="color:var(--ink)">支持模拟余额/模拟扫码付款（非真实收款），与顾客收银及 T+1 演示流水独立。</p>'
    + (w?.entries?.length
      ? '<details class="order-detail"><summary>最近模拟余额变动（' + w.entries.length + ' 条）</summary>'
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

function inventoryView(data) {
  const stock = data?.inventory ?? data;
  const rows = Array.isArray(stock) ? stock : stock?.supplies;
  if (Array.isArray(rows)) {
    const riceHeader = Array.isArray(stock)
      ? ''
      : '<div class="grid-3" style="margin-bottom:12px">'
        + '<div class="card kpi-card"><span class="small">河粉账面库存</span><div class="kpi-value">' + E((Number(stock.riceGrams || 0) / 1000).toFixed(2)) + ' kg</div></div>'
        + '<div class="card kpi-card"><span class="small">待付款占用</span><div class="kpi-value">' + E((Number(stock.heldRiceGrams || 0) / 1000).toFixed(2)) + ' kg</div></div>'
        + '<div class="card kpi-card"><span class="small">当前可销售河粉</span><div class="kpi-value price">' + E((Number(stock.availableRiceGrams || 0) / 1000).toFixed(2)) + ' kg</div></div>'
        + '</div>';
    return riceHeader + '<div class="grid-4">'
      + rows.map(x => '<div class="card">'
        + '<b>' + E(x.name || names(x.storeId) || x.productId) + '</b>'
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
    + inventoryView(p.inventory)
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
    + '<div>已选采购数量：<b class="num" data-proc-count>' + count + '</b> 件 · 本次采购合计：<b class="price" data-proc-total>' + fmt(totalFen) + '</b></div>'
    + '<div class="small" style="margin-top:4px">提交后可选模拟余额/模拟扫码付款（非真实收款）。</div>'
    + '</div>'
    + '<button type="submit" class="primary" data-proc-submit>提交门店采购单 · ' + fmt(totalFen) + '</button>'
    + '</div>'
    + '</form>'
    + '<div class="section-head pad"><h3>本店采购记录</h3><span class="soft">点击「采购订单详情」查看配送 5 节点</span></div>'
    + supplyOrders(p.orders, 'store')
    + '</div>';
}

function supplyButton(action, id, label, cls = '') {
  return '<button type="button"' + (cls ? ' class="' + cls + '"' : '')
    + ' data-supply="' + E(action) + '" data-id="' + E(id) + '">' + E(label) + '</button>';
}

function deliveryFiveNodes(o, route, events) {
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
  const receivedEv = findEv(['received', 'received_with_issue']);

  const reached1 = Boolean(packedEv) || ['packed', 'in_transit', 'delivered', 'received', 'received_with_issue', 'completed'].includes(ds);
  const reached2 = Boolean(dispatchedEv || o.dispatchedAt) || ['in_transit', 'delivered', 'received', 'received_with_issue', 'completed'].includes(ds);
  const reached3 = Boolean(arrivedEv) || ['delivered', 'received', 'received_with_issue', 'completed'].includes(ds);
  const reached4 = Boolean(deliveredEv || o.deliveredAt) || ['delivered', 'received', 'received_with_issue', 'completed'].includes(ds);
  const reached5 = Boolean(receivedEv || o.receivedAt) || ['received', 'received_with_issue', 'completed'].includes(ds);

  const steps = [
    { idx: 1, title: '工厂备货', place: route[0]?.name || '河粉工厂分拣仓', done: reached1, at: packedEv?.at },
    { idx: 2, title: '发车配送', place: '工厂冷链出车', done: reached2, at: dispatchedEv?.at || o.dispatchedAt },
    { idx: 3, title: '分拨中转', place: route[1]?.name || '区域分拨站', done: reached3, at: arrivedEv?.at },
    { idx: 4, title: '送达门店', place: route[2]?.name || names(o.storeId), done: reached4, at: deliveredEv?.at || o.deliveredAt },
    { idx: 5, title: ds === 'received_with_issue' ? '差异签收' : '门店签收', place: '实收验收并入库', done: reached5, at: receivedEv?.at || o.receivedAt }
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

function supplyOrders(xs, actor) {
  if (!xs?.length) return blank('暂无原料采购单。');
  return '<div class="stack">' + xs.map(o => {
    if (o.paymentIntentId) intents[o.id] = o.paymentIntentId;
    const pay = o.paymentStatus || o.payment?.status;
    const ds = o.deliveryStatus || o.delivery?.status;
    const delivery = o.delivery || {};
    const route = rowsOf(delivery.nodes || o.nodes || o.route?.nodes || delivery.route?.nodes || o.route);
    const events = rowsOf(delivery.timeline || o.timeline || o.events || delivery.events);
    const terminal = ['received', 'completed', 'cancelled', 'canceled', 'partial', 'partially_received', 'received_with_issue'].includes(ds)
      || ['cancelled', 'canceled'].includes(o.status);

    let actions = '';
    if (actor === 'store') {
      if (pay === 'unpaid' && !terminal) {
        actions = supplyButton('wallet', o.id, '余额模拟付款', 'primary')
          + supplyButton('qr_intent', o.id, '生成扫码付款单')
          + ((intents[o.id] || o.paymentIntentId) ? supplyButton('qr_confirm', o.id, '确认模拟扫码已付款', 'primary') : '')
          + supplyButton('cancel', o.id, '取消采购', 'ghost');
      }
      if (ds === 'delivered') {
        actions += '<form class="receipt stack card" style="width:100%;margin-top:8px" data-id="' + O(o, 'id') + '">'
          + '<b>门店到货实收确认</b>'
          + '<div class="grid">'
          + rowsOf(o.items).map(i => '<label>' + E(i.name || i.productId) + '（采购 ' + E(i.qty) + '）<br>'
            + '<input class="count" type="number" min="0" max="' + E(i.qty) + '" value="' + E(i.qty) + '" required name="' + O(i, 'productId') + '">'
            + '</label>').join('')
          + '</div>'
          + '<label class="field-full">短少或损坏备注<input name="note" placeholder="如：外箱破损，少收 1 件" maxlength="100"></label>'
          + '<button type="submit" class="primary">确认签收并入库</button>'
          + '</form>';
      }
    } else if (pay === 'paid' && !terminal) {
      if (ds === 'await_dispatch' || ds === 'pending') actions += supplyButton('pack', o.id, '确认备货', 'primary');
      if (ds === 'packed') actions += supplyButton('dispatch', o.id, '发车配送', 'primary');
      if (ds === 'in_transit') {
        const node = route[1];
        const passed = node && events.some(ev => ev.type === 'arrived' && ev.nodeId === node.id);
        if (passed) actions += supplyButton('deliver', o.id, '标记送达', 'primary');
        else if (node) actions += supplyButton('arrive:' + node.id, o.id, '抵达 ' + node.name, 'primary');
      }
      if (['packed', 'in_transit', 'delivered'].includes(ds) && (!o.issue || o.issueResolution)) {
        actions += supplyButton('exception', o.id, '登记配送异常', 'danger');
      }
    }
    if (actor === 'hq' && o.issue && !o.issueResolution) {
      actions += supplyButton('resolve_issue', o.id, '记录异常结论');
      if (o.issue.type === 'shortage' && pay === 'paid') {
        actions += supplyButton('refund_shortage', o.id, '核销短少并模拟退款', 'danger');
      }
    }
    if (actor === 'store' && pay === 'paid' && ds === 'await_dispatch') {
      actions += supplyButton('cancel', o.id, '取消并模拟退款', 'danger');
    }

    const { html: stepperHtml, doneCount } = deliveryFiveNodes(o, route, events);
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
        await_payment: '待付款，预计窗口未锁定',
        overdue: '配送超时 ' + o.sla.lateMinutes + ' 分钟',
        late: '实际到店晚 ' + o.sla.lateMinutes + ' 分钟',
        on_time: '按时到店',
        cancelled: '已取消'
      }[o.sla.status] || '待更新') + (o.sla.transitMinutes != null ? ' · 实际运输 ' + o.sla.transitMinutes + ' 分钟' : '')
      : '';

    return '<article class="card stack">'
      + '<div class="row">'
      + '<b>' + E(o.number || o.id) + '</b>'
      + '<span class="soft">' + E(names(o.storeId)) + '</span>'
      + '<span class="pill">' + supplyState(pay) + '</span>'
      + '<span class="pill pill-accent">' + supplyState(ds) + '</span>'
      + '<span class="price push">' + fmt(o.totalFen) + '</span>'
      + '</div>'
      + '<p class="soft">' + rowsOf(o.items).map(x => E(x.name || x.productId) + ' × ' + E(x.qty)).join('、') + '</p>'
      + (slaText ? '<p class="small">时效状态：' + E(slaText) + '</p>' : '')
      + (o.refundAmountFen ? '<p class="small">模拟已退：' + fmt(o.refundAmountFen) + '</p>' : '')
      + ((intents[o.id] || o.paymentIntentId) && pay === 'unpaid' && !terminal
        ? '<div class="sim-banner" style="margin:0"><span class="sim-tag">模拟/演示</span><span>模拟扫码付款单：'
          + E(intents[o.id] || o.paymentIntentId)
          + ' · 模拟余额/模拟扫码付款（非真实收款），仅作演示验证。</span></div>'
        : '')
      + (o.issue
        ? '<div class="notice" style="margin:0">异常说明：' + O(o.issue, 'note')
          + (o.issueResolution ? ' · 处理结论：' + O(o.issueResolution, 'note') : ' · 待总部处理') + '</div>'
        : '')
      + '<details class="order-detail"' + (activeDelivery ? ' open' : '') + '>'
      + '<summary>采购订单详情 · 配送 5 节点进度（已完成 ' + doneCount + '/5）</summary>'
      + '<div class="order-detail-body stack">'
      + stepperHtml
      + (route.length ? '<p class="small">配送路线：' + route.map(n => E(n.name || n.label || n)).join(' → ') + '</p>' : '')
      + (metaParts.length ? '<p class="small">' + metaParts.map(E).join(' · ') + '</p>' : '')
      + (o.receipt?.length
        ? '<p class="small">门店实收：' + o.receipt.map(r => E(o.items?.find(i => i.productId === r.productId)?.name || r.productId) + ' × ' + E(r.acceptedQty)).join('、') + '</p>'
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

function hqView(h, supply) {
  const b = h.banner || {};
  const ledger = rowsOf(h.ledger);
  const batches = rowsOf(h.batches);
  const total = h.orders?.filter(x => ['paid', 'preparing', 'ready', 'completed'].includes(x.status)).reduce((a, x) => a + x.totalFen, 0) || 0;

  return '<div class="row-between card">'
    + '<div><h1>总部运营</h1><span class="soft">门店收银流水、T+1 模拟结算与工厂供货调度</span></div>'
    + '<label class="row" style="margin:0"><span class="soft">对账日期</span><input type="date" id="date" value="' + E(h.date || date) + '"></label>'
    + '</div>'
    + '<div class="grid-4 pad">'
    + '<div class="card kpi-card"><span class="small">当日有效收银金额</span><div class="kpi-value price">' + fmt(h.summary?.netSalesFen ?? total) + '</div></div>'
    + '<div class="card kpi-card"><span class="small">当日订单数</span><div class="kpi-value">' + E(h.orders?.length || 0) + '</div></div>'
    + '<div class="card kpi-card"><span class="small">当日模拟退款</span><div class="kpi-value">' + fmt(h.summary?.refundsFen || 0) + '</div></div>'
    + '<div class="card kpi-card"><span class="small">预计次日结算日（模拟）</span><div class="kpi-value">' + O(h, 'nextDate') + '</div></div>'
    + '</div>'
    + section('各门店收银流水', ledger.length
      ? '<div class="stack">' + ledger.map(x => '<div class="card row">'
        + '<b>' + E(names(x.storeId)) + '</b>'
        + '<span>' + O(x, 'orderNumber') + '</span>'
        + '<span class="pill' + (x.type === 'refund' ? ' pill-accent' : '') + '">' + (x.type === 'refund' ? '模拟退款' : '模拟收款') + '</span>'
        + '<span class="soft">' + O(x, 'businessDate') + '</span>'
        + '<span class="price push">' + fmt(x.amountFen) + '</span>'
        + '</div>').join('') + '</div>'
      : blank('所选账期暂无收银流水。'))
    + section('订单明细', orderCards(h.orders, 'hq'))
    + section('T+1 结算演示',
      '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>以账期处理前序营业日的模拟交易，总部流水可见不代表真实资金划拨。</span></div>'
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
      + '</div>')
    + section('工厂供货与配送',
      '<div class="sim-banner"><span class="sim-tag">模拟/演示</span><span>原材料采购（模拟余额/模拟扫码付款（非真实收款））与顾客收银对账独立。计划时间为模拟时效，完成情况以门店签收为准。</span></div>'
      + inventoryView(supply?.inventory)
      + '<div class="pad">' + supplyOrders(supply?.orders, 'hq') + '</div>')
    + section('首页宣传管理',
      '<form class="card banner-editor stack" id="banner">'
      + [['kicker', '眉题'], ['title', '主标题'], ['subtitle', '副标题'], ['cta', '按钮文字']].map(([k, t]) =>
        '<label>' + t + '<input required name="' + k + '" maxlength="80" value="' + O(b, k) + '"></label>').join('')
      + '<label class="check-line"><input type="checkbox" name="active" ' + (b.active ? 'checked' : '') + '> <span>展示顾客端首页品牌横幅</span></label>'
      + '<div><button type="submit" class="primary">保存宣传设置</button></div>'
      + '</form>');
}

async function render() {
  document.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  catalog = await api('/catalog?storeId=' + encodeURIComponent(storeId));
  if (mode === 'hq') {
    const [h, s] = await Promise.all([
      api('/hq?date=' + encodeURIComponent(date || cDate()), null, 'hq'),
      api('/supply/overview', null, 'hq')
    ]);
    screen.innerHTML = hqView(h, s);
    return;
  }
  if (mode === 'consumer') {
    orders = (await api('/orders?clientId=' + encodeURIComponent(clientId))).orders;
    const stockKg = (Number(catalog.stockGrams || 0) / 1000).toFixed(2);
    screen.innerHTML = hero(catalog.banner)
      + '<div class="card store-bar">'
      + '<div class="store-bar-left">'
      + '<b>当前点单门店</b>'
      + storeSelect()
      + '<span class="pill">' + O(catalog.store, 'kind') + '</span>'
      + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
      + '</div>'
      + '<span class="pill">河粉可售余量 ' + E(stockKg) + ' kg</span>'
      + '</div>'
      + '<div class="consumer-layout">'
      + '<div>' + menu() + '</div>'
      + cartView(true)
      + '</div>'
      + section('我的订单', orderCards(orders));
    return;
  }
  const [k, p] = await Promise.all([
    api('/orders?storeId=' + encodeURIComponent(storeId), null, 'store'),
    api('/procurement', null, 'store')
  ]);
  screen.innerHTML = '<div class="card store-bar">'
    + '<div class="store-bar-left">'
    + '<h1>门店工作台</h1>'
    + storeSelect()
    + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
    + '</div>'
    + '<span class="sim-tag">模拟/演示 · 门店端</span>'
    + '</div>'
    + section('后厨订单 · 厨房接单', orderCards(k.orders, 'store'))
    + section('工厂采购商城', procurement(p), '<span class="sim-tag">模拟余额/模拟扫码付款（非真实收款）</span>')
    + '<details id="pos" class="pad" ' + (posOpen ? 'open' : '') + '>'
    + '<summary>线下柜台开单 · 模拟收银（非真实收款）</summary>'
    + '<div class="pad">' + menu() + cartView(false) + '</div>'
    + '</details>';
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

function syncProductCardPrice(form) {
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

async function run(f) {
  if (busy) return;
  busy = true;
  message.textContent = '';
  try {
    const msg = await f();
    await render();
    message.textContent = msg || '';
  } catch (e) {
    if (e.code === 'INSUFFICIENT_STOCK') {
      try { await render(); } catch {}
    }
    message.textContent = e.message;
  } finally {
    busy = false;
  }
}

/* Primary click listener (kept first so automated render tests can trigger mode switching) */
document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus && !b.dataset.procStep)) return;
  const d = b.dataset || {};
  if (d.mode) return run(() => { if (d.mode !== mode) { mode = d.mode; cart = []; } });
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
    await api('/orders/' + encodeURIComponent(d.id) + '/status', { status: d.status }, 'store');
    return '订单状态已更新。';
  });
  if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async () => {
    await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {}, mode);
    return '已完成模拟退款。';
  });
  if (d.pay) return run(async () => {
    await api('/orders/' + encodeURIComponent(d.pay) + '/pay', { clientId });
    return '模拟付款已完成（非真实收款）。';
  });
  if (b.id === 'settle') return run(async () => {
    const r = await api('/hq/settle', { date: cDate() }, 'hq');
    return '模拟结算已完成，生成 ' + (r.batches?.length || 0) + ' 条模拟批次。';
  });
});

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
  if (t.id === 'store') { run(() => { storeId = t.value; cart = []; proc = {}; }); return; }
  if (t.id === 'date' && t.value) { run(() => { date = t.value; }); return; }
  if (t.dataset?.proc) {
    const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
    proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
    t.value = String(proc[t.dataset.proc]);
    syncProcurementSummary();
    return;
  }
  const addForm = t.closest?.('form.add');
  if (addForm) syncProductCardPrice(addForm);
});

document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  const fd = new FormData(f);
  if (f.matches('.add')) {
    return run(() => {
      const p = catalog.products.find(x => x.id === f.dataset.id);
      const s = p.sizes.find(x => x.id === fd.get('size'));
      const tops = p.toppings.filter(x => fd.getAll('topping').includes(x.id));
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
    });
  }
  if (f.id === 'checkout') {
    return run(async () => {
      const role = mode === 'store' ? 'store' : undefined;
      const payload = {
        storeId,
        clientId,
        requestId: uuid(),
        items: cart.map(({ productId, sizeId, toppingIds, qty }) => ({ productId, sizeId, toppingIds, qty })),
        note: fd.get('note')
      };
      if (role) payload.channel = 'pos';
      const o = await api('/orders', payload, role);
      cart = [];
      if (o.status === 'pending_payment') {
        try {
          await api('/orders/' + encodeURIComponent(o.id) + '/pay', { clientId }, role);
        } catch (err) {
          return '订单已创建，模拟付款未完成：' + err.message;
        }
      }
      return '模拟付款已完成（非真实收款），订单号 ' + (o.number || o.id) + '。';
    });
  }
  if (f.id === 'purchase') {
    return run(async () => {
      const items = Object.entries(proc).filter(([, qty]) => qty > 0).map(([productId, qty]) => ({ productId, qty }));
      if (!items.length) throw Error('请先填写采购数量。');
      await api('/procurement', { items, requestId: uuid() }, 'store');
      proc = {};
      return '本店采购单已提交，请选择模拟余额或模拟扫码付款（非真实收款）。';
    });
  }
  if (f.id === 'banner') {
    return run(async () => {
      const payload = Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'active').concat([['active', fd.has('active')]]));
      await api('/hq/banner', payload, 'hq');
      return '首页宣传横幅已保存。';
    });
  }
});

/* Procurement supply payment, cancel & HQ dispatch actions */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-supply]');
  if (!b) return;
  const [action, nodeId] = b.dataset.supply.split(':');
  const id = b.dataset.id;
  const root = '/supply/orders/' + encodeURIComponent(id);
  if (['wallet', 'qr_intent', 'qr_confirm', 'cancel'].includes(action)) {
    if (action === 'cancel' && !confirm('确认取消该采购单？')) return;
    return run(async () => {
      const r = await api(
        root + (action === 'cancel' ? '/cancel' : '/pay'),
        action === 'cancel' ? {} : { action, ...(action === 'qr_confirm' ? { intentId: intents[id] } : {}) },
        'store'
      );
      if (action === 'qr_intent') {
        intents[id] = r.intentId || r.intent?.id || r.intent?.intentId || r.paymentIntent?.id || r.paymentIntentId || r.order?.paymentIntentId;
        return '模拟扫码付款单已生成，请继续确认模拟扫码已付款（非真实收款）。';
      }
      delete intents[id];
      return action === 'cancel' ? '采购单已取消。' : '模拟采购付款已完成（非真实收款）。';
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
    await api(root + '/dispatch', {
      action: action === 'refund_shortage' ? 'resolve_issue' : action,
      nodeId,
      note,
      ...(action === 'refund_shortage' ? { refundShortage: true } : {})
    }, 'hq');
    return '配送进度已更新。';
  });
}, true);

document.addEventListener('submit', e => {
  const f = e.target;
  if (!f.matches('.receipt')) return;
  e.preventDefault();
  const fd = new FormData(f);
  const note = String(fd.get('note') || '');
  const items = [...fd.entries()].filter(([k]) => k !== 'note').map(([productId, n]) => ({ productId, acceptedQty: Number(n) }));
  return run(async () => {
    await api('/supply/orders/' + encodeURIComponent(f.dataset.id) + '/receipt', { items, note }, 'store');
    return '门店签收已登记，实收数量已入库。';
  });
});

run(() => {});
