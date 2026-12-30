import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';

import { bizDate, emptyState, createOrder as jsonCreateOrder, payOrder as jsonPayOrder } from '../server/model.mjs';
import { reserveRetail as jsonReserveRetail, consumeRetail as jsonConsumeRetail } from '../server/inventory.mjs';
import {
  openDatabase,
  withTransaction,
  createAuditRepository,
  createInventoryRepository,
  createSqliteStoreService,
  inspectRollbackGate,
  assertJsonRollbackAllowed,
  compareJsonAndSqlite,
  RollbackGateError,
} from '../server/db/index.mjs';

function makeTempDir(t, prefix = 'xunwei-batchC-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

async function startSqliteServer(t, {
  initial = '2026-12-16T04:00:00Z',
  db = null,
  sqlitePath = undefined,
  auditLogPath = null,
  seed = true,
  env = {},
} = {}) {
  let time = new Date(initial);
  const server = createDemoServer({
    db,
    sqlitePath,
    auditLogPath,
    seed,
    now: () => time,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', STORAGE_BACKEND: 'sqlite', ...env },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const call = async (path, body, headers = {}) => {
    const res = await fetch(
      origin + path,
      body === undefined
        ? { headers }
        : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
    const contentType = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    const data = contentType.includes('application/json') ? JSON.parse(text) : text;
    return { status: res.status, headers: res.headers, data, text, buf };
  };

  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const { status, data } = await call('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(status, 200);
    return { authorization: 'Bearer ' + data.token };
  };

  return {
    server,
    origin,
    at: iso => { time = new Date(iso); },
    getNow: () => time,
    call,
    login,
  };
}

const sampleOrder = (overrides = {}) => ({
  storeId: 'longxu',
  clientId: 'client-sqlite-01',
  requestId: 'req-sqlite-0001',
  items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 2 }],
  ...overrides,
});

async function deliverPo({ call, hq, store, courier, storeId, requestId, items }) {
  const poRes = await call('/api/procurement', { requestId, items }, store);
  assert.equal(poRes.status, 200);
  const po = poRes.data;
  const p = `/api/supply/orders/${po.id}`;
  assert.equal((await call(`${p}/approval`, { action: 'approve' }, hq)).status, 200);
  assert.equal((await call(`${p}/pay`, { action: 'wallet' }, store)).status, 200);
  assert.equal((await call(`${p}/dispatch`, { action: 'pack' }, hq)).status, 200);
  assert.equal((await call(`${p}/dispatch`, { action: 'dispatch' }, hq)).status, 200);
  assert.equal((await call(`${p}/dispatch`, { action: 'arrive', nodeId: `${storeId}-hub` }, courier)).status, 200);
  assert.equal((await call(`${p}/dispatch`, { action: 'deliver' }, courier)).status, 200);
  return po;
}

test('批次C 全链路兼容：SQLite 后端下三端 API（点单/POS/后厨/采购/签收/结算/退款/报表/CSV）与原有契约完全一致', async t => {
  const { server, at, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z' });
  assert.equal(server.storageBackend, 'sqlite');

  let hq = await login('hq');
  let lx = await login('store', 'longxu');
  const wx = await login('store', 'wanxiu');
  const courier = await login('logistics');

  // 健康检查与存储状态
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.mode, 'simulation');
  assert.equal(health.data.storage.backend, 'sqlite');

  const statusRes = await call('/api/hq/storage/status', undefined, hq);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.backend, 'sqlite');
  assert.equal(statusRes.data.pragmas.foreignKeys, true);
  assert.equal(statusRes.data.pragmas.recursiveTriggers, true);
  assert.equal(statusRes.data.pragmas.synchronous, 'FULL');
  assert.equal(statusRes.data.migrationVersion, 10);
  assert.equal(statusRes.data.rollbackGate.locked, false);
  // 非总部不可查存储诊断接口
  assert.equal((await call('/api/hq/storage/status', undefined, lx)).status, 403);
  assert.equal((await call('/api/hq/storage/status')).status, 403);

  // 顾客点单 + 付款 + 后厨流转
  const menu = await call('/api/catalog?storeId=longxu');
  assert.equal(menu.status, 200);
  assert.equal(menu.data.store.name, '梧州龙圩店');
  assert.equal(menu.data.stockGrams, 1500);

  const ordRes = await call('/api/orders', sampleOrder());
  assert.equal(ordRes.status, 200);
  const order = ordRes.data;
  assert.equal(order.totalFen, 4600);
  assert.equal(order.pickupNo, 'A001');
  // 幂等重放同请求
  assert.equal((await call('/api/orders', sampleOrder())).data.id, order.id);
  // 同 requestId 异参 409
  assert.equal((await call('/api/orders', sampleOrder({ note: '改备注' }))).status, 409);

  // 付款并扣减河粉+牛肉+卤蛋库存
  assert.equal((await call(`/api/orders/${order.id}/pay`, { clientId: 'client-sqlite-01' })).data.status, 'paid');
  const invAfterPay = (await call('/api/procurement', undefined, lx)).data.inventory;
  assert.equal(invAfterPay.riceGrams, 900); // 1500 - 600
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'beef').stockQty, 900); // 1000 - 100
  assert.equal(invAfterPay.ingredients.find(i => i.ingredientId === 'egg').stockQty, 18); // 20 - 2

  // 未制作退款自动回补库存；制作中退款不回补库存
  const unmadeOrd = (await call('/api/orders', sampleOrder({ requestId: 'req-unmade-001', items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }] }))).data;
  assert.equal((await call(`/api/orders/${unmadeOrd.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  const unmadeRef = await call(`/api/orders/${unmadeOrd.id}/refund`, {}, lx);
  assert.equal(unmadeRef.status, 200);
  assert.equal(unmadeRef.data.inventoryRestored, true);
  assert.equal(unmadeRef.data.inventoryReturnReason, 'unmade_auto_restored');
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 900);

  // POS 开单 + 后厨流转到 completed
  const posOrd = (await call('/api/orders', sampleOrder({ channel: 'pos', requestId: 'req-pos-0001' }), lx)).data;
  assert.equal((await call(`/api/orders/${posOrd.id}/pay`, {}, lx)).data.status, 'paid');
  for (const st of ['preparing', 'ready', 'completed']) {
    assert.equal((await call(`/api/orders/${order.id}/status`, { status: st }, lx)).data.status, st);
  }
  // 已完成订单退款不回补库存
  const riceBeforeCompletedRef = (await call('/api/procurement', undefined, lx)).data.inventory.riceGrams;
  const compRef = await call(`/api/orders/${order.id}/refund`, {}, lx);
  assert.equal(compRef.status, 200);
  assert.equal(compRef.data.inventoryRestored, false);
  assert.equal(compRef.data.inventoryReturnReason, 'prepared_no_auto_restore');
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, riceBeforeCompletedRef);

  // 总部 Banner 更新
  const banner = await call('/api/hq/banner', { active: true, title: 'SQLite 鲜汤河粉', kicker: '工厂直供', subtitle: '事务保障', cta: '去点单' }, hq);
  assert.equal(banner.status, 200);
  assert.equal((await call('/api/catalog')).data.banner.title, 'SQLite 鲜汤河粉');

  // 采购全链路
  const po = await deliverPo({ call, hq, store: lx, courier, storeId: 'longxu', requestId: 'po-sqlite-001', items: [{ productId: 'rice-pho', qty: 1 }] });
  const rec = await call(`/api/supply/orders/${po.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '完好' }, lx);
  assert.equal(rec.status, 200);
  assert.equal(rec.data.applied, true);
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, riceBeforeCompletedRef + 10000);

  // 经营报表与 CSV 导出
  const reports = await call('/api/hq/reports', undefined, hq);
  assert.equal(reports.status, 200);
  assert.equal(reports.data.currency, 'CNY');
  const csv = await call('/api/hq/reports/export?type=sales', undefined, hq);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.startsWith('\uFEFF'));
  assert.ok(csv.text.includes('模拟/演示标记'));
  assert.ok(!csv.text.includes('¥'));

  // 次日 T+1 结算
  at('2026-12-17T04:00:00Z');
  hq = await login('hq');
  lx = await login('store', 'longxu');
  const settleRes = await call('/api/hq/settle', { date: '2026-12-17' }, hq);
  assert.equal(settleRes.status, 200);
  // 龙圩：昨日种子 4000 + 今日 order(4600) - order退款(4600) + unmade(2000) - unmade退款(2000) + pos(4600) = 8600
  assert.equal(settleRes.data.batches.find(b => b.storeId === 'longxu').netFen, 8600);
  // 万秀：昨日种子 5400
  assert.equal(settleRes.data.batches.find(b => b.storeId === 'wanxiu').netFen, 5400);
  // 已有业务写入，回滚闸门已锁死
  assert.equal((await call('/api/hq/storage/status', undefined, hq)).data.rollbackGate.locked, true);
  // 确认未串店到万秀
  assert.equal((await call('/api/procurement', undefined, wx)).status, 403); // 令牌已跨天过期
});

