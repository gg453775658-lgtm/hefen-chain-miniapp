'use strict';
(function initCustomer(root) {
  const {
    E, O, uuid, createApi, safeStorage, section, heroArt,
    menuGrid, cartSection, addCartItem, syncProductCardPrice, orderCards
  } = root.HF;

  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const store = safeStorage('localStorage');
  let clientId = store.getItem('hfClient');
  if (!clientId) {
    clientId = uuid();
    store.setItem('hfClient', clientId);
  }

  const api = createApi(() => null);

  let storeId = 'longxu';
  let cart = [];
  let diningType = 'pickup';
  let tableNo = '';
  let busy = false;
  let catalog;
  let orders = [];

  const names = id => catalog?.stores?.find(x => x.id === id)?.name || id;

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

  async function render() {
    catalog = await api('/catalog?storeId=' + encodeURIComponent(storeId));
    orders = (await api('/orders?clientId=' + encodeURIComponent(clientId))).orders;
    const stockKg = (Number(catalog.stockGrams || 0) / 1000).toFixed(2);
    const storeClosed = catalog.isOpen === false;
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
      + (storeClosed ? '<div class="notice" role="alert">当前门店已打烊，暂不接单；请切换其他营业门店或稍后再来。</div>' : '')
      + '<div class="consumer-layout">'
      + '<div>' + menuGrid(catalog) + '</div>'
      + cartSection(cart, { inSidebar: true, submitLabel: '提交订单并模拟付款', diningType, tableNo, storeClosed, catalog })
      + '</div>'
      + section('我的订单', orderCards(orders, null, names), '<span class="pill">人民币 RMB</span>');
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
      if (['INSUFFICIENT_STOCK', 'STORE_CLOSED', 'PRODUCT_SOLD_OUT'].includes(e.code)) {
        try { await render(); } catch {}
      }
      message.textContent = e.message;
    } finally {
      busy = false;
    }
  }

  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus)) return;
    const d = b.dataset || {};
    if (d.minus !== undefined) return run(() => {
      const n = Number(d.minus);
      if (cart[n] && --cart[n].qty <= 0) cart.splice(n, 1);
    });
    if (d.plus !== undefined) return run(() => {
      const n = Number(d.plus);
      if (cart[n] && cart[n].qty < 20) cart[n].qty++;
    });
    if (d.pay) return run(async () => {
      await api('/orders/' + encodeURIComponent(d.pay) + '/pay', { clientId });
      return '模拟付款已完成（非真实收款）。';
    });
  });

  document.addEventListener('input', e => {
    const t = e.target;
    if (t?.name === 'tableNo') tableNo = String(t.value || '').slice(0, 20);
  });

  document.addEventListener('change', e => {
    const t = e.target;
    if (!t) return;
    if (t.id === 'store') return run(() => { storeId = t.value; cart = []; tableNo = ''; });
    if (t.name === 'diningType' && (t.value === 'dine_in' || t.value === 'pickup')) {
      return run(() => { diningType = t.value; });
    }
    const addForm = t.closest?.('form.add');
    if (addForm) syncProductCardPrice(addForm, catalog);
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.matches('.add')) {
      return run(() => addCartItem(cart, catalog, f, fd));
    }
    if (f.id === 'checkout') {
      return run(async () => {
        if (catalog?.isOpen === false) throw Error('当前门店已打烊，暂不接单。');
        const chosenDiningType = String(fd.get('diningType') || diningType || 'pickup');
        const chosenTableNo = chosenDiningType === 'dine_in'
          ? String(fd.get('tableNo') ?? tableNo ?? '').trim()
          : '';
        if (chosenDiningType === 'dine_in' && !chosenTableNo) {
          throw Error('堂食请填写桌号。');
        }
        const payload = {
          storeId,
          clientId,
          requestId: uuid(),
          diningType: chosenDiningType,
          ...(chosenDiningType === 'dine_in' ? { tableNo: chosenTableNo } : {}),
          items: cart.map(({ productId, sizeId, toppingIds, qty }) => ({ productId, sizeId, toppingIds, qty })),
          note: fd.get('note') ?? ''
        };
        const o = await api('/orders', payload);
        cart = [];
        tableNo = '';
        if (o.status === 'pending_payment') {
          try {
            await api('/orders/' + encodeURIComponent(o.id) + '/pay', { clientId });
          } catch (err) {
            return '订单已创建（取餐号 ' + (o.pickupNo || '—') + '），模拟付款未完成：' + err.message;
          }
        }
        return '模拟付款已完成（非真实收款），取餐号 ' + (o.pickupNo || '—') + '，订单号 ' + (o.number || o.id) + '。';
      });
    }
  });

  run(() => {});
})(globalThis);
