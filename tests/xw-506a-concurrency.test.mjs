import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { hashPassword } from '../server/auth.mjs';
import { createDemoServer } from '../server/index.mjs';

const CATALOG = JSON.parse(readFileSync(new URL('../config/catalog.json', import.meta.url), 'utf8'));
const LX = 'longxu';
const WX = 'wanxiu';
const WAVE_SIZE = 20;
const START = '2026-12-16T03:00:00.000Z';
const SAMPLE = '[示例] XW-506A-01';
const roleDefs = {
  customer: [{ role: 'customer' }],
  otherCustomer: [{ role: 'customer' }],
  lx: [{ role: 'store_manager', storeId: LX }],
  wx: [{ role: 'store_manager', storeId: WX }],
  supply: [{ role: 'hq_supply' }],
  finance: [{ role: 'hq_finance' }],
  admin: [{ role: 'hq_admin' }],
  courier: [{ role: 'courier' }],
  dual: [{ role: 'store_manager', storeId: LX }, { role: 'hq_supply' }],
};

async function setup(t, actors, initial = START) {
  const dir = mkdtempSync(join(tmpdir(), 'xw506a-'));
  const people = Object.fromEntries(actors.map(name => {
    const password = randomBytes(24).toString('hex');
    return [name, { password, registration: {
      id: `usr-xw506a-${name}`,
      username: `fixture-xw506a-${name}`,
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
  server = createDemoServer({
    db: null,
    sqlitePath: join(dir, 'acceptance.sqlite'),
    storageBackend: 'sqlite',
    auditLogPath: join(dir, 'audit.jsonl'),
    seed: false,
    now: () => clock,
    env: {
      DEMO_MODE: '1',
      STORAGE_BACKEND: 'sqlite',
      AUTH_USERS_JSON: JSON.stringify(Object.values(people).map(p => p.registration)),
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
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
  return { server, port, call, login, db: server.sqliteService.db,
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
    if (req.headers['x-xw506a-wave'] !== marker) return;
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
            ...spec.headers, 'x-xw506a-wave': marker,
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

async function discardAcceptedResponse(ctx, path, body, headers) {
  const payload = Buffer.from(JSON.stringify(body));
  await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: ctx.port, path, method: 'POST', agent: false,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': payload.length } }, res => {
      // Server has produced a response, but the simulated caller deliberately loses the response
      // body and status. No order ID is taken from this transport.
      res.on('error', () => {});
      res.destroy();
      resolve();
    });
    req.once('error', reject);
    req.setTimeout(10_000, () => req.destroy(new Error('response-loss fixture timed out')));
    req.end(payload);
  });
}

const ok = (r, msg = 'expected successful HTTP request') => { assert.equal(r.status, 200, msg); return r.data; };
const allOk = (rows, msg) => { assert.equal(rows.length, WAVE_SIZE); rows.forEach((r, i) => ok(r, `${msg} #${i}`)); };
const ids = rows => [...new Set(rows.map(r => r.data.id))];
const one = (db, sql, args = []) => db.get(sql, args);
const count = (db, sql, args = []) => one(db, sql, args).n;
const balances = (db, storeId) => db.all(
  'SELECT ingredient_id,on_hand_qty,reserved_qty,available_qty,version FROM inventory_balances WHERE store_id=? ORDER BY ingredient_id',
  [storeId]);
function qtyMap(rows) { return Object.fromEntries(rows.map(r => [r.ingredient_id, r])); }
function expectedInitial(storeId) {
  // Non-recipe supply catalog items are initialized to zero as documented by
  // server/db/repositories/inventory.mjs initializeBalancesForStore; assert them too.
  const out = { 'rice-pho': CATALOG.inventory.rice.initialStock[storeId],
    ...Object.fromEntries(CATALOG.inventory.ingredients.map(i => [i.id, i.initialStock[storeId]])) };
  for (const supply of CATALOG.supplies) if (!Object.hasOwn(out,supply.id)) out[supply.id]=0;
  return out;
}
function assertBalances(db, storeId, onHand, reserved = {}) {
  const actual = qtyMap(balances(db, storeId));
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(onHand).sort());
  for (const id of Object.keys(onHand)) {
    assert.equal(actual[id].on_hand_qty, onHand[id], `${storeId}/${id} on-hand`);
    assert.equal(actual[id].reserved_qty, reserved[id] || 0, `${storeId}/${id} reserved`);
    assert.equal(actual[id].available_qty, onHand[id] - (reserved[id] || 0), `${storeId}/${id} available`);
    assert.ok(actual[id].available_qty >= 0, 'negative available stock');
  }
}
function recipe(item) {
  const inv = CATALOG.inventory;
  const per = { 'rice-pho': inv.rice.sizeUsage[item.sizeId] };
  for (const component of [inv.productRecipes[item.productId] || {}, ...item.toppingIds.map(t => inv.toppingRecipes[t] || {})]) {
    for (const [id, qty] of Object.entries(component)) per[id] = (per[id] || 0) + qty;
  }
  return Object.fromEntries(Object.entries(per).map(([id, qty]) => [id, qty * item.qty]));
}
function scale(qty, n) { return Object.fromEntries(Object.entries(qty).map(([id, q]) => [id, q * n])); }
function subtract(initial, ...deltas) { return Object.fromEntries(Object.entries(initial).map(([id, qty]) => [id, qty - deltas.reduce((n, d) => n + (d[id] || 0), 0)])); }
const rich = { productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg','beef','greens','tofu'], qty: 1 };
const plain = { productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 };
function orderBody(storeId, requestId, item = plain, clientId = 'xw506a-fixture-client') {
  return { storeId, clientId, requestId, channel: 'mini', diningType: 'pickup', items: [item], note: SAMPLE };
}
const key = (headers, id) => ({ ...headers, 'idempotency-key': id });
const noHangingIdem = db => assert.equal(count(db, "SELECT COUNT(*) AS n FROM idempotency_keys WHERE status='in_progress'"), 0);
function assertOrderRecipe(db, orderId, storeId, expected, status) {
  const rows = db.all('SELECT ingredient_id,qty,status,store_id FROM inventory_reservations WHERE order_id=? ORDER BY ingredient_id', [orderId]);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.ingredient_id,r.qty])), expected);
  assert.equal(rows.length, Object.keys(expected).length);
  assert.ok(rows.every(r => r.status === status && r.store_id === storeId));
}

test('XW-506A-01 20并发独立订单：配方每项与三量守恒、防超卖、取餐号与门店隔离', async t => {
  const ctx = await setup(t, ['customer']);
  const { db } = ctx;
  const auth = await ctx.login('customer');
  const init = expectedInitial(LX);
  const other = balances(db, WX);
  assertBalances(db,LX,init);
  assertBalances(db,WX,expectedInitial(WX));
  const rcp = recipe(rich);
  const expectedWinners = Math.min(WAVE_SIZE, ...Object.entries(rcp).map(([id, n]) => Math.floor(init[id] / n)));
  assert.ok(expectedWinners > 0 && expectedWinners < WAVE_SIZE);
  const rows = await burst(t,ctx,'independent-order', i => ({
    path: '/api/orders', body: orderBody(LX,`xw506a-burst-order-${i}`,rich,`xw506a-client-${i}`), headers: auth,
  }));
  const winners = rows.filter(r=>r.status===200);
  const losers = rows.filter(r=>r.status===409 && r.data.code==='INSUFFICIENT_STOCK');
  assert.equal(winners.length,expectedWinners);
  assert.equal(losers.length,WAVE_SIZE-expectedWinners);
  assert.equal(ids(winners).length,expectedWinners);
  assert.equal(new Set(winners.map(r=>r.data.pickupNo)).size,expectedWinners);
  assert.deepEqual(db.all('SELECT id FROM orders WHERE store_id=? ORDER BY id',[LX]).map(r=>r.id),ids(winners).sort());
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM orders WHERE store_id=?',[WX]),0);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM orders WHERE customer_user_id=? AND status=?',['usr-xw506a-customer','pending_payment']),expectedWinners);
  for (const r of winners) assertOrderRecipe(db,r.data.id,LX,rcp,'active');
  assertBalances(db,LX,init,scale(rcp,expectedWinners));
  assert.deepEqual(balances(db,WX),other);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type='order_deduct'"),0);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM ledger_entries WHERE account_type='retail_revenue'"),0);
  noHangingIdem(db);
});

