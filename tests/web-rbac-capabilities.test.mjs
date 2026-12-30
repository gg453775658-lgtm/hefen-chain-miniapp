import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';
import { hashPassword } from '../server/auth.mjs';
import { TEST_DEMO_ENV } from './demo-fixtures.mjs';

// [示例] real loopback HTTP/auth and actual browser script executed in a minimal
// DOM harness, not a real-device or production acceptance test.
const source = name => readFileSync(new URL('../web/' + name + '.js', import.meta.url), 'utf8');
const storage = () => {
  const m = new Map();
  return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
};
const credentials = [
  ['manager', 'store_manager', 'longxu'], ['manager2', 'store_manager', 'wanxiu'],
  ['cashier', 'store_cashier', 'longxu'], ['kitchen', 'store_kitchen', 'longxu'],
  ['admin', 'hq_admin'], ['finance', 'hq_finance'], ['supply', 'hq_supply'],
  ['security', 'hq_security'], ['combo', 'hq_admin', null, 'hq_supply'],
].map(([name, role, storeId, extra]) => {
  const password = 'Example#' + crypto.randomUUID();
  return { name, password, role, storeId, extra, record: {
    id: 'test-' + name, username: 'example-' + name,
    passwordHash: hashPassword(password),
    ...(storeId ? { roleScopes: [{ role, storeId }] } : { roles: [role, ...(extra ? [extra] : [])] }),
  } };
});
const cred = name => credentials.find(x => x.name === name);
const waitFor = async f => {
  for (let i = 0; i < 160; i++) {
    if (f()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(f(), '等待本地界面状态超时');
};
async function fixture(t) {
  const server = createDemoServer({
    db: null, now: () => new Date('2026-12-30T04:00:00Z'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(credentials.map(x => x.record)) },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const http = async (path, body, token) => {
    const res = await fetch(origin + path, {
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: 'Bearer ' + token } : {}) }
    });
    return { status: res.status, data: await res.json() };
  };
  const seedLogin = async name => {
    const c = cred(name);
    const res = await http('/api/auth/' + (c.storeId ? 'store' : 'hq') + '/login', {
      username: c.record.username, password: c.password, ...(c.storeId ? { storeId: c.storeId } : {})
    });
    assert.equal(res.status, 200);
    return res.data.token;
  };
  const manager = await seedLogin('manager');
  const order = await http('/api/orders', { storeId: 'longxu', channel: 'pos', clientId: 'example-f03-client', requestId:'example-f03-order', items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }]}, manager);
  assert.equal(order.status, 200);
  assert.equal((await http('/api/orders/' + order.data.id + '/pay', {}, manager)).status, 200);
  const purchase = await http('/api/procurement', { requestId:'example-f03-purchase', items: [{ productId: 'rice-pho', qty: 1 }] }, manager);
  assert.equal(purchase.status, 200);
  return { origin, server, order: order.data, purchase: purchase.data, http, managerToken: manager };
}
async function portal(origin, type, override, { cachedSession, beforeFetch } = {}) {
  const screen = { innerHTML: '' };
  const message = { textContent: '' };
  const sessionBar = { innerHTML: '' };
  const handlers = {};
  const calls = [];
  const sessionStorage = storage();
  const key = type === 'hq' ? 'hfHqSession' : 'hfStoreSession';
  if (cachedSession) sessionStorage.setItem(key, JSON.stringify(cachedSession));
  const ctx = vm.createContext({
    document: {
      querySelector: q => q === '#screen' ? screen : q === '#session-bar' ? sessionBar : message,
      querySelectorAll: () => [],
      addEventListener: (k, f) => (handlers[k] ??= []).push(f),
    },
    localStorage: storage(), sessionStorage, crypto, Intl, console,
    confirm: () => true, prompt: () => '[示例]操作说明',
    FormData: class {
      constructor(form) { this.data = form._fields || {} }
      get(k) { return this.data[k] ?? null }
      getAll(k) { return Array.isArray(this.data[k]) ? this.data[k] : this.data[k] === undefined ? [] : [this.data[k]] }
      has(k) { return Object.hasOwn(this.data,k) }
      entries() { return Object.entries(this.data)[Symbol.iterator]() }
    },
    fetch: async (path, init = {}) => {
      calls.push({ path, method: init.method, auth: init.headers?.Authorization });
      if (beforeFetch) await beforeFetch(path, init);
      const res = await fetch(origin + path, init);
      return override ? override(path, res, init) : res;
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(source('common'), ctx);
  vm.runInContext(source(type), ctx);
  await waitFor(() => screen.innerHTML.includes(cachedSession ? '正在核验权限' : type === 'hq' ? '总部运营登录' : '门店工作台登录'));
  const login = name => {
    const c = cred(name);
    return handlers.submit[0]({ preventDefault(){}, target: { id: type + '-login', matches: () => false, _fields: {
      username: c.record.username, password: c.password, ...(c.storeId ? {storeId:c.storeId} : {})
    } } });
  };
  const click = attrs => handlers.click[0]({target:{closest:()=>({ type:'button',dataset:{},...attrs })}});
  return { screen, message, sessionBar, calls, sessionStorage, key, login, click,
    submit: target=>handlers.submit[0]({preventDefault(){},target}),
    get me() { return JSON.parse(sessionStorage.getItem(key) || 'null') } };
}

test('F506A-03 收银员/后厨/店长经真实 me 分权加载：没有采购权时不请求采购，岗位动作与本店数据正常', async t => {
  const { origin, order } = await fixture(t);
  for (const role of ['cashier','kitchen','manager']) {
    const env = await portal(origin, 'store');
    await env.login(role);
    assert.ok(env.me?.authenticated);
    assert.equal(env.me.storeId, 'longxu');
    assert.match(env.screen.innerHTML, /后厨订单 · 本店接单/);
    assert.ok(env.screen.innerHTML.includes(order.number), role + ' 应显示本店示例订单');
    const html=env.screen.innerHTML;
    const purchase=env.calls.some(x => x.path === '/api/procurement');
    assert.equal(purchase, role === 'manager');
    assert.equal(html.includes('工厂采购商城'), role === 'manager');
    assert.equal(html.includes('id="pos"'), role !== 'kitchen');
    assert.equal(html.includes('data-refund='), role !== 'kitchen');
    assert.equal(html.includes('data-status="preparing"'), role !== 'cashier');
    assert.equal(html.includes('data-store-open='), role === 'manager');
    assert.equal(html.includes('data-soldout-product='), role !== 'cashier');
    await env.click({id:'logout-btn'});
    assert.equal(env.me, null);
  }
});

test('F506A-03 总部实际分权：管理员不显示资金按钮、财务不审批、供应不退款、安保不加载供应与订单；首页仍门店卡', async t => {
  const { origin } = await fixture(t);
  for (const role of ['admin','finance','supply','security']) {
    const env=await portal(origin,'hq');
    await env.login(role);
    assert.ok(env.me?.authenticated);
    const html=env.screen.innerHTML;
    assert.match(html,/data-module="overview"/);
    assert.match(html,/data-store-detail=/);
    assert.equal(html.includes('id="settle"'),role==='finance');
    assert.equal(html.includes('data-supply="approve"'),role==='supply');
    assert.equal(env.calls.some(x=>x.path==='/api/supply/overview'),role!=='security');
    assert.equal(html.includes('data-nav="orders"'),role==='admin'||role==='finance');
    assert.equal(html.includes('data-nav="reports"'),role!=='security');
    if (role==='admin'||role==='finance') {
      await env.click({dataset:{nav:'orders'}});
      assert.equal(env.screen.innerHTML.includes('data-refund='),role==='finance');
    }
    if(role==='security'){
      const n=env.calls.length;
      await env.click({dataset:{nav:'purchase'}});
      assert.equal(env.calls.length,n);
    }
    await env.click({id:'logout-btn'});
    assert.equal(env.me,null);
  }
});

test('F506A-03 真实权限收窄后 me 刷新剔除审批控制并保留可读页面', async t => {
  const { origin,server }=await fixture(t);
  const env=await portal(origin,'hq');
  await env.login('combo');
  assert.match(env.screen.innerHTML,/data-supply="approve"/);
  server.auth.revokeUserRole(cred('combo').record.id,{ role:'hq_supply' });
  await env.click({dataset:{nav:'purchase'}});
  assert.ok(env.me?.authenticated);
  assert.ok(!env.me.permissions.includes('procurement:approve'));
  assert.doesNotMatch(env.screen.innerHTML,/data-supply="approve"/);
});

test('F506A-03 已返回但前端延迟的旧门店订单与旧 me 不覆盖退出后新店会话', async t => {
  const { origin }=await fixture(t);
  for (const delayedPath of ['/api/orders?storeId=longxu','/api/auth/me']) {
    let reached, release;
    const hit=new Promise(r=>{reached=r;});
    const hold=new Promise(r=>{release=r;});
    let delayed=false;
    const env=await portal(origin,'store',async (path,res)=>{
      if(!delayed&&path===delayedPath){
        delayed=true; reached(); await hold;
      }
      return res;
    });
    const oldLogin=env.login('manager');
    t.after(release);
    await waitFor(()=>delayed);
    await hit;
    await env.click({id:'logout-btn'});
    assert.equal(env.me,null);
    assert.match(env.screen.innerHTML,/门店工作台登录/);
    await env.login('manager2');
    assert.equal(env.me.storeId,'wanxiu');
    const newHtml=env.screen.innerHTML;
    const newMessage=env.message.textContent;
    release(); await oldLogin;
    assert.equal(env.me.storeId,'wanxiu');
    assert.equal(env.screen.innerHTML,newHtml);
    assert.equal(env.message.textContent,newMessage);
  }
});

test('F506A-03 旧总部数据延迟返回不覆盖退出后低权限账号画面', async t=>{
  const { origin }=await fixture(t);
  let reached,release;
  const hit=new Promise(r=>{reached=r;});
  const hold=new Promise(r=>{release=r;});
  let delayed=false;
  const env=await portal(origin,'hq',async(path,res)=>{
    if(!delayed&&path.startsWith('/api/hq?')){
      delayed=true; reached(); await hold;
    }
    return res;
  });
  const oldLogin=env.login('finance');
  t.after(release);
  await waitFor(()=>delayed);
  await hit;
  await env.click({id:'logout-btn'});
  assert.equal(env.me,null);
  await env.login('security');
  const nextHtml=env.screen.innerHTML;
  assert.ok(!nextHtml.includes('id="settle"'));
  release(); await oldLogin;
  assert.equal(env.me.userId,cred('security').record.id);
  assert.equal(env.screen.innerHTML,nextHtml);
});


test('F506A-03 退出时旧 POS 已提交但响应在途，不会在新会话继续付款', async t=>{
  const { origin }=await fixture(t);
  let release;
  const hold=new Promise(r=>{release=r;});
  t.after(release);
  let delayed=false;
  const env=await portal(origin,'store',async(path,res,init)=>{
    if(!delayed&&path==='/api/orders'&&init.method==='POST'){
      delayed=true; await hold;
    }
    return res;
  });
  await env.login('manager');
  await env.submit({ matches: s=>s==='.add', dataset:{id:'beef-pho'}, _fields:{size:'regular',qty:'1'} });
  assert.match(env.screen.innerHTML,/id="checkout"/);
  const pending=env.submit({id:'checkout',matches:()=>false,_fields:{diningType:'pickup',note:'[示例]在途下单'}});
  await waitFor(()=>delayed);
  await env.click({id:'logout-btn'});
  await env.login('manager2');
  const newHtml=env.screen.innerHTML;
  release(); await pending;
  assert.equal(env.me.storeId,'wanxiu');
  assert.equal(env.screen.innerHTML,newHtml);
  assert.ok(!env.calls.some(c=>c.method==='POST'&&/\/api\/orders\/[^/]+\/pay$/.test(c.path)), '已离开的会话不得触发后续模拟付款');
});

const addBeef = env => env.submit({ matches: s => s === '.add', dataset: { id: 'beef-pho' }, _fields: { size:'regular', qty:'1' } });
const checkout = env => env.submit({ id:'checkout', matches:()=>false, _fields:{ diningType:'pickup', note:'[示例]回环验收' } });
const checkoutForm = html => html.match(/<form id="checkout"[\s\S]*?<\/form>/)?.[0];
const privateLoad = path => /^\/api\/(?:catalog|orders|procurement|hq(?:[/?]|$)|supply)(?:[/?]|$)?/.test(path);

for (const code of ['STORE_CLOSED','PRODUCT_SOLD_OUT','INSUFFICIENT_STOCK']) {
  test('F506A-03-R2 真实 ' + code + ' 拒绝自动重查门店菜单、保留购物袋及原提示', async t => {
    const { origin, http, managerToken } = await fixture(t);
    let rejection;
    const env = await portal(origin, 'store', async (path,res,init)=>{
      if(path==='/api/orders' && init.method==='POST' && res.status===409) rejection=await res.clone().json();
      return res;
    });
    await env.login('manager');
    await addBeef(env);
    assert.match(checkoutForm(env.screen.innerHTML), /type="submit"/);
    assert.doesNotMatch(checkoutForm(env.screen.innerHTML), /type="submit" class="primary" disabled/);
    if(code==='STORE_CLOSED'){
      assert.equal((await http('/api/store/status',{storeId:'longxu',isOpen:false},managerToken)).status,200);
    } else if(code==='PRODUCT_SOLD_OUT') {
      assert.equal((await http('/api/store/sold-out',{storeId:'longxu',productId:'beef-pho',soldOut:true},managerToken)).status,200);
    } else {
      const cat=await http('/api/catalog?storeId=longxu',undefined,managerToken);
      const count=Math.floor(cat.data.stockGrams/200);
      assert.ok(count>=1&&count<=20,'示例仓库尚有可预占的河粉');
      const reserved=await http('/api/orders',{
        storeId:'longxu',channel:'pos',clientId:'example-f03-r2-stock-client',
        requestId:'example-f03-r2-stock-reserve',items:[{productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:count}]
      },managerToken);
      assert.equal(reserved.status,200);
      assert.equal(reserved.data.status,'pending_payment');
    }
    const before=(await http('/api/orders?storeId=longxu',undefined,managerToken)).data.orders.length;
    const n=env.calls.length;
    await checkout(env);
    assert.equal(rejection?.code,code,'必须是服务端真实业务拒绝，而非伪造返回');
    assert.equal(env.message.textContent,rejection.error);
    const calls=env.calls.slice(n);
    assert.equal(calls.filter(x=>x.path==='/api/orders'&&x.method==='POST').length,1);
    assert.ok(calls.some(x=>x.path==='/api/catalog?storeId=longxu'), '拒绝后当前门店必须重新拉菜单');
    assert.ok(!calls.some(x=>x.method==='POST'&&/\/pay$/.test(x.path)));
    assert.equal((await http('/api/orders?storeId=longxu',undefined,managerToken)).data.orders.length,before,'拒绝未生成或重复订单');
    const form=checkoutForm(env.screen.innerHTML);
    assert.ok(form,'购物袋应保留而不是自动清空');
    assert.match(form,/type="submit" class="primary" disabled/);
    if(code==='STORE_CLOSED') assert.match(env.screen.innerHTML,/当前门店已打烊，暂不可下单/);
    else assert.match(env.screen.innerHTML,/cart-line-blocked/);
    if(code!=='INSUFFICIENT_STOCK'){
      const restore=code==='STORE_CLOSED'
        ? await http('/api/store/status',{storeId:'longxu',isOpen:true},managerToken)
        : await http('/api/store/sold-out',{storeId:'longxu',productId:'beef-pho',soldOut:false},managerToken);
      assert.equal(restore.status,200);
      await env.click({dataset:{minus:'0'}});
      await addBeef(env);
      await checkout(env);
      assert.match(env.message.textContent,/线下模拟收银已完成/);
      assert.equal((await http('/api/orders?storeId=longxu',undefined,managerToken)).data.orders.length,before+1);
    }
  });
}

function assertWaiting(env, previousName) {
  assert.match(env.sessionBar.innerHTML,/正在核验权限/);
  assert.match(env.sessionBar.innerHTML,/<button[^>]*id="logout-btn"/,'退出按钮必须真实渲染');
  assert.match(env.screen.innerHTML,/正在核验权限/);
  assert.doesNotMatch(env.screen.innerHTML,/工厂采购商城|data-module=|data-supply=|id="pos"|id="settle"/);
  if(previousName){
    assert.ok(!env.sessionBar.innerHTML.includes(previousName),'未核验时不能显示旧账号或店名');
  }
}

for (const [type,first,next] of [['store','manager','manager2'],['hq','finance','security']]) {
  test('F506A-03-R2 '+type+' 新 token 已签发、真实 me 待返回期间实际可退出切换', async t => {
    const { origin,http }=await fixture(t);
    let release, delayed=false;
    const hold=new Promise(r=>{release=r;});
    t.after(release);
    const env=await portal(origin,type,async(path,res)=>{
      if(!delayed&&path==='/api/auth/me'){
        assert.equal(res.status,200);
        delayed=true; await hold;
      }
      return res;
    });
    const old=env.login(first);
    await waitFor(()=>delayed);
    assertWaiting(env,cred(first).record.username);
    assert.ok(env.me?.token,'服务端已签发旧token，正在核验');
    assert.ok(!env.calls.some(x=>privateLoad(x.path)),'未核验时没有私有模块请求');
    const oldToken=env.me.token;
    await env.click({id:'logout-btn'});
    assert.equal(env.me,null);
    assert.equal((await http('/api/auth/me',undefined,oldToken)).status,401,'旧token服务端已正常撤销');
    await env.login(next);
    const html=env.screen.innerHTML;
    const bar=env.sessionBar.innerHTML;
    const msg=env.message.textContent;
    assert.equal(env.me.userId,cred(next).record.id);
    assert.match(msg,/已登录/);
    release();await old;
    assert.equal(env.me.userId,cred(next).record.id);
    assert.equal(env.screen.innerHTML,html);
    assert.equal(env.sessionBar.innerHTML,bar);
    assert.equal(env.message.textContent,msg);
  });

  test('F506A-03-R2 '+type+' 缓存 token 初始化未核验，真实退出可撤销且迟回不污染', async t => {
    const { origin,http }=await fixture(t);
    const c=cred(first);
    const signed=await http('/api/auth/'+type+'/login',{
      username:c.record.username,password:c.password,...(c.storeId?{storeId:c.storeId}:{})
    });
    assert.equal(signed.status,200);
    let delayed=false,release;
    const hold=new Promise(r=>{release=r;}); t.after(release);
    // For store test additionally cover logout before even the startup public
    // store list returns; HQ covers delayed cached-token /me.
    const delayedPath=type==='store'?'/api/stores':'/api/auth/me';
    const env=await portal(origin,type,async(path,res)=>{
      if(!delayed&&path===delayedPath){
        delayed=true; await hold;
      }
      return res;
    },{cachedSession:signed.data});
    await waitFor(()=>delayed);
    assertWaiting(env,c.record.username);
    assert.ok(!env.calls.some(x=>privateLoad(x.path)));
    await env.click({id:'logout-btn'});
    assert.equal(env.me,null);
    assert.equal((await http('/api/auth/me',undefined,signed.data.token)).status,401);
    if(type==='store') assert.match(env.screen.innerHTML, /<option value="wanxiu">/,'退出时还未收到原门店列表，也要可重新选店');
    await env.login(next);
    const nextHtml=env.screen.innerHTML;
    const nextBar=env.sessionBar.innerHTML;
    const nextMsg=env.message.textContent;
    release();
    // Await rendering from the released old promise in the VM event loop.
    await new Promise(r=>setImmediate(r));
    await new Promise(r=>setImmediate(r));
    assert.equal(env.me.userId,cred(next).record.id);
    assert.equal(env.screen.innerHTML,nextHtml);
    assert.equal(env.sessionBar.innerHTML,nextBar);
    assert.equal(env.message.textContent,nextMsg);
  });
}

test('F506A-03-R2 两端首次 me 真实被撤销拒绝时不误报登录成功', async t=>{
  const { origin,http }=await fixture(t);
  for(const [type,who] of [['store','manager'],['hq','finance']]){
    let revoked=false;
    const env=await portal(origin,type,null,{beforeFetch:async (path,init)=>{
      if(!revoked&&path==='/api/auth/me'){
        revoked=true;
        const token=init.headers.Authorization.slice('Bearer '.length);
        assert.equal((await http('/api/auth/logout',{},token)).status,200);
      }
    }});
    await env.login(who);
    assert.ok(revoked);
    assert.equal(env.me,null);
    assert.match(env.screen.innerHTML,type==='store'?/门店工作台登录/:/总部运营登录/);
    assert.match(env.message.textContent,/权限核验失败/);
    assert.doesNotMatch(env.message.textContent,/已登录/);
    assert.ok(!env.calls.some(x=>privateLoad(x.path)));
  }
});

test('F506A-03-R2 旧店延迟拒绝不能刷新旧店/释放新登录忙态/污染新店提示', async t=>{
  const { origin,http,managerToken }=await fixture(t);
  let oldDelayed=false,newDelayed=false,releaseOld,releaseNew;
  const holdOld=new Promise(r=>{releaseOld=r;});
  const holdNew=new Promise(r=>{releaseNew=r;});
  t.after(releaseOld);t.after(releaseNew);
  const env=await portal(origin,'store',async(path,res,init)=>{
    if(!oldDelayed&&path==='/api/orders'&&init.method==='POST'){
      assert.equal(res.status,409);
      assert.equal((await res.clone().json()).code,'STORE_CLOSED');
      oldDelayed=true;await holdOld;
    }
    if(!newDelayed&&path==='/api/catalog?storeId=wanxiu'){
      newDelayed=true;await holdNew;
    }
    return res;
  });
  await env.login('manager');await addBeef(env);
  assert.equal((await http('/api/store/status',{storeId:'longxu',isOpen:false},managerToken)).status,200);
  const old=checkout(env);
  await waitFor(()=>oldDelayed);
  assert.match(env.sessionBar.innerHTML,/<button[^>]*id="logout-btn"/);
  await env.click({id:'logout-btn'});
  const next=env.login('manager2');
  await waitFor(()=>newDelayed);
  const n=env.calls.length;
  const before=env.screen.innerHTML;
  releaseOld();await old;
  assert.equal(env.calls.length,n,'旧拒绝不得再发任何刷新请求');
  assert.equal(env.screen.innerHTML,before);
  assert.doesNotMatch(env.message.textContent,/打烊/);
  // A duplicate form event received during this already busy new login must
  // still be ignored; the old run's finally must not release the new run.
  await env.login('manager2');
  assert.equal(env.calls.length,n);
  releaseNew();await next;
  assert.equal(env.me.storeId,'wanxiu');
  assert.match(env.screen.innerHTML,/梧州万秀店 · 工作台/);
  assert.doesNotMatch(env.message.textContent,/打烊/);
});

