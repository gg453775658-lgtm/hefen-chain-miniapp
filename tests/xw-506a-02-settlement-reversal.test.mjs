import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, cpSync, writeFileSync, mkdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { hashPassword } from '../server/auth.mjs';
import { createDemoServer } from '../server/index.mjs';

import { createLedgerRepository, listSettlementReversals } from '../server/db/repositories/ledger.mjs';
import { createAuthRepository } from '../server/db/repositories/auth.mjs';
import { createOrdersRepository } from '../server/db/repositories/orders.mjs';
import { createProcurementRepository } from '../server/db/repositories/procurement.mjs';
import { catalog as baseCatalog } from '../server/catalog.mjs';
import { compareJsonAndSqlite, reconcileJsonAndSqlite, runMigrations, openDatabase, openReadOnlyDatabase, runSqliteBackup, verifySqliteBackup, importJsonToSqlite } from '../server/db/index.mjs';
import { exportSqliteStateProjection } from '../server/db/store-service.mjs';
import { emptyState, createOrder, payOrder, settle } from '../server/model.mjs';
import { reserveRetail, consumeRetail } from '../server/inventory.mjs';
const LX = 'longxu';
const WX = 'wanxiu';
const WAVE_SIZE = 20;
const START = '2026-12-16T03:00:00.000Z';
const SAMPLE = '[示例] XW-506A-02';
const roleDefs = {
  customer: [{ role: 'customer' }],
  otherCustomer: [{ role: 'customer' }],
  lx: [{ role: 'store_manager', storeId: LX }],
  wx: [{ role: 'store_manager', storeId: WX }],
  supply: [{ role: 'hq_supply' }],
  finance: [{ role: 'hq_finance' }],
  finance2: [{ role: 'hq_finance' }],
  admin: [{ role: 'hq_admin' }],
  courier: [{ role: 'courier' }],
  dual: [{ role: 'store_manager', storeId: LX }, { role: 'hq_supply' }],
};

