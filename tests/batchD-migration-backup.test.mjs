import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalog } from '../server/catalog.mjs';
import {
  changeStatus,
  createOrder,
  emptyState,
  payOrder,
  refundOrder,
  seedState,
  setProductSoldOut,
  setStoreBusinessStatus,
  settle,
  updateBanner,
} from '../server/model.mjs';
import {
  acceptProcurementStock,
  consumeRetail,
  reserveRetail,
  restoreRetail,
} from '../server/inventory.mjs';
import {
  placeSupplyOrder,
  supplyApproval,
  supplyCancel,
  supplyDispatch,
  supplyPayment,
  supplyReceipt,
  supplyResolveDiscrepancy,
} from '../server/supply.mjs';
import { createDemoServer } from '../server/index.mjs';
import {
  ANOMALY_CATEGORIES,
  JsonImportError,
  auditJsonSourceState,
  importJsonToSqlite,
  inspectImportTarget,
  inspectRollbackGate,
  openDatabase,
  openReadOnlyDatabase,
  reconcileJsonAndSqlite,
  runMigrations,
  runSqliteBackup,
  runSqliteRestore,
  verifySqliteBackup,
} from '../server/db/index.mjs';
import { initDatabase } from '../scripts/db-init.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'xunwei-batchD-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * 构造覆盖全领域形态的丰富 schema=1 JSON 状态：
 * - 两家门店（longxu / wanxiu）、自定义 Banner、门店营业状态与售罄商品
 * - 零售订单：已完成、已付款、已退款（未制作回补库存 + 制作中不回补库存）、待付款（含有效库存预占）、堂食与自提、POS 与小程序
 * - T+1 模拟结算批次（含归集流水）
 * - 采购单覆盖全部五类差异状态：
 *   1) pending（短少待处理）
 *   2) offset_confirmed（短少确认冲销退回钱包）
 *   3) reship_pending（破损已补发待签收）
 *   4) reship_received（短少已补发并完成二次签收，产生 -initial 与 -reship 独立批次）
 *   5) closed_no_offset（核实闭环不冲销）
 *   另含正常全额签收采购单、扫码付款采购单、已驳回采购单、已取消退款采购单、待审采购单
 */