test('批次C 事务原子性与失败全回滚：配菜不足/异常中止不留半写入订单、预占、账本或审计记录', async t => {
  const { server, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z', seed: false });
  const db = server.sqliteService.db;
  const lx = await login('store', 'longxu');

  // 1) 河粉充足(1500g)但卤蛋不足(20颗)，下单要 20 碗加蛋(需20颗，但先消耗 19 颗后再尝试 2 颗)
  // 先调低卤蛋库存到 1 颗，河粉保持 1500g
  withTransaction(db, tx => {
    tx.run("UPDATE inventory_balances SET on_hand_qty = 1, available_qty = 1 WHERE store_id = 'longxu' AND ingredient_id = 'egg'");
  });

  const beforeOrders = db.get('SELECT COUNT(*) AS cnt FROM orders').cnt;
  const beforeResv = db.get('SELECT COUNT(*) AS cnt FROM inventory_reservations').cnt;
  const beforeAudits = db.get('SELECT COUNT(*) AS cnt FROM audit_logs').cnt;

  // 下单 2 碗招牌牛肉河粉 + 卤蛋：河粉 400g 足够，但卤蛋需 2 颗 > 1 颗 -> 预占阶段抛 409 INSUFFICIENT_STOCK
  const failRes = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-atomic-01',
    requestId: 'req-atomic-fail-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
  });
  assert.equal(failRes.status, 409);
  assert.equal(failRes.data.code, 'INSUFFICIENT_STOCK');

  // 严格校验全回滚：orders、order_items、inventory_reservations、inventory_balances、audit_logs、idempotency_keys 全部零残留
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, beforeOrders);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM order_items').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM inventory_reservations').cnt, beforeResv);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM audit_logs').cnt, beforeAudits);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM idempotency_keys WHERE scope = 'order.create'").cnt, 0);
  const riceBal = db.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(riceBal.reserved_qty, 0);
  assert.equal(riceBal.available_qty, 1500);

  // 2) 付款事务失败全回滚：破坏预占后付款抛 409，orders 保持 pending_payment 且零支付/账本记录
  const okOrd = (await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-atomic-01',
    requestId: 'req-atomic-ok-01',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  })).data;
  withTransaction(db, tx => {
    tx.run("UPDATE inventory_balances SET on_hand_qty = 0, reserved_qty = 0, available_qty = 0 WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  });
  const payFail = await call(`/api/orders/${okOrd.id}/pay`, { clientId: 'client-atomic-01' });
  assert.equal(payFail.status, 409);
  assert.equal(db.get('SELECT status, payment_status FROM orders WHERE id = ?', [okOrd.id]).status, 'pending_payment');
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM payment_transactions').cnt, 2); // 仅两家店初始钱包种子
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE account_type = 'retail_revenue'").cnt, 0);
  assert.ok(lx);
});

test('批次C 并发防超卖与超时取消：15 并发争抢 1500g 河粉精准成交 5 单零超卖，超时自动释放预占', async t => {
  const { server, at, call } = await startSqliteServer(t, { initial: '2026-12-16T03:00:00Z', seed: false });
  const db = server.sqliteService.db;

  // 15 个并发下单请求争抢龙圩店 1500g 河粉（每单大碗 300g，理论最多 5 单）
  const burst = await Promise.all(
    Array.from({ length: 15 }, (_, idx) =>
      call('/api/orders', {
        storeId: 'longxu',
        clientId: `client-burst-${String(idx).padStart(2, '0')}`,
        requestId: `req-burst-${String(idx).padStart(2, '0')}`,
        items: [{ productId: 'sour-pho', sizeId: 'large', toppingIds: [], qty: 1 }],
      })
    )
  );
  const winners = burst.filter(r => r.status === 200);
  const losers = burst.filter(r => r.status === 409 && r.data.code === 'INSUFFICIENT_STOCK');
  assert.equal(winners.length, 5);
  assert.equal(losers.length, 10);

  // 取餐号唯一且无重复
  const pickupNos = new Set(winners.map(w => w.data.pickupNo));
  assert.equal(pickupNos.size, 5);

  // 库存三量严格守恒：on_hand=1500, reserved=1500, available=0
  const bal = db.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(bal.on_hand_qty, 1500);
  assert.equal(bal.reserved_qty, 1500);
  assert.equal(bal.available_qty, 0);

  // 前 2 单在有效期内付款，剩余 3 单超时 16 分钟自动释放预占
  assert.equal((await call(`/api/orders/${winners[0].data.id}/pay`, { clientId: winners[0].data.clientId })).status, 200);
  assert.equal((await call(`/api/orders/${winners[1].data.id}/pay`, { clientId: winners[1].data.clientId })).status, 200);

  at('2026-12-16T03:16:00Z');
  // 查菜单立即可见释放后的 900g
  assert.equal((await call('/api/catalog?storeId=longxu')).data.stockGrams, 900);
  // 尝试支付已超时的第 3 单 -> 409 且持久化为 expired + 写入 order.expire 审计
  const latePay = await call(`/api/orders/${winners[2].data.id}/pay`, { clientId: winners[2].data.clientId });
  assert.equal(latePay.status, 409);
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [winners[2].data.id]).status, 'expired');
  const balAfterExpire = db.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(balAfterExpire.on_hand_qty, 900);
  assert.equal(balAfterExpire.reserved_qty, 0);
  assert.equal(balAfterExpire.available_qty, 900);
  assert.ok(db.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'order.expire'").cnt >= 3);

  // 超时释放后新下单 3 碗大碗（900g）可成功，第 4 碗仍被防超卖拦截
  const afterExpire = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-after-exp',
    requestId: 'req-after-exp-01',
    items: [{ productId: 'sour-pho', sizeId: 'large', toppingIds: [], qty: 3 }],
  });
  assert.equal(afterExpire.status, 200);
  const blockedAgain = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'client-after-exp',
    requestId: 'req-after-exp-02',
    items: [{ productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(blockedAgain.status, 409);
  assert.equal(blockedAgain.data.code, 'INSUFFICIENT_STOCK');
});