test('XW-506A-01 同一批准业务20次并发与响应丢失后重试：仅认原订单及原归属', async t => {
  const ctx = await setup(t,['customer','otherCustomer']);
  const {db}=ctx;
  const auth = await ctx.login('customer'), otherAuth = await ctx.login('otherCustomer');
  const init = expectedInitial(LX), untouched=balances(db,WX);
  const body=orderBody(LX,'xw506a-repeat-request',rich);
  const k='xw506a-repeat-order-key';
  const rows=await burst(t,ctx,'same-order-intent',()=>({path:'/api/orders',body,headers:key(auth,k)}));
  allOk(rows,'duplicate create');
  assert.equal(ids(rows).length,1);
  const id=ids(rows)[0];
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM orders'),1);
  assertOrderRecipe(db,id,LX,recipe(rich),'active');
  const recovered=ok(await ctx.call('/api/orders',body,key(auth,k)));
  assert.equal(recovered.id,id);
  const different=await ctx.call('/api/orders',{...body,items:[plain]},key(auth,k));
  assert.equal(different.status,409);
  // A real authenticated different customer must never receive the original owner's order.
  const otherOwn=ok(await ctx.call('/api/orders?clientId=xw506a-fixture-client',undefined,otherAuth));
  assert.equal(otherOwn.orders.length,0);

  const lostBody=orderBody(LX,'xw506a-loss-request',plain);
  const lostKey='xw506a-loss-order-key';
  await discardAcceptedResponse(ctx,'/api/orders',lostBody,key(auth,lostKey));
  const preRetry=db.all('SELECT id FROM orders ORDER BY id').map(r=>r.id);
  assert.equal(preRetry.length,2);
  const originalLostId=preRetry.find(x=>x!==id);
  assert.ok(originalLostId);
  const retry=ok(await ctx.call('/api/orders',lostBody,key(auth,lostKey)));
  assert.equal(retry.id,originalLostId);
  assert.deepEqual(db.all('SELECT id FROM orders ORDER BY id').map(r=>r.id),preRetry);
  assertOrderRecipe(db,originalLostId,LX,recipe(plain),'active');
  const totalReserved={...recipe(rich)};
  for (const [k,v] of Object.entries(recipe(plain))) totalReserved[k]=(totalReserved[k]||0)+v;
  assertBalances(db,LX,init,totalReserved);
  assert.deepEqual(balances(db,WX),untouched);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM idempotency_keys WHERE business_type='order' AND status='completed'"),2);
  noHangingIdem(db);
});