function buildRichLegacyJsonState() {
  const day1 = new Date('2026-12-27T04:00:00Z');
  const day2 = new Date('2026-12-28T03:00:00Z');
  const state = emptyState(catalog);

  updateBanner(state, {
    kicker: '批次D迁移测试',
    title: '鲜切河粉每日工厂直配',
    subtitle: '模拟演示状态全量导入SQLite验收',
    cta: '立即点单',
    active: true,
  });

  // 1) Day 1 retail orders (eligible for Day 2 settlement)
  const o1 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cli-longxu-01',
    requestId: 'req-order-0001',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
    note: '少葱',
  }, day1, catalog);
  reserveRetail(state, o1, day1, catalog);
  consumeRetail(state, o1, day1, catalog);
  payOrder(state, o1, day1);
  changeStatus(o1, 'preparing', day1);
  changeStatus(o1, 'ready', day1);
  changeStatus(o1, 'completed', day1);

  const o2 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cli-longxu-02',
    requestId: 'req-order-0002',
    channel: 'pos',
    diningType: 'dine_in',
    tableNo: 'A08',
    items: [{ productId: 'tomato-pho', sizeId: 'large', toppingIds: [], qty: 1 }],
  }, day1, catalog);
  reserveRetail(state, o2, day1, catalog);
  consumeRetail(state, o2, day1, catalog);
  payOrder(state, o2, day1);
  // 未制作即退款 -> 回补库存
  refundOrder(state, o2, day1);
  restoreRetail(state, o2, day1, catalog, { previousStatus: 'paid' });
  o2.inventoryRestored = true;
  o2.inventoryReturnReason = 'unprepared_restored';

  const o3 = createOrder(state, {
    storeId: 'wanxiu',
    clientId: 'cli-wanxiu-01',
    requestId: 'req-order-0003',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  }, day1, catalog);
  reserveRetail(state, o3, day1, catalog);
  consumeRetail(state, o3, day1, catalog);
  payOrder(state, o3, day1);
  changeStatus(o3, 'preparing', day1);
  changeStatus(o3, 'ready', day1);
  changeStatus(o3, 'completed', day1);

  // Day 2 settlement (settles Day 1 ledger entries for longxu & wanxiu)
  settle(state, '2026-12-28', day2, catalog);

  // Day 2 orders: one preparing-then-refunded (no inventory restore) + one active pending_payment with live hold
  const o4 = createOrder(state, {
    storeId: 'wanxiu',
    clientId: 'cli-wanxiu-02',
    requestId: 'req-order-0004',
    channel: 'pos',
    diningType: 'dine_in',
    tableNo: 'B02',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, day2, catalog);
  reserveRetail(state, o4, day2, catalog);
  consumeRetail(state, o4, day2, catalog);
  payOrder(state, o4, day2);
  changeStatus(o4, 'preparing', day2);
  refundOrder(state, o4, day2);
  o4.inventoryRestored = false;
  o4.inventoryReturnReason = 'already_in_kitchen';

  const o5 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cli-longxu-03',
    requestId: 'req-order-0005',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, day2, catalog);
  reserveRetail(state, o5, day2, catalog); // active hold!

  // Helper to drive a PO through approval -> payment -> dispatch -> deliver -> initial receipt
  const createDeliveredPo = (storeId, reqId, items, payAction, ts) => {
    const po = placeSupplyOrder(state, storeId, { requestId: reqId, items }, ts, catalog);
    supplyApproval(state, po.id, { action: 'approve', reason: '同意采购' }, ts, catalog, 'hq/fixture-hq-actor');
    if (payAction === 'wallet') {
      supplyPayment(state, storeId, po.id, { action: 'wallet' }, ts, catalog);
    } else {
      const intentOrder = supplyPayment(state, storeId, po.id, { action: 'qr_intent' }, ts, catalog);
      supplyPayment(state, storeId, po.id, { action: 'qr_confirm', intentId: intentOrder.paymentIntentId }, ts, catalog);
    }
    supplyDispatch(state, po.id, { action: 'pack' }, ts, catalog, 'hq/fixture-hq-actor');
    supplyDispatch(state, po.id, { action: 'dispatch' }, ts, catalog, 'hq/fixture-hq-actor');
    supplyDispatch(state, po.id, { action: 'arrive', nodeId: po.nodes[1].id }, ts, catalog, 'logistics/demo');
    supplyDispatch(state, po.id, { action: 'deliver' }, ts, catalog, 'logistics/demo');
    return po;
  };

  // PO-1 (longxu, wallet): normal full receipt
  const po1 = createDeliveredPo('longxu', 'req-po-0001', [{ productId: 'rice-pho', qty: 2 }], 'wallet', day1);
  const rec1 = supplyReceipt(state, 'longxu', po1.id, { items: [{ productId: 'rice-pho', acceptedQty: 2 }], note: '完好' }, day1, catalog, 'store/longxu');
  acceptProcurementStock(state, rec1.order, rec1.accepted, day1, catalog, { receiptKey: rec1.receiptKey, receiptStage: 'initial' });

  // PO-2 (longxu, wallet): discrepancy #1 = pending (shortage)
  const po2 = createDeliveredPo('longxu', 'req-po-0002', [{ productId: 'rice-pho', qty: 2 }], 'wallet', day1);
  const rec2 = supplyReceipt(state, 'longxu', po2.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'shortage', note: '少1件' }, day1, catalog, 'store/longxu');
  acceptProcurementStock(state, rec2.order, rec2.accepted, day1, catalog, { receiptKey: rec2.receiptKey, receiptStage: 'initial' });

  // PO-3 (longxu, wallet): discrepancy #2 = offset_confirmed (wallet refund)
  const po3 = createDeliveredPo('longxu', 'req-po-0003', [{ productId: 'rice-pho', qty: 2 }], 'wallet', day1);
  const rec3 = supplyReceipt(state, 'longxu', po3.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'shortage', note: '短少1件' }, day1, catalog, 'store/longxu');
  acceptProcurementStock(state, rec3.order, rec3.accepted, day1, catalog, { receiptKey: rec3.receiptKey, receiptStage: 'initial' });
  supplyResolveDiscrepancy(state, po3.id, { action: 'offset_confirmed', note: '核实短少退回钱包' }, day2, catalog, 'hq/fixture-hq-actor');

  // PO-4 (wanxiu, qr): discrepancy #3 = reship_pending (damaged)
  const po4 = createDeliveredPo('wanxiu', 'req-po-0004', [{ productId: 'rice-pho', qty: 2 }], 'qr', day1);
  const rec4 = supplyReceipt(state, 'wanxiu', po4.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }], issueType: 'damaged', note: '破损1件' }, day1, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec4.order, rec4.accepted, day1, catalog, { receiptKey: rec4.receiptKey, receiptStage: 'initial' });
  supplyResolveDiscrepancy(state, po4.id, { action: 'reshipped', note: '工厂已补发' }, day2, catalog, 'hq/fixture-hq-actor');

  // PO-5 (wanxiu, wallet): discrepancy #4 = reship_received (both initial + reship receipts & batches!)
  const po5 = createDeliveredPo('wanxiu', 'req-po-0005', [{ productId: 'rice-pho', qty: 2 }, { productId: 'broth-base', qty: 2 }], 'wallet', day1);
  const rec5 = supplyReceipt(state, 'wanxiu', po5.id, { items: [{ productId: 'rice-pho', acceptedQty: 1 }, { productId: 'broth-base', acceptedQty: 2 }], issueType: 'shortage', note: '少1件河粉' }, day1, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec5.order, rec5.accepted, day1, catalog, { receiptKey: rec5.receiptKey, receiptStage: 'initial' });
  supplyResolveDiscrepancy(state, po5.id, { action: 'reshipped', note: '安排补发1件' }, day2, catalog, 'hq/fixture-hq-actor');
  const rec5Reship = supplyReceipt(state, 'wanxiu', po5.id, { receiptStage: 'reship', items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '补发签收完好' }, day2, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec5Reship.order, rec5Reship.accepted, day2, catalog, { receiptKey: rec5Reship.receiptKey, receiptStage: 'reship', movementKind: 'supply_reship_receipt' });

  // PO-6 (wanxiu, qr): discrepancy #5 = closed_no_offset
  const po6 = createDeliveredPo('wanxiu', 'req-po-0006', [{ productId: 'broth-base', qty: 2 }], 'qr', day1);
  const rec6 = supplyReceipt(state, 'wanxiu', po6.id, { items: [{ productId: 'broth-base', acceptedQty: 1 }], issueType: 'damaged', note: '轻微外箱压痕' }, day1, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec6.order, rec6.accepted, day1, catalog, { receiptKey: rec6.receiptKey, receiptStage: 'initial' });
  supplyResolveDiscrepancy(state, po6.id, { action: 'closed_no_offset', note: '核实不影响使用不冲销' }, day2, catalog, 'hq/fixture-hq-actor');

  // PO-7 (longxu, wallet): paid then cancelled before pack -> full refund to wallet
  const po7 = placeSupplyOrder(state, 'longxu', { requestId: 'req-po-0007', items: [{ productId: 'broth-base', qty: 1 }] }, day2, catalog);
  supplyApproval(state, po7.id, { action: 'approve', reason: '批准' }, day2, catalog, 'hq/fixture-hq-actor');
  supplyPayment(state, 'longxu', po7.id, { action: 'wallet' }, day2, catalog);
  supplyCancel(state, 'longxu', po7.id, { note: '门店取消' }, day2, catalog);

  // PO-8 (wanxiu): rejected
  const po8 = placeSupplyOrder(state, 'wanxiu', { requestId: 'req-po-0008', items: [{ productId: 'broth-base', qty: 1 }] }, day2, catalog);
  supplyApproval(state, po8.id, { action: 'reject', reason: '库存充足暂不采购' }, day2, catalog, 'hq/fixture-hq-actor');

  // PO-9 (longxu): pending approval
  placeSupplyOrder(state, 'longxu', { requestId: 'req-po-0009', items: [{ productId: 'rice-pho', qty: 2 }] }, day2, catalog);

  // Store ops changes (after orders so orders succeeded)
  setProductSoldOut(state, 'longxu', { productId: 'tomato-pho', soldOut: true }, day2, catalog, 'store/longxu');
  setStoreBusinessStatus(state, 'wanxiu', { isOpen: false }, day2, catalog, 'store/wanxiu');

  return { state, clock: new Date('2026-12-28T03:05:00Z') };
}

