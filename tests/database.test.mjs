import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_BUSY_TIMEOUT_MS,
  SqliteUnavailableError,
  assertSqliteAvailable,
  getSqliteEngineVersion,
  isRawDbInTransaction,
  isSqliteBusyError,
  openDatabase,
  retryOnSqliteBusy,
} from '../server/db/connection.mjs';
import {
  DEFAULT_MIGRATIONS_DIR,
  MigrationError,
  getMigrationStatus,
  listDatabaseTables,
  runMigrations,
} from '../server/db/migrate.mjs';
import {
  AsyncTransactionError,
  TransactionControlError,
  TransactionExpiredError,
  getTransactionDepth,
  isInTransaction,
  withTransaction,
} from '../server/db/transaction.mjs';
import { createStoresRepository } from '../server/db/repositories/stores.mjs';
import { createOrdersRepository } from '../server/db/repositories/orders.mjs';
import { createLedgerRepository } from '../server/db/repositories/ledger.mjs';
import {
  IdempotencyConflictError,
  computeRequestHash,
  createIdempotencyRepository,
} from '../server/db/repositories/idempotency.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_CORE_TABLES = [
  'audit_logs',
  'batch_movements',
  'discrepancy_events',
  'idempotency_keys',
  'ingredients',
  'inventory_balances',
  'inventory_batches',
  'inventory_movements',
  'inventory_reservations',
  'ledger_entries',
  'login_attempts',
  'order_events',
  'order_items',
  'orders',
  'organizations',
  'payment_intents',
  'payment_transactions',
  'permissions',
  'product_variants',
  'products',
  'purchase_approvals',
  'purchase_discrepancies',
  'purchase_items',
  'purchase_orders',
  'purchase_receipts',
  'receipt_items',
  'recipe_items',
  'recipes',
  'refunds',
  'role_permissions',
  'roles',
  'schema_migrations',
  'sessions',
  'settlement_batches',
  'settlement_items',
  'settlement_reversals',
  'shipments',
  'store_products',
  'stores',
  'user_identities',
  'user_invites',
  'user_role_scopes',
  'users',
];

