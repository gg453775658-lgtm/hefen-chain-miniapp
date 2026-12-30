import { TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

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
  supplyDispatch,
  supplyPayment,
  supplyReceipt,
  supplyResolveDiscrepancy,
} from '../server/supply.mjs';
import { createDemoServer } from '../server/index.mjs';
import {
  ANOMALY_CATEGORIES,
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_ORG_ID,
  JsonImportError,
  RollbackGateError,
  StorageConfigError,
  auditJsonSourceState,
  compareCanonicalSchemas,
  compareJsonAndSqlite,
  createInventoryRepository,
  createSqliteStoreService,
  deriveStorageStatePath,
  extractCanonicalDatabaseSchema,
  importJsonToSqlite,
  inspectImportTarget,
  inspectRollbackGate,
  isReservationExpired,
  isSqliteInternalObject,
  normalizeReservationExpiresAt,
  openDatabase,
  openReadOnlyDatabase,
  readStorageManifest,
  reconcileJsonAndSqlite,
  runMigrations,
  runSqliteBackup,
  runSqliteRestore,
  verifySqliteBackup,
  writeStorageManifest,
} from '../server/db/index.mjs';
import { initDatabase } from '../scripts/db-init.mjs';
import { parseDbImportArgs } from '../scripts/db-import-json.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'xunwei-pr18-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeSignedSqliteCopy(srcPath, dir, prefix = 'fake') {
  const buf = readFileSync(srcPath);
  const hash = createHash('sha256').update(buf).digest('hex');
  const dest = join(dir, `${prefix}-20261229-100000-000-00-sha256-${hash}.sqlite`);
  writeFileSync(dest, buf);
  return dest;
}

function buildRichStateWithHoldsAndReceipts() {
  const day1 = new Date('2026-12-27T04:00:00Z');
  const day2 = new Date('2026-12-28T03:00:00Z');
  const state = emptyState(catalog);

  updateBanner(state, {
    kicker: 'PR18回归测试',
    title: '鲜切河粉工厂直配',
    subtitle: '严格勾稽与安全恢复验证',
    cta: '立即点单',
    active: true,
  });

  // Completed retail order on day 1
  const o1 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'pr18-cli-01',
    requestId: 'pr18-req-0001',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 2 }],
  }, day1, catalog);
  reserveRetail(state, o1, day1, catalog);
  consumeRetail(state, o1, day1, catalog);
  payOrder(state, o1, day1);
  changeStatus(o1, 'preparing', day1);
  changeStatus(o1, 'ready', day1);
  changeStatus(o1, 'completed', day1);

  // Refunded order (unprepared -> inventory restored)
  const o2 = createOrder(state, {
    storeId: 'wanxiu',
    clientId: 'pr18-cli-02',
    requestId: 'pr18-req-0002',
    channel: 'pos',
    diningType: 'dine_in',
    tableNo: 'A01',
    items: [{ productId: 'tomato-pho', sizeId: 'large', toppingIds: [], qty: 1 }],
  }, day1, catalog);
  reserveRetail(state, o2, day1, catalog);
  consumeRetail(state, o2, day1, catalog);
  payOrder(state, o2, day1);
  refundOrder(state, o2, day1);
  restoreRetail(state, o2, day1, catalog, { previousStatus: 'paid' });
  o2.inventoryRestored = true;
  o2.inventoryReturnReason = 'unprepared_restored';

  settle(state, '2026-12-28', day2, catalog);

  // Two active pending_payment orders in longxu (for per-order reservation ownership tests!)
  const o3 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'pr18-cli-03',
    requestId: 'pr18-req-0003',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, day2, catalog);
  reserveRetail(state, o3, day2, catalog);

  const o4 = createOrder(state, {
    storeId: 'longxu',
    clientId: 'pr18-cli-04',
    requestId: 'pr18-req-0004',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  }, day2, catalog);
  reserveRetail(state, o4, day2, catalog);

  // One active pending_payment order in wanxiu
  const o5 = createOrder(state, {
    storeId: 'wanxiu',
    clientId: 'pr18-cli-05',
    requestId: 'pr18-req-0005',
    channel: 'mini',
    diningType: 'pickup',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, day2, catalog);
  reserveRetail(state, o5, day2, catalog);

  const deliverPo = (storeId, reqId, items, ts) => {
    const po = placeSupplyOrder(state, storeId, { requestId: reqId, items }, ts, catalog);
    supplyApproval(state, po.id, { action: 'approve', reason: '同意' }, ts, catalog, 'hq/fixture-hq-actor');
    supplyPayment(state, storeId, po.id, { action: 'wallet' }, ts, catalog);
    supplyDispatch(state, po.id, { action: 'pack' }, ts, catalog, 'hq/fixture-hq-actor');
    supplyDispatch(state, po.id, { action: 'dispatch' }, ts, catalog, 'hq/fixture-hq-actor');
    supplyDispatch(state, po.id, { action: 'arrive', nodeId: po.nodes[1].id }, ts, catalog, 'logistics/demo');
    supplyDispatch(state, po.id, { action: 'deliver' }, ts, catalog, 'logistics/demo');
    return po;
  };

  // PO1: full receipt of rice-pho (2 cases = 20000g) & broth-base (2)
  const po1 = deliverPo('longxu', 'pr18-po-0001', [
    { productId: 'rice-pho', qty: 2 },
    { productId: 'broth-base', qty: 2 },
  ], day1);
  const rec1 = supplyReceipt(state, 'longxu', po1.id, {
    items: [{ productId: 'rice-pho', acceptedQty: 2 }, { productId: 'broth-base', acceptedQty: 2 }],
    note: '全额签收',
  }, day1, catalog, 'store/longxu');
  acceptProcurementStock(state, rec1.order, rec1.accepted, day1, catalog, { receiptKey: rec1.receiptKey, receiptStage: 'initial' });

  // PO2: shortage initial receipt + reship receipt (rice-pho 1 + 1, broth-base 2)
  const po2 = deliverPo('wanxiu', 'pr18-po-0002', [
    { productId: 'rice-pho', qty: 2 },
    { productId: 'broth-base', qty: 2 },
  ], day1);
  const rec2 = supplyReceipt(state, 'wanxiu', po2.id, {
    items: [{ productId: 'rice-pho', acceptedQty: 1 }, { productId: 'broth-base', acceptedQty: 2 }],
    issueType: 'shortage',
    note: '少1箱河粉',
  }, day1, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec2.order, rec2.accepted, day1, catalog, { receiptKey: rec2.receiptKey, receiptStage: 'initial' });
  supplyResolveDiscrepancy(state, po2.id, { action: 'reshipped', note: '安排补发' }, day2, catalog, 'hq/fixture-hq-actor');
  const rec2Reship = supplyReceipt(state, 'wanxiu', po2.id, {
    receiptStage: 'reship',
    items: [{ productId: 'rice-pho', acceptedQty: 1 }],
    note: '补发签收',
  }, day2, catalog, 'store/wanxiu');
  acceptProcurementStock(state, rec2Reship.order, rec2Reship.accepted, day2, catalog, {
    receiptKey: rec2Reship.receiptKey,
    receiptStage: 'reship',
    movementKind: 'supply_reship_receipt',
  });

  setProductSoldOut(state, 'longxu', { productId: 'tomato-pho', soldOut: true }, day2, catalog, 'store/longxu');
  setStoreBusinessStatus(state, 'wanxiu', { isOpen: false }, day2, catalog, 'store/wanxiu');

  return { state, clock: new Date('2026-12-28T03:05:00Z'), po1, po2, o3, o4, o5 };
}

test('PR18 P1-01 勾稽失败原库不变（新建库/预初始化空库/非空目标库）且正式导入禁止跳过强制验收', t => {
  const dir = makeTempDir('xunwei-p101-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'source.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 0) Formal import MUST reject verify=false (API) and --no-verify (CLI)
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: join(dir, 'no-verify.sqlite'), verify: false, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_IMPORT_VERIFY_MANDATORY'
  );
  assert.equal(existsSync(join(dir, 'no-verify.sqlite')), false);
  assert.throws(
    () => parseDbImportArgs(['--source', jsonPath, '--db', join(dir, 'cli-no-verify.sqlite'), '--no-verify']),
    err => err instanceof JsonImportError && err.code === 'ERR_IMPORT_VERIFY_MANDATORY'
  );

  // 1) 新建库：提交前勾稽失败 -> 不残留主库或 sidecar 文件
  const freshDbPath = join(dir, 'fresh-reconcile-fail.sqlite');
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: freshDbPath, now: clock, _injectFaultAfterStep: 'reconcile_drift' }),
    err => err instanceof JsonImportError && err.code === 'ERR_POST_IMPORT_RECONCILE_FAILED'
  );
  assert.equal(existsSync(freshDbPath), false, '新建库勾稽失败不得残留目标文件');
  assert.equal(existsSync(`${freshDbPath}-wal`), false);
  assert.equal(existsSync(`${freshDbPath}-shm`), false);

  // 2) 预初始化空库：提交前勾稽失败 -> 保持原空库状态，零订单、零组织指纹、零成功审计
  const preInitDbPath = join(dir, 'preinit-reconcile-fail.sqlite');
  initDatabase({ path: preInitDbPath });
  const preInitHashBefore = sha256File(preInitDbPath);
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: preInitDbPath, now: clock, _injectFaultAfterStep: 'reconcile_drift' }),
    err => err instanceof JsonImportError && err.code === 'ERR_POST_IMPORT_RECONCILE_FAILED'
  );
  assert.equal(sha256File(preInitDbPath), preInitHashBefore, '预初始化空库勾稽失败后原文件字节应保持不变');
  const roPre = openReadOnlyDatabase({ path: preInitDbPath });
  try {
    assert.equal(roPre.get('SELECT COUNT(*) AS c FROM organizations').c, 0);
    assert.equal(roPre.get('SELECT COUNT(*) AS c FROM orders').c, 0);
    assert.equal(roPre.get('SELECT COUNT(*) AS c FROM purchase_orders').c, 0);
    assert.equal(roPre.get('SELECT COUNT(*) AS c FROM audit_logs').c, 0);
    assert.equal(roPre.get('SELECT COUNT(*) AS c FROM idempotency_keys').c, 0);
  } finally {
    roPre.close();
  }

  // 3) 非空目标库（--force）：提交前勾稽失败 -> 保持原目标库完整数据与指纹
  const existingDbPath = join(dir, 'existing-reconcile-fail.sqlite');
  const origState = seedState(clock, catalog);
  const origJsonPath = join(dir, 'orig.json');
  writeFileSync(origJsonPath, JSON.stringify(origState, null, 2));
  const origImp = importJsonToSqlite({ source: origJsonPath, dbPath: existingDbPath, now: clock });
  assert.equal(origImp.ok, true);
  const existingHashBefore = sha256File(existingDbPath);

  assert.throws(
    () => importJsonToSqlite({
      source: jsonPath,
      dbPath: existingDbPath,
      force: true,
      backupDir: join(dir, 'backups'),
      now: clock,
      _injectFaultAfterStep: 'reconcile_drift',
    }),
    err => err instanceof JsonImportError && err.code === 'ERR_POST_IMPORT_RECONCILE_FAILED'
  );
  assert.equal(sha256File(existingDbPath), existingHashBefore, '非空目标库勾稽失败后原文件字节应保持不变');
  const stillOrig = reconcileJsonAndSqlite(origState, existingDbPath, { now: clock });
  assert.equal(stillOrig.ok, true, '非空目标库勾稽失败后必须仍与原状态完全一致');
});