async function setup(t, actors, initial = START) {
  const dir = mkdtempSync(join(tmpdir(), 'xw506a02-'));
  const people = Object.fromEntries(actors.map(name => {
    const password = randomBytes(24).toString('hex');
    return [name, { password, registration: {
      id: `usr-xw506a02-${name}`,
      username: `fixture-xw506a02-${name}`,
      displayName: `${SAMPLE} ${name}`,
      passwordHash: hashPassword(password),
      roleScopes: roleDefs[name],
    } }];
  }));
  let clock = new Date(initial);
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  let port, origin;
  const start = async (catalog = undefined) => {
    server = createDemoServer({
      db: null,
      sqlitePath: join(dir, 'acceptance.sqlite'),
      storageBackend: 'sqlite',
      auditLogPath: join(dir, 'audit.jsonl'),
      seed: false,
      now: () => clock,
      ...(catalog ? { catalog } : {}),
      env: {
        DEMO_MODE: '1',
        STORAGE_BACKEND: 'sqlite',
        AUTH_USERS_JSON: JSON.stringify(Object.values(people).map(p => p.registration)),
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
    origin = `http://127.0.0.1:${port}`;
  };
  await start();
  async function call(path, body, headers = {}) {
    const response = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  const login = async (name, storeId = null) => {
    const p = people[name];
    const path = storeId ? '/api/auth/store/login' : '/api/auth/login';
    const payload = { username: p.registration.username, password: p.password, ...(storeId ? { storeId } : {}) };
    const out = await call(path, payload);
    assert.equal(out.status, 200, `fixture login ${name}`);
    assert.equal(out.data.userId, p.registration.id);
    assert.ok(out.data.token);
    return { authorization: `Bearer ${out.data.token}` };
  };
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.mode, 'simulation');
  assert.equal(health.data.storage.backend, 'sqlite');
  assert.equal(server.address().address, '127.0.0.1');
  return { get server(){return server;}, get port(){return port;}, call, login, dir, people,
    get db(){return server.sqliteService.db;},
    restart: async catalog => {
      await new Promise(resolve => server.close(resolve));
      await start(catalog);
    },
    clock: () => clock,
    at: iso => { clock = new Date(iso); } };
}

// Open 20 independent HTTP connections and flush real headers. Release bodies only when
// the server itself has admitted all requests; measure server-side concurrent in-flight count.
async function burst(t, ctx, label, make) {
  const marker = 'wave-' + randomBytes(8).toString('hex');
  const startedAt = performance.now();
  let active = 0;
  let maximum = 0;
  let admitted = 0;
  let release;
  let admissionTimer;
  const ready = new Promise((resolve, reject) => {
    release = resolve;
    admissionTimer = setTimeout(() => reject(new Error(`${label}: 20-client admission barrier timed out (${admitted})`)), 10_000);
  });
  const admit = (req, res) => {
    if (req.headers['x-xw506a02-wave'] !== marker) return;
    admitted++;
    active++;
    maximum = Math.max(maximum, active);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      active--;
    };
    res.once('finish', finish);
    res.once('close', finish);
    if (admitted === WAVE_SIZE) release();
  };
  ctx.server.prependListener('request', admit);
  const jobs = [];
  try {
    for (let i = 0; i < WAVE_SIZE; i++) {
      const spec = make(i);
      const payload = Buffer.from(JSON.stringify(spec.body));
      let req;
      const result = new Promise((resolve, reject) => {
        req = httpRequest({
          host: '127.0.0.1', port: ctx.port, path: spec.path,
          method: 'POST', agent: false,
          headers: {
            ...spec.headers, 'x-xw506a02-wave': marker,
            'content-type': 'application/json', 'content-length': payload.length,
          },
        }, res => {
          const chunks = [];
          res.on('data', b => chunks.push(b));
          res.once('error', reject);
          res.once('end', () => {
            try { resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
            catch (err) { reject(err); }
          });
        });
        req.once('error', reject);
        req.setTimeout(20_000, () => req.destroy(new Error(`${label}: response timeout`)));
        req.flushHeaders();
      });
      // The promise owner is installed now, not after the admission barrier.
      result.catch(() => {});
      jobs.push({ req, payload, result });
    }
    await ready;
    clearTimeout(admissionTimer);
    assert.equal(admitted, WAVE_SIZE, `${label}: actual admitted HTTP requests`);
    assert.equal(maximum, WAVE_SIZE, `${label}: maximum real server requests in flight`);
    for (const job of jobs) job.req.end(job.payload);
    const out = await Promise.all(jobs.map(j => j.result));
    assert.equal(out.length, WAVE_SIZE);
    assert.equal(active, 0);
    const statuses = Object.fromEntries([...new Set(out.map(x => x.status))].sort().map(s => [s, out.filter(x => x.status === s).length]));
    t.diagnostic(`${label}: HTTP wave=${out.length}, admitted=${admitted}, max-in-flight=${maximum}, status=${JSON.stringify(statuses)}, elapsed-ms=${Math.round(performance.now() - startedAt)}`);
    return out;
  } finally {
    clearTimeout(admissionTimer);
    ctx.server.removeListener('request', admit);
    for (const j of jobs) if (!j.req.destroyed) j.req.destroy();
    await Promise.allSettled(jobs.map(j => j.result));
  }
}

const D2='2026-12-17T03:00:00.000Z';
const D3='2026-12-18T03:00:00.000Z';
const ORG='org-xunwei';
const REASON='RECONCILIATION_ERROR';
const key=(headers,id)=>({...headers,'idempotency-key':id});
const ok=(r)=>{assert.equal(r.status,200, JSON.stringify(r.data));return r.data;};
const plain={productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:1};
const rich={productId:'beef-pho',sizeId:'large',toppingIds:['egg'],qty:1};
async function paid(ctx,customer,storeId,id,item=plain){
  const o=ok(await ctx.call('/api/orders',{storeId,clientId:'xw506a02-demo',requestId:'xw506a02-'+id,channel:'mini',diningType:'pickup',items:[item],note:SAMPLE},customer));
  ok(await ctx.call('/api/orders/'+o.id+'/pay',{},key(customer,id+'-pay')));
  return o;
}
const reversePath=b=>'/api/hq/settlements/'+b.id+'/reverse';
const reverse=(ctx,b,actor,id,reason=REASON)=>ctx.call(reversePath(b),{reasonCode:reason},key(actor,id));
const count=(db,table,where='1')=>db.get('SELECT COUNT(*) AS n FROM '+table+' WHERE '+where).n;
const allEvents=db=>db.all('SELECT * FROM settlement_reversals ORDER BY id');
const eventAudits=db=>db.all("SELECT * FROM audit_logs WHERE action='hq.settlement.reverse' AND outcome='success' ORDER BY id");
const eventKeys=db=>db.all("SELECT * FROM idempotency_keys WHERE scope='hq.settlement.reverse' ORDER BY id");
const version=db=>JSON.parse(db.get('SELECT metadata_json FROM organizations WHERE id=?',[ORG]).metadata_json).businessWriteCount;
const originalTables=['settlement_batches','settlement_items','ledger_entries','orders','order_items','inventory_balances','inventory_reservations','inventory_movements','inventory_batches','batch_movements','payment_intents','payment_transactions','refunds','purchase_orders','purchase_items','shipments','purchase_receipts','receipt_items'];
const originals=db=>Object.fromEntries(originalTables.map(t=>[t,db.all('SELECT * FROM '+t+' ORDER BY rowid')]));
async function twoBatches(ctx){
  const customer=await ctx.login('customer');
  const lx=await paid(ctx,customer,LX,'lx-paid',rich);
  const wx=await paid(ctx,customer,WX,'wx-paid');
  ctx.at(D2);
  const finance=await ctx.login('finance');
  const settled=ok(await ctx.call('/api/hq/settle',{date:D2.slice(0,10)},key(finance,'original-settle-key')));
  assert.equal(settled.batches.length,2);
  return {lx,wx,finance,customer,lxBatch:settled.batches.find(b=>b.storeId===LX),wxBatch:settled.batches.find(b=>b.storeId===WX),settled};
}

test('XW-506A-02 原账保全、正额冲正、显式幂等重放及跨日独立勾稽', async t=>{
  const ctx=await setup(t,['customer','finance','finance2','admin','lx','wx']);
  const {db}=ctx;
  const {lx,wx,finance,lxBatch,wxBatch}=await twoBatches(ctx);
  const frozen=originals(db), before=version(db);
  const cache=db.get("SELECT * FROM idempotency_keys WHERE idempotency_key='original-settle-key'");
  const result=ok(await reverse(ctx,lxBatch,finance,'one-reversal'));
  const r=result.reversal;
  assert.ok(result.simulated && result.reviewRequired);
  assert.equal(r.deltaFen,-lx.totalFen);
  assert.equal(r.originalBatchId,lxBatch.id);
  assert.equal(r.storeId,LX); assert.equal(r.businessDate,D2.slice(0,10));
  assert.equal(r.actorUserId,ctx.people.finance.registration.id);
  assert.equal(r.reasonCode,REASON);
  assert.deepEqual(ok(await reverse(ctx,lxBatch,finance,'one-reversal')),result);
  assert.equal((await reverse(ctx,lxBatch,finance,'one-reversal','OPERATION_ERROR')).status,409);
  assert.equal((await reverse(ctx,lxBatch,finance,'new-key')).status,409);
  assert.equal((await reverse(ctx,lxBatch,await ctx.login('finance2'),'one-reversal')).status,409);
  assert.equal(allEvents(db).length,1);
  assert.equal(eventAudits(db).length,1);
  assert.equal(eventAudits(db)[0].target_id,r.id);
  assert.equal(eventAudits(db)[0].actor_user_id,r.actorUserId);
  assert.equal(eventKeys(db).length,1);
  assert.equal(eventKeys(db)[0].retention_policy,'permanent');
  assert.equal(eventKeys(db)[0].scope,'hq.settlement.reverse');
  assert.equal(eventKeys(db)[0].status,'completed');
  assert.equal(version(db),before+1);
  assert.deepEqual(originals(db),frozen);
  const v=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,finance));
  const l=v.storeSummaries.find(s=>s.storeId===LX), w=v.storeSummaries.find(s=>s.storeId===WX);
  assert.equal(l.originalSettledFen,lx.totalFen);
  assert.equal(l.reversalFen,-lx.totalFen); assert.equal(l.effectiveSettledFen,0);
  assert.equal(l.reversalReviewFen,-lx.totalFen); assert.equal(l.settledFen,lx.totalFen);
  assert.equal(w.reversalFen,0); assert.equal(w.effectiveSettledFen,wx.totalFen);
  assert.equal(v.summary.effectiveSettledFen,wx.totalFen);
  assert.deepEqual(v.reversals,[r]);
  const replay=ok(await ctx.call('/api/hq/settle',{date:D2.slice(0,10)},key(finance,'original-settle-key')));
  assert.equal(replay.batches.find(x=>x.id===lxBatch.id).reversalStatus,'reversed');
  assert.deepEqual(replay.batches.find(x=>x.id===lxBatch.id).reversal,r);
  assert.deepEqual(db.get("SELECT * FROM idempotency_keys WHERE idempotency_key='original-settle-key'"),cache);
  assert.equal(ok(await ctx.call('/api/hq/settle',{date:D2.slice(0,10)},finance)).batches.find(x=>x.id===lxBatch.id).reversalStatus,'reversed');
  // Date is derived on the server. Cross-day adjustments stay on today's signed subledger.
  ctx.at(D3);
  const f3=await ctx.login('finance');
  const rw=ok(await reverse(ctx,wxBatch,f3,'cross-day')).reversal;
  assert.equal(rw.deltaFen,-wx.totalFen); assert.equal(rw.businessDate,D3.slice(0,10));
  const day3=ok(await ctx.call('/api/hq?date='+D3.slice(0,10),undefined,f3));
  assert.equal(day3.summary.originalSettledFen,0);
  assert.equal(day3.summary.effectiveSettledFen,-wx.totalFen);
  assert.equal(day3.summary.reversalReviewFen,-lx.totalFen-wx.totalFen);
  assert.equal(day3.summary.pendingFen,0);
  assert.equal(day3.summary.salesFen,0); assert.equal(day3.summary.refundsFen,0);
  assert.equal(ok(await ctx.call('/api/hq/settle',{date:D3.slice(0,10)},f3)).batches.length,0);
  const day2=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,f3));
  assert.equal(day2.summary.reversalFen,-lx.totalFen);
  assert.equal(day2.summary.effectiveSettledFen,wx.totalFen);
  assert.equal(day2.batches.find(b=>b.id===wxBatch.id).reversalStatus,'reversed');
  assert.deepEqual(originals(db),frozen);
  // Ordinary post-settlement retail refunds remain on the unchanged carry-forward ledger.
  ok(await ctx.call('/api/orders/'+lx.id+'/refund',{reason:SAMPLE},f3));
  const refunds=ok(await ctx.call('/api/hq?date='+D3.slice(0,10),undefined,f3));
  assert.equal(refunds.summary.refundsFen,lx.totalFen);
  assert.equal(refunds.storeSummaries.find(s=>s.storeId===LX).carryFen,0);
  ctx.at('2026-12-19T03:00:00.000Z');
  const f4=await ctx.login('finance');
  const next=ok(await ctx.call('/api/hq?date=2026-12-19',undefined,f4));
  assert.equal(next.storeSummaries.find(s=>s.storeId===LX).carryFen,lx.totalFen);
  assert.equal(ok(await ctx.call('/api/hq/settle',{date:'2026-12-19'},f4)).batches.length,0);
  assert.equal(allEvents(db).length,2);
  for(const table of ['settlement_batches','settlement_items']) assert.deepEqual(originals(db)[table],frozen[table]);
  assert.throws(()=>db.run('UPDATE settlement_reversals SET reason_code=? WHERE id=?',['OPERATION_ERROR',r.id]),/REVERSAL_IMMUTABLE/);
  assert.throws(()=>db.run('DELETE FROM settlement_reversals WHERE id=?',[r.id]),/REVERSAL_IMMUTABLE/);
  assert.throws(()=>db.run("UPDATE settlement_batches SET status='void' WHERE id=?",[lxBatch.id]),/IMMUTABLE|TRANSITION_INVALID|VOID_HAS_ITEMS/);
  assert.throws(()=>db.run('DELETE FROM settlement_batches WHERE id=?',[lxBatch.id]),/IMMUTABLE|FOREIGN KEY/);
});