function makeTempDir(prefix = 'xunwei-db-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedTwoStores(db) {
  const storesRepo = createStoresRepository(db);
  const ts = new Date('2026-12-28T02:00:00.000Z');
  const now = ts.toISOString();
  const org = storesRepo.createOrganization(
    { id: 'org-hq', code: 'HQ', name: '河粉工厂总部', orgType: 'headquarters' },
    ts
  );
  const storeA = storesRepo.createStore(
    { id: 'store-longxu', organizationId: org.id, code: 'LX01', name: '梧州龙圩店', storeType: 'direct' },
    ts
  );
  const storeB = storesRepo.createStore(
    { id: 'store-wanxiu', organizationId: org.id, code: 'WX01', name: '梧州万秀店', storeType: 'direct' },
    ts
  );
  db.run(
    `INSERT INTO products (id, organization_id, sku_code, name, category, base_price_fen, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['prod-beef', org.id, 'SKU-BEEF', '招牌鲜汤牛肉河粉', '招牌汤粉', 1800, now, now]
  );
  db.run(
    `INSERT INTO ingredients (id, organization_id, code, name, unit, unit_type, low_stock_threshold, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['ing-rice', org.id, 'ING-RICE', '鲜切河粉', '克', 'gram', 600, now, now]
  );
  db.run(
    `INSERT INTO ingredients (id, organization_id, code, name, unit, unit_type, low_stock_threshold, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['ing-beef', org.id, 'ING-BEEF', '黄牛肉片', '克', 'gram', 400, now, now]
  );
  return { org, storeA, storeB, ts };
}

function seedPurchaseOrderWithReceipt(db, {
  orgId,
  storeId,
  poId,
  poNo,
  shipmentId,
  shipmentNo,
  receiptId,
  stage = 'initial',
  totalFen = 4800,
  now = '2026-12-28T02:00:00.000Z',
}) {
  const existingPo = db.get('SELECT id FROM purchase_orders WHERE id = ?', [poId]);
  if (!existingPo) {
    db.run(
      `INSERT INTO purchase_orders (
        id, organization_id, store_id, po_no, business_date, delivery_date, total_fen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [poId, orgId, storeId, poNo, '2026-12-28', '2026-12-29', totalFen, now, now]
    );
  }
  db.run(
    `INSERT INTO shipments (
      id, purchase_order_id, store_id, stage, shipment_no, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [shipmentId, poId, storeId, stage, shipmentNo, 'delivered', now, now]
  );
  db.run(
    `INSERT INTO purchase_receipts (
      id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [receiptId, poId, storeId, shipmentId, stage, 'received', '2026-12-29', now, now]
  );
}

test('XW-501 连接与 PRAGMA：文件库启用 WAL/foreign_keys/FULL/有界 busy_timeout 并可查询 SQLite 引擎版本', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'nested', 'xunwei.sqlite');
  let db;
  try {
    db = openDatabase({ path: dbPath, busyTimeoutMs: 4000 });
    const info = db.getInfo();
    assert.equal(info.path, dbPath);
    assert.equal(info.inMemory, false);
    assert.equal(info.pragmas.journalMode, 'wal');
    assert.equal(info.pragmas.foreignKeys, true);
    assert.equal(info.pragmas.synchronous, 'FULL');
    assert.equal(info.pragmas.synchronousCode, 2);
    assert.equal(info.pragmas.busyTimeoutMs, 4000);
    assert.match(info.sqliteVersion, /^\d+\.\d+\.\d+/);
    assert.equal(getSqliteEngineVersion(db), info.sqliteVersion);

    // 非法或无界 busy_timeout 必须拒绝
    assert.throws(() => openDatabase({ path: ':memory:', busyTimeoutMs: 0 }), RangeError);
    assert.throws(() => openDatabase({ path: ':memory:', busyTimeoutMs: -1 }), RangeError);
    assert.throws(() => openDatabase({ path: ':memory:', busyTimeoutMs: 999999 }), RangeError);
    assert.throws(() => openDatabase({ path: ':memory:', busyTimeoutMs: Number.POSITIVE_INFINITY }), RangeError);

    // node:sqlite 不可用时抛明确错误，注明所需 Node 版本，不静默降级
    assert.throws(
      () =>
        assertSqliteAvailable({
          sqliteModule: null,
          loadError: new Error('No such built-in module: node:sqlite'),
          nodeVersion: 'v20.18.0',
        }),
      err => {
        assert.equal(err instanceof SqliteUnavailableError, true);
        assert.equal(err.code, 'ERR_SQLITE_UNAVAILABLE');
        assert.match(err.message, /node:sqlite/);
        assert.match(err.message, /v20\.18\.0/);
        assert.match(err.message, /22\.13/);
        assert.match(err.message, /静默降级/);
        return true;
      }
    );
    assert.equal(DEFAULT_BUSY_TIMEOUT_MS, 5000);
  } finally {
    if (db) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('XW-501 迁移框架：001~010 全量建表、重复运行幂等、STRICT 类型校验、篡改校验值与坏 SQL 拒绝启动', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'migrate.sqlite');
  const migCopyDir = join(dir, 'migrations');
  cpSync(DEFAULT_MIGRATIONS_DIR, migCopyDir, { recursive: true });

  let db;
  try {
    db = openDatabase({ path: dbPath });

    // 首次迁移
    const first = runMigrations(db, { migrationsDir: migCopyDir });
    assert.equal(first.currentVersion, 10);
    assert.equal(first.applied.length, 10);
    assert.equal(first.skipped.length, 0);
    assert.equal(first.totalApplied, 10);

    // 全部 42 张业务表 + schema_migrations 共 43 张表齐全
    const tables = listDatabaseTables(db);
    assert.deepEqual(tables, EXPECTED_CORE_TABLES);

    // 重复执行完全幂等
    const second = runMigrations(db, { migrationsDir: migCopyDir });
    assert.equal(second.currentVersion, 10);
    assert.equal(second.applied.length, 0);
    assert.equal(second.skipped.length, 10);

    const status = getMigrationStatus(db, { migrationsDir: migCopyDir });
    assert.equal(status.currentVersion, 10);
    assert.equal(status.appliedCount, 10);
    assert.equal(status.pendingCount, 0);

    // STRICT 强类型生效：整数金额字段写入非整数小数或文本必须被拒绝
    const now = '2026-12-28T02:00:00.000Z';
    db.run(
      `INSERT INTO organizations (id, code, name, org_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['org-strict', 'STRICT', '严格校验主体', 'headquarters', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO products (id, organization_id, sku_code, name, category, base_price_fen, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['p-bad-float', 'org-strict', 'SKU-BAD-1', '测试粉', '汤粉', 18.5, now, now]
        ),
      /cannot store REAL value in INTEGER column/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO products (id, organization_id, sku_code, name, category, base_price_fen, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['p-bad-text', 'org-strict', 'SKU-BAD-2', '测试粉', '汤粉', 'not-a-number', now, now]
        ),
      /cannot store TEXT value in INTEGER column/i
    );

    // 篡改已执行的迁移文件：校验值不符必须拒绝启动
    const mig001Path = join(migCopyDir, '001_organizations_stores.sql');
    const orig001 = readFileSync(mig001Path, 'utf8');
    writeFileSync(mig001Path, orig001 + '\n-- tampered\n', 'utf8');
    assert.throws(
      () => runMigrations(db, { migrationsDir: migCopyDir }),
      err => {
        assert.equal(err instanceof MigrationError, true);
        assert.equal(err.code, 'ERR_MIGRATION_CHECKSUM_MISMATCH');
        return true;
      }
    );
    // 恢复原内容后通过
    writeFileSync(mig001Path, orig001, 'utf8');
    const recovered = runMigrations(db, { migrationsDir: migCopyDir });
    assert.equal(recovered.currentVersion, 10);

    // 缺失已执行迁移文件也必须拒绝启动
    unlinkSync(mig001Path);
    assert.throws(
      () => runMigrations(db, { migrationsDir: migCopyDir }),
      err => {
        assert.equal(err instanceof MigrationError, true);
        assert.equal(err.code, 'ERR_MIGRATION_MISSING_FILE');
        return true;
      }
    );
    writeFileSync(mig001Path, orig001, 'utf8');

    // 新增损坏的 011 迁移：失败停启动、回滚 011 自身（不留半建表）、不回退已成功的 001~010
    const mig011Path = join(migCopyDir, '011_broken_demo.sql');
    writeFileSync(
      mig011Path,
      'CREATE TABLE temp_should_rollback (id TEXT PRIMARY KEY) STRICT;\nTHIS IS INVALID SQL;\n',
      'utf8'
    );
    assert.throws(
      () => runMigrations(db, { migrationsDir: migCopyDir }),
      err => {
        assert.equal(err instanceof MigrationError, true);
        assert.equal(err.code, 'ERR_MIGRATION_EXECUTION_FAILED');
        assert.equal(err.details.rollbackSucceeded, true);
        return true;
      }
    );
    assert.equal(listDatabaseTables(db).includes('temp_should_rollback'), false);
    assert.equal(getMigrationStatus(db, { migrationsDir: migCopyDir }).currentVersion, 10);
  } finally {
    if (db) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('XW-501 外键、组合防串店外键、唯一约束与 CHECK 约束全量生效', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();

    // 1. 普通外键拒绝不存在门店
    assert.throws(
      () =>
        db.run(
          `INSERT INTO orders (
            id, organization_id, store_id, order_no, business_date, channel, dining_mode,
            status, payment_status, subtotal_fen, total_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ord-ghost', org.id, 'store-missing', 'ORD-GHOST', '2026-12-28', 'mini', 'dine_in', 'pending_payment', 'unpaid', 1800, 1800, now, now]
        ),
      /FOREIGN KEY constraint failed/i
    );

    // 2. 组合外键防串店：订单归属 storeA，严禁向 order_items 写入 storeB
    const ordersRepo = createOrdersRepository(db);
    const orderA = ordersRepo.createOrderWithItems(
      {
        id: 'ord-a-1',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-A-001',
        businessDate: '2026-12-28',
        pickupNo: 'A001',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );
    assert.equal(orderA.storeId, storeA.id);

    assert.throws(
      () =>
        db.run(
          `INSERT INTO order_items (
            id, order_id, store_id, line_no, product_id, product_name_snapshot, unit_price_fen, qty, line_total_fen, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['oi-cross', orderA.id, storeB.id, 2, 'prod-beef', '串店测试', 1800, 1, 1800, now]
        ),
      /FOREIGN KEY constraint failed|ERR_ORDER_ITEMS_EXCEED_SUBTOTAL/i
    );

    // 3. 组合外键防串店：结算批次属 storeA，严禁归集 storeB 的账本流水
    const orderB = ordersRepo.createOrderWithItems(
      {
        id: 'ord-b-src',
        organizationId: org.id,
        storeId: storeB.id,
        orderNo: 'ORD-B-001',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );

    const ledgerRepo = createLedgerRepository(db);
    const entryStoreB = ledgerRepo.appendEntry(
      {
        id: 'le-b-1',
        organizationId: org.id,
        storeId: storeB.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: orderB.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-CROSS-001',
            settlementDate: '2026-12-29',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 1800,
            netFen: 1800,
            items: [{ ledgerEntryId: entryStoreB.id, amountFen: 1800 }],
          },
          ts
        ),
      /FOREIGN KEY constraint failed/i
    );

    // 4. 组合外键防串店：批次属 storeA，batch_movements 不可挂到 storeB
    seedPurchaseOrderWithReceipt(db, {
      orgId: org.id,
      storeId: storeA.id,
      poId: 'po-1',
      poNo: 'CG261228-0001',
      shipmentId: 'ship-init-1',
      shipmentNo: 'SH261228-0001',
      receiptId: 'rcpt-init-1',
      stage: 'initial',
      now,
    });
    db.run(
      `INSERT INTO inventory_batches (
        id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
        initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['batch-a-1', org.id, storeA.id, 'ing-rice', 'B-20261228-01', 'purchase_receipt', 'rcpt-init-1', 10000, 10000, '2026-12-28', '2026-12-31', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after, source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['bm-cross', 'batch-a-1', storeB.id, 'ing-rice', 'consume', -200, 9800, 'order', orderB.id, now]
        ),
      /FOREIGN KEY constraint failed/i
    );

    // 5. 唯一约束：身份 (provider, app_id, subject)
    db.run(
      `INSERT INTO users (id, organization_id, username, display_name, user_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['u-1', org.id, 'alice', 'Alice', 'customer', now, now]
    );
    db.run(
      `INSERT INTO user_identities (id, user_id, provider, app_id, subject, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['ui-1', 'u-1', 'wechat_miniapp', 'wx123456', 'openid-abc', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO user_identities (id, user_id, provider, app_id, subject, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ['ui-2', 'u-1', 'wechat_miniapp', 'wx123456', 'openid-abc', now, now]
        ),
      /UNIQUE constraint failed/i
    );

    // 6. 唯一约束：门店商品 (store_id, product_id)
    db.run(
      `INSERT INTO store_products (id, organization_id, store_id, product_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['sp-1', org.id, storeA.id, 'prod-beef', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO store_products (id, organization_id, store_id, product_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          ['sp-2', org.id, storeA.id, 'prod-beef', now, now]
        ),
      /UNIQUE constraint failed/i
    );

    // 7. 唯一约束：取餐号 (store_id, business_date, pickup_no)
    assert.throws(
      () =>
        ordersRepo.createOrderWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            orderNo: 'ORD-A-002',
            businessDate: '2026-12-28',
            pickupNo: 'A001',
            subtotalFen: 1800,
            totalFen: 1800,
            items: [
              {
                productId: 'prod-beef',
                productNameSnapshot: '招牌鲜汤牛肉河粉',
                unitPriceFen: 1800,
                qty: 1,
                lineTotalFen: 1800,
              },
            ],
          },
          ts
        ),
      /UNIQUE constraint failed/i
    );

    // 8. 唯一约束：采购签收 (purchase_order_id, stage)
    assert.throws(
      () =>
        db.run(
          `INSERT INTO purchase_receipts (
            id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['rcpt-init-2', 'po-1', storeA.id, 'ship-init-1', 'initial', 'received', '2026-12-29', now, now]
        ),
      /UNIQUE constraint failed/i
    );

    // 9. 唯一约束：批次号 (store_id, batch_no)
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['batch-a-dup', org.id, storeA.id, 'ing-rice', 'B-20261228-01', 'purchase_receipt', 'rcpt-init-1', 5000, 5000, '2026-12-28', '2026-12-31', now, now]
        ),
      /UNIQUE constraint failed/i
    );

    // 10. 唯一约束：账本流水 (source_type, source_id, entry_type, line_no) + 结算每流水只归集一次
    assert.throws(
      () =>
        ledgerRepo.appendEntry(
          {
            organizationId: org.id,
            storeId: storeB.id,
            accountType: 'retail_revenue',
            sourceType: 'order',
            sourceId: orderB.id,
            entryType: 'credit',
            lineNo: 1,
            amountFen: 1800,
            businessDate: '2026-12-28',
          },
          ts
        ),
      /UNIQUE constraint failed/i
    );

    const batchB1 = ledgerRepo.createSettlementBatchWithItems(
      {
        organizationId: org.id,
        storeId: storeB.id,
        batchNo: 'SET-B-001',
        settlementDate: '2026-12-29',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 1800,
        netFen: 1800,
        items: [{ ledgerEntryId: entryStoreB.id, amountFen: 1800 }],
      },
      ts
    );
    assert.equal(batchB1.items.length, 1);

    // 同一条流水禁止在第二个批次重复归集
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeB.id,
            batchNo: 'SET-B-002',
            settlementDate: '2026-12-30',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-29',
            grossFen: 1800,
            netFen: 1800,
            items: [{ ledgerEntryId: entryStoreB.id, amountFen: 1800 }],
          },
          ts
        ),
      /UNIQUE constraint failed/i
    );

    // 11. CHECK 约束：库存三量等式与效期检查
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_balances (
            id, organization_id, store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ib-bad', org.id, storeA.id, 'ing-rice', 1000, 200, 900, now]
        ),
      /CHECK constraint failed/i
    );
    db.run(
      `INSERT INTO inventory_balances (
        id, organization_id, store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ib-ok', org.id, storeA.id, 'ing-rice', 1000, 0, 1000, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['batch-bad-date', org.id, storeA.id, 'ing-rice', 'B-BAD-DATE', 'initial', 'ib-ok', 1000, 1000, '2026-12-30', '2026-12-28', now, now]
        ),
      /CHECK constraint failed/i
    );
  } finally {
    db.close();
  }
});

test('XW-501 事务助手：BEGIN IMMEDIATE 原子回滚、SAVEPOINT 安全嵌套与禁止异步回调', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const storesRepo = createStoresRepository(db);
    const { org } = seedTwoStores(db);

    assert.equal(isInTransaction(db), false);
    assert.equal(getTransactionDepth(db), 0);

    // 失败全回滚
    assert.throws(() => {
      withTransaction(db, tx => {
        assert.equal(isInTransaction(tx), true);
        assert.equal(getTransactionDepth(tx), 1);
        storesRepo.createStore({
          id: 'store-rollback',
          organizationId: org.id,
          code: 'RB01',
          name: '将回滚门店',
        });
        throw new Error('模拟中途故障');
      });
    }, /模拟中途故障/);
    assert.equal(isInTransaction(db), false);
    assert.equal(storesRepo.getStoreById('store-rollback'), null);

    // 嵌套 SAVEPOINT：内层失败并被外层捕获时，仅回滚内层，外层正常提交
    withTransaction(db, txOuter => {
      storesRepo.createStore({
        id: 'store-outer-keep',
        organizationId: org.id,
        code: 'OUT01',
        name: '外层保留门店',
      });

      assert.throws(() => {
        withTransaction(txOuter, txInner => {
          assert.equal(getTransactionDepth(txInner), 2);
          storesRepo.createStore({
            id: 'store-inner-drop',
            organizationId: org.id,
            code: 'IN01',
            name: '内层回滚门店',
          });
          throw new Error('内层失败');
        });
      }, /内层失败/);

      assert.equal(getTransactionDepth(txOuter), 1);
      assert.equal(storesRepo.getStoreById('store-inner-drop'), null);
    });
    assert.equal(isInTransaction(db), false);
    assert.notEqual(storesRepo.getStoreById('store-outer-keep'), null);
    assert.equal(storesRepo.getStoreById('store-inner-drop'), null);

    // 禁止在事务中传入 async 函数
    assert.throws(
      () =>
        withTransaction(db, async () => {
          storesRepo.createStore({
            id: 'store-async-forbidden',
            organizationId: org.id,
            code: 'ASY01',
            name: '禁止异步门店',
          });
        }),
      err => {
        assert.equal(err instanceof AsyncTransactionError, true);
        assert.equal(err.code, 'ERR_ASYNC_TRANSACTION_FORBIDDEN');
        return true;
      }
    );
    assert.equal(isInTransaction(db), false);
    assert.equal(storesRepo.getStoreById('store-async-forbidden'), null);
  } finally {
    db.close();
  }
});

test('XW-501 仓储层增删查、参数绑定防注入与领域层零直连 node:sqlite 验证', () => {
  // 静态验证：repositories 目录下所有模块均不直接 import node:sqlite
  for (const file of ['stores.mjs', 'orders.mjs', 'ledger.mjs', 'idempotency.mjs']) {
    const src = readFileSync(resolve(root, 'server/db/repositories', file), 'utf8');
    assert.doesNotMatch(src, /node:sqlite/, `${file} 不应直接引用 node:sqlite`);
  }

  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const storesRepo = createStoresRepository(db);
    const ordersRepo = createOrdersRepository(db);
    const ledgerRepo = createLedgerRepository(db);

    // Stores CRUD + SQL 注入载荷按普通文本绑定，不破坏表数据
    const injectionName = "测试店'); DROP TABLE stores; --";
    const createdStore = storesRepo.createStore(
      {
        organizationId: org.id,
        code: 'INJ01',
        name: injectionName,
        address: '梧州测试路 1 号',
      },
      ts
    );
    assert.equal(createdStore.name, injectionName);
    assert.equal(createdStore.isOpen, true);

    const closedStore = storesRepo.updateStoreOpenStatus(createdStore.id, false, ts);
    assert.equal(closedStore.isOpen, false);
    assert.equal(storesRepo.listStoresByOrganization(org.id).length, 3);
    assert.equal(storesRepo.deleteStore(createdStore.id), true);
    assert.equal(storesRepo.getStoreById(createdStore.id), null);

    // Orders CRUD
    const order = ordersRepo.createOrderWithItems(
      {
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-REPO-001',
        businessDate: '2026-12-28',
        channel: 'mini',
        diningMode: 'takeaway',
        subtotalFen: 3600,
        totalFen: 3600,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 2,
            lineTotalFen: 3600,
            optionsSnapshot: { size: 'regular', toppings: [] },
          },
        ],
      },
      ts
    );
    assert.equal(order.items.length, 1);
    assert.equal(order.events.length, 1);
    assert.equal(order.isSimulated, true);

    const updatedOrder = ordersRepo.updateOrderStatus(
      order.id,
      storeA.id,
      { status: 'paid', paymentStatus: 'paid', pickupNo: 'A009', reason: '模拟付款成功' },
      ts
    );
    assert.equal(updatedOrder.status, 'paid');
    assert.equal(updatedOrder.pickupNo, 'A009');
    assert.equal(updatedOrder.events.length, 2);
    assert.equal(ordersRepo.listOrdersByStoreAndDate(storeA.id, '2026-12-28').length, 1);
    assert.equal(ordersRepo.deleteOrder(order.id, storeA.id), true);
    assert.equal(ordersRepo.getOrderById(order.id), null);

    // Ledger CRUD + 未结流水查询 + 结算批次归集（使用真实订单与退款来源）
    const settleOrder = ordersRepo.createOrderWithItems(
      {
        id: 'ord-settle-1',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-SETTLE-001',
        businessDate: '2026-12-28',
        status: 'paid',
        paymentStatus: 'paid',
        subtotalFen: 2000,
        totalFen: 2000,
        paidFen: 2000,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 2000,
            qty: 1,
            lineTotalFen: 2000,
          },
        ],
      },
      ts
    );
    db.run(
      `INSERT INTO payment_intents (
        id, organization_id, store_id, order_id, biz_type, provider, amount_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pi-settle-1', org.id, storeA.id, settleOrder.id, 'retail_order', 'simulated', 2000, 'succeeded', now, now]
    );
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-settle-1', 'pi-settle-1', org.id, storeA.id, 'simulated', 'SIM-TX-001', 2000, 'succeeded', '2026-12-28', now, now]
    );
    db.run(
      `INSERT INTO refunds (
        id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, refunded_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ref-settle-1', org.id, storeA.id, settleOrder.id, 'pt-settle-1', 'REF-001', 500, 'succeeded', '2026-12-28', now, now]
    );

    const entry1 = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: settleOrder.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 2000,
        businessDate: '2026-12-28',
        description: '模拟收款入账',
      },
      ts
    );
    const entry2 = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_refund',
        sourceType: 'refund',
        sourceId: 'ref-settle-1',
        entryType: 'refund',
        lineNo: 1,
        amountFen: -500,
        businessDate: '2026-12-28',
        description: '模拟退款抵减',
      },
      ts
    );
    const unsettledBefore = ledgerRepo.listUnsettledEntriesByStore(storeA.id, '2026-12-28');
    assert.equal(unsettledBefore.length, 2);

    const batch = ledgerRepo.createSettlementBatchWithItems(
      {
        organizationId: org.id,
        storeId: storeA.id,
        batchNo: 'SET-20261229-LX01',
        settlementDate: '2026-12-29',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 2000,
        refundFen: 500,
        feeFen: 0,
        netFen: 1500,
        items: [
          { ledgerEntryId: entry1.id, amountFen: entry1.amountFen },
          { ledgerEntryId: entry2.id, amountFen: entry2.amountFen },
        ],
      },
      ts
    );
    assert.equal(batch.netFen, 1500);
    assert.equal(batch.items.length, 2);
    assert.equal(ledgerRepo.listUnsettledEntriesByStore(storeA.id, '2026-12-28').length, 0);

    // 账本仓储禁止普通删除（冲销必须追加新记录）
    assert.throws(
      () => ledgerRepo.deleteEntry(entry1.id),
      err => err.code === 'ERR_LEDGER_DELETE_FORBIDDEN'
    );
  } finally {
    db.close();
  }
});

test('XW-501 idempotency_keys 语义地基：同键同参返原结果、同键异参 409、进行中 409', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, ts } = seedTwoStores(db);
    const idemRepo = createIdempotencyRepository(db);

    // 规范化哈希：对象键顺序不同但语义等价应产生相同摘要
    assert.equal(
      computeRequestHash({ amountFen: 1800, items: [{ qty: 1, id: 'a' }] }),
      computeRequestHash({ items: [{ id: 'a', qty: 1 }], amountFen: 1800 })
    );

    const ownerOrder = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'idem-key-001',
      organizationId: org.id,
      storeId: storeA.id,
    };

    // 1. 首次声明成功 -> in_progress
    const claim1 = idemRepo.claimOrReplay(
      {
        ...ownerOrder,
        payload: { storeId: storeA.id, totalFen: 1800 },
      },
      ts
    );
    assert.equal(claim1.outcome, 'claimed');
    assert.equal(claim1.record.status, 'in_progress');
    assert.equal(claim1.record.retentionPolicy, 'permanent');

    // 2. 进行中同归属同键同参再次调用 -> 409 ERR_IDEMPOTENCY_IN_PROGRESS
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          {
            ...ownerOrder,
            payload: { totalFen: 1800, storeId: storeA.id },
          },
          ts
        ),
      err => {
        assert.equal(err instanceof IdempotencyConflictError, true);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'ERR_IDEMPOTENCY_IN_PROGRESS');
        return true;
      }
    );

    // 3. 标记完成后，同归属同键同参重放返回原始结果
    idemRepo.complete(
      ownerOrder,
      { responseStatus: 201, responseBody: { orderId: 'ord-001', totalFen: 1800 } },
      ts
    );
    const replay = idemRepo.claimOrReplay(
      {
        ...ownerOrder,
        payload: { totalFen: 1800, storeId: storeA.id },
      },
      ts
    );
    assert.equal(replay.outcome, 'replay');
    assert.equal(replay.responseStatus, 201);
    assert.deepEqual(replay.responseBody, { orderId: 'ord-001', totalFen: 1800 });

    // 4. 同归属同键异参 -> 409 ERR_IDEMPOTENCY_CONFLICT
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          {
            ...ownerOrder,
            payload: { storeId: storeA.id, totalFen: 2100 },
          },
          ts
        ),
      err => {
        assert.equal(err instanceof IdempotencyConflictError, true);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'ERR_IDEMPOTENCY_CONFLICT');
        return true;
      }
    );

    // 5. executeInTransaction 一步完成执行与重放，handler 仅触发一次
    let execCount = 0;
    const ownerSettle = {
      scope: 'POST:/api/hq/settle',
      idempotencyKey: 'settle-2026-12-29',
      organizationId: org.id,
      storeId: storeA.id,
    };
    const firstExec = idemRepo.executeInTransaction(
      {
        ...ownerSettle,
        payload: { date: '2026-12-29' },
      },
      () => {
        execCount += 1;
        return { responseStatus: 200, responseBody: { batchCount: 1, totalNetFen: 1500 } };
      },
      ts
    );
    const secondExec = idemRepo.executeInTransaction(
      {
        ...ownerSettle,
        payload: { date: '2026-12-29' },
      },
      () => {
        execCount += 1;
        return { responseStatus: 200, responseBody: { batchCount: 99, totalNetFen: 9999 } };
      },
      ts
    );
    assert.equal(execCount, 1);
    assert.equal(firstExec.replayed, false);
    assert.equal(secondExec.replayed, true);
    assert.deepEqual(secondExec.responseBody, { batchCount: 1, totalNetFen: 1500 });
  } finally {
    db.close();
  }
});

test('XW-501 scripts/db-init.mjs CLI：初始化指定路径、输出 schema 版本与表清单并幂等重复执行', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'cli-init.sqlite');
  const scriptPath = resolve(root, 'scripts/db-init.mjs');
  try {
    const out1 = execFileSync(process.execPath, [scriptPath, '--db', dbPath, '--json'], {
      encoding: 'utf8',
    });
    const parsed1 = JSON.parse(out1);
    assert.equal(parsed1.path, dbPath);
    assert.equal(parsed1.schemaVersion, 10);
    assert.equal(parsed1.appliedCount, 10);
    assert.equal(parsed1.skippedCount, 0);
    assert.equal(parsed1.tableCount, EXPECTED_CORE_TABLES.length);
    assert.deepEqual(parsed1.tables, EXPECTED_CORE_TABLES);
    assert.equal(parsed1.pragmas.journalMode, 'wal');
    assert.equal(parsed1.pragmas.foreignKeys, true);
    assert.equal(parsed1.pragmas.synchronous, 'FULL');

    // 第二次执行以文本模式运行，确认幂等且输出包含版本号与表清单
    const out2 = execFileSync(process.execPath, [scriptPath, '--db', dbPath], {
      encoding: 'utf8',
    });
    assert.match(out2, /Schema 版本: v10（本次执行 0 个，已跳过 10 个，累计 10 个）/);
    assert.match(out2, /数据表数量: 43/);
    assert.match(out2, /schema_migrations/);
    assert.match(out2, /idempotency_keys/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// PR16 P1-01 ~ P1-06 专项回归测试
// ============================================================================

test('PR16 P1-01 异步事务：执行前拒 async、thenable 回滚、事务句柄失效与幂等 executeInTransaction 防提前 completed', async () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const idemRepo = createIdempotencyRepository(db);

    // 场景 A（GPT 复现）：async 回调在 await 前后各写一条，执行前即被拒绝，等待微任务后两条均不在库
    let asyncStarted = false;
    assert.throws(
      () =>
        withTransaction(db, async tx => {
          asyncStarted = true;
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['st-async-1', org.id, 'AS1', '异步前写', 'direct', now, now]
          );
          await Promise.resolve();
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['st-async-2', org.id, 'AS2', '异步后写', 'direct', now, now]
          );
        }),
      err => err instanceof AsyncTransactionError && err.code === 'ERR_ASYNC_TRANSACTION_FORBIDDEN'
    );
    await new Promise(r => setImmediate(r));
    assert.equal(asyncStarted, false);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-async-1']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-async-2']), null);

    // 场景 B：普通函数返回 Promise/thenable（返回前写一条、then 微任务内再写一条），
    // 返回前一条回滚，微任务内写因句柄失效抛 ERR_TRANSACTION_EXPIRED 且不落库
    let delayedErr = null;
    assert.throws(
      () =>
        withTransaction(db, tx => {
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['st-then-1', org.id, 'TH1', 'thenable前写', 'direct', now, now]
          );
          return Promise.resolve().then(() => {
            try {
              tx.run(
                `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ['st-then-2', org.id, 'TH2', 'thenable后写', 'direct', now, now]
              );
            } catch (e) {
              delayedErr = e;
            }
          });
        }),
      err => err instanceof AsyncTransactionError && err.code === 'ERR_ASYNC_TRANSACTION_FORBIDDEN'
    );
    await new Promise(r => setImmediate(r));
    assert.equal(delayedErr instanceof TransactionExpiredError, true);
    assert.equal(delayedErr.code, 'ERR_TRANSACTION_EXPIRED');
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-then-1']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-then-2']), null);

    // 场景 C：正常提交后，捕获的事务句柄 tx 立即失效，延迟回调再读写均抛 ERR_TRANSACTION_EXPIRED
    let leakedTx = null;
    withTransaction(db, tx => {
      leakedTx = tx;
      tx.run(
        `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['st-commit-ok', org.id, 'OK1', '正常提交门店', 'direct', now, now]
      );
    });
    assert.notEqual(db.get('SELECT id FROM stores WHERE id = ?', ['st-commit-ok']), null);
    assert.equal(isInTransaction(leakedTx), false);
    assert.equal(getTransactionDepth(leakedTx), 0);
    assert.throws(
      () =>
        leakedTx.run(
          `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ['st-leaked', org.id, 'LK1', '延迟句柄写入', 'direct', now, now]
        ),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.throws(
      () => withTransaction(leakedTx, () => {}),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-leaked']), null);

    // 场景 D：idempotency.executeInTransaction 拒绝 async 回调与返回 thenable 的普通函数，
    // 等待微任务后两条写均不在库且幂等表完全不变（绝不提前标 completed）
    const idemInputA = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'idem-async-1',
      organizationId: org.id,
      storeId: storeA.id,
      payload: { totalFen: 1800 },
    };
    assert.throws(
      () =>
        idemRepo.executeInTransaction(
          idemInputA,
          async tx => {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['st-idem-async-1', org.id, 'IA1', '幂等异步1', 'direct', now, now]
            );
            await Promise.resolve();
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['st-idem-async-2', org.id, 'IA2', '幂等异步2', 'direct', now, now]
            );
            return { responseStatus: 201, responseBody: { ok: true } };
          },
          ts
        ),
      err => err instanceof AsyncTransactionError && err.code === 'ERR_ASYNC_TRANSACTION_FORBIDDEN'
    );

    let idemDelayedErr = null;
    const idemInputB = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'idem-thenable-1',
      organizationId: org.id,
      storeId: storeA.id,
      payload: { totalFen: 1800 },
    };
    assert.throws(
      () =>
        idemRepo.executeInTransaction(
          idemInputB,
          tx => {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['st-idem-then-1', org.id, 'IT1', '幂等then1', 'direct', now, now]
            );
            return Promise.resolve().then(() => {
              try {
                tx.run(
                  `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                  ['st-idem-then-2', org.id, 'IT2', '幂等then2', 'direct', now, now]
                );
              } catch (e) {
                idemDelayedErr = e;
              }
            });
          },
          ts
        ),
      err => err instanceof AsyncTransactionError && err.code === 'ERR_ASYNC_TRANSACTION_FORBIDDEN'
    );

    await new Promise(r => setImmediate(r));
    assert.equal(idemDelayedErr instanceof TransactionExpiredError, true);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-idem-async-1']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-idem-async-2']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-idem-then-1']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['st-idem-then-2']), null);
    assert.equal(idemRepo.getKey(idemInputA), null);
    assert.equal(idemRepo.getKey(idemInputB), null);
    assert.equal(db.get('SELECT COUNT(*) AS cnt FROM idempotency_keys').cnt, 0);
  } finally {
    db.close();
  }
});

test('PR16 P1-02 幂等归属隔离、__proto__ 规范化防护、已完成不可覆盖与资金记录防过期清理', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const idemRepo = createIdempotencyRepository(db);

    db.run(
      `INSERT INTO users (id, organization_id, username, display_name, user_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['user-cashier-1', org.id, 'cashier1', '收银员1', 'staff', now, now]
    );
    db.run(
      `INSERT INTO users (id, organization_id, username, display_name, user_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['user-cashier-2', org.id, 'cashier2', '收银员2', 'staff', now, now]
    );

    // 1. 缺少可信归属 organizationId 必须拒绝
    assert.throws(() => idemRepo.getKey('POST:/api/orders', 'k1'), TypeError);
    assert.throws(() => idemRepo.claimOrReplay({ scope: 'POST:/api/orders', idempotencyKey: 'k1', payload: {} }, ts), TypeError);

    // 2. 两店同键同参互不影响、互不可见、不可互相 complete/fail 覆盖
    const ownerStoreA = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'shared-key-001',
      organizationId: org.id,
      storeId: storeA.id,
      actorUserId: 'user-cashier-1',
    };
    const ownerStoreB = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'shared-key-001',
      organizationId: org.id,
      storeId: storeB.id,
      actorUserId: 'user-cashier-1',
    };
    const samePayload = { item: 'beef-hefen', totalFen: 1800 };

    const resA = idemRepo.claimOrReplay({ ...ownerStoreA, payload: samePayload }, ts);
    assert.equal(resA.outcome, 'claimed');
    // storeB 看不到 storeA 的幂等键，且无法 complete/fail 它
    assert.equal(idemRepo.getKey(ownerStoreB), null);
    assert.equal(idemRepo.complete(ownerStoreB, { responseStatus: 200, responseBody: { hijacked: true } }, ts), null);
    assert.equal(idemRepo.fail(ownerStoreB, { responseStatus: 500, responseBody: { hijacked: true } }, ts), null);
    assert.equal(idemRepo.getKey(ownerStoreA).status, 'in_progress');

    // storeB 独立声明并完成，返回各自不同结果
    const resB = idemRepo.claimOrReplay({ ...ownerStoreB, payload: samePayload }, ts);
    assert.equal(resB.outcome, 'claimed');
    idemRepo.complete(ownerStoreA, { responseStatus: 201, responseBody: { store: 'longxu', orderId: 'ord-lx-1' } }, ts);
    idemRepo.complete(ownerStoreB, { responseStatus: 201, responseBody: { store: 'wanxiu', orderId: 'ord-wx-1' } }, ts);

    assert.deepEqual(
      idemRepo.claimOrReplay({ ...ownerStoreA, payload: samePayload }, ts).responseBody,
      { store: 'longxu', orderId: 'ord-lx-1' }
    );
    assert.deepEqual(
      idemRepo.claimOrReplay({ ...ownerStoreB, payload: samePayload }, ts).responseBody,
      { store: 'wanxiu', orderId: 'ord-wx-1' }
    );

    // 3. 同店两账号同键同参互不影响
    const ownerActor2 = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'shared-key-001',
      organizationId: org.id,
      storeId: storeA.id,
      actorUserId: 'user-cashier-2',
    };
    assert.equal(idemRepo.getKey(ownerActor2), null);
    const execActor2 = idemRepo.executeInTransaction(
      { ...ownerActor2, payload: samePayload },
      () => ({ responseStatus: 201, responseBody: { actor: 'user-cashier-2', orderId: 'ord-lx-2' } }),
      ts
    );
    assert.equal(execActor2.replayed, false);
    assert.deepEqual(execActor2.responseBody, { actor: 'user-cashier-2', orderId: 'ord-lx-2' });
    // 原账号1重放结果保持原样
    assert.deepEqual(
      idemRepo.claimOrReplay({ ...ownerStoreA, payload: samePayload }, ts).responseBody,
      { store: 'longxu', orderId: 'ord-lx-1' }
    );

    // 4. complete / fail 覆盖已完成记录必须拒绝（仓储层 + 数据库触发器双拦截）
    assert.throws(
      () => idemRepo.complete(ownerStoreA, { responseStatus: 200, responseBody: { tampered: true } }, ts),
      err => err instanceof IdempotencyConflictError && err.code === 'ERR_IDEMPOTENCY_ALREADY_COMPLETED'
    );
    assert.throws(
      () => idemRepo.fail(ownerStoreA, { responseStatus: 500, responseBody: { tampered: true } }, ts),
      err => err instanceof IdempotencyConflictError && err.code === 'ERR_IDEMPOTENCY_ALREADY_COMPLETED'
    );
    assert.throws(
      () =>
        db.run(
          "UPDATE idempotency_keys SET response_body_json = '{\"hacked\":true}' WHERE id = ?",
          [resA.record.id]
        ),
      /ERR_IDEMPOTENCY_ALREADY_COMPLETED/
    );

    // 5. __proto__ 等特殊键规范化：不同参数绝不同哈希，同键异参拒绝
    const plainPayload = { a: 1 };
    const protoPayload1 = JSON.parse('{"__proto__":{"admin":true},"a":1}');
    const protoPayload2 = JSON.parse('{"__proto__":{"admin":false},"a":1}');
    assert.notEqual(computeRequestHash(plainPayload), computeRequestHash(protoPayload1));
    assert.notEqual(computeRequestHash(protoPayload1), computeRequestHash(protoPayload2));
    assert.notEqual(computeRequestHash({ a: 1 }), computeRequestHash({ a: '1' }));

    const protoOwner = {
      scope: 'POST:/api/orders',
      idempotencyKey: 'proto-key-1',
      organizationId: org.id,
      storeId: storeA.id,
      actorUserId: 'user-cashier-1',
    };
    idemRepo.executeInTransaction(
      { ...protoOwner, payload: plainPayload },
      () => ({ responseStatus: 200, responseBody: { ok: true } }),
      ts
    );
    assert.throws(
      () => idemRepo.claimOrReplay({ ...protoOwner, payload: protoPayload1 }, ts),
      err => err instanceof IdempotencyConflictError && err.code === 'ERR_IDEMPOTENCY_CONFLICT'
    );

    // 6. 有效期清理：非资金类（ephemeral）过期可清理；资金类（permanent）永不清理且历史操作不可重放执行
    const nonFinOwner = {
      scope: 'POST:/api/store/status',
      idempotencyKey: 'toggle-status-1',
      organizationId: org.id,
      storeId: storeA.id,
      actorUserId: 'user-cashier-1',
    };
    const nonFinExec = idemRepo.executeInTransaction(
      { ...nonFinOwner, payload: { isOpen: false }, ttlMs: 60_000 },
      () => ({ responseStatus: 200, responseBody: { isOpen: false } }),
      ts
    );
    assert.equal(nonFinExec.record.retentionPolicy, 'ephemeral');

    // 资金作用域禁止显式降级为 ephemeral
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          {
            scope: 'POST:/api/orders/refund',
            idempotencyKey: 'bad-downgrade',
            organizationId: org.id,
            storeId: storeA.id,
            payload: { amountFen: 500 },
            retentionPolicy: 'ephemeral',
          },
          ts
        ),
      RangeError
    );

    const farFuture = new Date('2030-01-01T00:00:00.000Z');
    const purged = idemRepo.purgeExpired(farFuture);
    assert.equal(purged, 1);
    // 非资金记录已被清理
    assert.equal(idemRepo.getKey(nonFinOwner), null);
    // 资金类记录仍在库，无法被重复执行，直接重放原结果
    assert.notEqual(idemRepo.getKey(ownerStoreA), null);
    let reExecuted = 0;
    const replayAfterExpiry = idemRepo.executeInTransaction(
      { ...ownerStoreA, payload: samePayload },
      () => {
        reExecuted += 1;
        return { responseStatus: 201, responseBody: { duplicate: true } };
      },
      farFuture
    );
    assert.equal(reExecuted, 0);
    assert.equal(replayAfterExpiry.replayed, true);
    assert.deepEqual(replayAfterExpiry.responseBody, { store: 'longxu', orderId: 'ord-lx-1' });

    // 数据库层同样禁止直接 DELETE permanent 资金幂等记录
    assert.throws(
      () => db.run('DELETE FROM idempotency_keys WHERE id = ?', [resA.record.id]),
      /ERR_IDEMPOTENCY_PERMANENT_NO_DELETE/
    );
  } finally {
    db.close();
  }
});

test('PR16 P1-03 账本/库存来源关联：龙圩订单+万秀账本拒绝、孤立来源拒绝、库存串店/错原料拒绝、账本禁删', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ordersRepo = createOrdersRepository(db);
    const ledgerRepo = createLedgerRepository(db);

    const orderLongxu = ordersRepo.createOrderWithItems(
      {
        id: 'ord-lx-real',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-LX-REAL',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );

    // 1. 龙圩订单 + 万秀账本 -> 拒绝
    assert.throws(
      () =>
        ledgerRepo.appendEntry(
          {
            organizationId: org.id,
            storeId: storeB.id,
            accountType: 'retail_revenue',
            sourceType: 'order',
            sourceId: orderLongxu.id,
            entryType: 'credit',
            lineNo: 1,
            amountFen: 1800,
            businessDate: '2026-12-28',
          },
          ts
        ),
      /ERR_LEDGER_SOURCE_INVALID/
    );

    // 2. 不存在订单的账本 -> 拒绝
    assert.throws(
      () =>
        ledgerRepo.appendEntry(
          {
            organizationId: org.id,
            storeId: storeA.id,
            accountType: 'retail_revenue',
            sourceType: 'order',
            sourceId: 'ord-non-existent',
            entryType: 'credit',
            lineNo: 1,
            amountFen: 1800,
            businessDate: '2026-12-28',
          },
          ts
        ),
      /ERR_LEDGER_SOURCE_INVALID/
    );

    // 正常同店账本成功写入，但禁止普通 delete 与 update，冲销走新记录
    const validLedger = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: orderLongxu.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );
    assert.throws(
      () => ledgerRepo.deleteEntry(validLedger.id),
      err => err.code === 'ERR_LEDGER_DELETE_FORBIDDEN'
    );
    assert.throws(
      () => db.run('DELETE FROM ledger_entries WHERE id = ?', [validLedger.id]),
      /ERR_LEDGER_DELETE_FORBIDDEN/
    );
    assert.throws(
      () => db.run('UPDATE ledger_entries SET amount_fen = 100 WHERE id = ?', [validLedger.id]),
      /ERR_LEDGER_IMMUTABLE/
    );
    // 冲销走新流水成功
    const reversal = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_refund',
        sourceType: 'order',
        sourceId: orderLongxu.id,
        entryType: 'refund',
        lineNo: 2,
        amountFen: -1800,
        businessDate: '2026-12-28',
        description: '红字冲销',
      },
      ts
    );
    assert.equal(reversal.amountFen, -1800);

    // 已被账本引用的订单禁止删除（防孤立账本）
    assert.throws(
      () => ordersRepo.deleteOrder(orderLongxu.id, storeA.id),
      /ERR_SOURCE_REFERENCED/
    );

    // 3. 库存流水串店/不存在来源拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['im-cross', org.id, storeB.id, 'ing-rice', 'order_deduct', -200, 800, 'order', orderLongxu.id, '2026-12-28', now]
        ),
      /ERR_INVENTORY_MOVEMENT_SOURCE_INVALID/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['im-ghost', org.id, storeA.id, 'ing-rice', 'order_deduct', -200, 800, 'order', 'ord-ghost', '2026-12-28', now]
        ),
      /ERR_INVENTORY_MOVEMENT_SOURCE_INVALID/
    );

    // 4. 库存批次串店/孤立签收单拒绝，同店合法签收单允许
    seedPurchaseOrderWithReceipt(db, {
      orgId: org.id,
      storeId: storeA.id,
      poId: 'po-lx-1',
      poNo: 'CG261228-LX01',
      shipmentId: 'ship-lx-init',
      shipmentNo: 'SH261228-LX01',
      receiptId: 'rcpt-lx-init',
      stage: 'initial',
      now,
    });
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['batch-cross-store', org.id, storeB.id, 'ing-rice', 'B-WX-01', 'purchase_receipt', 'rcpt-lx-init', 5000, 5000, '2026-12-28', '2026-12-31', now, now]
        ),
      /ERR_INVENTORY_BATCH_SOURCE_INVALID/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['batch-wrong-stage', org.id, storeA.id, 'ing-rice', 'B-LX-WRONG-STAGE', 'reship_receipt', 'rcpt-lx-init', 5000, 5000, '2026-12-28', '2026-12-31', now, now]
        ),
      /ERR_INVENTORY_BATCH_SOURCE_INVALID/
    );

    db.run(
      `INSERT INTO inventory_batches (
        id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
        initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['batch-lx-rice', org.id, storeA.id, 'ing-rice', 'B-LX-RICE-01', 'purchase_receipt', 'rcpt-lx-init', 5000, 5000, '2026-12-28', '2026-12-31', now, now]
    );

    // 5. batch_movements 错原料（河粉批次写牛肉原料）与错来源门店均拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after, source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['bm-wrong-ing', 'batch-lx-rice', storeA.id, 'ing-beef', 'consume', -200, 4800, 'order', orderLongxu.id, now]
        ),
      /FOREIGN KEY constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after, source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['bm-ghost-src', 'batch-lx-rice', storeA.id, 'ing-rice', 'consume', -200, 4800, 'order', 'ord-ghost', now]
        ),
      /ERR_BATCH_MOVEMENT_SOURCE_INVALID/
    );
    // 合法同店同原料同来源写入成功
    db.run(
      `INSERT INTO batch_movements (
        id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after, source_type, source_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['bm-ok', 'batch-lx-rice', storeA.id, 'ing-rice', 'consume', -200, 4800, 'order', orderLongxu.id, now]
    );
    assert.notEqual(db.get('SELECT id FROM batch_movements WHERE id = ?', ['bm-ok']), null);
  } finally {
    db.close();
  }
});

test('PR16 P1-04 金额勾稽与单据匹配：覆盖全部 6 类异常复现场景均被严格拒绝', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ordersRepo = createOrdersRepository(db);
    const ledgerRepo = createLedgerRepository(db);

    const order1 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-p104-1',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-P104-1',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );
    const order2 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-p104-2',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-P104-2',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );
    db.run(
      `INSERT INTO purchase_orders (
        id, organization_id, store_id, po_no, business_date, delivery_date, total_fen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['po-p104-1', org.id, storeA.id, 'CG-P104-1', '2026-12-28', '2026-12-29', 4800, now, now]
    );

    // 场景 1：支付意图 biz_type 与关联单据不匹配，或金额超过订单总额 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider, amount_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pi-bad-1', org.id, storeA.id, null, null, 'retail_order', 'simulated', 1800, now, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider, amount_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pi-bad-2', org.id, storeA.id, order1.id, 'po-p104-1', 'retail_order', 'simulated', 1800, now, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider, amount_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pi-bad-3', org.id, storeA.id, order1.id, null, 'wallet_topup', 'simulated', 1800, now, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider, amount_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pi-bad-over', org.id, storeA.id, order1.id, null, 'retail_order', 'simulated', 2000, now, now]
        ),
      /ERR_PAYMENT_INTENT_AMOUNT_EXCEEDS_ORDER/
    );

    // 合法支付意图与交易回执
    db.run(
      `INSERT INTO payment_intents (
        id, organization_id, store_id, order_id, biz_type, provider, amount_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pi-ok-1', org.id, storeA.id, order1.id, 'retail_order', 'simulated', 1800, 'succeeded', now, now]
    );
    // 交易回执金额与支付意图不符 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pt-bad-amt', 'pi-ok-1', org.id, storeA.id, 'simulated', 'TX-BAD-AMT', 1700, 'succeeded', '2026-12-28', now, now]
        ),
      /ERR_PAYMENT_TX_AMOUNT_MISMATCH/
    );
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-ok-1', 'pi-ok-1', org.id, storeA.id, 'simulated', 'TX-OK-1', 1800, 'succeeded', '2026-12-28', now, now]
    );

    // 场景 2：退款关联错订单 / 缺订单 / 累计超原支付 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-wrong-ord', org.id, storeA.id, order2.id, 'pt-ok-1', 'REF-WRONG-ORD', 500, 'succeeded', '2026-12-28', now]
        ),
      /ERR_REFUND_ORDER_MISMATCH/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-null-ord', org.id, storeA.id, null, 'pt-ok-1', 'REF-NULL-ORD', 500, 'succeeded', '2026-12-28', now]
        ),
      /ERR_REFUND_ORDER_MISMATCH/
    );
    // 第一笔退款 1000 成功
    db.run(
      `INSERT INTO refunds (
        id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ref-ok-1', org.id, storeA.id, order1.id, 'pt-ok-1', 'REF-OK-1', 1000, 'succeeded', '2026-12-28', now]
    );
    // 第二笔退款 900（累计 1900 > 1800）-> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-over', org.id, storeA.id, order1.id, 'pt-ok-1', 'REF-OVER', 900, 'succeeded', '2026-12-28', now]
        ),
      /ERR_REFUND_CUMULATIVE_EXCEEDS_PAYMENT/
    );
    // 第二笔退款 800（累计恰好 1800）-> 允许
    db.run(
      `INSERT INTO refunds (
        id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ref-ok-2', org.id, storeA.id, order1.id, 'pt-ok-1', 'REF-OK-2', 800, 'succeeded', '2026-12-28', now]
    );

    // 场景 3：补发签收关联初次发运 / 初次签收关联补发发运 -> 拒绝
    db.run(
      `INSERT INTO shipments (
        id, purchase_order_id, store_id, stage, shipment_no, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ship-p104-init', 'po-p104-1', storeA.id, 'initial', 'SH-P104-INIT', 'delivered', now, now]
    );
    db.run(
      `INSERT INTO shipments (
        id, purchase_order_id, store_id, stage, shipment_no, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ship-p104-reship', 'po-p104-1', storeA.id, 'reship', 'SH-P104-RESHIP', 'delivered', now, now]
    );
    // 补发签收挂初次发运 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO purchase_receipts (
            id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['rcpt-bad-1', 'po-p104-1', storeA.id, 'ship-p104-init', 'reship', 'received', '2026-12-29', now, now]
        ),
      /FOREIGN KEY constraint failed/i
    );
    // 初次签收挂补发发运 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO purchase_receipts (
            id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['rcpt-bad-2', 'po-p104-1', storeA.id, 'ship-p104-reship', 'initial', 'received', '2026-12-29', now, now]
        ),
      /FOREIGN KEY constraint failed/i
    );
    // 阶段匹配时允许
    db.run(
      `INSERT INTO purchase_receipts (
        id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['rcpt-ok-init', 'po-p104-1', storeA.id, 'ship-p104-init', 'initial', 'received_with_issue', '2026-12-29', now, now]
    );
    db.run(
      `INSERT INTO purchase_receipts (
        id, purchase_order_id, store_id, shipment_id, stage, status, business_date, received_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['rcpt-ok-reship', 'po-p104-1', storeA.id, 'ship-p104-reship', 'reship', 'received', '2026-12-30', now, now]
    );

    // 场景 4：订单与明细金额勾稽失败 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO orders (
            id, organization_id, store_id, order_no, business_date, channel, dining_mode,
            status, payment_status, subtotal_fen, discount_fen, total_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ord-bad-math', org.id, storeA.id, 'ORD-BAD-MATH', '2026-12-28', 'mini', 'dine_in', 'pending_payment', 'unpaid', 1800, 200, 1800, now, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        ordersRepo.createOrderWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            orderNo: 'ORD-BAD-ITEMS-SUM',
            businessDate: '2026-12-28',
            subtotalFen: 2000,
            totalFen: 2000,
            items: [
              {
                productId: 'prod-beef',
                productNameSnapshot: '招牌鲜汤牛肉河粉',
                unitPriceFen: 1800,
                qty: 1,
                lineTotalFen: 1800,
              },
            ],
          },
          ts
        ),
      RangeError
    );

    // 场景 5：结算明细金额 != 账本金额 / 批次净额 != 明细合计 / 同门店同结算日重复正式批次 -> 全部拒绝
    const le1 = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order1.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );
    const le2 = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order2.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );

    // 5a: 结算明细金额 != 账本金额（仓储拦截）
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-BAD-ITEM-AMT',
            settlementDate: '2026-12-29',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 1500,
            netFen: 1500,
            items: [{ ledgerEntryId: le1.id, amountFen: 1500 }],
          },
          ts
        ),
      err => err.code === 'ERR_SETTLEMENT_ITEM_AMOUNT_MISMATCH'
    );
    // 5b: 批次净额 != 明细合计（仓储拦截）
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-BAD-NET-SUM',
            settlementDate: '2026-12-29',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 2000,
            netFen: 2000,
            items: [{ ledgerEntryId: le1.id, amountFen: 1800 }],
          },
          ts
        ),
      err => err.code === 'ERR_SETTLEMENT_NET_MISMATCH'
    );
    // 5c: 原生 SQL 插入金额篡改的 settlement_items 被组合外键直接拦截
    db.run(
      `INSERT INTO settlement_batches (
        id, organization_id, store_id, batch_no, settlement_date, period_start_date, period_end_date,
        gross_fen, refund_fen, fee_fen, net_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['sb-draft-raw', org.id, storeA.id, 'SET-DRAFT-RAW', '2026-12-29', '2026-12-28', '2026-12-28', 1800, 0, 0, 1800, 'draft', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO settlement_items (
            id, settlement_batch_id, organization_id, store_id, ledger_entry_id, amount_fen, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ['si-bad-raw', 'sb-draft-raw', org.id, storeA.id, le1.id, 1799, now]
        ),
      /FOREIGN KEY constraint failed/i
    );
    // 原生 SQL 将明细未对齐的 draft 批次升为正式状态 -> 触发器拒绝
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'pending_payout' WHERE id = ?", ['sb-draft-raw']),
      /ERR_SETTLEMENT_NET_MISMATCH/
    );

    // 5d: 正常正式批次成功，同门店同结算日第二个正式批次拒绝
    const formalBatch = ledgerRepo.createSettlementBatchWithItems(
      {
        organizationId: org.id,
        storeId: storeA.id,
        batchNo: 'SET-FORMAL-1',
        settlementDate: '2026-12-29',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 1800,
        netFen: 1800,
        status: 'pending_payout',
        items: [{ ledgerEntryId: le1.id, amountFen: 1800 }],
      },
      ts
    );
    assert.equal(formalBatch.netFen, 1800);
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-FORMAL-DUP',
            settlementDate: '2026-12-29',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 1800,
            netFen: 1800,
            status: 'pending_payout',
            items: [{ ledgerEntryId: le2.id, amountFen: 1800 }],
          },
          ts
        ),
      /UNIQUE constraint failed/i
    );

    // 场景 6：金额/库存数量超安全整数上限（> Number.MAX_SAFE_INTEGER）与非法下限 -> 拒绝
    const OVER_MAX_SAFE = 9007199254740992n;
    const UNDER_MIN_SAFE = -9007199254740992n;
    assert.throws(
      () =>
        db.run(
          `INSERT INTO products (id, organization_id, sku_code, name, category, base_price_fen, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['p-overflow', org.id, 'SKU-OVERFLOW', '天价粉', '汤粉', OVER_MAX_SAFE, now, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_balances (
            id, organization_id, store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ib-overflow', org.id, storeA.id, 'ing-rice', OVER_MAX_SAFE, 0, OVER_MAX_SAFE, now]
        ),
      /CHECK constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id, entry_type, line_no, amount_fen, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['le-underflow', org.id, storeA.id, 'retail_refund', 'order', order2.id, 'refund', 9, UNDER_MIN_SAFE, '2026-12-28', now]
        ),
      /CHECK constraint failed/i
    );
  } finally {
    db.close();
  }
});

test('PR16 P1-05 迁移完整性：缺号/空目录拒绝、含 COMMIT+错误 SQL 不留半表、回滚失败如实报告与多进程并发迁移只应用一次', async () => {
  const dir = makeTempDir('xunwei-p105-');
  try {
    // 1. 缺 002 拒绝（ERR_MIGRATION_VERSION_GAP）
    const gapDir = join(dir, 'gap-migrations');
    cpSync(DEFAULT_MIGRATIONS_DIR, gapDir, { recursive: true });
    unlinkSync(join(gapDir, '002_auth_rbac_sessions.sql'));
    const dbGap = openDatabase({ path: ':memory:' });
    try {
      assert.throws(
        () => runMigrations(dbGap, { migrationsDir: gapDir }),
        err => err instanceof MigrationError && err.code === 'ERR_MIGRATION_VERSION_GAP' && err.details.expectedVersion === 2
      );
    } finally {
      dbGap.close();
    }

    // 2. 空目录拒绝（ERR_MIGRATIONS_DIR_EMPTY）
    const emptyDir = join(dir, 'empty-migrations');
    mkdirSync(emptyDir, { recursive: true });
    const dbEmpty = openDatabase({ path: ':memory:' });
    try {
      assert.throws(
        () => runMigrations(dbEmpty, { migrationsDir: emptyDir }),
        err => err instanceof MigrationError && err.code === 'ERR_MIGRATIONS_DIR_EMPTY'
      );
    } finally {
      dbEmpty.close();
    }

    // 3. 迁移文件含 COMMIT + 建表 + 错误 SQL：拒绝执行且不留半建表
    const txSqlDir = join(dir, 'tx-sql-migrations');
    cpSync(DEFAULT_MIGRATIONS_DIR, txSqlDir, { recursive: true });
    writeFileSync(
      join(txSqlDir, '011_sneaky_commit.sql'),
      'CREATE TABLE sneaky_half_table (id TEXT PRIMARY KEY) STRICT;\nCOMMIT;\nCREATE TABLE sneaky_after_commit (id TEXT PRIMARY KEY) STRICT;\nTHIS IS INVALID SQL;\n',
      'utf8'
    );
    const dbTxSql = openDatabase({ path: ':memory:' });
    try {
      assert.throws(
        () => runMigrations(dbTxSql, { migrationsDir: txSqlDir }),
        err => err instanceof MigrationError && err.code === 'ERR_MIGRATION_FORBIDDEN_TX_SQL'
      );
      assert.equal(listDatabaseTables(dbTxSql).includes('sneaky_half_table'), false);
      assert.equal(listDatabaseTables(dbTxSql).includes('sneaky_after_commit'), false);
    } finally {
      dbTxSql.close();
    }

    // 4. 回滚失败如实报告 ERR_MIGRATION_ROLLBACK_FAILED（不谎称已回滚）
    const rbFailDir = join(dir, 'rb-fail-migrations');
    mkdirSync(rbFailDir, { recursive: true });
    writeFileSync(join(rbFailDir, '001_fail_and_rb_fail.sql'), 'CREATE TABLE dummy_rb (id TEXT PRIMARY KEY) STRICT;\n', 'utf8');
    const mockDb = {
      exec(sql) {
        if (/CREATE TABLE dummy_rb/i.test(sql)) {
          throw new Error('模拟 DDL 执行异常');
        }
        if (/^\s*ROLLBACK/i.test(sql)) {
          throw new Error('模拟底层回滚异常');
        }
      },
      all() {
        return [];
      },
      get() {
        return null;
      },
      run() {
        return { changes: 0, lastInsertRowid: null };
      },
    };
    assert.throws(
      () => runMigrations(mockDb, { migrationsDir: rbFailDir }),
      err => {
        assert.equal(err instanceof MigrationError, true);
        assert.equal(err.code, 'ERR_MIGRATION_ROLLBACK_FAILED');
        assert.equal(err.details.rollbackSucceeded, false);
        assert.match(err.message, /回滚失败/);
        assert.match(err.details.originalError.message, /模拟 DDL 执行异常/);
        assert.match(err.details.rollbackError.message, /模拟底层回滚异常/);
        return true;
      }
    );

    // 5. 多进程并发迁移同一全新数据库：4 个子进程并发执行，0 失败，每个版本仅应用一次
    const concurrentDbPath = join(dir, 'concurrent', 'multi.sqlite');
    const workerScript = join(dir, 'migrate-worker.mjs');
    const connUrl = new URL('../server/db/connection.mjs', import.meta.url).href;
    const migUrl = new URL('../server/db/migrate.mjs', import.meta.url).href;
    writeFileSync(
      workerScript,
      `import { openDatabase } from ${JSON.stringify(connUrl)};
import { runMigrations } from ${JSON.stringify(migUrl)};
const db = openDatabase({ path: process.argv[2], busyTimeoutMs: 10000 });
try {
  const res = runMigrations(db);
  process.stdout.write(JSON.stringify({
    currentVersion: res.currentVersion,
    appliedVersions: res.applied.map(m => m.version),
    skippedVersions: res.skipped.map(m => m.version),
    totalApplied: res.totalApplied,
  }));
} finally {
  db.close();
}
`,
      'utf8'
    );

    const runWorker = () =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [workerScript, concurrentDbPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', rejectPromise);
        child.on('close', code => {
          if (code !== 0) {
            rejectPromise(new Error(`并发迁移子进程退出码 ${code}: ${stderr}`));
          } else {
            resolvePromise(JSON.parse(stdout));
          }
        });
      });

    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    const allAppliedVersions = results.flatMap(r => r.appliedVersions).sort((a, b) => a - b);
    assert.deepEqual(allAppliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const r of results) {
      assert.equal(r.currentVersion, 10);
      assert.equal(r.totalApplied, 10);
    }

    const verifyDb = openDatabase({ path: concurrentDbPath });
    try {
      assert.deepEqual(listDatabaseTables(verifyDb), EXPECTED_CORE_TABLES);
      assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM schema_migrations').cnt, 10);
    } finally {
      verifyDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR16 P1-06 目录与文件权限：已有 0755 目录权限不变、新建目录 0700、DB/WAL/SHM 0600 及文档校验', () => {
  const dir = makeTempDir('xunwei-p106-');
  const existingDir = join(dir, 'existing-public-0755');
  mkdirSync(existingDir, { mode: 0o755 });
  if (process.platform !== 'win32') {
    chmodSync(existingDir, 0o755);
  }

  let dbExisting;
  let dbNewDir;
  try {
    // 1. 已有 0755 目录：初始化后目录权限保持 0755 不变，且 DB/WAL/SHM 文件均为 0600
    const dbPathInExisting = join(existingDir, 'app.sqlite');
    dbExisting = openDatabase({ path: dbPathInExisting });
    runMigrations(dbExisting);
    // 写入一条记录确保 WAL/SHM 伴生文件生成
    dbExisting.run(
      `INSERT INTO organizations (id, code, name, org_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['org-perm', 'PERM', '权限测试', 'headquarters', '2026-12-28T02:00:00.000Z', '2026-12-28T02:00:00.000Z']
    );

    if (process.platform !== 'win32') {
      assert.equal(statSync(existingDir).mode & 0o777, 0o755);
      assert.equal(statSync(dbPathInExisting).mode & 0o777, 0o600);
      assert.equal(existsSync(`${dbPathInExisting}-wal`), true);
      assert.equal(statSync(`${dbPathInExisting}-wal`).mode & 0o777, 0o600);
      if (existsSync(`${dbPathInExisting}-shm`)) {
        assert.equal(statSync(`${dbPathInExisting}-shm`).mode & 0o777, 0o600);
      }
    }

    // 2. 程序新建的专用数据子目录：父目录保持 0755，新建子目录设为 0700
    const createdSubDir = join(existingDir, 'dedicated-data');
    const dbPathInNewDir = join(createdSubDir, 'xunwei.sqlite');
    dbNewDir = openDatabase({ path: dbPathInNewDir });
    if (process.platform !== 'win32') {
      assert.equal(statSync(existingDir).mode & 0o777, 0o755);
      assert.equal(statSync(createdSubDir).mode & 0o777, 0o700);
      assert.equal(statSync(dbPathInNewDir).mode & 0o777, 0o600);
    }

    // 3. 文档验证：Altare 验证命令使用独立临时子目录、补充 PG BIGINT 映射与同步迁 PG 说明
    const docText = readFileSync(resolve(root, 'docs/v06-production-foundation.md'), 'utf8');
    assert.doesNotMatch(docText, /--db \/tmp\/xunwei-altare-check\.sqlite/);
    assert.match(docText, /mktemp -d/);
    assert.match(docText, /BIGINT/);
    assert.match(docText, /同步接口迁 PG/);
  } finally {
    if (dbExisting) dbExisting.close();
    if (dbNewDir) dbNewDir.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// PR16 第二轮 P1-01 ~ P1-04 专项回归测试（记录建立后修改/替换/状态流转防护）
// ============================================================================

test('PR16 二轮 P1-01 事务句柄禁手动事务控制：tx.exec/tx.run 拒 COMMIT/BEGIN/ROLLBACK/SAVEPOINT/RELEASE 且回滚 manual 记录，放行触发器 BEGIN...END', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, ts } = seedTwoStores(db);
    const now = ts.toISOString();

    // 1. tx.exec('COMMIT') 抛错并回滚，manual 记录不在库
    assert.throws(
      () =>
        withTransaction(db, tx => {
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-manual-commit', org.id, 'MAN01', '手动提交测试店', 'direct', now, now]
          );
          tx.exec('COMMIT');
        }),
      err => err instanceof TransactionControlError && err.code === 'ERR_TX_CONTROL_FORBIDDEN'
    );
    assert.equal(isInTransaction(db), false);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-manual-commit']), null);

    // 2. tx.run('COMMIT') / SAVEPOINT / RELEASE / ROLLBACK / BEGIN / END 及注释混淆全部拒绝
    const forbiddenStatements = [
      ['exec', 'COMMIT;'],
      ['run', 'COMMIT'],
      ['get', 'COMMIT'],
      ['all', 'COMMIT'],
      ['exec', 'BEGIN IMMEDIATE;'],
      ['run', 'BEGIN'],
      ['exec', 'ROLLBACK;'],
      ['run', 'ROLLBACK TO SAVEPOINT xw_sp_1'],
      ['exec', 'SAVEPOINT manual_sp;'],
      ['run', 'SAVEPOINT manual_sp'],
      ['exec', 'RELEASE manual_sp;'],
      ['run', 'RELEASE SAVEPOINT manual_sp'],
      ['exec', 'END TRANSACTION;'],
      ['exec', '/* leading comment */ COMMIT; -- trailing'],
      ['exec', '-- line comment\nSAVEPOINT sneaky_sp'],
      ['exec', 'SELECT 1; /* mid */ RELEASE sneaky_sp;'],
      ['exec', 'CREATE TRIGGER t_bad AFTER INSERT ON organizations BEGIN COMMIT; END;'],
      ['exec', 'CREATE TRIGGER t_bad2 AFTER INSERT ON organizations BEGIN SELECT 1; END; COMMIT;'],
    ];

    for (const [method, sql] of forbiddenStatements) {
      assert.throws(
        () =>
          withTransaction(db, tx => {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-manual-check', org.id, 'MANCK', '禁手控事务测试', 'direct', now, now]
            );
            tx[method](sql);
          }),
        err => err instanceof TransactionControlError && err.code === 'ERR_TX_CONTROL_FORBIDDEN',
        `应拒绝 tx.${method}(${JSON.stringify(sql)})`
      );
      assert.equal(isInTransaction(db), false);
      assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-manual-check']), null);
    }

    // 3. 字符串字面量/注释中的关键字与合法 CREATE TRIGGER ... BEGIN ... END 放行
    withTransaction(db, tx => {
      const row = tx.get("/* COMMIT */ SELECT 'BEGIN; COMMIT; ROLLBACK;' AS literal");
      assert.equal(row.literal, 'BEGIN; COMMIT; ROLLBACK;');
      tx.exec(`
        CREATE TRIGGER trg_test_tx_allowed
        AFTER INSERT ON organizations
        BEGIN
          SELECT CASE WHEN NEW.id = '' THEN RAISE(ABORT, 'empty') END;
        END;
      `);
    });
    assert.notEqual(
      db.get("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_test_tx_allowed'"),
      null
    );
  } finally {
    db.close();
  }
});