test('PR18 P1-02 库存三量勾稽严防假阳性：余额与预占明细差1单位/原料漂移/单据级预占归属或数量漂移/超时active预占均拒绝', t => {
  const dir = makeTempDir('xunwei-p102-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock, o3, o4 } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  const setupFreshDb = name => {
    const p = join(dir, `${name}.sqlite`);
    const res = importJsonToSqlite({ source: jsonPath, dbPath: p, now: clock });
    assert.equal(res.ok, true);
    assert.equal(res.reconciliation.ok, true);
    return p;
  };

  // Case 1: inventory_balances.reserved_qty + 1, available_qty - 1 (still satisfies available = on_hand - reserved!)
  {
    const dbPath = setupFreshDb('bal-plus-1');
    const db = openDatabase({ path: dbPath });
    try {
      db.run(
        `UPDATE inventory_balances
            SET reserved_qty = reserved_qty + 1,
                available_qty = available_qty - 1
          WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'`
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '余额预占量与预占明细差1单位必须勾稽失败');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
    assert.ok(rec.checks.inventoryThreeWay.balanceViolations.some(
      v => v.store_id === 'longxu' && v.ingredient_id === 'rice-pho' && v.reasons.includes('reserved_vs_effective_reservations_mismatch')
    ));
    const roDb = openReadOnlyDatabase({ path: dbPath });
    try {
      const cmp = compareJsonAndSqlite(state, roDb, { now: clock });
      assert.equal(cmp.matched, false, 'compareJsonAndSqlite 也必须检出余额与预占1单位漂移');
    } finally {
      roDb.close();
    }
  }

  // Case 2: ingredient (egg) reserved_qty - 1, available_qty + 1
  {
    const dbPath = setupFreshDb('ing-minus-1');
    const db = openDatabase({ path: dbPath });
    try {
      db.run(
        `UPDATE inventory_balances
            SET reserved_qty = reserved_qty - 1,
                available_qty = available_qty + 1
          WHERE store_id = 'longxu' AND ingredient_id = 'egg'`
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '配菜原料余额预占量差1单位必须勾稽失败');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
  }

  // Case 3: Document-level reservation swap between o3 & o4 (store total reserved_qty unchanged, per-order qty drifted!)
  {
    const dbPath = setupFreshDb('doc-swap');
    const db = openDatabase({ path: dbPath });
    try {
      // o3 holds 200g rice-pho, o4 holds 300g rice-pho -> shift 1g from o3 to o4 (total remains 500g!)
      db.run(
        `UPDATE inventory_reservations SET qty = qty - 1 WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [o3.id]
      );
      db.run(
        `UPDATE inventory_reservations SET qty = qty + 1 WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [o4.id]
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '单据级预占数量漂移（即使门店合计不变）必须勾稽失败');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
    assert.ok(rec.checks.inventoryThreeWay.reservationViolations.some(v => v.kind === 'order_reservation_qty_mismatch'));
  }

  // Case 4: Stale active reservation (expires_at <= clock while status='active')
  {
    const dbPath = setupFreshDb('stale-active');
    const db = openDatabase({ path: dbPath });
    try {
      db.run(
        `UPDATE inventory_reservations
            SET expires_at = ?
          WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [new Date(clock.getTime() - 1000).toISOString(), o3.id]
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '存在已超时但仍为 active 的预占记录必须勾稽失败');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
    assert.ok(rec.checks.inventoryThreeWay.reservationViolations.some(v => v.kind === 'stale_active_reservation'));
  }
});

test('PR18 P1-03 采购签收/入库批次/库存流水交叉验证：初次/补发/少收/多收/箱克换算/不同物料不一致一律拒绝导入与勾稽失败', t => {
  const dir = makeTempDir('xunwei-p103-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state: baseState, clock, po1, po2 } = buildRichStateWithHoldsAndReceipts();

  const rejectCases = [
    {
      name: '初次签收2、河粉入库批次3（多批次）',
      mutate: s => {
        const b = s.inventory.longxu.batches.find(x => x.orderId === po1.id && x.productId === 'rice-pho' && x.receiptStage === 'initial');
        b.qty = 3;
        b.receivedQty = 3;
      },
    },
    {
      name: '初次签收2、河粉入库批次1（少批次）',
      mutate: s => {
        const b = s.inventory.longxu.batches.find(x => x.orderId === po1.id && x.productId === 'rice-pho' && x.receiptStage === 'initial');
        b.qty = 1;
        b.receivedQty = 1;
      },
    },
    {
      name: '初次签收2、非河粉物料(broth-base)批次3',
      mutate: s => {
        const b = s.inventory.longxu.batches.find(x => x.orderId === po1.id && x.productId === 'broth-base' && x.receiptStage === 'initial');
        b.qty = 3;
        b.receivedQty = 3;
      },
    },
    {
      name: '少收场景（采购2、初次签收1、批次误记为2）',
      mutate: s => {
        const b = s.inventory.wanxiu.batches.find(x => x.orderId === po2.id && x.productId === 'rice-pho' && x.receiptStage === 'initial');
        b.qty = 2;
        b.receivedQty = 2;
      },
    },
    {
      name: '补发签收1、补发批次误记为2',
      mutate: s => {
        const b = s.inventory.wanxiu.batches.find(x => x.orderId === po2.id && x.productId === 'rice-pho' && x.receiptStage === 'reship');
        b.qty = 2;
        b.receivedQty = 2;
      },
    },
    {
      name: '补发签收存在但缺失补发入库批次',
      mutate: s => {
        s.inventory.wanxiu.batches = s.inventory.wanxiu.batches.filter(
          x => !(x.orderId === po2.id && x.productId === 'rice-pho' && x.receiptStage === 'reship')
        );
      },
    },
    {
      name: '多收场景（采购2、初次签收3、批次3）',
      mutate: s => {
        const targetPo = s.procurement.find(p => p.id === po1.id);
        targetPo.receipt.find(r => r.productId === 'rice-pho').acceptedQty = 3;
        const b = s.inventory.longxu.batches.find(x => x.orderId === po1.id && x.productId === 'rice-pho');
        b.qty = 3;
        b.receivedQty = 3;
      },
    },
    {
      name: '河粉入库流水箱数与克数换算错误（qty=2 但 grams=15000）',
      mutate: s => {
        const m = s.inventory.longxu.movements.find(x => x.kind === 'supply_receipt' && x.orderId === po1.id && x.productId === 'rice-pho');
        m.grams = 15000;
      },
    },
    {
      name: '非河粉物料(broth-base)入库流水出现非零 grams',
      mutate: s => {
        const m = s.inventory.longxu.movements.find(x => x.kind === 'supply_receipt' && x.orderId === po1.id && x.productId === 'broth-base');
        m.grams = 500;
      },
    },
    {
      name: '入库库存流水数量与签收数量不一致（签收2、流水qty=1）',
      mutate: s => {
        const m = s.inventory.longxu.movements.find(x => x.kind === 'supply_receipt' && x.orderId === po1.id && x.productId === 'broth-base');
        m.qty = 1;
      },
    },
    {
      name: '补发签收缺少对应补发库存流水',
      mutate: s => {
        s.inventory.wanxiu.movements = s.inventory.wanxiu.movements.filter(
          x => !(x.kind === 'supply_reship_receipt' && x.orderId === po2.id && x.productId === 'rice-pho')
        );
      },
    },
  ];

  for (let i = 0; i < rejectCases.length; i++) {
    const tc = rejectCases[i];
    const broken = structuredClone(baseState);
    tc.mutate(broken);

    const audit = auditJsonSourceState(broken, { now: clock });
    assert.equal(audit.ok, false, `用例「${tc.name}」必须被源审计检出`);
    assert.ok(
      audit.anomalies.some(a => a.category === ANOMALY_CATEGORIES.RECEIPT_INCONSISTENCY),
      `用例「${tc.name}」应归类为 receipt_inconsistency，实际: ${JSON.stringify(audit.anomalies)}`
    );

    const badJson = join(dir, `p103-bad-${i}.json`);
    const badDb = join(dir, `p103-bad-${i}.sqlite`);
    writeFileSync(badJson, JSON.stringify(broken, null, 2));
    assert.throws(
      () => importJsonToSqlite({ source: badJson, dbPath: badDb, now: clock }),
      err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_ANOMALIES',
      `用例「${tc.name}」必须拒绝导入`
    );
    assert.equal(existsSync(badDb), false);
  }

  // SQLite-side tampering after valid import: tamper inventory_batches.initial_qty or inventory_movements.qty_delta
  const goodJson = join(dir, 'good.json');
  const goodDb = join(dir, 'good.sqlite');
  writeFileSync(goodJson, JSON.stringify(baseState, null, 2));
  assert.equal(importJsonToSqlite({ source: goodJson, dbPath: goodDb, now: clock }).ok, true);

  // Tamper SQLite inventory_movements.qty_delta by 1g on rice-pho receipt
  const db = openDatabase({ path: goodDb });
  try {
    db.run(
      `UPDATE inventory_movements
          SET qty_delta = qty_delta + 1
        WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho' AND movement_type = 'purchase_receipt'`
    );
  } finally {
    db.close();
  }
  const recAfterMovTamper = reconcileJsonAndSqlite(baseState, goodDb, { now: clock });
  assert.equal(recAfterMovTamper.ok, false, 'SQLite 入库流水克数被篡改1g必须勾稽失败');
  assert.equal(recAfterMovTamper.checks.receiptUniqueness.ok, false);
});

test('PR18 P1-04 备份恢复项目库真实性校验：非浔味库/schemaVersion=0/错误或未知迁移/缺核心表/跨环境/TOCTOU均拒绝且原库不变', t => {
  const dir = makeTempDir('xunwei-p104-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  const targetDbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: targetDbPath, now: clock }).ok, true);
  const validBackup = runSqliteBackup({ source: targetDbPath, backupDir, now: clock });
  const targetHashBefore = sha256File(targetDbPath);

  const assertRestoreRejectedUntouched = (candidatePath, expectedMsgRe, label, extraOpts = {}) => {
    assert.throws(
      () => runSqliteRestore({ from: candidatePath, target: targetDbPath, backupDir, now: clock, ...extraOpts }),
      expectedMsgRe,
      `场景「${label}」应拒绝恢复`
    );
    assert.equal(sha256File(targetDbPath), targetHashBefore, `场景「${label}」拒绝后原目标库字节必须完全未变`);
    assert.equal(reconcileJsonAndSqlite(state, targetDbPath, { now: clock }).ok, true);
  };

  // 1) 普通 SQLite 数据库（无 schema_migrations，schemaVersion=0）
  {
    const rawPlain = join(dir, 'plain.sqlite');
    const rawDb = new DatabaseSync(rawPlain);
    rawDb.exec("CREATE TABLE foo (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO foo VALUES (1, 'hello');");
    rawDb.close();
    const signed = makeSignedSqliteCopy(rawPlain, backupDir, 'plain');
    assert.throws(() => verifySqliteBackup(signed), /schema_migrations/);
    assertRestoreRejectedUntouched(signed, /schema_migrations/, '普通SQLite库');
  }

  // 2) 空 schema_migrations（schemaVersion=0）
  {
    const rawEmptyMig = join(dir, 'empty-mig.sqlite');
    const rawDb = new DatabaseSync(rawEmptyMig);
    rawDb.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, filename TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);');
    rawDb.close();
    const signed = makeSignedSqliteCopy(rawEmptyMig, backupDir, 'empty-mig');
    assertRestoreRejectedUntouched(signed, /schemaVersion=0|为空/, '空迁移表');
  }

  // Helper to clone valid backup and mutate SQLite directly before re-signing
  const cloneAndMutateBackup = (name, mutator) => {
    const tmp = join(dir, `${name}.sqlite`);
    writeFileSync(tmp, readFileSync(validBackup.backupPath));
    const db = new DatabaseSync(tmp);
    try {
      db.exec('PRAGMA foreign_keys = OFF;');
      mutator(db);
    } finally {
      db.close();
    }
    return makeSignedSqliteCopy(tmp, backupDir, name);
  };

  // 3) 未知未来迁移版本（version=11）
  {
    const signed = cloneAndMutateBackup('unknown-ver', db => {
      db.prepare('INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        11,
        '011_future_unknown.sql',
        'a'.repeat(64),
        '2026-12-28T00:00:00.000Z'
      );
    });
    assertRestoreRejectedUntouched(signed, /未知迁移版本/, '未知迁移版本');
  }

  // 4) 迁移版本不连续（删除 version=2）
  {
    const signed = cloneAndMutateBackup('gap-ver', db => {
      db.exec('DELETE FROM schema_migrations WHERE version = 2;');
    });
    assertRestoreRejectedUntouched(signed, /不连续/, '迁移版本缺号');
  }

  // 5) 迁移文件名不匹配
  {
    const signed = cloneAndMutateBackup('bad-filename', db => {
      db.exec("UPDATE schema_migrations SET filename = '001_tampered.sql' WHERE version = 1;");
    });
    assertRestoreRejectedUntouched(signed, /文件名不匹配/, '迁移文件名不匹配');
  }

  // 6) 迁移 checksum 校验失败
  {
    const signed = cloneAndMutateBackup('bad-checksum', db => {
      db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 1').run('f'.repeat(64));
    });
    assertRestoreRejectedUntouched(signed, /checksum 校验失败/, '迁移checksum篡改');
  }

  // 7) 缺少核心表（DROP TABLE audit_logs）
  {
    const signed = cloneAndMutateBackup('missing-core-table', db => {
      db.exec('DROP TABLE audit_logs;');
    });
    assertRestoreRejectedUntouched(signed, /缺少.*核心表/, '缺少核心表');
  }

  // 8) 组织标识被篡改（非浔味 org code）
  {
    const signed = cloneAndMutateBackup('bad-org-code', db => {
      db.exec("UPDATE organizations SET code = 'other-brand-hq' WHERE id = 'org-xunwei';");
    });
    assertRestoreRejectedUntouched(signed, /组织代码不匹配/, '非浔味组织标识');
  }

  // 9) 另一环境的合法浔味库（不同 storageId）拒绝跨环境恢复
  {
    const otherDir = join(dir, 'other-env');
    mkdirSync(otherDir, { recursive: true });
    const otherDbPath = join(otherDir, 'other.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: otherDbPath, now: clock }).ok, true);
    const otherBak = runSqliteBackup({ source: otherDbPath, backupDir, now: clock });
    assertRestoreRejectedUntouched(otherBak.backupPath, /存储身份|不匹配/, '跨环境storageId不匹配');
  }

  // 10) 同 storageId 但 boundSqlitePath 归属不同目标路径 -> 拒绝错位恢复
  {
    const signed = cloneAndMutateBackup('wrong-target-path', db => {
      const row = db.prepare("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'").get();
      const meta = JSON.parse(row.metadata_json);
      meta.boundSqlitePath = join(dir, 'different-target.sqlite');
      db.prepare("UPDATE organizations SET metadata_json = ? WHERE id = 'org-xunwei'").run(JSON.stringify(meta));
    });
    assertRestoreRejectedUntouched(signed, /绑定的目标数据库路径|错位恢复/, '目标路径归属不匹配');
  }

  // 11) 预检与拷贝之间源备份文件被替换（TOCTOU）-> 替换前拦截且原目标库不变
  {
    const swappedPath = join(backupDir, `pilot-20261229-100001-000-00-sha256-${validBackup.sha256}.sqlite`);
    writeFileSync(swappedPath, readFileSync(validBackup.backupPath));
    assertRestoreRejectedUntouched(
      swappedPath,
      /校验与拷贝之间发生变更/,
      '待恢复文件TOCTOU替换',
      {
        _beforeStageCopy: ({ fromPath }) => {
          const buf = Buffer.from(readFileSync(fromPath));
          buf[buf.length - 1] ^= 0xff;
          writeFileSync(fromPath, buf);
        },
      }
    );
  }
});

test('PR18 P1-05 并发导入与服务写入互斥、获锁后重读目标状态、源端停写与多进程竞态回归', async t => {
  const dir = makeTempDir('xunwei-p105-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const srcDir = join(dir, 'json-dir');
  const dstDir = join(dir, 'sqlite-dir');
  mkdirSync(srcDir, { recursive: true });
  mkdirSync(dstDir, { recursive: true });

  const jsonPath = join(srcDir, 'demo.json');
  const dbPath = join(dstDir, 'pilot.sqlite');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 1) 源端 JSON 服务正在运行（即使目标 SQLite 在不同目录）-> 必须因源端停写锁冲突拒绝导入！
  const jsonSrv = createDemoServer({
    db: jsonPath,
    storageBackend: 'json',
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (jsonSrv.listening) jsonSrv.close(() => r()); else r(); }));
  await new Promise(resolveListen => jsonSrv.listen(0, '127.0.0.1', resolveListen));

  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath, now: clock }),
    /检测到服务或其他任务正在使用数据目录/
  );
  assert.equal(existsSync(dbPath), false, '源端服务未停写时不得创建目标库');
  await new Promise(r => jsonSrv.close(r));

  // 2) 源快照期望摘要不匹配 / 封存快照文件名内嵌 SHA-256 不匹配 -> 拒绝导入
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath, expectedSourceSha256: '0'.repeat(64), now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_SHA256_MISMATCH'
  );
  const badSealed = join(srcDir, `demo-20261228-110500-000-00-sha256-${'1'.repeat(64)}.json`);
  writeFileSync(badSealed, readFileSync(jsonPath));
  assert.throws(
    () => importJsonToSqlite({ source: badSealed, dbPath, now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_SHA256_MISMATCH'
  );

  // 3) 导入中途源 JSON 被外部篡改 -> 中止原子替换，不创建/破坏目标库
  assert.throws(
    () => importJsonToSqlite({
      source: jsonPath,
      dbPath,
      now: clock,
      _beforeAtomicReplace: () => {
        const mutated = structuredClone(state);
        mutated.banner.title = '中途篡改的横幅';
        writeFileSync(jsonPath, JSON.stringify(mutated, null, 2));
      },
    }),
    err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_MODIFIED_DURING_IMPORT'
  );
  assert.equal(existsSync(dbPath), false, '源快照中途变更时不得落盘替换目标库');
  // Restore clean source JSON
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 4) 多进程竞态测试 A：真实子进程运行 SQLite 服务并写入业务订单，并发另一子进程尝试导入 -> 严格互斥，服务写入不受损
  const raceDbPath = join(dstDir, 'race-srv.sqlite');
  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: raceDbPath, now: clock }).ok, true);

  const serverScript = `
    import { createDemoServer } from ${JSON.stringify(join(root, 'server/index.mjs'))};
    const clock = new Date(${JSON.stringify(clock.toISOString())});
    const srv = createDemoServer({
      db: ${JSON.stringify(jsonPath)},
      sqlitePath: ${JSON.stringify(raceDbPath)},
      storageBackend: 'sqlite',
      env: { ...process.env, DEMO_MODE: '1' },
      now: () => clock,
    });
    srv.listen(0, '127.0.0.1', () => {
      process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n');
    });
    process.on('SIGTERM', () => srv.close(() => process.exit(0)));
  `;
  const srvChild = spawn(process.execPath, ['--input-type=module', '-e', serverScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...TEST_DEMO_ENV },
  });
  t.after(() => { try { srvChild.kill('SIGTERM'); } catch { /* ignore */ } });

  const srvPort = await new Promise((resolvePort, rejectPort) => {
    let buf = '';
    srvChild.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const line = buf.split('\n')[0];
      if (line.includes('port')) {
        resolvePort(JSON.parse(line).port);
      }
    });
    srvChild.on('exit', code => rejectPort(new Error(`server child exited early: ${code}`)));
  });

  // Spawn concurrent import child while server is running and actively receiving writes
  const importChild = spawn(
    process.execPath,
    [join(root, 'scripts/db-import-json.mjs'), '--source', jsonPath, '--db', raceDbPath, '--force', '--allow-overwrite-business-data', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const [orderRes, importOutcome] = await Promise.all([
    fetch(`http://127.0.0.1:${srvPort}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        storeId: 'longxu',
        clientId: 'mp-cli-01',
        requestId: 'mp-req-0001',
        items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      }),
    }),
    new Promise(resolveExit => {
      let out = '';
      importChild.stdout.on('data', c => { out += c.toString('utf8'); });
      importChild.on('close', code => resolveExit({ code, out }));
    }),
  ]);

  assert.equal(orderRes.status, 200, '存活服务正常写入订单应成功');
  assert.notEqual(importOutcome.code, 0, '服务运行期间并发导入必须被锁拒绝');
  assert.match(importOutcome.out, /检测到服务或其他任务正在使用数据目录/);

  srvChild.kill('SIGTERM');
  await new Promise(r => srvChild.on('close', r));

  // Verify the live order is intact and businessWriteCount >= 1
  const afterSrv = inspectImportTarget(raceDbPath, { sourcePath: jsonPath });
  assert.ok(afterSrv.businessWriteCount >= 1);
  assert.equal(afterSrv.counts.orders, state.orders.length + 1);

  // 5) 多进程竞态测试 B：两个真实子进程同时并发将不同源 JSON 导入同一空目标库（无 --force）
  //    获锁后重读目标状态 -> 严格只有一个导入成功，另一个因锁冲突或 ERR_TARGET_NOT_EMPTY 失败，库内数据与胜出源100%一致！
  const raceImportDir = join(dir, 'race-import');
  mkdirSync(raceImportDir, { recursive: true });
  const srcA = join(raceImportDir, 'src-a.json');
  const srcB = join(raceImportDir, 'src-b.json');
  const sharedDb = join(raceImportDir, 'shared.sqlite');

  const stateA = seedState(clock, catalog);
  updateBanner(stateA, { kicker: 'A', title: '进程A数据', subtitle: 'A', cta: 'A', active: true });
  const stateB = seedState(clock, catalog);
  updateBanner(stateB, { kicker: 'B', title: '进程B数据', subtitle: 'B', cta: 'B', active: true });
  writeFileSync(srcA, JSON.stringify(stateA, null, 2));
  writeFileSync(srcB, JSON.stringify(stateB, null, 2));

  const spawnImport = srcFile => new Promise(resolveExit => {
    const child = spawn(
      process.execPath,
      [join(root, 'scripts/db-import-json.mjs'), '--source', srcFile, '--db', sharedDb, '--json'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    child.stdout.on('data', c => { out += c.toString('utf8'); });
    child.on('close', code => resolveExit({ code, out, srcFile }));
  });

  const [resA, resB] = await Promise.all([spawnImport(srcA), spawnImport(srcB)]);
  const succeeded = [resA, resB].filter(r => r.code === 0);
  const failed = [resA, resB].filter(r => r.code !== 0);
  assert.equal(succeeded.length, 1, `双进程并发异源导入应严格仅 1 个成功，实际: A=${resA.code}, B=${resB.code}`);
  assert.equal(failed.length, 1);

  const winnerState = succeeded[0].srcFile === srcA ? stateA : stateB;
  const verifyWinner = reconcileJsonAndSqlite(winnerState, sharedDb, { now: clock });
  assert.equal(verifyWinner.ok, true, '胜出进程写入的目标库必须与胜出源 100% 勾稽一致');

  // 6) 已切流源 JSON（已绑定到 race-srv.sqlite 且 cutoverLocked=true）禁止直接导入异库
  assert.throws(
    () => importJsonToSqlite({ source: jsonPath, dbPath: join(dir, 'other-target.sqlite'), now: clock }),
    err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_CUTOVER_LOCKED',
    '已切流源 JSON 直接导入异库时必须拒绝'
  );

  // 7) 显式验证「获锁后重读目标状态」：调用前目标不存在，但在获锁回调阶段目标已变为已业务写入库 -> 必须拒绝覆盖！
  const lateTargetDb = join(dir, 'late-target.sqlite');
  assert.equal(existsSync(lateTargetDb), false);
  assert.throws(
    () => importJsonToSqlite({
      source: srcA,
      dbPath: lateTargetDb,
      now: clock,
      onLockAcquired: () => {
        // 模拟获锁前瞬间另一进程已完成初始化并写入业务计数
        const db = openDatabase({ path: lateTargetDb });
        try {
          runMigrations(db, { now: () => clock });
          db.run(
            `INSERT INTO organizations (id, code, name, org_type, status, metadata_json, created_at, updated_at)
             VALUES ('org-xunwei', 'xunwei-hq', '河粉工厂连锁总部', 'headquarters', 'active', ?, ?, ?)`,
            [JSON.stringify({ businessWriteCount: 1, cutoverLocked: true, storageId: 'late-env-id' }), clock.toISOString(), clock.toISOString()]
          );
        } finally {
          db.close();
        }
      },
    }),
    err => err instanceof JsonImportError && err.code === 'ERR_TARGET_HAS_BUSINESS_WRITES',
    '获锁后重读到目标库已有业务写入时必须拒绝按锁前空库模式覆盖'
  );
});

test('PR18 P1-06 历史恢复与危险重导不解除切流保护 + 不同目录双清单同步一致性 + 恢复前指纹与审计留存', async t => {
  const dir = makeTempDir('xunwei-p106-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonDir = join(dir, 'legacy-json');
  const sqlDir = join(dir, 'prod-sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqlDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const jsonPath = join(jsonDir, 'demo.json');
  const sqlitePath = join(sqlDir, 'pilot.sqlite');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // 1) Import baseline & take historical backup (businessWriteCount = 0)
  const imp = importJsonToSqlite({ source: jsonPath, dbPath: sqlitePath, now: clock });
  assert.equal(imp.ok, true);
  const historicalBak = runSqliteBackup({ source: sqlitePath, backupDir, now: clock });
  assert.equal(historicalBak.businessWriteCount, 0);

  // 2) Start SQLite server spanning TWO DIFFERENT directories (jsonDir vs sqlDir) & perform real business write!
  const srv = createDemoServer({
    db: jsonPath,
    sqlitePath,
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
      clientId: 'cutover-cli-01',
      requestId: 'cutover-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }),
  });
  assert.equal(orderRes.status, 200);
  await new Promise(r => srv.close(r));

  const jsonManifestPath = deriveStorageStatePath(jsonPath);
  const sqlManifestPath = deriveStorageStatePath(sqlitePath);
  assert.notEqual(jsonManifestPath, sqlManifestPath, '必须验证不同目录双清单');
  const preJsonManifest = readStorageManifest(jsonManifestPath);
  const preSqlManifest = readStorageManifest(sqlManifestPath);
  assert.equal(preJsonManifest.cutoverLocked, true);
  assert.equal(preSqlManifest.cutoverLocked, true);
  assert.ok(preSqlManifest.businessWriteCount >= 1);
  const preWriteId = preSqlManifest.lastBusinessWriteId;
  const preWriteCount = preSqlManifest.businessWriteCount;

  // 3) Historical point-in-time restore with syncManifest=true!
  const restoreRes = runSqliteRestore({
    from: historicalBak.backupPath,
    target: sqlitePath,
    backupDir,
    syncManifest: true,
    now: new Date(clock.getTime() + 5000),
  });
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.manifestSynced, true);
  assert.equal(restoreRes.cutoverLocked, true, '历史恢复绝不得解除切流保护');
  assert.equal(restoreRes.businessWriteCount, 0);
  assert.equal(restoreRes.syncedManifestPaths.length, 2, 'JSON/SQLite 不同目录双清单必须全部同步');
  assert.ok(restoreRes.syncedManifestPaths.includes(jsonManifestPath));
  assert.ok(restoreRes.syncedManifestPaths.includes(sqlManifestPath));
  assert.equal(restoreRes.previousFingerprint.businessWriteCount, preWriteCount);
  assert.equal(restoreRes.previousFingerprint.lastBusinessWriteId, preWriteId);
  assert.equal(restoreRes.previousFingerprint.cutoverLocked, true);

  // Check both manifests match 100% and keep cutoverLocked=true + previousFingerprint + recoveryId
  const postJsonManifest = readStorageManifest(jsonManifestPath);
  const postSqlManifest = readStorageManifest(sqlManifestPath);
  assert.equal(postJsonManifest.cutoverLocked, true);
  assert.equal(postSqlManifest.cutoverLocked, true);
  assert.equal(postJsonManifest.businessWriteCount, 0);
  assert.equal(postSqlManifest.businessWriteCount, 0);
  assert.equal(postJsonManifest.storageId, postSqlManifest.storageId);
  assert.equal(postJsonManifest.lastRecovery?.recoveryId, restoreRes.recoveryRecord.recoveryId);
  assert.equal(postSqlManifest.lastRecovery?.recoveryId, restoreRes.recoveryRecord.recoveryId);
  assert.equal(postJsonManifest.lastRecovery?.previousFingerprint?.businessWriteCount, preWriteCount);

  // Check audit_logs in restored DB contains db.restore.sqlite record
  const roRestored = openReadOnlyDatabase({ path: sqlitePath });
  try {
    const restoreAudits = roRestored.all("SELECT * FROM audit_logs WHERE action = 'db.restore.sqlite'");
    assert.equal(restoreAudits.length, 1, '恢复后库内应留存 db.restore.sqlite 审计记录');
    const detail = JSON.parse(restoreAudits[0].detail_json);
    assert.equal(detail.recoveryId, restoreRes.recoveryRecord.recoveryId);
    assert.equal(detail.previousFingerprint.businessWriteCount, preWriteCount);
    assert.equal(detail.cutoverLockedAfter, true);
  } finally {
    roRestored.close();
  }

  // 4) CRITICAL ACCEPTANCE: JSON mode MUST STILL BE FORBIDDEN after historical restore!
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN',
    '已业务写入环境历史恢复后必须继续禁止 JSON 写入'
  );
  const gateAfterRestore = inspectRollbackGate(sqlitePath);
  assert.equal(gateAfterRestore.locked, true);
  assert.equal(gateAfterRestore.rollbackAllowed, false);

  // 5) SQLite mode CAN start cleanly on the authorized restored historical point!
  const srvAfterRestore = createDemoServer({
    db: jsonPath,
    sqlitePath,
    storageBackend: 'sqlite',
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srvAfterRestore.listening) srvAfterRestore.close(() => r()); else r(); }));
  await new Promise(resolveListen => srvAfterRestore.listen(0, '127.0.0.1', resolveListen));
  // Verify live SQLite still accepts new writes cleanly
  const orderAfterRestore = await fetch(`http://127.0.0.1:${srvAfterRestore.address().port}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      storeId: 'longxu',
      clientId: 'post-restore-cli-01',
      requestId: 'post-restore-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }),
  });
  assert.equal(orderAfterRestore.status, 200);
  await new Promise(r => srvAfterRestore.close(r));

  // 6) Danger overwrite (--force --allow-overwrite-business-data) ALSO preserves cutoverLocked=true & syncs dual manifests!
  const dangerRes = importJsonToSqlite({
    source: jsonPath,
    dbPath: sqlitePath,
    force: true,
    allowOverwriteBusinessData: true,
    backupDir,
    now: new Date(clock.getTime() + 10000),
  });
  assert.equal(dangerRes.ok, true);
  assert.equal(dangerRes.action, 'overwritten_business_data');
  assert.equal(dangerRes.cutoverLocked, true, '危险重导绝不得解除切流保护');
  assert.equal(dangerRes.syncedManifestPaths.length, 2, '危险重导必须同步双目录清单');
  assert.ok(dangerRes.previousFingerprint && dangerRes.previousFingerprint.businessWriteCount >= 1);

  const afterDangerJsonM = readStorageManifest(jsonManifestPath);
  const afterDangerSqlM = readStorageManifest(sqlManifestPath);
  assert.equal(afterDangerJsonM.cutoverLocked, true);
  assert.equal(afterDangerSqlM.cutoverLocked, true);
  assert.equal(afterDangerJsonM.lastRecovery?.recoveryId, dangerRes.recoveryRecord.recoveryId);
  assert.equal(afterDangerSqlM.lastRecovery?.recoveryId, dangerRes.recoveryRecord.recoveryId);

  // JSON writes STILL forbidden after danger overwrite!
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN',
    '危险重导后必须继续禁止 JSON 写入'
  );
  // SQLite starts cleanly!
  const srvAfterDanger = createDemoServer({
    db: jsonPath,
    sqlitePath,
    storageBackend: 'sqlite',
    now: () => clock,
  });
  t.after(() => new Promise(r => { if (srvAfterDanger.listening) srvAfterDanger.close(() => r()); else r(); }));
  await new Promise(resolveListen => srvAfterDanger.listen(0, '127.0.0.1', resolveListen));
  await new Promise(r => srvAfterDanger.close(r));
});

