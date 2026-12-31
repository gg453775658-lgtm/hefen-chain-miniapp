
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../miniprogram/pages/home/index.js', import.meta.url), 'utf8');
const PENDING = 'hefen-pending-order-v1:';
const SESSION = 'hefen-customer-session-v1';
const AUTH_REQUIRED = 'hefen-customer-auth-required-v1';
const stores = [
  { id: 'longxu', name: '[示例]龙圩店' },
  { id: 'wanxiu', name: '[示例]万秀店' },
];
const products = [{ id: 'beef-pho', name: '[示例]河粉', priceFen: 1800,
  sizes: [{ id: 'regular', name: '[示例]标准碗', priceFen: 0 }],
  toppings: [{ id: 'egg', name: '[示例]卤蛋', priceFen: 0 }] }];
const copy = x => structuredClone(x);
const tick = () => new Promise(resolve => setImmediate(resolve));

async function until(fn, message = 'fixture timeout') {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await tick();
  }
  assert.fail(message);
}

// This is a deterministic in-memory response/transport fixture, not a
// WeChat, real-pay, HTTP, or production test. Backend concurrent transactions
// are covered separately; these assertions target native intent recovery.
function fixture({ demo = true } = {}) {
  const orders = [];
  const posts = [];
  const pays = [];
  const auth = new Map();
  const toggles = { offline: false, dropList: false, create: '', pay: '' };
  const held = [];
  let serial = 0;
  function result(req, statusCode, data) {
    queueMicrotask(() => req.success({ statusCode, data: copy(data) }));
  }
  function lose(req) { queueMicrotask(() => req.fail(new Error('[示例]回包丢失'))); }
  function who(req, url) {
    const token = req.header?.Authorization?.replace('Bearer ', '');
    if (token) {
      return auth.has(token) ? 'user:' + auth.get(token) : null;
    }
    if (!demo) return null;
    const client = req.data?.clientId || url.searchParams.get('clientId');
    return client ? 'demo:' + client : null;
  }
  function dispatch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (toggles.offline) return lose(req);
    if (path === '/api/catalog') {
      return result(req, 200, { store: stores.find(s => s.id === url.searchParams.get('storeId')),
        stores, products:toggles.catalogProducts || products, stockGrams: 150000, isOpen: true });
    }
    if (path === '/api/auth/me') {
      if (toggles.dropMe) return lose(req);
      const owner = who(req, url);
      return owner ? result(req, 200, { authenticated: true, role: 'customer', userId: owner.slice(5) })
        : result(req, 401, { code: 'CUSTOMER_AUTH_REQUIRED' });
    }
    const owner = who(req, url);
    if (!owner) return result(req, 401, { code: 'CUSTOMER_AUTH_REQUIRED' });
    if (path === '/api/orders' && req.method === 'GET') {
      if (toggles.dropList) return lose(req);
      return result(req, 200, { orders: orders.filter(o => o.owner === owner).reverse() });
    }
    if (path === '/api/orders' && req.method === 'POST') {
      const data = copy(req.data);
      posts.push({ owner, ...data });
      const mode = toggles.create;
      toggles.create = '';
      if (mode === 'drop-before') { toggles.dropList = true; return lose(req); }
      let order = orders.find(o => o.owner === owner && o.storeId === data.storeId && o.requestId === data.requestId);
      if (!order) {
        const priced=data.items.map(i=>{
          const p=(toggles.catalogProducts||products).find(p=>p.id===i.productId);
          const unitFen=p.priceFen+p.sizes.find(s=>s.id===i.sizeId).priceFen+
            i.toppingIds.reduce((n,id)=>n+p.toppings.find(v=>v.id===id).priceFen,0);
          return {...i,unitFen,totalFen:unitFen*i.qty};
        });
        order = { owner, id: 'order-id-' + ++serial, number: '示例-' + serial, storeId: data.storeId,
          channel:'mini', clientId:data.clientId, createdAt:'2026-12-30T04:00:00Z',
          ...(owner.startsWith('user:')?{customerUserId:owner.slice(5)}:{demoAnonymous:true}),
          requestId: data.requestId, items: priced, status: 'pending_payment',
          diningType: data.diningType, tableNo: data.tableNo, note: data.note, totalFen: priced.reduce((n,i)=>n+i.totalFen,0),
          pickupNo: 'A00' + serial };
        orders.push(order);
      }
      if (mode === 'drop-after') { toggles.dropList = true; return lose(req); }
      if (mode === 'hold') { held.push(() => result(req, 200, order)); return; }
      if (mode === 'wrong-store') return result(req, 200, { ...order, storeId: 'other-store' });
      return result(req, 200, order);
    }
    const match = /^\/api\/orders\/([^/]+)\/pay$/.exec(path);
    if (match) {
      const order = orders.find(o => o.id === match[1] && o.owner === owner);
      if (!order) return result(req, 403, {});
      pays.push(order.id);
      order.status = 'paid'; order.paidAt='2026-12-30T04:01:00Z';
      const mode = toggles.pay;
      toggles.pay = '';
      if (mode === 'drop-after') { toggles.dropList = true; return lose(req); }
      if (mode === 'hold') { held.push(() => result(req, 200, order)); return; }
      return result(req, 200, order);
    }
    assert.fail('unexpected fixture path: ' + path);
  }
  return { dispatch, toggles, orders, posts, pays, auth, held };
}