async function order(ctx,actor,storeId,id,item=plain) {
  return ok(await ctx.call('/api/orders',orderBody(storeId,id,item),actor));
}
async function payment(ctx,actor,o,k) {
  return ok(await ctx.call(`/api/orders/${o.id}/pay`,{},key(actor,k)));
}
function paidRows(db,id) {
  return db.all("SELECT pt.* FROM payment_transactions pt JOIN payment_intents pi ON pi.id=pt.payment_intent_id WHERE pi.biz_type='retail_order' AND pi.order_id=? ORDER BY pt.id",[id]);
}
function assertRetailRefund(db,o,restored) {
  const p=paidRows(db,o.id);
  assert.equal(p.length,1);
  assert.equal(p[0].amount_fen,o.totalFen);
  assert.equal(p[0].is_simulated,1);
  assert.equal(p[0].store_id,o.storeId);
  const refunds=db.all('SELECT * FROM refunds WHERE order_id=?',[o.id]);
  assert.equal(refunds.length,1);
  const r=refunds[0];
  assert.equal(r.amount_fen,o.totalFen);
  assert.ok(r.amount_fen<=p[0].amount_fen);
  assert.equal(r.payment_transaction_id,p[0].id);
  assert.equal(r.inventory_restored,restored?1:0);
  assert.equal(r.is_simulated,1);
  const sale=db.all("SELECT amount_fen,store_id FROM ledger_entries WHERE account_type='retail_revenue' AND source_type='order' AND source_id=?",[o.id]);
  const debit=db.all("SELECT amount_fen,store_id FROM ledger_entries WHERE account_type='retail_refund' AND source_type='refund' AND source_id=?",[r.id]);
  assert.equal(sale.length,1);
  assert.equal(debit.length,1);
  assert.equal(sale[0].amount_fen,o.totalFen);
  assert.equal(debit[0].amount_fen,-o.totalFen);
  assert.equal(sale[0].store_id,o.storeId);
  assert.equal(debit[0].store_id,o.storeId);
  const snapshot=one(db,'SELECT status,paid_fen,refunded_fen,payment_status FROM orders WHERE id=?',[o.id]);
  assert.equal(snapshot.status,'refunded');
  assert.equal(snapshot.payment_status,'refunded');
  assert.equal(snapshot.paid_fen,o.totalFen);
  assert.equal(snapshot.refunded_fen,o.totalFen);
  return r;
}
function assertMovementRecipe(db,sourceId,type,expected,sign=1) {
  const movements=db.all('SELECT ingredient_id,qty_delta FROM inventory_movements WHERE source_id=? AND movement_type=? ORDER BY ingredient_id',[sourceId,type]);
  assert.equal(movements.length,Object.keys(expected).length);
  assert.deepEqual(Object.fromEntries(movements.map(m=>[m.ingredient_id,m.qty_delta])),scale(expected,sign));
}

