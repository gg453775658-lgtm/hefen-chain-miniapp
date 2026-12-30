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
  return { origin, server, order: order.data, purchase: purchase.data };
}
async function portal(origin, type, override) {
  const screen = { innerHTML: '' };
  const message = { textContent: '' };
  const sessionBar = { innerHTML: '' };
  const handlers = {};
  const calls = [];
  const sessionStorage = storage();
  const key = type === 'hq' ? 'hfHqSession' : 'hfStoreSession';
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
      const res = await fetch(origin + path, init);
      return override ? override(path, res, init) : res;
    },
  });
  ctx.globalThis = ctx;
  vm.runInContext(source('common'), ctx);
  vm.runInContext(source(type), ctx);
  await waitFor(() => screen.innerHTML.includes(type === 'hq' ? '总部运营登录' : '门店工作台登录'));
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