test('批次D 全链路导入与10项勾稽核验：dry-run、正式单事务导入、五类差异、库存三量、签收、结算、幂等与服务衔接', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichLegacyJsonState();
  const jsonPath = join(dir, 'demo.json');
  const dbPath = join(dir, 'pilot.sqlite');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 1) Dry-run: must NOT create target SQLite file
  const dryRes = importJsonToSqlite({ source: jsonPath, dbPath, dryRun: true, now: clock });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.action, 'would_fresh');
  assert.equal(dryRes.imported, false);
  assert.equal(existsSync(dbPath), false, 'dry-run 绝不能创建目标 SQLite 文件');
  assert.equal(dryRes.plannedCounts.orders, 5);
  assert.equal(dryRes.plannedCounts.procurement, 9);

  // 2) Formal import
  const impRes = importJsonToSqlite({ source: jsonPath, dbPath, dryRun: false, now: clock });
  assert.equal(impRes.ok, true);
  assert.equal(impRes.action, 'imported');
  assert.equal(impRes.imported, true);
  assert.equal(impRes.sqliteSchemaVersion, 10);
  assert.equal(impRes.reconciliation.ok, true, impRes.reconciliation.humanSummary);
  assert.equal(impRes.reconciliation.diffCount, 0);

  // Verify ALL 10 check groups pass
  const c = impRes.reconciliation.checks;
  assert.equal(c.collections.ok, true);
  assert.equal(c.amountsFen.ok, true);
  assert.equal(c.inventoryThreeWay.ok, true);
  assert.equal(c.procurementWallet.ok, true);
  assert.equal(c.discrepanciesFiveTypes.ok, true);
  assert.equal(c.discrepanciesFiveTypes.sqlite.pending.count, 1);
  assert.equal(c.discrepanciesFiveTypes.sqlite.offset_confirmed.count, 1);
  assert.equal(c.discrepanciesFiveTypes.sqlite.reship_pending.count, 1);
  assert.equal(c.discrepanciesFiveTypes.sqlite.reship_received.count, 1);
  assert.equal(c.discrepanciesFiveTypes.sqlite.closed_no_offset.count, 1);
  assert.equal(c.receiptUniqueness.ok, true);
  assert.equal(c.receiptUniqueness.initialReceipts.sqlite, 6);
  assert.equal(c.receiptUniqueness.reshipReceipts.sqlite, 1);
  assert.equal(c.settlementBatchesAndItems.ok, true);
  assert.equal(c.settlementBatchesAndItems.batchCount.sqlite, 2);
  assert.equal(c.foreignKeysAndIntegrity.ok, true);
  assert.equal(c.foreignKeysAndIntegrity.foreignKeyViolations.length, 0);
  assert.equal(c.foreignKeysAndIntegrity.polymorphicViolations.length, 0);
  assert.equal(c.idempotencyRecords.ok, true);
  assert.equal(c.idempotencyRecords.scopeCounts['order.create'], 5);
  assert.equal(c.idempotencyRecords.scopeCounts['purchase.create'], 9);
  assert.equal(c.domainCompare.ok, true);

  // 3) Rollback gate remains open (businessWriteCount === 0, seededDemoData === true)
  const gate = inspectRollbackGate(dbPath);
  assert.equal(gate.locked, false);
  assert.equal(gate.rollbackAllowed, true);
  assert.equal(gate.businessWriteCount, 0);

  // 4) Start real SQLite server against imported DB: no duplicate seeding + /api/hq/storage/verify matched=true!
  const srv = createDemoServer({
    db: jsonPath,
    sqlitePath: dbPath,
    storageBackend: 'sqlite',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srv.listening) srv.close(() => r()); else r(); }));
  await new Promise(resolveListen => srv.listen(0, '127.0.0.1', resolveListen));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${base}/api/auth/hq/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();

  const verifyRes = await fetch(`${base}/api/hq/storage/verify`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(verifyRes.status, 200);
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.matched, true, JSON.stringify(verifyBody.diffs));
  assert.equal(verifyBody.diffCount, 0);

  // Replay imported order (clientId+requestId) via HTTP -> returns existing order, no duplicate row!
  const replayRes = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'cli-longxu-01',
      requestId: 'req-order-0001',
      channel: 'mini',
      diningType: 'pickup',
      note: '少葱',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
    }),
  });
  assert.equal(replayRes.status, 200);
  const replayData = await replayRes.json();
  assert.equal(replayData.id, state.orders[0].id);

  // Replay imported order with DIFFERENT payload -> 409 conflict!
  const conflictRes = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'cli-longxu-01',
      requestId: 'req-order-0001',
      channel: 'mini',
      diningType: 'pickup',
      note: '改备注触发冲突',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
    }),
  });
  assert.equal(conflictRes.status, 409);
});