test('PR18 P2-01 备份持久化失败处理：区分平台不支持与真实I/O故障，持久化失败不得报成功、不得轮转删旧备份', t => {
  const dir = makeTempDir('xunwei-p201-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clock = new Date('2026-12-28T06:00:00Z');
  const demoState = seedState(clock, catalog);
  const jsonPath = join(dir, 'demo.json');
  const dbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  writeFileSync(jsonPath, JSON.stringify(demoState, null, 2));
  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath, now: clock }).ok, true);

  // Create 2 valid existing backups first
  const bak1 = runSqliteBackup({ source: dbPath, backupDir, keep: 5, now: new Date(clock.getTime() + 1000) });
  const bak2 = runSqliteBackup({ source: dbPath, backupDir, keep: 5, now: new Date(clock.getTime() + 2000) });
  assert.equal(existsSync(bak1.backupPath), true);
  assert.equal(existsSync(bak2.backupPath), true);
  const beforeFiles = readdirSync(backupDir).filter(f => f.endsWith('.sqlite')).sort();
  assert.equal(beforeFiles.length, 2);

  // 1) Real I/O error (EIO) on staging/file fsync -> MUST fail with ERR_BACKUP_DURABILITY_FAILED & NOT rotate old backups!
  const eioFileFsOps = {
    openSync,
    closeSync,
    fsyncSync: () => {
      const err = new Error('simulated disk EIO');
      err.code = 'EIO';
      throw err;
    },
  };
  assert.throws(
    () => runSqliteBackup({
      source: dbPath,
      backupDir,
      keep: 1,
      now: new Date(clock.getTime() + 3000),
      _fsOps: eioFileFsOps,
    }),
    err => err.code === 'ERR_BACKUP_DURABILITY_FAILED' && err.fsErrorCode === 'EIO'
  );
  assert.deepEqual(
    readdirSync(backupDir).filter(f => f.endsWith('.sqlite')).sort(),
    beforeFiles,
    '文件 fsync 真实 EIO 故障时不得轮转删旧备份且不得残留不可靠新备份'
  );

  // 2) Real I/O error (ENOSPC) on directory fsync (after file fsync succeeded) -> MUST fail, remove new backup, & NOT rotate old backups!
  let syncCalls = 0;
  const enospcDirFsOps = {
    openSync,
    closeSync,
    fsyncSync: fd => {
      syncCalls += 1;
      // 1st call: staging file, 2nd call: linked final file, 3rd call: targetDir!
      if (syncCalls === 3) {
        const err = new Error('simulated ENOSPC on dir fsync');
        err.code = 'ENOSPC';
        throw err;
      }
      return fsyncSync(fd);
    },
  };
  assert.throws(
    () => runSqliteBackup({
      source: dbPath,
      backupDir,
      keep: 1,
      now: new Date(clock.getTime() + 4000),
      _fsOps: enospcDirFsOps,
    }),
    err => err.code === 'ERR_BACKUP_DURABILITY_FAILED' && err.fsErrorCode === 'ENOSPC'
  );
  assert.deepEqual(
    readdirSync(backupDir).filter(f => f.endsWith('.sqlite')).sort(),
    beforeFiles,
    '目录 fsync 真实 ENOSPC 故障时不得报成功、不得残留新备份且不得轮转删旧备份'
  );

  // 3) Platform-unsupported ENOTSUP on directory fsync -> tolerated with warning, backup succeeds!
  let unsupCalls = 0;
  const unsupportedDirFsOps = {
    openSync,
    closeSync,
    fsyncSync: fd => {
      unsupCalls += 1;
      // 3rd call is targetDir fsync (and 4th after rotation)
      if (unsupCalls >= 3) {
        const err = new Error('operation not supported on filesystem');
        err.code = 'ENOTSUP';
        throw err;
      }
      return fsyncSync(fd);
    },
  };
  const okBak = runSqliteBackup({
    source: dbPath,
    backupDir,
    keep: 2,
    now: new Date(clock.getTime() + 5000),
    _fsOps: unsupportedDirFsOps,
  });
  assert.equal(okBak.ok, true);
  assert.equal(okBak.durabilityVerified, false);
  assert.equal(okBak.keptCount, 2);
  assert.ok(okBak.durabilityWarnings.some(w => w.includes('ENOTSUP')));

  // 4) Post-rotation dir fsync EIO MUST NOT delete the newly verified backup!
  let postRotCalls = 0;
  const postRotEioFsOps = {
    openSync,
    closeSync,
    fsyncSync: fd => {
      postRotCalls += 1;
      // 1: staging file, 2: linked final file, 3: targetDir after link, 4: targetDir after rotation!
      if (postRotCalls === 4) {
        const err = new Error('simulated post-rotation dir EIO');
        err.code = 'EIO';
        throw err;
      }
      return fsyncSync(fd);
    },
  };
  const beforePostRot = new Set(readdirSync(backupDir).filter(f => f.endsWith('.sqlite')));
  assert.throws(
    () => runSqliteBackup({
      source: dbPath,
      backupDir,
      keep: 1,
      now: new Date(clock.getTime() + 6000),
      _fsOps: postRotEioFsOps,
    }),
    err => err.code === 'ERR_BACKUP_DURABILITY_FAILED' && err.fsErrorCode === 'EIO'
  );
  const afterPostRot = readdirSync(backupDir).filter(f => f.endsWith('.sqlite'));
  assert.ok(
    afterPostRot.some(f => !beforePostRot.has(f)),
    '轮转后目录 fsync 失败绝不得误删刚刚已通过持久化与回读校验的新备份'
  );
});