test('XW-506A-02 两波真正20并发：同键重放与异键互锁只产生一笔逆向',async t=>{
  const ctx=await setup(t,['customer','finance']);
  const {db}=ctx;
  const {finance,lxBatch,wxBatch}=await twoBatches(ctx);
  const frozen=originals(db), before=version(db);
  const same=await burst(t,ctx,'reversal-same-key',()=>({path:reversePath(lxBatch),body:{reasonCode:REASON},headers:key(finance,'20-same')}));
  assert.ok(same.every(x=>x.status===200));
  assert.ok(same.every(x=>x.data.reversal.id===same[0].data.reversal.id));
  const diff=await burst(t,ctx,'reversal-distinct-keys',i=>({path:reversePath(wxBatch),body:{reasonCode:REASON},headers:key(finance,'20-distinct-'+i)}));
  assert.equal(diff.filter(x=>x.status===200).length,1);
  assert.equal(diff.filter(x=>x.status===409&&x.data.code==='SETTLEMENT_ALREADY_REVERSED').length,19);
  assert.equal(allEvents(db).length,2);assert.equal(eventAudits(db).length,2);assert.equal(eventKeys(db).length,2);
  assert.equal(version(db),before+2);
  assert.equal(count(db,'idempotency_keys',"status='in_progress'"),0);
  assert.deepEqual(originals(db),frozen);
});