test('批次D 重复导入幂等与业务写入覆盖防护：同源幂等跳过、异源默认拒绝、业务写入库仅 --force 仍拒、显式危险开关先热备并告警', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clock = new Date('2026-12-28T05:00:00Z');
  const s1 = seedState(clock, catalog);
  const json1 = join(dir, 'demo1.json');
  const dbPath = join(dir, 'target.sqlite');
  const backupDir = join(dir, 'backups');
  writeFileSync(json1, JSON.stringify(s1, null, 2));

  // Initial import
  const r1 = importJsonToSqlite({ source: json1, dbPath, now: clock });
  assert.equal(r1.action, 'imported');

  // Re-importing exact same source -> idempotent skip, no duplicate rows!
  const r2 = importJsonToSqlite({ source: json1, dbPath, now: clock });
  assert.equal(r2.ok, true);
  assert.equal(r2.action, 'skipped_idempotent');
  assert.equal(r2.imported, false);
  assert.equal(r2.reconciliation.ok, true);
  assert.equal(r2.reconciliation.checks.collections.sqlite.orders, s1.orders.length);

  // Different source JSON -> default refused without --force
  const s2 = seedState(clock, catalog);
  updateBanner(s2, { kicker: '新批次', title: '新版本横幅', subtitle: '更新', cta: '点单', active: true });
  const json2 = join(dir, 'demo2.json');
  writeFileSync(json2, JSON.stringify(s2, null, 2));

  assert.throws(
    () => importJsonToSqlite({ source: json2, dbPath, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_TARGET_NOT_EMPTY'
  );

  // With --force (businessWriteCount === 0) -> overwrites safely with pre-import backup
  const rForce = importJsonToSqlite({ source: json2, dbPath, force: true, backupDir, now: clock });
  assert.equal(rForce.ok, true);
  assert.equal(rForce.action, 'overwritten_force');
  assert.ok(rForce.preImportBackupPath && existsSync(rForce.preImportBackupPath));
  assert.equal(rForce.reconciliation.ok, true);

  // Now simulate real business writes via SQLite server -> businessWriteCount > 0 & cutoverLocked = true
  const srv = createDemoServer({
    db: json2,
    sqlitePath: dbPath,
    storageBackend: 'sqlite',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srv.listening) srv.close(() => r()); else r(); }));
  await new Promise(resolveListen => srv.listen(0, '127.0.0.1', resolveListen));
  const port = srv.address().port;
  const orderRes = await fetch(`http://127.0.0.1:${port}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'live-cli-01',
      requestId: 'live-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }),
  });
  assert.equal(orderRes.status, 200);
  await new Promise(r => srv.close(r));

  const targetAfterLive = inspectImportTarget(dbPath);
  assert.ok(targetAfterLive.businessWriteCount >= 1);
  assert.equal(targetAfterLive.cutoverLocked, true);

  // Without dangerous flag -> refused
  assert.throws(
    () => importJsonToSqlite({ source: json1, dbPath, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_TARGET_HAS_BUSINESS_WRITES'
  );
  // With --force ALONE -> STILL refused!
  assert.throws(
    () => importJsonToSqlite({ source: json1, dbPath, force: true, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_TARGET_HAS_BUSINESS_WRITES'
  );

  // With --force + --allow-overwrite-business-data -> loud warning + pre-import backup + overwrite
  const rDanger = importJsonToSqlite({
    source: json1,
    dbPath,
    force: true,
    allowOverwriteBusinessData: true,
    backupDir,
    now: clock,
  });
  assert.equal(rDanger.ok, true);
  assert.equal(rDanger.action, 'overwritten_business_data');
  assert.ok(rDanger.warnings.some(w => w.includes('[DANGER WARNING]')));
  assert.ok(rDanger.preImportBackupPath && existsSync(rDanger.preImportBackupPath));
  assert.equal(rDanger.reconciliation.ok, true);
});

test('批次D 导入全程单事务原子性：中途失败整体回滚，不留半成品文件或脏行', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichLegacyJsonState();
  const jsonPath = join(dir, 'demo.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // Case 1: Fresh non-existent DB -> mid-import fault cleans up DB file completely
  const freshDbPath = join(dir, 'fresh-fail.sqlite');
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: freshDbPath, now: clock, _injectFaultAfterStep: 'procurement' }),
    /INJECTED_FAULT_AFTER_PROCUREMENT/
  );
  assert.equal(existsSync(freshDbPath), false, '新建库导入失败不得遗留半成品文件');

  // Case 2: Pre-initialized empty DB -> mid-import fault rolls back 100% of business rows
  const preInitDbPath = join(dir, 'preinit-fail.sqlite');
  initDatabase({ path: preInitDbPath });
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: preInitDbPath, now: clock, _injectFaultAfterStep: 'inventory' }),
    /INJECTED_FAULT_AFTER_INVENTORY/
  );
  const db = openDatabase({ path: preInitDbPath });
  try {
    assert.equal(db.get('SELECT COUNT(*) AS c FROM organizations').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM orders').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM order_items').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM ledger_entries').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM purchase_orders').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM settlement_batches').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM idempotency_keys').c, 0);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM audit_logs').c, 0);
  } finally {
    db.close();
  }

  // Case 3: Force overwrite existing DB -> mid-import fault keeps original DB completely untouched
  const existingDbPath = join(dir, 'existing.sqlite');
  const sOrig = seedState(clock, catalog);
  const jsonOrig = join(dir, 'orig.json');
  writeFileSync(jsonOrig, JSON.stringify(sOrig, null, 2));
  importJsonToSqlite({ source: jsonOrig, dbPath: existingDbPath, now: clock });

  assert.throws(
    () => importJsonToSqlite({
      source: jsonPath,
      dbPath: existingDbPath,
      force: true,
      backupDir: join(dir, 'backups'),
      now: clock,
      _injectFaultAfterStep: 'orders',
    }),
    /INJECTED_FAULT_AFTER_ORDERS/
  );
  const stillMatched = reconcileJsonAndSqlite(sOrig, existingDbPath, { now: clock });
  assert.equal(stillMatched.ok, true, '强制覆盖中途失败后原目标库必须保持完好无损');
});

test('批次D 源数据异常处理全覆盖：未知schema、负库存/负可用库存、金额不平、孤儿引用、重复ID 均出报告并拒绝导入', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state: baseState, clock } = buildRichLegacyJsonState();

  const cases = [
    {
      name: '未知 schema 版本 (schema=2)',
      expectedCategory: ANOMALY_CATEGORIES.UNKNOWN_SCHEMA,
      mutate: s => { s.schema = 2; },
    },
    {
      name: '负库存 (riceGrams < 0)',
      expectedCategory: ANOMALY_CATEGORIES.NEGATIVE_INVENTORY,
      mutate: s => { s.inventory.longxu.riceGrams = -100; },
    },
    {
      name: '负可用库存 (有效预占 > 在库河粉)',
      expectedCategory: ANOMALY_CATEGORIES.NEGATIVE_INVENTORY,
      mutate: s => {
        const pendingOrder = s.orders.find(o => o.status === 'pending_payment');
        s.inventory.longxu.holds[pendingOrder.id].grams = s.inventory.longxu.riceGrams + 500;
      },
    },
    {
      name: '金额不平：订单明细合计与总额不符',
      expectedCategory: ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
      mutate: s => { s.orders[0].totalFen += 100; },
    },
    {
      name: '金额不平：结算批次 netFen 与明细合计不符',
      expectedCategory: ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
      mutate: s => { s.batches[0].netFen += 50; },
    },
    {
      name: '金额不平：采购钱包余额与初始额度+流水不平',
      expectedCategory: ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
      mutate: s => { s.supply.wallets.longxu.balanceFen += 123; },
    },
    {
      name: '孤儿引用：账本流水指向不存在订单',
      expectedCategory: ANOMALY_CATEGORIES.ORPHAN_REFERENCE,
      mutate: s => { s.ledger[0].orderId = 'non-existent-order-uuid'; },
    },
    {
      name: '孤儿引用：库存批次指向不存在采购单',
      expectedCategory: ANOMALY_CATEGORIES.ORPHAN_REFERENCE,
      mutate: s => { s.inventory.longxu.batches[0].orderId = 'non-existent-po-uuid'; },
    },
    {
      name: '重复 ID：订单 ID 重复',
      expectedCategory: ANOMALY_CATEGORIES.DUPLICATE_ID,
      mutate: s => {
        const dup = structuredClone(s.orders[0]);
        dup.number = 'HF261227-9999';
        dup.pickupNo = 'A999';
        dup.requestId = 'req-dup-9999';
        s.orders.push(dup);
      },
    },
    {
      name: '重复 ID：库存批次号重复',
      expectedCategory: ANOMALY_CATEGORIES.DUPLICATE_ID,
      mutate: s => {
        const dupBatch = structuredClone(s.inventory.longxu.batches[0]);
        s.inventory.longxu.batches.push(dupBatch);
      },
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const broken = structuredClone(baseState);
    tc.mutate(broken);

    const audit = auditJsonSourceState(broken, { now: clock });
    assert.equal(audit.ok, false, `用例「${tc.name}」应检出异常`);
    assert.ok(
      audit.anomalies.some(a => a.category === tc.expectedCategory),
      `用例「${tc.name}」应包含类别 ${tc.expectedCategory}，实际: ${JSON.stringify(audit.anomalies)}`
    );

    const badJsonPath = join(dir, `bad-${i}.json`);
    const badDbPath = join(dir, `bad-${i}.sqlite`);
    const rawBefore = JSON.stringify(broken, null, 2);
    writeFileSync(badJsonPath, rawBefore);

    let caught = null;
    try {
      importJsonToSqlite({ source: badJsonPath, dbPath: badDbPath, now: clock });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof JsonImportError, `用例「${tc.name}」应抛出 JsonImportError`);
    assert.equal(caught.code, 'ERR_SOURCE_ANOMALIES');
    assert.ok(caught.details?.audit?.anomalies?.length >= 1);
    assert.equal(existsSync(badDbPath), false, `用例「${tc.name}」被拒后不得创建目标库`);
    assert.equal(readFileSync(badJsonPath, 'utf8'), rawBefore, `用例「${tc.name}」不得自动修改源 JSON`);
  }
});

test('批次D 勾稽核验发现差异时逐项列明且禁止自动补造或修正数据', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichLegacyJsonState();
  const jsonPath = join(dir, 'demo.json');
  const dbPath = join(dir, 'pilot.sqlite');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  importJsonToSqlite({ source: jsonPath, dbPath, now: clock });

  // Deliberately alter inventory on_hand_qty in SQLite by 100g
  const db = openDatabase({ path: dbPath });
  try {
    db.run(
      `UPDATE inventory_balances
          SET on_hand_qty = on_hand_qty + 100,
              available_qty = available_qty + 100
        WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'`
    );
  } finally {
    db.close();
  }

  const report = reconcileJsonAndSqlite(state, dbPath, { now: clock });
  assert.equal(report.ok, false);
  assert.equal(report.checks.inventoryThreeWay.ok, false);
  assert.equal(report.checks.domainCompare.ok, false);
  assert.ok(report.domainDiffs.some(d => d.path.includes('inventory.longxu.riceGrams')));
  assert.match(report.humanSummary, /存在差异 \(FAIL\)/);

  // Confirm reconcile did NOT auto-fix the tampered value
  const dbCheck = openDatabase({ path: dbPath });
  try {
    const row = dbCheck.get(
      "SELECT on_hand_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'"
    );
    assert.equal(row.on_hand_qty, state.inventory.longxu.riceGrams + 100);
  } finally {
    dbCheck.close();
  }
});

