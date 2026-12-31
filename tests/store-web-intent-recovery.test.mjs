// [示例] Exercise real Store Web handlers with real loopback API/auth/storage engines.
// Lost ACKs occur AFTER the server responds, not via a mocked successful server.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { createDemoServer } from '../server/index.mjs';
import { hashPassword } from '../server/auth.mjs';

const js=name=>readFileSync(new URL('../web/'+name+'.js',import.meta.url),'utf8');
const secret=randomBytes(21).toString('hex');
const users=['one','two','other','approver'].map(name=>({id:'example-user-'+name,username:'example-'+name,passwordHash:hashPassword(secret+name),
  ...(name==='approver'?{roles:['hq_supply']}:{roleScopes:[{role:'store_manager',storeId:name==='other'?'wanxiu':'longxu'}]})}));
const local=()=>{
  const m=new Map();return {m,get length(){return m.size},key:i=>[...m.keys()][i]??null,getItem:k=>m.get(k)??null,
    setItem(k,v){m.set(k,String(v));},removeItem:k=>m.delete(k)};
};
async function setup(t,backend) {
  const dir=mkdtempSync(join(tmpdir(),'xw-ui04bb-'));
  const s=createDemoServer({storageBackend:backend,...(backend==='sqlite'?{db:null,sqlitePath:join(dir,'demo.sqlite')}:{db:join(dir,'demo.json')}),
    auditLogPath:join(dir,'audit.log'),seed:false,now:()=>new Date('2026-12-16T03:00:00Z'),
    env:{DEMO_MODE:'1',AUTH_USERS_JSON:JSON.stringify(users)}});
  s.listen(0,'127.0.0.1');await once(s,'listening');t.after(async()=>{await new Promise(r=>s.close(r));rmSync(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+s.address().port;
  const call=async(path,token,body)=>{
    const r=await fetch(origin+'/api'+path,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
      headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})}});
    const d=await r.json();assert.ok(r.ok,JSON.stringify(d));return d;
  };
  return {origin,call,localStorage:local(),sessionStorage:local(),calls:[]};
}
const form=(id,fields={},dataset={})=>({id,matches:q=>q==='.add'&&id==='add',dataset,fields});
async function page(env) {
  const screen={innerHTML:''}, bar={}, msg={}, list={};
  const ctx=vm.createContext({console,crypto,Intl,confirm:()=>true,localStorage:env.localStorage,sessionStorage:env.sessionStorage,
    document:{querySelector:s=>s==='#screen'?screen:s==='#session-bar'?bar:msg,querySelectorAll:()=>[],
      addEventListener:(s,fn)=>(list[s]??=[]).push(fn)},
    FormData:class {constructor(f){this.f=f.fields||{}}get(k){return this.f[k]??null}getAll(k){return [].concat(this.f[k]||[])}has(k){return k in this.f}},
    fetch:async(path,opt={})=>{
      const row={path,method:opt.method||'GET',body:opt.body?JSON.parse(opt.body):null};env.calls.push(row);
      if(env.before)await env.before(row);
      const res=await fetch(env.origin+path,opt); if(env.after)return env.after(row,res);return res;
    }});
  vm.runInContext(js('common'),ctx);vm.runInContext(js('store'),ctx);
  for(let i=0;i<350&&!/门店工作台登录|已锁定本店会话|网络未能核验/.test(screen.innerHTML);i++)await new Promise(r=>setTimeout(r,5));
  assert.match(screen.innerHTML,/门店工作台登录|已锁定本店会话|网络未能核验/);
  const submit=f=>list.submit[0]({target:f,preventDefault(){}});
  const click=async(dataset={},id)=>{const b={type:'button',dataset,id};for (const fn of list.click) await fn({target:{closest:q=>q==='button'||(q==='[data-supply]'&&dataset.supply)?b:null}});};
  const login=name=>submit(form('store-login',{username:'example-'+name,password:secret+name,storeId:name==='other'?'wanxiu':'longxu'}));
  const recover=(kind,act)=>{const re=new RegExp('data-recover="'+act+'" data-kind="'+kind+'" data-record="([^"]+)"');
    const m=screen.innerHTML.match(re);assert.ok(m,'no '+kind+'/'+act+'; '+msg.textContent+'; '+screen.innerHTML.match(/<article class="card stack">[\s\S]*?<\/article>/)?.[0]);return click({kind,recover:act,record:m[1]});};
  return {screen,msg,login,click,submit,recover,add:()=>submit(form('add',{size:'regular',qty:'1'},{id:'beef-pho'})),
    pos:()=>submit(form('checkout',{diningType:'pickup',note:'[示例] 少辣'})),
    buy:async()=>{await click({procStep:'1',procId:'rice-pho'});await submit(form('purchase'));},
    token:()=>JSON.parse(env.sessionStorage.getItem('hfStoreSession')).token};
}
const post=(env,path)=>env.calls.filter(r=>r.method==='POST'&&r.path===path);
const lost=(env,match,after=true)=>{const k=after?'after':'before';env[k]=async(row,res)=>{
  if(match(row)){delete env[k];if(res)await res.arrayBuffer();throw Error('示例网络中断');}return res;};};