test('XW-506A-01 20并发模拟付款、退款与超时：单笔记账、按制作状态一次返库、越权拒绝', async t => {
  const ctx=await setup(t,['customer','finance','admin','lx','wx']);
  const {db}=ctx;
  const customer=await ctx.login('customer'), finance=await ctx.login('finance'), admin=await ctx.login('admin');
  const lx=await ctx.login('lx',LX), wx=await ctx.login('wx',WX);
  const init=expectedInitial(LX), other=balances(db,WX), rcp=recipe(rich);
  const unmade=await order(ctx,customer,LX,'xw506a-unmade',rich);
  const noPayBefore=paidRows(db,unmade.id);
  assert.equal((await ctx.call(`/api/orders/${unmade.id}/pay`,{},admin)).status,403);
  assert.equal((await ctx.call(`/api/orders/${unmade.id}/pay`,{},wx)).status,403);
  assert.deepEqual(paidRows(db,unmade.id),noPayBefore);
  const payWave=await burst(t,ctx,'retail-pay',i=>({path:`/api/orders/${unmade.id}/pay`,body:{},headers:key(customer,i<10?'xw506a-pay-repeat':`xw506a-pay-${i}`)}));
  allOk(payWave,'pay');
  assert.equal(ids(payWave).length,1);
  assert.equal(ids(payWave)[0],unmade.id);
  assert.equal(paidRows(db,unmade.id).length,1);
  assert.equal(paidRows(db,unmade.id)[0].amount_fen,unmade.totalFen);
  assertOrderRecipe(db,unmade.id,LX,rcp,'consumed');
  assertMovementRecipe(db,unmade.id,'order_deduct',rcp,-1);
  assertBalances(db,LX,subtract(init,rcp));
  const preRefund=one(db,'SELECT status,refunded_fen FROM orders WHERE id=?',[unmade.id]);
  assert.equal((await ctx.call(`/api/orders/${unmade.id}/refund`,{reason:SAMPLE},admin)).status,403);
  assert.equal((await ctx.call(`/api/orders/${unmade.id}/refund`,{reason:SAMPLE},wx)).status,403);
  assert.deepEqual(one(db,'SELECT status,refunded_fen FROM orders WHERE id=?',[unmade.id]),preRefund);
  const refundWave=await burst(t,ctx,'retail-refund-unmade',i=>({path:`/api/orders/${unmade.id}/refund`,body:{reason:SAMPLE},headers:key(finance,i<10?'xw506a-refund-repeat':`xw506a-refund-${i}`)}));
  allOk(refundWave,'refund');
  assert.equal(ids(refundWave)[0],unmade.id);
  const unmadeRefund=assertRetailRefund(db,unmade,true);
  assertMovementRecipe(db,unmadeRefund.id,'order_refund_return',rcp);
  assertBalances(db,LX,init);
  assert.equal((await ctx.call(`/api/orders/${unmade.id}/pay`,{},key(customer,'xw506a-post-refund-pay'))).status,409);
  assert.equal(paidRows(db,unmade.id).length,1);

  const made=await order(ctx,customer,LX,'xw506a-made',rich);
  await payment(ctx,customer,made,'xw506a-made-pay');
  ok(await ctx.call(`/api/orders/${made.id}/status`,{status:'preparing'},lx));
  const madeWave=await burst(t,ctx,'retail-refund-preparing',i=>({path:`/api/orders/${made.id}/refund`,body:{reason:SAMPLE},headers:key(finance,i<10?'xw506a-made-repeat':`xw506a-made-refund-${i}`)}));
  allOk(madeWave,'made refund');
  const madeRefund=assertRetailRefund(db,made,false);
  assertMovementRecipe(db,made.id,'order_deduct',rcp,-1);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM inventory_movements WHERE source_id=? AND movement_type='order_refund_return'",[madeRefund.id]),0);
  assertBalances(db,LX,subtract(init,rcp));
  const expired=await order(ctx,customer,LX,'xw506a-expired',rich);
  ctx.at('2026-12-16T03:16:00.000Z');
  const expiredWave=await burst(t,ctx,'retail-pay-expired',i=>({path:`/api/orders/${expired.id}/pay`,body:{},headers:key(customer,`xw506a-expired-pay-${i}`)}));
  assert.ok(expiredWave.every(r=>r.status===409));
  assert.equal(one(db,'SELECT status FROM orders WHERE id=?',[expired.id]).status,'expired');
  assertOrderRecipe(db,expired.id,LX,rcp,'expired');
  assert.equal(paidRows(db,expired.id).length,0);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM ledger_entries WHERE source_id=?",[expired.id]),0);
  assertBalances(db,LX,subtract(init,rcp));
  assert.deepEqual(balances(db,WX),other);
  noHangingIdem(db);
});

