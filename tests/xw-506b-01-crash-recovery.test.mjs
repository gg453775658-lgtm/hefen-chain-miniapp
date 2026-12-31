import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { hashPassword } from '../server/auth.mjs';
import { openReadOnlyDatabase } from '../server/db/index.mjs';
const childFile=fileURLToPath(new URL('./xw-506b-01-server-fixture.mjs',import.meta.url));
const SAMPLE='[示例] XW-506B-01';
const DAY1='2026-12-16T03:00:00.000Z',DAY2='2026-12-17T03:00:00.000Z';
const LX='longxu',WX='wanxiu';
const roles={customer:[{role:'customer'}],other:[{role:'customer'}],finance:[{role:'hq_finance'}],
  lx:[{role:'store_manager',storeId:LX}],wx:[{role:'store_manager',storeId:WX}],supply:[{role:'hq_supply'}],courier:[{role:'courier'}]};
const body=(id,storeId=LX)=>({storeId,clientId:'xw506b01-fixture-client',requestId:'xw506b01-'+id,channel:'mini',diningType:'pickup',
  items:[{productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:1}],note:SAMPLE});
const key=(h,k)=>({...h,'idempotency-key':'xw506b01-'+k});
const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
async function message(c,type){
  let timer,receive,exit;
  try{return await new Promise((resolve,reject)=>{
    receive=m=>{if(m?.type===type) resolve(m);};
    exit=(code,signal)=>reject(Error('child exited before '+type+': '+code+'/'+signal));
    c.on('message',receive);c.once('exit',exit);
    timer=setTimeout(()=>{c.off('message',receive);reject(Error('child message timeout '+type));},30000);
  });}finally{clearTimeout(timer);c.off('message',receive);c.off('exit',exit);}
}
async function harness(t){
  const dir=mkdtempSync(join(tmpdir(),'xw506b01-'));
  const dbPath=join(dir,'drill.sqlite'),lock=join(dir,'server.lock');
  const users=Object.fromEntries(Object.entries(roles).map(([name,roleScopes])=>{
    const password=randomBytes(24).toString('hex');
    return [name,{password,registration:{id:'usr-xw506b01-'+name,username:'fixture-xw506b01-'+name,
      displayName:SAMPLE+' '+name,passwordHash:hashPassword(password),roleScopes}}];
  }));
  let ch,origin,clock=DAY1,mock=true,childPid;
  t.after(async()=>{
    if(ch&&ch.exitCode===null&&ch.signalCode===null){const ended=once(ch,'exit');ch.kill('SIGKILL');await ended;}
    rmSync(dir,{recursive:true,force:true});
  });
  const start=async()=>{
    const started=performance.now();
    ch=fork(childFile,[],{cwd:dir,execArgv:[],env:{TMPDIR:tmpdir(),XW506B_CHILD_FIXTURE:JSON.stringify({dir,clock,mock,users:Object.values(users).map(p=>p.registration)})},
      stdio:['ignore','ignore','inherit','ipc']});
    const ready=await message(ch,'ready');childPid=ready.pid;origin='http://127.0.0.1:'+ready.port;
    assert.equal(childPid,ch.pid);
    assert.equal(ready.pragmas.journalMode,'wal');assert.equal(ready.pragmas.synchronous,'FULL');
    assert.equal(ready.pragmas.foreignKeys,true);
    assert.equal(JSON.parse(readFileSync(lock,'utf8')).pid,childPid);
    const health=ok(await call('/api/health'));assert.equal(health.storage.backend,'sqlite');
    assert.ok(readonly(db=>db.get("SELECT COUNT(*) AS n FROM schema_migrations WHERE filename='010_settlement_reversals.sql'").n) === 1,'migration 010 is installed');
    return Math.round(performance.now()-started);
  };
  async function call(path,b,h={}){
    const r=await fetch(origin+path,b===undefined?{headers:h,signal:AbortSignal.timeout(30_000)}:{method:'POST',headers:{...h,'content-type':'application/json'},body:JSON.stringify(b),signal:AbortSignal.timeout(30_000)});
    return {status:r.status,data:await r.json()};
  }
  const login=async(name,storeId=null)=>{
    const p=users[name];
    const r=ok(await call(storeId?'/api/auth/store/login':'/api/auth/login',
      {username:p.registration.username,password:p.password,...(storeId?{storeId}:{})}));
    assert.equal(r.userId,p.registration.id);
    return {authorization:'Bearer '+r.token};
  };
  const readonly=fn=>{const db=openReadOnlyDatabase({path:dbPath});try{return fn(db);}finally{db.close();}};
  const at=async iso=>{clock=iso;const ack=message(ch,'clock');ch.send({type:'clock',iso});await ack;};
  const cleanStop=async()=>{const old=ch;const exited=once(old,'exit',{signal:AbortSignal.timeout(30_000)});old.send({type:'close'});const [code,signal]=await exited;
    assert.equal(code,0);assert.equal(signal,null);assert.equal(existsSync(lock),false);};
  const crash=async(label,path,b,h,mode='committed',preCheck=null,afterCheck=null)=>{
    const marker=randomBytes(8).toString('hex'),file=join(dir,'stage-'+marker+'.json');
    const countWrites=()=>readonly(db=>JSON.parse(db.get("SELECT metadata_json FROM organizations WHERE id='org-xunwei'").metadata_json).businessWriteCount??0);
    const priorWrites=countWrites();
    // Deliberately do not use a body or a result ID from the withheld response.
    const response=fetch(origin+path,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(75_000),
      headers:{...h,'content-type':'application/json','x-xw506b-fixture':marker,'x-xw506b-phase':mode},body:JSON.stringify(b)})
      .then(r=>({receivedHeaders:true,status:r.status}),err=>({receivedHeaders:false,networkCode:err.cause?.code,abort:err.name}));
    const deadline=performance.now()+30000;
    while(!existsSync(file)&&performance.now()<deadline) await delay(15);
    assert.ok(existsSync(file),label+' actual stop point reached');
    const stage=JSON.parse(readFileSync(file,'utf8'));
    assert.equal(stage.pid,childPid);
    assert.equal(stage.phase,mode==='precommit'?'uncommitted-order-insert':'committed-response-not-sent');
    assert.equal(stage.nativeTransaction,mode==='precommit');
    if(mode==='committed'){
      assert.equal(stage.readyStatus,200);
      assert.equal(stage.businessWriteCount,priorWrites+1);
      assert.equal(countWrites(),stage.businessWriteCount,'durable legit business transaction visible to independent connection before kill');
    }else{assert.equal(countWrites(),priorWrites);}
    if(preCheck) preCheck(stage);
    const old=ch,oldPid=childPid,started=performance.now(),exited=once(old,'exit');
    assert.equal(old.kill('SIGKILL'),true);
    const [code,signal]=await exited;
    assert.equal(code,null);assert.equal(signal,'SIGKILL');
    const outcome=await response;assert.equal(outcome.receivedHeaders,false,JSON.stringify(outcome));
    assert.ok(['UND_ERR_SOCKET','ECONNRESET'].includes(outcome.networkCode),JSON.stringify(outcome));
    assert.equal(JSON.parse(readFileSync(lock,'utf8')).pid,oldPid,'real stale lock is left by killed process');
    const startupMs=await start();
    assert.notEqual(childPid,oldPid);
    if(afterCheck) await afterCheck();
    t.diagnostic(label+': actual SIGKILL; phase='+stage.phase+'; restart-health-ms='+startupMs+'; restart+verification-ms='+Math.round(performance.now()-started));
  };
  await start();
  return {call,login,readonly,at,crash,cleanStop,start,disableMock:()=>{mock=false;},enableMock:()=>{mock=true;},users};
}
const tableCount=(db,table,condition='1',params=[])=>db.get('SELECT COUNT(*) n FROM '+table+' WHERE '+condition,params).n;
const queryOrder=async(ctx,customer,id)=>{
  const rows=ok(await ctx.call('/api/orders?channel=mini',undefined,customer)).orders.filter(o=>o.requestId==='xw506b01-'+id);
  assert.equal(rows.length,1);return rows[0];
};
const paidCount=(ctx,id)=>ctx.readonly(db=>db.get("SELECT COUNT(*) n FROM payment_transactions p JOIN payment_intents i ON i.id=p.payment_intent_id WHERE i.order_id=?",[id]).n);
test('XW-506B-01 单实例真实SIGKILL：提交前回滚/回包未知后查证，零重复订单、收退款、签收、结算与冲正；会话重启保全',async t=>{
  const ctx=await harness(t);
  const customer=await ctx.login('customer'),other=await ctx.login('other'),revoked=await ctx.login('customer');
  let finance=await ctx.login('finance');
  const lx=await ctx.login('lx',LX),wx=await ctx.login('wx',WX),supply=await ctx.login('supply'),courier=await ctx.login('courier');
  ok(await ctx.call('/api/auth/logout',{},revoked));
  const balances=(storeId)=>ctx.readonly(db=>db.all('SELECT ingredient_id,on_hand_qty,reserved_qty,available_qty FROM inventory_balances WHERE store_id=? ORDER BY ingredient_id',[storeId]));
  const opening=balances(LX),openingOther=balances(WX);
  assert.ok(opening.length>0 && openingOther.length>0);
  const before=ctx.readonly(db=>({orders:tableCount(db,'orders'),res:tableCount(db,'inventory_reservations'),idem:tableCount(db,'idempotency_keys')}));
  await ctx.crash('before-commit-order','/api/orders',body('unfinished'),customer,'precommit',stage=>{
    assert.equal(stage.changes,1);assert.equal(stage.inTxOrderCount,before.orders+1);
    assert.equal(ctx.readonly(db=>tableCount(db,'orders')),before.orders,'uncommitted child row invisible to separate reader');
  },async()=>{
    const current=ctx.readonly(db=>({orders:tableCount(db,'orders'),res:tableCount(db,'inventory_reservations'),idem:tableCount(db,'idempotency_keys')}));
    assert.deepEqual(current,before);assert.deepEqual(balances(LX),opening);
    assert.equal((await ctx.call('/api/auth/me',undefined,customer)).status,200);
    assert.equal((await ctx.call('/api/auth/me',undefined,revoked)).status,401);
    assert.equal(ok(await ctx.call('/api/orders?channel=mini',undefined,customer)).orders.length,0);
  });
  const retried=ok(await ctx.call('/api/orders',body('unfinished'),customer));
  assert.ok(retried.id);
  let committedOrder;
  await ctx.crash('committed-order-response-unknown','/api/orders',body('committed'),customer,'committed',null,async()=>{
    committedOrder=await queryOrder(ctx,customer,'committed');
    assert.equal(committedOrder.storeId,LX);
    assert.equal(committedOrder.customerUserId,ctx.users.customer.registration.id);
    assert.equal(ok(await ctx.call('/api/orders',body('committed'),customer)).id,committedOrder.id);
    assert.equal(ok(await ctx.call('/api/orders?channel=mini',undefined,other)).orders.length,0);
  });
  const afterOrder=ctx.readonly(db=>db.all('SELECT * FROM inventory_reservations WHERE order_id=? ORDER BY id',[committedOrder.id]));
  assert.ok(afterOrder.length>0);
  await ctx.crash('committed-payment-response-unknown','/api/orders/'+committedOrder.id+'/pay',{},key(customer,'pay'),'committed',null,async()=>{
    const o=await queryOrder(ctx,customer,'committed');assert.equal(o.status,'paid');assert.equal(paidCount(ctx,o.id),1);
    assert.equal(ok(await ctx.call('/api/orders/'+o.id+'/pay',{},key(customer,'pay'))).id,o.id);
    assert.equal(paidCount(ctx,o.id),1);
    assert.equal(ctx.readonly(db=>tableCount(db,'ledger_entries',"source_id=? AND account_type='retail_revenue'",[o.id])),1);
  });
  await ctx.crash('committed-refund-response-unknown','/api/orders/'+committedOrder.id+'/refund',{reason:SAMPLE},key(finance,'refund'),'committed',null,async()=>{
    const o=await queryOrder(ctx,customer,'committed');assert.equal(o.status,'refunded');
    assert.equal(ctx.readonly(db=>tableCount(db,'refunds','order_id=?',[o.id])),1);
    ok(await ctx.call('/api/orders/'+o.id+'/refund',{reason:SAMPLE},key(finance,'refund')));
    assert.equal(ctx.readonly(db=>tableCount(db,'refunds','order_id=?',[o.id])),1);
  });
  ok(await ctx.call('/api/orders/'+retried.id+'/pay',{},key(customer,'confirmed-pay')));
  const po=ok(await ctx.call('/api/procurement',{storeId:LX,requestId:'xw506b01-po-intent',items:[{productId:'rice-pho',qty:1}]},lx));
  const p='/api/supply/orders/'+po.id;
  ok(await ctx.call(p+'/approval',{action:'approve'},supply));
  ok(await ctx.call(p+'/pay',{action:'wallet'},lx));
  ok(await ctx.call(p+'/dispatch',{action:'pack'},supply));
  ok(await ctx.call(p+'/dispatch',{action:'dispatch'},supply));
  ok(await ctx.call(p+'/dispatch',{action:'arrive',nodeId:LX+'-hub'},courier));
  ok(await ctx.call(p+'/dispatch',{action:'deliver'},courier));
  const rx={items:[{productId:'rice-pho',acceptedQty:1}],note:SAMPLE,receiptStage:'initial'};
  const otherStock=ctx.readonly(db=>db.all('SELECT * FROM inventory_balances WHERE store_id=? ORDER BY ingredient_id',[WX]));
  await ctx.crash('committed-receipt-response-unknown',p+'/receipt',rx,key(lx,'receipt'),'committed',null,async()=>{
    assert.equal(ctx.readonly(db=>tableCount(db,'purchase_receipts','purchase_order_id=?',[po.id])),1);
    assert.equal(ctx.readonly(db=>db.get('SELECT received_qty FROM purchase_items WHERE purchase_order_id=?',[po.id]).received_qty),1);
    ok(await ctx.call(p+'/receipt',rx,key(lx,'receipt')));
    assert.equal(ctx.readonly(db=>tableCount(db,'purchase_receipts','purchase_order_id=?',[po.id])),1);
    assert.deepEqual(ctx.readonly(db=>db.all('SELECT * FROM inventory_balances WHERE store_id=? ORDER BY ingredient_id',[WX])),otherStock);
  });
  await ctx.at(DAY2);finance=await ctx.login('finance');
  let batch;
  await ctx.crash('committed-settlement-response-unknown','/api/hq/settle',{date:DAY2.slice(0,10)},key(finance,'settle'),'committed',null,async()=>{
    const v=ok(await ctx.call('/api/hq?date='+DAY2.slice(0,10),undefined,finance));
    batch=v.batches.find(b=>b.storeId===LX);assert.ok(batch);assert.equal(batch.netFen,retried.totalFen);
    assert.equal(ok(await ctx.call('/api/hq/settle',{date:DAY2.slice(0,10)},key(finance,'settle'))).batches[0].id,batch.id);
    assert.equal(ctx.readonly(db=>tableCount(db,'settlement_batches',"status='settled' AND store_id=?",[LX])),1);
    assert.equal(ctx.readonly(db=>db.get('SELECT SUM(amount_fen) n FROM settlement_items WHERE settlement_batch_id=?',[batch.id]).n),batch.netFen);
  });
  const reversePath='/api/hq/settlements/'+batch.id+'/reverse',reason={reasonCode:'RECONCILIATION_ERROR'};
  await ctx.crash('committed-reversal-response-unknown',reversePath,reason,key(finance,'reverse'),'committed',null,async()=>{
    const v=ok(await ctx.call('/api/hq?date='+DAY2.slice(0,10),undefined,finance));assert.equal(v.reversals.length,1);
    assert.equal(v.reversals[0].originalBatchId,batch.id);assert.equal(v.reversals[0].deltaFen,-batch.netFen);
    assert.equal(ok(await ctx.call(reversePath,reason,key(finance,'reverse'))).reversal.id,v.reversals[0].id);
    assert.equal(ctx.readonly(db=>tableCount(db,'settlement_reversals','original_batch_id=?',[batch.id])),1);
  });
  // Independent fixed [示例] menu oracle: one of two 16元 tomato bowls remains sold;
  // rice −200 g + one 10 kg procurement case, greens −30 g. Refunded bowl restores exactly once.
  const expectedDeltas={'rice-pho':9800,greens:-30};
  assert.ok(Object.keys(expectedDeltas).every(k=>opening.some(r=>r.ingredient_id===k)));
  assert.deepEqual(balances(LX),opening.map(r=>({...r,on_hand_qty:r.on_hand_qty+(expectedDeltas[r.ingredient_id]??0),
    available_qty:r.available_qty+(expectedDeltas[r.ingredient_id]??0)})));
  assert.deepEqual(balances(WX),openingOther);
  ctx.readonly(db=>{
    const pays=db.all("SELECT i.order_id,p.amount_fen,p.is_simulated FROM payment_transactions p JOIN payment_intents i ON i.id=p.payment_intent_id WHERE i.biz_type='retail_order' ORDER BY i.order_id");
    assert.deepEqual(pays,[retried.id,committedOrder.id].sort().map(order_id=>({order_id,amount_fen:1600,is_simulated:1})));
    const r=db.get('SELECT id,order_id,amount_fen,is_simulated FROM refunds');assert.equal(r.order_id,committedOrder.id);assert.equal(r.amount_fen,1600);assert.equal(r.is_simulated,1);
    const lines=db.all("SELECT source_id,amount_fen,is_simulated FROM ledger_entries WHERE account_type IN ('retail_revenue','retail_refund')");
    assert.deepEqual(lines.sort((a,b)=>a.source_id.localeCompare(b.source_id)),[[retried.id,1600],[committedOrder.id,1600],[r.id,-1600]]
      .map(([source_id,amount_fen])=>({source_id,amount_fen,is_simulated:1})).sort((a,b)=>a.source_id.localeCompare(b.source_id)));
    assert.equal(batch.netFen,1600);
  });
  assert.equal(ctx.readonly(db=>tableCount(db,'orders')),2);
  assert.equal(ctx.readonly(db=>db.get("SELECT COUNT(*) n FROM payment_transactions p JOIN payment_intents i ON i.id=p.payment_intent_id WHERE i.biz_type='retail_order'").n),2);
  assert.equal(ctx.readonly(db=>tableCount(db,'refunds')),1);
  assert.equal(ctx.readonly(db=>tableCount(db,'purchase_receipts')),1);
  assert.equal(ctx.readonly(db=>tableCount(db,'settlement_batches',"status='settled'")),1);
  assert.equal(ctx.readonly(db=>tableCount(db,'settlement_reversals')),1);
  assert.equal(ctx.readonly(db=>tableCount(db,'idempotency_keys',"status='in_progress'")),0);
  assert.equal(ctx.readonly(db=>db.get('PRAGMA integrity_check').integrity_check),'ok');
  assert.deepEqual(ctx.readonly(db=>db.all('PRAGMA foreign_key_check')),[]);
  t.diagnostic('longxu rice +9800 g, greens -30 g; other store unchanged; retail +1600/+1600/-1600 fen; confirmed orders retained 2/2; payment transactions 2; refunds 1; receipts 1; settlement batch 1; reversal 1; confirmed lost=0; unknown responses verified by original intent');
  await ctx.cleanStop();
});