for(const backend of ['json','sqlite']) {
 test(backend+' [示例] POS落单丢回执，跨店与同店他人不展示；本人刷新只GET，明确原单收银丢回执只核对一次',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.add();
   lost(env,r=>r.path==='/api/orders'&&r.method==='POST');await ui.pos();
   assert.equal(post(env,'/api/orders').length,1);assert.match(ui.screen.innerHTML,/原单待模拟付款/);
   const token=ui.token();let orders=(await env.call('/orders?storeId=longxu',token)).orders.filter(o=>o.requestId===post(env,'/api/orders')[0].body.requestId);
   assert.equal(orders.length,1);const o=orders[0],pay='/api/orders/'+o.id+'/pay';assert.equal(o.status,'pending_payment');assert.equal(post(env,pay).length,0);
   const n=env.calls.length;ui=await page(env);assert.ok(env.calls.slice(n).every(r=>r.method==='GET'));assert.match(ui.screen.innerHTML,/\[示例\] 少辣/);
   await ui.click({},'logout-btn');await ui.login('two');assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
   await ui.click({},'logout-btn');await ui.login('other');assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
   await ui.click({},'logout-btn');await ui.login('one');await ui.recover('pos','check');assert.equal(post(env,pay).length,0);
   lost(env,r=>r.path===pay&&r.method==='POST');await ui.recover('pos','pay');assert.equal(post(env,pay).length,1);
   ui=await page(env);await ui.recover('pos','check');assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
   orders=(await env.call('/orders?storeId=longxu',ui.token())).orders.filter(x=>x.requestId===o.requestId);assert.equal(orders.length,1);assert.equal(orders[0].status,'paid');
   assert.equal(post(env,pay).length,1);assert.equal(post(env,'/api/orders').length,1);
 });
 test(backend+' [示例] POS发送前断网，人工原号重试只落单不付款；另开草稿保留原单',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.add();
   lost(env,r=>r.path==='/api/orders'&&r.method==='POST',false);await ui.pos();assert.match(ui.screen.innerHTML,/当前未查到/);
   await ui.recover('pos','separate');await ui.add();await ui.recover('pos','retry');
   const attempts=post(env,'/api/orders');assert.equal(attempts.length,2);assert.deepEqual(attempts[0].body,attempts[1].body);
   assert.match(ui.screen.innerHTML,/原单待模拟付款/);await ui.recover('pos','pay');assert.match(ui.screen.innerHTML,/id="checkout"/);
   assert.equal((await env.call('/orders?storeId=longxu',ui.token())).orders.filter(o=>o.requestId===attempts[0].body.requestId).length,1);
 });
 test(backend+' [示例] 采购申请丢回执仅查本人原单；同店授权他人生成扫码凭证、确认付款，各自丢回执不自动重付',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');
   lost(env,r=>r.path==='/api/procurement'&&r.method==='POST');await ui.buy();assert.match(ui.screen.innerHTML,/采购单已存在/);
   await ui.recover('purchase','check');const rows=(await env.call('/procurement',ui.token())).orders.filter(o=>o.requestId===post(env,'/api/procurement')[0].body.requestId);assert.equal(rows.length,1);
   const id=rows[0].id;assert.equal(rows[0].createdByUserId,'example-user-one');
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+id+'/approval',h.token,{action:'approve',reason:'[示例] 核对'});
   await ui.click({},'logout-btn');await ui.login('two');
   const path='/api/supply/orders/'+id+'/pay';const action=m=>ui.click({supply:m,id});
   lost(env,r=>r.method==='POST'&&r.path===path);await action('qr_intent');
   assert.match(ui.screen.innerHTML,/原单已有扫码凭证，尚未付款/);let order=(await env.call('/procurement',ui.token())).orders.find(o=>o.id===id);
   assert.equal(order.paymentStatus,'unpaid');assert.ok(order.paymentIntentId);await ui.recover('supplyPay','check');
   lost(env,r=>r.method==='POST'&&r.path===path);await action('qr_confirm');ui=await page(env);
   assert.match(ui.screen.innerHTML,/不认定付款操作人/);await ui.recover('supplyPay','check');
   order=(await env.call('/procurement',ui.token())).orders.find(o=>o.id===id);assert.equal(order.paymentStatus,'paid');assert.equal(order.paymentMethod,'qr');
   assert.equal(post(env,'/api/procurement').length,1);assert.deepEqual(post(env,path).map(x=>x.body.action),['qr_intent','qr_confirm']);
 });
 test(backend+' [示例] 无法持久化禁止任何落单；me断网隐藏业务，保凭据只读重新核验',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.add();
   const original=env.localStorage.setItem;env.localStorage.setItem=function(k,v){if(k.includes('hf:store:intent')) throw Error('[示例] 无空间');return original.call(this,k,v);};
   await ui.pos();assert.equal(post(env,'/api/orders').length,0);
   env.localStorage.setItem=original;lost(env,r=>r.path==='/api/auth/me',false);ui=await page(env);
   assert.match(ui.screen.innerHTML,/网络未能核验/);assert.ok(ui.token());assert.doesNotMatch(ui.screen.innerHTML,/工厂采购商城/);
   await ui.click({},'verify-retry');assert.match(ui.screen.innerHTML,/已锁定本店会话/);assert.equal(post(env,'/api/orders').length,0);
 });

 test(backend+' [示例] 已确认的同店他人申请：余额模拟扣款回执丢失，须读取精确的原单扣账且不重复扣款',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.buy();
   const req=post(env,'/api/procurement')[0].body.requestId;
   const o=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===req);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+o.id+'/approval',h.token,{action:'approve',reason:'[示例] 单据核对'});
   await ui.click({},'logout-btn');await ui.login('two');
   const b=(await env.call('/procurement',ui.token())).wallet.balanceFen,path='/api/supply/orders/'+o.id+'/pay';
   lost(env,r=>r.method==='POST'&&r.path===path);await ui.click({supply:'wallet',id:o.id});assert.equal(post(env,path).length,1);
   env.after=async(r,res)=>{
     if(r.path!=='/api/procurement'||r.method!=='GET')return res;
     const body=await res.json();body.wallet.entries=body.wallet.entries.filter(x=>x.orderId!==o.id);
     return Response.json(body);
   };
   ui=await page(env);assert.match(ui.screen.innerHTML,/结果待核，请勿重下/);
   await ui.recover('supplyPay','check');assert.match(ui.screen.innerHTML,/待核对的本店操作/);assert.equal(post(env,path).length,1);
   delete env.after;ui=await page(env);await ui.recover('supplyPay','check');
   const snap=await env.call('/procurement',ui.token());
   assert.equal(snap.wallet.balanceFen,b-o.totalFen);assert.equal(snap.wallet.entries.filter(e=>e.orderId===o.id&&e.kind==='debit').length,1);
   assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
 });
 test(backend+' [示例] 2xx非本人或总额不符均不支付，unknown不显示原号重试',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.add();
   const mutate=which=>{env.after=async(r,res)=>{
     if(!r.path.startsWith('/api/store/pos-intent?')) return res;
     const d=await res.json();
     if(which==='actor')d.order.createdByUserId='example-user-two';
     if(which==='money')d.order.totalFen++;
     if(which==='unknown')return Response.json({status:'unconfirmed'});
     return Response.json(d);
   }};
   mutate('actor');await ui.pos();assert.match(ui.screen.innerHTML,/结果待核，请勿重下/);
   for(const reason of ['money','unknown']){
     mutate(reason);ui=await page(env);assert.doesNotMatch(ui.screen.innerHTML,/data-recover="(pay|retry)"/);
   }
   assert.equal(post(env,'/api/orders').length,1);assert.equal(env.calls.filter(r=>r.method==='POST'&&r.path.endsWith('/pay')).length,0);
   delete env.after;ui=await page(env);await ui.recover('pos','pay');assert.match(ui.msg.textContent,/模拟收银已完成/);
 });
}
