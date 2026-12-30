import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';

// [示例] VM DOM events, shared Storage-shaped test double, and actual HTTP
// to this repository's isolated loopback demo services. Not a real browser or
// real WeChat/channel test. Fault injection changes delivery of our own replies.
const script = name => readFileSync(new URL('../web/'+name+'.js',import.meta.url),'utf8');
const DATE='2026-12-30';
const waitFor=async f=>{
  for(let i=0;i<200;i++){if(f())return;await new Promise(r=>setTimeout(r,10));}
  assert.ok(f(),'等待示例页面加载超时');
};
function storage(){
  const m=new Map();
  return {
    fail:null,
    get length(){return m.size},
    key:i=>[...m.keys()][i]??null,
    getItem:k=>m.get(k)??null,
    setItem(k,v){
      const fault=this.fail?.(k,String(v));
      if(fault==='throw')throw Error('示例存储写入失败');
      if(fault==='silent')return;
      m.set(k,String(v));
    },
    removeItem:k=>m.delete(k),
    records:()=>[...m.entries()].filter(([k])=>k.includes(':record:')).map(([,v])=>JSON.parse(v))
  };
}
const active=store=>store.records().filter(r=>!['resolved','rejected'].includes(r.phase));
const callsFor=(env,method,path)=>env.calls.filter(c=>c.method===method&&(typeof path==='string'?c.path===path:path.test(c.path)));
const payPosts=env=>callsFor(env,'POST',/^\/api\/orders\/[^/]+\/pay$/);
const createPosts=env=>callsFor(env,'POST','/api/orders');
const checkoutPresent=env=>/id="checkout"/.test(env.screen.innerHTML);
const payButton=(env,id)=>assert.match(env.screen.innerHTML,new RegExp('data-pay="'+id+'"'));

async function fixture(t,{backend='json',demo=true}={}){
  let clock=new Date(DATE+'T04:00:00Z');
  const server=createDemoServer({ db:null,storageBackend:backend,...(backend==='sqlite'?{sqlitePath:':memory:'}:{}),
    now:()=>clock,env:{...TEST_DEMO_ENV,DEMO_MODE:demo?'1':'0'} });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  async function http(path,body,token){
    const r=await fetch(origin+path,{...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
      headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(token?{authorization:'Bearer '+token}:{})}});
    return {status:r.status,data:await r.json()};
  }
  const orders=async store=>{
    const res=await http('/api/orders?channel=mini&clientId='+encodeURIComponent(store.getItem('hfClient')));
    assert.equal(res.status,200);
    return res.data.orders;
  };
  const hq=async()=>{
    const result=await http('/api/auth/hq/login',{username:DEMO_CREDENTIALS.hq.user,password:DEMO_CREDENTIALS.hq.pass});
    assert.equal(result.status,200);return result.data.token;
  };
  const sales=async id=>{
    const result=await http('/api/hq?date='+DATE,undefined,await hq());
    assert.equal(result.status,200);return result.data.ledger.filter(x=>x.orderId===id&&x.type==='sale');
  };
  return{origin,http,orders,hq,sales,advance:ms=>{clock=new Date(clock.getTime()+ms)}};
}
async function portal(origin,local,{before,after}={}){
  const screen={innerHTML:''},message={textContent:''},handlers={},events={},calls=[];
  const ctx=vm.createContext({
    document:{querySelector:q=>q==='#screen'?screen:message,addEventListener:(n,fn)=>(handlers[n]??=[]).push(fn)},
    localStorage:local,Intl,crypto,console,
    addEventListener:(n,fn)=>(events[n]??=[]).push(fn),
    FormData:class{
      constructor(f){this.fields=f._fields||{}}
      get(k){return this.fields[k]??null}
      getAll(k){return Array.isArray(this.fields[k])?this.fields[k]:this.fields[k]===undefined?[]:[this.fields[k]]}
    },
    fetch:async(path,init={})=>{
      const call={path,method:init.method||'GET',body:init.body?JSON.parse(init.body):undefined};
      calls.push(call);
      if(before)await before(call);
      const res=await fetch(origin+path,init);
      return after?after(call,res):res;
    }
  });
  ctx.globalThis=ctx;
  vm.runInContext(script('common'),ctx);
  vm.runInContext(script('app'),ctx);
  await waitFor(()=>screen.innerHTML.includes('今日现切河粉菜单'));
  const submit=target=>handlers.submit[0]({preventDefault(){},target});
  const click=button=>handlers.click[0]({target:{closest:()=>({type:'button',dataset:{},...button})}});
  const select=value=>handlers.change[0]({target:{id:'store',value}});
  const add=(productId='beef-pho',size='regular',topping=[])=>submit({matches:s=>s==='.add',dataset:{id:productId},_fields:{size,topping}});
  const checkout=(fields={})=>submit({id:'checkout',matches:()=>false,_fields:{diningType:'pickup',note:'[示例]原始业务',...fields}});
  return{screen,message,calls,ctx,events,submit,click,select,add,checkout,
    check:()=>click({id:'refresh-intent'}),pay:id=>click({dataset:{pay:id}}),retry:id=>click({dataset:{retryIntent:id}})};
}
const lost=()=>{throw Error('示例：服务端已处理，回复丢失');};
const failReadAfter=flag=>(call,res)=>{
  if(flag()&&call.method==='GET'&&call.path.startsWith('/api/orders?'))return lost();
  return res;
};

test('04A 严格 API 拒绝无效2xx和业务shape，保留401/403原status/code，网络及超时为RESULT_UNKNOWN',async()=>{
  let response;
  const ctx=vm.createContext({crypto,Intl,fetch:async()=>{if(response instanceof Error)throw response;return response;}});
  ctx.globalThis=ctx;vm.runInContext(script('common'),ctx);
  const api=ctx.HF.createApi(()=>null);
  for(const body of ['', '{', 'null', '[]', '{}', 'false']){
    response=new Response(body,{status:200});
    await assert.rejects(api('/demo',{}),e=>e.code==='RESULT_UNKNOWN');
  }
  response=new Response('{"status":"paid"}',{status:200});
  await assert.rejects(api('/demo',{},x=>typeof x.id==='string'),e=>e.code==='RESULT_UNKNOWN');
  for(const status of [401,403]){
    response=new Response(JSON.stringify({error:'示例拒绝',code:'EXPECTED_DENIAL'}),{status});
    await assert.rejects(api('/demo',{}),e=>e.status===status&&e.code==='EXPECTED_DENIAL');
  }
  response=Error('网络中断');
  await assert.rejects(api('/demo',{}),e=>e.code==='RESULT_UNKNOWN');
  const abortCtx=vm.createContext({crypto,Intl,AbortController,setTimeout:fn=>setTimeout(fn,1),clearTimeout,
    fetch:(_p,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('示例超时')),{once:true}))});
  abortCtx.globalThis=abortCtx;vm.runInContext(script('common'),abortCtx);
  await assert.rejects(abortCtx.HF.createApi(()=>null)('/demo',{},()=>true),e=>e.code==='RESULT_UNKNOWN');
});