test('XW-506A-01 20并发首次与补发签收：同阶段唯一、实收不超采购、职责分离与门店隔离', async t => {
  const ctx=await setup(t,['dual','lx','wx','supply','courier']);
  const {db}=ctx;
  const dual=await ctx.login('dual'), lx=await ctx.login('lx',LX), wx=await ctx.login('wx',WX);
  const supply=await ctx.login('supply'), courier=await ctx.login('courier');
  const init=expectedInitial(LX), other=balances(db,WX);
  const po=ok(await ctx.call('/api/procurement',{storeId:LX,requestId:'xw506a-po-intent',items:[{productId:'rice-pho',qty:2}]},dual));
  const base=`/api/supply/orders/${po.id}`;
  const denied=await ctx.call(base+'/approval',{action:'approve'},dual);
  assert.equal(denied.status,403);
  assert.equal(denied.data.code,'SELF_APPROVAL_FORBIDDEN');
  assert.equal(one(db,'SELECT approval_status FROM purchase_orders WHERE id=?',[po.id]).approval_status,'pending');
  ok(await ctx.call(base+'/approval',{action:'approve'},supply));
  ok(await ctx.call(base+'/pay',{action:'wallet'},lx));
  ok(await ctx.call(base+'/dispatch',{action:'pack'},supply));
  ok(await ctx.call(base+'/dispatch',{action:'dispatch'},supply));
  ok(await ctx.call(base+'/dispatch',{action:'arrive',nodeId:`${LX}-hub`},courier));
  ok(await ctx.call(base+'/dispatch',{action:'deliver'},courier));
  const initial={items:[{productId:'rice-pho',acceptedQty:1}],issueType:'shortage',note:SAMPLE,receiptStage:'initial'};
  const reship={items:[{productId:'rice-pho',acceptedQty:1}],note:SAMPLE,receiptStage:'reship'};
  // Store-scoped lookup intentionally does not expose the other store's order existence.
  assert.equal((await ctx.call(base+'/receipt',initial,wx)).status,404);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM purchase_receipts WHERE purchase_order_id=?',[po.id]),0);
  assertBalances(db,LX,init);
  const first=await burst(t,ctx,'purchase-receipt-initial',i=>({path:base+'/receipt',body:initial,headers:key(lx,i<10?'xw506a-receipt-repeat':`xw506a-initial-${i}`)}));
  allOk(first,'initial receipts');
  assert.ok(first.every(r=>r.data.receiptStage==='initial'));
  assert.ok(first.some(r=>r.data.applied===true));
  const afterFirst={...init,'rice-pho':init['rice-pho']+CATALOG.inventory.rice.caseGrams};
  assertBalances(db,LX,afterFirst);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM purchase_receipts WHERE purchase_order_id=?',[po.id]),1);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM receipt_items WHERE purchase_order_id=?',[po.id]),1);
  assert.equal((await ctx.call(base+'/receipt',reship,lx)).status,409);
  ok(await ctx.call(base+'/discrepancy',{action:'reshipped',note:SAMPLE},supply));
  const second=await burst(t,ctx,'purchase-receipt-reship',i=>({path:base+'/receipt',body:reship,headers:key(lx,i<10?'xw506a-reship-repeat':`xw506a-reship-${i}`)}));
  allOk(second,'reship receipts');
  assert.ok(second.every(r=>r.data.receiptStage==='reship'));
  assert.ok(second.some(r=>r.data.applied===true));
  const receipts=db.all('SELECT id,stage,store_id FROM purchase_receipts WHERE purchase_order_id=? ORDER BY stage',[po.id]);
  assert.deepEqual(receipts.map(r=>r.stage),['initial','reship']);
  for (const r of receipts) {
    assert.equal(r.store_id,LX);
    const detail=db.all('SELECT received_qty FROM receipt_items WHERE receipt_id=?',[r.id]);
    assert.equal(detail.length,1);
    assert.equal(detail[0].received_qty,1);
    const batch=db.all('SELECT id,initial_qty,remaining_qty,source_type,batch_no,store_id,ingredient_id FROM inventory_batches WHERE source_id=?',[r.id]);
    assert.equal(batch.length,1);
    // Purchase batch history and batch movements use purchased cases; inventory balances and
    // inventory movements use grams for rice. Assert exact conversion rather than mixing units.
    assert.equal(batch[0].initial_qty,detail[0].received_qty);
    assert.equal(batch[0].remaining_qty,detail[0].received_qty);
    assert.equal(batch[0].store_id,LX);
    assert.equal(batch[0].ingredient_id,'rice-pho');
    assert.equal(batch[0].source_type,r.stage==='initial'?'purchase_receipt':'reship_receipt');
    assert.ok(batch[0].batch_no.endsWith('-'+r.stage));
    const batchMoves=db.all('SELECT qty_delta,remaining_after,store_id,ingredient_id,movement_type FROM batch_movements WHERE batch_id=? AND source_id=?',[batch[0].id,r.id]);
    assert.equal(batchMoves.length,1);
    assert.equal(batchMoves[0].qty_delta,detail[0].received_qty);
    assert.equal(batchMoves[0].remaining_after,detail[0].received_qty);
    assert.equal(batchMoves[0].movement_type,'inbound');
    assert.equal(batchMoves[0].store_id,LX);
    assert.equal(batchMoves[0].ingredient_id,'rice-pho');
    assertMovementRecipe(db,r.id,r.stage==='initial'?'purchase_receipt':'reship_receipt',{'rice-pho':CATALOG.inventory.rice.caseGrams});
  }
  const line=one(db,'SELECT ordered_qty,received_qty FROM purchase_items WHERE purchase_order_id=?',[po.id]);
  assert.equal(line.ordered_qty,2);
  assert.equal(line.received_qty,line.ordered_qty);
  assert.equal(one(db,'SELECT COALESCE(SUM(received_qty),0) AS n FROM receipt_items WHERE purchase_order_id=?',[po.id]).n,line.ordered_qty);
  assertBalances(db,LX,{...init,'rice-pho':init['rice-pho']+2*CATALOG.inventory.rice.caseGrams});
  assert.deepEqual(balances(db,WX),other);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM purchase_receipts WHERE store_id=?',[WX]),0);
  noHangingIdem(db);
});