function native(server, storage = new Map(), opts = {}) {
  let instance;
  const notices = [];
  const wx = {
    getStorageInfoSync: () => ({keys:[...storage.keys()]}),
    getStorageSync: k => storage.has(k) ? copy(storage.get(k)) : '',
    setStorageSync(k, v) {
      if (opts.failPendingWrite && k.startsWith(PENDING)) throw Error('[示例]存储写失败');
      storage.set(k, copy(v));
    },
    request(req) { server.dispatch(req); },
    showToast(o) { notices.push(o.title); },
    showModal(o) { notices.push(o.title); o.success?.({ confirm: true }); },
  };
  vm.runInNewContext(source, { wx, console, Page(def) {
    instance = { ...def, data: copy(def.data),
      setData(patch) { Object.assign(this.data, copy(patch)); } };
  } });
  const pending = () => [...storage.entries()].filter(([k,v]) => k.startsWith(PENDING) && v).map(([k,v]) => ({ key:k,...copy(v) }));
  return { page: instance, storage, notices, pending };
}

async function load(n) {
  await n.page.onLoad();
  await until(() => !n.page.data.loading);
  await tick();
}
function add(n) {
  n.page.open({ currentTarget: { dataset: { id: 'beef-pho' } } });
  n.page.add();
  assert.equal(n.page.data.cart.length, 1);
}
async function done(n) { await until(() => !n.page.data.busy); await tick(); }
async function buy(n) { add(n); n.page.order(); await done(n); }
const payEvent = id => ({ currentTarget: { dataset: { id } } });

test('F05 [示例] 正常演示点单仍一单一模拟付款；确认后释放意图', async () => {
  const s = fixture(), n = native(s);
  await load(n);
  add(n);
  n.page.order();
  n.page.order();
  await done(n);
  assert.equal(s.posts.length, 1);
  assert.equal(s.pays.length, 1);
  assert.equal(n.pending().length, 0);
  assert.equal(n.page.data.cart.length, 0);
  assert.equal(n.page.data.orders[0].status, 'paid');
});

test('F05 [示例] 创建已提交但应答与查单均丢失，强退重开查原单，不重建不自动续付', async () => {
  const s = fixture(), a = native(s);
  await load(a);
  s.toggles.create = 'drop-after';
  await buy(a);
  const record = a.pending()[0];
  assert.equal(record.requestId, s.orders[0].requestId);
  assert.equal(record.orderId, null);
  assert.equal(s.pays.length, 0);
  a.page.onUnload();
  s.toggles.dropList = false;
  const b = native(s, a.storage);
  await load(b);
  await until(() => b.pending()[0]?.orderId === s.orders[0].id);
  assert.equal(s.posts.length, 1);
  assert.equal(s.pays.length, 0);
  await b.page.payPendingOrder(payEvent(s.orders[0].id));
  assert.equal(s.pays.length, 1);
  assert.equal(b.pending().length, 0);
});

test('F05 [示例] 创建请求未落单，恢复只允许同请求原参数重试，不自动付款', async () => {
  const s = fixture(), a = native(s);
  await load(a);
  s.toggles.create = 'drop-before';
  await buy(a);
  assert.equal(s.orders.length, 0);
  const original = a.pending()[0];
  a.page.onUnload();
  s.toggles.dropList = false;
  const b = native(s, a.storage);
  await load(b);
  assert.equal(s.posts.length, 1);
  assert.equal(b.page.data.canRetryPending, true);
  await b.page.retryPendingOrder();
  assert.equal(s.posts.length, 2);
  assert.equal(s.posts[1].requestId, original.requestId);
  assert.deepEqual(s.posts[1].items, original.body.items);
  assert.equal(s.orders.length, 1);
  assert.equal(s.pays.length, 0);
  assert.equal(b.pending()[0].orderId, s.orders[0].id);
});