test('批次D WAL 热备与恢复演练：未 checkpoint 的 WAL 数据完整热备、备份→改数据→恢复→勾稽一致、篡改拒绝与服务锁互斥', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichLegacyJsonState();
  const jsonPath = join(dir, 'demo.json');
  const dbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 1) Import baseline state
  const imp = importJsonToSqlite({ source: jsonPath, dbPath, now: clock });
  assert.equal(imp.reconciliation.ok, true);

  // 2) Keep WAL uncheckpointed & verify VACUUM INTO captures WAL-only changes!
  const walDb = openDatabase({ path: dbPath });
  let backupRes;
  try {
    walDb.exec('PRAGMA wal_autocheckpoint = 0;');
    // Write a distinct marker into WAL without checkpointing to main .sqlite file
    const walMarkerTs = new Date(clock.getTime() + 1000).toISOString();
    walDb.run("UPDATE organizations SET updated_at = ? WHERE id = 'org-xunwei'", [walMarkerTs]);
    assert.ok(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0, '应存在未 checkpoint 的 WAL 文件');

    // Run hot backup WHILE source connection is open in WAL mode!
    backupRes = runSqliteBackup({ source: dbPath, backupDir, keep: 2, now: clock });
    assert.equal(backupRes.ok, true);
    assert.equal(backupRes.method, 'VACUUM_INTO');
    assert.equal(backupRes.sourceJournalMode, 'wal');
    assert.equal(backupRes.integrityCheck, 'ok');
    assert.equal(backupRes.foreignKeyViolations, 0);
    assert.match(backupRes.backupPath, /pilot-\d{8}-\d{6}-\d{3}-\d{2}-sha256-[0-9a-f]{64}\.sqlite$/);
    assert.equal(existsSync(`${backupRes.backupPath}-wal`), false, '快照文件应自包含无残留 -wal');

    // Verify snapshot contains the uncheckpointed WAL write (read-only so SHA-256 stays intact)!
    const snapCheck = openReadOnlyDatabase({ path: backupRes.backupPath });
    try {
      const orgRow = snapCheck.get("SELECT updated_at FROM organizations WHERE id = 'org-xunwei'");
      assert.equal(orgRow.updated_at, walMarkerTs, 'VACUUM INTO 热备必须包含尚未 checkpoint 的 WAL 写入');
    } finally {
      snapCheck.close();
    }

    const verified = verifySqliteBackup(backupRes.backupPath);
    assert.equal(verified.ok, true);
    assert.equal(verified.sha256, backupRes.sha256);
    assert.equal(reconcileJsonAndSqlite(state, backupRes.backupPath, { now: clock }).ok, true);
  } finally {
    walDb.close();
  }

  // 3) Mutate live DB via real server (add a new order -> businessWriteCount > 0 & state diverges from json)
  const srv = createDemoServer({
    db: jsonPath,
    sqlitePath: dbPath,
    storageBackend: 'sqlite',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srv.listening) srv.close(() => r()); else r(); }));
  await new Promise(resolveListen => srv.listen(0, '127.0.0.1', resolveListen));
  const port = srv.address().port;

  // Running server holds server.lock -> restore MUST be refused while server is running!
  assert.throws(
    () => runSqliteRestore({ from: backupRes.backupPath, target: dbPath, backupDir, now: clock }),
    /检测到服务正在运行/
  );

  // Create a brand new order on live SQLite
  const newOrderRes = await fetch(`http://127.0.0.1:${port}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'drill-cli-01',
      requestId: 'drill-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }),
  });
  assert.equal(newOrderRes.status, 200);
  await new Promise(r => srv.close(r));

  // Confirm DB diverged from original JSON
  const diverged = reconcileJsonAndSqlite(state, dbPath, { now: clock });
  assert.equal(diverged.ok, false);
  assert.equal(diverged.checks.collections.sqlite.orders, 6);

  // 4) Tampered backup must be rejected before touching target DB
  const tamperedPath = join(backupDir, `pilot-20261228-110501-999-99-sha256-${backupRes.sha256}.sqlite`);
  const tamperedBuf = Buffer.from(readFileSync(backupRes.backupPath));
  tamperedBuf[tamperedBuf.length - 1] ^= 0xff;
  writeFileSync(tamperedPath, tamperedBuf);
  assert.throws(
    () => runSqliteRestore({ from: tamperedPath, target: dbPath, backupDir, now: clock }),
    /SHA-256 校验失败/
  );

  // Unverified filename (no embedded sha256) must be rejected
  const noShaPath = join(backupDir, 'legacy-no-sha.sqlite');
  writeFileSync(noShaPath, readFileSync(backupRes.backupPath));
  assert.throws(
    () => runSqliteRestore({ from: noShaPath, target: dbPath, backupDir, now: clock }),
    /缺少内嵌 SHA-256 校验值/
  );

  // 5) Restore from verified backup (with --sync-manifest for full point-in-time recovery drill)
  const restoreRes = runSqliteRestore({
    from: backupRes.backupPath,
    target: dbPath,
    backupDir,
    syncManifest: true,
    now: new Date('2026-12-28T03:10:00Z'),
  });
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.journalMode, 'wal');
  assert.equal(restoreRes.manifestSynced, true);
  assert.ok(restoreRes.preRestoreBackupPath && existsSync(restoreRes.preRestoreBackupPath));

  // 6) Reconcile restored DB against original JSON -> 100% MATCH!
  const afterRestore = reconcileJsonAndSqlite(state, dbPath, { now: clock });
  assert.equal(afterRestore.ok, true, afterRestore.humanSummary);
  assert.equal(afterRestore.diffCount, 0);

  // 7) Backup rotation: keep=2 removes oldest regular backups, keeps newest & pre-restore-*
  runSqliteBackup({ source: dbPath, backupDir, keep: 2, now: new Date('2026-12-28T03:11:00Z') });
  const thirdBak = runSqliteBackup({ source: dbPath, backupDir, keep: 2, now: new Date('2026-12-28T03:12:00Z') });
  assert.equal(thirdBak.keptCount, 2);
  const files = readdirSync(backupDir);
  assert.ok(files.some(f => f.startsWith('pre-restore-')), '常规轮转绝不能误删 pre-restore-* 快照');
});

test('批次D CLI 端到端实跑：db-import-json、db-verify-migration、db-backup、db-restore 命令行参数与报告输出', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clock = new Date('2026-12-28T06:00:00Z');
  const demoState = seedState(clock, catalog);
  const jsonPath = join(dir, 'demo.json');
  const dbPath = join(dir, 'demo.sqlite');
  const backupDir = join(dir, 'backups');
  const reportPath = join(dir, 'import-report.json');
  writeFileSync(jsonPath, JSON.stringify(demoState, null, 2));

  // 1) CLI dry-run
  const dryOut = execFileSync(
    process.execPath,
    [join(root, 'scripts/db-import-json.mjs'), '--source', jsonPath, '--db', dbPath, '--dry-run', '--json'],
    { encoding: 'utf8' }
  );
  const dryJson = JSON.parse(dryOut);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(existsSync(dbPath), false);

  // 2) CLI real import + --report
  const impOut = execFileSync(
    process.execPath,
    [join(root, 'scripts/db-import-json.mjs'), '--source', jsonPath, '--db', dbPath, '--report', reportPath],
    { encoding: 'utf8' }
  );
  assert.match(impOut, /\[db:import\] 执行完成/);
  assert.match(impOut, /全部一致 \(PASS\)/);
  assert.equal(existsSync(reportPath), true);
  const savedReport = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(savedReport.ok, true);
  assert.equal(savedReport.reconciliation.ok, true);

  // 3) CLI standalone verify
  const verOut = execFileSync(
    process.execPath,
    [join(root, 'scripts/db-verify-migration.mjs'), '--source', jsonPath, '--db', dbPath, '--json'],
    { encoding: 'utf8' }
  );
  const verJson = JSON.parse(verOut);
  assert.equal(verJson.ok, true);
  assert.equal(verJson.matched, true);

  // 4) CLI WAL hot backup
  const bakOut = execFileSync(
    process.execPath,
    [join(root, 'scripts/db-backup.mjs'), '--db', dbPath, '--dir', backupDir, '--json'],
    { encoding: 'utf8' }
  );
  const bakJson = JSON.parse(bakOut);
  assert.equal(bakJson.ok, true);
  assert.equal(bakJson.method, 'VACUUM_INTO');

  // 5) CLI restore
  const restOut = execFileSync(
    process.execPath,
    [join(root, 'scripts/db-restore.mjs'), '--from', bakJson.backupPath, '--db', dbPath, '--backup-dir', backupDir, '--json'],
    { encoding: 'utf8' }
  );
  const restJson = JSON.parse(restOut);
  assert.equal(restJson.ok, true);
  assert.equal(restJson.sha256, bakJson.sha256);
});

test('批次D 边界加固：非法JSON/零金额/跨店孤儿/超收签收拦截、幂等漂移检出、demo/pilot备份前缀隔离与恢复不越权降级manifest', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state: baseState, clock } = buildRichLegacyJsonState();

  // 1) Invalid JSON syntax
  const syntaxAudit = auditJsonSourceState('{not valid json', { now: clock });
  assert.equal(syntaxAudit.ok, false);
  assert.equal(syntaxAudit.anomalies[0].category, ANOMALY_CATEGORIES.UNKNOWN_SCHEMA);

  // 2) Zero-amount order
  const zeroOrderState = structuredClone(baseState);
  zeroOrderState.orders[0].totalFen = 0;
  zeroOrderState.orders[0].items.forEach(it => { it.unitFen = 0; it.totalFen = 0; });
  assert.ok(auditJsonSourceState(zeroOrderState, { now: clock }).anomalies.some(a => a.code === 'INVALID_ORDER_TOTAL'));

  // 3) Cross-store ledger/order mismatch
  const crossStoreState = structuredClone(baseState);
  crossStoreState.ledger[0].storeId = crossStoreState.ledger[0].storeId === 'longxu' ? 'wanxiu' : 'longxu';
  assert.ok(auditJsonSourceState(crossStoreState, { now: clock }).anomalies.some(a => a.code === 'LEDGER_ORDER_STORE_MISMATCH'));

  // 4) Over-accepted receipt
  const overReceiptState = structuredClone(baseState);
  const receivedPo = overReceiptState.procurement.find(p => Array.isArray(p.receipt));
  receivedPo.receipt[0].acceptedQty = receivedPo.items[0].qty + 1;
  assert.ok(auditJsonSourceState(overReceiptState, { now: clock }).anomalies.some(a => a.code === 'RECEIPT_EXCEEDS_ORDERED'));

  // 5) Duplicate (clientId, requestId)
  const dupReqState = structuredClone(baseState);
  dupReqState.orders[1].clientId = dupReqState.orders[0].clientId;
  dupReqState.orders[1].requestId = dupReqState.orders[0].requestId;
  assert.ok(auditJsonSourceState(dupReqState, { now: clock }).anomalies.some(a => a.code === 'DUPLICATE_ORDER_REQUEST_KEY'));

  // 6) Idempotent state drift detection
  const jsonPath = join(dir, 'demo.json');
  const demoDbPath = join(dir, 'demo.sqlite');
  const pilotDbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  writeFileSync(jsonPath, JSON.stringify(baseState, null, 2));

  importJsonToSqlite({ source: jsonPath, dbPath: demoDbPath, now: clock });
  importJsonToSqlite({ source: jsonPath, dbPath: pilotDbPath, now: clock });

  // Backup prefix separation: rotating demo backups (keep=1) must NOT touch pilot backups
  const pilotBak = runSqliteBackup({ source: pilotDbPath, backupDir, keep: 1, now: clock });
  runSqliteBackup({ source: demoDbPath, backupDir, keep: 1, now: clock });
  runSqliteBackup({ source: demoDbPath, backupDir, keep: 1, now: new Date(clock.getTime() + 1000) });
  assert.equal(existsSync(pilotBak.backupPath), true, 'demo.sqlite 轮转绝不得误删 pilot.sqlite 备份');

  // Tamper demo.sqlite without incrementing businessWriteCount -> re-importing same source must detect drift!
  const tamperDb = openDatabase({ path: demoDbPath });
  try {
    tamperDb.run("UPDATE stores SET is_open = 0 WHERE id = 'longxu'");
  } finally {
    tamperDb.close();
  }
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: demoDbPath, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_IDEMPOTENT_STATE_DRIFT'
  );

  // 7) Restore without --sync-manifest warns & preserves Batch C regression guard
  const srv = createDemoServer({
    db: jsonPath,
    sqlitePath: pilotDbPath,
    storageBackend: 'sqlite',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srv.listening) srv.close(() => r()); else r(); }));
  await new Promise(resolveListen => srv.listen(0, '127.0.0.1', resolveListen));
  const orderRes = await fetch(`http://127.0.0.1:${srv.address().port}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'reg-cli-01',
      requestId: 'reg-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }),
  });
  assert.equal(orderRes.status, 200);
  await new Promise(r => srv.close(r));

  const restNoSync = runSqliteRestore({
    from: pilotBak.backupPath,
    target: pilotDbPath,
    backupDir,
    syncManifest: false,
    now: new Date(clock.getTime() + 2000),
  });
  assert.equal(restNoSync.ok, true);
  assert.equal(restNoSync.manifestSynced, false);
  assert.match(restNoSync.manifestWarning || '', /--sync-manifest/);

  // Starting server without syncing manifest must still trigger Batch C's cutover integrity guard!
  assert.throws(
    () => createDemoServer({
      db: jsonPath,
      sqlitePath: pilotDbPath,
      storageBackend: 'sqlite',
      now: () => clock,
    }),
    err => err.code === 'ERR_STORAGE_CONFIG_MISMATCH' || err.code === 'ERR_SQLITE_STATE_REGRESSION'
  );
});