function formalBatches(db) {
  return db.all("SELECT * FROM settlement_batches WHERE status IN ('pending_payout','transferred','settled','carry_forward') ORDER BY settlement_date,store_id");
}
function assertBatchLedger(db) {
  const ss=formalBatches(db);
  assert.equal(new Set(ss.map(b=>`${b.store_id}:${b.settlement_date}`)).size,ss.length);
  assert.equal(count(db,'SELECT COUNT(*) AS n FROM (SELECT ledger_entry_id FROM settlement_items GROUP BY ledger_entry_id HAVING COUNT(*)>1)'),0);
  for (const batch of ss) {
    const items=db.all('SELECT si.amount_fen,si.store_id,le.store_id AS ledger_store,le.amount_fen AS ledger_amount,le.is_simulated FROM settlement_items si JOIN ledger_entries le ON le.id=si.ledger_entry_id WHERE si.settlement_batch_id=?',[batch.id]);
    assert.ok(items.length>0);
    assert.ok(items.every(x=>x.store_id===batch.store_id&&x.ledger_store===batch.store_id&&x.amount_fen===x.ledger_amount&&x.is_simulated===1));
    assert.equal(items.reduce((s,x)=>s+x.amount_fen,0),batch.net_fen);
    assert.equal(batch.gross_fen-batch.refund_fen-batch.fee_fen,batch.net_fen);
    assert.equal(batch.is_simulated,1);
  }
}
function frozenBatchRows(db, ids) {
  return ids.map(id=>({
    batch: one(db,'SELECT * FROM settlement_batches WHERE id=?',[id]),
    items: db.all('SELECT * FROM settlement_items WHERE settlement_batch_id=? ORDER BY id',[id]),
  }));
}