test('PR18 深度边界加固回归：P1-01/02/03/04/05/06 绕过路径封堵与跨目录灾备双清单补齐', async t => {
  const dir = makeTempDir('xunwei-pr18-deep-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock, po1, o3 } = buildRichStateWithHoldsAndReceipts();
  const wanxiuOtherOrder = state.orders.find(o => o.storeId === 'wanxiu' && o.status === 'refunded');
  const jsonPath = join(dir, 'base.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // P1-01: falsy verify values (0 / null) must also be rejected on formal import
  for (const badVerify of [0, null, '']) {
    assert.throws(
      () => importJsonToSqlite({ source: jsonPath, dbPath: join(dir, 'falsy-verify.sqlite'), verify: badVerify, now: clock }),
      err => err instanceof JsonImportError && err.code === 'ERR_IMPORT_VERIFY_MANDATORY'
    );
  }

  // P1-02: supply reserved/available 1-unit drift + non-.000 ISO timestamp equal to clock + cross-store reservation ownership
  {
    const dbPath = join(dir, 'p102-extra.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath, now: clock }).ok, true);

    // Supply (broth-base) reserved_qty + 1, available_qty - 1
    const db1 = openDatabase({ path: dbPath });
    try {
      db1.run(
        `UPDATE inventory_balances
            SET reserved_qty = reserved_qty + 1,
                available_qty = available_qty - 1
          WHERE store_id = 'longxu' AND ingredient_id = 'broth-base'`
      );
    } finally {
      db1.close();
    }
    const recSup = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(recSup.ok, false, '采购物料余额预占量差1单位必须勾稽失败');
    assert.equal(recSup.checks.inventoryThreeWay.ok, false);

    // Revert supply & test ISO timestamp without milliseconds equal to clock ('2026-12-28T03:05:00Z' vs '2026-12-28T03:05:00.000Z')
    const db2 = openDatabase({ path: dbPath });
    try {
      db2.run(
        `UPDATE inventory_balances
            SET reserved_qty = 0,
                available_qty = on_hand_qty
          WHERE store_id = 'longxu' AND ingredient_id = 'broth-base'`
      );
      db2.run(
        `UPDATE inventory_reservations
            SET expires_at = ?
          WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [clock.toISOString().replace('.000Z', 'Z'), o3.id]
      );
    } finally {
      db2.close();
    }
    const recIso = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(recIso.ok, false, '无毫秒ISO时间戳等于clock的active预占必须判为超时失效');
    assert.ok(recIso.checks.inventoryThreeWay.reservationViolations.some(v => v.kind === 'stale_active_reservation'));

    // Cross-store reservation ownership tamper (longxu reservation pointing to wanxiu order)
    const db3 = openDatabase({ path: dbPath });
    try {
      db3.exec('PRAGMA foreign_keys = OFF;');
      db3.run(
        `UPDATE inventory_reservations
            SET expires_at = ?, order_id = ?
          WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [new Date(clock.getTime() + 60_000).toISOString(), wanxiuOtherOrder.id, o3.id]
      );
    } finally {
      db3.close();
    }
    const recCross = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(recCross.ok, false, '跨店单据归属的预占记录必须勾稽失败');
    assert.ok(recCross.checks.inventoryThreeWay.reservationViolations.some(v => v.kind === 'reservation_order_store_mismatch'));
  }

  // P1-03: custom caseGrams unit conversion + acceptedQty=0 full shortage + SQLite batch initial_qty tamper + invalid receiptStage + stray inv.receipts flag
  {
    const customCat = structuredClone(catalog);
    customCat.inventory.rice.caseGrams = 5000;
    const customState = emptyState(customCat);
    const ts = new Date('2026-12-27T04:00:00Z');
    const cPo = placeSupplyOrder(customState, 'longxu', { requestId: 'custom-po-1', items: [{ productId: 'rice-pho', qty: 2 }] }, ts, customCat);
    supplyApproval(customState, cPo.id, { action: 'approve', reason: 'ok' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyPayment(customState, 'longxu', cPo.id, { action: 'wallet' }, ts, customCat);
    supplyDispatch(customState, cPo.id, { action: 'pack' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyDispatch(customState, cPo.id, { action: 'dispatch' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyDispatch(customState, cPo.id, { action: 'arrive', nodeId: cPo.nodes[1].id }, ts, customCat, 'logistics/demo');
    supplyDispatch(customState, cPo.id, { action: 'deliver' }, ts, customCat, 'logistics/demo');
    const cRec = supplyReceipt(customState, 'longxu', cPo.id, { items: [{ productId: 'rice-pho', acceptedQty: 2 }], note: 'ok' }, ts, customCat, 'store/longxu');
    acceptProcurementStock(customState, cRec.order, cRec.accepted, ts, customCat, { receiptKey: cRec.receiptKey, receiptStage: 'initial' });

    // Full shortage (acceptedQty = 0) PO: valid with zero batches/movements
    const zeroPo = placeSupplyOrder(customState, 'wanxiu', { requestId: 'custom-po-zero', items: [{ productId: 'rice-pho', qty: 2 }] }, ts, customCat);
    supplyApproval(customState, zeroPo.id, { action: 'approve', reason: 'ok' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyPayment(customState, 'wanxiu', zeroPo.id, { action: 'wallet' }, ts, customCat);
    supplyDispatch(customState, zeroPo.id, { action: 'pack' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyDispatch(customState, zeroPo.id, { action: 'dispatch' }, ts, customCat, 'hq/fixture-hq-actor');
    supplyDispatch(customState, zeroPo.id, { action: 'arrive', nodeId: zeroPo.nodes[1].id }, ts, customCat, 'logistics/demo');
    supplyDispatch(customState, zeroPo.id, { action: 'deliver' }, ts, customCat, 'logistics/demo');
    const zeroRec = supplyReceipt(customState, 'wanxiu', zeroPo.id, { items: [{ productId: 'rice-pho', acceptedQty: 0 }], issueType: 'shortage', note: '全额未到' }, ts, customCat, 'store/wanxiu');
    acceptProcurementStock(customState, zeroRec.order, zeroRec.accepted, ts, customCat, { receiptKey: zeroRec.receiptKey, receiptStage: 'initial' });

    const customJson = join(dir, 'custom-cat.json');
    const customDb = join(dir, 'custom-cat.sqlite');
    writeFileSync(customJson, JSON.stringify(customState, null, 2));
    const cImp = importJsonToSqlite({ source: customJson, dbPath: customDb, catalog: customCat, now: clock });
    assert.equal(cImp.ok, true, '自定义 caseGrams=5000 与全额少收(acceptedQty=0)应正常通过导入与勾稽');

    // Wrong caseGrams (using default 10000 catalog against 5000g/case movement) must be rejected!
    assert.equal(auditJsonSourceState(customState, { now: clock }).ok, false, '箱克换算与目录 caseGrams 不符必须拒绝');

    // Tamper SQLite inventory_batches.initial_qty after valid import -> reconcile fails!
    const dbBat = openDatabase({ path: customDb });
    try {
      dbBat.run("UPDATE inventory_batches SET initial_qty = initial_qty + 1 WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
    } finally {
      dbBat.close();
    }
    const recBatTamper = reconcileJsonAndSqlite(customState, customDb, { catalog: customCat, now: clock });
    assert.equal(recBatTamper.ok, false, 'SQLite 入库批次 initial_qty 被篡改必须勾稽失败');
    assert.equal(recBatTamper.checks.receiptUniqueness.ok, false);

    // Invalid batch.receiptStage & stray inventory.receipts flag without po.receipt
    const badStage = structuredClone(state);
    badStage.inventory.longxu.batches.find(b => b.orderId === po1.id).receiptStage = 'extra_stage';
    assert.ok(auditJsonSourceState(badStage, { now: clock }).anomalies.some(a => a.code === 'INVALID_BATCH_RECEIPT_STAGE'));

    const strayFlag = structuredClone(state);
    strayFlag.inventory.longxu.receipts[`${po1.id}:reship`] = true;
    assert.ok(auditJsonSourceState(strayFlag, { now: clock }).anomalies.some(a => a.code === 'INVENTORY_RECEIPT_FLAG_WITHOUT_PO_RECEIPT'));
  }

  // P1-04: forged partial migration DB (v1 + 36 dummy tables) & missing storageId DB rejected even on fresh target path!
  {
    const legitDb = join(dir, 'p104-legit.sqlite');
    const bakDir = join(dir, 'p104-baks');
    mkdirSync(bakDir, { recursive: true });
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: legitDb, now: clock }).ok, true);
    const legitBak = runSqliteBackup({ source: legitDb, backupDir: bakDir, now: clock });

    // (a) Partial schema_migrations (only version 1) while keeping all 37 tables intact -> MUST reject!
    const partialPath = join(dir, 'partial-v1.sqlite');
    writeFileSync(partialPath, readFileSync(legitBak.backupPath));
    const pDb = new DatabaseSync(partialPath);
    try {
      pDb.exec('DELETE FROM schema_migrations WHERE version > 1;');
    } finally {
      pDb.close();
    }
    const signedPartial = makeSignedSqliteCopy(partialPath, bakDir, 'partial-v1');
    assert.throws(() => verifySqliteBackup(signedPartial), /迁移版本不完整/);
    assert.throws(
      () => runSqliteRestore({ from: signedPartial, target: join(dir, 'fresh-partial.sqlite'), backupDir: bakDir, now: clock }),
      /迁移版本不完整/
    );
    assert.equal(existsSync(join(dir, 'fresh-partial.sqlite')), false);

    // (b) Missing storageId in organizations.metadata_json -> MUST reject even on brand-new target path!
    const noSidPath = join(dir, 'no-storage-id.sqlite');
    writeFileSync(noSidPath, readFileSync(legitBak.backupPath));
    const nsDb = new DatabaseSync(noSidPath);
    try {
      const row = nsDb.prepare("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'").get();
      const meta = JSON.parse(row.metadata_json);
      delete meta.storageId;
      nsDb.prepare("UPDATE organizations SET metadata_json = ? WHERE id = 'org-xunwei'").run(JSON.stringify(meta));
    } finally {
      nsDb.close();
    }
    const signedNoSid = makeSignedSqliteCopy(noSidPath, bakDir, 'no-sid');
    assert.throws(() => verifySqliteBackup(signedNoSid), /storageId/);
    assert.throws(
      () => runSqliteRestore({ from: signedNoSid, target: join(dir, 'fresh-nosid.sqlite'), backupDir: bakDir, now: clock }),
      /storageId/
    );
    assert.equal(existsSync(join(dir, 'fresh-nosid.sqlite')), false);
  }

  // P1-05: empty --expected-sha256= rejected in CLI & empty string rejected in API
  {
    assert.throws(() => parseDbImportArgs(['--source', jsonPath, '--db', join(dir, 'x.sqlite'), '--expected-sha256=']), /缺少摘要值/);
    assert.throws(
      () => importJsonToSqlite({ source: jsonPath, dbPath: join(dir, 'x.sqlite'), expectedSourceSha256: '', now: clock }),
      err => err instanceof JsonImportError && err.code === 'ERR_SOURCE_SHA256_MISMATCH'
    );
  }

  // P1-06: cross-dir disaster recovery when SQLite file AND SQLite manifest were both lost,
  //        plus JSON mode WITHOUT sqlitePath arg still blocked, plus non-zero historical restore (writes=1 from writes=2)
  {
    const drJsonDir = join(dir, 'dr-json');
    const drSqlDir = join(dir, 'dr-sql');
    const drBakDir = join(dir, 'dr-baks');
    mkdirSync(drJsonDir, { recursive: true });
    mkdirSync(drSqlDir, { recursive: true });
    mkdirSync(drBakDir, { recursive: true });

    const drJson = join(drJsonDir, 'demo.json');
    const drSql = join(drSqlDir, 'pilot.sqlite');
    writeFileSync(drJson, JSON.stringify(state, null, 2));
    assert.equal(importJsonToSqlite({ source: drJson, dbPath: drSql, now: clock }).ok, true);

    // Start SQLite server and do write #1
    const srv1 = createDemoServer({ db: drJson, sqlitePath: drSql, storageBackend: 'sqlite', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, now: () => clock });
    t.after(() => new Promise(r => { if (srv1.listening) srv1.close(() => r()); else r(); }));
    await new Promise(resolveListen => srv1.listen(0, '127.0.0.1', resolveListen));
    const r1 = await fetch(`http://127.0.0.1:${srv1.address().port}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        storeId: 'longxu',
        clientId: 'dr-cli-1',
        requestId: 'dr-req-1',
        items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      }),
    });
    assert.equal(r1.status, 200);
    await new Promise(r => srv1.close(r));

    // Take backup at businessWriteCount = 1
    const bakAt1 = runSqliteBackup({ source: drSql, backupDir: drBakDir, now: new Date(clock.getTime() + 1000) });
    assert.equal(bakAt1.businessWriteCount, 1);

    // Do write #2 -> businessWriteCount = 2
    const srv2 = createDemoServer({ db: drJson, sqlitePath: drSql, storageBackend: 'sqlite', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, now: () => new Date(clock.getTime() + 2000) });
    t.after(() => new Promise(r => { if (srv2.listening) srv2.close(() => r()); else r(); }));
    await new Promise(resolveListen => srv2.listen(0, '127.0.0.1', resolveListen));
    const r2 = await fetch(`http://127.0.0.1:${srv2.address().port}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        storeId: 'longxu',
        clientId: 'dr-cli-2',
        requestId: 'dr-req-2',
        items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      }),
    });
    assert.equal(r2.status, 200);
    await new Promise(r => srv2.close(r));

    // Simulate total loss of SQLite directory (both pilot.sqlite AND sqlDir/storage-state.json gone; only jsonDir/storage-state.json remains!)
    const drSqlManifest = deriveStorageStatePath(drSql);
    const drJsonManifest = deriveStorageStatePath(drJson);
    rmSync(drSql, { force: true });
    rmSync(`${drSql}-wal`, { force: true });
    rmSync(`${drSql}-shm`, { force: true });
    rmSync(drSqlManifest, { force: true });
    assert.equal(existsSync(drSqlManifest), false);
    assert.equal(existsSync(drJsonManifest), true);

    // Disaster recovery restore to bakAt1 (writes=1) with jsonPath + syncManifest=true
    const drRestore = runSqliteRestore({
      from: bakAt1.backupPath,
      target: drSql,
      jsonPath: drJson,
      backupDir: drBakDir,
      syncManifest: true,
      now: new Date(clock.getTime() + 3000),
    });
    assert.equal(drRestore.ok, true);
    assert.equal(drRestore.businessWriteCount, 1);
    assert.equal(drRestore.cutoverLocked, true);
    assert.equal(drRestore.syncedManifestPaths.length, 2, '灾备恢复必须自动补齐丢失的 SQLite 目录清单并同步 JSON 目录清单');
    assert.equal(existsSync(drSqlManifest), true);

    const mSql = readStorageManifest(drSqlManifest);
    const mJson = readStorageManifest(drJsonManifest);
    assert.equal(mSql.cutoverLocked, true);
    assert.equal(mJson.cutoverLocked, true);
    assert.equal(mSql.businessWriteCount, 1);
    assert.equal(mJson.businessWriteCount, 1);
    assert.equal(mSql.lastRecovery?.recoveryId, mJson.lastRecovery?.recoveryId);

    // JSON mode WITHOUT passing sqlitePath argument MUST STILL BE FORBIDDEN!
    assert.throws(
      () => createDemoServer({ db: drJson, storageBackend: 'json', now: () => clock }),
      err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN',
      '跨目录恢复后即使未显式传 sqlitePath，JSON 模式启动也必须被切流保护拒绝'
    );

    // SQLite mode starts cleanly at businessWriteCount=1!
    const srvAfterDr = createDemoServer({ db: drJson, sqlitePath: drSql, storageBackend: 'sqlite', now: () => clock });
    t.after(() => new Promise(r => { if (srvAfterDr.listening) srvAfterDr.close(() => r()); else r(); }));
    await new Promise(resolveListen => srvAfterDr.listen(0, '127.0.0.1', resolveListen));
    await new Promise(r => srvAfterDr.close(r));
  }
});

// ============================================================================
// PR18 R2 二审定点修复回归测试（P1-02-R2 / P1-04-R2 / P1-06-R2）
// ============================================================================

test('PR18 P1-02-R2 预占到期时间逐笔规范化勾稽与双读校验：实际到期时间不同失败、不同格式同一时刻不误报、正式导入差异不替换原库', t => {
  const dir = makeTempDir('xunwei-p102-r2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock, o3, o4, o5 } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'source.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  const setupFreshDb = name => {
    const p = join(dir, `${name}.sqlite`);
    const res = importJsonToSqlite({ source: jsonPath, dbPath: p, now: clock });
    assert.equal(res.ok, true);
    assert.equal(res.reconciliation.ok, true);
    return p;
  };

  // 1) 数量相同、双方均仍有效、主料(rice-pho)实际到期时间不同（+60秒） -> 勾稽 FAIL + dual-read matched=false
  {
    const dbPath = setupFreshDb('expiry-diff-rice');
    const db = openDatabase({ path: dbPath });
    try {
      const origExpMs = state.inventory.longxu.holds[o3.id].expiresAt;
      const shiftedIso = new Date(origExpMs + 60_000).toISOString();
      db.run(
        `UPDATE inventory_reservations
            SET expires_at = ?
          WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        [shiftedIso, o3.id]
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '主料预占到期时间不同（双方仍有效且数量相同）必须勾稽 FAIL');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
    assert.ok(
      rec.checks.inventoryThreeWay.reservationViolations.some(
        v => v.kind === 'order_reservation_expires_at_mismatch' && v.orderId === o3.id && v.ingredientId === 'rice-pho'
      ),
      '应明确记录单据级预占到期时间差异'
    );
    const roDb = openReadOnlyDatabase({ path: dbPath });
    try {
      const cmp = compareJsonAndSqlite(state, roDb, { now: clock });
      assert.equal(cmp.matched, false, 'dual-read 必须返回 matched=false');
      assert.ok(
        cmp.diffs.some(d => d.path.startsWith('details.inventoryHolds.longxu')),
        'dual-read 差异应落在 details.inventoryHolds.longxu'
      );
    } finally {
      roDb.close();
    }
  }

  // 2) 同订单仅配菜(egg)预占到期时间漂移（+1秒，rice-pho 不变且均有效） -> 逐笔勾稽 FAIL + dual-read matched=false
  {
    const dbPath = setupFreshDb('expiry-diff-egg');
    const db = openDatabase({ path: dbPath });
    try {
      const origExpMs = state.inventory.longxu.holds[o3.id].expiresAt;
      const shiftedIso = new Date(origExpMs + 1000).toISOString();
      db.run(
        `UPDATE inventory_reservations
            SET expires_at = ?
          WHERE order_id = ? AND ingredient_id = 'egg'`,
        [shiftedIso, o3.id]
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, false, '同订单单条配菜预占到期时间漂移必须勾稽 FAIL');
    assert.equal(rec.checks.inventoryThreeWay.ok, false);
    assert.ok(
      rec.checks.inventoryThreeWay.reservationViolations.some(
        v => v.kind === 'order_reservation_expires_at_mismatch' && v.orderId === o3.id && v.ingredientId === 'egg'
      )
    );
    const roDb = openReadOnlyDatabase({ path: dbPath });
    try {
      const cmp = compareJsonAndSqlite(state, roDb, { now: clock });
      assert.equal(cmp.matched, false, '同订单单条配菜预占到期时间漂移时 dual-read 必须 matched=false');
    } finally {
      roDb.close();
    }
  }

  // 3) 不同时间格式表示完全同一时刻（无毫秒 Z / +08:00 / 带毫秒 +08:00 / 负偏移 -08:00） -> 规范化后不误报
  {
    const dbPath = setupFreshDb('expiry-same-instant-formats');
    const db = openDatabase({ path: dbPath });
    try {
      // o3/o4/o5 创建于 2026-12-28T03:00:00Z，15 分钟后到期为 2026-12-28T03:15:00.000Z
      const expIsoUtc = new Date(state.inventory.longxu.holds[o3.id].expiresAt).toISOString();
      assert.equal(expIsoUtc, '2026-12-28T03:15:00.000Z');
      db.run(
        `UPDATE inventory_reservations SET expires_at = ? WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        ['2026-12-28T03:15:00Z', o3.id]
      );
      db.run(
        `UPDATE inventory_reservations SET expires_at = ? WHERE order_id = ? AND ingredient_id = 'egg'`,
        ['2026-12-28T11:15:00+08:00', o3.id]
      );
      db.run(
        `UPDATE inventory_reservations SET expires_at = ? WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        ['2026-12-28T11:15:00.000+08:00', o4.id]
      );
      db.run(
        `UPDATE inventory_reservations SET expires_at = ? WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
        ['2026-12-27T19:15:00-08:00', o5.id]
      );
    } finally {
      db.close();
    }
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: clock });
    assert.equal(rec.ok, true, `不同格式同一时刻不得误报勾稽失败: ${rec.humanSummary}`);
    assert.equal(rec.diffCount, 0);
    const roDb = openReadOnlyDatabase({ path: dbPath });
    try {
      const cmp = compareJsonAndSqlite(state, roDb, { now: clock });
      assert.equal(cmp.matched, true, `不同格式同一时刻不得误报 dual-read 差异: ${JSON.stringify(cmp.diffs)}`);
      assert.equal(cmp.diffCount, 0);
    } finally {
      roDb.close();
    }
  }

  // 4) 正式导入提交前发现预占到期时间差异 -> 拒绝导入并回滚，原目标库字节与内容完全不变
  {
    const existingDbPath = join(dir, 'existing-target.sqlite');
    const origState = seedState(clock, catalog);
    const origJsonPath = join(dir, 'orig.json');
    writeFileSync(origJsonPath, JSON.stringify(origState, null, 2));
    assert.equal(importJsonToSqlite({ source: origJsonPath, dbPath: existingDbPath, now: clock }).ok, true);
    const origHashBefore = sha256File(existingDbPath);

    assert.throws(
      () => importJsonToSqlite({
        source: jsonPath,
        dbPath: existingDbPath,
        force: true,
        backupDir: join(dir, 'backups'),
        now: clock,
        _injectFaultAfterStep: 'reconcile_reservation_expiry_drift',
      }),
      err => err instanceof JsonImportError && err.code === 'ERR_POST_IMPORT_RECONCILE_FAILED',
      '正式导入提交前发现预占到期时间差异必须拒绝替换'
    );
    assert.equal(sha256File(existingDbPath), origHashBefore, '预占到期时间勾稽失败后原目标库字节必须完全未动');
    assert.equal(reconcileJsonAndSqlite(origState, existingDbPath, { now: clock }).ok, true);
  }
});

test('PR18 P1-04-R2 恢复完整实际 Schema Fingerprint 校验：缺/改触发器、缺约束/外键/唯一与业务索引、迁移与Schema不一致均拒绝且原库不变，合法历史版本备份按兼容策略可恢复', t => {
  const dir = makeTempDir('xunwei-p104-r2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  const targetDbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: targetDbPath, now: clock }).ok, true);
  const validBackup = runSqliteBackup({ source: targetDbPath, backupDir, now: clock });
  const targetHashBefore = sha256File(targetDbPath);

  const cloneMutateAndSign = (name, mutator, baseBackupPath = validBackup.backupPath) => {
    const tmp = join(dir, `${name}.sqlite`);
    writeFileSync(tmp, readFileSync(baseBackupPath));
    const db = new DatabaseSync(tmp);
    try {
      db.exec('PRAGMA foreign_keys = OFF;');
      mutator(db);
    } finally {
      db.close();
    }
    return makeSignedSqliteCopy(tmp, backupDir, name);
  };

  const assertSchemaRejectedUntouched = (candidatePath, expectedMsgRe, label, extraOpts = {}) => {
    assert.throws(
      () => verifySqliteBackup(candidatePath, extraOpts),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' && expectedMsgRe.test(err.message),
      `verifySqliteBackup 场景「${label}」应拒绝`
    );
    assert.throws(
      () => runSqliteRestore({ from: candidatePath, target: targetDbPath, backupDir, now: clock, ...extraOpts }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' && expectedMsgRe.test(err.message),
      `runSqliteRestore 场景「${label}」应拒绝`
    );
    assert.equal(sha256File(targetDbPath), targetHashBefore, `场景「${label}」失败后原目标库字节必须完全未动`);
  };

  // 1) 缺少必要触发器（DROP TRIGGER trg_ledger_entries_no_update）
  {
    const signed = cloneMutateAndSign('missing-trigger', db => {
      db.exec('DROP TRIGGER trg_ledger_entries_no_update;');
    });
    assertSchemaRejectedUntouched(signed, /缺少必要触发器/, '缺少账本防篡改触发器');
  }

  // 2) 必要触发器被篡改为空壳（同名但逻辑被绕过）
  {
    const signed = cloneMutateAndSign('tampered-trigger', db => {
      db.exec('DROP TRIGGER trg_ledger_entries_no_update;');
      db.exec('CREATE TRIGGER trg_ledger_entries_no_update BEFORE UPDATE ON ledger_entries BEGIN SELECT 1; END;');
    });
    assertSchemaRejectedUntouched(signed, /必要触发器.*不一致/, '触发器定义被篡改');
  }

  // 3) 缺少唯一索引（DROP INDEX idx_settlement_batches_store_date_formal）
  {
    const signed = cloneMutateAndSign('missing-unique-index', db => {
      db.exec('DROP INDEX idx_settlement_batches_store_date_formal;');
    });
    assertSchemaRejectedUntouched(signed, /唯一索引/, '缺少结算批次唯一索引');
  }

  // 4) 缺少业务索引（DROP INDEX idx_orders_store_date_status）
  {
    const signed = cloneMutateAndSign('missing-biz-index', db => {
      db.exec('DROP INDEX idx_orders_store_date_status;');
    });
    assertSchemaRejectedUntouched(signed, /业务索引/, '缺少订单业务索引');
  }

  // 5) 缺少业务 CHECK 约束、UNIQUE 约束与组合外键（重建 inventory_reservations 去掉 CHECK/UNIQUE 与组合 FOREIGN KEY，表名/字段/索引/全部触发器均保持完好）
  {
    const signed = cloneMutateAndSign('missing-fk-and-check', db => {
      db.exec('PRAGMA legacy_alter_table = ON;');
      db.exec(`
        CREATE TABLE inventory_reservations_weak (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          store_id TEXT NOT NULL,
          order_id TEXT NOT NULL,
          ingredient_id TEXT NOT NULL,
          qty INTEGER NOT NULL,
          status TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          released_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO inventory_reservations_weak SELECT * FROM inventory_reservations;
        DROP TABLE inventory_reservations;
        ALTER TABLE inventory_reservations_weak RENAME TO inventory_reservations;
        CREATE INDEX idx_inventory_reservations_store_status ON inventory_reservations (store_id, status, expires_at);
      `);
    });
    assertSchemaRejectedUntouched(signed, /外键|约束/, '缺组合外键与CHECK/UNIQUE约束');
  }

  // 6) 合法历史版本备份（v10）在演进到 v11 迁移目录时的版本兼容策略，以及迁移记录与实际 Schema 不一致拒绝
  {
    const migDirV9 = join(dir, 'migrations-v10');
    mkdirSync(migDirV9, { recursive: true });
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter(x => x.endsWith('.sql')).sort()) {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(migDirV9, f));
    }
    writeFileSync(
      join(migDirV9, '011_ext_audit_notes.sql'),
      `CREATE TABLE ext_audit_notes (
        id TEXT PRIMARY KEY CHECK (length(id) >= 1),
        store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
        note TEXT NOT NULL CHECK (length(note) >= 1),
        created_at TEXT NOT NULL CHECK (length(created_at) >= 20)
      ) STRICT;
      CREATE INDEX idx_ext_audit_notes_store ON ext_audit_notes (store_id);
      CREATE TRIGGER trg_ext_audit_notes_no_delete
      BEFORE DELETE ON ext_audit_notes
      BEGIN
        SELECT RAISE(ABORT, 'ERR_EXT_AUDIT_NOTE_IMMUTABLE');
      END;
      `
    );

    // 6a) 合法历史版本 v10 备份在 v11 迁移目录下必须通过验证（按 v10 标准 Schema Fingerprint 核对）
    const verifiedV8 = verifySqliteBackup(validBackup.backupPath, { migrationsDir: migDirV9 });
    assert.equal(verifiedV8.ok, true);
    assert.equal(verifiedV8.schemaVersion, 10);
    assert.equal(verifiedV8.latestSchemaVersion, 11);
    assert.equal(verifiedV8.isHistoricalSchemaVersion, true);
    assert.equal(typeof verifiedV8.schemaFingerprint, 'string');
    assert.equal(verifiedV8.schemaFingerprint.length, 64);

    // 6b) 合法历史版本 v10 备份在同目标路径清空重建（灾备）下恢复 -> 成功，随后可顺畅前向迁移至 v11
    const histTarget = join(dir, 'hist-v10-env.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: histTarget, now: clock }).ok, true);
    const histV8Bak = runSqliteBackup({ source: histTarget, backupDir, now: clock });
    rmSync(histTarget, { force: true });
    rmSync(`${histTarget}-wal`, { force: true });
    rmSync(`${histTarget}-shm`, { force: true });

    const restFreshV8 = runSqliteRestore({
      from: histV8Bak.backupPath,
      target: histTarget,
      backupDir,
      migrationsDir: migDirV9,
      now: clock,
    });
    assert.equal(restFreshV8.ok, true);
    assert.equal(restFreshV8.schemaVersion, 10);
    assert.equal(restFreshV8.schemaCompatibility.isHistoricalSchemaVersion, true);

    const upgradedDb = openDatabase({ path: histTarget });
    try {
      const migRes = runMigrations(upgradedDb, { migrationsDir: migDirV9, now: () => clock });
      assert.equal(migRes.currentVersion, 11, '恢复历史 v10 备份后应可无缝前向迁移至 v11');
    } finally {
      upgradedDb.close();
    }

    // 6c) 目标环境已升级至 v11：不传 syncManifest 默认拒绝静默降级且原库不变；显式 syncManifest=true 按历史版本兼容策略允许恢复
    const v9Bak = runSqliteBackup({ source: histTarget, backupDir, migrationsDir: migDirV9, now: new Date(clock.getTime() + 1000) });
    assert.equal(v9Bak.schemaVersion, 11);
    const v9TargetHashBefore = sha256File(histTarget);

    assert.throws(
      () => runSqliteRestore({
        from: histV8Bak.backupPath,
        target: histTarget,
        backupDir,
        migrationsDir: migDirV9,
        syncManifest: false,
        now: new Date(clock.getTime() + 2000),
      }),
      /默认拒绝降级恢复/,
      '未显式授权时不得将 v11 环境静默降级为 v10'
    );
    assert.equal(sha256File(histTarget), v9TargetHashBefore, '静默降级被拒后原 v11 库字节必须未动');

    const restAuthorizedV8 = runSqliteRestore({
      from: histV8Bak.backupPath,
      target: histTarget,
      backupDir,
      migrationsDir: migDirV9,
      syncManifest: true,
      now: new Date(clock.getTime() + 3000),
    });
    assert.equal(restAuthorizedV8.ok, true);
    assert.equal(restAuthorizedV8.schemaVersion, 10);
    assert.equal(restAuthorizedV8.schemaCompatibility.historicalSchemaDowngradeAuthorized, true);

    // 6d) 迁移记录与实际 Schema 不一致：v11 库删掉 schema_migrations 的 v11 记录但保留 v11 表/触发器 -> 拒绝
    const mismatchDown = cloneMutateAndSign('v9-claim-v8', db => {
      db.exec('DELETE FROM schema_migrations WHERE version = 11;');
    }, v9Bak.backupPath);
    assert.throws(
      () => verifySqliteBackup(mismatchDown, { migrationsDir: migDirV9 }),
      /高版本表结构|不一致/
    );

    // 6e) 迁移记录声称 v9，但缺失 v9 触发器 -> 拒绝
    const mismatchDropV9Trg = cloneMutateAndSign('v9-missing-trigger', db => {
      db.exec('DROP TRIGGER trg_ext_audit_notes_no_delete;');
    }, v9Bak.backupPath);
    assert.throws(
      () => verifySqliteBackup(mismatchDropV9Trg, { migrationsDir: migDirV9 }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' && /缺少必要触发器/.test(err.message)
    );
  }
});

test('PR18 P1-06-R2 持久化恢复世代（recoveryEpoch）持续校验：跨写入计数拦截旧世代副本、合法恢复与同世代崩溃恢复正常、JSON 写入始终禁止、恢复中途失败可识别且可恢复', async t => {
  const dir = makeTempDir('xunwei-p106-r2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonDir = join(dir, 'json-dir');
  const sqlDir = join(dir, 'sql-dir');
  const backupDir = join(dir, 'backups');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqlDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const jsonPath = join(jsonDir, 'demo.json');
  const sqlitePath = join(sqlDir, 'pilot.sqlite');
  const jsonManifestPath = deriveStorageStatePath(jsonPath);
  const sqlManifestPath = deriveStorageStatePath(sqlitePath);
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  const postOrder = async (srv, reqId) => {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        storeId: 'longxu',
        clientId: 'epoch-cli',
        requestId: reqId,
        items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      }),
    });
    assert.equal(res.status, 200);
  };

  // 1) 导入基线（初始世代 E0）并取 count=0 历史快照 bakAt0
  const imp = importJsonToSqlite({ source: jsonPath, dbPath: sqlitePath, now: clock });
  assert.equal(imp.ok, true);
  assert.ok(imp.recoveryEpoch && imp.recoveryEpoch.startsWith('epoch-0-'), '首次导入应生成初始世代 epoch-0-*');
  const epoch0 = imp.recoveryEpoch;

  const bakAt0 = runSqliteBackup({ source: sqlitePath, backupDir, now: clock });
  assert.equal(bakAt0.businessWriteCount, 0);

  // 2) 启动 SQLite 服务并连续写入 3 笔订单（businessWriteCount=3，同属 E0）
  {
    const srv = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, now: () => clock });
    t.after(() => new Promise(r => { if (srv.listening) srv.close(() => r()); else r(); }));
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    await postOrder(srv, 'epoch-e0-req-1');
    await postOrder(srv, 'epoch-e0-req-2');
    await postOrder(srv, 'epoch-e0-req-3');
    await new Promise(r => srv.close(r));
  }

  const mJsonE0 = readStorageManifest(jsonManifestPath);
  const mSqlE0 = readStorageManifest(sqlManifestPath);
  assert.equal(mJsonE0.recoveryEpoch, epoch0);
  assert.equal(mSqlE0.recoveryEpoch, epoch0);
  assert.equal(mSqlE0.businessWriteCount, 3);
  assert.equal(mSqlE0.cutoverLocked, true);

  // 留存旧世代（E0, businessWriteCount=3）的完整库副本用于后续跨世代替换攻击演练
  const oldEpochDbAt3 = join(dir, 'old-epoch0-writes3.sqlite');
  {
    const db = openDatabase({ path: sqlitePath });
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } finally { db.close(); }
  }
  copyFileSync(sqlitePath, oldEpochDbAt3);

  // 3) 同一世代（E0）正常崩溃恢复（清单滞后停留在 count=1，库已提交 count=3）不受影响且自动追平清单
  writeStorageManifest(jsonManifestPath, { ...mJsonE0, businessWriteCount: 1 });
  writeStorageManifest(sqlManifestPath, { ...mSqlE0, businessWriteCount: 1 });
  {
    const srvCrash = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock });
    t.after(() => new Promise(r => { if (srvCrash.listening) srvCrash.close(() => r()); else r(); }));
    await new Promise(r => srvCrash.listen(0, '127.0.0.1', r));
    await new Promise(r => srvCrash.close(r));
  }
  assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 3);
  assert.equal(readStorageManifest(sqlManifestPath).businessWriteCount, 3);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, epoch0);

  // 4) 正式授权历史恢复至 bakAt0（syncManifest=true） -> 生成全新世代 E1，双清单同步 E1，cutoverLocked 保持 true
  const rest1 = runSqliteRestore({
    from: bakAt0.backupPath,
    target: sqlitePath,
    jsonPath,
    backupDir,
    syncManifest: true,
    now: new Date(clock.getTime() + 5000),
  });
  assert.equal(rest1.ok, true);
  assert.equal(rest1.cutoverLocked, true);
  assert.equal(rest1.businessWriteCount, 0);
  assert.ok(rest1.recoveryEpoch && rest1.recoveryEpoch !== epoch0, '正式历史恢复必须生成全新 recoveryEpoch');
  assert.equal(rest1.recoveryEpochSeq, 1);
  const epoch1 = rest1.recoveryEpoch;

  assert.equal(readStorageManifest(jsonManifestPath).recoveryEpoch, epoch1);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, epoch1);
  assert.equal(readStorageManifest(jsonManifestPath).cutoverLocked, true);
  assert.equal(readStorageManifest(sqlManifestPath).cutoverLocked, true);

  // 历史恢复后 JSON 写入始终禁止
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );

  // 5) 关键验收 A：在 E1（count=0）状态下直接把旧世代高计数库（E0, count=3）拷回 -> 即使写入计数更高也必须被世代校验拒绝！
  const legitEpoch1At0 = join(dir, 'legit-epoch1-writes0.sqlite');
  {
    const db = openDatabase({ path: sqlitePath });
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } finally { db.close(); }
  }
  copyFileSync(sqlitePath, legitEpoch1At0);

  rmSync(`${sqlitePath}-wal`, { force: true });
  rmSync(`${sqlitePath}-shm`, { force: true });
  copyFileSync(oldEpochDbAt3, sqlitePath);
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock }),
    err => err instanceof StorageConfigError &&
      err.code === 'ERR_SQLITE_STATE_REGRESSION' &&
      err.details?.reason === 'recovery_epoch_mismatch',
    '历史恢复后（count=0），旧世代高写入计数库（E0, count=3）不得直接通过启动校验'
  );
  // 切回合法 E1 库并正常启动继续写入 1 笔新订单（进入 E1, count=1）
  rmSync(`${sqlitePath}-wal`, { force: true });
  rmSync(`${sqlitePath}-shm`, { force: true });
  copyFileSync(legitEpoch1At0, sqlitePath);
  {
    const srvE1 = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, now: () => new Date(clock.getTime() + 6000) });
    t.after(() => new Promise(r => { if (srvE1.listening) srvE1.close(() => r()); else r(); }));
    await new Promise(r => srvE1.listen(0, '127.0.0.1', r));
    await postOrder(srvE1, 'epoch-e1-req-1');
    await new Promise(r => srvE1.close(r));
  }
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, epoch1);
  assert.equal(readStorageManifest(sqlManifestPath).businessWriteCount, 1);

  // 留存 E1 (count=1) 副本
  const legitEpoch1At1 = join(dir, 'legit-epoch1-writes1.sqlite');
  {
    const db = openDatabase({ path: sqlitePath });
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } finally { db.close(); }
  }
  copyFileSync(sqlitePath, legitEpoch1At1);

  // 6) 关键验收 B：在 E1 继续写入后（count=1），把旧世代高计数库（E0, count=3 > 1）拷回 -> 依然被持续世代校验拦截！
  rmSync(`${sqlitePath}-wal`, { force: true });
  rmSync(`${sqlitePath}-shm`, { force: true });
  copyFileSync(oldEpochDbAt3, sqlitePath);
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock }),
    err => err instanceof StorageConfigError &&
      err.code === 'ERR_SQLITE_STATE_REGRESSION' &&
      err.details?.reason === 'recovery_epoch_mismatch',
    '合法恢复继续写入后（E1, count=1），旧世代高计数副本（E0, count=3）依然必须被世代校验拒绝'
  );
  // 还原合法 E1 (count=1) 副本 -> 重启正常
  rmSync(`${sqlitePath}-wal`, { force: true });
  rmSync(`${sqlitePath}-shm`, { force: true });
  copyFileSync(legitEpoch1At1, sqlitePath);
  {
    const srvE1Restart = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock });
    t.after(() => new Promise(r => { if (srvE1Restart.listening) srvE1Restart.close(() => r()); else r(); }));
    await new Promise(r => srvE1Restart.listen(0, '127.0.0.1', r));
    await new Promise(r => srvE1Restart.close(r));
  }

  // 7) 危险重导（--force --allow-overwrite-business-data） -> 生成全新世代 E2，双清单同步，JSON 写入禁止，E1 与 E0 旧副本均被拒绝
  const dangerRes = importJsonToSqlite({
    source: jsonPath,
    dbPath: sqlitePath,
    force: true,
    allowOverwriteBusinessData: true,
    backupDir,
    now: new Date(clock.getTime() + 10000),
  });
  assert.equal(dangerRes.ok, true);
  assert.equal(dangerRes.cutoverLocked, true);
  assert.ok(dangerRes.recoveryEpoch && dangerRes.recoveryEpoch !== epoch1 && dangerRes.recoveryEpoch !== epoch0);
  assert.equal(dangerRes.recoveryEpochSeq, 2);
  const epoch2 = dangerRes.recoveryEpoch;
  assert.equal(readStorageManifest(jsonManifestPath).recoveryEpoch, epoch2);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, epoch2);

  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );

  // 保存合法 E2 库副本，验证 E1(count=1) 与 E0(count=3) 均不得在 E2 下启动
  const legitEpoch2At0 = join(dir, 'legit-epoch2-writes0.sqlite');
  copyFileSync(sqlitePath, legitEpoch2At0);
  for (const [label, oldCopy] of [['E1(count=1)', legitEpoch1At1], ['E0(count=3)', oldEpochDbAt3]]) {
    rmSync(`${sqlitePath}-wal`, { force: true });
    rmSync(`${sqlitePath}-shm`, { force: true });
    copyFileSync(oldCopy, sqlitePath);
    assert.throws(
      () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock }),
      err => err instanceof StorageConfigError &&
        err.code === 'ERR_SQLITE_STATE_REGRESSION' &&
        err.details?.reason === 'recovery_epoch_mismatch',
      `危险重导至 E2 后，旧世代副本 ${label} 不得直接接受`
    );
  }
  copyFileSync(legitEpoch2At0, sqlitePath);

  // 8) 恢复中途失败安全态（双清单写入第 2 份时故障） -> 可识别（双清单世代分叉拒启、JSON 仍禁止）且可经重新授权恢复收口
  let capturedFailErr = null;
  try {
    runSqliteRestore({
      from: bakAt0.backupPath,
      target: sqlitePath,
      jsonPath,
      backupDir,
      syncManifest: true,
      now: new Date(clock.getTime() + 15000),
      _beforeManifestWrite: ({ index }) => {
        if (index === 1) {
          throw new Error('SIMULATED_SECOND_MANIFEST_EIO');
        }
      },
    });
  } catch (err) {
    capturedFailErr = err;
  }
  assert.ok(capturedFailErr, '恢复中途第 2 份清单写入失败必须抛错');
  assert.equal(capturedFailErr.code, 'ERR_RECOVERY_MANIFEST_SYNC_FAILED');
  assert.equal(capturedFailErr.details.cutoverLocked, true);
  assert.equal(capturedFailErr.details.syncedManifestPaths.length, 1);
  assert.equal(capturedFailErr.details.remainingManifestPaths.length, 1);
  assert.ok(capturedFailErr.details.preRestoreBackupPath && existsSync(capturedFailErr.details.preRestoreBackupPath));

  // 中途失败状态可识别：SQLite 启动因双清单世代分叉拒绝；JSON 写入依然被禁止！
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock }),
    err => err instanceof StorageConfigError &&
      err.code === 'ERR_SQLITE_STATE_REGRESSION' &&
      err.details?.reason === 'manifest_recovery_epoch_diverged',
    '恢复中途双清单世代分叉必须被启动阶段明确识别并拒绝'
  );
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN',
    '恢复中途失败安全态下 JSON 写入必须始终禁止'
  );

  // 中途失败状态可恢复：重新执行带 --sync-manifest 的授权恢复 -> 生成一致的新世代 E4，SQLite 正常启动写入
  const recoveredRes = runSqliteRestore({
    from: bakAt0.backupPath,
    target: sqlitePath,
    jsonPath,
    backupDir,
    syncManifest: true,
    now: new Date(clock.getTime() + 20000),
  });
  assert.equal(recoveredRes.ok, true);
  assert.equal(recoveredRes.cutoverLocked, true);
  assert.equal(recoveredRes.syncedManifestPaths.length, 2);
  assert.ok(recoveredRes.recoveryEpochSeq > capturedFailErr.details.recoveryEpochSeq);
  assert.equal(readStorageManifest(jsonManifestPath).recoveryEpoch, recoveredRes.recoveryEpoch);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, recoveredRes.recoveryEpoch);

  {
    const srvFinal = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, now: () => new Date(clock.getTime() + 21000) });
    t.after(() => new Promise(r => { if (srvFinal.listening) srvFinal.close(() => r()); else r(); }));
    await new Promise(r => srvFinal.listen(0, '127.0.0.1', r));
    await postOrder(srvFinal, 'epoch-e4-req-1');
    await new Promise(r => srvFinal.close(r));
  }
  assert.equal(readStorageManifest(sqlManifestPath).businessWriteCount, 1);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, recoveredRes.recoveryEpoch);

  // 危险重导中途清单同步失败同样保持可识别、安全且可恢复
  let dangerFailErr = null;
  try {
    importJsonToSqlite({
      source: jsonPath,
      dbPath: sqlitePath,
      force: true,
      allowOverwriteBusinessData: true,
      backupDir,
      now: new Date(clock.getTime() + 25000),
      _beforeManifestWrite: ({ index }) => {
        if (index === 1) throw new Error('SIMULATED_DANGER_IMPORT_MANIFEST_EIO');
      },
    });
  } catch (err) {
    dangerFailErr = err;
  }
  assert.ok(dangerFailErr instanceof JsonImportError && dangerFailErr.code === 'ERR_RECOVERY_MANIFEST_SYNC_FAILED');
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock }),
    err => err instanceof StorageConfigError && err.details?.reason === 'manifest_recovery_epoch_diverged'
  );
  assert.throws(
    () => createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'json', now: () => clock }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );
  const dangerRecovered = importJsonToSqlite({
    source: jsonPath,
    dbPath: sqlitePath,
    force: true,
    allowOverwriteBusinessData: true,
    backupDir,
    now: new Date(clock.getTime() + 30000),
  });
  assert.equal(dangerRecovered.ok, true);
  assert.equal(readStorageManifest(jsonManifestPath).recoveryEpoch, dangerRecovered.recoveryEpoch);
  assert.equal(readStorageManifest(sqlManifestPath).recoveryEpoch, dangerRecovered.recoveryEpoch);
  {
    const srvAfterDangerRec = createDemoServer({ db: jsonPath, sqlitePath, storageBackend: 'sqlite', now: () => clock });
    t.after(() => new Promise(r => { if (srvAfterDangerRec.listening) srvAfterDangerRec.close(() => r()); else r(); }));
    await new Promise(r => srvAfterDangerRec.listen(0, '127.0.0.1', r));
    await new Promise(r => srvAfterDangerRec.close(r));
  }
});