for(const backend of ['json','sqlite']){
  test('04A '+backend+' 创建已入库但响应丢失：刷新仅GET、原单唯一、手动付后再明确新购新ID',async t=>{
    const f=await fixture(t,{backend});const local=storage();let dropped=false;
    const grams=async()=>(await f.http('/api/catalog?storeId=longxu')).data.stockGrams;
    const startingStock=await grams();
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){
        assert.equal(res.status,200);dropped=true;return lost();
      }
      return failReadAfter(()=>dropped)(call,res);
    }});
    await a.add('beef-pho','regular',['egg']);await a.checkout({diningType:'dine_in',tableNo:' A08 ',note:'  [示例]少辣  '});
    const req=createPosts(a)[0].body;
    assert.equal(req.tableNo,'A08');assert.equal(req.note,'[示例]少辣');
    assert.equal(active(local).length,1);assert.equal(active(local)[0].payload.requestId,req.requestId);
    assert.equal(active(local)[0].orderId,null);
    assert.match(a.screen.innerHTML,/购物袋 · 待核对/);
    assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
    assert.equal(payPosts(a).length,0);
    let rows=await f.orders(local);assert.equal(rows.length,1);assert.equal(rows[0].status,'pending_payment');
    assert.equal(await grams(),startingStock-200,'仅原订单一份预占');
    const original=rows[0];assert.equal((await f.sales(original.id)).length,0);
    const b=await portal(f.origin,local);
    assert.equal(b.calls.filter(x=>x.method==='POST').length,0);
    assert.equal(active(local)[0].orderId,original.id);
    assert.equal(await grams(),startingStock-200,'GET恢复未新增预占');
    payButton(b,original.id);
    await b.pay(original.id);
    assert.equal(payPosts(b).length,1);assert.equal(createPosts(b).length,0);
    assert.match(b.message.textContent,/模拟付款已完成/);
    assert.equal(active(local).length,0);
    assert.equal((await f.sales(original.id)).length,1);
    assert.equal(await grams(),startingStock-200,'模拟付款不重复扣减原预占');
    await b.add();await b.checkout();
    rows=await f.orders(local);
    assert.equal(rows.length,2);assert.equal(createPosts(b).length,1);
    assert.notEqual(createPosts(b)[0].body.requestId,req.requestId);
    assert.equal(rows.filter(o=>o.requestId===req.requestId).length,1);
  });
}

test('04A 模拟付款已入账但应答丢失/损坏，失响应期间留原意图，重开GET确认为已付且不重扣',async t=>{
  for(const variant of ['network','malformed']){
    const f=await fixture(t);const local=storage();let dropped=false;
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(!dropped&&call.method==='POST'&&/\/pay$/.test(call.path)){
        assert.equal(res.status,200);dropped=true;
        if(variant==='network')return lost();
        const order=await res.json();delete order.paidAt;
        return new Response(JSON.stringify(order),{status:200});
      }
      return failReadAfter(()=>dropped)(call,res);
    }});
    await a.add();await a.checkout();
    assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,1);
    assert.equal(active(local)[0].phase,'pay_pending');assert.ok(active(local)[0].orderId);
    assert.match(a.screen.innerHTML,/购物袋 · 待核对/);
    assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
    const rows=await f.orders(local);assert.equal(rows.length,1);assert.equal(rows[0].status,'paid');
    const b=await portal(f.origin,local);
    assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
    assert.match(b.message.textContent,/模拟付款已完成/);
    assert.equal(active(local).length,0);
    assert.equal((await f.sales(rows[0].id)).length,1);
  }
});

test('04A 服务端真实创建后2xx空/截断/错误shape均不能假付，GET只核到待付',async t=>{
  const f=await fixture(t);
  for(const bad of ['', '{', '{"status":"paid"}']){
    const local=storage();let replaced=false;
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(!replaced&&call.method==='POST'&&call.path==='/api/orders'){
        assert.equal(res.status,200);replaced=true;await res.json();
        return new Response(bad,{status:200});
      }
      return res;
    }});
    await a.add();await a.checkout();
    assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
    assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
    assert.match(a.message.textContent,/待模拟付款/);
    const row=(await f.orders(local))[0];
    assert.equal(row.status,'pending_payment');assert.equal(active(local)[0].orderId,row.id);
    assert.equal((await f.sales(row.id)).length,0);
  }
});

test('04A 首次写入失败或静默不落盘时零业务POST，不能用内存假保存',async t=>{
  const f=await fixture(t);
  for(const failure of ['throw','silent']){
    const local=storage();const a=await portal(f.origin,local);
    await a.add();
    local.fail=(key)=>key.includes(':index')?failure:null;
    await a.checkout();
    assert.equal(createPosts(a).length,0);assert.equal(payPosts(a).length,0);
    assert.equal((await f.orders(local)).length,0);
    assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
  }
  const unavailable=storage();unavailable.fail=()=> 'throw';
  const b=await portal(f.origin,unavailable);
  assert.equal(b.calls.filter(c=>c.path.startsWith('/api/orders')).length,0);
  assert.match(b.screen.innerHTML,/只能浏览/);
  assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
});

test('04A 创建确认后原订单ID持久化失败，严禁自动续付；恢复只GET并待明确手动付',async t=>{
  const f=await fixture(t);const local=storage();
  const a=await portal(f.origin,local);
  await a.add();
  local.fail=(key,value)=>key.includes(':record:')&&JSON.parse(value).phase==='order_known'?'throw':null;
  await a.checkout();
  assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
  assert.equal(active(local)[0].phase,'create_pending');
  const row=(await f.orders(local))[0];assert.equal(row.status,'pending_payment');
  local.fail=null;
  const b=await portal(f.origin,local);
  assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
  assert.equal(active(local)[0].orderId,row.id);
  payButton(b,row.id);
  await b.pay(row.id);
  assert.equal((await f.sales(row.id)).length,1);
});