test('PR16 二轮 P1-02 永久幂等防 REPLACE 覆盖与显式业务类型保留策略（payment.refund 过期清理后不可重新 claimed）', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    // 连接层统一启用并验证 PRAGMA recursive_triggers = ON
    assert.equal(db.getInfo().pragmas.recursiveTriggers, true);
    assert.equal(db.get('PRAGMA recursive_triggers').recursive_triggers, 1);

    const { org, storeA, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const idemRepo = createIdempotencyRepository(db);

    // 1. payment.refund 识别为资金类（businessType='refund', retentionPolicy='permanent'）
    const refundOwner = {
      scope: 'payment.refund',
      idempotencyKey: 'refund-idem-001',
      organizationId: org.id,
      storeId: storeA.id,
    };
    const refundExec = idemRepo.executeInTransaction(
      {
        ...refundOwner,
        payload: { orderId: 'ord-1', amountFen: 500 },
        ttlMs: 1000,
      },
      () => ({ responseStatus: 200, responseBody: { refundId: 'ref-001', amountFen: 500 } }),
      ts
    );
    assert.equal(refundExec.replayed, false);
    assert.equal(refundExec.record.businessType, 'refund');
    assert.equal(refundExec.record.retentionPolicy, 'permanent');

    // 2. 过期清理后 payment.refund 仍保留，同键不得重新 claimed（只能 replay 原结果）
    const farFuture = new Date('2030-01-01T00:00:00.000Z');
    assert.equal(idemRepo.purgeExpired(farFuture), 0);
    const afterPurge = idemRepo.claimOrReplay(
      {
        ...refundOwner,
        payload: { orderId: 'ord-1', amountFen: 500 },
      },
      farFuture
    );
    assert.equal(afterPurge.outcome, 'replay');
    assert.deepEqual(afterPurge.responseBody, { refundId: 'ref-001', amountFen: 500 });

    // 3. INSERT OR REPLACE 覆盖永久记录（按主键 id 或按唯一键 namespace+key）全部拒绝
    const permRec = refundExec.record;
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO idempotency_keys (
            id, namespace, scope, business_type, idempotency_key, request_hash, retention_policy,
            status, response_status, response_body_json,
            organization_id, store_id, actor_user_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            permRec.id,
            permRec.namespace,
            permRec.scope,
            'refund',
            permRec.idempotencyKey,
            permRec.requestHash,
            'permanent',
            'in_progress',
            null,
            null,
            org.id,
            storeA.id,
            null,
            now,
            now,
            now,
          ]
        ),
      /ERR_IDEMPOTENCY_PERMANENT_NO_DELETE/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO idempotency_keys (
            id, namespace, scope, business_type, idempotency_key, request_hash, retention_policy,
            status, response_status, response_body_json,
            organization_id, store_id, actor_user_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'new-id-replace-perm',
            permRec.namespace,
            permRec.scope,
            'refund',
            permRec.idempotencyKey,
            permRec.requestHash,
            'permanent',
            'in_progress',
            null,
            null,
            org.id,
            storeA.id,
            null,
            now,
            now,
            now,
          ]
        ),
      /ERR_IDEMPOTENCY_PERMANENT_NO_DELETE/
    );
    assert.equal(idemRepo.getKey(refundOwner).status, 'completed');

    // 4. 无法识别的 scope 不得默认可清理（fail-safe 为 financial/permanent），显式传 ephemeral 拒绝
    const unknownOwner = {
      scope: 'custom.unlisted.operation',
      idempotencyKey: 'unknown-001',
      organizationId: org.id,
      storeId: storeA.id,
    };
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          { ...unknownOwner, payload: { x: 1 }, retentionPolicy: 'ephemeral' },
          ts
        ),
      RangeError
    );
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          { ...refundOwner, idempotencyKey: 'downgrade-biztype', businessType: 'non_financial', payload: { x: 1 } },
          ts
        ),
      RangeError
    );
    const unknownExec = idemRepo.executeInTransaction(
      { ...unknownOwner, payload: { x: 1 }, ttlMs: 1000 },
      () => ({ responseStatus: 200, responseBody: { ok: true } }),
      ts
    );
    assert.equal(unknownExec.record.businessType, 'financial');
    assert.equal(unknownExec.record.retentionPolicy, 'permanent');
    assert.equal(idemRepo.purgeExpired(farFuture), 0);
    assert.equal(idemRepo.claimOrReplay({ ...unknownOwner, payload: { x: 1 } }, farFuture).outcome, 'replay');

    // 5. 显式非资金业务类型可设为 ephemeral，但已完成记录同样拒绝 INSERT OR REPLACE 覆盖，仅允许 purgeExpired 清理
    const ephOwner = {
      scope: 'custom.store.banner',
      idempotencyKey: 'banner-001',
      organizationId: org.id,
      storeId: storeA.id,
    };
    const ephExec = idemRepo.executeInTransaction(
      { ...ephOwner, businessType: 'catalog_config', payload: { text: '上新' }, ttlMs: 1000 },
      () => ({ responseStatus: 200, responseBody: { saved: true } }),
      ts
    );
    assert.equal(ephExec.record.businessType, 'catalog_config');
    assert.equal(ephExec.record.retentionPolicy, 'ephemeral');
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO idempotency_keys (
            id, namespace, scope, business_type, idempotency_key, request_hash, retention_policy,
            status, response_status, response_body_json,
            organization_id, store_id, actor_user_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ephExec.record.id,
            ephExec.record.namespace,
            ephExec.record.scope,
            'catalog_config',
            ephExec.record.idempotencyKey,
            ephExec.record.requestHash,
            'ephemeral',
            'in_progress',
            null,
            null,
            org.id,
            storeA.id,
            null,
            now,
            now,
            now,
          ]
        ),
      /ERR_IDEMPOTENCY_COMPLETED_NO_DELETE/
    );
    // 数据库层 CHECK 同样拦截资金业务类型写入 ephemeral
    assert.throws(
      () =>
        db.run(
          `INSERT INTO idempotency_keys (
            id, namespace, scope, business_type, idempotency_key, request_hash, retention_policy,
            status, organization_id, store_id, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'raw-bad-eph',
            'ns-raw-bad',
            'payment.refund',
            'refund',
            'raw-k1',
            computeRequestHash({ raw: 1 }),
            'ephemeral',
            'in_progress',
            org.id,
            storeA.id,
            now,
            now,
            now,
          ]
        ),
      /CHECK constraint failed/i
    );
    // 过期后仅清理 ephemeral 记录，permanent 记录全数保留
    assert.equal(idemRepo.purgeExpired(farFuture), 1);
    assert.equal(idemRepo.getKey(ephOwner), null);
    assert.notEqual(idemRepo.getKey(refundOwner), null);
    assert.notEqual(idemRepo.getKey(unknownOwner), null);
  } finally {
    db.close();
  }
});

test('PR16 二轮 P1-03 来源关联全生命周期：订单换店/来源删改拒绝、库存多态来源保护、账本 REPLACE 500→999 拒绝', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ledgerRepo = createLedgerRepository(db);

    // 创建一笔不挂 order_items 的裸订单（专测不依赖子表 FK，纯由账本/库存反向触发器拦截换店与删除）
    db.run(
      `INSERT INTO orders (
        id, organization_id, store_id, order_no, business_date, channel, dining_mode,
        status, payment_status, subtotal_fen, total_fen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ord-src-lock', org.id, storeA.id, 'ORD-SRC-LOCK', '2026-12-28', 'mini', 'dine_in', 'paid', 'paid', 500, 500, now, now]
    );
    const le500 = ledgerRepo.appendEntry(
      {
        id: 'le-500',
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: 'ord-src-lock',
        entryType: 'credit',
        lineNo: 1,
        amountFen: 500,
        businessDate: '2026-12-28',
      },
      ts
    );
    assert.equal(le500.amountFen, 500);

    // 1. 已被账本引用的订单：禁换店、禁改 ID、禁删除、禁 REPLACE；正常状态流转允许
    assert.throws(
      () => db.run('UPDATE orders SET store_id = ? WHERE id = ?', [storeB.id, 'ord-src-lock']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE orders SET id = ? WHERE id = ?', ['ord-renamed', 'ord-src-lock']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    assert.throws(
      () => db.run('DELETE FROM orders WHERE id = ?', ['ord-src-lock']),
      /ERR_SOURCE_REFERENCED/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO orders (
            id, organization_id, store_id, order_no, business_date, channel, dining_mode,
            status, payment_status, subtotal_fen, total_fen, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ord-src-lock', org.id, storeB.id, 'ORD-SRC-LOCK', '2026-12-28', 'mini', 'dine_in', 'paid', 'paid', 500, 500, now, now]
        ),
      /ERR_SOURCE_REFERENCED/
    );
    // 正常业务状态流转不受影响
    db.run("UPDATE orders SET status = 'completed', updated_at = ? WHERE id = ?", [now, 'ord-src-lock']);
    assert.equal(db.get('SELECT status, store_id FROM orders WHERE id = ?', ['ord-src-lock']).status, 'completed');

    // 2. 账本禁 REPLACE 修改历史（金额 500→999，无论是按 id 冲突还是按唯一业务键冲突）
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id,
            entry_type, line_no, amount_fen, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['le-500', org.id, storeA.id, 'retail_revenue', 'order', 'ord-src-lock', 'credit', 1, 999, '2026-12-28', now]
        ),
      /ERR_LEDGER_DELETE_FORBIDDEN/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id,
            entry_type, line_no, amount_fen, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['le-500-replaced-id', org.id, storeA.id, 'retail_revenue', 'order', 'ord-src-lock', 'credit', 1, 999, '2026-12-28', now]
        ),
      /ERR_LEDGER_DELETE_FORBIDDEN/
    );
    assert.equal(db.get('SELECT amount_fen FROM ledger_entries WHERE id = ?', ['le-500']).amount_fen, 500);

    // 3. 库存多态来源全生命周期保护（inventory_balances / inventory_batches / purchase_receipts / audit_logs）
    db.run(
      `INSERT INTO inventory_balances (
        id, organization_id, store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ib-src-1', org.id, storeA.id, 'ing-rice', 1000, 0, 1000, now]
    );
    db.run(
      `INSERT INTO inventory_batches (
        id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
        initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['batch-src-1', org.id, storeA.id, 'ing-rice', 'B-SRC-01', 'initial', 'ib-src-1', 1000, 1000, '2026-12-28', '2026-12-31', now, now]
    );
    db.run(
      `INSERT INTO inventory_movements (
        id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
        source_type, source_id, business_date, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['im-src-batch', org.id, storeA.id, 'ing-rice', 'stocktake_adjust', -100, 900, 'inventory_batch', 'batch-src-1', '2026-12-28', now]
    );
    db.run(
      `INSERT INTO audit_logs (
        id, organization_id, store_id, actor_label, action, target_type, target_id, outcome,
        business_date, occurred_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['al-src-1', org.id, storeA.id, 'hq/admin', 'inventory.adjust', 'ingredient', 'ing-rice', 'success', '2026-12-28', now, now]
    );
    db.run(
      `INSERT INTO inventory_movements (
        id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
        source_type, source_id, business_date, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['im-src-audit', org.id, storeA.id, 'ing-rice', 'stocktake_adjust', 50, 950, 'audit_log', 'al-src-1', '2026-12-28', now]
    );

    // inventory_balances 已被 inventory_batches 引用：禁删、禁换店、禁改原料；正常更新余量允许
    assert.throws(() => db.run('DELETE FROM inventory_balances WHERE id = ?', ['ib-src-1']), /ERR_SOURCE_REFERENCED/);
    assert.throws(
      () => db.run('UPDATE inventory_balances SET store_id = ? WHERE id = ?', [storeB.id, 'ib-src-1']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE inventory_balances SET ingredient_id = ? WHERE id = ?', ['ing-beef', 'ib-src-1']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    db.run('UPDATE inventory_balances SET on_hand_qty = 950, available_qty = 950, updated_at = ? WHERE id = ?', [now, 'ib-src-1']);

    // inventory_batches 已被 inventory_movements 引用：禁删、禁换店、禁改原料；正常扣减 remaining_qty 允许
    assert.throws(() => db.run('DELETE FROM inventory_batches WHERE id = ?', ['batch-src-1']), /ERR_SOURCE_REFERENCED/);
    assert.throws(
      () => db.run('UPDATE inventory_batches SET store_id = ? WHERE id = ?', [storeB.id, 'batch-src-1']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE inventory_batches SET ingredient_id = ? WHERE id = ?', ['ing-beef', 'batch-src-1']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
    db.run('UPDATE inventory_batches SET remaining_qty = 900, updated_at = ? WHERE id = ?', [now, 'batch-src-1']);

    // audit_logs 已被 inventory_movements 引用：禁删、禁换店
    assert.throws(() => db.run('DELETE FROM audit_logs WHERE id = ?', ['al-src-1']), /ERR_SOURCE_REFERENCED/);
    assert.throws(
      () => db.run('UPDATE audit_logs SET store_id = ? WHERE id = ?', [storeB.id, 'al-src-1']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );

    // purchase_receipts 已被 inventory_batches 引用：禁删、禁改 stage/store_id
    seedPurchaseOrderWithReceipt(db, {
      orgId: org.id,
      storeId: storeA.id,
      poId: 'po-src-lock',
      poNo: 'CG-SRC-LOCK',
      shipmentId: 'ship-src-lock',
      shipmentNo: 'SH-SRC-LOCK',
      receiptId: 'rcpt-src-lock',
      stage: 'initial',
      now,
    });
    db.run(
      `INSERT INTO inventory_batches (
        id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
        initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['batch-rcpt-1', org.id, storeA.id, 'ing-rice', 'B-RCPT-01', 'purchase_receipt', 'rcpt-src-lock', 500, 500, '2026-12-28', '2026-12-31', now, now]
    );
    assert.throws(() => db.run('DELETE FROM purchase_receipts WHERE id = ?', ['rcpt-src-lock']), /ERR_SOURCE_REFERENCED/);
    assert.throws(
      () => db.run("UPDATE purchase_receipts SET stage = 'reship' WHERE id = ?", ['rcpt-src-lock']),
      /ERR_SOURCE_IDENTITY_IMMUTABLE/
    );
  } finally {
    db.close();
  }
});