test('F05 [示例] 已模拟付款却丢回包，强退重开读取终态才释放；不重复付款或重建', async () => {
  const s = fixture(), a = native(s);
  await load(a);
  s.toggles.pay = 'drop-after';
  await buy(a);
  assert.equal(a.pending()[0].orderId, s.orders[0].id);
  assert.equal(a.page.data.cart.length, 1); // pending payment response is unknown: original bag must survive
  a.page.onUnload();
  s.toggles.dropList = false;
  const b = native(s, a.storage);
  await load(b);
  await until(() => b.pending().length === 0);
  assert.equal(s.posts.length, 1);
  assert.equal(s.pays.length, 1);
  assert.equal(b.page.data.orders[0].status, 'paid');
});

test('F05 [示例] 持久记录保存失败，禁止任何创建或模拟付款请求', async () => {
  const s = fixture(), n = native(s, new Map(), { failPendingWrite: true });
  await load(n);
  await buy(n);
  assert.equal(s.posts.length, 0);
  assert.equal(s.pays.length, 0);
  assert.equal(n.page.data.busy, false);
});

test('F05 [示例] 未决意图门店隔离，切店不清旧请求，另店仅创建自己的请求', async () => {
  const s = fixture(), n = native(s);
  await load(n);
  s.toggles.create = 'drop-before';
  await buy(n);
  const original = n.pending()[0];
  s.toggles.dropList = false;
  n.page.setShop(1);
  await until(() => !n.page.data.loading && n.page.data.currentStore.id === 'wanxiu');
  await buy(n);
  assert.equal(s.posts[1].storeId, 'wanxiu');
  assert.notEqual(s.posts[1].requestId, original.requestId);
  assert.equal(n.pending().length, 1);
  assert.equal(n.pending()[0].requestId, original.requestId);
  n.page.setShop(0);
  await until(() => !n.page.data.loading && n.page.data.currentStore.id === 'longxu');
  assert.equal(n.page.data.canRetryPending, true);
});

test('F05 [示例] 退后台时创建已提交但旧回包未到，回到页面仅核实原单，不自动续付', async () => {
  const s = fixture(), n = native(s);
  await load(n);
  s.toggles.create = 'hold';
  add(n);
  n.page.order();
  await until(() => s.held.length === 1);
  n.page.onHide();
  await n.page.onShow();
  await until(() => n.pending()[0]?.orderId === s.orders[0].id);
  s.held.shift()();
  await tick();
  assert.equal(s.pays.length, 0);
  assert.equal(s.posts.length, 1);
  assert.equal(n.pending()[0].orderId, s.orders[0].id);
});

test('F05 [示例] 真实User归属只由本地替身me确认；过期/无token不降级，另一User不读取旧意图', async () => {
  const s = fixture(), storage = new Map();
  s.auth.set('test-token-a', 'example-user-a');
  s.auth.set('test-token-b', 'example-user-b');
  storage.set(SESSION, { token: 'test-token-a' });
  const a = native(s, storage);
  await load(a);
  s.toggles.create = 'drop-after';
  await buy(a);
  const old = a.pending()[0];
  assert.equal(old.scope, 'user:example-user-a');
  assert.equal(storage.get(AUTH_REQUIRED), true);
  s.auth.delete('test-token-a');
  s.toggles.dropList = false;
  a.page.onUnload();
  const expired = native(s, storage);
  await load(expired);
  assert.ok(expired.page.data.authNotice);
  expired.page.open({currentTarget:{dataset:{id:"beef-pho"}}});expired.page.add();
  assert.equal(expired.page.data.cart.length,0); // only public catalog remains editable by no one before reauthentication
  expired.page.order();
  await done(expired);
  assert.equal(s.posts.length, 1);
  expired.page.onUnload();
  storage.delete(SESSION);
  const noToken = native(s, storage);
  await load(noToken);
  assert.ok(noToken.page.data.authNotice);
  assert.equal(noToken.page.data.orders.length, 0);
  noToken.page.onUnload();
  storage.set(SESSION, { token: 'test-token-b' });
  const b = native(s, storage);
  await load(b);
  assert.equal(b.page.data.pendingNotice, '');
  assert.equal(b.page.data.orders.length, 0);
  await buy(b);
  assert.equal(s.posts[1].owner, 'user:example-user-b');
  assert.equal(b.pending()[0].requestId, old.requestId);
});