test('04A 未匹配原单始终留待核对，明确重试沿用同ID/规范原载荷且不会自动付款',async t=>{
  const f=await fixture(t);const local=storage();let dropped=false;
  const a=await portal(f.origin,local,{before:call=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
  }});
  await a.add('tomato-pho','large',['greens']);await a.checkout({diningType:'dine_in',tableNo:'A09',note:'[示例]原单'});
  const payload=createPosts(a)[0].body;
  assert.equal((await f.orders(local)).length,0);
  assert.equal(active(local)[0].id,payload.requestId);assert.match(a.screen.innerHTML,/待核对/);
  const b=await portal(f.origin,local);
  assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
  assert.match(b.screen.innerHTML,new RegExp('data-retry-intent="'+payload.requestId+'"'));
  await b.check();assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
  await b.retry(payload.requestId);
  assert.deepEqual(createPosts(b)[0].body,payload);
  assert.equal(payPosts(b).length,0);
  const row=(await f.orders(local))[0];assert.equal(row.status,'pending_payment');
  payButton(b,row.id);await b.pay(row.id);
  assert.equal((await f.orders(local)).length,1);assert.equal((await f.sales(row.id)).length,1);
});

test('04A GET歧义/业务匹配冲突均保留旧意图、禁另建和自动续付',async t=>{
  const f=await fixture(t);const local=storage();let dropped=false;
  const a=await portal(f.origin,local,{after:(call,res)=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
    return failReadAfter(()=>dropped)(call,res);
  }});
  await a.add();await a.checkout();
  const rec=active(local)[0];
  for(const kind of ['duplicate','different']){
    const b=await portal(f.origin,local,{after:async(call,res)=>{
      if(call.method==='GET'&&call.path.startsWith('/api/orders?')){
        const data=await res.json();
        if(kind==='duplicate')data.orders.push({...data.orders[0]});
        else data.orders[0].note='[示例]不匹配业务载荷';
        return new Response(JSON.stringify(data),{status:200});
      }return res;
    }});
    assert.equal(b.calls.filter(x=>x.method==='POST').length,0);
    assert.match(b.message.textContent,/不唯一或信息不一致/);
    assert.doesNotMatch(b.screen.innerHTML,/data-retry-intent=|data-pay="/);
    assert.equal(active(local)[0].id,rec.id);
    await b.checkout();
    assert.equal(createPosts(b).length,0);
  }
});

test('04A 旧店下单响应迟到，换店只保旧店记录不自动续付；重新选旧店GET才能核对',async t=>{
  const f=await fixture(t);const local=storage();let release,held=false;
  const hold=new Promise(r=>{release=r;});t.after(release);
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(!held&&call.method==='POST'&&call.path==='/api/orders'){held=true;await hold;}
    return res;
  }});
  await a.add();const old=a.checkout();
  await waitFor(()=>held);
  const rec=active(local)[0];
  await a.select('wanxiu');
  assert.match(a.screen.innerHTML,/<option value="wanxiu" selected>/);
  assert.doesNotMatch(a.screen.innerHTML,new RegExp(rec.id));
  const html=a.screen.innerHTML,msg=a.message.textContent;
  release();await old;
  assert.equal(a.screen.innerHTML,html);assert.equal(a.message.textContent,msg);
  assert.equal(payPosts(a).length,0);
  assert.equal(active(local)[0].orderId,null);
  await a.select('longxu');
  assert.match(a.screen.innerHTML,new RegExp(rec.id));
  const row=(await f.orders(local))[0];assert.equal(row.status,'pending_payment');
  assert.equal(active(local)[0].orderId,row.id);assert.equal(payPosts(a).length,0);
  const prior=local.getItem('hfClient');
  local.setItem('hfClient',crypto.randomUUID());
  const b=await portal(f.origin,local);
  assert.doesNotMatch(b.screen.innerHTML,new RegExp(rec.id));
  assert.equal(b.calls.filter(x=>x.method==='POST').length,0);
  assert.ok(active(local).some(x=>x.owner.clientId===prior));
});

test('04A 同一localStorage两个演示窗口不得覆盖已存在待核对请求，均保留稳定编号',async t=>{
  const f=await fixture(t);const local=storage();let held=false,release;
  const hold=new Promise(r=>{release=r;});t.after(release);
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(!held&&call.method==='POST'&&call.path==='/api/orders'){held=true;await hold;}
    return res;
  }});
  const b=await portal(f.origin,local);
  await a.add();await b.add();
  const req=a.checkout();await waitFor(()=>held);
  const first=active(local)[0].id;
  await b.checkout();
  assert.equal(createPosts(b).length,0);assert.equal(active(local)[0].id,first);
  release();await req;
  assert.equal((await f.orders(local)).length,1);
});

test('04A 超时和退款终态经GET据实呈现，不误称已付，不产生额外付款',async t=>{
  for(const terminal of ['expired','refunded']){
    const f=await fixture(t);const local=storage();let dropped=false;
    const a=await portal(f.origin,local,{after:(call,res)=>{
      if(!dropped&&call.method==='POST'&&(terminal==='expired'?call.path==='/api/orders':/\/pay$/.test(call.path))){
        dropped=true;return lost();
      }return failReadAfter(()=>dropped)(call,res);
    }});
    await a.add();await a.checkout();
    const row=(await f.orders(local))[0];assert.ok(active(local).length);
    if(terminal==='expired')f.advance(16*60*1000);
    else assert.equal((await f.http('/api/orders/'+row.id+'/refund',{},await f.hq())).status,200);
    const b=await portal(f.origin,local);
    assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
    assert.match(b.message.textContent,terminal==='expired'?/已超时/:/已退款/);
    assert.doesNotMatch(b.message.textContent,/模拟付款已完成/);
    assert.equal(active(local).length,0);
  }
});

