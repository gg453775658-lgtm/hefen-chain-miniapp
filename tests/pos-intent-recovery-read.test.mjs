import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createDemoServer } from '../server/index.mjs';
import { hashPassword } from '../server/auth.mjs';

const payload={storeId:'longxu',clientId:'client-pos-one',requestId:'intent-pos-one',channel:'pos',
  diningType:'dine_in',tableNo:'T6',note:'[示例] 少辣',items:[{productId:'beef-pho',sizeId:'large',toppingIds:['egg'],qty:1}]};
const url='/api/store/pos-intent?storeId=longxu&clientId=client-pos-one&requestId=intent-pos-one';

async function start(t,backend) {
  const dir=mkdtempSync(join(tmpdir(),'xw-pos-lookup-'));
  const path=join(dir,'local.sqlite'), file=join(dir,'local.json');
  const password=randomBytes(24).toString('hex');
  const people=['first','second','kitchen','other','no-read','no-create'].map(x=>({
    id:'staff-'+x, username:'test-'+x,passwordHash:hashPassword(password+x),
    roleScopes:[{role:x==='kitchen'?'store_kitchen':'store_cashier',storeId:x==='other'?'wanxiu':'longxu'}],
  }));
  let now=Date.parse('2026-12-16T03:00:00Z');
  const server=createDemoServer({db:backend==='json'?file:null,...(backend==='sqlite'?{sqlitePath:path}:{}),
    storageBackend:backend,auditLogPath:join(dir,'audit.log'),seed:false,now:()=>new Date(now),
    env:{DEMO_MODE:'1',AUTH_USERS_JSON:JSON.stringify(people),SESSION_IDLE_TTL_SECONDS:'1800'}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const db=backend==='sqlite'?new DatabaseSync(path):null;
  t.after(async()=>{db?.close();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const call=async(path,h={},body)=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body===undefined?'GET':'POST',
      headers:{...h,...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,data:await r.json()};
  };
  const login=async(x,portal='store')=>{
    const r=await call(portal==='store'?'/api/auth/store/login':'/api/auth/login',{},{
      username:'test-'+x,password:password+x,...(portal==='store'?{storeId:x==='other'?'wanxiu':'longxu'}:{})});
    assert.equal(r.status,200,JSON.stringify(r.data));
    return {authorization:'Bearer '+r.data.token};
  };
  const snapshot=()=>db?JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({name})=>[name,db.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all()])):readFileSync(file,'utf8');
  const routeDenials=()=>({
    mirror:readFileSync(join(dir,'audit.log'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      .filter(row=>row.action==='rbac.permission.denied' && row.target==='/api/store/pos-intent'),
    database:db?.prepare("SELECT * FROM audit_logs WHERE action='rbac.permission.denied' AND target_id='/api/store/pos-intent' ORDER BY rowid").all()
  });
  return {server,db,snapshot,call,login,routeDenials,advance:ms=>{now+=ms;}};
}

for(const backend of ['json','sqlite']) {
  test(backend+' [示例] 独立门店本人原单、实时支付态、幂等恢复与不写业务',async t=>{
    const c=await start(t,backend);
    const h=await c.login('first'), other=await c.login('second');
    assert.deepEqual((await c.call(url,other)).data,{status:'absent'});
    const created=await c.call('/api/orders',h,payload);
    assert.equal(created.status,200,JSON.stringify(created.data));
    assert.deepEqual((await c.call(url,other)).data,{status:'absent'});
    c.advance(2000);
    const before=c.snapshot();
    const {data:r,status}=await c.call(url,h);
    assert.equal(status,200,JSON.stringify(r));assert.equal(r.status,'found',JSON.stringify(r));
    assert.equal(r.order.id,created.data.id);assert.equal(r.order.createdByUserId,'staff-first');
    assert.equal(r.order.simulated,true);assert.deepEqual(r.order.items,created.data.items);
    assert.equal(r.order.totalFen,created.data.totalFen);assert.equal(r.order.status,'pending_payment');
    assert.equal(r.order.note,payload.note);assert.equal(r.order.tableNo,'T6');
    assert.deepEqual((await c.call(url,h)).data,r);assert.equal(c.snapshot(),before);
    const paid=await c.call('/api/orders/'+r.order.id+'/pay',h,{});
    assert.equal(paid.status,200,JSON.stringify(paid.data));
    const afterPay=c.snapshot();
    const actual=(await c.call(url,h)).data.order;
    assert.equal(actual.id,r.order.id);assert.equal(actual.status,'paid');assert.equal(actual.paidAt,paid.data.paidAt);
    assert.equal(c.snapshot(),afterPay);
    const refund=await c.call('/api/orders/'+r.order.id+'/refund',h,{reason:'[示例] 核对原单'});
    assert.equal(refund.status,200,JSON.stringify(refund.data));
    const afterRefund=c.snapshot();
    const current=(await c.call(url,h)).data.order;
    assert.equal(current.status,'refunded');assert.ok(current.refundedAt);assert.equal(current.totalFen,r.order.totalFen);
    assert.equal(c.snapshot(),afterRefund);
    const b=await c.call('/api/orders',other,payload);assert.equal(b.status,200);
    assert.notEqual(b.data.id,r.order.id);
    assert.equal((await c.call(url,other)).data.order.id,b.data.id);
    assert.equal((await c.call(url,h)).data.order.id,r.order.id);
  });
  test(backend+' [示例] 读成功不写审计；需审计的每次门店拒绝恰一条且不记原始输入',async t=>{
    const c=await start(t,backend), h=await c.login('first'), kitchen=await c.login('kitchen'),
      personal=await c.login('first','personal');
    let expected=0;
    const secret='untrusted-test-only-free-text';
    function check() {
      const {mirror,database}=c.routeDenials();
      for (const records of [mirror,...(database?[database]:[])]) {
        assert.equal(records.length,expected);
        const text=JSON.stringify(records);
        for (const forbidden of [secret,payload.clientId,payload.requestId,...[h,kitchen,personal].map(x=>x.authorization.slice(7))])
          assert.ok(!text.includes(forbidden),'raw input must not reach security audit');
      }
    }
    async function reject(path,headers,increment) {
      const no=await c.call(path,headers);
      assert.equal(no.status,404); assert.deepEqual(Object.keys(no.data),['error']);
      expected+=increment;check();
    }
    assert.equal((await c.call(url,h)).data.status,'absent');check();
    assert.equal((await c.call('/api/orders',h,payload)).status,200);
    assert.equal((await c.call(url,h)).data.status,'found');check();
    await reject(url,{},0); // original policy: anonymous, no submitted credential, non-financial.
    await reject(url.replace('longxu',secret),h,1); // authenticated scope mismatch; never echo target.
    await reject(url,kitchen,1); // authorizeRoute already audited: no double count.
    await reject(url,personal,1); // wrong portal is indistinguishable to the caller.
    c.advance(31*60000);
    await reject(url,h,1); // previously valid, now expired.
    await reject(url,{authorization:'Bearer '+secret},1); // invalid presented credential.
  });
  test(backend+' [示例] 当前入口/授权与参数；过期只读不占用不续期',async t=>{
    const c=await start(t,backend), h=await c.login('first');
    const made=await c.call('/api/orders',h,payload);assert.equal(made.status,200);
    const denied=[{},await c.login('first','personal'),await c.login('kitchen'),await c.login('other')];
    if (c.db) {
      for (const [name,permission] of [['no-read','orders:read'],['no-create','orders:create']]) {
        const credential=await c.login(name);
        c.db.prepare("UPDATE sessions SET client_meta_json=json_set(client_meta_json,'$.deniedPermissions',json_array(?)) WHERE user_id=?")
          .run(permission,'staff-'+name);
        denied.push(credential);
      }
    }
    for(const credential of denied) {
      const no=await c.call(url,credential);
      assert.equal(no.status,404,JSON.stringify(no.data));assert.deepEqual(Object.keys(no.data),['error']);
    }
    for(const path of [url+'&requestId=dup',url+'&channel=pos',url+'&organizationId=other',url.replace('client-pos-one','x')])
      assert.equal((await c.call(path,h)).status,400);
    assert.equal((await c.call(url.replace('longxu','wanxiu'),h)).status,404);
    const before=c.snapshot();
    c.advance(29*60000);assert.equal((await c.call(url,h)).data.order.status,'expired');
    assert.equal(c.snapshot(),before);
    c.advance(2*60000);assert.equal((await c.call(url,h)).status,404);
  });
}

test('sqlite [示例] 原单证明缺失/冲突、恢复故障、真实WAL并发变更不出具回执',async t=>{
  const c=await start(t,'sqlite'), h=await c.login('first');
  const o=await c.call('/api/orders',h,payload);assert.equal(o.status,200);
  const editTime=c.db.prepare('UPDATE orders SET created_at=?, business_date=? WHERE id=?');
  for (const [ts,day] of [['2026-12-16T02:35:00.000Z',o.data.businessDate],
    [o.data.createdAt,'2026-12-15']]) {
    editTime.run(ts,day,o.data.id);
    const before=c.snapshot();
    const disputed=await c.call(url,h);
    assert.equal(disputed.status,200);assert.deepEqual(disputed.data,{status:'unconfirmed'});
    assert.equal(c.snapshot(),before); // no DTO, no write or implicit expiry.
  }
  editTime.run(o.data.createdAt,o.data.businessDate,o.data.id);
  assert.equal((await c.call(url,h)).data.status,'found');
  const alternate={...payload,requestId:'intent-pos-two'};
  const o2=await c.call('/api/orders',h,alternate);assert.equal(o2.status,200);
  const rename=c.db.prepare("UPDATE orders SET ext_json=json_set(ext_json,'$.requestId',?) WHERE id=?");
  rename.run('intent-pos-missing',o.data.id);
  // Orphaned proof; separate lookup of the orphaned real row with no key.
  assert.deepEqual((await c.call(url,h)).data,{status:'unconfirmed'});
  assert.deepEqual((await c.call(url.replace(payload.requestId,'intent-pos-missing'),h)).data,{status:'unconfirmed'});
  rename.run(payload.requestId,o2.data.id);
  assert.deepEqual((await c.call(url,h)).data,{status:'unconfirmed'}); // valid key but wrong actual order ID
  rename.run(payload.requestId,o.data.id);
  assert.deepEqual((await c.call(url,h)).data,{status:'unconfirmed'}); // duplicate request records
  rename.run(alternate.requestId,o2.data.id);
  const service=c.server.sqliteService, read=service.readPosIntent;
  service.db.exec('BEGIN DEFERRED');
  try { assert.equal((await c.call(url,h)).status,503); }
  finally {service.db.exec('ROLLBACK');}
  // Schedule a second, real WAL connection commit between the two epoch reads; do not fake either probe.
  service.readPosIntent=function(...args) {
    const result=read.apply(this,args);
    c.db.prepare("UPDATE orders SET updated_at=? WHERE id=?").run('2026-12-16T03:00:01.000Z',o.data.id);
    return result;
  };
  const changed=await c.call(url,h);assert.equal(changed.status,503);assert.equal(changed.data.order,undefined);
  service.readPosIntent=read;
  assert.equal((await c.call(url,h)).data.order.updatedAt,'2026-12-16T03:00:01.000Z');
  service.readPosIntent=function(...args) {
    const result=read.apply(this,args);
    this.db.run('UPDATE orders SET updated_at=? WHERE id=?',['2026-12-16T03:00:02.000Z',o.data.id]);
    return result;
  };
  assert.equal((await c.call(url,h)).status,503);
  service.readPosIntent=read;
  service.readPosIntent=()=>{throw new Error('storage unavailable');};
  assert.equal((await c.call(url,h)).status,503);
});