test('PR16 二轮 P1-04 退款/结算状态完整性：GPT 四场景全拒（双成功交易、改金额10分、净额300无明细正式批次、正式批次追加999明细）', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ordersRepo = createOrdersRepository(db);
    const ledgerRepo = createLedgerRepository(db);

    const order1 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-r2-1',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-R2-1',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );
    const order2 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-r2-2',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-R2-2',
        businessDate: '2026-12-28',
        subtotalFen: 999,
        totalFen: 999,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 999,
            qty: 1,
            lineTotalFen: 999,
          },
        ],
      },
      ts
    );

    db.run(
      `INSERT INTO payment_intents (
        id, organization_id, store_id, order_id, biz_type, provider, amount_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pi-r2-1', org.id, storeA.id, order1.id, 'retail_order', 'simulated', 1800, 'processing', now, now]
    );
    // 允许先有失败尝试
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-r2-fail', 'pi-r2-1', org.id, storeA.id, 'simulated', 'TX-R2-FAIL', 1800, 'failed', '2026-12-28', now, now]
    );
    // 第一条成功交易
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-r2-ok-1', 'pi-r2-1', org.id, storeA.id, 'simulated', 'TX-R2-OK-1', 1800, 'succeeded', '2026-12-28', now, now]
    );
    // 正常将支付意图推进至 succeeded 允许
    db.run("UPDATE payment_intents SET status = 'succeeded', updated_at = ? WHERE id = ?", [now, 'pi-r2-1']);

    // GPT 场景 1：同一支付意图插入第二条成功交易或将失败交易改为成功 -> 全部拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pt-r2-ok-2', 'pi-r2-1', org.id, storeA.id, 'simulated', 'TX-R2-OK-2', 1800, 'succeeded', '2026-12-28', now, now]
        ),
      /UNIQUE constraint failed/i
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'succeeded' WHERE id = ?", ['pt-r2-fail']),
      /UNIQUE constraint failed/i
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pt-r2-ok-1', 'pi-r2-1', org.id, storeA.id, 'simulated', 'TX-R2-OK-1', 1800, 'succeeded', '2026-12-28', now, now]
        ),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );

    // GPT 场景 2：已成功交易/支付意图改金额 10 分、改归属/来源，或已成功退款回退状态/改金额 10 分释放额度 -> 全部拒绝
    assert.throws(
      () => db.run('UPDATE payment_transactions SET amount_fen = 10 WHERE id = ?', ['pt-r2-ok-1']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE payment_intents SET amount_fen = 10 WHERE id = ?', ['pi-r2-1']),
      /ERR_PAYMENT_INTENT_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE payment_transactions SET store_id = ? WHERE id = ?', [storeB.id, 'pt-r2-ok-1']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'failed' WHERE id = ?", ['pt-r2-ok-1']),
      /ERR_PAYMENT_TX_STATUS_INVALID/
    );

    // 全额退款成功 1800 分后，禁回退为 failed/pending、禁改金额为 10 分、禁删/REPLACE，且仍不可再退
    db.run(
      `INSERT INTO refunds (
        id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, refunded_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['ref-r2-full', org.id, storeA.id, order1.id, 'pt-r2-ok-1', 'REF-R2-FULL', 1800, 'succeeded', '2026-12-28', now, now]
    );
    assert.throws(
      () => db.run("UPDATE refunds SET status = 'failed' WHERE id = ?", ['ref-r2-full']),
      /ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    assert.throws(
      () => db.run("UPDATE refunds SET status = 'pending' WHERE id = ?", ['ref-r2-full']),
      /ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE refunds SET amount_fen = 10 WHERE id = ?', ['ref-r2-full']),
      /ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    assert.throws(
      () => db.run('DELETE FROM refunds WHERE id = ?', ['ref-r2-full']),
      /ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    // REPLACE 试图将已成功退款覆盖为 failed 或 10 分以释放额度 -> 全部拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, refunded_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-r2-full', org.id, storeA.id, order1.id, 'pt-r2-ok-1', 'REF-R2-FULL', 10, 'failed', '2026-12-28', now, now]
        ),
      /ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, refunded_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-r2-full', org.id, storeA.id, order1.id, 'pt-r2-ok-1', 'REF-R2-FULL', 10, 'succeeded', '2026-12-28', now, now]
        ),
      /ERR_REFUND_CUMULATIVE_EXCEEDS_PAYMENT|ERR_REFUND_SUCCEEDED_IMMUTABLE/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO refunds (
            id, organization_id, store_id, order_id, payment_transaction_id, refund_no, amount_fen, status, business_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['ref-r2-extra', org.id, storeA.id, order1.id, 'pt-r2-ok-1', 'REF-R2-EXTRA', 100, 'succeeded', '2026-12-28', now]
        ),
      /ERR_REFUND_CUMULATIVE_EXCEEDS_PAYMENT/
    );

    // GPT 场景 3：净额 300 无明细正式批次（直插正式 / 草稿升正式 / 净额 0 无明细升正式）-> 全部拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO settlement_batches (
            id, organization_id, store_id, batch_no, settlement_date, period_start_date, period_end_date,
            gross_fen, refund_fen, fee_fen, net_fen, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['sb-empty-300', org.id, storeA.id, 'SET-EMPTY-300', '2026-12-29', '2026-12-28', '2026-12-28', 300, 0, 0, 300, 'pending_payout', now, now]
        ),
      /ERR_SETTLEMENT_MUST_START_DRAFT/
    );
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-REPO-EMPTY-300',
            settlementDate: '2026-12-29',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 300,
            netFen: 300,
            status: 'pending_payout',
            items: [],
          },
          ts
        ),
      err => err.code === 'ERR_SETTLEMENT_ITEMS_REQUIRED'
    );
    // 净额 0 但无明细的草稿批次也禁止转为正式状态
    db.run(
      `INSERT INTO settlement_batches (
        id, organization_id, store_id, batch_no, settlement_date, period_start_date, period_end_date,
        gross_fen, refund_fen, fee_fen, net_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['sb-empty-zero', org.id, storeA.id, 'SET-EMPTY-0', '2026-12-29', '2026-12-28', '2026-12-28', 0, 0, 0, 0, 'draft', now, now]
    );
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'pending_payout' WHERE id = ?", ['sb-empty-zero']),
      /ERR_SETTLEMENT_ITEMS_REQUIRED/
    );
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'carry_forward' WHERE id = ?", ['sb-empty-zero']),
      /ERR_SETTLEMENT_ITEMS_REQUIRED/
    );

    // GPT 场景 4：正式批次（pending_payout）禁追加 999 明细、禁删除/替换明细、禁退回草稿、禁篡改净额
    const le1800 = ledgerRepo.appendEntry(
      {
        id: 'le-r2-1800',
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order1.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );
    const le999 = ledgerRepo.appendEntry(
      {
        id: 'le-r2-999',
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order2.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 999,
        businessDate: '2026-12-28',
      },
      ts
    );

    const formalBatch = ledgerRepo.createSettlementBatchWithItems(
      {
        id: 'sb-r2-formal',
        organizationId: org.id,
        storeId: storeA.id,
        batchNo: 'SET-R2-FORMAL',
        settlementDate: '2026-12-29',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 1800,
        netFen: 1800,
        status: 'pending_payout',
        items: [{ id: 'si-r2-1800', ledgerEntryId: le1800.id, amountFen: 1800 }],
      },
      ts
    );
    assert.equal(formalBatch.status, 'pending_payout');

    // 正式批次追加 999 明细 -> 拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO settlement_items (
            id, settlement_batch_id, organization_id, store_id, ledger_entry_id, amount_fen, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ['si-r2-sneak-999', formalBatch.id, org.id, storeA.id, le999.id, 999, now]
        ),
      /ERR_SETTLEMENT_BATCH_NOT_DRAFT/
    );
    // 正式批次删除/替换明细（包括从草稿批次通过 REPLACE 偷走已归集流水）-> 拒绝
    assert.throws(
      () => db.run('DELETE FROM settlement_items WHERE id = ?', ['si-r2-1800']),
      /ERR_SETTLEMENT_ITEMS_IMMUTABLE/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO settlement_items (
            id, settlement_batch_id, organization_id, store_id, ledger_entry_id, amount_fen, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ['si-r2-steal', 'sb-empty-zero', org.id, storeA.id, le1800.id, 1800, now]
        ),
      /ERR_SETTLEMENT_ITEMS_IMMUTABLE/
    );
    // 正式批次禁退回草稿、禁改金额、禁删/REPLACE
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'draft' WHERE id = ?", [formalBatch.id]),
      /ERR_SETTLEMENT_STATUS_TRANSITION_INVALID/
    );
    assert.throws(
      () => db.run('UPDATE settlement_batches SET gross_fen = 2799, net_fen = 2799 WHERE id = ?', [formalBatch.id]),
      /ERR_SETTLEMENT_BATCH_IMMUTABLE/
    );
    assert.throws(
      () => db.run('DELETE FROM settlement_batches WHERE id = ?', [formalBatch.id]),
      /ERR_SETTLEMENT_BATCH_IMMUTABLE/
    );

    // 合法正向状态机流转：pending_payout -> transferred -> settled，终态不可再回退
    db.run("UPDATE settlement_batches SET status = 'transferred', updated_at = ? WHERE id = ?", [now, formalBatch.id]);
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'pending_payout' WHERE id = ?", [formalBatch.id]),
      /ERR_SETTLEMENT_STATUS_TRANSITION_INVALID/
    );
    db.run("UPDATE settlement_batches SET status = 'settled', settled_at = ?, updated_at = ? WHERE id = ?", [now, now, formalBatch.id]);
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'draft' WHERE id = ?", [formalBatch.id]),
      /ERR_SETTLEMENT_STATUS_TRANSITION_INVALID/
    );
    assert.equal(ledgerRepo.getSettlementBatchById(formalBatch.id).status, 'settled');
    assert.equal(ledgerRepo.getSettlementBatchById(formalBatch.id).items.length, 1);
  } finally {
    db.close();
  }
});

test('PR16 三轮 P1-01 隐式回滚后禁止事务外写入：OR ROLLBACK/ON CONFLICT ROLLBACK/RAISE(ROLLBACK) 及嵌套保存点下 before 与 escaped 均不持久化', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, ts } = seedTwoStores(db);
    const now = ts.toISOString();

    assert.equal(db.isTransaction, false);

    // 1. GPT 精确复现：INSERT OR ROLLBACK 约束冲突 + 业务 catch 后再写 escaped -> before 与 escaped 均不持久化
    let innerConflictErr = null;
    let escapedErr = null;
    assert.throws(
      () =>
        withTransaction(db, tx => {
          assert.equal(db.isTransaction, true);
          assert.equal(tx.isTransaction, true);
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-before-r3', org.id, 'BEF01', '隐式回滚前写入', 'direct', now, now]
          );
          try {
            tx.run(
              `INSERT OR ROLLBACK INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-before-r3', org.id, 'BEF01', '冲突触发OR_ROLLBACK', 'direct', now, now]
            );
          } catch (e) {
            innerConflictErr = e;
          }
          assert.equal(isInTransaction(tx), false);
          assert.equal(tx.isTransaction, false);
          try {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-escaped-r3', org.id, 'ESC01', '试图逃逸事务外写入', 'direct', now, now]
            );
          } catch (e) {
            escapedErr = e;
            throw e;
          }
        }),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.equal(innerConflictErr instanceof TransactionControlError, true);
    assert.equal(innerConflictErr.code, 'ERR_TX_CONTROL_FORBIDDEN');
    assert.equal(escapedErr instanceof TransactionExpiredError, true);
    assert.equal(db.isTransaction, false);
    assert.equal(isInTransaction(db), false);
    assert.equal(getTransactionDepth(db), 0);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-before-r3']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-escaped-r3']), null);

    // 即使调用方把所有异常全部吞掉并返回正常值，仍不得提交 before 或写入 escaped
    assert.throws(
      () =>
        withTransaction(db, tx => {
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-before-swallow', org.id, 'SWL01', '全吞异常前写入', 'direct', now, now]
          );
          try {
            tx.run(
              `INSERT OR ROLLBACK INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-before-swallow', org.id, 'SWL01', '冲突', 'direct', now, now]
            );
          } catch {
            // swallow
          }
          try {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-escaped-swallow', org.id, 'SWL02', '全吞异常逃逸写入', 'direct', now, now]
            );
          } catch {
            // swallow
          }
          return 'pretend-ok';
        }),
      err => err instanceof TransactionControlError && err.code === 'ERR_TX_CONTROL_FORBIDDEN'
    );
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-before-swallow']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-escaped-swallow']), null);

    // 2. 其余可终止事务的冲突处理语句（UPDATE OR ROLLBACK / 注释混淆 / CTE / ON CONFLICT ROLLBACK / RAISE(ROLLBACK)）全部拒绝
    const forbiddenConflictSqls = [
      "UPDATE OR ROLLBACK stores SET name = 'x' WHERE id = 'store-longxu'",
      "INSERT /* c */ OR /* c */ ROLLBACK INTO stores (id, organization_id, code, name, store_type, created_at, updated_at) VALUES ('s', 'o', 'c', 'n', 'direct', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')",
      "WITH x AS (SELECT 1) INSERT OR ROLLBACK INTO stores (id, organization_id, code, name, store_type, created_at, updated_at) VALUES ('s', 'o', 'c', 'n', 'direct', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z')",
      'CREATE TABLE tmp_rb_ddl (id TEXT PRIMARY KEY ON CONFLICT ROLLBACK) STRICT',
      "CREATE TRIGGER trg_bad_rb BEFORE INSERT ON organizations BEGIN SELECT RAISE(ROLLBACK, 'boom'); END;",
    ];
    for (const sql of forbiddenConflictSqls) {
      assert.throws(
        () =>
          withTransaction(db, tx => {
            tx.exec(sql);
          }),
        err => err instanceof TransactionControlError && err.code === 'ERR_TX_CONTROL_FORBIDDEN',
        `应拒绝事务句柄执行：${sql}`
      );
      assert.equal(db.isTransaction, false);
      assert.equal(getTransactionDepth(db), 0);
    }

    // 3. 真实底层隐式回滚检测（表级 ON CONFLICT ROLLBACK 与触发器 RAISE(ROLLBACK)，经由原生 db.exec 建表/建触发器，
    //    在 tx 内仅执行普通 INSERT 触发 SQLite 隐式回滚）：检测 db.isTransaction === false 立即失效句柄，阻止 escaped 落库
    db.exec('CREATE TABLE tmp_implicit_rb (id TEXT PRIMARY KEY ON CONFLICT ROLLBACK) STRICT;');
    db.run('INSERT INTO tmp_implicit_rb (id) VALUES (?)', ['existing-key']);

    let nativeRbEscapedErr = null;
    assert.throws(
      () =>
        withTransaction(db, tx => {
          tx.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-before-native-rb', org.id, 'NRB01', '底层隐式回滚前写入', 'direct', now, now]
          );
          try {
            // 普通 INSERT 命中表级 ON CONFLICT ROLLBACK，SQLite 底层静默回滚整个事务
            tx.run('INSERT INTO tmp_implicit_rb (id) VALUES (?)', ['existing-key']);
          } catch (e) {
            assert.match(e.message, /UNIQUE constraint failed/i);
          }
          // 底层事务已结束：tx 与 db 状态均立即反映非事务态
          assert.equal(db.isTransaction, false);
          assert.equal(tx.isTransaction, false);
          assert.equal(isInTransaction(tx), false);
          assert.equal(isInTransaction(db), false);
          try {
            tx.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-escaped-native-rb', org.id, 'NRB02', '底层隐式回滚后逃逸写入', 'direct', now, now]
            );
          } catch (e) {
            nativeRbEscapedErr = e;
          }
          // 即使吞掉全部异常，withTransaction 也绝不静默成功
          return 'should-not-succeed';
        }),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.equal(nativeRbEscapedErr instanceof TransactionExpiredError, true);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-before-native-rb']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-escaped-native-rb']), null);
    assert.equal(getTransactionDepth(db), 0);

    // 4. 嵌套保存点同规：内层触发触发器 RAISE(ROLLBACK) 导致整个外层事务隐式回滚时，内层与外层句柄同步失效，
    //    外层即使捕获内层异常也不能继续写入 escaped 或开启新保存点，before 与 escaped 均不持久化
    db.exec('CREATE TABLE tmp_trigger_rb (val INTEGER NOT NULL) STRICT;');
    db.exec(
      "CREATE TRIGGER trg_tmp_implicit_rb BEFORE INSERT ON tmp_trigger_rb WHEN NEW.val < 0 BEGIN SELECT RAISE(ROLLBACK, 'forced_rollback'); END;"
    );

    let outerAfterInnerErr = null;
    let nestedAfterImplicitErr = null;
    assert.throws(
      () =>
        withTransaction(db, txOuter => {
          txOuter.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-nested-before', org.id, 'NST01', '嵌套外层前写入', 'direct', now, now]
          );
          try {
            withTransaction(txOuter, txInner => {
              assert.equal(getTransactionDepth(txInner), 2);
              txInner.run('INSERT INTO tmp_trigger_rb (val) VALUES (-1)');
            });
          } catch (e) {
            assert.match(e.message, /forced_rollback/);
          }
          assert.equal(db.isTransaction, false);
          assert.equal(txOuter.isTransaction, false);
          assert.equal(isInTransaction(txOuter), false);
          try {
            txOuter.run(
              `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ['store-nested-escaped', org.id, 'NST02', '嵌套外层逃逸写入', 'direct', now, now]
            );
          } catch (e) {
            outerAfterInnerErr = e;
          }
          try {
            withTransaction(db, () => {});
          } catch (e) {
            nestedAfterImplicitErr = e;
          }
        }),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.equal(outerAfterInnerErr instanceof TransactionExpiredError, true);
    assert.equal(nestedAfterImplicitErr instanceof TransactionExpiredError, true);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-nested-before']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-nested-escaped']), null);
    assert.equal(getTransactionDepth(db), 0);

    // 嵌套保存点内尝试 INSERT OR ROLLBACK 被拦截后，外层同样失效且 before/escaped 均不持久化
    assert.throws(
      () =>
        withTransaction(db, txOuter => {
          txOuter.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-nested-or-before', org.id, 'NOR01', '嵌套OR_ROLLBACK前', 'direct', now, now]
          );
          try {
            withTransaction(txOuter, txInner => {
              txInner.run(
                `INSERT OR ROLLBACK INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ['store-nested-or-before', org.id, 'NOR01', '冲突', 'direct', now, now]
              );
            });
          } catch {
            // swallow
          }
          txOuter.run(
            `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['store-nested-or-escaped', org.id, 'NOR02', '嵌套OR_ROLLBACK逃逸', 'direct', now, now]
          );
        }),
      err => err instanceof TransactionExpiredError && err.code === 'ERR_TRANSACTION_EXPIRED'
    );
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-nested-or-before']), null);
    assert.equal(db.get('SELECT id FROM stores WHERE id = ?', ['store-nested-or-escaped']), null);

    // 5. 故障恢复后数据库连接仍可正常开启并提交新事务
    withTransaction(db, tx => {
      tx.run(
        `INSERT INTO stores (id, organization_id, code, name, store_type, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['store-after-recovery', org.id, 'REC01', '恢复后正常提交门店', 'direct', now, now]
      );
    });
    assert.notEqual(db.get('SELECT id FROM stores WHERE id = ?', ['store-after-recovery']), null);

    // 6. 兼容 Node 22.13–22.15（无原生 isTransaction 属性）的无锁 BEGIN DEFERRED 探测回退验证
    const legacyShim = { exec: sql => db.exec(sql) };
    assert.equal(isRawDbInTransaction(legacyShim), false);
    withTransaction(db, () => {
      assert.equal(isRawDbInTransaction(legacyShim), true);
    });
    assert.equal(isRawDbInTransaction(legacyShim), false);
  } finally {
    db.close();
  }
});

test('PR16 三轮 P1-04A 支付冲正历史保护：succeeded→reversed 后同意图再建成功交易拒绝、删原交易拒绝、曾成功核心字段不可篡改', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, storeB, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ordersRepo = createOrdersRepository(db);

    const order = ordersRepo.createOrderWithItems(
      {
        id: 'ord-r3-rev',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-R3-REV',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );

    db.run(
      `INSERT INTO payment_intents (
        id, organization_id, store_id, order_id, biz_type, provider, amount_fen, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pi-r3-rev', org.id, storeA.id, order.id, 'retail_order', 'simulated', 1800, 'processing', now, now]
    );
    // 先有一笔失败尝试
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-r3-fail', 'pi-r3-rev', org.id, storeA.id, 'simulated', 'TX-R3-FAIL', 1800, 'failed', '2026-12-28', now, now]
    );
    // 失败交易不允许直接流转为 reversed
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'reversed' WHERE id = ?", ['pt-r3-fail']),
      /ERR_PAYMENT_TX_STATUS_INVALID/
    );

    // 写入成功交易并合法冲正（无退款时允许 succeeded -> reversed）
    db.run(
      `INSERT INTO payment_transactions (
        id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['pt-r3-ok', 'pi-r3-rev', org.id, storeA.id, 'simulated', 'TX-R3-OK', 1800, 'succeeded', '2026-12-28', now, now]
    );
    db.run("UPDATE payment_transactions SET status = 'reversed' WHERE id = ?", ['pt-r3-ok']);
    assert.equal(db.get('SELECT status FROM payment_transactions WHERE id = ?', ['pt-r3-ok']).status, 'reversed');

    // 场景 1：succeeded→reversed 后，同一支付意图再建成功交易（新插入或将旧失败交易改为 succeeded）-> 全部拒绝
    assert.throws(
      () =>
        db.run(
          `INSERT INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pt-r3-ok-2', 'pi-r3-rev', org.id, storeA.id, 'simulated', 'TX-R3-OK-2', 1800, 'succeeded', '2026-12-28', now, now]
        ),
      /UNIQUE constraint failed/i
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'succeeded' WHERE id = ?", ['pt-r3-fail']),
      /UNIQUE constraint failed/i
    );

    // 场景 2：succeeded→reversed 后，删除原交易或通过 INSERT OR REPLACE 替换原交易 -> 全部拒绝
    assert.throws(
      () => db.run('DELETE FROM payment_transactions WHERE id = ?', ['pt-r3-ok']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () =>
        db.run(
          `INSERT OR REPLACE INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no, amount_fen, status, business_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['pt-r3-ok', 'pi-r3-rev', org.id, storeA.id, 'simulated', 'TX-R3-OK', 1800, 'failed', '2026-12-28', now, now]
        ),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );

    // 曾成功交易（reversed 态）核心字段不可篡改且状态终态不可逆转
    assert.throws(
      () => db.run('UPDATE payment_transactions SET amount_fen = 10 WHERE id = ?', ['pt-r3-ok']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE payment_transactions SET store_id = ? WHERE id = ?', [storeB.id, 'pt-r3-ok']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET provider_tx_no = 'TX-TAMPER' WHERE id = ?", ['pt-r3-ok']),
      /ERR_PAYMENT_TX_IMMUTABLE/
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'failed' WHERE id = ?", ['pt-r3-ok']),
      /ERR_PAYMENT_TX_STATUS_INVALID/
    );
    assert.throws(
      () => db.run("UPDATE payment_transactions SET status = 'succeeded' WHERE id = ?", ['pt-r3-ok']),
      /ERR_PAYMENT_TX_STATUS_INVALID/
    );

    // 含已冲正交易的支付意图同样受历史成功保护：禁删、禁改金额/归属、禁状态回退
    assert.throws(
      () => db.run('DELETE FROM payment_intents WHERE id = ?', ['pi-r3-rev']),
      /ERR_PAYMENT_INTENT_IMMUTABLE/
    );
    assert.throws(
      () => db.run('UPDATE payment_intents SET amount_fen = 10 WHERE id = ?', ['pi-r3-rev']),
      /ERR_PAYMENT_INTENT_IMMUTABLE/
    );
    assert.throws(
      () => db.run("UPDATE payment_intents SET status = 'cancelled' WHERE id = ?", ['pi-r3-rev']),
      /ERR_PAYMENT_INTENT_STATUS_INVALID/
    );

    // 原冲正交易完整保留在库
    const kept = db.get('SELECT id, amount_fen, status, provider_tx_no FROM payment_transactions WHERE id = ?', ['pt-r3-ok']);
    assert.deepEqual(kept, {
      id: 'pt-r3-ok',
      amount_fen: 1800,
      status: 'reversed',
      provider_tx_no: 'TX-R3-OK',
    });
  } finally {
    db.close();
  }
});

test('PR16 三轮 P1-04B 结算作废流水占用（方案 A）：pending_payout 正式批次 void 拒绝，流水仍在待结算原批次；含明细草稿禁 void，空草稿可 void', () => {
  const db = openDatabase({ path: ':memory:' });
  try {
    runMigrations(db);
    const { org, storeA, ts } = seedTwoStores(db);
    const now = ts.toISOString();
    const ordersRepo = createOrdersRepository(db);
    const ledgerRepo = createLedgerRepository(db);

    const order1 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-r3-set-1',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-R3-SET-1',
        businessDate: '2026-12-28',
        subtotalFen: 1800,
        totalFen: 1800,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1800,
            qty: 1,
            lineTotalFen: 1800,
          },
        ],
      },
      ts
    );
    const order2 = ordersRepo.createOrderWithItems(
      {
        id: 'ord-r3-set-2',
        organizationId: org.id,
        storeId: storeA.id,
        orderNo: 'ORD-R3-SET-2',
        businessDate: '2026-12-28',
        subtotalFen: 1200,
        totalFen: 1200,
        items: [
          {
            productId: 'prod-beef',
            productNameSnapshot: '招牌鲜汤牛肉河粉',
            unitPriceFen: 1200,
            qty: 1,
            lineTotalFen: 1200,
          },
        ],
      },
      ts
    );

    const le1 = ledgerRepo.appendEntry(
      {
        id: 'le-r3-set-1',
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order1.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1800,
        businessDate: '2026-12-28',
      },
      ts
    );
    const le2 = ledgerRepo.appendEntry(
      {
        id: 'le-r3-set-2',
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: order2.id,
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1200,
        businessDate: '2026-12-28',
      },
      ts
    );

    // 1. 建立已归集流水的 pending_payout 正式批次
    const pendingBatch = ledgerRepo.createSettlementBatchWithItems(
      {
        id: 'sb-r3-pending',
        organizationId: org.id,
        storeId: storeA.id,
        batchNo: 'SET-R3-PENDING',
        settlementDate: '2026-12-29',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 1800,
        netFen: 1800,
        status: 'pending_payout',
        items: [{ id: 'si-r3-1', ledgerEntryId: le1.id, amountFen: 1800 }],
      },
      ts
    );
    assert.equal(pendingBatch.status, 'pending_payout');

    // 2. 禁止对 pending_payout 正式批次直接 void
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'void', updated_at = ? WHERE id = ?", [now, pendingBatch.id]),
      /ERR_SETTLEMENT_STATUS_TRANSITION_INVALID/
    );

    // 验证原批次仍为 pending_payout（待结算状态），且流水仍完整归属于原批次（未被 void 批次锁死）
    const stillPending = ledgerRepo.getSettlementBatchById(pendingBatch.id);
    assert.equal(stillPending.status, 'pending_payout');
    assert.equal(stillPending.items.length, 1);
    assert.equal(stillPending.items[0].ledgerEntryId, le1.id);
    assert.equal(
      db.get('SELECT settlement_batch_id FROM settlement_items WHERE ledger_entry_id = ?', [le1.id]).settlement_batch_id,
      pendingBatch.id
    );

    // 3. 含明细的草稿批次同样禁止直接 void（必须先清理草稿明细或通过仓储拒绝），防止流水被 void 批次锁死
    assert.throws(
      () =>
        ledgerRepo.createSettlementBatchWithItems(
          {
            id: 'sb-r3-void-with-items',
            organizationId: org.id,
            storeId: storeA.id,
            batchNo: 'SET-R3-VOID-ITEMS',
            settlementDate: '2026-12-30',
            periodStartDate: '2026-12-28',
            periodEndDate: '2026-12-28',
            grossFen: 1200,
            netFen: 1200,
            status: 'void',
            items: [{ id: 'si-r3-2', ledgerEntryId: le2.id, amountFen: 1200 }],
          },
          ts
        ),
      err => err.code === 'ERR_SETTLEMENT_VOID_HAS_ITEMS'
    );
    const draftWithItem = ledgerRepo.createSettlementBatchWithItems(
      {
        id: 'sb-r3-draft-item',
        organizationId: org.id,
        storeId: storeA.id,
        batchNo: 'SET-R3-DRAFT-ITEM',
        settlementDate: '2026-12-30',
        periodStartDate: '2026-12-28',
        periodEndDate: '2026-12-28',
        grossFen: 1200,
        netFen: 1200,
        status: 'draft',
        items: [{ id: 'si-r3-draft-2', ledgerEntryId: le2.id, amountFen: 1200 }],
      },
      ts
    );
    assert.throws(
      () => db.run("UPDATE settlement_batches SET status = 'void', updated_at = ? WHERE id = ?", [now, draftWithItem.id]),
      /ERR_SETTLEMENT_VOID_HAS_ITEMS/
    );
    // 移除草稿明细后（释放流水回待结算池），空草稿批次可正常作废，且 le2 仍处于未结池中
    db.run('DELETE FROM settlement_items WHERE settlement_batch_id = ?', [draftWithItem.id]);
    db.run("UPDATE settlement_batches SET status = 'void', updated_at = ? WHERE id = ?", [now, draftWithItem.id]);
    assert.equal(ledgerRepo.getSettlementBatchById(draftWithItem.id).status, 'void');
    const unsettled = ledgerRepo.listUnsettledEntriesByStore(storeA.id, '2026-12-28');
    assert.deepEqual(unsettled.map(e => e.id), [le2.id]);
  } finally {
    db.close();
  }
});

test('PR17 P2 并发迁移初始化：多进程与多线程多连接同时初始化同一新库零锁失败且迁移仅应用一次', async () => {
  // 1. 验证 SQLITE_BUSY/SQLITE_LOCKED 识别与有界退避重试行为（非忙锁错误立即抛出不重试）
  assert.equal(isSqliteBusyError({ errcode: 5, message: 'database is locked' }), true);
  assert.equal(isSqliteBusyError({ errcode: 261, message: 'SQLITE_BUSY_RECOVERY' }), true);
  assert.equal(isSqliteBusyError({ errcode: 517, message: 'SQLITE_BUSY_SNAPSHOT' }), true);
  assert.equal(isSqliteBusyError({ errcode: 6, message: 'database table is locked' }), true);
  assert.equal(isSqliteBusyError({ errcode: 19, message: 'UNIQUE constraint failed' }), false);
  assert.equal(isSqliteBusyError(new Error('syntax error')), false);

  let nonBusyAttempts = 0;
  assert.throws(
    () =>
      retryOnSqliteBusy(
        () => {
          nonBusyAttempts += 1;
          const err = new Error('UNIQUE constraint failed');
          err.errcode = 19;
          throw err;
        },
        { maxWaitMs: 500, baseDelayMs: 5, maxDelayMs: 20 }
      ),
    /UNIQUE constraint failed/
  );
  assert.equal(nonBusyAttempts, 1, '非忙锁错误不得重试');

  let transientAttempts = 0;
  const retryResult = retryOnSqliteBusy(
    () => {
      transientAttempts += 1;
      if (transientAttempts < 3) {
        const err = new Error('database is locked');
        err.errcode = 5;
        throw err;
      }
      return 'ok-after-retry';
    },
    { maxWaitMs: 1000, baseDelayMs: 5, maxDelayMs: 20 }
  );
  assert.equal(retryResult, 'ok-after-retry');
  assert.equal(transientAttempts, 3);

  const dir = makeTempDir('xunwei-pr17-p2-concurrent-');
  const connUrl = new URL('../server/db/connection.mjs', import.meta.url).href;
  const migUrl = new URL('../server/db/migrate.mjs', import.meta.url).href;

  try {
    // 2. 多进程（6 个子进程）使用默认 busyTimeoutMs 并发初始化同一全新数据库
    const multiProcDir = join(dir, 'proc-private-dir');
    const multiProcDbPath = join(multiProcDir, 'concurrent-init.sqlite');
    const procWorkerScript = join(dir, 'proc-init-worker.mjs');
    writeFileSync(
      procWorkerScript,
      `import { openDatabase } from ${JSON.stringify(connUrl)};
import { runMigrations } from ${JSON.stringify(migUrl)};
const db = openDatabase({ path: process.argv[2] });
try {
  const res = runMigrations(db);
  process.stdout.write(JSON.stringify({
    journalMode: db.pragmas.journalMode,
    foreignKeys: db.pragmas.foreignKeys,
    recursiveTriggers: db.pragmas.recursiveTriggers,
    synchronous: db.pragmas.synchronous,
    currentVersion: res.currentVersion,
    appliedVersions: res.applied.map(m => m.version),
    skippedVersions: res.skipped.map(m => m.version),
    totalApplied: res.totalApplied,
  }));
} finally {
  db.close();
}
`,
      'utf8'
    );

    const runChild = () =>
      new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [procWorkerScript, multiProcDbPath], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', rejectPromise);
        child.on('close', code => {
          if (code !== 0) {
            rejectPromise(new Error(`多进程并发初始化失败（退出码 ${code}）: ${stderr}`));
          } else {
            resolvePromise(JSON.parse(stdout));
          }
        });
      });

    const procResults = await Promise.all(Array.from({ length: 6 }, () => runChild()));
    const procApplied = procResults.flatMap(r => r.appliedVersions).sort((a, b) => a - b);
    assert.deepEqual(procApplied, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const r of procResults) {
      assert.equal(r.journalMode, 'wal');
      assert.equal(r.foreignKeys, true);
      assert.equal(r.recursiveTriggers, true);
      assert.equal(r.synchronous, 'FULL');
      assert.equal(r.currentVersion, 10);
      assert.equal(r.totalApplied, 10);
    }

    if (process.platform !== 'win32') {
      assert.equal(statSync(multiProcDir).mode & 0o777, 0o700, '新建专用数据目录应保持 0700 权限');
      assert.equal(statSync(multiProcDbPath).mode & 0o777, 0o600, 'SQLite 主库文件应保持 0600 权限');
    }

    const verifyProcDb = openDatabase({ path: multiProcDbPath });
    try {
      assert.deepEqual(listDatabaseTables(verifyProcDb), EXPECTED_CORE_TABLES);
      assert.equal(verifyProcDb.get('SELECT COUNT(*) AS cnt FROM schema_migrations').cnt, 10);
    } finally {
      verifyProcDb.close();
    }

    // 3. 多线程多连接（6 个 worker_threads）在较短 busyTimeoutMs(500ms) 下并发初始化同一全新数据库
    const multiThreadDbPath = join(dir, 'thread-private-dir', 'threaded-init.sqlite');
    const threadWorkerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { openDatabase } from ${JSON.stringify(connUrl)};
      import { runMigrations } from ${JSON.stringify(migUrl)};
      const db = openDatabase({ path: workerData.dbPath, busyTimeoutMs: 500 });
      try {
        const res = runMigrations(db);
        parentPort.postMessage({
          journalMode: db.pragmas.journalMode,
          currentVersion: res.currentVersion,
          appliedVersions: res.applied.map(m => m.version),
          skippedVersions: res.skipped.map(m => m.version),
          totalApplied: res.totalApplied,
        });
      } finally {
        db.close();
      }
    `;

    const runThread = () =>
      new Promise((resolvePromise, rejectPromise) => {
        const worker = new Worker(threadWorkerCode, {
          eval: true,
          workerData: { dbPath: multiThreadDbPath },
        });
        let settled = false;
        worker.once('message', msg => {
          settled = true;
          resolvePromise(msg);
        });
        worker.once('error', err => {
          settled = true;
          rejectPromise(err);
        });
        worker.once('exit', code => {
          if (!settled && code !== 0) {
            rejectPromise(new Error(`多线程并发初始化失败（退出码 ${code}）`));
          }
        });
      });

    const threadResults = await Promise.all(Array.from({ length: 6 }, () => runThread()));
    const threadApplied = threadResults.flatMap(r => r.appliedVersions).sort((a, b) => a - b);
    assert.deepEqual(threadApplied, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const r of threadResults) {
      assert.equal(r.journalMode, 'wal');
      assert.equal(r.currentVersion, 10);
      assert.equal(r.totalApplied, 10);
    }

    const verifyThreadDb = openDatabase({ path: multiThreadDbPath });
    try {
      assert.deepEqual(listDatabaseTables(verifyThreadDb), EXPECTED_CORE_TABLES);
      assert.equal(verifyThreadDb.get('SELECT COUNT(*) AS cnt FROM schema_migrations').cnt, 10);
    } finally {
      verifyThreadDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR17 四审 P2 回归：WAL 并发首开（IPC 屏障同步）、锁升级忙锁退避恢复、超预算抛错且绝不降级非 WAL', async () => {
  const dir = makeTempDir('xunwei-pr17-r4-wal-');
  const connUrl = new URL('../server/db/connection.mjs', import.meta.url).href;
  const migUrl = new URL('../server/db/migrate.mjs', import.meta.url).href;

  try {
    // 1. 模拟 sqliteModule 验证 openDatabase 的 WAL 重试语义、busy_timeout 恢复、不吞错与不降级
    const createMockSqliteModule = ({ onWalAttempt }) => {
      const state = {
        walAttempts: 0,
        closedCount: 0,
        busyTimeout: 0,
        journalMode: 'delete',
      };
      class MockDatabaseSync {
        exec(sql) {
          const m = String(sql).match(/PRAGMA\s+busy_timeout\s*=\s*(\d+)/i);
          if (m) state.busyTimeout = Number(m[1]);
        }
        prepare(sql) {
          const text = String(sql).trim();
          return {
            get: () => {
              if (/^PRAGMA\s+journal_mode\s*=\s*WAL$/i.test(text)) {
                state.walAttempts += 1;
                const res = onWalAttempt(state.walAttempts, state);
                state.journalMode = res;
                return { journal_mode: res };
              }
              if (/^PRAGMA\s+journal_mode$/i.test(text)) return { journal_mode: state.journalMode };
              if (/^PRAGMA\s+foreign_keys$/i.test(text)) return { foreign_keys: 1 };
              if (/^PRAGMA\s+recursive_triggers$/i.test(text)) return { recursive_triggers: 1 };
              if (/^PRAGMA\s+synchronous$/i.test(text)) return { synchronous: 2 };
              if (/^PRAGMA\s+busy_timeout$/i.test(text)) return { timeout: state.busyTimeout };
              if (/sqlite_version/i.test(text)) return { version: '3.49.0' };
              return null;
            },
          };
        }
        close() {
          state.closedCount += 1;
        }
      }
      return { sqliteModule: { DatabaseSync: MockDatabaseSync }, state };
    };

    // 1a. 瞬时 SQLITE_BUSY（2 次）后成功切到 WAL，且精确恢复 busyTimeoutMs 与全套 PRAGMA 校验
    const transientBusy = createMockSqliteModule({
      onWalAttempt(attempt) {
        if (attempt <= 2) {
          const err = new Error('database is locked');
          err.code = 'ERR_SQLITE_ERROR';
          err.errcode = 5;
          err.errstr = 'database is locked';
          throw err;
        }
        return 'wal';
      },
    });
    const recoveredDb = openDatabase({
      path: join(dir, 'mock-transient-busy.sqlite'),
      busyTimeoutMs: 500,
      sqliteModule: transientBusy.sqliteModule,
    });
    assert.equal(transientBusy.state.walAttempts, 3);
    assert.equal(recoveredDb.pragmas.journalMode, 'wal');
    assert.equal(recoveredDb.pragmas.busyTimeoutMs, 500);
    assert.equal(recoveredDb.pragmas.foreignKeys, true);
    assert.equal(recoveredDb.pragmas.recursiveTriggers, true);
    assert.equal(recoveredDb.pragmas.synchronousCode, 2);
    recoveredDb.close();

    // 1b. 瞬时返回非 WAL（delete）后重试切到 WAL；持续返回非 WAL 超预算后抛错、关闭句柄、绝不降级
    const transientDelete = createMockSqliteModule({
      onWalAttempt(attempt) {
        return attempt <= 2 ? 'delete' : 'wal';
      },
    });
    const recoveredFromDelete = openDatabase({
      path: join(dir, 'mock-transient-delete.sqlite'),
      busyTimeoutMs: 500,
      sqliteModule: transientDelete.sqliteModule,
    });
    assert.equal(transientDelete.state.walAttempts, 3);
    assert.equal(recoveredFromDelete.pragmas.journalMode, 'wal');
    recoveredFromDelete.close();

    const persistentDelete = createMockSqliteModule({
      onWalAttempt() {
        return 'delete';
      },
    });
    const tDelStart = performance.now();
    assert.throws(
      () =>
        openDatabase({
          path: join(dir, 'mock-persistent-delete.sqlite'),
          busyTimeoutMs: 120,
          sqliteModule: persistentDelete.sqliteModule,
        }),
      /journal_mode 未成功开启 WAL（当前：delete）/
    );
    const tDelElapsed = performance.now() - tDelStart;
    assert.ok(persistentDelete.state.walAttempts >= 2, '非 WAL 返回应在预算内重试');
    assert.equal(persistentDelete.state.closedCount, 1, '初始化失败必须关闭底层句柄');
    assert.ok(tDelElapsed >= 100 && tDelElapsed < 1500, `非 WAL 重试时长应受预算约束，实际=${tDelElapsed}ms`);

    // 1c. 非忙锁错误（SQLITE_READONLY=8）立即抛错不重试且关闭句柄
    const readonlyMock = createMockSqliteModule({
      onWalAttempt() {
        const err = new Error('attempt to write a readonly database');
        err.code = 'ERR_SQLITE_ERROR';
        err.errcode = 8;
        throw err;
      },
    });
    assert.throws(
      () =>
        openDatabase({
          path: join(dir, 'mock-readonly.sqlite'),
          busyTimeoutMs: 500,
          sqliteModule: readonlyMock.sqliteModule,
        }),
      /readonly/i
    );
    assert.equal(readonlyMock.state.walAttempts, 1, '非忙锁错误不得重试');
    assert.equal(readonlyMock.state.closedCount, 1, '非忙锁失败必须关闭底层句柄');

    // 2. 真实多进程 IPC 屏障同步首开：4 轮 × 8 进程同一毫秒竞争新建库 WAL 切换与全量迁移，0 失败
    const barrierWorkerScript = join(dir, 'barrier-wal-worker.mjs');
    writeFileSync(
      barrierWorkerScript,
      `import { openDatabase } from ${JSON.stringify(connUrl)};
import { runMigrations } from ${JSON.stringify(migUrl)};
process.send({ type: 'ready' });
process.once('message', () => {
  const db = openDatabase({ path: process.argv[2], busyTimeoutMs: 5000 });
  try {
    const res = runMigrations(db);
    process.stdout.write(JSON.stringify({
      journalMode: db.pragmas.journalMode,
      foreignKeys: db.pragmas.foreignKeys,
      recursiveTriggers: db.pragmas.recursiveTriggers,
      synchronous: db.pragmas.synchronous,
      busyTimeoutMs: db.pragmas.busyTimeoutMs,
      currentVersion: res.currentVersion,
      appliedVersions: res.applied.map(m => m.version),
      totalApplied: res.totalApplied,
    }));
  } finally {
    db.close();
  }
  process.exit(0);
});
`,
      'utf8'
    );

    for (let round = 0; round < 4; round++) {
      const roundDbPath = join(dir, `barrier-round-${round}`, 'cold.sqlite');
      const workers = Array.from({ length: 8 }, () => {
        const child = spawn(process.execPath, [barrierWorkerScript, roundDbPath], {
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        const ready = new Promise((resolveReady, rejectReady) => {
          child.once('message', msg => {
            if (msg?.type === 'ready') resolveReady();
          });
          child.once('error', rejectReady);
          child.once('close', code => {
            if (code !== 0) rejectReady(new Error(`屏障子进程提前退出(${code}): ${stderr}`));
          });
        });
        const done = new Promise((resolveDone, rejectDone) => {
          child.once('error', rejectDone);
          child.once('close', code => {
            if (code !== 0) {
              rejectDone(new Error(`第 ${round} 轮屏障并发首开失败(${code}): ${stderr}`));
            } else {
              resolveDone(JSON.parse(stdout));
            }
          });
        });
        return { child, ready, done };
      });

      await Promise.all(workers.map(w => w.ready));
      for (const w of workers) w.child.send({ type: 'go' });
      const results = await Promise.all(workers.map(w => w.done));
      const allApplied = results.flatMap(r => r.appliedVersions).sort((a, b) => a - b);
      assert.deepEqual(allApplied, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      for (const r of results) {
        assert.equal(r.journalMode, 'wal');
        assert.equal(r.foreignKeys, true);
        assert.equal(r.recursiveTriggers, true);
        assert.equal(r.synchronous, 'FULL');
        assert.equal(r.busyTimeoutMs, 5000);
        assert.equal(r.currentVersion, 10);
        assert.equal(r.totalApplied, 10);
      }
    }

    // 3. 真实 SQLite 非 WAL 库 BEGIN IMMEDIATE 持锁竞争（SQLite 原生 0ms 返回 SQLITE_BUSY 场景）：
    //    3a. 持锁 80ms 后释放 -> openDatabase(busyTimeoutMs=2000) 退避重试自动恢复并确认 WAL
    //    3b. 持续持锁超过 busyTimeoutMs=150 -> 有界退避后如实抛出 SQLITE_BUSY，不吞错、不降级非 WAL
    const holderScript = join(dir, 'delete-mode-holder.mjs');
    writeFileSync(
      holderScript,
      `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('CREATE TABLE IF NOT EXISTS seed_lock_probe (id INTEGER PRIMARY KEY);');
db.exec('BEGIN IMMEDIATE;');
process.send({ type: 'locked' });
process.once('message', msg => {
  if (msg?.type === 'release') {
    db.exec('ROLLBACK;');
    db.close();
    process.send({ type: 'released' }, () => process.exit(0));
  }
});
`,
      'utf8'
    );
    const openerScript = join(dir, 'wal-opener.mjs');
    writeFileSync(
      openerScript,
      `import { openDatabase } from ${JSON.stringify(connUrl)};
const dbPath = process.argv[2];
const busyTimeoutMs = Number(process.argv[3]);
const t0 = performance.now();
try {
  const db = openDatabase({ path: dbPath, busyTimeoutMs });
  const info = db.getInfo();
  db.close();
  process.stdout.write(JSON.stringify({
    ok: true,
    elapsedMs: Math.round(performance.now() - t0),
    pragmas: info.pragmas,
  }));
} catch (err) {
  process.stdout.write(JSON.stringify({
    ok: false,
    elapsedMs: Math.round(performance.now() - t0),
    errcode: err.errcode ?? null,
    message: err.message,
  }));
}
`,
      'utf8'
    );

    const startHolder = targetDbPath =>
      new Promise((resolveHolder, rejectHolder) => {
        const child = spawn(process.execPath, [holderScript, targetDbPath], {
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let stderr = '';
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', rejectHolder);
        child.once('message', msg => {
          if (msg?.type === 'locked') {
            resolveHolder({
              release: () =>
                new Promise(res => {
                  child.once('close', () => res());
                  child.send({ type: 'release' });
                }),
              kill: () => {
                if (child.exitCode === null) {
                  try { child.kill('SIGKILL'); } catch { /* ignore */ }
                }
              },
            });
          }
        });
        child.once('close', code => {
          if (code !== 0) rejectHolder(new Error(`holder 异常退出(${code}): ${stderr}`));
        });
      });

    const runOpener = (targetDbPath, busyTimeoutMs) =>
      new Promise((resolveOpener, rejectOpener) => {
        const child = spawn(process.execPath, [openerScript, targetDbPath, String(busyTimeoutMs)], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', rejectOpener);
        child.once('close', code => {
          if (code !== 0) {
            rejectOpener(new Error(`opener 进程异常(${code}): ${stderr}`));
          } else {
            resolveOpener(JSON.parse(stdout));
          }
        });
      });

    // 3a. 80ms 后释放锁 -> 自动退避重试并成功开启 WAL
    const recoverDbPath = join(dir, 'lock-recover.sqlite');
    const holderA = await startHolder(recoverDbPath);
    try {
      const openerPromise = runOpener(recoverDbPath, 2000);
      await new Promise(res => setTimeout(res, 80));
      await holderA.release();
      const recoverRes = await openerPromise;
      assert.equal(recoverRes.ok, true, `短暂持锁释放后应恢复 WAL 初始化，实际: ${JSON.stringify(recoverRes)}`);
      assert.equal(recoverRes.pragmas.journalMode, 'wal');
      assert.equal(recoverRes.pragmas.busyTimeoutMs, 2000);
      assert.equal(recoverRes.pragmas.foreignKeys, true);
      assert.equal(recoverRes.pragmas.recursiveTriggers, true);
      assert.equal(recoverRes.pragmas.synchronousCode, 2);
    } finally {
      holderA.kill();
    }

    // 3b. 持续持锁 -> 在 busyTimeoutMs=150 有界时长内重试后抛 SQLITE_BUSY，不吞错、不降级
    const exhaustDbPath = join(dir, 'lock-exhaust.sqlite');
    const holderB = await startHolder(exhaustDbPath);
    try {
      const exhaustRes = await runOpener(exhaustDbPath, 150);
      assert.equal(exhaustRes.ok, false, '持续持锁超预算必须抛错，不得吞错或降级非 WAL');
      assert.equal(exhaustRes.errcode, 5);
      assert.match(exhaustRes.message, /database is locked/i);
      assert.ok(
        exhaustRes.elapsedMs >= 120 && exhaustRes.elapsedMs < 1500,
        `应按 busyTimeoutMs=150 执行有界退避重试（而非 0ms 秒败或无限等待），实际=${exhaustRes.elapsedMs}ms`
      );
    } finally {
      await holderB.release();
      holderB.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