test('04A 非演示授权拒绝只浏览，原本机待核对意图不丢、不自动POST',async t=>{
  const f=await fixture(t);const local=storage();let dropped=false;
  const a=await portal(f.origin,local,{before:call=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
  }});
  await a.add();await a.checkout();
  const rec=active(local)[0];
  const disabled=await fixture(t,{demo:false});
  const b=await portal(disabled.origin,local);
  assert.match(b.screen.innerHTML,/未获演示查单权限/);
  assert.doesNotMatch(b.screen.innerHTML,/data-retry-intent=|data-pay="/);
  await b.checkout();
  assert.equal(createPosts(b).length,0);assert.equal(payPosts(b).length,0);
  assert.deepEqual(active(local)[0],rec);
});


test('04A 已有本人演示待付款历史单继续付款也须先耐久登记原订单ID',async t=>{
  const f=await fixture(t);const local=storage();const a=await portal(f.origin,local);
  const clientId=local.getItem('hfClient');
  const created=await f.http('/api/orders',{storeId:'longxu',clientId,requestId:'example-history-intent-01',
    channel:'mini',items:[{productId:'beef-pho',sizeId:'regular',toppingIds:[],qty:1}]});
  assert.equal(created.status,200);
  let observed=false;
  const b=await portal(f.origin,local,{before:call=>{
    if(call.method==='POST'&&/\/pay$/.test(call.path)){
      const [rec]=active(local);
      assert.equal(rec.operation,'pay');assert.equal(rec.phase,'pay_pending');
      assert.equal(rec.orderId,created.data.id);assert.equal(rec.payload.requestId,'example-history-intent-01');
      observed=true;
    }
  }});
  payButton(b,created.data.id);
  await b.pay(created.data.id);
  assert.ok(observed);assert.equal(createPosts(b).length,0);assert.equal(payPosts(b).length,1);
  assert.equal((await f.sales(created.data.id)).length,1);
});

test('04A 首次服务端明确关闭/售罄拒绝保留购物袋，重刷实际菜单，恢复后由用户明确新下单',async t=>{
  for(const code of ['STORE_CLOSED','PRODUCT_SOLD_OUT']){
    const f=await fixture(t);const local=storage();
    const logged=await f.http('/api/auth/store/login',{storeId:'longxu',username:DEMO_CREDENTIALS.stores.longxu.user,password:DEMO_CREDENTIALS.stores.longxu.pass});
    assert.equal(logged.status,200);
    const token=logged.data.token;
    const change=state=>code==='STORE_CLOSED'
      ?f.http('/api/store/status',{storeId:'longxu',isOpen:state},token)
      :f.http('/api/store/sold-out',{storeId:'longxu',productId:'beef-pho',soldOut:!state},token);
    let rejected;
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(call.path==='/api/orders'&&call.method==='POST'&&res.status===409)rejected=await res.clone().json();
      return res;
    }});
    await a.add();assert.equal((await change(false)).status,200);
    await a.checkout();assert.equal(rejected.code,code);
    assert.equal(a.message.textContent,rejected.error);
    assert.equal(active(local).length,0);assert.ok(checkoutPresent(a));
    assert.match(a.screen.innerHTML,/<button type="submit" class="primary" disabled>/);
    assert.equal((await f.orders(local)).length,0);assert.equal(payPosts(a).length,0);
    assert.equal((await change(true)).status,200);
    await a.select('longxu');await a.checkout();
    assert.equal((await f.orders(local)).length,1);assert.equal(payPosts(a).length,1);
    assert.notEqual(createPosts(a)[0].body.requestId,createPosts(a)[1].body.requestId);
  }
});

test('04A 本机身份在创建响应在途时变化，旧意图保留但不续付、不显示给新演示身份',async t=>{
  const f=await fixture(t);const local=storage();let held=false,release;
  const hold=new Promise(r=>{release=r;});t.after(release);
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(!held&&call.method==='POST'&&call.path==='/api/orders'){held=true;await hold;}return res;
  }});
  await a.add();const old=a.checkout();await waitFor(()=>held);
  const rec=active(local)[0],oldClient=local.getItem('hfClient');
  local.setItem('hfClient',crypto.randomUUID());
  release();await old;
  await waitFor(()=>a.screen.innerHTML.includes('今日现切河粉菜单'));
  assert.equal(payPosts(a).length,0);
  assert.doesNotMatch(a.screen.innerHTML,new RegExp(rec.id));
  assert.ok(active(local).some(x=>x.owner.clientId===oldClient&&x.id===rec.id));
  const result=await f.http('/api/orders?channel=mini&clientId='+encodeURIComponent(oldClient));
  assert.equal(result.status,200);assert.equal(result.data.orders[0].status,'pending_payment');
  assert.equal((await f.orders(local)).length,0);
});