test('XW-506A-02 零额及历史负额正式模拟批均以原净额精确反向',async t=>{
  const ctx=await setup(t,['customer','finance']);
  const {db}=ctx;
  let c=await ctx.login('customer'), f=await ctx.login('finance');
  const zero=await paid(ctx,c,LX,'zero-order');
  const neg=await paid(ctx,c,WX,'negative-order');
  ok(await ctx.call('/api/orders/'+zero.id+'/refund',{reason:SAMPLE},f));
  ctx.at(D2);f=await ctx.login('finance');
  const batches=ok(await ctx.call('/api/hq/settle',{date:D2.slice(0,10)},f)).batches;
  const z=batches.find(b=>b.storeId===LX);assert.equal(z.netFen,0);
  assert.equal(ok(await reverse(ctx,z,f,'zero-reversal')).reversal.deltaFen,0);
  ok(await ctx.call('/api/orders/'+neg.id+'/refund',{reason:SAMPLE},f));
  ctx.at(D3);f=await ctx.login('finance');
  // Existing settlement policy carries negatives forward; use the existing formal
  // repository to construct a historical carry_forward batch from the actual unpaid refund ledger.
  const refund=db.get("SELECT * FROM ledger_entries WHERE store_id=? AND account_type='retail_refund'",[WX]);
  assert.equal(refund.amount_fen,-neg.totalFen);
  const historic=createLedgerRepository(db).createSettlementBatchWithItems({
    organizationId:ORG,storeId:WX,batchNo:'XW506A02-HIST-NEG',settlementDate:D3.slice(0,10),
    periodStartDate:D2.slice(0,10),periodEndDate:D2.slice(0,10),grossFen:0,refundFen:neg.totalFen,feeFen:0,
    netFen:-neg.totalFen,status:'carry_forward',isSimulated:true,
    createdByUserId:ctx.people.finance.registration.id,items:[{ledgerEntryId:refund.id,amountFen:refund.amount_fen}],
  },ctx.clock());
  const frozen=originals(db);
  const r=ok(await reverse(ctx,historic,f,'negative-reversal')).reversal;
  assert.equal(r.deltaFen,neg.totalFen);assert.equal(r.deltaFen+historic.netFen,0);
  assert.deepEqual(originals(db),frozen);assert.equal(allEvents(db).length,2);
});

test('XW-506A-02 权限、当前会话、输入及非模拟/未归集批拒绝且不写账',async t=>{
  const ctx=await setup(t,['customer','finance','admin','lx','wx']);
  const {db}=ctx;const {lxBatch,wxBatch,finance,customer}=await twoBatches(ctx);
  const admin=await ctx.login('admin'), lx=await ctx.login('lx',LX), wx=await ctx.login('wx',WX);
  for(const a of [{},customer,admin,lx,wx]) assert.equal((await reverse(ctx,lxBatch,a,'wrong-role')).status,403);
  assert.equal((await ctx.call(reversePath(lxBatch),{reasonCode:REASON},finance)).status,400);
  assert.equal((await ctx.call(reversePath(lxBatch),{reasonCode:'free text'},key(finance,'bad-reason'))).status,400);
  assert.equal((await ctx.call(reversePath(lxBatch),{reasonCode:REASON,deltaFen:1},key(finance,'bad-body'))).status,400);
  assert.equal((await reverse(ctx,{id:'missing-demo-batch'},finance,'notfound')).status,404);
  const ledger=createLedgerRepository(db);
  for(const status of ['draft','void']){
    const b=ledger.createSettlementBatchWithItems({organizationId:ORG,storeId:LX,batchNo:'DEMO-'+status,
      settlementDate:D2.slice(0,10),periodStartDate:D2.slice(0,10),periodEndDate:D2.slice(0,10),
      status,netFen:0,isSimulated:true,items:[]},ctx.clock());
    assert.equal((await reverse(ctx,b,finance,'invalid-'+status)).status,409);
  }
  // A genuine order and ledger row exist, but the fixture batch is expressly marked non-simulated.
  ctx.at(D3);let f3=await ctx.login('finance');let c3=await ctx.login('customer');
  const sale=await paid(ctx,c3,LX,'new-nonsimulated-fixture');
  const le=db.get("SELECT * FROM ledger_entries WHERE source_id=? AND account_type='retail_revenue'",[sale.id]);
  const nonSim=ledger.createSettlementBatchWithItems({organizationId:ORG,storeId:LX,batchNo:'FIXTURE-NONSIM',
    settlementDate:D3.slice(0,10),periodStartDate:D3.slice(0,10),periodEndDate:D3.slice(0,10),
    status:'settled',grossFen:sale.totalFen,netFen:sale.totalFen,isSimulated:false,
    items:[{ledgerEntryId:le.id,amountFen:le.amount_fen}]},ctx.clock());
  assert.equal((await reverse(ctx,nonSim,f3,'nonsim')).status,409);
  // A second organization and finance identity exist only in this isolated database.
  const otherOrg='fixture-other-org',otherStore='fixture-other-store',ts=ctx.clock().toISOString();
  db.run("INSERT INTO organizations(id,code,name,org_type,created_at,updated_at) VALUES (?,?,?,'headquarters',?,?)",[otherOrg,otherOrg,SAMPLE,ts,ts]);
  db.run("INSERT INTO stores(id,organization_id,code,name,store_type,created_at,updated_at) VALUES (?,?,?,?,'direct',?,?)",[otherStore,otherOrg,otherStore,SAMPLE,ts,ts]);
  const other=ledger.createSettlementBatchWithItems({organizationId:otherOrg,storeId:otherStore,batchNo:'OTHER-DRAFT',
    settlementDate:D3.slice(0,10),periodStartDate:D3.slice(0,10),periodEndDate:D3.slice(0,10),
    status:'draft',netFen:0,isSimulated:true,items:[]},ctx.clock());
  assert.equal((await reverse(ctx,other,f3,'other-organization-batch')).status,404);
  const foreignUsername='fixture-other-finance',foreignPassword=randomBytes(24).toString('hex');
  const ar=createAuthRepository(db);
  const foreign=ar.createUser({organizationId:otherOrg,username:foreignUsername,displayName:SAMPLE,passwordHash:hashPassword(foreignPassword)},ctx.clock());
  ar.grantRoleScope({userId:foreign.id,organizationId:otherOrg,roleCode:'hq_finance'},ctx.clock());
  const foreignLogin=ok(await ctx.call('/api/auth/login',{username:foreignUsername,password:foreignPassword}));
  assert.equal(foreignLogin.userId,foreign.id);
  assert.equal((await reverse(ctx,wxBatch,{authorization:'Bearer '+foreignLogin.token},'other-organization-actor')).status,403);
  const frozen=originals(db), before=version(db);
  // Real scoped session is rechecked immediately inside the service transaction.
  const auth=ctx.server.auth, token=f3.authorization.slice(7);
  const session=auth.verifyActiveSession(token,ctx.clock());
  assert.ok(session);
  const who=auth.actor({headers:f3},session);
  createAuthRepository(db).revokeRoleScope({userId:ctx.people.finance.registration.id,roleCode:'hq_finance',organizationId:ORG},ctx.clock());
  assert.throws(()=>ctx.server.sqliteService.reverseSettlement(who,wxBatch.id,{reasonCode:REASON},{
    idempotencyKey:'revoked-click',resolveCurrentAuthority:(tx,clock)=>{
      const live=auth.verifyActiveSession(token,clock,tx);
      return {session:live,actor:auth.actor({headers:f3},live),demoMode:true};
    },
  }),/财务|权限|会话/);
  assert.equal((await reverse(ctx,wxBatch,finance,'expired-token')).status,403);
  assert.equal(allEvents(db).length,0);assert.equal(eventAudits(db).length,0);assert.equal(eventKeys(db).length,0);
  assert.equal(version(db),before);assert.deepEqual(originals(db),frozen);
});