// ============================================================================
// PR18 R3 三审定点修复回归测试（P1-02-R3 / P1-04-R3）
// ============================================================================

test('PR18 P1-02-R3 预占到期时间口径统一：跨时区/格式下超时释放、支付实扣、实时可用与勾稽/双读完全一致', t => {
  const dir = makeTempDir('xunwei-p102-r3-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock, o3, o4, o5 } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'source.json');
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  // o3/o4/o5 下单时间为 2026-12-28T03:00:00Z，15 分钟后到期为 2026-12-28T03:15:00.000Z
  const beforeExpiry = new Date('2026-12-28T03:05:00.000Z');
  const exactExpiry = new Date('2026-12-28T03:15:00.000Z');
  const afterExpiry = new Date('2026-12-28T03:20:00.000Z');

  // 同一实际时刻 2026-12-28T03:15:00.000Z 的 4 种合法格式（负偏移 -08:00 在字符串比较下早于 03:05Z，正偏移 +08:00 在字符串比较下晚于 03:20Z，无毫秒 Z 在精确边界 'Z' > '.'）
  const applyMixedTimezoneFormats = dbPath => {
    const db = openDatabase({ path: dbPath });
    try {
      // 将 o3/o4/o5 的全部预占行都改为同一时刻的不同合法时区/格式，确保每一条原料都受到跨时区比较考验
      const formats = [
        '2026-12-27T19:15:00-08:00',
        '2026-12-28T11:15:00+08:00',
        '2026-12-28T03:15:00Z',
        '2026-12-28T11:15:00.000+08:00',
        '2026-12-27T19:15:00.000-08:00',
      ];
      const rows = db.all(
        `SELECT id, order_id, ingredient_id FROM inventory_reservations
          WHERE status = 'active'
          ORDER BY store_id ASC, order_id ASC, ingredient_id ASC`
      );
      assert.ok(rows.length >= 6, '测试基线应包含多条 active 预占记录');
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        let fmt = formats[i % formats.length];
        if (r.order_id === o3.id && r.ingredient_id === 'rice-pho') fmt = '2026-12-27T19:15:00-08:00';
        else if (r.order_id === o3.id && r.ingredient_id === 'egg') fmt = '2026-12-28T11:15:00+08:00';
        else if (r.order_id === o4.id && r.ingredient_id === 'rice-pho') fmt = '2026-12-28T03:15:00Z';
        else if (r.order_id === o4.id && r.ingredient_id === 'egg') fmt = '2026-12-28T11:15:00.000+08:00';
        else if (r.order_id === o5.id && r.ingredient_id === 'rice-pho') fmt = '2026-12-27T19:15:00.000-08:00';
        db.run('UPDATE inventory_reservations SET expires_at = ? WHERE id = ?', [fmt, r.id]);
      }
    } finally {
      db.close();
    }
  };

  // 场景 1：三审复现场景 —— 同一时刻不同合法时区格式下，勾稽 PASS + dual-read matched，
  //         且未到期前执行超时释放（仓库层与服务层）绝不提前释放，实时可用与实际状态完全一致，支付扣减成功！
  {
    const dbPath = join(dir, 'before-expiry-mixed-tz.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath, now: beforeExpiry }).ok, true);
    applyMixedTimezoneFormats(dbPath);

    // 1a) 勾稽 PASS & dual-read matched
    const rec = reconcileJsonAndSqlite(state, dbPath, { now: beforeExpiry });
    assert.equal(rec.ok, true, `勾稽应 PASS: ${rec.humanSummary}`);
    const roDb = openReadOnlyDatabase({ path: dbPath });
    try {
      assert.equal(compareJsonAndSqlite(state, roDb, { now: beforeExpiry }).matched, true);
    } finally {
      roDb.close();
    }

    // 1b) 仓库层：未到期时不释放任何预占、实时可用准确反映占用、活跃列表包含全部预占
    const db = openDatabase({ path: dbPath });
    try {
      const invRepo = createInventoryRepository(db);
      const balRiceBefore = invRepo.getBalance('longxu', 'rice-pho');
      const balEggBefore = invRepo.getBalance('longxu', 'egg');
      const balWanxiuBefore = invRepo.getBalance('wanxiu', 'rice-pho');

      // 实时可用必须与账面一致（绝不可把 -08:00 误判为已过期）
      const liveLongxu = invRepo.computeLiveAvailableByStore('longxu', beforeExpiry);
      assert.equal(liveLongxu.get('rice-pho').reservedQty, balRiceBefore.reserved_qty);
      assert.equal(liveLongxu.get('rice-pho').availableQty, balRiceBefore.available_qty);
      assert.equal(liveLongxu.get('egg').reservedQty, balEggBefore.reserved_qty);
      assert.equal(liveLongxu.get('egg').availableQty, balEggBefore.available_qty);

      const liveWanxiu = invRepo.computeLiveAvailableByStore('wanxiu', beforeExpiry);
      assert.equal(liveWanxiu.get('rice-pho').reservedQty, balWanxiuBefore.reserved_qty);
      assert.equal(liveWanxiu.get('rice-pho').availableQty, balWanxiuBefore.available_qty);

      // 活跃预占列表包含所有未到期记录
      const expectedLongxuActive = db.get("SELECT COUNT(*) AS c FROM inventory_reservations WHERE store_id = 'longxu' AND status = 'active'").c;
      const expectedWanxiuActive = db.get("SELECT COUNT(*) AS c FROM inventory_reservations WHERE store_id = 'wanxiu' AND status = 'active'").c;
      const activeLongxu = invRepo.listActiveReservationsByStore('longxu', beforeExpiry);
      assert.equal(activeLongxu.length, expectedLongxuActive, 'longxu 应保留全部未到期有效预占');
      const activeWanxiu = invRepo.listActiveReservationsByStore('wanxiu', beforeExpiry);
      assert.equal(activeWanxiu.length, expectedWanxiuActive, 'wanxiu 应保留全部未到期有效预占');

      // 执行超时释放：未到期绝不提前释放（旧 bug 会将 -08:00 的 o3/o5 误释放为 expired！）
      const released = invRepo.releaseExpiredReservations(beforeExpiry);
      assert.deepEqual(released, [], '未到期前不同时区格式预占绝不得被提前释放');

      const o3Rows = db.all('SELECT status FROM inventory_reservations WHERE order_id = ?', [o3.id]);
      assert.ok(o3Rows.every(r => r.status === 'active'), 'o3 预占必须保持 active');
      const o5Rows = db.all('SELECT status FROM inventory_reservations WHERE order_id = ?', [o5.id]);
      assert.ok(o5Rows.every(r => r.status === 'active'), 'o5 预占必须保持 active');
    } finally {
      db.close();
    }

    // 1c) 服务层：expireTimedOutOrders 不误取消订单，且 payOrder 可正常完成付款实扣（-08:00 与 +08:00 同订单混合格式）
    const svcDb = openDatabase({ path: dbPath });
    try {
      const svc = createSqliteStoreService({ db: svcDb, catalog, now: () => beforeExpiry, seed: false });
      const expired = svc.expireTimedOutOrders(beforeExpiry);
      assert.deepEqual(expired, [], '未到期时 expireTimedOutOrders 不得将有效订单置为 expired');

      const invRepo = createInventoryRepository(svcDb);
      const riceBeforePay = invRepo.getBalance('longxu', 'rice-pho');
      const eggBeforePay = invRepo.getBalance('longxu', 'egg');

      // 支付 o3（rice-pho 为 -08:00，egg 为 +08:00，均为未到期） -> 必须付款成功并准确实扣
      const paidO3 = svc.payOrder({ role: 'hq' }, o3.id, {}, beforeExpiry);
      assert.equal(paidO3.status, 'paid', '未到期的跨时区格式预占订单必须允许正常付款');

      const riceAfterPay = invRepo.getBalance('longxu', 'rice-pho');
      const eggAfterPay = invRepo.getBalance('longxu', 'egg');
      assert.equal(riceAfterPay.on_hand_qty, riceBeforePay.on_hand_qty - state.inventory.longxu.holds[o3.id].grams);
      assert.equal(riceAfterPay.reserved_qty, riceBeforePay.reserved_qty - state.inventory.longxu.holds[o3.id].grams);
      assert.equal(eggAfterPay.on_hand_qty, eggBeforePay.on_hand_qty - state.inventory.longxu.holds[o3.id].ingredients.egg);
      assert.equal(eggAfterPay.reserved_qty, eggBeforePay.reserved_qty - state.inventory.longxu.holds[o3.id].ingredients.egg);

      const o3ConsumedRows = svcDb.all('SELECT status FROM inventory_reservations WHERE order_id = ?', [o3.id]);
      assert.ok(o3ConsumedRows.every(r => r.status === 'consumed'));
    } finally {
      svcDb.close();
    }
  }

  // 场景 2：精确到期时刻（03:15:00.000Z）与到期后（03:20:00.000Z）——
  //         +08:00 / 无毫秒 Z / -08:00 全部被及时识别为到期：实时可用立即释放、付款扣减拒绝、超时释放完整回收！
  for (const [label, checkTime] of [['精确到期时刻', exactExpiry], ['到期后5分钟', afterExpiry]]) {
    const dbPath = join(dir, `expired-${label === '精确到期时刻' ? 'exact' : 'after'}.sqlite`);
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath, now: beforeExpiry }).ok, true);
    applyMixedTimezoneFormats(dbPath);

    const db = openDatabase({ path: dbPath });
    try {
      const invRepo = createInventoryRepository(db);
      const riceBal = invRepo.getBalance('longxu', 'rice-pho');
      const eggBal = invRepo.getBalance('longxu', 'egg');
      const wanxiuBal = invRepo.getBalance('wanxiu', 'rice-pho');

      // 2a) 实时可用必须立即将所有已到期预占（含 +08:00 与无毫秒 Z）计回可用量
      const liveLongxu = invRepo.computeLiveAvailableByStore('longxu', checkTime);
      assert.equal(liveLongxu.get('rice-pho').reservedQty, 0, `${label}: longxu 河粉实时占用应归零`);
      assert.equal(liveLongxu.get('rice-pho').availableQty, riceBal.on_hand_qty, `${label}: longxu 河粉实时可用应等于现存`);
      assert.equal(liveLongxu.get('egg').reservedQty, 0, `${label}: longxu 鸡蛋实时占用应归零`);
      assert.equal(liveLongxu.get('egg').availableQty, eggBal.on_hand_qty);

      const liveWanxiu = invRepo.computeLiveAvailableByStore('wanxiu', checkTime);
      assert.equal(liveWanxiu.get('rice-pho').reservedQty, 0, `${label}: wanxiu 河粉实时占用应归零`);
      assert.equal(liveWanxiu.get('rice-pho').availableQty, wanxiuBal.on_hand_qty);

      // 2b) 活跃预占列表为空
      assert.equal(invRepo.listActiveReservationsByStore('longxu', checkTime).length, 0);
      assert.equal(invRepo.listActiveReservationsByStore('wanxiu', checkTime).length, 0);

      // 2c) 支付扣减直接拒绝（包括无毫秒 Z 的 o4 与 +08:00 的 egg，与超时释放口径完全一致）
      assert.throws(
        () => invRepo.consumeOrderReservations(DEFAULT_ORG_ID, 'longxu', { id: o4.id, orderNo: o4.number }, checkTime),
        err => err.status === 409 && /保留时间/.test(err.message),
        `${label}: 支付扣减必须拒绝已到期的无毫秒 Z / +08:00 预占`
      );
      assert.throws(
        () => invRepo.consumeOrderReservations(DEFAULT_ORG_ID, 'longxu', { id: o3.id, orderNo: o3.number }, checkTime),
        err => err.status === 409 && /保留时间/.test(err.message),
        `${label}: 支付扣减必须拒绝已到期的 -08:00 / +08:00 预占`
      );

      // 2d) 服务层超时释放：三笔订单全部释放预占、回补余额并转 expired
      const svc = createSqliteStoreService({ db, catalog, now: () => checkTime, seed: false });
      const transitioned = svc.expireTimedOutOrders(checkTime);
      const transitionedIds = new Set(transitioned.map(x => x.orderId));
      assert.ok(transitionedIds.has(o3.id) && transitionedIds.has(o4.id) && transitionedIds.has(o5.id), `${label}: 3 笔到期订单应全部转 expired`);

      const remainingActive = db.all("SELECT * FROM inventory_reservations WHERE status = 'active'");
      assert.equal(remainingActive.length, 0, `${label}: 所有已到期 active 预占（含 +08:00 与无毫秒 Z）必须全部释放`);
      assert.equal(invRepo.getBalance('longxu', 'rice-pho').reserved_qty, 0);
      assert.equal(invRepo.getBalance('longxu', 'rice-pho').available_qty, riceBal.on_hand_qty);
      assert.equal(invRepo.getBalance('longxu', 'egg').reserved_qty, 0);
      assert.equal(invRepo.getBalance('longxu', 'egg').available_qty, eggBal.on_hand_qty);
      assert.equal(invRepo.getBalance('wanxiu', 'rice-pho').reserved_qty, 0);
      assert.equal(invRepo.getBalance('wanxiu', 'rice-pho').available_qty, wanxiuBal.on_hand_qty);

      // 释放后通过服务层付款也明确返回 409
      assert.throws(
        () => svc.payOrder({ role: 'hq' }, o4.id, {}, checkTime),
        err => err.status === 409 && /保留时间/.test(err.message)
      );
    } finally {
      db.close();
    }
  }

  // 场景 3：写入规范化（reserveOrderUsage 接收 +08:00 / -08:00 / 毫秒时间戳时统一落库为规范化 UTC ISO-8601，非法时间拒绝）
  {
    const dbPath = join(dir, 'reserve-normalize.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath, now: beforeExpiry }).ok, true);
    const db = openDatabase({ path: dbPath });
    try {
      const svc = createSqliteStoreService({ db, catalog, now: () => beforeExpiry, seed: false });
      const created = svc.createOrder(
        { role: 'customer' },
        {
          storeId: 'longxu',
          clientId: 'r3-norm-cli',
          requestId: 'r3-norm-req-1',
          channel: 'mini',
          diningType: 'pickup',
          items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
        },
        beforeExpiry
      );
      const resvRows = db.all('SELECT expires_at FROM inventory_reservations WHERE order_id = ?', [created.id]);
      assert.ok(resvRows.length >= 2);
      for (const r of resvRows) {
        assert.equal(r.expires_at, '2026-12-28T03:20:00.000Z', '服务下单写入的预占到期时间必须为规范化 UTC ISO-8601');
      }

      // 直接调用 reserveOrderUsage 传入 +08:00 字符串 -> 自动规范化落库为 UTC ISO-8601
      const invRepo = createInventoryRepository(db);
      const oExtra = svc.createOrder(
        { role: 'customer' },
        {
          storeId: 'longxu',
          clientId: 'r3-norm-cli-2',
          requestId: 'r3-norm-req-2',
          channel: 'mini',
          diningType: 'pickup',
          items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
        },
        beforeExpiry
      );
      // 先释放再以 +08:00 格式重新预占
      const origExtraRows = db.all('SELECT ingredient_id, qty FROM inventory_reservations WHERE order_id = ?', [oExtra.id]);
      db.run('DELETE FROM inventory_reservations WHERE order_id = ?', [oExtra.id]);
      for (const r of origExtraRows) {
        db.run(
          `UPDATE inventory_balances SET reserved_qty = reserved_qty - ?, available_qty = available_qty + ?
            WHERE store_id = 'longxu' AND ingredient_id = ?`,
          [r.qty, r.qty, r.ingredient_id]
        );
      }
      invRepo.reserveOrderUsage(
        DEFAULT_ORG_ID,
        'longxu',
        oExtra.id,
        { grams: 200, ingredients: {} },
        '2026-12-28T11:20:00+08:00',
        catalog,
        beforeExpiry
      );
      const stored = db.get('SELECT expires_at FROM inventory_reservations WHERE order_id = ?', [oExtra.id]);
      assert.equal(stored.expires_at, '2026-12-28T03:20:00.000Z', 'reserveOrderUsage 必须将合法时区偏移规范化为 UTC ISO-8601 存储');

      // 无时区非法字符串必须拒绝写入
      assert.throws(
        () => invRepo.reserveOrderUsage(DEFAULT_ORG_ID, 'longxu', oExtra.id, { grams: 200, ingredients: {} }, '2026-12-28T11:20:00', catalog, beforeExpiry),
        err => err.status === 400
      );
      assert.equal(isReservationExpired('2026-12-28T11:15:00+08:00', beforeExpiry), false);
      assert.equal(isReservationExpired('2026-12-27T19:15:00-08:00', beforeExpiry), false);
      assert.equal(isReservationExpired('2026-12-28T03:15:00Z', exactExpiry), true);
      assert.equal(isReservationExpired('2026-12-28T11:15:00+08:00', afterExpiry), true);
      assert.equal(normalizeReservationExpiresAt('2026-12-28T11:15:00+08:00').iso, '2026-12-28T03:15:00.000Z');
    } finally {
      db.close();
    }
  }
});