test('04A 创建回复丢失且整个GET链路暂时断网，页面仍冻结原购物袋，不诱导再下单',async t=>{
  const f=await fixture(t);const local=storage();let offline=false;
  const a=await portal(f.origin,local,{after:(call,res)=>{
    if(!offline&&call.method==='POST'&&call.path==='/api/orders'){offline=true;return lost();}
    if(offline&&call.method==='GET')return lost();
    return res;
  }});
  await a.add();await a.checkout();
  assert.match(a.screen.innerHTML,/原购物袋及待核对请求不会自动重发或付款/);
  assert.match(a.screen.innerHTML,/购物袋 · 待核对/);
  assert.doesNotMatch(a.screen.innerHTML,/id="checkout"|data-pay="/);
  assert.ok(active(local).length===1);
  await a.check();assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
  offline=false;await a.check();
  const row=(await f.orders(local))[0];
  payButton(a,row.id);assert.equal(payPosts(a).length,0);
});


function alterAuthorizedList(data, targetId, otherId, mode) {
  const target=data.orders.find(o=>o.id===targetId);
  const other=data.orders.find(o=>o.id===otherId);
  assert.ok(target&&other);
  if(mode==='duplicate-id') other.id=target.id;
  else if(mode==='duplicate-request') other.requestId=target.requestId;
  else if(mode==='unmarked') delete target.demoAnonymous;
  else if(mode==='wrong-owner') target.customerUserId='example-other-member';
  return data;
}
async function twoHistorical(f,local) {
  await portal(f.origin,local);
  const clientId=local.getItem('hfClient');
  const first=await f.http('/api/orders',{storeId:'longxu',clientId,requestId:'example-history-r2-target',
    channel:'mini',items:[{productId:'beef-pho',sizeId:'regular',toppingIds:[],qty:1}]});
  const second=await f.http('/api/orders',{storeId:'wanxiu',clientId,requestId:'example-history-r2-other',
    channel:'mini',items:[{productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:1}]});
  assert.equal(first.status,200);assert.equal(second.status,200);
  assert.equal((await f.http('/api/orders/'+second.data.id+'/pay',{clientId})).status,200);
  assert.equal(first.data.demoAnonymous,true);
  return {target:first.data,other:second.data};
}

for(const backend of ['json','sqlite']){
  test('04A-R2 '+backend+' 历史待付完整GET双唯一/演示归属：另一店/另一状态冲突亦只读、实际点击重核零POST',async t=>{
    const f=await fixture(t,{backend}),local=storage();
    const {target,other}=await twoHistorical(f,local);
    const initialStock=(await f.http('/api/catalog?storeId=longxu')).data.stockGrams;
    const idRx=new RegExp('data-pay="'+target.id+'"');
    for(const mode of ['duplicate-id','duplicate-request','unmarked','wrong-owner']){
      let corrupt=true;
      const b=await portal(f.origin,local,{after:async(call,res)=>{
        if(corrupt&&call.method==='GET'&&call.path.startsWith('/api/orders?')){
          return new Response(JSON.stringify(alterAuthorizedList(await res.json(),target.id,other.id,mode)),{status:200});
        }
        return res;
      }});
      assert.doesNotMatch(b.screen.innerHTML,idRx);
      if(mode!=='wrong-owner')assert.match(b.screen.innerHTML,/仅供只读核对/);
      await b.pay(target.id);
      assert.equal(payPosts(b).length,0);assert.equal(createPosts(b).length,0);
      assert.equal(active(local).length,0,'不为歧义历史单建立付款意图');
      // First render a real eligible button, then corrupt only the later GET.
      corrupt=false;await b.check();payButton(b,target.id);
      corrupt=true;await b.pay(target.id);
      assert.equal(payPosts(b).length,0);assert.equal(active(local).length,0);
      assert.doesNotMatch(b.screen.innerHTML,idRx);
      assert.equal((await f.orders(local)).find(o=>o.id===target.id).status,'pending_payment');
      assert.equal((await f.sales(target.id)).length,0);
      assert.equal((await f.http('/api/catalog?storeId=longxu')).data.stockGrams,initialStock);
    }
    // The unmodified, uniquely owned demo row remains payable by an explicit click.
    const c=await portal(f.origin,local);
    payButton(c,target.id);await c.pay(target.id);
    assert.equal(payPosts(c).length,1);assert.equal((await f.sales(target.id)).length,1);
  });
}

test('04A-R2 首次丢回的active请求即使仅requestId唯一，也不得采用被其他requestId重复占用的订单ID',async t=>{
  const f=await fixture(t),local=storage();let dropped=false;
  const a=await portal(f.origin,local,{after:(call,res)=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
    return failReadAfter(()=>dropped)(call,res);
  }});
  await a.add();await a.checkout();
  const before=active(local)[0];assert.equal(before.orderId,null);
  const actual=(await f.orders(local))[0];
  const b=await portal(f.origin,local,{after:async(call,res)=>{
    if(call.method==='GET'&&call.path.startsWith('/api/orders?')){
      const data=await res.json();
      data.orders.push({...data.orders[0],requestId:'example-different-request-r2'});
      return new Response(JSON.stringify(data),{status:200});
    }return res;
  }});
  assert.match(b.message.textContent,/不唯一或信息不一致/);
  assert.doesNotMatch(b.screen.innerHTML,/data-pay="|data-retry-intent=/);
  assert.equal(active(local)[0].orderId,null);
  await b.pay(actual.id);assert.equal(payPosts(b).length,0);
  assert.equal((await f.orders(local)).length,1);
  assert.equal((await f.sales(actual.id)).length,0);
});

test('04A-R2 另一窗口已有合法闭合墓碑但本窗口GET冲突，不误清原篮/不误报已付/不再下单',async t=>{
  const f=await fixture(t),local=storage();let initialLoss=false,offline=false,conflict=false;
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(!initialLoss&&call.method==='POST'&&call.path==='/api/orders'){
      initialLoss=offline=true;return lost();
    }
    if(call.method==='GET'&&call.path.startsWith('/api/orders?')){
      if(offline)return lost();
      if(conflict){
        const data=await res.json();
        // Same original ID, a different request ID and store: full-list
        // uniqueness must fail even though the original AND-filter still matches.
        data.orders.push({...data.orders[0],requestId:'example-other-old-request',storeId:'wanxiu'});
        return new Response(JSON.stringify(data),{status:200});
      }
    }
    return res;
  }});
  await a.add();await a.checkout();
  const row=(await f.orders(local))[0];assert.equal(row.status,'pending_payment');
  const b=await portal(f.origin,local);
  payButton(b,row.id);await b.pay(row.id);assert.equal(active(local).length,0);
  offline=false;conflict=true;await a.check();
  assert.match(a.screen.innerHTML,/旧购物袋仍待核对/);
  assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
  assert.doesNotMatch(a.screen.innerHTML,/id="checkout"/);
  await a.checkout();assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
  conflict=false;await a.check();
  assert.match(a.message.textContent,/模拟付款已完成/);
  assert.equal((await f.orders(local)).length,1);
  assert.equal((await f.sales(row.id)).length,1);
});