test('批次C 跨连接文件库并发：WAL + BEGIN IMMEDIATE + synchronous=FULL 多连接竞争扣减零超卖', async t => {
  const dir = makeTempDir(t, 'xunwei-wal-');
  const sqliteFile = join(dir, 'concurrent.sqlite');

  const dbA = openDatabase({ path: sqliteFile });
  const dbB = openDatabase({ path: sqliteFile });
  t.after(() => {
    dbA.close();
    dbB.close();
  });

  const svcA = createSqliteStoreService({ db: dbA, seed: false, now: () => new Date('2026-12-16T04:00:00Z') });
  const svcB = createSqliteStoreService({ db: dbB, seed: false, now: () => new Date('2026-12-16T04:00:00Z') });

  assert.equal(dbA.getInfo().pragmas.journalMode, 'wal');
  assert.equal(dbA.getInfo().pragmas.foreignKeys, true);
  assert.equal(dbA.getInfo().pragmas.synchronous, 'FULL');

  // 交替通过两个独立连接扣减 1500g 河粉（每次 500g 等价：1 大碗 300g + 1 标准碗 200g），只能成功 3 次
  let okCount = 0;
  let stockFailCount = 0;
  for (let i = 0; i < 6; i++) {
    const svc = i % 2 === 0 ? svcA : svcB;
    try {
      svc.createOrder(
        { role: 'customer' },
        {
          storeId: 'longxu',
          clientId: `multi-conn-c${i}`,
          requestId: `multi-conn-r${i}`,
          items: [
            { productId: 'sour-pho', sizeId: 'large', toppingIds: [], qty: 1 },
            { productId: 'sour-pho', sizeId: 'regular', toppingIds: [], qty: 1 },
          ],
        },
        new Date('2026-12-16T04:00:00Z')
      );
      okCount += 1;
    } catch (err) {
      assert.equal(err.code, 'INSUFFICIENT_STOCK');
      stockFailCount += 1;
    }
  }
  assert.equal(okCount, 3);
  assert.equal(stockFailCount, 3);
  const invRepo = createInventoryRepository(dbA);
  const rice = invRepo.getBalance('longxu', 'rice-pho');
  assert.equal(rice.available_qty, 0);
  assert.equal(rice.reserved_qty, 1500);
});