test('F05 [示例] 同账号另一设备读取原单；显式支付可恢复，未按菜品或金额盲目合并', async () => {
  const s = fixture({ demo:false }), sa = new Map(), sb = new Map();
  s.auth.set('test-device-a', 'example-one-user');
  s.auth.set('test-device-b', 'example-one-user');
  sa.set(SESSION, { token:'test-device-a' }); sb.set(SESSION, { token:'test-device-b' });
  const a = native(s, sa);
  await load(a);
  s.toggles.create = 'drop-after';
  await buy(a);
  s.toggles.dropList = false;
  const b = native(s, sb);
  await load(b);
  await until(() => b.page.data.orders.length === 1);
  assert.equal(s.pays.length, 0);
  await b.page.payPendingOrder(payEvent(s.orders[0].id));
  assert.equal(s.pays.length, 1);
  await a.page.loadCatalog();
  await until(() => a.pending().length === 0);
  assert.equal(s.orders.length, 1);
});

test('F05 [示例] 错门店响应不触发模拟付款，原意图仍可由自有列表核对', async () => {
  const s = fixture(), n = native(s);
  await load(n);
  s.toggles.create = 'wrong-store';
  await buy(n);
  assert.equal(s.pays.length, 0);
  assert.equal(s.posts.length, 1);
  assert.equal(n.pending()[0].storeId, 'longxu');
});

test('F05 [示例] 原有匿名离线演示只写本机；已知未决在线意图不降级成离线单', async () => {
  const s = fixture(), n = native(s);
  s.toggles.offline = true;
  await load(n);
  await buy(n);
  assert.equal(s.posts.length, 0);
  assert.equal(n.page.data.orders[0].isLocal, true);
  s.toggles.offline = false;
  await n.page.loadCatalog();
  s.toggles.create = 'drop-before';
  await buy(n);
  assert.equal(n.pending().length, 1);
  n.page.onUnload();
  s.toggles.offline = true;
  const b = native(s,n.storage);
  await load(b);
  assert.ok(b.page.data.pendingNotice);
  const count = (n.storage.get('hefen-demo-orders-v1') || []).length;
  await buy(b);
  assert.equal((n.storage.get('hefen-demo-orders-v1') || []).length, count);
});


test('F05 [示例] 回包迟到期间更换账号，不把旧单或旧模拟付款延续到新账号', async () => {
  const s = fixture({ demo:false }), storage = new Map();
  s.auth.set('test-user-a', 'example-old');
  s.auth.set('test-user-b', 'example-new');
  storage.set(SESSION, { token:'test-user-a' });
  const n = native(s, storage);
  await load(n);
  s.toggles.create = 'hold';
  add(n);
  n.page.order();
  await until(() => s.held.length === 1);
  n.page.onHide();
  storage.set(SESSION, { token:'test-user-b' });
  await n.page.onShow();
  await tick();
  s.held.shift()();
  await tick();
  assert.equal(s.pays.length, 0);
  assert.equal(n.page.data.orders.length, 0);
  assert.equal(n.page.data.cart.length, 0);
  assert.equal(n.page.data.pendingNotice, '');
  assert.equal(n.pending()[0].scope, 'user:example-old');
  await buy(n);
  assert.equal(s.posts[1].owner, 'user:example-new');
  assert.equal(n.pending()[0].scope, 'user:example-old');
});

test('F05 [示例] 已知订单暂查不到（例如恢复中）不清除已知ID，也不创建替代单', async () => {
  const s = fixture(), a = native(s);
  await load(a);
  s.toggles.create = 'drop-after';
  await buy(a);
  s.toggles.dropList = false;
  await a.page.loadCatalog();
  await until(() => a.pending()[0]?.orderId === s.orders[0].id);
  const prior = a.pending()[0];
  // Emulate a temporary unavailable server-side snapshot, not a real DB restore.
  s.orders.splice(0);
  a.page.onUnload();
  const b = native(s, a.storage);
  await load(b);
  assert.equal(b.pending()[0].orderId, prior.orderId);
  assert.equal(b.page.data.canRetryPending, false);
  await b.page.retryPendingOrder();
  await buy(b);
  assert.equal(s.posts.length, 1);
  assert.equal(s.pays.length, 0);
  assert.equal(b.pending()[0].requestId, prior.requestId);
});

test('F05 [示例] 服务端要求认证且本机无会话时不尝试匿名POST；仍不接真实登录', async () => {
  const s = fixture({ demo:false }), n = native(s);
  await load(n);
  await until(() => Boolean(n.page.data.authNotice));
  assert.equal(n.storage.get(AUTH_REQUIRED), true);
  n.page.open({currentTarget:{dataset:{id:'beef-pho'}}});n.page.add();n.page.order();await done(n);
  assert.equal(n.page.data.cart.length,0); // server requires login: public browse only
  assert.equal(s.posts.length, 0);
  assert.equal(s.pays.length, 0);
});