const KVPrefix='hfCustomerIntent:';
function localSnapshot(local){
  return Array.from({length:local.length},(_,i)=>local.key(i)).sort().map(k=>[k,local.getItem(k)]);
}
async function assertMissingAnchorBlocked(f,local,hidden=[], snapshot=true){
  assert.equal(local.getItem('hfClient'),null);
  const original=snapshot?localSnapshot(local):null;
  const env=await portal(f.origin,local);
  assert.match(env.screen.innerHTML,/今日现切河粉菜单/);
  assert.match(env.screen.innerHTML,/本机旧请求待核对或保存记录无法可靠核验/);
  assert.doesNotMatch(env.screen.innerHTML,/id="checkout"|data-pay="|data-retry-intent=/);
  for(const secret of hidden){
    assert.ok(!env.screen.innerHTML.includes(secret),'旧上下文内容不得展示');
    assert.ok(!env.message.textContent.includes(secret),'旧上下文内容不得进入提示');
  }
  await env.add();await env.checkout();await env.check();
  assert.equal(env.calls.filter(x=>x.method==='POST'||x.path.startsWith('/api/orders')).length,0);
  assert.equal(local.getItem('hfClient'),null,'不得补造替代身份锚');
  if(snapshot)assert.deepEqual(localSnapshot(local),original,'不改或空清旧journal');
  return env;
}

test('04A-R2 丢失hfClient且另一门店真实未决旧单仍在，可靠扫描全部命名空间不新建身份、无私有请求',async t=>{
  const f=await fixture(t),local=storage();let dropped=false;
  const a=await portal(f.origin,local,{after:(call,res)=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
    return failReadAfter(()=>dropped)(call,res);
  }});
  await a.select('wanxiu');await a.add();await a.checkout({note:'[示例]旧上下文备注保密'});
  const rec=active(local)[0],oldClient=local.getItem('hfClient');
  assert.equal(rec.owner.storeId,'wanxiu');
  assert.equal((await f.orders(local)).length,1);
  local.removeItem('hfClient');
  await assertMissingAnchorBlocked(f,local,[oldClient,rec.id,rec.payload.note]);
  // A missed/lost index cannot hide a surviving independent record.
  const indexKey=localSnapshot(local).find(([k])=>k.startsWith(KVPrefix)&&k.endsWith(':index'))[0];
  local.removeItem(indexKey);
  await assertMissingAnchorBlocked(f,local,[oldClient,rec.id,rec.payload.note]);
  const old=await f.http('/api/orders?channel=mini&clientId='+encodeURIComponent(oldClient));
  assert.equal(old.data.orders.length,1);assert.equal(old.data.orders[0].status,'pending_payment');
});

test('04A-R2 缺锚时悬项/局部破损/未知版本/无可靠枚举全部保守冻结',async t=>{
  const f=await fixture(t);
  const old='example-stored-owner-r2',id='example-stored-request-r2',ctx=KVPrefix+'v1:'+old+':wanxiu';
  const closed={v:1,id,owner:{portal:'customer-demo',clientId:old,storeId:'wanxiu'},operation:'checkout',
    phase:'resolved',orderId:'example-closed-order-r2',status:'paid'};
  const cases=[
    [[ctx+':index',JSON.stringify([id])]],
    [[ctx+':index','{无法解析']],
    [[ctx+':record:'+id,'{无法解析']],
    [[ctx+':record:'+id,JSON.stringify({...closed,owner:{...closed.owner,storeId:'longxu'}})]],
    [[ctx+':record:'+id,JSON.stringify({...closed,status:'pending_payment'})]],
    [[KVPrefix+'v9:'+old+':wanxiu:index','[]']],
    [[ctx+':record:wrong-encoded-id',JSON.stringify(closed)]]
  ];
  for(const rows of cases){
    const local=storage();
    for(const [k,v]of rows)local.setItem(k,v);
    await assertMissingAnchorBlocked(f,local,[old,id]);
  }
  const noEnum=storage();noEnum.key=undefined;
  await assertMissingAnchorBlocked(f,noEnum,[],false);
  const changing=storage();changing.setItem('example-unrelated-setting','keep');
  const originalKey=changing.key;let reads=0;
  changing.key=i=>{
    if(++reads===2)changing.setItem(KVPrefix+'v9:unknown:wanxiu:index','[]');
    return originalKey(i);
  };
  await assertMissingAnchorBlocked(f,changing,[],false);
});

test('04A-R2 可靠扫描完全闭合的真实墓碑才可新建本机锚，且不读/泄露旧单',async t=>{
  const f=await fixture(t),local=storage();
  const a=await portal(f.origin,local);await a.add();await a.checkout({note:'[示例]旧已关闭单备注'});
  assert.equal(active(local).length,0);assert.equal(local.records()[0].phase,'resolved');
  const oldClient=local.getItem('hfClient'),oldId=local.records()[0].id;
  const row=(await f.orders(local))[0];assert.equal(row.status,'paid');
  local.removeItem('hfClient');
  const b=await portal(f.origin,local),newClient=local.getItem('hfClient');
  assert.ok(newClient&&newClient!==oldClient);
  assert.equal(b.calls.filter(x=>x.method==='POST').length,0);
  assert.ok(b.calls.filter(x=>x.path.startsWith('/api/orders?')).every(x=>x.path.includes(encodeURIComponent(newClient))));
  assert.doesNotMatch(b.screen.innerHTML,new RegExp(oldId));
  assert.ok(!b.screen.innerHTML.includes(row.number));
  await b.add();await b.checkout();assert.equal((await f.orders(local)).length,1);
});

test('04A-R2 存在明确合法的不同hfClient时仍各自隔离，旧未知journal不被读取为新人的业务',async t=>{
  const f=await fixture(t),local=storage();let dropped=false;
  const a=await portal(f.origin,local,{before:call=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
  }});
  await a.add();await a.checkout({note:'[示例]旧身份私有备注'});
  const old=active(local)[0],oldClient=local.getItem('hfClient');
  const newClient=crypto.randomUUID();local.setItem('hfClient',newClient);
  const b=await portal(f.origin,local);
  assert.equal(local.getItem('hfClient'),newClient);
  assert.ok(!b.screen.innerHTML.includes(old.id)&&!b.screen.innerHTML.includes(oldClient)&&!b.screen.innerHTML.includes(old.payload.note));
  assert.ok(b.calls.filter(x=>x.path.startsWith('/api/orders?')).every(x=>x.path.includes(encodeURIComponent(newClient))));
  await b.add();await b.checkout();assert.equal((await f.orders(local)).length,1);
  assert.ok(active(local).some(r=>r.id===old.id&&r.owner.clientId===oldClient));
});


