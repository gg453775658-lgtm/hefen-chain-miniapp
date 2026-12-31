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
  return {origin,call,server:s,localStorage:local(),sessionStorage:local(),calls:[]};
}
const form=(id,fields={},dataset={})=>({id,matches:q=>q==='.add'&&id==='add',dataset,fields});
async function page(env) {
  const screen={innerHTML:''}, bar={}, msg={}, list={};
  const ctx=vm.createContext({console,crypto,Intl,navigator:env.locks?{locks:env.locks}:{},...(env.timers||{}),confirm:()=>true,localStorage:env.localStorage,sessionStorage:env.sessionStorage,
    document:{querySelector:s=>s==='#screen'?screen:s==='#session-bar'?bar:msg,querySelectorAll:()=>[],
      addEventListener:(s,fn)=>(list[s]??=[]).push(fn)},
    FormData:class {constructor(f){this.f=f.fields||{}}get(k){return this.f[k]??null}getAll(k){return [].concat(this.f[k]||[])}has(k){return k in this.f}},
    fetch:async(path,opt={})=>{
      const row={path,method:opt.method||'GET',body:opt.body?JSON.parse(opt.body):null};env.calls.push(row);
      if(env.before)await env.before(row,opt);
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
  return {screen,msg,login,click,submit,recover,edit:(type,target)=>list[type][0]({target}),add:()=>submit(form('add',{size:'regular',qty:'1'},{id:'beef-pho'})),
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

 test(backend+' [示例] 采购真实余额不足不能先扣款或锁死改扫码',async t=>{
   const env=await setup(t,backend);const ui=await page(env);await ui.login('one');
   // Ask for a PO whose canonical total exceeds the actual demo wallet.
   const p=(await env.call('/procurement',ui.token())).products.find(x=>x.id==='rice-pho');
   const balance=(await env.call('/procurement',ui.token())).wallet.balanceFen;
   const qty=Math.floor(balance/p.priceFen)+1;assert.ok(qty<=99&&qty>=p.minimum);
   await ui.click({procStep:String(qty),procId:p.id});await ui.submit(form('purchase'));
   const req=post(env,'/api/procurement')[0].body.requestId;
   const o=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===req);
   assert.ok(o.totalFen>balance);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+o.id+'/approval',h.token,{action:'approve',reason:'[示例] 批准'});
   const again=await page(env),path='/api/supply/orders/'+o.id+'/pay';
   await again.click({supply:'wallet',id:o.id});assert.equal(post(env,path).length,0);
   assert.match(again.msg.textContent,/未发起采购模拟扣款/);assert.doesNotMatch(again.screen.innerHTML,/待核对的本店操作/);
   await again.click({supply:'qr_intent',id:o.id});const current=(await env.call('/procurement',again.token())).orders.find(x=>x.id===o.id);
   assert.ok(current.paymentIntentId);assert.equal(current.paymentStatus,'unpaid');assert.deepEqual(post(env,path).map(x=>x.body.action),['qr_intent']);
 });

 test(backend+' [示例] 申请锁等待时退出再以同一人同一店重登，三个入口均不留旧意图/旧提交',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');
   await ui.buy();const po=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===post(env,'/api/procurement')[0].body.requestId);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+po.id+'/approval',h.token,{action:'approve',reason:'[示例] 测试前批准'});
   for(const kind of ['pos','purchase','supplyPay']){
     let blocked,release;const hit=new Promise(r=>{blocked=r}),hold=new Promise(r=>{release=r});
     // Prefer the actual runtime Web Locks implementation (Node 24); the portable
     // scheduling adapter also covers Node 22 runners without navigator.locks.
     env.locks={request:async(key,fn)=>{
       assert.ok(key.includes(kind));
       if(globalThis.navigator?.locks?.request) {
         const first=navigator.locks.request(key,async()=>{blocked();await hold;});
         const second=navigator.locks.request(key,fn);
         await first;return second;
       }
       blocked();await hold;return fn();
     }};
     ui=await page(env);if(kind==='pos')await ui.add();
     const path=kind==='pos'?'/api/orders':kind==='purchase'?'/api/procurement':'/api/supply/orders/'+po.id+'/pay';
     const before=post(env,path).length,keys=[...env.localStorage.m.keys()].sort();
     const old=kind==='pos'?ui.pos():kind==='purchase'?ui.buy():ui.click({supply:'wallet',id:po.id});
     await Promise.race([hit,old.then(()=>assert.fail('未进入原操作锁 '+kind+'：'+ui.msg.textContent))]);
     await ui.click({},'logout-btn');await ui.login('one');if(kind==='pos')await ui.add();
     release();await old;
     if(globalThis.navigator?.locks?.query){await new Promise(r=>setImmediate(r));assert.equal((await navigator.locks.query()).held.filter(x=>x.name.includes('hf-store-intent:')).length,0);}
     assert.deepEqual([...env.localStorage.m.keys()].sort(),keys);assert.equal(post(env,path).length,before);
     assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
     if(kind==='pos')assert.match(ui.screen.innerHTML,/id="checkout"/);
   }
 });
 test(backend+' [示例] 两个页面共用持久存储，B核对A的旧单不能清空B先前独立编辑的购物袋',async t=>{
   const env=await setup(t,backend);const a=await page(env);await a.login('one');
   const envB={...env,sessionStorage:local()};const b=await page(envB);await b.login('one');
   await b.submit(form('add',{size:'large',qty:'1'},{id:'beef-pho'}));
   assert.match(b.screen.innerHTML,/id="checkout"/);await a.add();
   lost(env,r=>r.path==='/api/orders'&&r.method==='POST');await a.pos();
   // Trigger the existing independent page's normal render, not a new page.
   await b.click({minus:'999'});
   await b.recover('pos','pay');assert.match(b.screen.innerHTML,/id="checkout"/);
   await b.pos();const two=post(env,'/api/orders');assert.equal(two.length,2);
   assert.deepEqual(two.map(x=>x.body.items[0].sizeId),['regular','large']);
   assert.notEqual(two[0].body.requestId,two[1].body.requestId);
 });

 test(backend+' [示例] 已返回的确定拒绝延迟交付，同人重登后不能替新会话结案旧意图',async t=>{
   const env=await setup(t,backend);const ui=await page(env);await ui.login('one');await ui.add();
   await env.call('/store/status',ui.token(),{storeId:'longxu',isOpen:false});
   let reached,release;const hit=new Promise(r=>{reached=r}),hold=new Promise(r=>{release=r});
   env.after=async(row,res)=>{
     if(row.path==='/api/orders'&&row.method==='POST'){assert.equal(res.status,409);reached();await hold;}return res;
   };
   const old=ui.pos();await Promise.race([hit,old.then(()=>assert.fail('未收到原请求的拒绝：'+ui.msg.textContent))]);const before=[...env.localStorage.m.entries()];
   await ui.click({},'logout-btn');await ui.login('one');release();await old;
   assert.deepEqual([...env.localStorage.m.entries()],before);assert.match(ui.screen.innerHTML,/待核对的本店操作/);
   assert.equal(post(env,'/api/orders').length,1);assert.equal(env.calls.filter(x=>x.path.endsWith('/pay')).length,0);
 });
 test(backend+' [示例] 真实会话后业务读取半开；严格请求触发截止、保凭据、释放busy可重核',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');const token=ui.token();
   // Exercise the native signal path; shorten ONLY the test clock for one blocked fetch.
   let aborted=false,problem=false;
   env.timers={AbortController,clearTimeout,setTimeout:(f,ms)=>setTimeout(f,problem?300:ms)};
   env.before=(row,opt)=>{
     if(row.path!=='/api/catalog?storeId=longxu')return;
     assert.ok(opt.signal);problem=true;
     return new Promise((_,reject)=>{opt.signal.addEventListener('abort',()=>{aborted=true;reject(Error('[示例] 已中断'));},{once:true});});
   };
   problem=true;ui=await page(env);assert.ok(aborted);assert.ok(ui.token()===token);assert.match(ui.screen.innerHTML,/网络未能核验/);
   assert.doesNotMatch(ui.screen.innerHTML,/工厂采购商城/);delete env.before;problem=false;
   await ui.click({},'verify-retry');assert.match(ui.screen.innerHTML,/已锁定本店会话/);assert.equal(post(env,'/api/orders').length,0);
 });

 test(backend+' [示例] B结案A原单：A保留的旧表单或渲染不能重下；采购草稿及POS分别复验',async t=>{
   const env=await setup(t,backend);const a=await page(env);await a.login('one');
   for(const kind of ['pos','purchase']){
     const path=kind==='pos'?'/api/orders':'/api/procurement';
     if(kind==='pos')await a.add();lost(env,r=>r.path===path&&r.method==='POST');
     await (kind==='pos'?a.pos():a.buy());
     const b=await page({...env,sessionStorage:local()});await b.login('one');
     await b.recover(kind,kind==='pos'?'pay':'check');assert.equal(post(env,path).length,1);
     // The old page is still alive, including its old in-memory form. Do NOT reload it.
     await (kind==='pos'?a.pos():a.submit(form('purchase')));
     assert.equal(post(env,path).length,1);assert.match(a.msg.textContent,/已确认原单/);
     assert.doesNotMatch(a.screen.innerHTML,/待核对的本店操作/);
     if(kind==='pos') assert.doesNotMatch(a.screen.innerHTML,/id="checkout"/);
     else assert.match(a.screen.innerHTML,/data-proc="rice-pho" value="0"/);
   }
 });
 test(backend+' [示例] B选择另开不解除A原草稿，本页必须明确另开才可提交不同的原编号',async t=>{
   const env=await setup(t,backend);const a=await page(env);await a.login('one');await a.add();
   lost(env,r=>r.path==='/api/orders'&&r.method==='POST',false);await a.pos();
   const b=await page({...env,sessionStorage:local()});await b.login('one');await b.recover('pos','separate');
   await a.pos();assert.equal(post(env,'/api/orders').length,1);assert.match(a.screen.innerHTML,/原收银草稿已锁定/);
   await a.recover('pos','separate');await a.add();await a.pos();
   const requests=post(env,'/api/orders');assert.equal(requests.length,2);assert.notEqual(requests[0].body.requestId,requests[1].body.requestId);
 });
 test(backend+' [示例] 真实撤去创建权限返回403，诊断半开立即隐藏、截止保凭据且可恢复只读岗位',async t=>{
   const env=await setup(t,backend);env.server.auth.grantUserRole('example-user-one',{role:'store_kitchen',storeId:'longxu'});
   let revoked=false,denied=false,hit;const stalled=new Promise(r=>{hit=r});
   env.timers={AbortController,clearTimeout,setTimeout:(fn,ms)=>setTimeout(fn,denied?500:ms)};
   const ui=await page(env);await ui.login('one');await ui.add();const tok=ui.token();
   env.before=(row,opt)=>{
     if(!revoked&&row.path==='/api/orders'&&row.method==='POST'){
       revoked=true;env.server.auth.revokeUserRole('example-user-one',{role:'store_manager',storeId:'longxu'});
     }
     if(denied&&row.path==='/api/auth/me'){
       assert.ok(opt.signal);hit();return new Promise((_,reject)=>opt.signal.addEventListener('abort',()=>reject(Error('[示例] 诊断半开')),{once:true}));
     }
   };
   env.after=(row,res)=>{if(row.path==='/api/orders'&&row.method==='POST'){assert.equal(res.status,403);denied=true;}return res;};
   const old=ui.pos();await Promise.race([stalled,old.then(()=>assert.fail(ui.msg.textContent))]);
   assert.doesNotMatch(ui.screen.innerHTML,/工厂采购商城|线下柜台开单|id="checkout"/);await old;
   assert.equal(ui.token(),tok);assert.match(ui.screen.innerHTML,/重新核验/);
   const saved=[...env.localStorage.m].filter(([k])=>k.includes(':record:')).map(([,v])=>JSON.parse(v));assert.equal(saved[0].phase,'pending');
   delete env.before;delete env.after;denied=false;await ui.click({},'verify-retry');assert.match(ui.screen.innerHTML,/已锁定本店会话/);
   assert.doesNotMatch(ui.screen.innerHTML,/id="pos"/);assert.equal(post(env,'/api/orders').length,1);
 });
 test(backend+' [示例] 未付单已有钱包扣账、明细缺失或低余额矛盾时，初次及重试改方式一律不提交',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.buy();
   const rq=post(env,'/api/procurement')[0].body.requestId;const o=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===rq);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+o.id+'/approval',h.token,{action:'approve',reason:'[示例] 复核'});
   let mode='debit';env.after=async(row,res)=>{
     if(row.path!=='/api/procurement'||row.method!=='GET')return res;
     const d=await res.json();
     if(mode==='missing')delete d.wallet.entries;
     else { d.wallet.balanceFen=0;d.wallet.entries.push({id:'example-debit',orderId:o.id,kind:'debit',amountFen:-o.totalFen,at:o.createdAt}); }
     return Response.json(d);
   };
   ui=await page(env);const path='/api/supply/orders/'+o.id+'/pay';await ui.click({supply:'wallet',id:o.id});
   assert.match(ui.screen.innerHTML,/结果待核，请勿重下/);assert.equal(post(env,path).length,0);
   for(mode of ['missing','debit']){
     await ui.recover('supplyPay','check');assert.match(ui.screen.innerHTML,/待核对的本店操作/);
     assert.doesNotMatch(ui.screen.innerHTML,/data-recover="retry" data-kind="supplyPay"/);
     await ui.click({supply:'qr_intent',id:o.id});assert.equal(post(env,path).length,0);
   }
   delete env.after;ui=await page(env);await ui.recover('supplyPay','retry');
   assert.deepEqual(post(env,path).map(r=>r.body.action),['wallet']);
 });
 test(backend+' [示例] 已扫码实付记录若混入本单钱包扣账不能确认完成；恢复一致证据后仅核对',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.buy();
   const rq=post(env,'/api/procurement')[0].body.requestId;const o=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===rq);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+o.id+'/approval',h.token,{action:'approve',reason:'[示例] 复核'});ui=await page(env);
   const path='/api/supply/orders/'+o.id+'/pay';await ui.click({supply:'qr_intent',id:o.id});
   lost(env,r=>r.path===path&&r.method==='POST');await ui.click({supply:'qr_confirm',id:o.id});
   env.after=async(row,res)=>{if(row.path!=='/api/procurement'||row.method!=='GET')return res;const d=await res.json();
     d.wallet.entries.push({id:'example-debit',orderId:o.id,at:o.createdAt,kind:'debit',amountFen:-o.totalFen});return Response.json(d);};
   ui=await page(env);await ui.recover('supplyPay','check');assert.match(ui.screen.innerHTML,/结果待核，请勿重下/);
   assert.deepEqual(post(env,path).map(r=>r.body.action),['qr_intent','qr_confirm']);
   delete env.after;ui=await page(env);await ui.recover('supplyPay','check');assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);
   assert.deepEqual(post(env,path).map(r=>r.body.action),['qr_intent','qr_confirm']);
 });

 test(backend+' [示例] 采购提交点击后权限慢查与实际落单回执在途：步进、手输和变更均不能混入旧申请',async t=>{
   const env=await setup(t,backend);const ui=await page(env);await ui.login('one');
   for(const delayAt of ['before-write','after-write']){
     await ui.click({procId:'rice-pho',procStep:'1'});
     let started,release;const reached=new Promise(r=>{started=r}),held=new Promise(r=>{release=r});
     const hook=delayAt==='before-write'?'before':'after';
     env[hook]=async(row,res)=>{if((delayAt==='before-write'?row.path==='/api/auth/me':row.path==='/api/procurement'&&row.method==='POST')){
       delete env[hook];started();await held;}return res;};
     const pending=ui.submit(form('purchase'));await Promise.race([reached,pending.then(()=>assert.fail(ui.msg.textContent))]);
     await ui.click({procId:'rice-pho',procStep:'2'});
     for(const type of ['input','change']){
       const target={dataset:{proc:'rice-pho'},value:'7'};await ui.edit(type,target);assert.equal(target.value,'1');
       const other={dataset:{proc:'other-ignored'},value:'3'};await ui.edit(type,other);assert.equal(other.value,'0');
     }
     release();await pending;assert.match(ui.msg.textContent,/采购单已存在/);assert.match(ui.screen.innerHTML,/data-proc="rice-pho" value="0"/);
   }
   const writes=post(env,'/api/procurement');assert.equal(writes.length,2);assert.ok(writes.every(x=>x.body.items.length===1&&x.body.items[0].qty===1));
 });
 test(backend+' [示例] 非预期的核对快照与本页草稿不同：反复刷新门店视图仍锁，本人明确另开空白前不提交',async t=>{
   const env=await setup(t,backend);const ui=await page(env);await ui.login('one');
   lost(env,r=>r.path==='/api/procurement'&&r.method==='POST');await ui.buy();
   // Fault injection only in the demo browser's saved record and read projection:
   // keep the live source-of-truth test PO unchanged; the page retains its own original working copy.
   const [key,raw]=[...env.localStorage.m].find(([k])=>k.includes(':record:'));
   const saved=JSON.parse(raw);saved.payload.items[0].qty=2;saved.totalFen=saved.units[0]*2;
   env.localStorage.setItem(key,JSON.stringify(saved));
   env.after=async(row,res)=>{if(row.path!=='/api/procurement'||row.method!=='GET')return res;const d=await res.json();
     const o=d.orders.find(x=>x.requestId===saved.id);o.items[0].qty=2;o.items[0].totalFen=saved.totalFen;o.totalFen=saved.totalFen;return Response.json(d);};
   await ui.recover('purchase','check');assert.match(ui.screen.innerHTML,/本页草稿不一致/);
   for(let i=0;i<2;i++){await ui.submit(form('purchase'));assert.match(ui.screen.innerHTML,/明确另开空白草稿/);}
   assert.equal(post(env,'/api/procurement').length,1);delete env.after;
   await ui.click({freshDraft:saved.id,kind:'purchase'});assert.match(ui.msg.textContent,/已另开空白/);
   assert.match(ui.screen.innerHTML,/data-proc="rice-pho" value="0"/);assert.equal(post(env,'/api/procurement').length,1);
 });
 test(backend+' [示例] 钱包扣账与支付时间不同保留待核、同一瞬间的等价时区才可以结案',async t=>{
   const env=await setup(t,backend);let ui=await page(env);await ui.login('one');await ui.buy();
   const request=post(env,'/api/procurement')[0].body.requestId;const po=(await env.call('/procurement',ui.token())).orders.find(x=>x.requestId===request);
   const h=await env.call('/auth/hq/login',null,{username:'example-approver',password:secret+'approver'});
   await env.call('/supply/orders/'+po.id+'/approval',h.token,{action:'approve',reason:'[示例] 批准'});ui=await page(env);
   const path='/api/supply/orders/'+po.id+'/pay';lost(env,r=>r.path===path&&r.method==='POST');await ui.click({supply:'wallet',id:po.id});
   let offset=1000;env.after=async(row,res)=>{if(row.path!=='/api/procurement'||row.method!=='GET')return res;const d=await res.json();
     const o=d.orders.find(x=>x.id===po.id),e=d.wallet.entries.find(x=>x.orderId===o.id&&x.kind==='debit');
     e.at=new Date(Date.parse(o.paidAt)+8*3600000+offset).toISOString().replace('Z','+08:00');return Response.json(d);};
   ui=await page(env);await ui.recover('supplyPay','check');assert.match(ui.screen.innerHTML,/结果待核，请勿重下/);assert.equal(post(env,path).length,1);
   offset=0;ui=await page(env);await ui.recover('supplyPay','check');assert.doesNotMatch(ui.screen.innerHTML,/待核对的本店操作/);assert.equal(post(env,path).length,1);
 });
}