test('PR18 P1-04-R3 Schema指纹精确过滤SQLite内部对象：普通与sqlite前缀额外对象全拦截且原库不变，合法内部对象与历史版本不误报', t => {
  const dir = makeTempDir('xunwei-p104-r3-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  const targetDbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: targetDbPath, now: clock }).ok, true);
  const validBackup = runSqliteBackup({ source: targetDbPath, backupDir, now: clock });
  const targetHashBefore = sha256File(targetDbPath);

  const baselineVerified = verifySqliteBackup(validBackup.backupPath);
  const baselineFingerprint = baselineVerified.schemaFingerprint;
  assert.equal(baselineFingerprint.length, 64);

  const cloneMutateAndSign = (name, mutator, baseBackupPath = validBackup.backupPath) => {
    const tmp = join(dir, `${name}.sqlite`);
    writeFileSync(tmp, readFileSync(baseBackupPath));
    const db = new DatabaseSync(tmp);
    try {
      mutator(db);
    } finally {
      db.close();
    }
    return makeSignedSqliteCopy(tmp, backupDir, name);
  };

  // 1) 非系统额外对象（涵盖普通命名与原先被 NOT LIKE 'sqlite_%' 未转义通配符漏放的 sqlite 前缀命名）必须改变指纹并被明确拒绝且原库不变
  const extraObjectCases = [
    {
      name: 'plain-test-view',
      label: '普通额外视图 v_test_orders',
      ddl: 'CREATE VIEW v_test_orders AS SELECT id, store_id FROM orders;',
      expectedKind: 'unexpected_views',
      expectedObject: ['views', 'v_test_orders'],
    },
    {
      name: 'sqlite-prefix-view-no-underscore',
      label: 'sqlite前缀非系统视图 sqliteview（绕过未转义 LIKE sqlite_%）',
      ddl: 'CREATE VIEW sqliteview AS SELECT id FROM orders;',
      expectedKind: 'unexpected_views',
      expectedObject: ['views', 'sqliteview'],
    },
    {
      name: 'sqlite1-prefix-view',
      label: 'sqlite1_test_view 非系统视图',
      ddl: 'CREATE VIEW sqlite1_test_view AS SELECT 1 AS ok;',
      expectedKind: 'unexpected_views',
      expectedObject: ['views', 'sqlite1_test_view'],
    },
    {
      name: 'sqlitex-extra-table',
      label: 'sqlitex_extra 非系统额外表',
      ddl: 'CREATE TABLE sqlitex_extra (id INTEGER PRIMARY KEY, note TEXT);',
      expectedKind: 'unexpected_tables',
      expectedObject: ['tables', 'sqlitex_extra'],
    },
    {
      name: 'sqliteidx-extra-index',
      label: 'sqliteidx_orders 非系统额外索引',
      ddl: 'CREATE INDEX sqliteidx_orders ON orders (status);',
      expectedKind: 'unexpected_indexes',
      expectedObject: ['indexes', 'sqliteidx_orders'],
    },
    {
      name: 'sqlitetrg-extra-trigger',
      label: 'sqlitetrg_orders 非系统额外触发器',
      ddl: 'CREATE TRIGGER sqlitetrg_orders AFTER INSERT ON orders BEGIN SELECT 1; END;',
      expectedKind: 'unexpected_triggers',
      expectedObject: ['triggers', 'sqlitetrg_orders'],
    },
  ];

  const seenFingerprints = new Set([baselineFingerprint]);
  for (const tc of extraObjectCases) {
    const signed = cloneMutateAndSign(tc.name, db => {
      db.exec(tc.ddl);
    });

    // 验证额外对象确实进入了规范化 Schema 并改变了 Fingerprint
    const ro = openReadOnlyDatabase({ path: signed });
    try {
      const actualSchema = extractCanonicalDatabaseSchema(ro);
      assert.ok(
        Object.prototype.hasOwnProperty.call(actualSchema[tc.expectedObject[0]], tc.expectedObject[1]),
        `场景「${tc.label}」必须进入 canonical.${tc.expectedObject[0]}`
      );
      assert.notEqual(actualSchema.fingerprint, baselineFingerprint, `场景「${tc.label}」必须产生不同的 Schema Fingerprint`);
      seenFingerprints.add(actualSchema.fingerprint);
    } finally {
      ro.close();
    }

    // verifySqliteBackup 与 runSqliteRestore 均明确拒绝，且原目标库字节未变
    assert.throws(
      () => verifySqliteBackup(signed),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' &&
        err.details?.mismatches?.some(m => m.kind === tc.expectedKind),
      `verifySqliteBackup 必须拒绝「${tc.label}」`
    );
    assert.throws(
      () => runSqliteRestore({ from: signed, target: targetDbPath, backupDir, now: clock }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH',
      `runSqliteRestore 必须拒绝「${tc.label}」`
    );
    assert.equal(sha256File(targetDbPath), targetHashBefore, `场景「${tc.label}」拒绝恢复后原库必须完全未变`);
  }
  assert.equal(seenFingerprints.size, extraObjectCases.length + 1, '每类额外非系统结构必须产生唯一不同的指纹');

  // 2) 合法 SQLite 真正内部对象不误报：ANALYZE 生成 sqlite_stat1 后指纹不变且验证/恢复 PASS
  {
    const analyzedSigned = cloneMutateAndSign('analyzed-valid', db => {
      db.exec('ANALYZE;');
      const stat1 = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name = 'sqlite_stat1'").get();
      assert.ok(stat1, 'ANALYZE 应生成真实内部表 sqlite_stat1');
      assert.equal(isSqliteInternalObject(stat1), true);
    });
    const ro = openReadOnlyDatabase({ path: analyzedSigned });
    try {
      const analyzedSchema = extractCanonicalDatabaseSchema(ro);
      assert.equal(analyzedSchema.fingerprint, baselineFingerprint, '合法内部表 sqlite_stat1 不得影响 Schema Fingerprint');
      assert.equal(Object.prototype.hasOwnProperty.call(analyzedSchema.tables, 'sqlite_stat1'), false);
    } finally {
      ro.close();
    }
    const verified = verifySqliteBackup(analyzedSigned);
    assert.equal(verified.ok, true);
    assert.equal(verified.schemaFingerprint, baselineFingerprint);

    // 非系统对象绝不被误判为 SQLite 内部对象
    assert.equal(isSqliteInternalObject({ type: 'view', name: 'sqliteview', tbl_name: 'sqliteview', sql: 'CREATE VIEW sqliteview AS SELECT 1' }), false);
    assert.equal(isSqliteInternalObject({ type: 'view', name: 'sqlite_fake', tbl_name: 'sqlite_fake', sql: 'CREATE VIEW sqlite_fake AS SELECT 1' }), false);
    assert.equal(isSqliteInternalObject({ type: 'trigger', name: 'sqlite_fake_trg', tbl_name: 'orders', sql: 'CREATE TRIGGER sqlite_fake_trg AFTER INSERT ON orders BEGIN SELECT 1; END' }), false);
    assert.equal(isSqliteInternalObject({ type: 'table', name: 'sqlite_stat1', tbl_name: 'sqlite_stat1', sql: 'CREATE TABLE sqlite_stat1(hacked TEXT)' }), false);
    assert.equal(isSqliteInternalObject({ type: 'index', name: 'sqlite_autoindex_orders_99', tbl_name: 'orders', sql: 'CREATE INDEX sqlite_autoindex_orders_99 ON orders(status)' }), false);
    assert.equal(isSqliteInternalObject({ type: 'index', name: 'sqlite_autoindex_orders_1', tbl_name: 'orders', sql: null }), true);
  }

  // 3) 迁移版本演进（含迁移定义的业务视图与 AUTOINCREMENT 表生成的 sqlite_sequence）：
  //    - 合法 sqlite_sequence 不误报；
  //    - 增/删/改业务视图均产生指纹差异并拒绝；
  //    - 历史 v10 备份在 v11 迁移目录下不误报且可验证/恢复。
  {
    const migDirV9 = join(dir, 'migrations-v10-view-seq');
    mkdirSync(migDirV9, { recursive: true });
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter(x => x.endsWith('.sql')).sort()) {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(migDirV9, f));
    }
    writeFileSync(
      join(migDirV9, '011_view_and_seq.sql'),
      `CREATE TABLE ext_seq_log (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
        note TEXT NOT NULL
      );
      CREATE VIEW v_open_orders AS
      SELECT id, store_id, status FROM orders WHERE status = 'pending_payment';
      `
    );

    // 历史 v10 备份在 v11 迁移目录下仍通过校验且不误报
    const histCheck = verifySqliteBackup(validBackup.backupPath, { migrationsDir: migDirV9 });
    assert.equal(histCheck.ok, true);
    assert.equal(histCheck.schemaVersion, 10);
    assert.equal(histCheck.isHistoricalSchemaVersion, true);

    // 升级独立库至 v11，插入一行触发真实 sqlite_sequence，并执行 ANALYZE 生成 sqlite_stat1
    const v9DbPath = join(dir, 'v10-env.sqlite');
    assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: v9DbPath, now: clock }).ok, true);
    const v9Db = openDatabase({ path: v9DbPath });
    try {
      const mRes = runMigrations(v9Db, { migrationsDir: migDirV9, now: () => clock });
      assert.equal(mRes.currentVersion, 11);
      v9Db.run("INSERT INTO ext_seq_log (note) VALUES ('trigger sqlite_sequence')");
      v9Db.exec('ANALYZE;');
      const seqRow = v9Db.get("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name = 'sqlite_sequence'");
      assert.ok(seqRow, 'AUTOINCREMENT 写入后应存在真实 sqlite_sequence');
      assert.equal(isSqliteInternalObject(seqRow), true);
    } finally {
      v9Db.close();
    }

    const v9Bak = runSqliteBackup({ source: v9DbPath, backupDir, migrationsDir: migDirV9, now: clock });
    const v9Verified = verifySqliteBackup(v9Bak.backupPath, { migrationsDir: migDirV9 });
    assert.equal(v9Verified.ok, true, '含合法 sqlite_sequence 与 sqlite_stat1 的 v9 备份必须通过验证');
    assert.notEqual(v9Verified.schemaFingerprint, baselineFingerprint, 'v9 新增表与视图必须产生与 v8 不同的指纹');

    // 修改迁移定义的业务视图 -> 指纹变化且拒绝
    const modifiedViewBak = cloneMutateAndSign('v9-modified-view', db => {
      db.exec('DROP VIEW v_open_orders;');
      db.exec("CREATE VIEW v_open_orders AS SELECT id, store_id, status FROM orders WHERE status = 'paid';");
    }, v9Bak.backupPath);
    assert.throws(
      () => verifySqliteBackup(modifiedViewBak, { migrationsDir: migDirV9 }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' && err.details?.mismatches?.some(m => m.kind === 'view_mismatch')
    );

    // 删除迁移定义的业务视图 -> 指纹变化且拒绝
    const droppedViewBak = cloneMutateAndSign('v9-dropped-view', db => {
      db.exec('DROP VIEW v_open_orders;');
    }, v9Bak.backupPath);
    assert.throws(
      () => verifySqliteBackup(droppedViewBak, { migrationsDir: migDirV9 }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' && err.details?.mismatches?.some(m => m.kind === 'missing_views')
    );
  }
});

