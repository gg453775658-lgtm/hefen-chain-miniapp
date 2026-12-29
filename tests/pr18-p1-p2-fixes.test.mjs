import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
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
  JsonImportError,
  RollbackGateError,
  auditJsonSourceState,
  compareJsonAndSqlite,
  deriveStorageStatePath,
  importJsonToSqlite,
  inspectImportTarget,
  inspectRollbackGate,
  openDatabase,
  openReadOnlyDatabase,
  readStorageManifest,
  reconcileJsonAndSqlite,
  runMigrations,
  runSqliteBackup,
  runSqliteRestore,
  verifySqliteBackup,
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
    supplyApproval(state, po.id, { action: 'approve', reason: '同意' }, ts, catalog, 'hq/hq-demo');
    supplyPayment(state, storeId, po.id, { action: 'wallet' }, ts, catalog);
    supplyDispatch(state, po.id, { action: 'pack' }, ts, catalog, 'hq/hq-demo');
    supplyDispatch(state, po.id, { action: 'dispatch' }, ts, catalog, 'hq/hq-demo');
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
  supplyResolveDiscrepancy(state, po2.id, { action: 'reshipped', note: '安排补发' }, day2, catalog, 'hq/hq-demo');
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

  // 3) 未知未来迁移版本（version=9）
  {
    const signed = cloneAndMutateBackup('unknown-ver', db => {
      db.prepare('INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        9,
        '009_future_unknown.sql',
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
      now: () => clock,
    });
    srv.listen(0, '127.0.0.1', () => {
      process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n');
    });
    process.on('SIGTERM', () => srv.close(() => process.exit(0)));
  `;
  const srvChild = spawn(process.execPath, ['--input-type=module', '-e', serverScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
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
    supplyApproval(customState, cPo.id, { action: 'approve', reason: 'ok' }, ts, customCat, 'hq/hq-demo');
    supplyPayment(customState, 'longxu', cPo.id, { action: 'wallet' }, ts, customCat);
    supplyDispatch(customState, cPo.id, { action: 'pack' }, ts, customCat, 'hq/hq-demo');
    supplyDispatch(customState, cPo.id, { action: 'dispatch' }, ts, customCat, 'hq/hq-demo');
    supplyDispatch(customState, cPo.id, { action: 'arrive', nodeId: cPo.nodes[1].id }, ts, customCat, 'logistics/demo');
    supplyDispatch(customState, cPo.id, { action: 'deliver' }, ts, customCat, 'logistics/demo');
    const cRec = supplyReceipt(customState, 'longxu', cPo.id, { items: [{ productId: 'rice-pho', acceptedQty: 2 }], note: 'ok' }, ts, customCat, 'store/longxu');
    acceptProcurementStock(customState, cRec.order, cRec.accepted, ts, customCat, { receiptKey: cRec.receiptKey, receiptStage: 'initial' });

    // Full shortage (acceptedQty = 0) PO: valid with zero batches/movements
    const zeroPo = placeSupplyOrder(customState, 'wanxiu', { requestId: 'custom-po-zero', items: [{ productId: 'rice-pho', qty: 2 }] }, ts, customCat);
    supplyApproval(customState, zeroPo.id, { action: 'approve', reason: 'ok' }, ts, customCat, 'hq/hq-demo');
    supplyPayment(customState, 'wanxiu', zeroPo.id, { action: 'wallet' }, ts, customCat);
    supplyDispatch(customState, zeroPo.id, { action: 'pack' }, ts, customCat, 'hq/hq-demo');
    supplyDispatch(customState, zeroPo.id, { action: 'dispatch' }, ts, customCat, 'hq/hq-demo');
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
    const srv1 = createDemoServer({ db: drJson, sqlitePath: drSql, storageBackend: 'sqlite', now: () => clock });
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
    const srv2 = createDemoServer({ db: drJson, sqlitePath: drSql, storageBackend: 'sqlite', now: () => new Date(clock.getTime() + 2000) });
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