test('XW-506A-01 20并发财务T+1模拟结算：同门店同日一次归集、跨日负额结转、已归集不可直接作废', async t => {
  const ctx=await setup(t,['customer','finance','admin']);
  const {db}=ctx;
  const customer=await ctx.login('customer');
  let finance=await ctx.login('finance'), admin=await ctx.login('admin');
  const lxA=await order(ctx,customer,LX,'xw506a-settle-lxa',rich);
  const lxB=await order(ctx,customer,LX,'xw506a-settle-lxb',plain);
  const wxA=await order(ctx,customer,WX,'xw506a-settle-wxa',plain);
  await payment(ctx,customer,lxA,'xw506a-pay-lxa');
  await payment(ctx,customer,lxB,'xw506a-pay-lxb');
  await payment(ctx,customer,wxA,'xw506a-pay-wxa');
  const day1=ok(await ctx.call('/api/hq/settle',{date:'2026-12-16'},finance));
  assert.equal(day1.batches.length,0,'T+1, same-day receipts must not be allocated');
  assert.equal(formalBatches(db).length,0);
  ctx.at('2026-12-17T03:00:00.000Z');
  finance=await ctx.login('finance'); admin=await ctx.login('admin');
  ok(await ctx.call(`/api/orders/${lxA.id}/refund`,{reason:SAMPLE},finance));
  const todayWx=await order(ctx,customer,WX,'xw506a-today-wx',plain);
  await payment(ctx,customer,todayWx,'xw506a-pay-today-wx');
  assert.equal((await ctx.call('/api/hq/settle',{date:'2026-12-17'},admin)).status,403);
  assert.equal(formalBatches(db).length,0);
  const settled=await burst(t,ctx,'daily-settlement',i=>({path:'/api/hq/settle',body:{date:'2026-12-17'},headers:key(finance,i<10?'xw506a-settlement-repeat':`xw506a-settlement-${i}`)}));
  allOk(settled,'settlement');
  const day2=formalBatches(db);
  assert.equal(day2.length,2);
  assert.ok(day2.every(b=>b.settlement_date==='2026-12-17'&&b.fee_fen===0));
  assert.deepEqual(Object.fromEntries(day2.map(b=>[b.store_id,b.net_fen])),{[LX]:lxB.totalFen,[WX]:wxA.totalFen});
  assert.ok(settled.every(r=>r.data.batches.map(b=>b.id).sort().join(',')===day2.map(b=>b.id).sort().join(',')));
  const frozenIds=day2.map(b=>b.id), frozen=frozenBatchRows(db,frozenIds);
  assert.equal(count(db,"SELECT COUNT(*) AS n FROM settlement_items si JOIN ledger_entries le ON le.id=si.ledger_entry_id WHERE le.source_type='order' AND le.source_id=?",[todayWx.id]),0,'new same-day sale is not allocated');
  assertBatchLedger(db);
  assert.throws(()=>db.run("UPDATE settlement_batches SET status='void' WHERE id=?",[day2[0].id]),/ERR_SETTLEMENT_STATUS_TRANSITION_INVALID|ERR_SETTLEMENT_VOID_HAS_ITEMS/);
  assert.deepEqual(frozenBatchRows(db,frozenIds),frozen);

  ok(await ctx.call(`/api/orders/${lxB.id}/refund`,{reason:SAMPLE},finance));
  ctx.at('2026-12-18T03:00:00.000Z');
  finance=await ctx.login('finance');
  const day3=ok(await ctx.call('/api/hq/settle',{date:'2026-12-18'},finance));
  assert.deepEqual(day3.batches.map(b=>b.storeId),[WX]);
  assert.equal(day3.batches[0].netFen,todayWx.totalFen);
  assert.equal(ok(await ctx.call('/api/hq?date=2026-12-18',undefined,finance)).storeSummaries.find(x=>x.storeId===LX).carryFen,lxB.totalFen);
  assert.deepEqual(frozenBatchRows(db,frozenIds),frozen);
  const lxNext=await order(ctx,customer,LX,'xw506a-next-lx',rich);
  assert.ok(lxNext.totalFen>lxB.totalFen);
  await payment(ctx,customer,lxNext,'xw506a-next-pay-lx');
  ctx.at('2026-12-19T03:00:00.000Z');
  finance=await ctx.login('finance');
  const day4=ok(await ctx.call('/api/hq/settle',{date:'2026-12-19'},finance));
  assert.equal(day4.batches.length,1);
  assert.equal(day4.batches[0].storeId,LX);
  assert.equal(day4.batches[0].netFen,lxNext.totalFen-lxB.totalFen);
  assert.deepEqual(frozenBatchRows(db,frozenIds),frozen);
  assertBatchLedger(db);
  noHangingIdem(db);
});