test('XW-506B-01 普通重启保持合法SQLite会话，关闭模拟微信重启旧会话不复活',async t=>{
  const ctx=await harness(t);
  const customer=await ctx.login('customer'),revoked=await ctx.login('customer');
  ok(await ctx.call('/api/auth/logout',{},revoked));
  const m=ok(await ctx.call('/api/auth/wechat/login',{code:'xw506b01-mock-identity'}));
  assert.equal(m.simulated,true);
  const mh={authorization:'Bearer '+m.token};
  await ctx.cleanStop();await ctx.start();
  assert.equal((await ctx.call('/api/auth/me',undefined,customer)).status,200);
  assert.equal((await ctx.call('/api/auth/me',undefined,revoked)).status,401);
  assert.equal((await ctx.call('/api/auth/me',undefined,mh)).status,200);
  await ctx.cleanStop();ctx.disableMock();await ctx.start();
  assert.equal((await ctx.call('/api/auth/me',undefined,mh)).status,401);
  assert.equal((await ctx.call('/api/auth/wechat/login',{code:'xw506b01-mock-identity'})).status,503);
  await ctx.cleanStop();ctx.enableMock();await ctx.start();
  assert.equal((await ctx.call('/api/auth/me',undefined,mh)).status,401);
  assert.equal((await ctx.call('/api/auth/me',undefined,customer)).status,200);
  assert.equal((await ctx.call('/api/auth/me',undefined,revoked)).status,401);
  assert.equal(ok(await ctx.call('/api/auth/wechat/login',{code:'xw506b01-mock-identity'})).userId,m.userId);
  await ctx.cleanStop();
});