test('XW-506A-02 写事件/成功审计失败完整回滚，重试有效且不留中间幂等',async t=>{
  const ctx=await setup(t,['customer','finance']);const {db}=ctx;
  const {finance,lxBatch}=await twoBatches(ctx);const frozen=originals(db),before=version(db);
  for(const [table,when] of [['settlement_reversals','1'],['audit_logs',"NEW.action='hq.settlement.reverse' AND NEW.outcome='success'"]]){
    db.exec("CREATE TRIGGER fixture_reversal_fault BEFORE INSERT ON "+table+" WHEN "+when+" BEGIN SELECT RAISE(ABORT,'XW506A02_LOCAL_FAULT'); END;");
    try{
      const out=await reverse(ctx,lxBatch,finance,'atomic-retry');
      assert.notEqual(out.status,200);
      assert.equal(allEvents(db).length,0);assert.equal(eventAudits(db).length,0);assert.equal(eventKeys(db).length,0);
      assert.equal(version(db),before);assert.deepEqual(originals(db),frozen);
    }finally{db.exec('DROP TRIGGER fixture_reversal_fault;');}
  }
  assert.equal(ok(await reverse(ctx,lxBatch,finance,'atomic-retry')).reversal.deltaFen,-lxBatch.netFen);
  assert.equal(allEvents(db).length,1);assert.equal(eventAudits(db).length,1);assert.equal(eventKeys(db).length,1);
  assert.equal(version(db),before+1);assert.deepEqual(originals(db),frozen);
});

test('XW-506A-02 对账比较、旧JSON不可覆盖逆向事实、010热备实际保全新区账',async t=>{
  const ctx=await setup(t,['customer','finance']);const {db}=ctx;
  const {finance,lxBatch}=await twoBatches(ctx);
  const before=exportSqliteStateProjection(db,{now:ctx.clock()});
  const oldJson=join(ctx.dir,'frozen-before.json');writeFileSync(oldJson,JSON.stringify(before));
  assert.equal(compareJsonAndSqlite(before,db,{now:ctx.clock()}).matched,true);
  const rev=ok(await reverse(ctx,lxBatch,finance,'reconcile-reversal')).reversal;
  const after=exportSqliteStateProjection(db,{now:ctx.clock()});
  assert.deepEqual(after.reversals,[rev]);
  const diff=compareJsonAndSqlite(before,db,{now:ctx.clock()});
  assert.equal(diff.matched,false);
  assert.equal(compareJsonAndSqlite(after,db,{now:ctx.clock()}).matched,true);
  assert.equal(reconcileJsonAndSqlite(before,db,{now:ctx.clock()}).matched,false);
  const original=originals(db);
  const backup=runSqliteBackup({source:join(ctx.dir,'acceptance.sqlite'),backupDir:join(ctx.dir,'backups'),now:ctx.clock()});
  assert.equal(backup.schemaVersion,10);
  assert.equal(verifySqliteBackup(backup.backupPath).ok,true);
  const ro=openReadOnlyDatabase({path:backup.backupPath});
  try {assert.deepEqual(listSettlementReversals(ro),[rev]);assert.deepEqual(originals(ro),original);}
  finally{ro.close();}
  // Canonical backup validation must check the new irreversible child table's own trigger.
  const badPath=join(ctx.dir,'fixture-missing-trigger.sqlite');
  writeFileSync(badPath,readFileSync(backup.backupPath));
  const bad=openDatabase({path:badPath});
  try{bad.exec('DROP TRIGGER trg_settlement_reversals_no_update;');}
  finally{bad.close();}
  const badBytes=readFileSync(badPath);
  const signed=join(ctx.dir,'fixture-missing-trigger-sha256-'+createHash('sha256').update(badBytes).digest('hex')+'.sqlite');
  writeFileSync(signed,badBytes);
  assert.throws(()=>verifySqliteBackup(signed),err=>err.code==='ERR_SQLITE_SCHEMA_MISMATCH'&&err.message.includes('trg_settlement_reversals_no_update'));
  await new Promise(resolve=>ctx.server.close(resolve));
  assert.throws(()=>importJsonToSqlite({source:oldJson,dbPath:join(ctx.dir,'acceptance.sqlite'),now:ctx.clock(),force:true,allowOverwriteBusinessData:true}),err=>err.code==='ERR_JSON_IMPORT_REVERSALS_FORBIDDEN');
  const reopened=openReadOnlyDatabase({path:join(ctx.dir,'acceptance.sqlite')});
  try{assert.deepEqual(originals(reopened),original);assert.deepEqual(listSettlementReversals(reopened),[rev]);}finally{reopened.close();}
});

