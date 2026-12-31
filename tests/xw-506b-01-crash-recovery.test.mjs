import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { hashPassword } from '../server/auth.mjs';
import { redactSensitiveText } from '../server/audit.mjs';
import { openReadOnlyDatabase } from '../server/db/index.mjs';
const childFile=fileURLToPath(new URL('./xw-506b-01-server-fixture.mjs',import.meta.url));
const SAMPLE='[示例] XW-506B-01';
const DAY1='2026-12-16T03:00:00.000Z',DAY2='2026-12-17T03:00:00.000Z';
const LX='longxu',WX='wanxiu',ORG='org-xunwei';
const businessActions=['order.create','order.pay','order.refund','supply.receipt.initial','hq.settle','hq.settlement.reverse'];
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
  let ch,origin,clock=DAY1,mock=true,childPid,expectedRestartWrites=null;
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
    await assertHealthy();
    if(expectedRestartWrites!==null) assert.equal(countWrites(),expectedRestartWrites,'ordinary restart must not change the count except an explicitly expected security revocation');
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
  const countWrites=()=>readonly(db=>JSON.parse(db.get('SELECT metadata_json FROM organizations WHERE id=?',[ORG]).metadata_json).businessWriteCount??0);
  // Verify the actual local recovery status, not just HTTP transport success.
  async function assertHealthy(){
    const h=ok(await call('/api/health'));
    assert.equal(h.storage.backend,'sqlite');
    assert.equal(h.mode,'simulation');
    assert.equal(h.businessDate,clock.slice(0,10)); // both fixed clocks are 11:00 Asia/Shanghai
    assert.equal(h.healthy,true);
    assert.equal(h.audit.enabled,true);
    assert.equal(h.audit.healthy,true);
    assert.equal(h.audit.compensation.enabled,true);
    assert.equal(h.audit.compensation.healthy,true);
    assert.equal(h.security.healthy,true);
    assert.equal(h.security.compatRevocation.healthy,true);
    for(const [obj,names] of [[h.audit,['failCount','consecutiveFailures','unpersistedCompensationCount','corruptCompensationCount']],
      [h.audit.compensation,['pendingCount','unpersistedCount','corruptRecordCount','writeFailCount','consecutiveWriteFailures']],
      [h.security.compatRevocation,['pendingCount','pendingSweepCount','failCount','consecutiveFailures']]]){
      for(const name of names) assert.equal(obj[name],0,'healthy drill has zero '+name);
    }
  }
  const businessAudit=()=>readonly(db=>db.all('SELECT * FROM audit_logs WHERE action IN ('+businessActions.map(()=>'?').join(',')+') ORDER BY id',businessActions));
  const at=async iso=>{clock=iso;const ack=message(ch,'clock');ch.send({type:'clock',iso});await ack;};
  const cleanStop=async()=>{await assertHealthy();expectedRestartWrites=countWrites();const old=ch;const exited=once(old,'exit',{signal:AbortSignal.timeout(30_000)});old.send({type:'close'});const [code,signal]=await exited;
    assert.equal(code,0);assert.equal(signal,null);assert.equal(existsSync(lock),false);};
  const crash=async(label,path,b,h,mode='committed',preCheck=null,afterCheck=null,expected=null)=>{
    const marker=randomBytes(8).toString('hex'),file=join(dir,'stage-'+marker+'.json');
    const priorWrites=countWrites(),priorAudit=businessAudit();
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
    const committedAudit=businessAudit();
    const expectedWrites=priorWrites+(mode==='committed'?1:0);
    const priorIds=new Set(priorAudit.map(r=>r.id));
    const newAudit=committedAudit.filter(r=>!priorIds.has(r.id));
    assert.deepEqual(committedAudit.filter(r=>priorIds.has(r.id)),priorAudit,'existing audit rows unchanged');
    assert.equal(newAudit.length,mode==='committed'?1:0,'exactly one new durable business audit per committed crash');
    if(preCheck) preCheck(stage);
    const old=ch,oldPid=childPid,started=performance.now(),exited=once(old,'exit');
    assert.equal(old.kill('SIGKILL'),true);
    const [code,signal]=await exited;
    assert.equal(code,null);assert.equal(signal,'SIGKILL');
    const outcome=await response;assert.equal(outcome.receivedHeaders,false,JSON.stringify(outcome));
    assert.ok(['UND_ERR_SOCKET','ECONNRESET'].includes(outcome.networkCode),JSON.stringify(outcome));
    assert.equal(JSON.parse(readFileSync(lock,'utf8')).pid,oldPid,'real stale lock is left by killed process');
    expectedRestartWrites=expectedWrites;
    const startupMs=await start();
    assert.notEqual(childPid,oldPid);
    assert.equal(countWrites(),expectedWrites,'crash restart cannot generate another business write');
    assert.deepEqual(businessAudit(),committedAudit,'business audit preserved before any recovery query or replay');
    if(afterCheck) await afterCheck();
    assert.equal(countWrites(),expectedWrites,'same-key replay/read cannot add a business write');
    assert.deepEqual(businessAudit(),committedAudit,'same-key replay/read cannot add or alter business audit');
    if(mode==='committed'){
      // These expected IDs are obtained from legitimate recovery reads, never from the withheld HTTP response.
      // Existing audit policies for create/pay/receipt may redact random digit runs in resource UUIDs.
      // Match their actual safe representation; the explicitly typed refund/settlement/reversal targets stay exact.
      const e=expected(),row=newAudit[0];
      assert.equal(row.action,e.action); assert.equal(row.outcome,'success');
      assert.equal(row.organization_id,ORG); assert.equal(row.store_id,e.storeId);
      assert.equal(row.actor_user_id,users[e.actor].registration.id);
      assert.equal(row.target_type,e.targetType);
      assert.equal(row.target_id,e.redacted?redactSensitiveText(e.targetId,128):e.targetId);
      assert.equal(row.business_date,clock.slice(0,10));
      if(e.requestId!==undefined) assert.equal(row.request_id,e.requestId);
      const detail=JSON.parse(row.detail_json);
      for(const [k,v] of Object.entries(e.detail||{})) assert.deepEqual(detail[k],v,k+' in durable audit');
    }
    await assertHealthy();
    t.diagnostic(label+': actual SIGKILL; phase='+stage.phase+'; restart-health-ms='+startupMs+'; restart+verification-ms='+Math.round(performance.now()-started));
  };
  await start();
  return {call,login,readonly,at,crash,cleanStop,start,disableMock:()=>{mock=false;assert.notEqual(expectedRestartWrites,null);expectedRestartWrites+=1;},enableMock:()=>{mock=true;},users};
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
  const bowlUsage={greens:30,'rice-pho':200}; // fixed standard example recipe, grams
  const reservationRows=id=>ctx.readonly(db=>db.all('SELECT id,organization_id,store_id,order_id,ingredient_id,qty,status FROM inventory_reservations WHERE order_id=? ORDER BY ingredient_id',[id]));
  function assertReservations(id,status){
    const rows=reservationRows(id);
    assert.deepEqual(rows.map(({id:reservationId,...rest})=>{assert.ok(reservationId);return rest;}),
      Object.entries(bowlUsage).map(([ingredient_id,qty])=>({organization_id:ORG,store_id:LX,order_id:id,ingredient_id,qty,status})));
    return rows;
  }
  const movementRows=(source_id)=>ctx.readonly(db=>db.all('SELECT id,organization_id,store_id,ingredient_id,movement_type,source_type,source_id,qty_delta,balance_after FROM inventory_movements WHERE source_id=? ORDER BY ingredient_id,id',[source_id]));
  const openingByIngredient=Object.fromEntries(opening.map(r=>[r.ingredient_id,r.on_hand_qty]));
  function assertBowlMoves(id,kind,source_type,sign,balanceMultiplier){
    const rows=movementRows(id);
    assert.deepEqual(rows.map(({id:movementId,...rest})=>{assert.ok(movementId);return rest;}),
      Object.entries(bowlUsage).map(([ingredient_id,qty])=>({organization_id:ORG,store_id:LX,ingredient_id,
        movement_type:kind,source_type,source_id:id,qty_delta:sign*qty,balance_after:openingByIngredient[ingredient_id]+qty*balanceMultiplier})));
    return rows;
  }
  function assertBalances(bowlDeducted,bowlReserved,receivedGrams=0){
    assert.deepEqual(balances(LX),opening.map(r=>{
      const qty=bowlUsage[r.ingredient_id]??0,inbound=r.ingredient_id==='rice-pho'?receivedGrams:0;
      return {...r,on_hand_qty:r.on_hand_qty-bowlDeducted*qty+inbound,reserved_qty:r.reserved_qty+bowlReserved*qty,
        available_qty:r.available_qty-(bowlDeducted+bowlReserved)*qty+inbound};
    }));
    assert.deepEqual(balances(WX),openingOther);
  }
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
  const retriedActive=assertReservations(retried.id,'active');
  assertBalances(0,1);
  let committedOrder,committedActive,paidMovement,refundMovement,refundId,confirmedMovement,receiptId,receiptBatch,receiptInbound,receiptBatchMove;
  await ctx.crash('committed-order-response-unknown','/api/orders',body('committed'),customer,'committed',null,async()=>{
    committedOrder=await queryOrder(ctx,customer,'committed');
    assert.equal(committedOrder.storeId,LX);
    assert.equal(committedOrder.customerUserId,ctx.users.customer.registration.id);
    committedActive=assertReservations(committedOrder.id,'active');
    assert.deepEqual(assertReservations(retried.id,'active'),retriedActive);assertBalances(0,2);
    assert.equal(ok(await ctx.call('/api/orders',body('committed'),customer)).id,committedOrder.id);
    assert.equal(ok(await ctx.call('/api/orders?channel=mini',undefined,other)).orders.length,0);
    assert.deepEqual(assertReservations(committedOrder.id,'active'),committedActive);
    assertBalances(0,2);
  },()=>({action:'order.create',targetType:'order',targetId:committedOrder.id,redacted:true,storeId:LX,actor:'customer',
    requestId:'xw506b01-committed',detail:{totalFen:1600,storeId:LX,channel:'mini'}}));
  const afterOrder=ctx.readonly(db=>db.all('SELECT * FROM inventory_reservations WHERE order_id=? ORDER BY id',[committedOrder.id]));
  assert.ok(afterOrder.length>0);
  await ctx.crash('committed-payment-response-unknown','/api/orders/'+committedOrder.id+'/pay',{},key(customer,'pay'),'committed',null,async()=>{
    const o=await queryOrder(ctx,customer,'committed');assert.equal(o.status,'paid');assert.equal(paidCount(ctx,o.id),1);
    assert.deepEqual(assertReservations(o.id,'consumed'),committedActive.map(r=>({...r,status:'consumed'})));
    assert.deepEqual(assertReservations(retried.id,'active'),retriedActive);
    paidMovement=assertBowlMoves(o.id,'order_deduct','order',-1,-1);
    assertBalances(1,1);
    assert.equal(ok(await ctx.call('/api/orders/'+o.id+'/pay',{},key(customer,'pay'))).id,o.id);
    assert.equal(paidCount(ctx,o.id),1);
    assert.equal(ctx.readonly(db=>tableCount(db,'ledger_entries',"source_id=? AND account_type='retail_revenue'",[o.id])),1);
    assert.deepEqual(assertBowlMoves(o.id,'order_deduct','order',-1,-1),paidMovement);assertBalances(1,1);
  },()=>({action:'order.pay',targetType:'order',targetId:committedOrder.id,redacted:true,storeId:LX,actor:'customer',detail:{totalFen:1600,storeId:LX,simulated:true}}));
  await ctx.crash('committed-refund-response-unknown','/api/orders/'+committedOrder.id+'/refund',{reason:SAMPLE},key(finance,'refund'),'committed',null,async()=>{
    const o=await queryOrder(ctx,customer,'committed');assert.equal(o.status,'refunded');
    assert.equal(ctx.readonly(db=>tableCount(db,'refunds','order_id=?',[o.id])),1);
    const refund=ctx.readonly(db=>db.get('SELECT id,inventory_restored,status FROM refunds WHERE order_id=?',[o.id]));
    assert.equal(refund.inventory_restored,1);assert.equal(refund.status,'succeeded');refundId=refund.id;
    refundMovement=assertBowlMoves(refundId,'order_refund_return','refund',1,0);
    assert.deepEqual(assertReservations(o.id,'consumed'),committedActive.map(r=>({...r,status:'consumed'})));
    assert.deepEqual(assertReservations(retried.id,'active'),retriedActive);
    assertBalances(0,1);
    ok(await ctx.call('/api/orders/'+o.id+'/refund',{reason:SAMPLE},key(finance,'refund')));
    assert.equal(ctx.readonly(db=>tableCount(db,'refunds','order_id=?',[o.id])),1);
    assert.deepEqual(assertBowlMoves(refundId,'order_refund_return','refund',1,0),refundMovement);assertBalances(0,1);
  },()=>({action:'order.refund',targetType:'order',targetId:committedOrder.id,storeId:LX,actor:'finance',
    detail:{totalFen:1600,storeId:LX,inventoryRestored:true,orderId:committedOrder.id}}));
  ok(await ctx.call('/api/orders/'+retried.id+'/pay',{},key(customer,'confirmed-pay')));
  assert.deepEqual(assertReservations(retried.id,'consumed'),retriedActive.map(r=>({...r,status:'consumed'})));
  confirmedMovement=assertBowlMoves(retried.id,'order_deduct','order',-1,-1);
  assertBalances(1,0);
  assert.equal(ctx.readonly(db=>tableCount(db,'inventory_reservations',"status='active'")),0);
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
  // Keep receipt units distinct from inventory balance grams: the product models these inbound batches in cases.
  function receiptEvidence(){
    const ev=ctx.readonly(db=>{
      const receipts=db.all('SELECT id,store_id,purchase_order_id,stage FROM purchase_receipts WHERE purchase_order_id=?',[po.id]);
      assert.equal(receipts.length,1);
      const id=receipts[0].id;
      const details=db.all('SELECT ri.receipt_id,ri.store_id,pi.supply_code,ri.expected_qty,ri.received_qty,ri.damaged_qty,ri.shortage_qty FROM receipt_items ri JOIN purchase_items pi ON pi.id=ri.purchase_item_id WHERE ri.receipt_id=?',[id]);
      const batches=db.all('SELECT id,organization_id,store_id,ingredient_id,batch_no,source_type,source_id,initial_qty,remaining_qty,produced_date,expiry_date,status FROM inventory_batches WHERE source_id=?',[id]);
      const batchMoves=db.all('SELECT id,batch_id,store_id,ingredient_id,movement_type,qty_delta,remaining_after,source_type,source_id FROM batch_movements WHERE source_id=?',[id]);
      return {receipts,details,batches,batchMoves};
    });
    const id=ev.receipts[0].id;assert.ok(id);
    assert.deepEqual(ev.receipts,[{id,store_id:LX,purchase_order_id:po.id,stage:'initial'}]);
    assert.deepEqual(ev.details,[{receipt_id:id,store_id:LX,supply_code:'rice-pho',expected_qty:1,received_qty:1,damaged_qty:0,shortage_qty:0}]);
    assert.equal(ev.batches.length,1);
    const batch=ev.batches[0];assert.ok(batch.id);
    assert.deepEqual(batch,{id:batch.id,organization_id:ORG,store_id:LX,ingredient_id:'rice-pho',batch_no:po.number+'-rice-pho-initial',
      source_type:'purchase_receipt',source_id:id,initial_qty:1,remaining_qty:1,produced_date:DAY1.slice(0,10),expiry_date:'2026-12-19',status:'active'});
    assert.equal(ev.batchMoves.length,1);
    const move=ev.batchMoves[0];assert.ok(move.id);
    assert.deepEqual(move,{id:move.id,batch_id:batch.id,store_id:LX,ingredient_id:'rice-pho',movement_type:'inbound',qty_delta:1,remaining_after:1,
      source_type:'purchase_receipt',source_id:id});
    const inbound=movementRows(id);assert.equal(inbound.length,1);assert.ok(inbound[0].id);
    assert.deepEqual(inbound,[{id:inbound[0].id,organization_id:ORG,store_id:LX,ingredient_id:'rice-pho',movement_type:'purchase_receipt',
      source_type:'purchase_receipt',source_id:id,qty_delta:10000,balance_after:openingByIngredient['rice-pho']+9800}]);
    assertBalances(1,0,10000);
    return {id,batch,move,inbound};
  }
  await ctx.crash('committed-receipt-response-unknown',p+'/receipt',rx,key(lx,'receipt'),'committed',null,async()=>{
    assert.equal(ctx.readonly(db=>tableCount(db,'purchase_receipts','purchase_order_id=?',[po.id])),1);
    assert.equal(ctx.readonly(db=>db.get('SELECT received_qty FROM purchase_items WHERE purchase_order_id=?',[po.id]).received_qty),1);
    const original=receiptEvidence();
    ({id:receiptId,batch:receiptBatch,move:receiptBatchMove,inbound:receiptInbound}=original);
    ok(await ctx.call(p+'/receipt',rx,key(lx,'receipt')));
    assert.equal(ctx.readonly(db=>tableCount(db,'purchase_receipts','purchase_order_id=?',[po.id])),1);
    assert.deepEqual(ctx.readonly(db=>db.all('SELECT * FROM inventory_balances WHERE store_id=? ORDER BY ingredient_id',[WX])),otherStock);
    assert.deepEqual(receiptEvidence(),original);
  },()=>({action:'supply.receipt.initial',targetType:'purchase_receipt',targetId:receiptId,redacted:true,storeId:LX,actor:'lx',
    detail:{storeId:LX,stage:'initial',hasDiff:false}}));
  await ctx.at(DAY2);finance=await ctx.login('finance');
  let batch,reversal;
  await ctx.crash('committed-settlement-response-unknown','/api/hq/settle',{date:DAY2.slice(0,10)},key(finance,'settle'),'committed',null,async()=>{
    const v=ok(await ctx.call('/api/hq?date='+DAY2.slice(0,10),undefined,finance));
    batch=v.batches.find(b=>b.storeId===LX);assert.ok(batch);assert.equal(batch.netFen,retried.totalFen);
    assert.equal(ok(await ctx.call('/api/hq/settle',{date:DAY2.slice(0,10)},key(finance,'settle'))).batches[0].id,batch.id);
    assert.equal(ctx.readonly(db=>tableCount(db,'settlement_batches',"status='settled' AND store_id=?",[LX])),1);
    assert.equal(ctx.readonly(db=>db.get('SELECT SUM(amount_fen) n FROM settlement_items WHERE settlement_batch_id=?',[batch.id]).n),batch.netFen);
  },()=>({action:'hq.settle',targetType:'settlement',targetId:DAY2.slice(0,10),storeId:null,actor:'finance',
    detail:{totalNetFen:1600,batchIds:[batch.id],simulated:true}}));
  const reversePath='/api/hq/settlements/'+batch.id+'/reverse',reason={reasonCode:'RECONCILIATION_ERROR'};
  await ctx.crash('committed-reversal-response-unknown',reversePath,reason,key(finance,'reverse'),'committed',null,async()=>{
    const v=ok(await ctx.call('/api/hq?date='+DAY2.slice(0,10),undefined,finance));assert.equal(v.reversals.length,1);reversal=v.reversals[0];
    assert.equal(v.reversals[0].originalBatchId,batch.id);assert.equal(v.reversals[0].deltaFen,-batch.netFen);
    assert.equal(ok(await ctx.call(reversePath,reason,key(finance,'reverse'))).reversal.id,v.reversals[0].id);
    assert.equal(ctx.readonly(db=>tableCount(db,'settlement_reversals','original_batch_id=?',[batch.id])),1);
  },()=>({action:'hq.settlement.reverse',targetType:'settlement_reversal',targetId:reversal.id,storeId:LX,actor:'finance',
    detail:{originalBatchId:batch.id,reversalId:reversal.id,deltaFen:-1600,simulated:true}}));
  // Independent fixed [示例] menu oracle: one of two 16元 tomato bowls remains sold;
  // rice −200 g + one 10 kg procurement case, greens −30 g. Refunded bowl restores exactly once.
  assert.deepEqual(assertReservations(retried.id,'consumed'),retriedActive.map(r=>({...r,status:'consumed'})));
  assert.deepEqual(assertReservations(committedOrder.id,'consumed'),committedActive.map(r=>({...r,status:'consumed'})));
  assert.equal(ctx.readonly(db=>tableCount(db,'inventory_reservations')),4);
  assert.equal(ctx.readonly(db=>tableCount(db,'inventory_reservations',"status='active'")),0);
  assert.deepEqual(assertBowlMoves(retried.id,'order_deduct','order',-1,-1),confirmedMovement);
  assert.deepEqual(assertBowlMoves(committedOrder.id,'order_deduct','order',-1,-1),paidMovement);
  assert.deepEqual(assertBowlMoves(refundId,'order_refund_return','refund',1,0),refundMovement);
  assert.deepEqual(receiptEvidence(),{id:receiptId,batch:receiptBatch,move:receiptBatchMove,inbound:receiptInbound});
  // No stray or duplicated business movement outside the expected original sources.
  assert.deepEqual(ctx.readonly(db=>db.all("SELECT id FROM inventory_movements WHERE movement_type<>'initial' ORDER BY id").map(r=>r.id)),
    [...confirmedMovement,...paidMovement,...refundMovement,...receiptInbound].map(r=>r.id).sort());
  assert.deepEqual(ctx.readonly(db=>db.all("SELECT id FROM batch_movements WHERE source_type='purchase_receipt' ORDER BY id").map(r=>r.id)),[receiptBatchMove.id]);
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
  t.diagnostic('each original order: greens 30g + rice 200g traced active -> consumed; 0 active remain; 4 deductions + 2 refund returns + original receipt batch and movement 1 case, inventory inbound 10000g; durable audit once per committed crash; no business count increment during restart/replay; actual audit/security health all true');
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
  const mockDigest=createHash('sha256').update(m.token).digest('hex');
  const mockRow=()=>ctx.readonly(db=>db.get('SELECT status,revoked_at FROM sessions WHERE token_digest=?',[mockDigest]));
  assert.equal(mockRow().status,'active');
  await ctx.cleanStop();ctx.disableMock();await ctx.start();
  // One intentional startup security revocation is required by the changed mock policy,
  // not an unexpected recovered business write; verify actual stored session and write reason.
  assert.equal(mockRow().status,'revoked');assert.ok(mockRow().revoked_at);
  assert.equal(ctx.readonly(db=>JSON.parse(db.get('SELECT metadata_json FROM organizations WHERE id=?',[ORG]).metadata_json).lastBusinessWriteAction),'auth.session.compat_revoke');
  assert.equal((await ctx.call('/api/auth/me',undefined,mh)).status,401);
  assert.equal((await ctx.call('/api/auth/wechat/login',{code:'xw506b01-mock-identity'})).status,503);
  await ctx.cleanStop();ctx.enableMock();await ctx.start();
  assert.equal((await ctx.call('/api/auth/me',undefined,mh)).status,401);
  assert.equal((await ctx.call('/api/auth/me',undefined,customer)).status,200);
  assert.equal((await ctx.call('/api/auth/me',undefined,revoked)).status,401);
  assert.equal(ok(await ctx.call('/api/auth/wechat/login',{code:'xw506b01-mock-identity'})).userId,m.userId);
  await ctx.cleanStop();
});