test('批次C 幂等框架全覆盖（支付/退款/签收/结算）：显式 business_type、归属命名空间、同键同参重放、同键异参 409', async t => {
  const { server, at, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z', seed: false });
  const db = server.sqliteService.db;

  let hq = await login('hq');
  let lx = await login('store', 'longxu');
  let wx = await login('store', 'wanxiu');
  const courier = await login('logistics');

  // 1) 支付幂等
  const o1 = (await call('/api/orders', sampleOrder({ requestId: 'idem-ord-001', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }))).data;
  const o2 = (await call('/api/orders', sampleOrder({ requestId: 'idem-ord-002', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }))).data;

  const payKey = { 'idempotency-key': 'pay-key-001' };
  const p1 = await call(`/api/orders/${o1.id}/pay`, { clientId: 'client-sqlite-01' }, payKey);
  assert.equal(p1.status, 200);
  assert.equal(p1.data.status, 'paid');
  // 同键同参重放 -> 返回原结果且不重复记账
  const p1Replay = await call(`/api/orders/${o1.id}/pay`, { clientId: 'client-sqlite-01' }, payKey);
  assert.equal(p1Replay.status, 200);
  assert.equal(p1Replay.data.id, o1.id);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE account_type = 'retail_revenue' AND source_id = ?", [o1.id]).cnt, 1);
  // 同键异参（换订单 o2）-> 409
  const p1Conflict = await call(`/api/orders/${o2.id}/pay`, { clientId: 'client-sqlite-01' }, payKey);
  assert.equal(p1Conflict.status, 409);
  assert.equal(p1Conflict.data.code, 'ERR_IDEMPOTENCY_CONFLICT');

  // 校验 idempotency_keys 显式 business_type 与永久保留策略
  const payIdemRow = db.get("SELECT business_type, retention_policy, store_id, status FROM idempotency_keys WHERE idempotency_key = 'pay-key-001'");
  assert.equal(payIdemRow.business_type, 'payment');
  assert.equal(payIdemRow.retention_policy, 'permanent');
  assert.equal(payIdemRow.store_id, 'longxu');
  assert.equal(payIdemRow.status, 'completed');

  // 2) 退款幂等
  assert.equal((await call(`/api/orders/${o2.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  const refKey = { ...lx, 'idempotency-key': 'refund-key-001' };
  const r1 = await call(`/api/orders/${o1.id}/refund`, { reason: '顾客取消' }, refKey);
  assert.equal(r1.status, 200);
  assert.equal(r1.data.status, 'refunded');
  const r1Replay = await call(`/api/orders/${o1.id}/refund`, { reason: '顾客取消' }, refKey);
  assert.equal(r1Replay.status, 200);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM refunds WHERE order_id = ?", [o1.id]).cnt, 1);
  // 同键不同订单/不同原因 -> 409
  assert.equal((await call(`/api/orders/${o2.id}/refund`, { reason: '顾客取消' }, refKey)).status, 409);
  assert.equal((await call(`/api/orders/${o1.id}/refund`, { reason: '改理由' }, refKey)).status, 409);
  const refIdemRow = db.get("SELECT business_type, retention_policy FROM idempotency_keys WHERE idempotency_key = 'refund-key-001'");
  assert.equal(refIdemRow.business_type, 'refund');
  assert.equal(refIdemRow.retention_policy, 'permanent');

  // 3) 签收幂等 + 跨门店同幂等键命名空间隔离
  const poLx = await deliverPo({ call, hq, store: lx, courier, storeId: 'longxu', requestId: 'idem-po-lx', items: [{ productId: 'rice-pho', qty: 1 }] });
  const poWx = await deliverPo({ call, hq, store: wx, courier, storeId: 'wanxiu', requestId: 'idem-po-wx', items: [{ productId: 'rice-pho', qty: 1 }] });

  const sharedRecKey = 'receipt-shared-key-001';
  const recLx1 = await call(`/api/supply/orders/${poLx.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '龙圩收货' }, { ...lx, 'idempotency-key': sharedRecKey });
  assert.equal(recLx1.status, 200);
  assert.equal(recLx1.data.applied, true);
  // 同店同键同参重放 -> 原结果且库存不重复加
  const recLxReplay = await call(`/api/supply/orders/${poLx.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '龙圩收货' }, { ...lx, 'idempotency-key': sharedRecKey });
  assert.equal(recLxReplay.status, 200);
  // 同店同键异参 -> 409
  assert.equal((await call(`/api/supply/orders/${poLx.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '改备注' }, { ...lx, 'idempotency-key': sharedRecKey })).status, 409);
  // 另一门店万秀使用完全相同的 Idempotency-Key -> 命名空间隔离互不冲突！
  const recWx = await call(`/api/supply/orders/${poWx.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '万秀收货' }, { ...wx, 'idempotency-key': sharedRecKey });
  assert.equal(recWx.status, 200);
  assert.equal(recWx.data.applied, true);
  const recIdemRows = db.all("SELECT store_id, business_type, retention_policy FROM idempotency_keys WHERE idempotency_key = ? ORDER BY store_id ASC", [sharedRecKey]);
  assert.equal(recIdemRows.length, 2);
  assert.deepEqual(recIdemRows.map(r => r.store_id), ['longxu', 'wanxiu']);
  assert.ok(recIdemRows.every(r => r.business_type === 'purchase' && r.retention_policy === 'permanent'));

  // 4) 结算幂等
  at('2026-12-17T04:00:00Z');
  hq = await login('hq');
  const settleKey = { ...hq, 'idempotency-key': 'settle-key-20261217' };
  const s1 = await call('/api/hq/settle', { date: '2026-12-17' }, settleKey);
  assert.equal(s1.status, 200);
  assert.equal(s1.data.batches.length, 1);
  assert.equal(s1.data.batches[0].netFen, 1600);
  const s1Replay = await call('/api/hq/settle', { date: '2026-12-17' }, settleKey);
  assert.equal(s1Replay.status, 200);
  assert.equal(s1Replay.data.batches[0].id, s1.data.batches[0].id);
  // 跨日复用同一结算幂等键 -> 409
  at('2026-12-18T04:00:00Z');
  hq = await login('hq');
  const sConflict = await call('/api/hq/settle', { date: '2026-12-18' }, { ...hq, 'idempotency-key': 'settle-key-20261217' });
  assert.equal(sConflict.status, 409);
  assert.equal(sConflict.data.code, 'ERR_IDEMPOTENCY_CONFLICT');
  const stlIdemRow = db.get("SELECT business_type, retention_policy FROM idempotency_keys WHERE idempotency_key = 'settle-key-20261217'");
  assert.equal(stlIdemRow.business_type, 'settlement');
  assert.equal(stlIdemRow.retention_policy, 'permanent');
});

test('批次C 签收重放与差异闭环：初次签收重放绝不触发补发入库、仅显式补发签收入库一次、短少冲销精准退钱包', async t => {
  const { server, call, login } = await startSqliteServer(t, { initial: '2026-12-28T02:00:00Z', seed: false });
  const db = server.sqliteService.db;
  const hq = await login('hq');
  const lx = await login('store', 'longxu');
  const courier = await login('logistics');

  // 场景 A：补发闭环（2件河粉，首次实收 1 件，补发 1 件）
  const po1 = await deliverPo({ call, hq, store: lx, courier, storeId: 'longxu', requestId: 'po-reship-cycle', items: [{ productId: 'rice-pho', qty: 2 }] });
  const initPayload = { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'shortage', note: '首次少1件' };
  const rInit = await call(`/api/supply/orders/${po1.id}/receipt`, initPayload, lx);
  assert.equal(rInit.status, 200);
  assert.equal(rInit.data.applied, true);
  assert.equal(rInit.data.receiptStage, 'initial');
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 11500);

  // 未标记补发前发补发签收 -> 409
  assert.equal((await call(`/api/supply/orders/${po1.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], receiptStage: 'reship' }, lx)).status, 409);

  // 总部标记已补发 -> reship_pending
  const markReship = await call(`/api/supply/orders/${po1.id}/discrepancy`, { action: 'reshipped', note: '安排补发1件' }, hq);
  assert.equal(markReship.status, 200);
  assert.equal(markReship.data.discrepancy.status, 'reship_pending');

  // 重放初次签收（不带阶段参数 & 显式 initial）-> applied=false、库存不动、差异保持 reship_pending
  const replay1 = await call(`/api/supply/orders/${po1.id}/receipt`, initPayload, lx);
  assert.equal(replay1.status, 200);
  assert.equal(replay1.data.applied, false);
  assert.equal(replay1.data.receiptStage, 'initial');
  assert.equal(replay1.data.order.discrepancy.status, 'reship_pending');
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 11500);

  const replay2 = await call(`/api/supply/orders/${po1.id}/receipt`, { ...initPayload, receiptStage: 'initial' }, lx);
  assert.equal(replay2.status, 200);
  assert.equal(replay2.data.applied, false);
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 11500);

  // 显式补发签收 -> 入库至 21500g 并闭环，生成独立 -reship 批次号
  const reshipRec = await call(`/api/supply/orders/${po1.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '补发完好', receiptStage: 'reship' }, lx);
  assert.equal(reshipRec.status, 200);
  assert.equal(reshipRec.data.applied, true);
  assert.equal(reshipRec.data.order.discrepancy.status, 'reship_received');
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 21500);
  const batches = db.all("SELECT batch_no, source_type FROM inventory_batches WHERE store_id = 'longxu' ORDER BY created_at ASC");
  assert.equal(batches.length, 2);
  assert.ok(batches[0].batch_no.endsWith('-initial'));
  assert.ok(batches[1].batch_no.endsWith('-reship'));

  // 重放补发签收 -> applied=false，不重复加库存
  const replayReship = await call(`/api/supply/orders/${po1.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '补发完好', receiptStage: 'reship' }, lx);
  assert.equal(replayReship.status, 200);
  assert.equal(replayReship.data.applied, false);
  assert.equal((await call('/api/procurement', undefined, lx)).data.inventory.riceGrams, 21500);

  // 场景 B：差异确认冲销（退还短少金额 4800 分至钱包，重放不双退）
  const po2 = await deliverPo({ call, hq, store: lx, courier, storeId: 'longxu', requestId: 'po-offset-cycle', items: [{ productId: 'rice-pho', qty: 2 }] });
  const balBeforeOffset = (await call('/api/procurement', undefined, lx)).data.wallet.balanceFen;
  assert.equal((await call(`/api/supply/orders/${po2.id}/receipt`, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'damaged', note: '破损1件' }, lx)).status, 200);
  const offsetRes = await call(`/api/supply/orders/${po2.id}/discrepancy`, { action: 'offset_confirmed', note: '核实破损冲销48元' }, hq);
  assert.equal(offsetRes.status, 200);
  assert.equal(offsetRes.data.paymentStatus, 'partially_refunded');
  assert.equal(offsetRes.data.discrepancy.status, 'offset_confirmed');
  assert.equal((await call('/api/procurement', undefined, lx)).data.wallet.balanceFen, balBeforeOffset + 4800);
  // 重放冲销不双退
  assert.equal((await call(`/api/supply/orders/${po2.id}/discrepancy`, { action: 'offset_confirmed', note: '核实破损冲销48元' }, hq)).status, 200);
  assert.equal((await call('/api/procurement', undefined, lx)).data.wallet.balanceFen, balBeforeOffset + 4800);
});