test('XW-506A-02 真009历史迁移与备份兼容，升级010不改已归集旧账，缺失新表拒绝',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'xw506a02-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const fixture=join(dir,'v009-source');mkdirSync(fixture);
  const root=fileURLToPath(new URL('..',import.meta.url));
  for(const d of ['server','scripts','config']) cpSync(join(root,d),join(fixture,d),{recursive:true});
  rmSync(join(fixture,'server/db/migrations/010_settlement_reversals.sql'));
  const originalDate=new Date('2026-12-28T05:00:00.000Z');
  const state=emptyState();
  const previous=new Date('2026-12-27T05:00:00.000Z');
  const o=createOrder(state,{storeId:LX,clientId:'xw506a02-legacy-fixture',requestId:'xw506a02-legacy-request',channel:'mini',diningType:'pickup',items:[plain]},previous);
  reserveRetail(state,o,previous);consumeRetail(state,o,previous);payOrder(state,o,previous);
  settle(state,originalDate.toISOString().slice(0,10),originalDate);
  const source=join(dir,'source.json'), dbPath=join(dir,'old.sqlite');
  writeFileSync(source,JSON.stringify(state));
  const report=JSON.parse(execFileSync(process.execPath,[join(fixture,'scripts/db-import-json.mjs'),'--source',source,'--db',dbPath,'--json'],{encoding:'utf8'}));
  assert.equal(report.ok,true);
  const backup=runSqliteBackup({source:dbPath,backupDir:join(dir,'backups'),migrationsDir:join(fixture,'server/db/migrations'),now:originalDate});
  assert.equal(backup.schemaVersion,9);
  const checked=verifySqliteBackup(backup.backupPath);
  assert.equal(checked.ok,true);assert.equal(checked.schemaVersion,9);
  const db=openDatabase({path:dbPath});
  try{
    assert.equal(db.get('SELECT MAX(version) AS n FROM schema_migrations').n,9);
    assert.deepEqual(listSettlementReversals(db),[]);
    const original=originals(db);
    assert.ok(original.settlement_batches.length>0);assert.ok(original.settlement_items.length>0);
    runMigrations(db,{now:()=>originalDate});
    assert.equal(db.get('SELECT MAX(version) AS n FROM schema_migrations').n,10);
    assert.deepEqual(originals(db),original);
    assert.deepEqual(listSettlementReversals(db),[]);
    db.exec('DROP TRIGGER trg_settlement_reversed_batch_no_update; DROP TRIGGER trg_settlement_reversed_batch_no_delete; DROP TRIGGER trg_settlement_reversal_actor_org_immutable; DROP TABLE settlement_reversals;');
    assert.throws(()=>listSettlementReversals(db),err=>err.code==='ERR_SETTLEMENT_REVERSAL_SCHEMA_MISSING');
  }finally{db.close();}
});