async function exampleHistorical(f,local,requestId,storeId='longxu'){
  const res=await f.http('/api/orders',{storeId,clientId:local.getItem('hfClient'),requestId,
    channel:'mini',items:[{productId:'beef-pho',sizeId:'regular',toppingIds:[],qty:1}]});
  assert.equal(res.status,200);
  return res.data;
}
function assertReadOnlyBusiness(env){
  const html=env.screen.innerHTML;
  const addButtons=html.match(/<button[^>]*data-add-btn[^>]*>/g)||[];
  assert.ok(addButtons.length>0,'保留公开菜单');
  assert.ok(addButtons.every(b=>/\bdisabled\b/.test(b)),'所有加购控件均禁用');
  assert.doesNotMatch(html,/id="checkout"|data-pay="|data-retry-intent=|data-minus=|data-plus=/);
  assert.match(html,/id="refresh-intent"/);
}
const orderGET=call=>call.method==='GET'&&call.path.startsWith('/api/orders?');

for(const backend of ['json','sqlite']){
  test('04A-R3 '+backend+' 当前店历史待付不明冻结所有业务：旧结账画面重新读、保篮、不新意图，恢复只下单一次',async t=>{
    const f=await fixture(t,{backend}),local=storage();
    const {target,other}=await twoHistorical(f,local);
    const valid=await exampleHistorical(f,local,'example-r3-valid-pending');
    let conflict='';
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(conflict&&orderGET(call)){
        const altered=alterAuthorizedList(await res.json(),target.id,other.id,conflict);
        return new Response(JSON.stringify(altered),{status:200});
      }
      return res;
    }});
    // Both real history buttons are available before the changed server view.
    payButton(a,valid.id);payButton(a,target.id);
    await a.add('tomato-pho','regular',['greens']);
    assert.ok(checkoutPresent(a));
    const saved=localSnapshot(local);
    const initialStock=(await f.http('/api/catalog?storeId=longxu')).data.stockGrams;
    const expectedItems=[{productId:'tomato-pho',sizeId:'regular',toppingIds:['greens'],qty:1}];
    // The already rendered checkout handler still gets an actual submit
    // event, but a current GET finds a newly unconfirmed pending row.
    conflict='duplicate-request';
    const beforeSubmit=a.calls.length;
    await a.checkout();
    assert.ok(a.calls.slice(beforeSubmit).some(orderGET),'结账入口先发新鲜GET');
    assert.equal(createPosts(a).length,0);assert.equal(payPosts(a).length,0);
    assert.deepEqual(localSnapshot(local),saved,'未创建任何新意图/尝试编号');
    assertReadOnlyBusiness(a);
    assert.match(a.screen.innerHTML,/仅供只读核对/);
    assert.match(a.screen.innerHTML,/购物袋[\s\S]*× 1/);
    // A different, otherwise valid paid action must also be unavailable
    // while this store has an unresolved historical pending order.
    await a.pay(valid.id);
    assert.equal(payPosts(a).length,0);assert.deepEqual(localSnapshot(local),saved);
    for(const mode of ['unmarked','duplicate-id']){
      conflict=mode;
      const b=await portal(f.origin,local,{after:async(call,res)=>orderGET(call)
        ?new Response(JSON.stringify(alterAuthorizedList(await res.json(),target.id,other.id,mode)),{status:200}):res});
      assertReadOnlyBusiness(b);assert.match(b.screen.innerHTML,/仅供只读核对/);
      await b.add();await b.checkout();await b.pay(valid.id);
      assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
      assert.deepEqual(localSnapshot(local),saved);
    }
    assert.equal((await f.orders(local)).length,3);
    assert.equal((await f.sales(valid.id)).length,0);
    assert.equal((await f.sales(target.id)).length,0);
    assert.equal((await f.http('/api/catalog?storeId=longxu')).data.stockGrams,initialStock);
    conflict='';await a.check();
    assert.ok(checkoutPresent(a));payButton(a,valid.id);
    await a.checkout();
    assert.equal(createPosts(a).length,1);assert.deepEqual(createPosts(a)[0].body.items,expectedItems);
    assert.equal(payPosts(a).length,1);assert.equal(active(local).length,0);
    const rows=await f.orders(local), created=rows.find(r=>r.requestId===createPosts(a)[0].body.requestId);
    assert.equal(rows.length,4);assert.equal(created.status,'paid');assert.equal((await f.sales(created.id)).length,1);
    assert.equal((await f.http('/api/catalog?storeId=longxu')).data.stockGrams,initialStock-200);
  });
}

test('04A-R3 原本机重试/待付按钮同样重核本店其他未确证待付，未解不得发送；恢复沿用原意图',async t=>{
  const f=await fixture(t),local=storage();let dropped=false,conflict=false;
  const a=await portal(f.origin,local,{before:call=>{
    if(!dropped&&call.method==='POST'&&call.path==='/api/orders'){dropped=true;return lost();}
  }});
  await a.add();await a.checkout();
  const record=active(local)[0];assert.equal(record.phase,'create_pending');
  assert.equal((await f.orders(local)).length,0);
  const other=await exampleHistorical(f,local,'example-r3-ambiguous-pending');
  const b=await portal(f.origin,local,{after:async(call,res)=>{
    if(conflict&&orderGET(call)){
      const data=await res.json();
      delete data.orders.find(o=>o.id===other.id).demoAnonymous;
      return new Response(JSON.stringify(data),{status:200});
    }return res;
  }});
  assert.match(b.screen.innerHTML,new RegExp('data-retry-intent="'+record.id+'"'));
  const old=localSnapshot(local);
  conflict=true;await b.retry(record.id);
  assert.equal(b.calls.filter(c=>c.method==='POST').length,0);
  assert.deepEqual(localSnapshot(local),old);
  assertReadOnlyBusiness(b);assert.match(b.screen.innerHTML,/购物袋 · 待核对/);
  conflict=false;await b.check();await b.retry(record.id);
  assert.equal(createPosts(b).length,1);assert.deepEqual(createPosts(b)[0].body,record.payload);
  assert.equal(payPosts(b).length,0);
  const known=active(local)[0], row=(await f.orders(local)).find(o=>o.id===known.orderId);
  assert.equal(known.phase,'order_known');payButton(b,row.id);
  const unchanged=localSnapshot(local);
  conflict=true;await b.pay(row.id);
  assert.equal(payPosts(b).length,0);assert.deepEqual(localSnapshot(local),unchanged);
  assertReadOnlyBusiness(b);assert.equal((await f.sales(row.id)).length,0);
  conflict=false;await b.check();payButton(b,row.id);await b.pay(row.id);
  assert.equal(payPosts(b).length,1);assert.equal((await f.sales(row.id)).length,1);
  assert.equal((await f.orders(local)).length,2);assert.equal(active(local).length,0);
});