test('批次C 两店严格隔离（串店防护）与跨日结算负额结转勾稽', async t => {
  const { server, at, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z', seed: false });
  const db = server.sqliteService.db;
  let hq = await login('hq');
  let lx = await login('store', 'longxu');
  let wx = await login('store', 'wanxiu');

  // Day 1: 龙圩下 2 笔（4600 + 2300），万秀下 1 笔（3200）
  const lxO1 = (await call('/api/orders', sampleOrder({ requestId: 'iso-lx-o1' }))).data;
  const lxO2 = (await call('/api/orders', sampleOrder({ requestId: 'iso-lx-o2', items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }] }))).data;
  const wxO1 = (await call('/api/orders', { storeId: 'wanxiu', clientId: 'client-wx-01', requestId: 'iso-wx-o1', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 2 }] })).data;

  // 串店拒绝：万秀尝试操作龙圩订单（付款/查单/退款/改状态/关店）全拒 403 且 DB 零变化
  assert.equal((await call(`/api/orders/${lxO1.id}/pay`, {}, wx)).status, 403);
  assert.equal((await call('/api/orders?storeId=longxu', undefined, wx)).status, 403);
  assert.equal((await call('/api/store/status', { storeId: 'longxu', isOpen: false }, wx)).status, 403);
  assert.equal((await call(`/api/orders/${lxO1.id}/refund`, {}, wx)).status, 403);
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [lxO1.id]).status, 'pending_payment');

  // 正常付款
  assert.equal((await call(`/api/orders/${lxO1.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  assert.equal((await call(`/api/orders/${lxO2.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  assert.equal((await call(`/api/orders/${wxO1.id}/pay`, { clientId: 'client-wx-01' })).status, 200);

  // 确认两店库存完全独立
  assert.equal((await call('/api/catalog?storeId=longxu')).data.stockGrams, 600); // 1500 - 600 - 300
  assert.equal((await call('/api/catalog?storeId=wanxiu')).data.stockGrams, 600); // 1000 - 400

  // Day 2 结算前退掉龙圩 lxO1 (4600) -> 结算前抵扣后龙圩净结 2300，万秀净结 3200
  at('2026-12-17T04:00:00Z');
  hq = await login('hq');
  lx = await login('store', 'longxu');
  wx = await login('store', 'wanxiu');

  assert.equal((await call(`/api/orders/${lxO1.id}/refund`, {}, lx)).status, 200);
  const hqBefore2 = (await call('/api/hq?date=2026-12-17', undefined, hq)).data;
  assert.equal(hqBefore2.storeSummaries.find(s => s.storeId === 'longxu').pendingFen, 2300);
  assert.equal(hqBefore2.storeSummaries.find(s => s.storeId === 'wanxiu').pendingFen, 3200);

  const b2 = (await call('/api/hq/settle', { date: '2026-12-17' }, hq)).data.batches;
  assert.equal(b2.length, 2);
  assert.equal(b2.find(b => b.storeId === 'longxu').netFen, 2300);
  assert.equal(b2.find(b => b.storeId === 'wanxiu').netFen, 3200);

  // 校验 DB 结算批次净额与 settlement_items 严格勾稽
  for (const b of b2) {
    const sumRow = db.get('SELECT COALESCE(SUM(amount_fen), 0) AS total FROM settlement_items WHERE settlement_batch_id = ?', [b.id]);
    assert.equal(sumRow.total, b.netFen);
  }

  // Day 2 结算后退掉已结订单 lxO2 (2300)，同日万秀新付 1600
  assert.equal((await call(`/api/orders/${lxO2.id}/refund`, {}, lx)).status, 200);
  const wxO2 = (await call('/api/orders', { storeId: 'wanxiu', clientId: 'client-wx-01', requestId: 'iso-wx-o2', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] })).data;
  assert.equal((await call(`/api/orders/${wxO2.id}/pay`, { clientId: 'client-wx-01' })).status, 200);

  // Day 3：龙圩为负(-2300)不打款并结转 carryFen=2300，万秀照常独立结算 1600
  at('2026-12-18T04:00:00Z');
  hq = await login('hq');
  const hqBefore3 = (await call('/api/hq?date=2026-12-18', undefined, hq)).data;
  assert.equal(hqBefore3.storeSummaries.find(s => s.storeId === 'longxu').carryFen, 2300);
  assert.equal(hqBefore3.storeSummaries.find(s => s.storeId === 'longxu').pendingFen, 0);
  const b3 = (await call('/api/hq/settle', { date: '2026-12-18' }, hq)).data.batches;
  assert.deepEqual(b3.map(b => b.storeId), ['wanxiu']);
  assert.equal(b3[0].netFen, 1600);

  // Day 3 龙圩新付 4600，Day 4 抵扣 -2300 后结算 2300
  const lxO3 = (await call('/api/orders', sampleOrder({ requestId: 'iso-lx-o3' }))).data;
  assert.equal((await call(`/api/orders/${lxO3.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  at('2026-12-19T04:00:00Z');
  hq = await login('hq');
  const b4 = (await call('/api/hq/settle', { date: '2026-12-19' }, hq)).data.batches;
  assert.equal(b4.length, 1);
  assert.equal(b4[0].storeId, 'longxu');
  assert.equal(b4[0].netFen, 2300);
  assert.equal(b4[0].salesFen, 4600);
  assert.equal(b4[0].refundsFen, 2300);
});

test('批次C 审计双写（同事务 audit_logs + 外部 JSONL）与持久化重启验证', async t => {
  const dir = makeTempDir(t, 'xunwei-audit-persist-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const auditFile = join(dir, 'audit.log');

  let orderId;
  {
    const ctx = await startSqliteServer(t, {
      initial: '2026-12-16T04:00:00Z',
      sqlitePath: sqliteFile,
      auditLogPath: auditFile,
      seed: false,
    });
    const hq = await ctx.login('hq');
    const lx = await ctx.login('store', 'longxu');

    const ord = (await ctx.call('/api/orders', sampleOrder({ requestId: 'persist-ord-01' }))).data;
    orderId = ord.id;
    assert.equal((await ctx.call(`/api/orders/${orderId}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
    assert.equal((await ctx.call(`/api/orders/${orderId}/refund`, {}, lx)).status, 200);
    assert.equal((await ctx.call('/api/store/status', { isOpen: false }, lx)).status, 200);

    // 校验同事务 SQLite audit_logs
    const auditRepo = createAuditRepository(ctx.server.sqliteService.db);
    const dbLogs = auditRepo.listAuditLogs({ limit: 50 });
    const actions = new Set(dbLogs.map(l => l.action));
    assert.ok(actions.has('order.create'));
    assert.ok(actions.has('order.pay'));
    assert.ok(actions.has('order.refund'));
    assert.ok(actions.has('store.status.change'));
    assert.ok(actions.has('auth.login.success'));

    // 校验外部 JSONL audit.log 保留且内容一致
    const jsonlLines = readFileSync(auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(jsonlLines.some(e => e.action === 'order.refund' && e.detail.orderId === orderId));
    assert.ok(jsonlLines.some(e => e.action === 'store.status.change' && e.detail.isOpen === false));

    // 关闭第一个服务实例
    await new Promise(resolve => ctx.server.close(resolve));
    assert.ok(hq);
  }

  // 重启服务加载同一 SQLite 文件 -> 订单、库存、营业状态、审计记录完整保留
  const restarted = await startSqliteServer(t, {
    initial: '2026-12-16T05:00:00Z',
    sqlitePath: sqliteFile,
    auditLogPath: auditFile,
    seed: false,
  });
  const lx2 = await restarted.login('store', 'longxu');
  const ordersRes = await restarted.call('/api/orders?storeId=longxu', undefined, lx2);
  assert.equal(ordersRes.data.orders.length, 1);
  assert.equal(ordersRes.data.orders[0].id, orderId);
  assert.equal(ordersRes.data.orders[0].status, 'refunded');
  const opsRes = await restarted.call('/api/store/operations', undefined, lx2);
  assert.equal(opsRes.data.isOpen, false);
});

test('批次C 回滚闸门与双读校验接口（compareJsonAndSqlite / /api/hq/storage/verify）', async t => {
  const dir = makeTempDir(t, 'xunwei-gate-');
  const jsonFile = join(dir, 'demo.json');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedNow = new Date('2026-12-16T04:00:00Z');

  // 1) 构造同构的 JSON 与 SQLite 状态（无业务写入前）
  const jsonState = emptyState();
  writeFileSync(jsonFile, JSON.stringify(jsonState, null, 2));

  // 启动空 SQLite（seed=false，未发生业务写入）
  const srvSqlite = createDemoServer({
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  srvSqlite.listen(0, '127.0.0.1');
  await once(srvSqlite, 'listening');
  const base = 'http://127.0.0.1:' + srvSqlite.address().port;

  const call = async (path, body, headers = {}) => {
    const res = await fetch(
      base + path,
      body === undefined
        ? { headers }
        : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
    return { status: res.status, data: await res.json() };
  };
  const hqToken = (await call('/api/auth/login', { role: 'hq', username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass })).data.token;
  const hq = { authorization: 'Bearer ' + hqToken };

  // 双读校验：初始完全一致
  const verifyMatch = await call('/api/hq/storage/verify', undefined, hq);
  assert.equal(verifyMatch.status, 200);
  assert.equal(verifyMatch.data.matched, true);
  assert.equal(verifyMatch.data.diffCount, 0);

  // 未产生业务写入时，关闭 SQLite 允许安全切回 JSON
  await new Promise(resolve => srvSqlite.close(resolve));
  const gateBefore = inspectRollbackGate(sqliteFile);
  assert.equal(gateBefore.locked, false);
  assert.equal(gateBefore.rollbackAllowed, true);
  assert.doesNotThrow(() => assertJsonRollbackAllowed(sqliteFile, {}));

  // 2) 重启 SQLite 并产生真实业务写入
  const srvSqlite2 = createDemoServer({
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  srvSqlite2.listen(0, '127.0.0.1');
  await once(srvSqlite2, 'listening');
  const base2 = 'http://127.0.0.1:' + srvSqlite2.address().port;
  const call2 = async (path, body, headers = {}) => {
    const res = await fetch(
      base2 + path,
      body === undefined
        ? { headers }
        : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
    return { status: res.status, data: await res.json() };
  };
  const hq2 = {
    authorization: 'Bearer ' + (await call2('/api/auth/login', { role: 'hq', username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass })).data.token,
  };

  const created = (await call2('/api/orders', sampleOrder({ requestId: 'gate-ord-001' }))).data;
  assert.equal((await call2(`/api/orders/${created.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);

  // 此时 JSON 仍为空，SQLite 已有 1 笔已付款订单 -> 双读校验精准报差异
  const verifyDiff = await call2('/api/hq/storage/verify', undefined, hq2);
  assert.equal(verifyDiff.status, 200);
  assert.equal(verifyDiff.data.matched, false);
  assert.ok(verifyDiff.data.diffCount > 0);
  assert.ok(verifyDiff.data.diffs.some(d => d.path === 'orders.count'));
  assert.ok(verifyDiff.data.diffs.some(d => d.path === 'ledger.salesFen'));

  // 在内存 JSON 状态重放同一笔订单与付款 -> programmatic compareJsonAndSqlite 立即恢复 matched=true
  const mirroredJson = emptyState();
  const jo = jsonCreateOrder(mirroredJson, sampleOrder({ requestId: 'gate-ord-001' }), fixedNow);
  jsonReserveRetail(mirroredJson, jo, fixedNow);
  jsonConsumeRetail(mirroredJson, jo, fixedNow);
  jsonPayOrder(mirroredJson, jo, fixedNow);
  const directCmp = compareJsonAndSqlite(mirroredJson, srvSqlite2.sqliteService, { now: fixedNow });
  assert.equal(directCmp.matched, true);
  assert.equal(directCmp.diffCount, 0);

  await new Promise(resolve => srvSqlite2.close(resolve));

  // 3) SQLite 已产生业务写入后，默认禁止回退启动 JSON 模式（回滚闸门拦截）
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );

  // 显式设置应急开关 ALLOW_UNSAFE_JSON_ROLLBACK=1 才允许应急演练回退
  const srvEmergency = createDemoServer({
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'json',
    auditLogPath: null,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', ALLOW_UNSAFE_JSON_ROLLBACK: '1' },
  });
  assert.equal(srvEmergency.storageBackend, 'json');
  srvEmergency.close();
});

test('批次C 采购扫码付款/取消冲销、审批驳回/余额不足回滚与仓储零直连 node:sqlite 约束', async t => {
  const { server, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z', seed: false });
  const db = server.sqliteService.db;
  const hq = await login('hq');
  const lx = await login('store', 'longxu');

  // 1) 采购审批驳回后禁付款、禁取消，且写入 supply.approval.reject 审计（脱敏不泄露敏感词）
  const poRej = (await call('/api/procurement', { requestId: 'po-reject-test-01', items: [{ productId: 'broth-base', qty: 1 }] }, lx)).data;
  const rejRes = await call(`/api/supply/orders/${poRej.id}/approval`, { action: 'reject', reason: '单价异常 token=secret-abc-123' }, hq);
  assert.equal(rejRes.status, 200);
  assert.equal(rejRes.data.approvalStatus, 'rejected');
  assert.equal((await call(`/api/supply/orders/${poRej.id}/pay`, { action: 'wallet' }, lx)).status, 409);
  assert.equal((await call(`/api/supply/orders/${poRej.id}/cancel`, {}, lx)).status, 409);
  const rejAudit = db.get("SELECT detail_json FROM audit_logs WHERE action = 'supply.approval.reject' AND target_id = ?", [poRej.id]);
  assert.ok(rejAudit);
  assert.ok(!rejAudit.detail_json.includes('secret-abc-123'), '审计表不得留存敏感备注原文');

  // 2) 模拟扫码支付（qr_intent -> 错凭证 409 -> qr_confirm 成功）-> 发车前取消仅冲销一次，钱包余额保持 50000
  const poQr = (await call('/api/procurement', { requestId: 'po-qr-test-01', items: [{ productId: 'broth-base', qty: 1 }] }, lx)).data;
  assert.equal((await call(`/api/supply/orders/${poQr.id}/approval`, { action: 'approve' }, hq)).status, 200);
  const intentRes = await call(`/api/supply/orders/${poQr.id}/pay`, { action: 'qr_intent' }, lx);
  assert.equal(intentRes.status, 200);
  assert.equal(intentRes.data.paymentStatus, 'unpaid');
  assert.equal((await call(`/api/supply/orders/${poQr.id}/pay`, { action: 'qr_confirm', intentId: 'wrong-intent' }, lx)).status, 409);
  const paidQr = await call(`/api/supply/orders/${poQr.id}/pay`, { action: 'qr_confirm', intentId: intentRes.data.paymentIntentId }, lx);
  assert.equal(paidQr.status, 200);
  assert.equal(paidQr.data.paymentStatus, 'paid');
  const cancel1 = await call(`/api/supply/orders/${poQr.id}/cancel`, { note: '取消扫码单' }, lx);
  assert.equal(cancel1.status, 200);
  assert.equal(cancel1.data.paymentStatus, 'refunded');
  const cancel2 = await call(`/api/supply/orders/${poQr.id}/cancel`, {}, lx);
  assert.equal(cancel2.status, 200);
  assert.equal(cancel2.data.refundId, cancel1.data.refundId);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM refunds WHERE payment_transaction_id IN (SELECT pt.id FROM payment_transactions pt JOIN payment_intents pi ON pi.id = pt.payment_intent_id WHERE pi.purchase_order_id = ?)", [poQr.id]).cnt, 1);
  assert.equal((await call('/api/procurement', undefined, lx)).data.wallet.balanceFen, 50000);

  // 3) 钱包余额不足（50000 分 < 4 * 16800 = 67200 分）-> 409 且全回滚不留支付/流水/审计
  const poBig = (await call('/api/procurement', { requestId: 'po-big-wallet-01', items: [{ productId: 'broth-base', qty: 4 }] }, lx)).data;
  assert.equal((await call(`/api/supply/orders/${poBig.id}/approval`, { action: 'approve' }, hq)).status, 200);
  const bigPay = await call(`/api/supply/orders/${poBig.id}/pay`, { action: 'wallet' }, lx);
  assert.equal(bigPay.status, 409);
  assert.equal((await call('/api/procurement', undefined, lx)).data.wallet.balanceFen, 50000);
  assert.equal(db.get('SELECT payment_status FROM purchase_orders WHERE id = ?', [poBig.id]).payment_status, 'unpaid');

  // 4) 领域仓储隔离约束：全部新增仓储文件严禁直接引入 node:sqlite
  const repoFiles = [
    'server/db/repositories/catalog.mjs',
    'server/db/repositories/inventory.mjs',
    'server/db/repositories/procurement.mjs',
    'server/db/repositories/payments.mjs',
    'server/db/repositories/audit.mjs',
  ];
  for (const rel of repoFiles) {
    const src = readFileSync(rel, 'utf8');
    assert.ok(!src.includes('node:sqlite'), `${rel} 不得直接引入 node:sqlite`);
  }
});

test('批次C 边界加固：已退款/已取消禁重放 auto 键、同店跨角色同幂等键隔离、先鉴权后清理超时与 JSON 模式只读双读校验', async t => {
  const { server, at, call, login } = await startSqliteServer(t, { initial: '2026-12-16T04:00:00Z', seed: false });
  const db = server.sqliteService.db;
  let hq = await login('hq');
  let lx = await login('store', 'longxu');
  const wx = await login('store', 'wanxiu');

  // 1) 已退款零售订单再次无键付款必须拒 409（不得误重放 auto:order.pay 键）
  const o1 = (await call('/api/orders', sampleOrder({ requestId: 'edge-refund-repay-01', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }))).data;
  assert.equal((await call(`/api/orders/${o1.id}/pay`, { clientId: 'client-sqlite-01' })).status, 200);
  assert.equal((await call(`/api/orders/${o1.id}/refund`, {}, lx)).status, 200);
  assert.equal((await call(`/api/orders/${o1.id}/pay`, { clientId: 'client-sqlite-01' })).status, 409);

  // 2) 已取消冲销采购单再次无键付款必须拒 409（不得误重放 auto:purchase.pay 键）
  const po1 = (await call('/api/procurement', { requestId: 'edge-po-cancel-repay', items: [{ productId: 'broth-base', qty: 1 }] }, lx)).data;
  assert.equal((await call(`/api/supply/orders/${po1.id}/approval`, { action: 'approve' }, hq)).status, 200);
  assert.equal((await call(`/api/supply/orders/${po1.id}/pay`, { action: 'wallet' }, lx)).status, 200);
  assert.equal((await call(`/api/supply/orders/${po1.id}/cancel`, { note: '取消单' }, lx)).status, 200);
  assert.equal((await call(`/api/supply/orders/${po1.id}/pay`, { action: 'wallet' }, lx)).status, 409);

  // 3) 同店不同操作员（顾客 vs 门店账号）使用完全相同的 Idempotency-Key 付款，命名空间隔离且不触发 payment_intents 唯一索引 500
  const oCust = (await call('/api/orders', sampleOrder({ requestId: 'edge-actor-cust-01', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }))).data;
  const oPos = (await call('/api/orders', sampleOrder({ channel: 'pos', requestId: 'edge-actor-pos-01', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }), lx)).data;
  const samePayKey = 'same-store-diff-actor-key-001';
  assert.equal((await call(`/api/orders/${oCust.id}/pay`, { clientId: 'client-sqlite-01' }, { 'idempotency-key': samePayKey })).status, 200);
  assert.equal((await call(`/api/orders/${oPos.id}/pay`, {}, { ...lx, 'idempotency-key': samePayKey })).status, 200);

  // 4) 顾客跨 clientId 复用同一 Idempotency-Key 下单 -> 409，不泄露他人订单；同 (clientId, requestId) 换 Idempotency-Key 不重复建单
  const createKey = { 'idempotency-key': 'cust-order-key-001' };
  const c1 = await call('/api/orders', sampleOrder({ clientId: 'client-aaa-001', requestId: 'req-aaa-001', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }), createKey);
  assert.equal(c1.status, 200);
  const cCross = await call('/api/orders', sampleOrder({ clientId: 'client-bbb-002', requestId: 'req-aaa-001', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }), createKey);
  assert.equal(cCross.status, 409);
  const cSameReqDiffKey = await call('/api/orders', sampleOrder({ clientId: 'client-aaa-001', requestId: 'req-aaa-001', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }] }), { 'idempotency-key': 'cust-order-key-002' });
  assert.equal(cSameReqDiffKey.status, 200);
  assert.equal(cSameReqDiffKey.data.id, c1.data.id);

  // 5) 越权付款请求对已超时订单不得触发 DB 状态变更（先鉴权、后清理超时预占）
  at('2026-12-16T04:20:00Z');
  const unauthPay = await call(`/api/orders/${c1.data.id}/pay`, {}, wx);
  assert.equal(unauthPay.status, 403);
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [c1.data.id]).status, 'pending_payment');
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'order.expire' AND target_id = ?", [c1.data.id]).cnt, 0);
  // 本人发起付款才落库 expired 并返回 409
  assert.equal((await call(`/api/orders/${c1.data.id}/pay`, { clientId: 'client-aaa-001' })).status, 409);
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [c1.data.id]).status, 'expired');

  // 6) 次日结算：净额为 0（oCust 1600 + oPos 1600 + o1 1600 - o1退款 1600 = 3200；再退 oCust & oPos -> 净额 0 仍正确归集批次）
  assert.equal((await call(`/api/orders/${oCust.id}/refund`, {}, lx)).status, 200);
  assert.equal((await call(`/api/orders/${oPos.id}/refund`, {}, lx)).status, 200);
  at('2026-12-17T04:00:00Z');
  hq = await login('hq');
  const zeroBatchRes = await call('/api/hq/settle', { date: '2026-12-17' }, hq);
  assert.equal(zeroBatchRes.status, 200);
  assert.equal(zeroBatchRes.data.batches.length, 1);
  assert.equal(zeroBatchRes.data.batches[0].netFen, 0);
  assert.equal(zeroBatchRes.data.batches[0].entries.length, 6);

  // 7) JSON 模式下的只读双读校验（/api/hq/storage/verify 不改写目标 SQLite 文件）
  const dir = makeTempDir(t, 'xunwei-json-verify-');
  const jsonFile = join(dir, 'demo.json');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedNow = new Date('2026-12-16T04:00:00Z');
  writeFileSync(jsonFile, JSON.stringify(emptyState(), null, 2));

  // 先初始化一个空 SQLite（无业务写入，因此允许 JSON 模式启动）
  const initDb = openDatabase({ path: sqliteFile });
  createSqliteStoreService({ db: initDb, seed: false, now: () => fixedNow });
  initDb.close();

  const jsonSrv = createDemoServer({
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'json',
    auditLogPath: null,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  jsonSrv.listen(0, '127.0.0.1');
  await once(jsonSrv, 'listening');
  t.after(() => new Promise(resolve => jsonSrv.close(resolve)));
  const jsonOrigin = 'http://127.0.0.1:' + jsonSrv.address().port;
  const hqJsonLogin = await fetch(jsonOrigin + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'hq', username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass }),
  }).then(r => r.json());
  const jsonVerifyRes = await fetch(jsonOrigin + '/api/hq/storage/verify', {
    headers: { authorization: 'Bearer ' + hqJsonLogin.token },
  });
  assert.equal(jsonVerifyRes.status, 200);
  const jsonVerifyData = await jsonVerifyRes.json();
  assert.equal(jsonVerifyData.backend, 'json');
  assert.equal(jsonVerifyData.matched, true);
  assert.equal(jsonVerifyData.diffCount, 0);
  // 验证只读校验后回滚闸门仍未锁定
  assert.equal(inspectRollbackGate(sqliteFile).locked, false);
});