test('PR18 P1-04-R4 Schema对象映射无原型字典与指纹边界：__proto__/constructor等JS内置属性冲突对象名全类进入指纹且拒绝恢复、原库不变', t => {
  const dir = makeTempDir('xunwei-p104-r4-extra-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  const targetDbPath = join(dir, 'pilot.sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: targetDbPath, now: clock }).ok, true);
  const validBackup = runSqliteBackup({ source: targetDbPath, backupDir, now: clock });
  const targetHashBefore = sha256File(targetDbPath);

  let baselineSchema;
  const baselineRo = openReadOnlyDatabase({ path: validBackup.backupPath });
  try {
    baselineSchema = extractCanonicalDatabaseSchema(baselineRo);
  } finally {
    baselineRo.close();
  }
  assert.equal(Object.getPrototypeOf(baselineSchema.tables), null, 'tables 映射必须为无原型字典');
  assert.equal(Object.getPrototypeOf(baselineSchema.indexes), null, 'indexes 映射必须为无原型字典');
  assert.equal(Object.getPrototypeOf(baselineSchema.triggers), null, 'triggers 映射必须为无原型字典');
  assert.equal(Object.getPrototypeOf(baselineSchema.views), null, 'views 映射必须为无原型字典');
  assert.equal(baselineSchema.fingerprint.length, 64);

  // isSqliteInternalObject 对 JS 内置属性冲突名称一律返回 false
  for (const reservedName of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'toJSON']) {
    for (const type of ['table', 'index', 'trigger', 'view']) {
      assert.equal(
        isSqliteInternalObject({ type, name: reservedName, tbl_name: reservedName, sql: `CREATE ${type.toUpperCase()} "${reservedName}" (id INT)` }),
        false,
        `isSqliteInternalObject 不得误判冲突名 ${type}:${reservedName}`
      );
    }
  }

  const cloneMutateAndSign = (name, mutator, baseBackupPath = validBackup.backupPath) => {
    const tmp = join(dir, `${name}.sqlite`);
    writeFileSync(tmp, readFileSync(baseBackupPath));
    const db = new DatabaseSync(tmp);
    try {
      mutator(db);
    } finally {
      db.close();
    }
    return makeSignedSqliteCopy(tmp, backupDir, name);
  };

  // 覆盖表 / 索引 / 触发器 / 视图四类 × JS 内置属性冲突合法对象名（__proto__ / constructor / toString / valueOf / hasOwnProperty / toJSON）
  const collidingCases = [
    {
      id: 'table-proto',
      category: 'tables',
      objName: '__proto__',
      expectedKind: 'unexpected_tables',
      ddl: 'CREATE TABLE "__proto__" (id INTEGER PRIMARY KEY, note TEXT);',
    },
    {
      id: 'table-constructor',
      category: 'tables',
      objName: 'constructor',
      expectedKind: 'unexpected_tables',
      ddl: 'CREATE TABLE "constructor" (id INTEGER PRIMARY KEY, note TEXT);',
    },
    {
      id: 'table-toString',
      category: 'tables',
      objName: 'toString',
      expectedKind: 'unexpected_tables',
      ddl: 'CREATE TABLE "toString" (id INTEGER PRIMARY KEY, note TEXT);',
    },
    {
      id: 'table-hasOwnProperty',
      category: 'tables',
      objName: 'hasOwnProperty',
      expectedKind: 'unexpected_tables',
      ddl: 'CREATE TABLE "hasOwnProperty" (id INTEGER PRIMARY KEY, note TEXT);',
    },
    {
      id: 'table-toJSON',
      category: 'tables',
      objName: 'toJSON',
      expectedKind: 'unexpected_tables',
      ddl: 'CREATE TABLE "toJSON" (id INTEGER PRIMARY KEY, note TEXT);',
    },
    {
      id: 'index-proto',
      category: 'indexes',
      objName: '__proto__',
      expectedKind: 'unexpected_indexes',
      ddl: 'CREATE INDEX "__proto__" ON orders (status);',
    },
    {
      id: 'index-constructor',
      category: 'indexes',
      objName: 'constructor',
      expectedKind: 'unexpected_indexes',
      ddl: 'CREATE INDEX "constructor" ON orders (status);',
    },
    {
      id: 'index-valueOf',
      category: 'indexes',
      objName: 'valueOf',
      expectedKind: 'unexpected_indexes',
      ddl: 'CREATE INDEX "valueOf" ON orders (status);',
    },
    {
      id: 'trigger-proto',
      category: 'triggers',
      objName: '__proto__',
      expectedKind: 'unexpected_triggers',
      ddl: 'CREATE TRIGGER "__proto__" AFTER INSERT ON orders BEGIN SELECT 1; END;',
    },
    {
      id: 'trigger-constructor',
      category: 'triggers',
      objName: 'constructor',
      expectedKind: 'unexpected_triggers',
      ddl: 'CREATE TRIGGER "constructor" AFTER INSERT ON orders BEGIN SELECT 1; END;',
    },
    {
      id: 'trigger-toString',
      category: 'triggers',
      objName: 'toString',
      expectedKind: 'unexpected_triggers',
      ddl: 'CREATE TRIGGER "toString" AFTER INSERT ON orders BEGIN SELECT 1; END;',
    },
    {
      id: 'view-proto',
      category: 'views',
      objName: '__proto__',
      expectedKind: 'unexpected_views',
      ddl: 'CREATE VIEW "__proto__" AS SELECT id FROM orders;',
    },
    {
      id: 'view-constructor',
      category: 'views',
      objName: 'constructor',
      expectedKind: 'unexpected_views',
      ddl: 'CREATE VIEW "constructor" AS SELECT id FROM orders;',
    },
    {
      id: 'view-hasOwnProperty',
      category: 'views',
      objName: 'hasOwnProperty',
      expectedKind: 'unexpected_views',
      ddl: 'CREATE VIEW "hasOwnProperty" AS SELECT id FROM orders;',
    },
    {
      id: 'view-toJSON',
      category: 'views',
      objName: 'toJSON',
      expectedKind: 'unexpected_views',
      ddl: 'CREATE VIEW "toJSON" AS SELECT id FROM orders;',
    },
  ];

  const seenFingerprints = new Set([baselineSchema.fingerprint]);
  for (const tc of collidingCases) {
    const signed = cloneMutateAndSign(tc.id, db => {
      db.exec(tc.ddl);
    });

    const ro = openReadOnlyDatabase({ path: signed });
    let actualSchema;
    try {
      actualSchema = extractCanonicalDatabaseSchema(ro);
    } finally {
      ro.close();
    }

    assert.equal(Object.getPrototypeOf(actualSchema[tc.category]), null, `${tc.id}: ${tc.category} 必须保持无原型`);
    assert.equal(Object.hasOwn(actualSchema[tc.category], tc.objName), true, `${tc.id}: 冲突对象名必须作为自有属性进入 ${tc.category}`);
    assert.notEqual(actualSchema.fingerprint, baselineSchema.fingerprint, `${tc.id}: 冲突对象名必须改变 Schema Fingerprint`);
    seenFingerprints.add(actualSchema.fingerprint);

    // compareCanonicalSchemas 必须准确识别出对应的 unexpected_* 及准确名称（不得被 Object.prototype 遮蔽）
    const diff = compareCanonicalSchemas(baselineSchema, actualSchema);
    assert.equal(diff.ok, false, `${tc.id}: compareCanonicalSchemas 必须判定不通过`);
    const matched = diff.mismatches.find(m => m.kind === tc.expectedKind);
    assert.ok(matched, `${tc.id}: 必须产出 ${tc.expectedKind}（实际: ${JSON.stringify(diff.mismatches)}）`);
    assert.ok(matched.names.includes(tc.objName), `${tc.id}: mismatch.names 必须包含 ${tc.objName}`);

    // verifySqliteBackup 与 runSqliteRestore 均明确拒绝，且原目标库字节完全未变
    assert.throws(
      () => verifySqliteBackup(signed),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' &&
        err.details?.mismatches?.some(m => m.kind === tc.expectedKind && m.names?.includes(tc.objName)),
      `${tc.id}: verifySqliteBackup 必须拒绝并给出精确 mismatch`
    );
    assert.throws(
      () => runSqliteRestore({ from: signed, target: targetDbPath, backupDir, now: clock }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH',
      `${tc.id}: runSqliteRestore 必须拒绝恢复`
    );
    assert.equal(sha256File(targetDbPath), targetHashBefore, `${tc.id}: 拒绝恢复后原库字节必须完全不变`);
  }
  assert.equal(seenFingerprints.size, collidingCases.length + 1, '全部冲突名场景必须各自产生唯一不同的指纹');
});