for(const backend of ['json','sqlite']){
  test('04A-R3 '+backend+' 首次创建合法回包后先耐久原ID再新GET：待付歧义/失读均停止自动模拟付款',async t=>{
    const f=await fixture(t,{backend});
    for(const mode of ['conflict','network','payload']){
      const local=storage();let created=null,verifiedGET=false,blocked=false;
      const a=await portal(f.origin,local,{after:async(call,res)=>{
        if(call.method==='POST'&&call.path==='/api/orders'){
          assert.equal(res.status,200);created=await res.clone().json();blocked=true;
        }else if(blocked&&orderGET(call)){
          const known=active(local)[0];
          assert.equal(known.phase,'order_known');assert.equal(known.orderId,created.id);
          verifiedGET=true;
          if(mode==='network')return lost();
          const data=await res.json(),row=data.orders.find(o=>o.id===created.id);
          assert.ok(row);
          if(mode==='conflict')delete row.demoAnonymous;
          else row.note='[示例]载荷不一致';
          return new Response(JSON.stringify(data),{status:200});
        }return res;
      }});
      await a.add();await a.checkout();assert.ok(verifiedGET);
      assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
      const known=active(local)[0];assert.equal(known.phase,'order_known');assert.equal(known.orderId,created.id);
      assertReadOnlyBusiness(a);
      assert.doesNotMatch(a.message.textContent,/模拟付款已完成/);
      assert.equal((await f.orders(local)).length,1);
      assert.equal((await f.sales(created.id)).length,0);
      blocked=false;await a.check();assert.equal(payPosts(a).length,0);
      payButton(a,created.id);await a.pay(created.id);
      assert.equal(payPosts(a).length,1);assert.equal(createPosts(a).length,1);
      assert.equal((await f.sales(created.id)).length,1);
    }
  });
}

test('04A-R3 不相干的他店未决/旧终态缺标记不误锁，当前真实唯一历史待付可明确付款与新购',async t=>{
  const f=await fixture(t),local=storage();await portal(f.origin,local);
  const target=await exampleHistorical(f,local,'example-r3-confirmed-history');
  const other=await exampleHistorical(f,local,'example-r3-other-pending','wanxiu');
  const closed=await exampleHistorical(f,local,'example-r3-old-terminal');
  assert.equal((await f.http('/api/orders/'+closed.id+'/pay',{clientId:local.getItem('hfClient')})).status,200);
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(orderGET(call)){
      const data=await res.json();
      delete data.orders.find(o=>o.id===other.id).demoAnonymous;
      const old=data.orders.find(o=>o.id===closed.id);
      delete old.demoAnonymous;
      // Ambiguity confined to terminal history, unrelated to current
      // pending identifiers, must not lock today's unrelated purchase.
      data.orders.push({...old});
      return new Response(JSON.stringify(data),{status:200});
    }return res;
  }});
  payButton(a,target.id);
  await a.pay(target.id);assert.equal(payPosts(a).length,1);
  await a.add();assert.ok(checkoutPresent(a));await a.checkout();
  assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,2);
  const rows=await f.orders(local);assert.equal(rows.length,4);
  assert.equal(rows.find(o=>o.id===other.id).status,'pending_payment');
  assert.equal((await f.sales(target.id)).length,1);
  assert.equal((await f.sales(closed.id)).length,1);
});

test('04A-R3 新鲜GET在途期间换店或本机身份变化，不得新建意图/下单/续付',async t=>{
  const f=await fixture(t);
  for(const kind of ['store','identity']){
    const local=storage();let holdRead=false,held=false,release;
    const hold=new Promise(r=>{release=r;});t.after(release);
    const a=await portal(f.origin,local,{after:async(call,res)=>{
      if(holdRead&&!held&&orderGET(call)){held=true;await hold;}return res;
    }});
    await a.add();assert.ok(checkoutPresent(a));holdRead=true;
    const old=a.checkout();await waitFor(()=>held);
    const oldClient=local.getItem('hfClient');
    if(kind==='store')await a.select('wanxiu');
    else local.setItem('hfClient',crypto.randomUUID());
    release();await old;
    await waitFor(()=>a.screen.innerHTML.includes('今日现切河粉菜单'));
    assert.equal(createPosts(a).length,0);assert.equal(payPosts(a).length,0);
    assert.equal(local.records().length,0);
    const prior=await f.http('/api/orders?channel=mini&clientId='+encodeURIComponent(oldClient));
    assert.equal(prior.data.orders.length,0);
    if(kind==='store')assert.match(a.screen.innerHTML,/<option value="wanxiu" selected>/);
    else assert.notEqual(local.getItem('hfClient'),oldClient);
  }
});

test('04A-R3 新鲜GET确认原单已真实进入模拟付态，只收口原意图不另发付款POST',async t=>{
  const f=await fixture(t),local=storage();let known;
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(call.method==='POST'&&call.path==='/api/orders'){
      known=await res.clone().json();
      // An independent authorized demo action concluded this same order.
      const done=await f.http('/api/orders/'+known.id+'/pay',{clientId:local.getItem('hfClient')});
      assert.equal(done.status,200);assert.equal(done.data.status,'paid');
    }return res;
  }});
  await a.add();await a.checkout();
  assert.equal(createPosts(a).length,1);assert.equal(payPosts(a).length,0);
  assert.equal(active(local).length,0);assert.match(a.message.textContent,/模拟付款已完成/);
  assert.equal((await f.orders(local)).length,1);assert.equal((await f.sales(known.id)).length,1);
});

test('04A-R3 创建后核对GET在途换门店，旧ID耐久保留、原回包不得自动续付或覆盖新店',async t=>{
  const f=await fixture(t),local=storage();let created,held=false,release;
  const hold=new Promise(r=>{release=r;});t.after(release);
  const a=await portal(f.origin,local,{after:async(call,res)=>{
    if(call.method==='POST'&&call.path==='/api/orders')created=await res.clone().json();
    else if(created&&!held&&orderGET(call)){
      held=true;assert.equal(active(local)[0].orderId,created.id);await hold;
    }return res;
  }});
  await a.add();const old=a.checkout();await waitFor(()=>held);
  const rec=active(local)[0];assert.equal(rec.phase,'order_known');
  await a.select('wanxiu');
  const html=a.screen.innerHTML,msg=a.message.textContent;
  release();await old;
  assert.equal(a.screen.innerHTML,html);assert.equal(a.message.textContent,msg);
  assert.equal(payPosts(a).length,0);assert.equal(createPosts(a).length,1);
  assert.deepEqual(active(local)[0],rec);
  assert.equal((await f.orders(local))[0].status,'pending_payment');
  assert.equal((await f.sales(created.id)).length,0);
  await a.select('longxu');payButton(a,created.id);
  assert.equal(payPosts(a).length,0);
});