import { once } from 'node:events';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS,TEST_DEMO_ENV } from './demo-fixtures.mjs';
const later=ms=>new Promise(r=>setTimeout(r,ms));
async function waitLive(pred) {
  for(let i=0;i<1000;i++){ if(pred()) return; await later(5); }
  assert.ok(pred(),'本地服务原生页面业务超时');
}
for (const backend of ['json','sqlite']) for (const signed of [false,true]) {
  test('F05 原生入口 → '+backend+' HTTP：'+(signed?'示例绑定内部用户':'演示匿名')+' 创建真实示例单、丢应答、重开只读、手动模拟付款及流水守恒',async t=>{
    const server=createDemoServer({db:null,storageBackend:backend,...(backend==='sqlite'?{sqlitePath:':memory:'}:{}),
      now:()=>new Date('2026-12-30T04:00:00Z'),env:{...TEST_DEMO_ENV,DEMO_MODE:'1',WECHAT_MOCK:'1'}});
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const origin='http://127.0.0.1:'+server.address().port;
    const calls=[]; let suspend=false,loseOnce=true,store=new Map(),holdNextMe=false,releaseMe;
    const http=async(path,method='GET',body,header={})=>{
      const res=await fetch(origin+path,{method,headers:{'content-type':'application/json',...header},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});return {statusCode:res.status,data:await res.json()};
    };
    const hq=await http('/api/auth/hq/login','POST',{username:DEMO_CREDENTIALS.hq.user,password:DEMO_CREDENTIALS.hq.pass});
    assert.equal(hq.statusCode,200);
    if(signed){
      const login=await http('/api/auth/wechat/login','POST',{code:'test-native-original-intent'});
      assert.equal(login.statusCode,200);assert.equal(login.data.simulated,true);
      store.set(SESSION,{token:login.data.token});
    }
    const svc={dispatch(req){
      const url=new URL(req.url);calls.push({path:url.pathname,method:req.method});
      if(holdNextMe && url.pathname==='/api/auth/me'){
        holdNextMe=false;releaseMe=()=>http(url.pathname+url.search,req.method,req.data,req.header).then(req.success,req.fail);
        return;
      }
      if(suspend && req.method==='GET' && url.pathname==='/api/orders') { queueMicrotask(()=>req.fail(Error('示例断网'))); return; }
      http(url.pathname+url.search,req.method,req.data,req.header).then(r=>{
        if(req.method==='POST' && url.pathname==='/api/orders' && loseOnce && [200,201].includes(r.statusCode)){
          loseOnce=false;suspend=true;req.fail(Error('已受理，回包丢失'));return;
        }
        req.success(r);
      },req.fail);
    }};
    const a=native(svc,store);await a.page.onLoad();await a.page.refreshOrders();
    add(a);a.page.order();await waitLive(()=>!a.page.data.busy);assert.equal(loseOnce,false);
    const requestId=a.pending()[0].requestId;assert.equal(a.page.data.cart.length,1);
    a.page.onUnload();suspend=false;
    const b=native(svc,store);await b.page.onLoad();await b.page.refreshOrders();
    assert.equal(b.pending()[0].requestId,requestId);assert.ok(b.pending()[0].orderId);
    assert.equal(b.page.data.cart.length,1);assert.equal(b.page.data.orders[0].status,'pending_payment');
    assert.equal(calls.filter(c=>c.method==='POST').length,1);
    const id=b.pending()[0].orderId;
    if(signed){
      b.page.onHide();holdNextMe=true;
      const revalidation=b.page.onShow();await waitLive(()=>typeof releaseMe==='function');
      assert.equal(b.page.data.busy,false);assert.equal(b.page.data.authChecking,true);
      assert.equal(b.page.data.pendingNotice,''); // hidden page reset presentation; durable lock still applies
      const frozen=copy(b.page.data.cart);
      b.page.quantity({currentTarget:{dataset:{key:frozen[0].key,by:1}}});
      b.page.open({currentTarget:{dataset:{id:'beef-pho'}}});b.page.add();
      b.page.onNoteInput({detail:{value:'ignored'}});b.page.order();
      assert.deepEqual(b.page.data.cart,frozen);assert.equal(b.page.data.note,'');
      assert.equal(calls.filter(c=>c.method==='POST').length,1);
      await releaseMe();await revalidation;await b.page.refreshOrders();
      assert.equal(b.page.data.authChecking,false);assert.ok(b.pending()[0].orderId);
    }
    await b.page.payPendingOrder(payEvent(id));
    assert.equal(b.pending().length,0);assert.equal(b.page.data.cart.length,0);
    assert.equal(calls.filter(c=>c.method==='POST' && c.path==='/api/orders/'+id+'/pay').length,1);
    const own=await b.page.refreshOrders();assert.equal(own.length,1);assert.equal(own[0].status,'paid');
    const ledger=await http('/api/hq?date=2026-12-30','GET',undefined,{authorization:'Bearer '+hq.data.token});
    assert.equal(ledger.statusCode,200);
    const sales=ledger.data.ledger.filter(l=>l.type==='sale' && l.orderId===id);
    assert.equal(sales.length,1);assert.equal(sales[0].amountFen,own[0].totalFen);
    b.page.onUnload();
  });
}