test('PR18 P1-04-R4 冲突名迁移合法通过/缺失与修改拦截、自有属性存在性直调边界及内部对象与历史版本不误报', t => {
  const dir = makeTempDir('xunwei-p104-r4-mig-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { state, clock } = buildRichStateWithHoldsAndReceipts();
  const jsonPath = join(dir, 'demo.json');
  const v8DbPath = join(dir, 'v8-pilot.sqlite');
  const v9DbPath = join(dir, 'v9-pilot.sqlite');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(state, null, 2));

  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: v8DbPath, now: clock }).ok, true);
  const v8Bak = runSqliteBackup({ source: v8DbPath, backupDir, now: clock });

  // 构造含冲突对象名（表 constructor、索引 __proto__、触发器 toString、视图 hasOwnProperty）及 AUTOINCREMENT 表的 v10 迁移
  const migDirV9 = join(dir, 'migrations-v10-proto-names');
  mkdirSync(migDirV9, { recursive: true });
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter(x => x.endsWith('.sql')).sort()) {
    copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(migDirV9, f));
  }
  writeFileSync(
    join(migDirV9, '011_proto_name_boundary.sql'),
    `CREATE TABLE "constructor" (
      seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
      note TEXT NOT NULL
    );
    CREATE INDEX "__proto__" ON orders (status);
    CREATE TRIGGER "toString" AFTER INSERT ON "constructor" BEGIN SELECT 1; END;
    CREATE VIEW "hasOwnProperty" AS SELECT id, status FROM orders;
    `
  );

  // 1) 历史 v10 备份在 v11 迁移目录下不误报
  const histVerified = verifySqliteBackup(v8Bak.backupPath, { migrationsDir: migDirV9 });
  assert.equal(histVerified.ok, true);
  assert.equal(histVerified.schemaVersion, 10);
  assert.equal(histVerified.isHistoricalSchemaVersion, true);

  // 2) 合法 v11 备份（同时含 sqlite_sequence 与 ANALYZE 生成的 sqlite_stat1）必须校验通过且不误报
  assert.equal(importJsonToSqlite({ source: jsonPath, dbPath: v9DbPath, now: clock }).ok, true);
  const v9Db = openDatabase({ path: v9DbPath });
  try {
    const mRes = runMigrations(v9Db, { migrationsDir: migDirV9, now: () => clock });
    assert.equal(mRes.currentVersion, 11);
    v9Db.run(`INSERT INTO "constructor" (note) VALUES ('seed-seq')`);
    v9Db.exec('ANALYZE;');
    assert.ok(v9Db.get("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'"));
    assert.ok(v9Db.get("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'"));
  } finally {
    v9Db.close();
  }
  const v9Bak = runSqliteBackup({ source: v9DbPath, backupDir, migrationsDir: migDirV9, now: clock });
  const v9HashBefore = sha256File(v9DbPath);
  const v9Verified = verifySqliteBackup(v9Bak.backupPath, { migrationsDir: migDirV9 });
  assert.equal(v9Verified.ok, true, '含冲突对象名与合法 sqlite_sequence/sqlite_stat1 的 v9 备份必须通过验证');

  const v9Ro = openReadOnlyDatabase({ path: v9Bak.backupPath });
  let v9Schema;
  try {
    v9Schema = extractCanonicalDatabaseSchema(v9Ro);
  } finally {
    v9Ro.close();
  }
  assert.equal(Object.hasOwn(v9Schema.tables, 'constructor'), true);
  assert.equal(Object.hasOwn(v9Schema.indexes, '__proto__'), true);
  assert.equal(Object.hasOwn(v9Schema.triggers, 'toString'), true);
  assert.equal(Object.hasOwn(v9Schema.views, 'hasOwnProperty'), true);
  assert.equal(Object.hasOwn(v9Schema.tables, 'sqlite_sequence'), false);
  assert.equal(Object.hasOwn(v9Schema.tables, 'sqlite_stat1'), false);

  const cloneMutateAndSign = (name, mutator) => {
    const tmp = join(dir, `${name}.sqlite`);
    writeFileSync(tmp, readFileSync(v9Bak.backupPath));
    const db = new DatabaseSync(tmp);
    try {
      mutator(db);
    } finally {
      db.close();
    }
    return makeSignedSqliteCopy(tmp, backupDir, name);
  };

  // 3) 缺失或篡改迁移声明的冲突名对象均必须精准报对应 missing_* / *_mismatch 并拒绝恢复且原库不变
  const dropCases = [
    {
      name: 'drop-proto-index',
      ddl: 'DROP INDEX "__proto__";',
      expectedKind: 'missing_indexes',
      expectedName: '__proto__',
    },
    {
      name: 'drop-toString-trigger',
      ddl: 'DROP TRIGGER "toString";',
      expectedKind: 'missing_triggers',
      expectedName: 'toString',
    },
    {
      name: 'drop-hasOwnProperty-view',
      ddl: 'DROP VIEW "hasOwnProperty";',
      expectedKind: 'missing_views',
      expectedName: 'hasOwnProperty',
    },
  ];
  for (const dc of dropCases) {
    const broken = cloneMutateAndSign(dc.name, db => db.exec(dc.ddl));
    assert.throws(
      () => verifySqliteBackup(broken, { migrationsDir: migDirV9 }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' &&
        err.details?.mismatches?.some(m => m.kind === dc.expectedKind && m.names?.includes(dc.expectedName)),
      `${dc.name}: 必须识别缺失 ${dc.expectedKind}:${dc.expectedName}`
    );
    assert.throws(
      () => runSqliteRestore({ from: broken, target: v9DbPath, backupDir, migrationsDir: migDirV9, now: clock }),
      err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH'
    );
    assert.equal(sha256File(v9DbPath), v9HashBefore);
  }

  // 修改冲突名视图定义
  const modView = cloneMutateAndSign('mod-hasOwnProperty-view', db => {
    db.exec('DROP VIEW "hasOwnProperty";');
    db.exec(`CREATE VIEW "hasOwnProperty" AS SELECT id FROM orders WHERE status = 'paid';`);
  });
  assert.throws(
    () => verifySqliteBackup(modView, { migrationsDir: migDirV9 }),
    err => err.code === 'ERR_SQLITE_SCHEMA_MISMATCH' &&
      err.details?.mismatches?.some(m => m.kind === 'view_mismatch' && m.view === 'hasOwnProperty')
  );

  // 删除冲突名表 constructor：verifySqliteBackup 拒绝，且 compareCanonicalSchemas 精确报告 missing_tables: ['constructor']
  const dropTable = cloneMutateAndSign('drop-constructor-table', db => {
    db.exec('DROP TRIGGER "toString";');
    db.exec('DROP TABLE "constructor";');
  });
  assert.throws(() => verifySqliteBackup(dropTable, { migrationsDir: migDirV9 }));
  const dropTableRo = openReadOnlyDatabase({ path: dropTable });
  try {
    const brokenSchema = extractCanonicalDatabaseSchema(dropTableRo);
    const diff = compareCanonicalSchemas(v9Schema, brokenSchema);
    assert.equal(diff.ok, false);
    assert.ok(diff.mismatches.some(m => m.kind === 'missing_tables' && m.names?.includes('constructor')));
    assert.ok(diff.mismatches.some(m => m.kind === 'missing_triggers' && m.names?.includes('toString')));
  } finally {
    dropTableRo.close();
  }

  // 4) 直接调用 compareCanonicalSchemas 时即使入参是普通对象 {} 或 Map，自有属性存在性判断也不得受原型链污染
  const plainExpected = {
    tables: { constructor: { columns: [], foreignKeys: [], uniqueConstraints: [], sql: 'CREATE TABLE "constructor"(ID INT)' } },
    indexes: { toString: { table: 'orders', unique: false, partial: false, columns: [], sql: 'CREATE INDEX "toString" ON ORDERS(STATUS)' } },
    triggers: { valueOf: { table: 'orders', sql: 'CREATE TRIGGER "valueOf" AFTER INSERT ON ORDERS BEGIN SELECT 1; END' } },
    views: { hasOwnProperty: { sql: 'CREATE VIEW "hasOwnProperty" AS SELECT 1' } },
    fingerprint: 'exp-fp',
  };
  const plainEmptyActual = {
    tables: {},
    indexes: {},
    triggers: {},
    views: {},
    fingerprint: 'act-fp',
  };
  const missingDiff = compareCanonicalSchemas(plainExpected, plainEmptyActual);
  assert.equal(missingDiff.ok, false);
  assert.ok(missingDiff.mismatches.some(m => m.kind === 'missing_tables' && m.names.includes('constructor')));
  assert.ok(missingDiff.mismatches.some(m => m.kind === 'missing_indexes' && m.names.includes('toString')));
  assert.ok(missingDiff.mismatches.some(m => m.kind === 'missing_triggers' && m.names.includes('valueOf')));
  assert.ok(missingDiff.mismatches.some(m => m.kind === 'missing_views' && m.names.includes('hasOwnProperty')));

  const extraDiff = compareCanonicalSchemas(plainEmptyActual, plainExpected);
  assert.equal(extraDiff.ok, false);
  assert.ok(extraDiff.mismatches.some(m => m.kind === 'unexpected_tables' && m.names.includes('constructor')));
  assert.ok(extraDiff.mismatches.some(m => m.kind === 'unexpected_indexes' && m.names.includes('toString')));
  assert.ok(extraDiff.mismatches.some(m => m.kind === 'unexpected_triggers' && m.names.includes('valueOf')));
  assert.ok(extraDiff.mismatches.some(m => m.kind === 'unexpected_views' && m.names.includes('hasOwnProperty')));

  const mapExpected = {
    tables: new Map([['__proto__', { columns: [], foreignKeys: [], uniqueConstraints: [], sql: 'CREATE TABLE "__proto__"(ID INT)' }]]),
    indexes: new Map(),
    triggers: new Map(),
    views: new Map(),
    fingerprint: 'map-exp',
  };
  const mapActual = {
    tables: new Map(),
    indexes: new Map([['__proto__', { table: 'orders', unique: false, partial: false, columns: [], sql: 'CREATE INDEX "__proto__" ON ORDERS(STATUS)' }]]),
    triggers: new Map(),
    views: new Map(),
    fingerprint: 'map-act',
  };
  const mapDiff = compareCanonicalSchemas(mapExpected, mapActual);
  assert.equal(mapDiff.ok, false);
  assert.ok(mapDiff.mismatches.some(m => m.kind === 'missing_tables' && m.names.includes('__proto__')));
  assert.ok(mapDiff.mismatches.some(m => m.kind === 'unexpected_indexes' && m.names.includes('__proto__')));
});
