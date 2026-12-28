import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
  openDatabase,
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
  'shipments',
  'store_products',
  'stores',
  'user_identities',
  'user_role_scopes',
  'users',
];

function makeTempDir(prefix = 'xunwei-db-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedTwoStores(db) {
  const storesRepo = createStoresRepository(db);
  const ts = new Date('2026-12-28T02:00:00.000Z');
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
    ['prod-beef', org.id, 'SKU-BEEF', '招牌鲜汤牛肉河粉', '招牌汤粉', 1800, ts.toISOString(), ts.toISOString()]
  );
  db.run(
    `INSERT INTO ingredients (id, organization_id, code, name, unit, unit_type, low_stock_threshold, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['ing-rice', org.id, 'ING-RICE', '鲜切河粉', '克', 'gram', 600, ts.toISOString(), ts.toISOString()]
  );
  return { org, storeA, storeB, ts };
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

test('XW-501 迁移框架：001~008 全量建表、重复运行幂等、STRICT 类型校验、篡改校验值与坏 SQL 拒绝启动', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'migrate.sqlite');
  const migCopyDir = join(dir, 'migrations');
  cpSync(DEFAULT_MIGRATIONS_DIR, migCopyDir, { recursive: true });

  let db;
  try {
    db = openDatabase({ path: dbPath });

    // 首次迁移
    const first = runMigrations(db, { migrationsDir: migCopyDir });
    assert.equal(first.currentVersion, 8);
    assert.equal(first.applied.length, 8);
    assert.equal(first.skipped.length, 0);
    assert.equal(first.totalApplied, 8);

    // 全部 39 张业务表 + schema_migrations 共 40 张表齐全
    const tables = listDatabaseTables(db);
    assert.deepEqual(tables, EXPECTED_CORE_TABLES);

    // 重复执行完全幂等
    const second = runMigrations(db, { migrationsDir: migCopyDir });
    assert.equal(second.currentVersion, 8);
    assert.equal(second.applied.length, 0);
    assert.equal(second.skipped.length, 8);

    const status = getMigrationStatus(db, { migrationsDir: migCopyDir });
    assert.equal(status.currentVersion, 8);
    assert.equal(status.appliedCount, 8);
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
    assert.equal(recovered.currentVersion, 8);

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

    // 新增损坏的 009 迁移：失败停启动、回滚 009 自身（不留半建表）、不回退已成功的 001~008
    const mig009Path = join(migCopyDir, '009_broken_demo.sql');
    writeFileSync(
      mig009Path,
      'CREATE TABLE temp_should_rollback (id TEXT PRIMARY KEY) STRICT;\nTHIS IS INVALID SQL;\n',
      'utf8'
    );
    assert.throws(
      () => runMigrations(db, { migrationsDir: migCopyDir }),
      err => {
        assert.equal(err instanceof MigrationError, true);
        assert.equal(err.code, 'ERR_MIGRATION_EXECUTION_FAILED');
        return true;
      }
    );
    assert.equal(listDatabaseTables(db).includes('temp_should_rollback'), false);
    assert.equal(getMigrationStatus(db, { migrationsDir: migCopyDir }).currentVersion, 8);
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
      /FOREIGN KEY constraint failed/i
    );

    // 3. 组合外键防串店：结算批次属 storeA，严禁归集 storeB 的账本流水
    const ledgerRepo = createLedgerRepository(db);
    const entryStoreB = ledgerRepo.appendEntry(
      {
        id: 'le-b-1',
        organizationId: org.id,
        storeId: storeB.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: 'ord-b-src',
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
    db.run(
      `INSERT INTO inventory_batches (
        id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
        initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['batch-a-1', org.id, storeA.id, 'ing-rice', 'B-20261228-01', 'purchase_receipt', 'rcpt-1', 10000, 10000, '2026-12-28', '2026-12-31', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after, source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['bm-cross', 'batch-a-1', storeB.id, 'ing-rice', 'consume', -200, 9800, 'order', 'ord-x', now]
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
            items: [],
          },
          ts
        ),
      /UNIQUE constraint failed/i
    );

    // 8. 唯一约束：采购签收 (purchase_order_id, stage)
    db.run(
      `INSERT INTO purchase_orders (
        id, organization_id, store_id, po_no, business_date, delivery_date, total_fen, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['po-1', org.id, storeA.id, 'CG261228-0001', '2026-12-28', '2026-12-29', 4800, now, now]
    );
    db.run(
      `INSERT INTO purchase_receipts (
        id, purchase_order_id, store_id, stage, status, business_date, received_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['rcpt-init-1', 'po-1', storeA.id, 'initial', 'received', '2026-12-29', now, now]
    );
    assert.throws(
      () =>
        db.run(
          `INSERT INTO purchase_receipts (
            id, purchase_order_id, store_id, stage, status, business_date, received_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['rcpt-init-2', 'po-1', storeA.id, 'initial', 'received', '2026-12-29', now, now]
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
          ['batch-a-dup', org.id, storeA.id, 'ing-rice', 'B-20261228-01', 'purchase_receipt', 'rcpt-2', 5000, 5000, '2026-12-28', '2026-12-31', now, now]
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
            sourceId: 'ord-b-src',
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
    assert.throws(
      () =>
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ['batch-bad-date', org.id, storeA.id, 'ing-rice', 'B-BAD-DATE', 'initial', 'init-1', 1000, 1000, '2026-12-30', '2026-12-28', now, now]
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
    withTransaction(db, () => {
      storesRepo.createStore({
        id: 'store-outer-keep',
        organizationId: org.id,
        code: 'OUT01',
        name: '外层保留门店',
      });

      assert.throws(() => {
        withTransaction(db, () => {
          assert.equal(getTransactionDepth(db), 2);
          storesRepo.createStore({
            id: 'store-inner-drop',
            organizationId: org.id,
            code: 'IN01',
            name: '内层回滚门店',
          });
          throw new Error('内层失败');
        });
      }, /内层失败/);

      assert.equal(getTransactionDepth(db), 1);
      assert.equal(storesRepo.getStoreById('store-inner-drop'), null);
    });
    assert.equal(isInTransaction(db), false);
    assert.notEqual(storesRepo.getStoreById('store-outer-keep'), null);
    assert.equal(storesRepo.getStoreById('store-inner-drop'), null);

    // 禁止在事务中返回 Promise（防网络等待占锁）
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

    // Ledger CRUD + 未结流水查询 + 结算批次归集
    const entry1 = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'retail_revenue',
        sourceType: 'order',
        sourceId: 'ord-settle-1',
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

    // 未归集的流水支持删除；已归集流水因外键 RESTRICT 不可删除
    const tempEntry = ledgerRepo.appendEntry(
      {
        organizationId: org.id,
        storeId: storeA.id,
        accountType: 'supply_wallet',
        sourceType: 'wallet_adjustment',
        sourceId: randomUUID(),
        entryType: 'credit',
        lineNo: 1,
        amountFen: 1000,
        businessDate: '2026-12-29',
      },
      ts
    );
    assert.equal(ledgerRepo.deleteEntry(tempEntry.id), true);
    assert.throws(() => ledgerRepo.deleteEntry(entry1.id), /FOREIGN KEY constraint failed/i);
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

    // 1. 首次声明成功 -> in_progress
    const claim1 = idemRepo.claimOrReplay(
      {
        scope: 'POST:/api/orders',
        idempotencyKey: 'idem-key-001',
        payload: { storeId: storeA.id, totalFen: 1800 },
        organizationId: org.id,
        storeId: storeA.id,
      },
      ts
    );
    assert.equal(claim1.outcome, 'claimed');
    assert.equal(claim1.record.status, 'in_progress');

    // 2. 进行中同键同参再次调用 -> 409 ERR_IDEMPOTENCY_IN_PROGRESS
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          {
            scope: 'POST:/api/orders',
            idempotencyKey: 'idem-key-001',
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

    // 3. 标记完成后，同键同参重放返回原始结果
    idemRepo.complete(
      'POST:/api/orders',
      'idem-key-001',
      { responseStatus: 201, responseBody: { orderId: 'ord-001', totalFen: 1800 } },
      ts
    );
    const replay = idemRepo.claimOrReplay(
      {
        scope: 'POST:/api/orders',
        idempotencyKey: 'idem-key-001',
        payload: { totalFen: 1800, storeId: storeA.id },
      },
      ts
    );
    assert.equal(replay.outcome, 'replay');
    assert.equal(replay.responseStatus, 201);
    assert.deepEqual(replay.responseBody, { orderId: 'ord-001', totalFen: 1800 });

    // 4. 同键异参 -> 409 ERR_IDEMPOTENCY_CONFLICT
    assert.throws(
      () =>
        idemRepo.claimOrReplay(
          {
            scope: 'POST:/api/orders',
            idempotencyKey: 'idem-key-001',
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
    const firstExec = idemRepo.executeInTransaction(
      {
        scope: 'POST:/api/hq/settle',
        idempotencyKey: 'settle-2026-12-29',
        payload: { date: '2026-12-29' },
        organizationId: org.id,
        storeId: storeA.id,
      },
      () => {
        execCount += 1;
        return { responseStatus: 200, responseBody: { batchCount: 1, totalNetFen: 1500 } };
      },
      ts
    );
    const secondExec = idemRepo.executeInTransaction(
      {
        scope: 'POST:/api/hq/settle',
        idempotencyKey: 'settle-2026-12-29',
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
    assert.equal(parsed1.schemaVersion, 8);
    assert.equal(parsed1.appliedCount, 8);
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
    assert.match(out2, /Schema 版本: v8（本次执行 0 个，已跳过 8 个，累计 8 个）/);
    assert.match(out2, /数据表数量: 40/);
    assert.match(out2, /schema_migrations/);
    assert.match(out2, /idempotency_keys/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