test('XW-506A-02-R2 当前运营目录缩减后，历史原批/逆向仍完整进入本组织总部勾稽（真实服务重启）', async t=>{
  const ctx=await setup(t,['customer','finance']);
  const {finance,lxBatch,wxBatch}=await twoBatches(ctx);
  const wxReversal=ok(await reverse(ctx,wxBatch,finance,'history-wx')).reversal;
  // Legal older procurement row predates route/address snapshots, so a missing
  // current catalog store must not cause the entire historical HQ view to fail.
  const poRepo=createProcurementRepository(ctx.db);
  const legacyPoInput={organizationId:ORG,storeId:WX,businessDate:D2.slice(0,10),deliveryDate:D2.slice(0,10),
    totalFen:100,items:[{productId:'rice-pho',name:SAMPLE,unit:'箱',qty:1,unitFen:100,totalFen:100}]};
  const historicalPo=poRepo.createPurchaseOrder({...legacyPoInput,poNo:'R2-LEGACY-SNAPSHOT'},ctx.clock());
  const shipmentOnlyPo=poRepo.createPurchaseOrder({...legacyPoInput,poNo:'R2-SHIPMENT-SNAPSHOT'},ctx.clock());
  const recordedNodes=[{id:'fixture-original-hub',name:'[示例]历史配送节点'}];
  const planned={plannedStart:'2026-12-17T01:00:00.000Z',plannedEnd:'2026-12-17T04:00:00.000Z'};
  poRepo.ensureShipment(shipmentOnlyPo.id,WX,shipmentOnlyPo.poNo,'initial',{...planned,routeSnapshot:recordedNodes},ctx.clock());
  const originalPoNodes=[{id:'fixture-order-route',name:'[示例]原采购快照节点'}];
  const originalAddress='[示例]原采购地址';
  const recordedPo=poRepo.createPurchaseOrder({...legacyPoInput,poNo:'R2-PO-SNAPSHOT',
    snapshot:{nodes:originalPoNodes,deliveryAddress:originalAddress,plannedStart:planned.plannedStart,plannedEnd:planned.plannedEnd,
      cutoff:'16:00',timezone:'Asia/Shanghai'}},ctx.clock());
  poRepo.ensureShipment(recordedPo.id,WX,recordedPo.poNo,'initial',{...planned,routeSnapshot:recordedNodes},ctx.clock());
  const before=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,finance));
  assert.deepEqual(before.storeSummaries.map(x=>x.storeId),baseCatalog.stores.map(s=>s.id));
  assert.equal(before.summary.originalSettledFen,lxBatch.netFen+wxBatch.netFen);
  assert.equal(before.summary.reversalFen,-wxBatch.netFen);
  const frozen=originals(ctx.db);
  // Change only the active operating catalog; never delete the historical store or its facts.
  const reduced={...structuredClone(baseCatalog),version:'xw506a02-r2-reduced-fixture',stores:baseCatalog.stores.filter(s=>s.id!==WX)};
  await ctx.restart(reduced);
  const f=await ctx.login('finance');
  const reducedView=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,f));
  assert.deepEqual(reducedView.stores.map(x=>x.id),reduced.stores.map(s=>s.id));
  assert.deepEqual(reducedView.storeSummaries.map(x=>x.storeId),reduced.stores.map(s=>s.id));
  assert.equal(reducedView.batches.length,2);
  const legacy=reducedView.procurement.find(x=>x.id===historicalPo.id);
  assert.equal(legacy.totalFen,historicalPo.totalFen);
  assert.equal(legacy.storeId,WX);
  assert.deepEqual(legacy.nodes,[]);
  assert.equal(legacy.routeSource,'unknown'); assert.equal(legacy.deliveryAddress,null);
  assert.equal(legacy.deliveryAddressSource,'unknown');
  assert.equal(legacy.plannedStart,null);assert.equal(legacy.plannedEnd,null);
  assert.equal(legacy.cutoff,null);assert.equal(legacy.timezone,null);
  assert.equal(legacy.sla.status,'unknown');assert.equal(legacy.sla.lateMinutes,null);
  const shipmentView=reducedView.procurement.find(x=>x.id===shipmentOnlyPo.id);
  assert.deepEqual(shipmentView.nodes,recordedNodes);assert.equal(shipmentView.routeSource,'shipment_snapshot');
  assert.equal(shipmentView.plannedStart,planned.plannedStart);assert.equal(shipmentView.plannedEnd,planned.plannedEnd);
  assert.equal(shipmentView.deliveryAddress,null);assert.equal(shipmentView.deliveryAddressSource,'unknown');
  const recordedView=reducedView.procurement.find(x=>x.id===recordedPo.id);
  assert.deepEqual(recordedView.nodes,originalPoNodes);assert.equal(recordedView.routeSource,'purchase_snapshot');
  assert.equal(recordedView.deliveryAddress,originalAddress);assert.equal(recordedView.deliveryAddressSource,'purchase_snapshot');
  assert.equal(recordedView.plannedStart,planned.plannedStart);assert.equal(recordedView.plannedEnd,planned.plannedEnd);
  assert.equal(reducedView.reversals.length,1);
  assert.equal(reducedView.reversals[0].id,wxReversal.id);
  assert.equal(reducedView.batches.find(x=>x.id===wxBatch.id).reversal.id,wxReversal.id);
  assert.equal(reducedView.summary.settledFen,reducedView.batches.reduce((a,b)=>a+b.netFen,0));
  assert.equal(reducedView.summary.originalSettledFen,before.summary.originalSettledFen);
  assert.equal(reducedView.summary.reversalFen,reducedView.reversals.reduce((a,b)=>a+b.deltaFen,0));
  assert.equal(reducedView.summary.reversalFen,before.summary.reversalFen);
  assert.equal(reducedView.summary.effectiveSettledFen,lxBatch.netFen);
  assert.equal(reducedView.summary.reversalReviewFen,-wxBatch.netFen);
  assert.deepEqual(reducedView.storeSummaries[0],before.storeSummaries.find(x=>x.storeId===LX));
  assert.deepEqual(originals(ctx.db),frozen);
  assert.equal(ctx.db.get('SELECT organization_id FROM stores WHERE id=?',[WX]).organization_id,ORG);
  ctx.at(D3);
  const f3=await ctx.login('finance');
  const lxReversal=ok(await reverse(ctx,lxBatch,f3,'history-lx-next-day')).reversal;
  const next=ok(await ctx.call('/api/hq?date='+D3.slice(0,10),undefined,f3));
  assert.equal(next.summary.originalSettledFen,0);
  assert.equal(next.summary.reversalFen,lxReversal.deltaFen);
  assert.equal(next.summary.effectiveSettledFen,-lxBatch.netFen);
  assert.equal(next.summary.reversalReviewFen,-lxBatch.netFen-wxBatch.netFen);
  const previous=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,f3));
  assert.equal(previous.summary.reversalReviewFen,-wxBatch.netFen,'historical day does not include tomorrow reversal');
  assert.equal(previous.summary.effectiveSettledFen,lxBatch.netFen);
  assert.deepEqual(originals(ctx.db),frozen);
});