for (const kind of ['duplicate-request','duplicate-order-id','unmarked','wrong-user','wrong-channel','wrong-price','wrong-options','false-terminal']) {
  test('F05 原单证明不充分保持购物袋、编号，不另开单/续付：'+kind,async ()=>{
    const svc=fixture(), page=native(svc); await load(page);
    svc.toggles.create='drop-after';await buy(page);
    const first=page.pending()[0], order=svc.orders[0];
    svc.toggles.dropList=false;
    if (kind==='duplicate-request') svc.orders.push({...copy(order),id:'other-valid-id',storeId:'wanxiu'});
    if (kind==='duplicate-order-id') svc.orders.push({...copy(order),requestId:'other-request-id',storeId:'wanxiu'});
    if (kind==='unmarked') delete order.demoAnonymous;
    if (kind==='wrong-user') order.customerUserId='another-example-user';
    if (kind==='wrong-channel') order.channel='pos';
    if (kind==='wrong-price') { order.totalFen++;order.items[0].unitFen++;order.items[0].totalFen++; }
    if (kind==='wrong-options') order.items[0].toppingIds=['egg'];
    if (kind==='false-terminal') order.status='paid';
    await page.page.refreshOrders();
    await page.page.payPendingOrder(payEvent(order.id));
    await page.page.retryPendingOrder();
    page.page.order();await done(page);
    assert.equal(page.pending()[0].requestId,first.requestId);assert.equal(page.page.data.cart.length,1);
    assert.equal(svc.posts.length,1);assert.equal(svc.pays.length,0);
  });
}