test('XW-506A-02-R2 HQ读取绑定组织；真实异组织职责、合法原批/逆向/原订单/采购隔离且全库勾稽投影不丢事实',async t=>{
  const ctx=await setup(t,['customer','finance']);
  const {db}=ctx;
  const {finance,lxBatch,wxBatch}=await twoBatches(ctx);
  const ownReverse=ok(await reverse(ctx,lxBatch,finance,'own-r2')).reversal;
  const ownView=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,finance));
  const otherOrg='r2-fixture-organization',otherStore='r2-fixture-store',otherProduct='r2-fixture-product',otherIngredient='r2-fixture-ingredient';
  const ts=ctx.clock().toISOString(), businessDate=D2.slice(0,10), foreignAmount=9876;
  db.run("INSERT INTO organizations(id,code,name,org_type,created_at,updated_at) VALUES (?,?,?,'headquarters',?,?)",[otherOrg,otherOrg,SAMPLE,ts,ts]);
  db.run("INSERT INTO stores(id,organization_id,code,name,store_type,created_at,updated_at) VALUES (?,?,?,?,'direct',?,?)",[otherStore,otherOrg,otherStore,SAMPLE,ts,ts]);
  db.run('INSERT INTO products(id,organization_id,sku_code,name,category,base_price_fen,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',[otherProduct,otherOrg,otherProduct,SAMPLE,'fixture',foreignAmount,ts,ts]);
  db.run("INSERT INTO ingredients(id,organization_id,code,name,unit,unit_type,created_at,updated_at) VALUES(?,?,?,?,?,'piece',?,?)",[otherIngredient,otherOrg,otherIngredient,SAMPLE,'份',ts,ts]);
  const username='r2-fixture-foreign-finance',password=randomBytes(24).toString('hex'),ar=createAuthRepository(db);
  const user=ar.createUser({organizationId:otherOrg,username,displayName:SAMPLE,passwordHash:hashPassword(password)},ctx.clock());
  ar.grantRoleScope({userId:user.id,organizationId:otherOrg,roleCode:'hq_finance'},ctx.clock());
  const foreignOrder=createOrdersRepository(db).createOrderWithItems({
    id:'r2-fixture-order',organizationId:otherOrg,storeId:otherStore,orderNo:'R2-FIXTURE-ORDER',businessDate,
    status:'paid',paymentStatus:'paid',paidFen:foreignAmount,subtotalFen:foreignAmount,totalFen:foreignAmount,
    paidAt:ts,ext:{paidBusinessDate:businessDate},items:[{productId:otherProduct,productNameSnapshot:SAMPLE,qty:1,unitPriceFen:foreignAmount,lineTotalFen:foreignAmount}],
  },ctx.clock());
  const ledger=createLedgerRepository(db);
  const sale=ledger.appendEntry({organizationId:otherOrg,storeId:otherStore,accountType:'retail_revenue',
    sourceType:'order',sourceId:foreignOrder.id,entryType:'credit',amountFen:foreignAmount,businessDate,
    snapshot:{orderId:foreignOrder.id,orderNumber:foreignOrder.orderNo},isSimulated:true},ctx.clock());
  const foreignBatch=ledger.createSettlementBatchWithItems({
    organizationId:otherOrg,storeId:otherStore,batchNo:'R2-FIXTURE-SETTLEMENT',settlementDate:businessDate,
    periodStartDate:businessDate,periodEndDate:businessDate,status:'settled',grossFen:foreignAmount,netFen:foreignAmount,
    isSimulated:true,createdByUserId:user.id,items:[{ledgerEntryId:sale.id,amountFen:foreignAmount}],
  },ctx.clock());
  const foreignReversal=ledger.createSettlementReversal({organizationId:otherOrg,storeId:otherStore,originalBatchId:foreignBatch.id,
    businessDate,deltaFen:-foreignAmount,actorUserId:user.id,reasonCode:REASON},ctx.clock());
  const foreignPo=createProcurementRepository(db).createPurchaseOrder({
    organizationId:otherOrg,storeId:otherStore,poNo:'R2-FIXTURE-PURCHASE',businessDate,deliveryDate:businessDate,
    totalFen:100,items:[{productId:otherIngredient,name:SAMPLE,unit:'份',qty:1,unitFen:100,totalFen:100}],
    snapshot:{deliveryAddress:'[示例]独立组织门店',nodes:[{id:'fixture-factory',name:'[示例]分拣仓'},{id:otherStore+'-hub',name:'[示例]配送站'},{id:otherStore+'-store',name:'[示例]门店'}]},
  },ctx.clock());
  const frozen=originals(db), events=allEvents(db);
  const foreignLogin=ok(await ctx.call('/api/auth/login',{username,password}));
  assert.equal(foreignLogin.userId,user.id);
  const foreignHeaders={authorization:'Bearer '+foreignLogin.token};
  const foreignMe=ok(await ctx.call('/api/auth/me',undefined,foreignHeaders));
  assert.ok(foreignMe.roleScopes.some(s=>s.organizationId===otherOrg&&s.role==='hq_finance'));
  assert.equal((await ctx.call('/api/hq?date='+businessDate,undefined,foreignHeaders)).status,403);
  const own=ok(await ctx.call('/api/hq?date='+businessDate,undefined,finance));
  assert.deepEqual(own,ownView,'other-org facts never change authorized HQ response');
  assert.equal(own.summary.originalSettledFen,lxBatch.netFen+wxBatch.netFen);
  assert.equal(own.summary.reversalFen,ownReverse.deltaFen);
  assert.equal(own.summary.reversalReviewFen,ownReverse.deltaFen);
  assert.equal(own.summary.effectiveSettledFen,wxBatch.netFen);
  assert.ok(!JSON.stringify(own).includes(otherOrg));
  assert.ok(!JSON.stringify(own).includes(otherStore));
  assert.ok(!JSON.stringify(own).includes(foreignReversal.id));
  // Full storage projection must remain intact for storage-level reconciliation.
  const all=exportSqliteStateProjection(db,{now:ctx.clock()});
  assert.ok(all.orders.some(x=>x.id===foreignOrder.id));
  assert.ok(all.ledger.some(x=>x.id===sale.id));
  assert.ok(all.batches.some(x=>x.id===foreignBatch.id));
  assert.ok(all.reversals.some(x=>x.id===foreignReversal.id));
  assert.ok(all.procurement.some(x=>x.id===foreignPo.id));
  assert.deepEqual(originals(db),frozen);
  assert.deepEqual(allEvents(db),events);
});