test('F05 本机身份键缺失但原意图仍在时不另建匿名身份/不新开单',async ()=>{
 const svc=fixture(),a=native(svc);await load(a);
 svc.toggles.create='drop-before';await buy(a);
 const old=a.pending()[0];a.page.onUnload();a.storage.delete('hefen-client-v1');
 const b=native(svc,a.storage);await load(b);assert.ok(b.page.data.authNotice);
 assert.equal(a.storage.has('hefen-client-v1'),false);assert.equal(b.pending()[0].requestId,old.requestId);
 b.page.order();assert.equal(svc.posts.length,1);
});
test('F05 本机存储静默丢失原意图写入，不能发出创建请求',async ()=>{
 const svc=fixture(),storage=new Map(),a=native(svc,storage);await load(a);
 const put=storage.set.bind(storage);storage.set=(k,v)=>k.startsWith(PENDING)?storage:put(k,v);
 await buy(a);assert.equal(svc.posts.length,0);assert.equal(svc.pays.length,0);assert.equal(a.page.data.cart.length,1);
});
test('F05 页面隐藏后原请求迟到，旧 finally 不再绘制隐藏页或改新页状态',async ()=>{
 const svc=fixture(),a=native(svc);await load(a);svc.toggles.create='hold';
 add(a);a.page.order();await until(()=>svc.held.length===1);
 a.page.onHide();const previous=a.page.setData.bind(a.page);let writes=0;
 a.page.setData=p=>{writes++;previous(p);};
 svc.held.shift()();await tick();await tick();
 assert.equal(writes,0);assert.equal(a.pending().length,1);assert.equal(svc.pays.length,0);
 await a.page.onShow();await until(()=>a.pending()[0]?.orderId===svc.orders[0].id);
 assert.equal(svc.pays.length,0);assert.equal(svc.posts.length,1);
});
test('F05 两设备同账号：B付款A原单时，不清B当前规格完全相同但未提交的购物袋',async ()=>{
 const s=fixture({demo:false});s.auth.set('first-session','account-example');s.auth.set('second-session','account-example');
 const a=native(s,new Map([[SESSION,{token:'first-session'}]]));await load(a);s.toggles.create='drop-after';await buy(a);
 s.toggles.dropList=false;const b=native(s,new Map([[SESSION,{token:'second-session'}]]));await load(b);
 add(b);const before=copy(b.page.data.cart);const id=s.orders[0].id;await b.page.payPendingOrder(payEvent(id));
 assert.equal(s.orders[0].status,'paid');assert.equal(s.posts.length,1);assert.equal(s.pays.length,1);
 assert.deepEqual(b.page.data.cart,before);assert.equal(b.pending().length,0);
});
test('F05 暂时无法验证身份：隐藏未提交草稿，重证原顾客/门店才复原；真正撤销/换人不复原',async ()=>{
 const s=fixture({demo:false});s.auth.set('session-a','example-a');s.auth.set('session-b','example-b');
 const storage=new Map([[SESSION,{token:'session-a'}]]), n=native(s,storage);await load(n);add(n);
 n.page.onNoteInput({detail:{value:'[示例] 原本人的备注'}});n.page.chooseDiningType({currentTarget:{dataset:{type:'dine_in'}}});
 n.page.onTableNoInput({detail:{value:'[示例]八号桌'}});const before=copy(n.page.data.cart);
 s.toggles.dropMe=true;await n.page.loadCatalog();assert.equal(n.page.data.cart.length,0);assert.equal(n.page.data.note,'');
 assert.ok(n.page.data.authNotice);
 n.page.open({currentTarget:{dataset:{id:'beef-pho'}}});n.page.add();n.page.onNoteInput({detail:{value:'不得覆盖'}});n.page.order();
 assert.equal(n.page.data.cart.length,0);assert.equal(n.page.data.note,'');assert.equal(s.posts.length,0);
 s.toggles.dropMe=false;n.page.setShop(1);await until(()=>!n.page.data.loading);assert.equal(n.page.data.cart.length,0);
 n.page.setShop(0);await until(()=>!n.page.data.loading);assert.deepEqual(n.page.data.cart,before);
 assert.equal(n.page.data.note,'[示例] 原本人的备注');assert.equal(n.page.data.tableNo,'[示例]八号桌');
 s.toggles.dropMe=true;await n.page.loadCatalog();s.toggles.dropMe=false;s.auth.delete('session-a');
 await n.page.loadCatalog();assert.ok(n.page.data.authNotice);storage.set(SESSION,{token:'session-b'});
 await n.page.loadCatalog();assert.equal(n.page.data.cart.length,0);assert.equal(n.page.data.note,'');assert.equal(s.posts.length,0);
});
test('F05 手动模拟付款失败、查单挂起后退出重进：迟到的失败不弹窗或改写当前页',async ()=>{
 const svc=fixture(),a=native(svc);await load(a);
 svc.toggles.create='drop-after';await buy(a);svc.toggles.dropList=false;await a.page.refreshOrders();
 const original=svc.dispatch, id=svc.orders[0].id;let failed=false,release;
 svc.dispatch=req=>{
   const p=new URL(req.url).pathname;
   if(req.method==='POST' && p.endsWith('/pay')) {failed=true;return queueMicrotask(()=>req.success({statusCode:503,data:{error:'[示例]失败中'}}));}
   if(failed && !release && p==='/api/orders' && req.method==='GET'){release=()=>original(req);return;}
   return original(req);
 };
 const old=a.page.payPendingOrder(payEvent(id));await until(()=>Boolean(release));a.page.onHide();
 await a.page.onShow();await a.page.refreshOrders();const before=a.notices.length;const data=copy(a.page.data);
 release();await old;assert.equal(a.notices.length,before);assert.deepEqual(a.page.data,data);
 assert.equal(svc.pays.length,0);assert.equal(svc.posts.length,1);assert.equal(a.pending()[0].orderId,id);
});
test('F05 小程序冻结原单：数量/就餐/备注/桌号的WXML禁用状态与事件回显一致',async ()=>{
 const w=readFileSync(new URL('../miniprogram/pages/home/index.wxml',import.meta.url),'utf8');
 for (const tag of w.match(/<(?:button|input)\b[^>]*>/g)) {
   if(/bind(?:tap|input)="(?:quantity|chooseDiningType|onTableNoInput|onNoteInput|add|size|toggleExtra)"/.test(tag))
     assert.match(tag,/disabled="\{\{[^}]*busy[^}]*pendingNotice[^}]*basketBound[^}]*authChecking/);
 }
 const s=fixture(),a=native(s);await load(a);add(a);
 a.page.chooseDiningType({currentTarget:{dataset:{type:'dine_in'}}});
 a.page.onTableNoInput({detail:{value:'TEST8'}});a.page.onNoteInput({detail:{value:'[示例]原备注'}});
 s.toggles.create='hold';a.page.order();await until(()=>s.held.length===1);
 for (const mode of ['busy','pending']) {
   if(mode==='pending'){a.page.onHide();await a.page.onShow();await a.page.refreshOrders();assert.ok(a.page.data.pendingNotice);}
   assert.equal(a.page.onTableNoInput({detail:{value:'other'}}),'TEST8');
   assert.equal(a.page.onNoteInput({detail:{value:'changed'}}),'[示例]原备注');
   a.page.chooseDiningType({currentTarget:{dataset:{type:'pickup'}}});
   a.page.quantity({currentTarget:{dataset:{by:1,key:a.page.data.cart[0].key}}});
   assert.equal(a.page.data.diningType,'dine_in');assert.equal(a.page.data.cart[0].qty,1);
 }
 s.held.shift()();await tick();assert.equal(s.pays.length,0);
});

import { MAX_PRICE_FEN,MAX_ORDER_TOTAL_FEN } from '../server/catalog.mjs';
for(const mode of ['zero','over-limit']) {
 test('F05 合法菜单的'+mode+'购物袋不锁死：正常事件可编辑、无原意图/下单请求',async ()=>{
   const s=fixture(), a=native(s);
   const p=copy(products[0]);p.priceFen=mode==='zero'?0:MAX_PRICE_FEN;
   if(mode==='over-limit'){
      p.sizes[0].priceFen=MAX_PRICE_FEN;
      p.toppings=Array.from({length:4},(_,i)=>({id:'side-'+i,name:'[示例]配菜'+i,priceFen:MAX_PRICE_FEN}));
   }
   s.toggles.catalogProducts=[p];await load(a);
   a.page.open({currentTarget:{dataset:{id:p.id}}});
   if(mode==='over-limit') for (let i=0;i<4;i++) a.page.toggleExtra({currentTarget:{dataset:{id:'side-'+i}}});
   a.page.add();
   const key=a.page.data.cart[0].key;
   if(mode==='over-limit') for(let i=1;i<20;i++) a.page.quantity({currentTarget:{dataset:{key,by:1}}});
   assert.equal(mode==='zero'?a.page.data.totalFen===0:a.page.data.totalFen>MAX_ORDER_TOTAL_FEN,true);
   a.page.order();await done(a);assert.equal(a.pending().length,0);assert.equal(s.posts.length,0);
   assert.ok(a.notices.some(n=>n.includes('金额')));assert.equal(a.page.data.busy,false);
   const oldQty=a.page.data.cart[0].qty;a.page.quantity({currentTarget:{dataset:{key,by:-1}}});
   assert.equal(a.page.data.cart[0]?.qty??0,oldQty-1);
 });
}
test('F05 已核实的已取消原单准确显示已取消，不误标处理中或再次付款',async ()=>{
 const s=fixture(),a=native(s);await load(a);s.toggles.create='drop-after';await buy(a);
 s.orders[0].status='cancelled';s.toggles.dropList=false;await a.page.refreshOrders();
 assert.equal(a.page.data.orders[0].statusLabel,'已取消');assert.equal(a.page.data.orders[0].canPay,false);
 assert.equal(a.pending().length,0);assert.equal(s.pays.length,0);
});
test('F05 合法零价赠品加有价商品总额为正，仍可按原目录下单，不把赠品当非法价',async ()=>{
 const s=fixture(),a=native(s);const gift={...copy(products[0]),id:'example-gift',priceFen:0};
 s.toggles.catalogProducts=[products[0],gift];await load(a);add(a);
 a.page.open({currentTarget:{dataset:{id:gift.id}}});a.page.add();a.page.order();await done(a);
 assert.equal(s.orders.length,1);assert.equal(s.orders[0].totalFen,1800);assert.equal(s.orders[0].items[1].totalFen,0);
 assert.equal(s.pays.length,1);assert.equal(a.pending().length,0);
});
test('F05 已核实原单但遗留绑定篮子不一致：不能把旧篮直接重发，只能明确清空后另开',async ()=>{
 const s=fixture(),a=native(s);await load(a);s.toggles.create='drop-after';await buy(a);
 const previousId=s.orders[0].id;s.toggles.dropList=false;await a.page.refreshOrders();
 // Prior-page local editor state carried by an interrupted old client. The
 // server processes the original payment normally; no API truth is fabricated.
 a.page.setData({note:'[示例]旧客户端遗留的备注'});await a.page.payPendingOrder(payEvent(previousId));
 assert.equal(s.orders[0].status,'paid');assert.equal(a.pending().length,0);
 assert.equal(a.page.data.closedDraft,true);assert.equal(a.page.data.cart.length,1);
 a.page.onNoteInput({detail:{value:'尝试修改'}});a.page.order();assert.equal(s.posts.length,1);
 assert.equal(a.page.data.note,'[示例]旧客户端遗留的备注');
 a.page.discardClosedBag();assert.equal(a.page.data.cart.length,0);assert.equal(a.page.data.closedDraft,false);
 await buy(a);assert.equal(s.orders.length,2);assert.notEqual(s.orders[1].id,previousId);
});
