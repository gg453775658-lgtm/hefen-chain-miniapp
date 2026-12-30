import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog as defaultCatalog, BUILTIN_CATALOG, loadCatalog } from '../catalog.mjs';
import { bizDate, getStoreOps, offsetDate, safeSub, safeSum } from '../model.mjs';
import { DISCREPANCY_STATUSES, supplyQuote, supplyView } from '../supply.mjs';
import { acquireExclusiveLock, deriveServerLockPath, isProcessAlive } from '../locks.mjs';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  openDatabase,
  openReadOnlyDatabase,
  resolveDatabasePath,
} from './connection.mjs';
import { runMigrations } from './migrate.mjs';
import { withTransaction } from './transaction.mjs';
import {
  createInitialRecoveryEpoch,
  createNextRecoveryEpoch,
  deriveStorageStatePath,
  inspectRollbackGate,
  normalizeRecoveryEpoch,
  parseRecoveryEpochSeq,
  readStorageManifest,
  writeStorageManifest,
} from './dual-read.mjs';
import {
  auditJsonSourceState,
  reconcileJsonAndSqlite,
  summarizeDomainState,
} from './reconcile.mjs';
import {
  DEFAULT_SQLITE_BACKUP_DIR,
  isUnsupportedFsyncError,
  runSqliteBackup,
} from './backup.mjs';
import { DEFAULT_ORG_ID, createCatalogRepository } from './repositories/catalog.mjs';
import { createOrdersRepository } from './repositories/orders.mjs';
import { createLedgerRepository } from './repositories/ledger.mjs';
import { createInventoryRepository } from './repositories/inventory.mjs';
import {
  createProcurementRepository,
  mapApiDeliveryStatusToDb,
  mapApiPaymentStatusToDb,
} from './repositories/procurement.mjs';
import {
  DEFAULT_INITIAL_WALLET_FEN,
  createPaymentsRepository,
} from './repositories/payments.mjs';
import { createIdempotencyRepository } from './repositories/idempotency.mjs';
import { createAuditRepository } from './repositories/audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_JSON_SOURCE_PATH = resolve(root, '.data/demo.json');
const EMBEDDED_JSON_SHA256_RE = /-sha256-([0-9a-f]{64})\.json$/i;

export class JsonImportError extends Error {
  constructor(message, { code = 'ERR_JSON_IMPORT_FAILED', details = null } = {}) {
    super(message);
    this.name = 'JsonImportError';
    this.code = code;
    this.details = details;
  }
}

function extractJsonSnapshotSha256(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const m = basename(filePath).match(EMBEDDED_JSON_SHA256_RE);
  return m ? m[1].toLowerCase() : null;
}

function computeBufSha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function captureSourceSnapshot(filePath) {
  const abs = resolve(filePath);
  const stBefore = statSync(abs);
  let real = abs;
  try { real = realpathSync(abs); } catch { /* ignore */ }
  const rawBuf = readFileSync(abs);
  const stAfter = statSync(abs);
  if (stBefore.ino !== stAfter.ino || stBefore.dev !== stAfter.dev || stBefore.size !== stAfter.size || stBefore.mtimeMs !== stAfter.mtimeMs) {
    throw new JsonImportError(
      `源 JSON 文件 ${abs} 在读取期间发生并发修改，请先停止源端写入或使用不可变封存快照后再执行导入`,
      { code: 'ERR_SOURCE_MODIFIED_DURING_IMPORT', details: { sourcePath: abs } }
    );
  }
  return {
    abs,
    real,
    dev: stAfter.dev,
    ino: stAfter.ino,
    size: stAfter.size,
    mtimeMs: stAfter.mtimeMs,
    rawBuf,
    sha256: computeBufSha256(rawBuf),
    embeddedSha256: extractJsonSnapshotSha256(abs),
  };
}

function fsyncPathChecked(targetPath, { isDirectory = false } = {}) {
  let fd;
  try {
    const flags = !isDirectory && process.platform === 'win32' ? 'r+' : 'r';
    fd = openSync(targetPath, flags);
    fsyncSync(fd);
  } catch (err) {
    if (!isUnsupportedFsyncError(err, { isDirectory })) {
      throw new JsonImportError(
        `导入落盘持久化刷盘（fsync）失败（${err?.code || 'ERR'}）：${targetPath}: ${err?.message || err}`,
        { code: 'ERR_IMPORT_DURABILITY_FAILED', details: { targetPath, fsErrorCode: err?.code || null } }
      );
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveCatalog(catalog, env) {
  if (catalog) return catalog;
  if (env?.CATALOG_CONFIG_PATH) return loadCatalog(env.CATALOG_CONFIG_PATH);
  return defaultCatalog;
}

function toIsoTimestamp(value, fallbackIso) {
  if (typeof value === 'string' && value.trim().length >= 20) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return fallbackIso;
}

function removeDbAndSidecars(filePath) {
  for (const target of [filePath, `${filePath}-wal`, `${filePath}-shm`, `${filePath}-journal`]) {
    if (existsSync(target)) {
      try { unlinkSync(target); } catch { /* ignore */ }
    }
  }
}

function removeSidecarsOnly(filePath) {
  for (const target of [`${filePath}-wal`, `${filePath}-shm`, `${filePath}-journal`]) {
    if (existsSync(target)) {
      try { unlinkSync(target); } catch { /* ignore */ }
    }
  }
}

function tryChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try { chmodSync(targetPath, mode); } catch { /* ignore */ }
}

/**
 * 只读检查目标 SQLite 数据库现状（绝不创建文件或修改原库），
 * 同步合并 SQLite 目录与跨目录 JSON 清单的切流状态。
 */
export function inspectImportTarget(dbPath, { orgId = DEFAULT_ORG_ID, sourcePath = null } = {}) {
  const absPath = resolve(dbPath);
  const manifestPath = deriveStorageStatePath(absPath);
  const manifest = manifestPath ? readStorageManifest(manifestPath) : null;
  const manifestApplies = Boolean(
    manifest && (!manifest.sqlitePath || manifest.sqlitePath === absPath)
  );

  const readLinkedJsonManifest = candidateJsonPath => {
    if (!candidateJsonPath) return { jsonManifestPath: null, jsonManifest: null, jsonManifestApplies: false };
    const jp = deriveStorageStatePath(candidateJsonPath);
    if (!jp || jp === manifestPath) return { jsonManifestPath: null, jsonManifest: null, jsonManifestApplies: false };
    const jm = readStorageManifest(jp);
    const applies = Boolean(jm && (!jm.sqlitePath || jm.sqlitePath === absPath));
    return {
      jsonManifestPath: applies ? jp : null,
      jsonManifest: applies ? jm : null,
      jsonManifestApplies: applies,
    };
  };

  const initialLinked = readLinkedJsonManifest(
    (manifestApplies && manifest.jsonPath) || sourcePath || null
  );
  const combinedManifestWrites = Math.max(
    manifestApplies ? (manifest.businessWriteCount || 0) : 0,
    initialLinked.jsonManifestApplies ? (initialLinked.jsonManifest.businessWriteCount || 0) : 0
  );
  const manifestLocked = Boolean(
    (manifestApplies && (manifest.cutoverLocked || manifest.businessWriteCount > 0)) ||
    (initialLinked.jsonManifestApplies && (initialLinked.jsonManifest.cutoverLocked || initialLinked.jsonManifest.businessWriteCount > 0))
  );
  const initialStorageId =
    (manifestApplies ? manifest.storageId : null) ||
    (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.storageId : null) ||
    null;
  const initialBoundJsonPath =
    (manifestApplies ? manifest.jsonPath : null) ||
    (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.jsonPath : null) ||
    null;
  const initialRecoveryEpoch =
    (manifestApplies ? manifest.recoveryEpoch : null) ||
    (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.recoveryEpoch : null) ||
    null;
  const initialRecoveryEpochSeq = Math.max(
    manifestApplies ? (manifest.recoveryEpochSeq || 0) : 0,
    initialLinked.jsonManifestApplies ? (initialLinked.jsonManifest.recoveryEpochSeq || 0) : 0,
    parseRecoveryEpochSeq(initialRecoveryEpoch)
  );

  if (!existsSync(absPath)) {
    return {
      exists: false,
      emptyFile: false,
      hasSchema: false,
      hasData: false,
      businessWriteCount: manifestLocked ? combinedManifestWrites : 0,
      cutoverLocked: manifestLocked,
      seededDemoData: false,
      importedFromJson: null,
      storageId: initialStorageId,
      recoveryEpoch: initialRecoveryEpoch,
      recoveryEpochSeq: initialRecoveryEpochSeq,
      boundJsonPath: initialBoundJsonPath,
      boundSqlitePath: manifestApplies ? manifest.sqlitePath : null,
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
      jsonManifestPath: initialLinked.jsonManifestPath,
      jsonManifest: initialLinked.jsonManifest,
      recoveryHistory: (manifestApplies ? manifest.recoveryHistory : null) || (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.recoveryHistory : null) || [],
      counts: { orders: 0, procurement: 0, retailLedger: 0, batches: 0 },
    };
  }

  const size = statSync(absPath).size;
  if (size === 0) {
    return {
      exists: true,
      emptyFile: true,
      hasSchema: false,
      hasData: false,
      businessWriteCount: manifestLocked ? combinedManifestWrites : 0,
      cutoverLocked: manifestLocked,
      seededDemoData: false,
      importedFromJson: null,
      storageId: initialStorageId,
      recoveryEpoch: initialRecoveryEpoch,
      recoveryEpochSeq: initialRecoveryEpochSeq,
      boundJsonPath: initialBoundJsonPath,
      boundSqlitePath: manifestApplies ? manifest.sqlitePath : null,
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
      jsonManifestPath: initialLinked.jsonManifestPath,
      jsonManifest: initialLinked.jsonManifest,
      recoveryHistory: (manifestApplies ? manifest.recoveryHistory : null) || (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.recoveryHistory : null) || [],
      counts: { orders: 0, procurement: 0, retailLedger: 0, batches: 0 },
    };
  }

  const roDb = openReadOnlyDatabase({ path: absPath });
  try {
    const tables = new Set(
      roDb.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name)
    );
    const hasSchema = tables.has('organizations') && tables.has('orders') && tables.has('purchase_orders');
    const schemaVersion = tables.has('schema_migrations')
      ? Number(roDb.get('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')?.v ?? 0)
      : 0;
    if (!hasSchema) {
      return {
        exists: true,
        emptyFile: false,
        hasSchema: false,
        hasData: false,
        schemaVersion,
        businessWriteCount: manifestLocked ? combinedManifestWrites : 0,
        cutoverLocked: manifestLocked,
        seededDemoData: false,
        importedFromJson: null,
        storageId: initialStorageId,
        recoveryEpoch: initialRecoveryEpoch,
        recoveryEpochSeq: initialRecoveryEpochSeq,
        boundJsonPath: initialBoundJsonPath,
        boundSqlitePath: manifestApplies ? manifest.sqlitePath : null,
        manifestPath: manifestApplies ? manifestPath : null,
        manifest: manifestApplies ? manifest : null,
        jsonManifestPath: initialLinked.jsonManifestPath,
        jsonManifest: initialLinked.jsonManifest,
        recoveryHistory: (manifestApplies ? manifest.recoveryHistory : null) || (initialLinked.jsonManifestApplies ? initialLinked.jsonManifest.recoveryHistory : null) || [],
        counts: { orders: 0, procurement: 0, retailLedger: 0, batches: 0 },
      };
    }

    const catRepo = createCatalogRepository(roDb);
    const orgRow = roDb.get('SELECT id FROM organizations WHERE id = ?', [orgId]);
    const meta = orgRow ? catRepo.getOrganizationMetadata(orgId) : {};
    const dbBoundJsonPath = typeof meta.boundJsonPath === 'string' && meta.boundJsonPath.trim() ? resolve(meta.boundJsonPath.trim()) : null;
    const dbBoundSqlitePath = typeof meta.boundSqlitePath === 'string' && meta.boundSqlitePath.trim() ? resolve(meta.boundSqlitePath.trim()) : null;
    const linked = initialLinked.jsonManifestApplies
      ? initialLinked
      : readLinkedJsonManifest(dbBoundJsonPath);

    const sqliteWrites = Number.isSafeInteger(meta.businessWriteCount) ? meta.businessWriteCount : 0;
    const sqliteCutoverLocked = Boolean(meta.cutoverLocked || sqliteWrites > 0);
    const allManifestWrites = Math.max(
      manifestApplies ? (manifest.businessWriteCount || 0) : 0,
      linked.jsonManifestApplies ? (linked.jsonManifest.businessWriteCount || 0) : 0
    );
    const anyManifestLocked = Boolean(
      (manifestApplies && (manifest.cutoverLocked || manifest.businessWriteCount > 0)) ||
      (linked.jsonManifestApplies && (linked.jsonManifest.cutoverLocked || linked.jsonManifest.businessWriteCount > 0))
    );
    const businessWriteCount = Math.max(sqliteWrites, allManifestWrites);
    const cutoverLocked = sqliteCutoverLocked || businessWriteCount > 0 || anyManifestLocked;

    const counts = {
      orders: Number(roDb.get('SELECT COUNT(*) AS c FROM orders')?.c ?? 0),
      procurement: Number(roDb.get('SELECT COUNT(*) AS c FROM purchase_orders')?.c ?? 0),
      retailLedger: Number(roDb.get("SELECT COUNT(*) AS c FROM ledger_entries WHERE account_type IN ('retail_revenue', 'retail_refund')")?.c ?? 0),
      batches: Number(roDb.get('SELECT COUNT(*) AS c FROM settlement_batches')?.c ?? 0),
      settlementReversals: tables.has('settlement_reversals')
        ? Number(roDb.get('SELECT COUNT(*) AS c FROM settlement_reversals')?.c ?? 0) : 0,
    };
    if(schemaVersion>=10&&!tables.has('settlement_reversals')){
      throw new JsonImportError('目标库声明010迁移但缺失冲正子账，禁止JSON覆盖',{code:'ERR_SETTLEMENT_REVERSAL_SCHEMA_MISSING'});
    }
    const hasData =
      counts.settlementReversals > 0 ||
      counts.orders > 0 ||
      counts.procurement > 0 ||
      counts.retailLedger > 0 ||
      counts.batches > 0 ||
      Boolean(meta.seededDemoData) ||
      Boolean(meta.importedFromJson);

    return {
      exists: true,
      emptyFile: false,
      hasSchema: true,
      hasData,
      schemaVersion,
      businessWriteCount,
      sqliteBusinessWriteCount: sqliteWrites,
      cutoverLocked,
      lastBusinessWriteAt: typeof meta.lastBusinessWriteAt === 'string'
        ? meta.lastBusinessWriteAt
        : ((manifestApplies ? manifest.lastBusinessWriteAt : null) || (linked.jsonManifestApplies ? linked.jsonManifest.lastBusinessWriteAt : null) || null),
      lastBusinessWriteAction: typeof meta.lastBusinessWriteAction === 'string'
        ? meta.lastBusinessWriteAction
        : ((manifestApplies ? manifest.lastBusinessWriteAction : null) || (linked.jsonManifestApplies ? linked.jsonManifest.lastBusinessWriteAction : null) || null),
      lastBusinessWriteId: typeof meta.lastBusinessWriteId === 'string'
        ? meta.lastBusinessWriteId
        : ((manifestApplies ? manifest.lastBusinessWriteId : null) || (linked.jsonManifestApplies ? linked.jsonManifest.lastBusinessWriteId : null) || null),
      seededDemoData: Boolean(meta.seededDemoData),
      importedFromJson: meta.importedFromJson || null,
      storageId: typeof meta.storageId === 'string' && meta.storageId.trim()
        ? meta.storageId.trim()
        : ((manifestApplies ? manifest.storageId : null) || (linked.jsonManifestApplies ? linked.jsonManifest.storageId : null) || null),
      recoveryEpoch: normalizeRecoveryEpoch(meta.recoveryEpoch) ||
        (manifestApplies ? manifest.recoveryEpoch : null) ||
        (linked.jsonManifestApplies ? linked.jsonManifest.recoveryEpoch : null) ||
        null,
      recoveryEpochSeq: Math.max(
        Number.isSafeInteger(meta.recoveryEpochSeq) && meta.recoveryEpochSeq >= 0 ? meta.recoveryEpochSeq : 0,
        parseRecoveryEpochSeq(meta.recoveryEpoch),
        manifestApplies ? (manifest.recoveryEpochSeq || 0) : 0,
        linked.jsonManifestApplies ? (linked.jsonManifest.recoveryEpochSeq || 0) : 0
      ),
      boundJsonPath: dbBoundJsonPath || initialBoundJsonPath,
      boundSqlitePath: dbBoundSqlitePath || (manifestApplies ? manifest.sqlitePath : null),
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
      jsonManifestPath: linked.jsonManifestPath,
      jsonManifest: linked.jsonManifest,
      recoveryHistory: [
        ...(Array.isArray(meta.recoveryHistory) ? meta.recoveryHistory : []),
        ...(manifestApplies && Array.isArray(manifest.recoveryHistory) ? manifest.recoveryHistory : []),
        ...(linked.jsonManifestApplies && Array.isArray(linked.jsonManifest.recoveryHistory) ? linked.jsonManifest.recoveryHistory : []),
      ].reduce((acc, rec) => {
        if (rec && rec.recoveryId && !acc.some(x => x.recoveryId === rec.recoveryId)) acc.push(rec);
        return acc;
      }, []),
      counts,
    };
  } finally {
    roDb.close();
  }
}

function executeImportInSingleTransaction(
  db,
  jsonState,
  {
    catalog,
    now,
    orgId,
    sourcePath,
    sourceSha256,
    targetDbPath,
    storageId = null,
    boundJsonPath = null,
    cutoverLocked = false,
    recoveryEpoch = null,
    recoveryEpochSeq = 0,
    recoveryRecord = null,
    recoveryHistory = [],
    initialWalletFen = DEFAULT_INITIAL_WALLET_FEN,
    _injectFaultAfterStep = null,
  }
) {
  const clock = now instanceof Date ? now : new Date(now);
  const nowIsoStr = clock.toISOString();
  const invCfg = catalog.inventory ?? BUILTIN_CATALOG.inventory;
  const caseGrams = invCfg.rice?.caseGrams ?? 10000;

  return withTransaction(db, tx => {
    const catRepo = createCatalogRepository(tx);
    const ordersRepo = createOrdersRepository(tx);
    const ledgerRepo = createLedgerRepository(tx);
    const invRepo = createInventoryRepository(tx);
    const procRepo = createProcurementRepository(tx);
    const payRepo = createPaymentsRepository(tx);
    const idemRepo = createIdempotencyRepository(tx);
    const auditRepo = createAuditRepository(tx);

    // 1) Seed base catalog/stores/products/ingredients/recipes & initial balances/wallets
    catRepo.ensureSeeded(catalog, clock, { orgId });
    for (const store of catalog.stores || []) {
      invRepo.ensureStoreBalances(orgId, store.id, catalog, clock);
      payRepo.ensureStoreWalletSeeded(orgId, store.id, clock, initialWalletFen);
    }

    // 2) Banner & storeOps
    catRepo.setBanner(orgId, jsonState.banner, clock);
    const validProductIds = new Set((catalog.products || []).map(p => p.id));
    for (const store of catalog.stores || []) {
      const ops = getStoreOps(jsonState, store.id, catalog);
      const storeRow = tx.get('SELECT metadata_json FROM stores WHERE id = ?', [store.id]);
      let meta = {};
      try { meta = JSON.parse(storeRow?.metadata_json || '{}'); } catch { meta = {}; }
      meta.opsUpdatedAt = ops.updatedAt ?? null;
      meta.opsUpdatedBy = ops.updatedBy ?? null;
      tx.run(
        'UPDATE stores SET is_open = ?, metadata_json = ?, updated_at = ? WHERE id = ?',
        [ops.isOpen ? 1 : 0, JSON.stringify(meta), ops.updatedAt || nowIsoStr, store.id]
      );
      const soldSet = new Set(ops.soldOutProductIds.filter(pid => validProductIds.has(pid)));
      for (const product of catalog.products || []) {
        tx.run(
          'UPDATE store_products SET is_sold_out = ?, updated_by = ?, updated_at = ? WHERE store_id = ? AND product_id = ?',
          [soldSet.has(product.id) ? 1 : 0, ops.updatedBy ?? null, ops.updatedAt || nowIsoStr, store.id, product.id]
        );
      }
    }

    if (_injectFaultAfterStep === 'catalog') {
      throw new Error('INJECTED_FAULT_AFTER_CATALOG');
    }

    // Index ledger rows by orderId for timestamp/reference alignment
    const saleLedgerByOrderId = new Map();
    const refundLedgerByOrderId = new Map();
    for (const lRow of jsonState.ledger || []) {
      if (lRow.type === 'sale') saleLedgerByOrderId.set(lRow.orderId, lRow);
      else if (lRow.type === 'refund') refundLedgerByOrderId.set(lRow.orderId, lRow);
    }

    // 3) Import retail orders, order_items, order_events, payment_intents, payment_transactions, refunds
    const ordersById = new Map();
    const refundIdByOrderId = new Map();
    let importedOrderItemsCount = 0;

    for (const order of jsonState.orders || []) {
      ordersById.set(order.id, order);
      const createdAt = toIsoTimestamp(order.createdAt, nowIsoStr);
      const updatedAt = toIsoTimestamp(order.updatedAt || order.refundedAt || order.paidAt || order.createdAt, createdAt);
      const isPaid = ['paid', 'preparing', 'ready', 'completed', 'refunded'].includes(order.status);
      const isRefunded = order.status === 'refunded';
      const paymentStatus = isRefunded ? 'refunded' : (isPaid ? 'paid' : 'unpaid');
      const paidFen = isPaid ? order.totalFen : 0;
      const refundedFen = isRefunded ? order.totalFen : 0;
      const diningType = order.diningType || 'pickup';
      const diningMode = diningType === 'dine_in' ? 'dine_in' : 'takeaway';

      const ext = {
        clientId: order.clientId || '',
        requestId: order.requestId || '',
        diningType,
        tableNo: order.tableNo ?? null,
        note: order.note || '',
      };
      if (order.paidBusinessDate) ext.paidBusinessDate = order.paidBusinessDate;
      if (order.refundedAt) ext.refundedAt = order.refundedAt;
      if (order.refundedBusinessDate) ext.refundedBusinessDate = order.refundedBusinessDate;
      if (order.refundedFromStatus) ext.refundedFromStatus = order.refundedFromStatus;
      if (order.inventoryRestored !== undefined) ext.inventoryRestored = order.inventoryRestored;
      if (order.inventoryReturnReason !== undefined) ext.inventoryReturnReason = order.inventoryReturnReason;

      const paidAt = isPaid ? toIsoTimestamp(order.paidAt || saleLedgerByOrderId.get(order.id)?.createdAt || createdAt, createdAt) : null;
      const completedAt = order.status === 'completed' ? updatedAt : null;
      const cancelledAt = order.status === 'expired' ? updatedAt : null;

      const itemsInput = (order.items || []).map((item, idx) => {
        const prod = (catalog.products || []).find(p => p.id === item.productId);
        const sizeObj = prod?.sizes?.find(s => s.id === item.sizeId);
        const variantCandidate = item.sizeId ? `${item.productId}:size:${item.sizeId}` : null;
        const variantExists = variantCandidate && tx.get('SELECT id FROM product_variants WHERE id = ?', [variantCandidate]);
        return {
          lineNo: idx + 1,
          productId: item.productId,
          variantId: variantExists ? variantCandidate : null,
          productNameSnapshot: item.name || prod?.name || item.productId,
          variantNameSnapshot: item.sizeName || sizeObj?.name || '',
          unitPriceFen: item.unitFen,
          qty: item.qty,
          lineTotalFen: item.totalFen,
          optionsSnapshot: {
            sizeId: item.sizeId || '',
            sizeName: item.sizeName || sizeObj?.name || '',
            toppingIds: Array.isArray(item.toppingIds) ? [...item.toppingIds] : [],
            toppingNames: Array.isArray(item.toppingNames) ? [...item.toppingNames] : [],
          },
        };
      });

      const createdOrder = ordersRepo.createOrderWithItems({
        id: order.id,
        organizationId: orgId,
        storeId: order.storeId,
        orderNo: order.number,
        businessDate: order.businessDate,
        pickupNo: order.pickupNo ?? null,
        channel: order.channel || 'mini',
        diningMode,
        status: order.status,
        paymentStatus,
        subtotalFen: order.totalFen,
        discountFen: 0,
        totalFen: order.totalFen,
        paidFen,
        refundedFen,
        isSimulated: true,
        paidAt,
        cancelledAt,
        completedAt,
        ext,
        items: itemsInput,
      }, new Date(createdAt));
      importedOrderItemsCount += itemsInput.length;

      if (updatedAt !== createdAt) {
        tx.run('UPDATE orders SET updated_at = ? WHERE id = ?', [updatedAt, order.id]);
      }

      if (isPaid) {
        const saleLedger = saleLedgerByOrderId.get(order.id);
        const payBizDate = order.paidBusinessDate || saleLedger?.businessDate || order.businessDate;
        const intentId = randomUUID();
        const txId = randomUUID();
        tx.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
            amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, 'retail_order', 'simulated', ?, 'CNY', 'succeeded', 1, NULL, NULL, ?, ?, ?)`,
          [intentId, orgId, order.storeId, order.id, order.totalFen, JSON.stringify({ orderNo: order.number, imported: true }), paidAt, paidAt]
        );
        tx.run(
          `INSERT INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no,
            amount_fen, status, is_simulated, business_date, paid_at, raw_receipt_json, created_at
          ) VALUES (?, ?, ?, ?, 'simulated', ?, ?, 'succeeded', 1, ?, ?, ?, ?)`,
          [txId, intentId, orgId, order.storeId, `IMP-PAY-${order.id}`, order.totalFen, payBizDate, paidAt, JSON.stringify({ imported: true, orderId: order.id }), paidAt]
        );

        if (isRefunded) {
          const refLedger = refundLedgerByOrderId.get(order.id);
          const refAt = toIsoTimestamp(order.refundedAt || refLedger?.createdAt || updatedAt, updatedAt);
          const refBizDate = order.refundedBusinessDate || refLedger?.businessDate || order.businessDate;
          const invRestored = order.inventoryRestored !== undefined
            ? Boolean(order.inventoryRestored)
            : Boolean(jsonState.inventory?.[order.storeId]?.refunds?.[order.id]);
          const refundId = randomUUID();
          tx.run(
            `INSERT INTO refunds (
              id, organization_id, store_id, order_id, payment_transaction_id,
              refund_no, amount_fen, status, reason, inventory_restored, is_simulated,
              business_date, refunded_at, created_by_user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, 1, ?, ?, NULL, ?)`,
            [
              refundId,
              orgId,
              order.storeId,
              order.id,
              txId,
              `IMP-REF-${order.id}`,
              order.totalFen,
              order.inventoryReturnReason || 'legacy_json_import',
              invRestored ? 1 : 0,
              refBizDate,
              refAt,
              refAt,
            ]
          );
          refundIdByOrderId.set(order.id, refundId);
        }
      }

      // Register permanent idempotency key for (clientId, requestId) matching store-service.mjs
      if (order.clientId && order.requestId) {
        const normalizedItems = (order.items || []).map(it => ({
          productId: it.productId,
          name: it.name || '',
          sizeId: it.sizeId || '',
          sizeName: it.sizeName || '',
          toppingIds: Array.isArray(it.toppingIds) ? [...it.toppingIds] : [],
          toppingNames: Array.isArray(it.toppingNames) ? [...it.toppingNames] : [],
          qty: it.qty,
          unitFen: it.unitFen,
          totalFen: it.totalFen,
        }));
        idemRepo.executeInTransaction(
          {
            scope: 'order.create',
            businessType: 'order',
            idempotencyKey: `${order.clientId}:${order.requestId}`,
            organizationId: orgId,
            storeId: null,
            actorUserId: null,
            payload: {
              clientId: order.clientId,
              requestId: order.requestId,
              storeId: order.storeId,
              channel: order.channel || 'mini',
              diningType,
              tableNo: order.tableNo ?? null,
              note: order.note || '',
              items: normalizedItems,
            },
          },
          () => ({ responseStatus: 200, responseBody: order }),
          new Date(createdAt)
        );
      }
    }

    if (_injectFaultAfterStep === 'orders') {
      throw new Error('INJECTED_FAULT_AFTER_ORDERS');
    }

    // 4) Import retail ledger_entries preserving exact IDs
    const ledgerById = new Map();
    for (const row of jsonState.ledger || []) {
      ledgerById.set(row.id, row);
      const linkedOrder = ordersById.get(row.orderId);
      const isSale = row.type === 'sale';
      const sourceType = isSale ? 'order' : 'refund';
      const sourceId = isSale ? row.orderId : refundIdByOrderId.get(row.orderId);
      const createdAt = toIsoTimestamp(row.createdAt, nowIsoStr);
      ledgerRepo.appendEntry(
        {
          id: row.id,
          organizationId: orgId,
          storeId: row.storeId,
          accountType: isSale ? 'retail_revenue' : 'retail_refund',
          sourceType,
          sourceId,
          entryType: isSale ? 'credit' : 'refund',
          lineNo: 1,
          amountFen: row.amountFen,
          businessDate: row.businessDate,
          isSimulated: true,
          description: isSale
            ? `零售订单模拟收款 ${row.orderNumber || linkedOrder?.number || ''}`
            : `零售订单模拟退款 ${row.orderNumber || linkedOrder?.number || ''}`,
          snapshot: {
            orderId: row.orderId,
            orderNumber: row.orderNumber || linkedOrder?.number || '',
            type: row.type,
            ...(isSale ? {} : { refundId: sourceId }),
          },
        },
        new Date(createdAt)
      );
    }

    // 5) Import settlement_batches & settlement_items preserving exact IDs
    let importedSettlementItemsCount = 0;
    for (const batch of jsonState.batches || []) {
      const entryRows = (batch.entries || []).map(eid => ledgerById.get(eid));
      const dates = entryRows.map(e => e.businessDate).filter(Boolean).sort();
      const periodStartDate = batch.businessDate || dates[0] || batch.date;
      const maxEntryDate = dates[dates.length - 1] || periodStartDate;
      const periodEndDate = maxEntryDate >= periodStartDate ? maxEntryDate : periodStartDate;
      const createdAt = toIsoTimestamp(batch.createdAt, nowIsoStr);
      const isSimulated = batch.status !== 'settled';
      const targetDbStatus = isSimulated ? 'pending_payout' : 'settled';

      ledgerRepo.createSettlementBatchWithItems(
        {
          id: batch.id,
          organizationId: orgId,
          storeId: batch.storeId,
          batchNo: `SB-${batch.storeId}-${batch.date}-${batch.id.slice(0, 8)}`,
          settlementDate: batch.date,
          periodStartDate,
          periodEndDate,
          grossFen: batch.salesFen,
          refundFen: batch.refundsFen,
          feeFen: batch.feeFen,
          netFen: batch.netFen,
          status: targetDbStatus,
          isSimulated,
          settledAt: isSimulated ? null : createdAt,
          metadata: { importedFromJson: true },
          items: entryRows.map(e => ({
            organizationId: orgId,
            storeId: batch.storeId,
            ledgerEntryId: e.id,
            amountFen: e.amountFen,
          })),
        },
        new Date(createdAt)
      );
      importedSettlementItemsCount += entryRows.length;
    }

    if (_injectFaultAfterStep === 'settlement') {
      throw new Error('INJECTED_FAULT_AFTER_SETTLEMENT');
    }

    // 6) Import procurement (purchase_orders, purchase_items, approvals, shipments, receipts, discrepancies, payments/refunds)
    // Read hydrated view on a clone so minimal schema=1 POs (e.g. seedState) get canonical default fields without mutating source
    const hydratedSupplyOrders = supplyView(structuredClone(jsonState), null, clock, catalog).orders || [];
    const hydratedByPoId = new Map(hydratedSupplyOrders.map(po => [po.id, po]));

    const initialReceiptIdByPoId = new Map();
    const reshipReceiptIdByPoId = new Map();
    const poRefundIdByPoId = new Map();
    const poById = new Map();
    let importedPoItemsCount = 0;
    let importedDiscrepanciesCount = 0;

    for (const rawPo of jsonState.procurement || []) {
      const po = hydratedByPoId.get(rawPo.id) || rawPo;
      poById.set(po.id, po);
      const createdAt = toIsoTimestamp(po.createdAt, nowIsoStr);
      const quote = supplyQuote(po.storeId, new Date(createdAt), catalog);
      const deliveryDate = po.deliveryDate || quote.deliveryDate;
      const approvalStatus = po.approvalStatus || 'pending';
      const paymentStatus = po.paymentStatus || 'unpaid';
      const deliveryStatus = po.deliveryStatus || 'await_pay';

      const isPaidLike = Boolean(po.paidAt) || ['paid', 'partially_refunded', 'refunded'].includes(paymentStatus);
      const paidFen = isPaidLike ? po.totalFen : 0;
      const offsetFen = po.discrepancy?.status === DISCREPANCY_STATUSES.OFFSET_CONFIRMED
        ? (po.discrepancy.refundFen || po.discrepancy.amountFen || 0)
        : (po.refundAmountFen || 0);

      const snapshot = {
        requestId: po.requestId || '',
        plannedStart: po.plannedStart || quote.plannedStart,
        plannedEnd: po.plannedEnd || quote.plannedEnd,
        cutoff: po.cutoff || quote.cutoff,
        timezone: po.timezone || quote.timezone,
        nodes: po.nodes || quote.nodes,
        deliveryAddress: po.deliveryAddress || '',
        apiDeliveryStatus: deliveryStatus,
        paymentMethod: po.paymentMethod ?? null,
        paymentIntentId: po.paymentIntentId ?? null,
        events: Array.isArray(po.events) ? po.events : [],
        receivedAt: po.receivedAt ?? null,
        deliveredAt: po.deliveredAt ?? null,
        receipt: po.receipt ?? null,
        receiptNote: po.receiptNote ?? undefined,
        issue: po.issue ?? null,
        issueResolution: po.issueResolution ?? null,
        approvalReason: po.approvalReason ?? null,
        approvedAt: po.approvedAt ?? null,
        approvedBy: po.approvedBy ?? null,
        rejectedAt: po.rejectedAt ?? null,
        rejectedBy: po.rejectedBy ?? null,
        reshipReceipt: po.reshipReceipt ?? null,
        reshipReceivedAt: po.reshipReceivedAt ?? null,
        reshipReceiptNote: po.reshipReceiptNote ?? null,
      };
      if (po.previousDeliveryDate) snapshot.previousDeliveryDate = po.previousDeliveryDate;
      if (po.paidAt) snapshot.paidAt = po.paidAt;
      if (po.purchasePaymentId) snapshot.purchasePaymentId = po.purchasePaymentId;
      if (po.refundId) snapshot.refundId = po.refundId;
      if (po.refundAmountFen !== undefined) snapshot.refundAmountFen = po.refundAmountFen;
      if (po.dispatchedAt) snapshot.dispatchedAt = po.dispatchedAt;
      if (po.discrepancy) {
        snapshot.discrepancyNote = po.discrepancy.note || '';
        snapshot.discrepancyResolvedBy = po.discrepancy.resolvedBy ?? null;
        snapshot.reshippedAt = po.discrepancy.reshippedAt ?? null;
        snapshot.reshippedBy = po.discrepancy.reshippedBy ?? null;
        snapshot.reshipReceivedBy = po.discrepancy.reshipReceivedBy ?? null;
      }

      const poItemsInput = (po.items || []).map(it => {
        const supplyDef = (catalog.supplies || []).find(s => s.id === it.productId);
        return {
          productId: it.productId,
          name: it.name || supplyDef?.name || it.productId,
          unit: it.unit || supplyDef?.unit || '',
          unitFen: it.unitFen,
          qty: it.qty,
          totalFen: it.totalFen,
          shelfLifeDays: supplyDef?.shelfLifeDays ?? 30,
        };
      });

      const createdPo = procRepo.createPurchaseOrder(
        {
          id: po.id,
          organizationId: orgId,
          storeId: po.storeId,
          poNo: po.number,
          businessDate: po.businessDate,
          deliveryDate,
          approvalStatus,
          paymentStatus,
          deliveryStatus,
          totalFen: po.totalFen,
          paidFen,
          offsetFen: Math.min(offsetFen, po.totalFen),
          isSimulated: true,
          snapshot,
          items: poItemsInput,
        },
        new Date(createdAt)
      );
      importedPoItemsCount += poItemsInput.length;

      // Approval records
      if (approvalStatus === 'approved') {
        procRepo.insertApproval(
          po.id,
          po.storeId,
          { decision: 'approved', reason: po.approvalReason || '' },
          new Date(toIsoTimestamp(po.approvedAt || createdAt, createdAt))
        );
      } else if (approvalStatus === 'rejected') {
        procRepo.insertApproval(
          po.id,
          po.storeId,
          { decision: 'rejected', reason: po.approvalReason || '' },
          new Date(toIsoTimestamp(po.rejectedAt || createdAt, createdAt))
        );
      }

      // Payment intent, transaction, and refund for PO
      let poTxId = null;
      if (isPaidLike) {
        const provider = po.paymentMethod === 'wallet' ? 'store_wallet' : 'simulated';
        const paidAt = toIsoTimestamp(po.paidAt || createdAt, createdAt);
        const paidDate = bizDate(new Date(paidAt));
        const intentId = po.paymentIntentId || randomUUID();
        poTxId = po.purchasePaymentId || randomUUID();

        tx.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
            amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, 'purchase_order', ?, ?, 'CNY', 'succeeded', 1, NULL, NULL, ?, ?, ?)`,
          [intentId, orgId, po.storeId, po.id, provider, po.totalFen, JSON.stringify({ poNo: po.number, imported: true }), paidAt, paidAt]
        );
        tx.run(
          `INSERT INTO payment_transactions (
            id, payment_intent_id, organization_id, store_id, provider, provider_tx_no,
            amount_fen, status, is_simulated, business_date, paid_at, raw_receipt_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', 1, ?, ?, ?, ?)`,
          [poTxId, intentId, orgId, po.storeId, provider, `IMP-PO-PAY-${po.id}`, po.totalFen, paidDate, paidAt, JSON.stringify({ imported: true, poId: po.id, method: po.paymentMethod }), paidAt]
        );

        const refundAmt = po.refundAmountFen ?? po.discrepancy?.refundFen ?? (paymentStatus === 'refunded' ? po.totalFen : 0);
        if (Number.isSafeInteger(refundAmt) && refundAmt > 0) {
          const refAt = toIsoTimestamp(po.discrepancy?.resolvedAt || po.paidAt || createdAt, createdAt);
          const refDate = bizDate(new Date(refAt));
          const refundId = po.refundId || randomUUID();
          tx.run(
            `INSERT INTO refunds (
              id, organization_id, store_id, order_id, payment_transaction_id,
              refund_no, amount_fen, status, reason, inventory_restored, is_simulated,
              business_date, refunded_at, created_by_user_id, created_at
            ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'succeeded', ?, 0, 1, ?, ?, NULL, ?)`,
            [
              refundId,
              orgId,
              po.storeId,
              poTxId,
              `IMP-PO-REF-${po.id}`,
              refundAmt,
              po.discrepancy?.resolutionNote || 'legacy_json_import',
              refDate,
              refAt,
              refAt,
            ]
          );
          poRefundIdByPoId.set(po.id, refundId);
        }
      } else if (po.paymentIntentId) {
        tx.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
            amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, 'purchase_order', 'simulated', ?, 'CNY', 'created', 1, NULL, NULL, ?, ?, ?)`,
          [po.paymentIntentId, orgId, po.storeId, po.id, po.totalFen, JSON.stringify({ poNo: po.number, imported: true }), createdAt, createdAt]
        );
      }

      // Shipments, initial receipt, discrepancy, reship shipment & reship receipt
      const needsInitialShipment =
        Array.isArray(po.receipt) ||
        ['packed', 'in_transit', 'delivered', 'received', 'received_with_issue', 'reship_pending'].includes(deliveryStatus);
      const poItemByProd = new Map(createdPo.items.map(pi => [pi.productId, pi]));

      if (needsInitialShipment) {
        const shipStatus = ['delivered', 'received', 'received_with_issue', 'reship_pending'].includes(deliveryStatus)
          ? 'delivered'
          : (deliveryStatus === 'in_transit' ? 'in_transit' : 'scheduled');
        const initialShip = procRepo.ensureShipment(
          po.id,
          po.storeId,
          po.number,
          'initial',
          {
            status: shipStatus,
            plannedStart: snapshot.plannedStart,
            plannedEnd: snapshot.plannedEnd,
            routeSnapshot: snapshot.nodes,
          },
          new Date(createdAt)
        );
        if (po.dispatchedAt || po.deliveredAt) {
          procRepo.updateShipmentStatus(
            initialShip.id,
            {
              status: shipStatus,
              dispatchedAt: po.dispatchedAt ?? null,
              arrivedAt: po.deliveredAt ?? null,
            },
            new Date(toIsoTimestamp(po.deliveredAt || po.dispatchedAt || createdAt, createdAt))
          );
        }

        if (Array.isArray(po.receipt)) {
          const recAt = toIsoTimestamp(po.receivedAt || createdAt, createdAt);
          const recDate = bizDate(new Date(recAt));
          const recMap = new Map(po.receipt.map(r => [r.productId, r.acceptedQty]));
          const discType = po.discrepancy?.type || null;

          const receiptItems = createdPo.items.map(pi => {
            const accepted = recMap.get(pi.productId) ?? 0;
            const diff = Math.max(0, safeSub(pi.qty, accepted, '导入签收差异'));
            return {
              purchaseItemId: pi.id,
              expectedQty: pi.qty,
              receivedQty: accepted,
              damagedQty: discType === 'damaged' ? diff : 0,
              shortageQty: discType === 'shortage' ? diff : 0,
              batchNo: accepted > 0 ? `${po.number}-${pi.productId}-initial` : null,
            };
          });

          const initialReceipt = procRepo.createReceipt(
            {
              poId: po.id,
              storeId: po.storeId,
              shipmentId: initialShip.id,
              stage: 'initial',
              status: po.discrepancy ? 'received_with_issue' : 'received',
              businessDate: recDate,
              note: po.receiptNote || '',
              items: receiptItems,
            },
            new Date(recAt)
          );
          initialReceiptIdByPoId.set(po.id, initialReceipt.id);

          if (po.discrepancy) {
            const d = po.discrepancy;
            const discCreatedAt = toIsoTimestamp(d.createdAt || recAt, recAt);
            const discUpdatedAt = toIsoTimestamp(d.resolvedAt || d.reshippedAt || discCreatedAt, discCreatedAt);
            tx.run(
              `INSERT INTO purchase_discrepancies (
                id, purchase_order_id, store_id, receipt_id, discrepancy_type, status,
                discrepancy_fen, refund_fen, items_snapshot_json, resolution_note,
                resolved_by_user_id, resolved_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
              [
                d.id,
                po.id,
                po.storeId,
                initialReceipt.id,
                d.type,
                d.status,
                d.amountFen,
                d.refundFen || 0,
                JSON.stringify(d.items || []),
                d.resolutionNote || '',
                d.resolvedAt ?? null,
                discCreatedAt,
                discUpdatedAt,
              ]
            );
            tx.run(
              `INSERT INTO discrepancy_events (
                id, discrepancy_id, store_id, event_type, from_status, to_status,
                actor_user_id, note, payload_json, created_at
              ) VALUES (?, ?, ?, 'discrepancy.imported', NULL, ?, NULL, ?, ?, ?)`,
              [
                randomUUID(),
                d.id,
                po.storeId,
                d.status,
                d.resolutionNote || d.note || '',
                JSON.stringify({ discrepancyType: d.type, discrepancyFen: d.amountFen, refundFen: d.refundFen || 0 }),
                discCreatedAt,
              ]
            );
            importedDiscrepanciesCount += 1;
          }
        }
      }

      // Reship shipment & reship receipt
      const needsReshipShipment =
        Array.isArray(po.reshipReceipt) ||
        po.discrepancy?.status === DISCREPANCY_STATUSES.RESHIP_PENDING ||
        po.discrepancy?.status === DISCREPANCY_STATUSES.RESHIP_RECEIVED;
      if (needsReshipShipment) {
        const reshipAt = toIsoTimestamp(po.reshipReceivedAt || po.discrepancy?.reshippedAt || createdAt, createdAt);
        const reshipShip = procRepo.ensureShipment(
          po.id,
          po.storeId,
          po.number,
          'reship',
          {
            status: Array.isArray(po.reshipReceipt) ? 'delivered' : 'dispatched',
            plannedStart: snapshot.plannedStart,
            plannedEnd: snapshot.plannedEnd,
            routeSnapshot: snapshot.nodes,
          },
          new Date(reshipAt)
        );
        if (Array.isArray(po.reshipReceipt)) {
          const reshipDate = bizDate(new Date(reshipAt));
          const diffByProd = new Map((po.discrepancy?.items || []).map(x => [x.productId, x.diffQty]));
          const reshipItems = po.reshipReceipt.map(r => {
            const pi = poItemByProd.get(r.productId);
            return {
              purchaseItemId: pi.id,
              expectedQty: diffByProd.get(r.productId) ?? r.acceptedQty,
              receivedQty: r.acceptedQty,
              damagedQty: 0,
              shortageQty: 0,
              batchNo: r.acceptedQty > 0 ? `${po.number}-${r.productId}-reship` : null,
            };
          });
          const reshipRec = procRepo.createReceipt(
            {
              poId: po.id,
              storeId: po.storeId,
              shipmentId: reshipShip.id,
              stage: 'reship',
              status: 'received',
              businessDate: reshipDate,
              note: po.reshipReceiptNote || '',
              items: reshipItems,
            },
            new Date(reshipAt)
          );
          reshipReceiptIdByPoId.set(po.id, reshipRec.id);
        }
      }

      // Register permanent purchase.create idempotency key matching store-service.mjs
      if (po.requestId) {
        idemRepo.executeInTransaction(
          {
            scope: 'purchase.create',
            businessType: 'purchase',
            idempotencyKey: po.requestId,
            organizationId: orgId,
            storeId: po.storeId,
            actorUserId: null,
            payload: {
              requestId: po.requestId,
              storeId: po.storeId,
              items: poItemsInput.map(({ productId, qty, unitFen, totalFen }) => ({ productId, qty, unitFen, totalFen })),
            },
          },
          () => ({ responseStatus: 200, responseBody: po }),
          new Date(createdAt)
        );
      }
    }

    // 7) Import supply wallet entries preserving exact entry IDs
    let importedWalletEntriesCount = 0;
    const walletsObj = jsonState.supply?.wallets || {};
    for (const store of catalog.stores || []) {
      const w = walletsObj[store.id];
      if (!w || !Array.isArray(w.entries)) continue;
      const lineNoCounters = new Map();
      for (const e of w.entries) {
        const po = poById.get(e.orderId);
        const entryAt = toIsoTimestamp(e.at, nowIsoStr);
        const entryDate = bizDate(new Date(entryAt));
        let sourceType;
        let sourceId;
        let entryType;
        if (e.kind === 'debit') {
          sourceType = 'purchase_order';
          sourceId = e.orderId;
          entryType = 'debit';
        } else if (po?.discrepancy?.status === DISCREPANCY_STATUSES.OFFSET_CONFIRMED) {
          sourceType = 'discrepancy';
          sourceId = po.discrepancy.id;
          entryType = 'offset';
        } else {
          sourceType = 'refund';
          sourceId = poRefundIdByPoId.get(e.orderId);
          entryType = 'refund';
        }
        const uniqueKey = `${sourceType}:${sourceId}:${entryType}`;
        const lineNo = (lineNoCounters.get(uniqueKey) || 0) + 1;
        lineNoCounters.set(uniqueKey, lineNo);

        tx.run(
          `INSERT INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id,
            entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
          ) VALUES (?, ?, ?, 'supply_wallet', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [
            e.id,
            orgId,
            store.id,
            sourceType,
            sourceId,
            entryType,
            lineNo,
            e.amountFen,
            entryDate,
            e.kind === 'debit'
              ? `采购单余额付款 ${po?.number || e.orderId}`
              : `采购单退款退回钱包 ${po?.number || e.orderId}`,
            JSON.stringify({ orderId: e.orderId, kind: e.kind, poNo: po?.number || '' }),
            entryAt,
          ]
        );
        importedWalletEntriesCount += 1;
      }
    }

    if (_injectFaultAfterStep === 'procurement') {
      throw new Error('INJECTED_FAULT_AFTER_PROCUREMENT');
    }

    // 8) Import inventory balances, reservations, batches, batch_movements, inventory_movements
    let importedInvBatchesCount = 0;
    let importedReservationsCount = 0;
    const ingIds = new Set((invCfg.ingredients || []).map(i => i.id));
    const supplyIds = new Set((catalog.supplies || []).filter(s => s.id !== 'rice-pho').map(s => s.id));

    for (const store of catalog.stores || []) {
      const inv = jsonState.inventory?.[store.id];
      if (!inv) continue;

      const setOnHand = (ingredientId, qty) => {
        tx.run(
          `UPDATE inventory_balances
              SET on_hand_qty = ?,
                  reserved_qty = 0,
                  available_qty = ?,
                  updated_at = ?
            WHERE store_id = ? AND ingredient_id = ?`,
          [qty, qty, nowIsoStr, store.id, ingredientId]
        );
      };

      setOnHand('rice-pho', inv.riceGrams);
      for (const ingId of ingIds) {
        if (inv.ingredients && Number.isSafeInteger(inv.ingredients[ingId])) {
          setOnHand(ingId, inv.ingredients[ingId]);
        }
      }
      for (const supId of supplyIds) {
        const qty = Number.isSafeInteger(inv.supplies?.[supId]) ? inv.supplies[supId] : 0;
        setOnHand(supId, qty);
      }

      // Reservations (holds)
      for (const [orderId, hold] of Object.entries(inv.holds || {})) {
        const isActive = hold.expiresAt > clock.getTime();
        const status = isActive ? 'active' : 'expired';
        const expiresAtIso = new Date(hold.expiresAt).toISOString();
        const linkedOrder = ordersById.get(orderId);
        const createdAt = toIsoTimestamp(linkedOrder?.createdAt, nowIsoStr);
        const releasedAt = isActive ? null : expiresAtIso;

        const entries = [];
        if (Number.isSafeInteger(hold.grams) && hold.grams > 0) {
          entries.push({ ingredientId: 'rice-pho', qty: hold.grams });
        }
        for (const [ingId, qty] of Object.entries(hold.ingredients || {})) {
          if (Number.isSafeInteger(qty) && qty > 0) {
            entries.push({ ingredientId: ingId, qty });
          }
        }

        for (const item of entries) {
          tx.run(
            `INSERT INTO inventory_reservations (
              id, organization_id, store_id, order_id, ingredient_id, qty, status,
              expires_at, consumed_at, released_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
            [randomUUID(), orgId, store.id, orderId, item.ingredientId, item.qty, status, expiresAtIso, releasedAt, createdAt, nowIsoStr]
          );
          if (isActive) {
            const upd = tx.run(
              `UPDATE inventory_balances
                  SET reserved_qty = reserved_qty + ?,
                      available_qty = available_qty - ?,
                      version = version + 1,
                      updated_at = ?
                WHERE store_id = ? AND ingredient_id = ? AND available_qty >= ?`,
              [item.qty, item.qty, nowIsoStr, store.id, item.ingredientId, item.qty]
            );
            if (upd.changes !== 1) {
              throw new JsonImportError(
                `门店 ${store.id} 原料 ${item.ingredientId} 预占导入失败：可用库存不足`,
                { code: 'ERR_IMPORT_RESERVATION_EXCEEDS_STOCK' }
              );
            }
          }
          importedReservationsCount += 1;
        }
      }

      // Inventory batches & inbound batch_movements
      const importedPoBatchQtyByKey = new Map();
      const importedPoMovDeltaByKey = new Map();
      for (const b of inv.batches || []) {
        const stage = b.receiptStage === 'reship' ? 'reship' : 'initial';
        let sourceType;
        let sourceId;
        if (b.orderId) {
          sourceType = stage === 'reship' ? 'reship_receipt' : 'purchase_receipt';
          sourceId = stage === 'reship' ? reshipReceiptIdByPoId.get(b.orderId) : initialReceiptIdByPoId.get(b.orderId);
          if (!sourceId) {
            throw new JsonImportError(
              `入库批次(${b.batchNo})关联采购单(${b.orderId})缺少 ${stage} 阶段签收单，拒绝导入`,
              { code: 'ERR_IMPORT_RECEIPT_BATCH_MISMATCH' }
            );
          }
        } else {
          sourceType = 'initial';
          sourceId = tx.get('SELECT id FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?', [store.id, b.productId])?.id;
        }
        const receivedAt = toIsoTimestamp(b.receivedAt, nowIsoStr);
        const producedDate = b.productionDate || bizDate(new Date(receivedAt));
        const shelfLifeDays = Number.isSafeInteger(b.shelfLifeDays) && b.shelfLifeDays > 0 ? b.shelfLifeDays : 30;
        const expiryDate = b.expiryDate || offsetDate(producedDate, shelfLifeDays);
        const initialQty = b.receivedQty ?? b.qty;
        const remainingQty = b.qty;
        const batchId = randomUUID();
        const batchMeta = {
          receiptStage: stage,
          recordType: b.recordType || 'inbound_batch_history',
          productId: b.productId,
          name: b.name || b.productId,
          unit: b.unit || '',
          shelfLifeDays,
          orderId: b.orderId || null,
          simulated: b.simulated !== false,
        };

        tx.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, status, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
          [batchId, orgId, store.id, b.productId, b.batchNo, sourceType, sourceId, initialQty, remainingQty, producedDate, expiryDate, JSON.stringify(batchMeta), receivedAt, receivedAt]
        );
        tx.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after,
            source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?)`,
          [randomUUID(), batchId, store.id, b.productId, initialQty, initialQty, sourceType, sourceId, receivedAt]
        );
        if (b.orderId) {
          const bk = `${sourceId}|${stage}|${b.productId}`;
          importedPoBatchQtyByKey.set(bk, (importedPoBatchQtyByKey.get(bk) || 0) + initialQty);
        }
        importedInvBatchesCount += 1;
      }

      // Inventory movements
      for (const m of inv.movements || []) {
        const movAt = toIsoTimestamp(m.at, nowIsoStr);
        const movDate = bizDate(new Date(movAt));
        let movementType;
        let ingredientId;
        let qtyDelta;
        let sourceType;
        let sourceId;
        let noteObj;

        if (m.kind === 'retail_debit') {
          movementType = 'order_deduct';
          ingredientId = 'rice-pho';
          qtyDelta = m.grams;
          sourceType = 'order';
          sourceId = m.orderId;
          noteObj = { orderId: m.orderId, number: m.number || '' };
        } else if (m.kind === 'recipe_debit') {
          movementType = 'order_deduct';
          ingredientId = m.ingredientId;
          qtyDelta = m.qty;
          sourceType = 'order';
          sourceId = m.orderId;
          noteObj = { orderId: m.orderId, number: m.number || '' };
        } else if (m.kind === 'retail_refund') {
          movementType = 'order_refund_return';
          ingredientId = 'rice-pho';
          qtyDelta = m.grams;
          sourceType = 'refund';
          sourceId = refundIdByOrderId.get(m.orderId);
          noteObj = { orderId: m.orderId, number: m.number || '' };
        } else if (m.kind === 'recipe_refund') {
          movementType = 'order_refund_return';
          ingredientId = m.ingredientId;
          qtyDelta = m.qty;
          sourceType = 'refund';
          sourceId = refundIdByOrderId.get(m.orderId);
          noteObj = { orderId: m.orderId, number: m.number || '' };
        } else if (m.kind === 'supply_receipt' || m.kind === 'supply_reship_receipt') {
          const isReship = m.kind === 'supply_reship_receipt';
          const stage = isReship ? 'reship' : 'initial';
          movementType = isReship ? 'reship_receipt' : 'purchase_receipt';
          ingredientId = m.productId;
          sourceType = isReship ? 'reship_receipt' : 'purchase_receipt';
          sourceId = isReship ? reshipReceiptIdByPoId.get(m.orderId) : initialReceiptIdByPoId.get(m.orderId);
          if (!sourceId) {
            throw new JsonImportError(
              `采购入库流水(${m.kind})关联采购单(${m.orderId})缺少 ${stage} 阶段签收单，拒绝导入`,
              { code: 'ERR_IMPORT_RECEIPT_BATCH_MISMATCH' }
            );
          }
          if (ingredientId === 'rice-pho') {
            const expectedGrams = Number.isSafeInteger(m.qty) ? m.qty * caseGrams : NaN;
            if (!Number.isSafeInteger(m.qty) || m.qty <= 0 || !Number.isSafeInteger(expectedGrams) || !Number.isSafeInteger(m.grams) || m.grams !== expectedGrams) {
              throw new JsonImportError(
                `河粉入库流水箱数与克数换算不一致（qty=${m.qty}, grams=${m.grams}, caseGrams=${caseGrams}），拒绝导入`,
                { code: 'ERR_IMPORT_RECEIPT_BATCH_MISMATCH' }
              );
            }
            qtyDelta = m.grams;
          } else {
            if (!Number.isSafeInteger(m.qty) || m.qty <= 0 || (m.grams !== undefined && m.grams !== 0)) {
              throw new JsonImportError(
                `非河粉物料(${ingredientId})入库流水数量或克数异常（qty=${m.qty}, grams=${m.grams}），拒绝导入`,
                { code: 'ERR_IMPORT_RECEIPT_BATCH_MISMATCH' }
              );
            }
            qtyDelta = m.qty;
          }
          const mk = `${sourceId}|${stage}|${ingredientId}`;
          importedPoMovDeltaByKey.set(mk, (importedPoMovDeltaByKey.get(mk) || 0) + qtyDelta);
          noteObj = { orderId: m.orderId, number: m.number || '', productId: m.productId, qty: m.qty, grams: m.grams ?? 0 };
        } else {
          continue;
        }

        if (!sourceId || !Number.isSafeInteger(qtyDelta) || qtyDelta === 0) continue;
        const bal = tx.get(
          'SELECT on_hand_qty FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
          [store.id, ingredientId]
        );
        const balanceAfter = bal ? bal.on_hand_qty : 0;

        tx.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, note, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          [randomUUID(), orgId, store.id, ingredientId, movementType, qtyDelta, balanceAfter, sourceType, sourceId, movDate, JSON.stringify(noteObj), movAt]
        );
      }

      // Defensive cross-check inside transaction: receipt_items vs imported batches vs imported movements
      const storeReceiptLines = tx.all(
        `SELECT pr.id AS receipt_id, pr.stage, pi.supply_code AS product_id, ri.received_qty
           FROM purchase_receipts pr
           JOIN receipt_items ri ON ri.receipt_id = pr.id
           JOIN purchase_items pi ON pi.id = ri.purchase_item_id
          WHERE pr.store_id = ?`,
        [store.id]
      );
      const expectedReceiptByKey = new Map();
      for (const rl of storeReceiptLines) {
        expectedReceiptByKey.set(`${rl.receipt_id}|${rl.stage}|${rl.product_id}`, Number(rl.received_qty));
      }
      for (const key of new Set([...expectedReceiptByKey.keys(), ...importedPoBatchQtyByKey.keys(), ...importedPoMovDeltaByKey.keys()])) {
        const [, stage, productId] = key.split('|');
        const expQty = expectedReceiptByKey.get(key) ?? 0;
        const actBatchQty = importedPoBatchQtyByKey.get(key) ?? 0;
        const actMovDelta = importedPoMovDeltaByKey.get(key) ?? 0;
        const expMovDelta = productId === 'rice-pho' ? expQty * caseGrams : expQty;
        if (!Number.isSafeInteger(expMovDelta) || actBatchQty !== expQty || actMovDelta !== expMovDelta) {
          throw new JsonImportError(
            `门店 ${store.id} ${stage} 阶段物料 ${productId} 签收数量(${expQty})与入库批次(${actBatchQty})/库存流水(${actMovDelta} vs 期望 ${expMovDelta})不一致，已回滚导入`,
            { code: 'ERR_IMPORT_RECEIPT_BATCH_MISMATCH' }
          );
        }
      }
    }

    if (_injectFaultAfterStep === 'inventory') {
      throw new Error('INJECTED_FAULT_AFTER_INVENTORY');
    }

    const importedCounts = {
      stores: (catalog.stores || []).length,
      orders: (jsonState.orders || []).length,
      orderItems: importedOrderItemsCount,
      retailLedger: (jsonState.ledger || []).length,
      settlementBatches: (jsonState.batches || []).length,
      settlementItems: importedSettlementItemsCount,
      procurement: (jsonState.procurement || []).length,
      purchaseItems: importedPoItemsCount,
      discrepancies: importedDiscrepanciesCount,
      inventoryBatches: importedInvBatchesCount,
      reservations: importedReservationsCount,
      walletEntries: importedWalletEntriesCount,
    };

    // 9) Update organization metadata:
    //    - seededDemoData = true (prevents duplicate demo seeding on first SQLite server start)
    //    - storageId & boundSqlitePath establish authentic project storage identity
    //    - cutoverLocked inherits prior cutover protection (NEVER resets true -> false on danger re-import)
    //    - businessWriteCount stays 0 (preserves Batch C rollback window before cutover; after danger re-import cutoverLocked remains true)
    //    - importedFromJson records sourceSha256 for idempotent re-import detection
    const orgMetaPatch = {
      seededDemoData: true,
      storageId: storageId || randomUUID(),
      boundSqlitePath: targetDbPath || null,
      ...(boundJsonPath ? { boundJsonPath } : {}),
      cutoverLocked: Boolean(cutoverLocked),
      ...(normalizeRecoveryEpoch(recoveryEpoch)
        ? {
            recoveryEpoch: normalizeRecoveryEpoch(recoveryEpoch),
            recoveryEpochSeq: Number.isSafeInteger(recoveryEpochSeq) && recoveryEpochSeq >= 0
              ? recoveryEpochSeq
              : parseRecoveryEpochSeq(recoveryEpoch),
          }
        : {}),
      businessWriteCount: 0,
      lastBusinessWriteAt: null,
      lastBusinessWriteAction: null,
      lastBusinessWriteId: null,
      importedFromJson: {
        schema: jsonState.schema,
        sourceSha256,
        sourcePath,
        importedAt: nowIsoStr,
        counts: importedCounts,
      },
      ...(recoveryRecord ? { lastRecovery: recoveryRecord } : {}),
      ...(Array.isArray(recoveryHistory) && recoveryHistory.length > 0
        ? { recoveryHistory: recoveryHistory.slice(-20) }
        : {}),
    };
    catRepo.updateOrganizationMetadata(orgId, orgMetaPatch, clock);

    // 10) Record single transactional audit log entry
    auditRepo.appendAuditLog(
      {
        organizationId: orgId,
        storeId: null,
        actorLabel: 'system/db-import-json',
        action: 'db.import.json',
        targetType: 'organization',
        targetId: orgId,
        outcome: 'success',
        detail: {
          schema: jsonState.schema,
          sourceSha256,
          counts: importedCounts,
          cutoverLocked: Boolean(cutoverLocked),
          ...(normalizeRecoveryEpoch(recoveryEpoch)
            ? { recoveryEpoch: normalizeRecoveryEpoch(recoveryEpoch), recoveryEpochSeq }
            : {}),
          ...(recoveryRecord ? { recovery: recoveryRecord } : {}),
        },
      },
      clock
    );

    if (_injectFaultAfterStep === 'reconcile_drift') {
      tx.run(
        `UPDATE inventory_balances
            SET on_hand_qty = on_hand_qty + 1,
                available_qty = available_qty + 1
          WHERE store_id = (SELECT id FROM stores ORDER BY id ASC LIMIT 1)
            AND ingredient_id = 'rice-pho'`
      );
    }
    if (_injectFaultAfterStep === 'reconcile_reservation_expiry_drift') {
      const activeRow = tx.get(
        "SELECT id, expires_at FROM inventory_reservations WHERE status = 'active' ORDER BY order_id ASC, ingredient_id ASC LIMIT 1"
      );
      if (activeRow) {
        const shiftedIso = new Date(Date.parse(activeRow.expires_at) + 60_000).toISOString();
        tx.run('UPDATE inventory_reservations SET expires_at = ? WHERE id = ?', [shiftedIso, activeRow.id]);
      }
    }

    // 11) Mandatory pre-commit reconciliation inside transaction:
    //     any mismatch rolls back ALL business rows, importedFromJson fingerprint, and success audit log!
    const reconciliation = reconcileJsonAndSqlite(jsonState, tx, {
      catalog,
      now: clock,
      orgId,
    });
    if (!reconciliation.ok) {
      throw new JsonImportError(
        `提交前强制勾稽核验未通过（差异数=${reconciliation.diffCount}），已整体回滚事务且原目标库保持未动`,
        {
          code: 'ERR_POST_IMPORT_RECONCILE_FAILED',
          details: { reconciliation },
        }
      );
    }

    return { importedCounts, reconciliation };
  });
}

/**
 * 将 JSON 状态（schema=1）安全导入 SQLite：
 * - 正式导入强制开启全项勾稽验收，禁止关闭 verify 跳过验收；
 * - 正式导入先获取目标库目录与源 JSON 目录（及关联清单目录）排他锁，获锁后再读取源快照与重读目标状态决定导入模式；
 * - 导入前完整校验源快照摘要（内嵌 SHA-256 / 期望摘要）、切流状态、schema 版本、state-validate 与全类异常（含采购签收/批次/流水数量勾稽），发现异常拒绝导入绝不自动修正；
 * - 所有写入模式（新建库、预初始化空库、非空库强制覆盖、危险覆盖）均在同目录临时库内单事务构建并完成提交前强制勾稽，校验源快照未漂移后原子替换目标库；任何失败均不残留业务数据、成功指纹或成功审计；
 * - 目标库已切流（cutoverLocked / businessWriteCount > 0）时默认拒绝，危险重导仍保留 cutoverLocked=true（绝不自动解除切流保护或重开 JSON 写入），同步更新 JSON/SQLite 双清单并留存恢复前指纹、恢复记录与审计。
 */
export function importJsonToSqlite({
  source,
  dbPath,
  dryRun = false,
  force = false,
  allowOverwriteBusinessData = false,
  backupDir,
  verify = true,
  expectedSourceSha256 = null,
  catalog,
  now = new Date(),
  orgId = DEFAULT_ORG_ID,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  isAlive = isProcessAlive,
  onLockAcquired = null,
  env = process.env,
  _injectFaultAfterStep = null,
  _beforeAtomicReplace = null,
  _beforeManifestWrite = null,
} = {}) {
  const clock = now instanceof Date ? now : new Date(now);
  const resolvedSourcePath = resolve(source || env.DEMO_DB_PATH || DEFAULT_JSON_SOURCE_PATH);
  const resolvedDbPath = resolveDatabasePath(dbPath, env);
  if (resolvedDbPath === ':memory:') {
    throw new JsonImportError('导入目标不支持 :memory:，请指定 SQLite 文件路径', {
      code: 'ERR_IMPORT_MEMORY_NOT_SUPPORTED',
    });
  }
  if (!dryRun && !verify) {
    throw new JsonImportError(
      '正式导入强制执行提交前完整勾稽验收，禁止通过 verify=false 或 --no-verify 跳过验收',
      { code: 'ERR_IMPORT_VERIFY_MANDATORY' }
    );
  }
  const activeCatalog = resolveCatalog(catalog, env);

  if (!existsSync(resolvedSourcePath)) {
    throw new JsonImportError(`源 JSON 文件不存在: ${resolvedSourcePath}`, {
      code: 'ERR_SOURCE_NOT_FOUND',
      details: { sourcePath: resolvedSourcePath },
    });
  }

  const resolveModeAndAudit = (sourceSnap, targetInfo, warnings) => {
    // Verify embedded SHA-256 (for sealed backup snapshots) & optional expectedSourceSha256
    if (sourceSnap.embeddedSha256 && sourceSnap.embeddedSha256 !== sourceSnap.sha256) {
      throw new JsonImportError(
        `源 JSON 封存快照 SHA-256 校验失败（期望 ${sourceSnap.embeddedSha256}，实际 ${sourceSnap.sha256}），拒绝导入`,
        { code: 'ERR_SOURCE_SHA256_MISMATCH', details: { expected: sourceSnap.embeddedSha256, actual: sourceSnap.sha256 } }
      );
    }
    if (
      expectedSourceSha256 !== null &&
      expectedSourceSha256 !== undefined &&
      String(expectedSourceSha256).trim().toLowerCase() !== sourceSnap.sha256
    ) {
      throw new JsonImportError(
        `源 JSON SHA-256 与预期摘要不一致（期望 ${expectedSourceSha256}，实际 ${sourceSnap.sha256}），拒绝导入`,
        { code: 'ERR_SOURCE_SHA256_MISMATCH', details: { expected: expectedSourceSha256, actual: sourceSnap.sha256 } }
      );
    }

    // Check source directory manifest cutover status (detect importing a JSON already cutover to a DIFFERENT SQLite DB)
    const sourceManifestPath = deriveStorageStatePath(resolvedSourcePath);
    const sourceManifest = sourceManifestPath && existsSync(sourceManifestPath)
      ? readStorageManifest(sourceManifestPath)
      : null;
    if (
      sourceManifest &&
      sourceManifest.jsonPath === resolvedSourcePath &&
      sourceManifest.cutoverLocked &&
      sourceManifest.sqlitePath &&
      sourceManifest.sqlitePath !== resolvedDbPath &&
      !sourceSnap.embeddedSha256 &&
      !(force && allowOverwriteBusinessData)
    ) {
      throw new JsonImportError(
        `源 JSON 文件 ${resolvedSourcePath} 所在环境已正式切流至另一 SQLite 数据库（${sourceManifest.sqlitePath}，cutoverLocked=true），禁止将已停写源 JSON 直接导入异库 ${resolvedDbPath}；请使用带 SHA-256 的封存快照或明确核对目标路径`,
        {
          code: 'ERR_SOURCE_CUTOVER_LOCKED',
          details: { sourcePath: resolvedSourcePath, boundSqlitePath: sourceManifest.sqlitePath, targetDbPath: resolvedDbPath },
        }
      );
    }

    // Audit source JSON (strictly read-only, zero auto-fix)
    const auditReport = auditJsonSourceState(sourceSnap.rawBuf, { catalog: activeCatalog, now: clock, env });
    if (!auditReport.ok) {
      throw new JsonImportError(
        `源 JSON 存在 ${auditReport.anomalyCount} 项异常，已拒绝导入（禁止自动修正/补造数据，请人工确认后处理）`,
        {
          code: 'ERR_SOURCE_ANOMALIES',
          details: {
            sourcePath: resolvedSourcePath,
            audit: auditReport,
          },
        }
      );
    }
    const jsonState = auditReport.parsed;
    if (jsonState.reversals !== undefined && (!Array.isArray(jsonState.reversals) || jsonState.reversals.length > 0)) {
      throw new JsonImportError('JSON导入源不能承载SQLite正式模拟冲正子账，请使用受控SQLite备份恢复',{code:'ERR_JSON_IMPORT_REVERSALS_FORBIDDEN'});
    }
    if ((targetInfo.counts?.settlementReversals||0)>0) {
      throw new JsonImportError('目标SQLite已有不可变冲正子账，禁止JSON覆盖（含危险强制导入）；请使用受控SQLite备份恢复',{code:'ERR_JSON_IMPORT_REVERSALS_FORBIDDEN'});
    }
    const sourceSha256 = auditReport.sourceSha256;

    let mode = 'fresh';
    if (targetInfo.businessWriteCount > 0 || targetInfo.cutoverLocked) {
      if (force && allowOverwriteBusinessData) {
        mode = 'danger_overwrite_business';
        warnings.push(
          `[DANGER WARNING] 目标数据库 ${resolvedDbPath} 已存在 ${targetInfo.businessWriteCount} 次业务写入（cutoverLocked=${targetInfo.cutoverLocked}），已因显式危险开关 (--force --allow-overwrite-business-data) 强制覆盖！执行前将自动生成 pre-import 热备快照，且切流保护（cutoverLocked=true）将继续保持生效。`
        );
      } else {
        throw new JsonImportError(
          `目标数据库 ${resolvedDbPath} 已存在业务写入或已锁定切流（businessWriteCount=${targetInfo.businessWriteCount}, cutoverLocked=${targetInfo.cutoverLocked}），坚决拒绝覆盖！` +
            ' 如确需销毁已有业务数据并强制重建，请先手动备份确认，再同时显式传入 --force --allow-overwrite-business-data。',
          {
            code: 'ERR_TARGET_HAS_BUSINESS_WRITES',
            details: { dbPath: resolvedDbPath, target: targetInfo },
          }
        );
      }
    } else if (targetInfo.hasData) {
      const sameSource =
        targetInfo.importedFromJson &&
        targetInfo.importedFromJson.sourceSha256 === sourceSha256;
      if (sameSource && !force) {
        mode = 'idempotent_skip';
      } else if (force) {
        mode = 'force_overwrite';
        warnings.push(
          `[WARNING] 目标数据库 ${resolvedDbPath} 已包含非空数据（businessWriteCount=0），将因 --force 先生成 pre-import 热备快照后重建并导入。`
        );
      } else {
        throw new JsonImportError(
          `目标数据库 ${resolvedDbPath} 已包含既有数据（orders=${targetInfo.counts.orders}, procurement=${targetInfo.counts.procurement}, seededDemoData=${targetInfo.seededDemoData}），默认拒绝覆盖！` +
            ' 请指定全新数据库路径，或在确认无业务写入后传入 --force 重建导入。',
          {
            code: 'ERR_TARGET_NOT_EMPTY',
            details: { dbPath: resolvedDbPath, target: targetInfo },
          }
        );
      }
    }

    const plannedCounts = {
      stores: (activeCatalog.stores || []).length,
      orders: (jsonState.orders || []).length,
      orderItems: (jsonState.orders || []).reduce((a, o) => a + (o.items?.length || 0), 0),
      retailLedger: (jsonState.ledger || []).length,
      settlementBatches: (jsonState.batches || []).length,
      settlementItems: (jsonState.batches || []).reduce((a, b) => a + (b.entries?.length || 0), 0),
      procurement: (jsonState.procurement || []).length,
      purchaseItems: (jsonState.procurement || []).reduce((a, p) => a + (p.items?.length || 0), 0),
      inventoryBatches: Object.values(jsonState.inventory || {}).reduce((a, inv) => a + (inv?.batches?.length || 0), 0),
      walletEntries: Object.values(jsonState.supply?.wallets || {}).reduce((a, w) => a + (w?.entries?.length || 0), 0),
    };

    return { jsonState, sourceSha256, mode, plannedCounts };
  };

  // Dry-run: read-only preview without acquiring locks or creating/modifying target SQLite
  if (dryRun) {
    const warnings = [];
    const sourceSnap = captureSourceSnapshot(resolvedSourcePath);
    const targetInfo = inspectImportTarget(resolvedDbPath, { orgId, sourcePath: resolvedSourcePath });
    const { jsonState, sourceSha256, mode, plannedCounts } = resolveModeAndAudit(sourceSnap, targetInfo, warnings);
    const sourceSummary = summarizeDomainState(jsonState, { catalog: activeCatalog, now: clock });
    let existingReconciliation = null;
    if (mode === 'idempotent_skip' && verify) {
      existingReconciliation = reconcileJsonAndSqlite(jsonState, resolvedDbPath, {
        catalog: activeCatalog,
        now: clock,
        orgId,
      });
    }
    return {
      ok: true,
      dryRun: true,
      action: mode === 'idempotent_skip' ? 'would_skip_idempotent' : `would_${mode}`,
      imported: false,
      sourcePath: resolvedSourcePath,
      dbPath: resolvedDbPath,
      schema: jsonState.schema,
      sourceSha256,
      target: targetInfo,
      plannedCounts,
      sourceSummary,
      warnings,
      anomalies: [],
      reconciliation: existingReconciliation,
      checkedAt: clock.toISOString(),
    };
  }

  // Formal import: acquire exclusive server.lock on target DB dir AND source JSON dir FIRST (lexicographical order)!
  const lockHandles = new Map();
  const acquireImportLock = (filePath, { optionalIfReadOnlySealed = false } = {}) => {
    if (!filePath || filePath === ':memory:') return null;
    const lp = deriveServerLockPath(filePath);
    if (lockHandles.has(lp)) return lockHandles.get(lp);
    try {
      const handle = acquireExclusiveLock(lp, {
        owner: 'db-import-json',
        meta: { dbPath: resolvedDbPath, sourcePath: resolvedSourcePath },
        now: () => clock,
        isAlive,
        timeoutMs: 0,
        onConflictMessage: existing =>
          `检测到服务或其他任务正在使用数据目录（锁文件 ${lp}，PID=${existing.pid}，owner=${existing.owner || 'unknown'}），请先停止服务后再执行导入！`,
      });
      lockHandles.set(lp, handle);
      return handle;
    } catch (err) {
      if (optionalIfReadOnlySealed && ['EACCES', 'EROFS', 'EPERM'].includes(err?.code)) {
        return null;
      }
      throw err;
    }
  };

  const targetLockPath = deriveServerLockPath(resolvedDbPath);
  const sourceLockPath = deriveServerLockPath(resolvedSourcePath);
  const sourceIsSealed = Boolean(extractJsonSnapshotSha256(resolvedSourcePath));
  const initialLockEntries = new Map();
  initialLockEntries.set(targetLockPath, { path: resolvedDbPath, optionalIfReadOnlySealed: false });
  if (!initialLockEntries.has(sourceLockPath)) {
    initialLockEntries.set(sourceLockPath, { path: resolvedSourcePath, optionalIfReadOnlySealed: sourceIsSealed });
  }

  try {
    for (const lp of [...initialLockEntries.keys()].sort()) {
      const entry = initialLockEntries.get(lp);
      acquireImportLock(entry.path, { optionalIfReadOnlySealed: entry.optionalIfReadOnlySealed });
    }

    if (typeof onLockAcquired === 'function') {
      onLockAcquired({
        lockPaths: [...lockHandles.keys()],
        dbPath: resolvedDbPath,
        sourcePath: resolvedSourcePath,
      });
    }

    // Re-read source snapshot & target DB state STRICTLY AFTER acquiring exclusive locks!
    const warnings = [];
    const sourceSnap = captureSourceSnapshot(resolvedSourcePath);
    let targetInfo = inspectImportTarget(resolvedDbPath, { orgId, sourcePath: resolvedSourcePath });

    // If target manifest / DB references a JSON manifest in a third directory, acquire its lock too & re-read target state!
    const linkedJsonPath = targetInfo.boundJsonPath || targetInfo.manifest?.jsonPath || null;
    if (linkedJsonPath) {
      const linkedLockPath = deriveServerLockPath(linkedJsonPath);
      if (!lockHandles.has(linkedLockPath)) {
        acquireImportLock(linkedJsonPath);
        targetInfo = inspectImportTarget(resolvedDbPath, { orgId, sourcePath: resolvedSourcePath });
      }
    }

    const { jsonState, sourceSha256, mode, plannedCounts } = resolveModeAndAudit(sourceSnap, targetInfo, warnings);

    // 4a) Idempotent skip: verify existing DB still matches source 100%, never duplicate rows
    if (mode === 'idempotent_skip') {
      const reconciliation = reconcileJsonAndSqlite(jsonState, resolvedDbPath, {
        catalog: activeCatalog,
        now: clock,
        orgId,
      });
      if (!reconciliation.ok) {
        throw new JsonImportError(
          '目标库记录的导入指纹与当前源一致，但当前库内数据勾稽存在漂移，已拒绝静默跳过；请人工核查或指定新库路径。',
          {
            code: 'ERR_IDEMPOTENT_STATE_DRIFT',
            details: { reconciliation },
          }
        );
      }
      return {
        ok: true,
        dryRun: false,
        action: 'skipped_idempotent',
        imported: false,
        sourcePath: resolvedSourcePath,
        dbPath: resolvedDbPath,
        schema: jsonState.schema,
        sourceSha256,
        importedCounts: targetInfo.importedFromJson?.counts || plannedCounts,
        warnings,
        preImportBackupPath: null,
        reconciliation,
        importedAt: clock.toISOString(),
      };
    }

    // 4b) ALL real write modes (fresh / force_overwrite / danger_overwrite_business):
    //     1) If overwriting an existing non-empty DB, take pre-import WAL hot backup first
    //     2) Build into sibling staging file in a single transaction with MANDATORY pre-commit reconciliation
    //     3) Checkpoint & fsync staging file
    //     4) Verify source file identity & SHA-256 unchanged during import
    //     5) Atomically rename staging over target DB (original DB / pre-init empty DB / non-existent path completely untouched on ANY error!)
    let preImportBackupPath = null;
    if (mode !== 'fresh' && existsSync(resolvedDbPath) && statSync(resolvedDbPath).size > 0) {
      const resolvedBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
      const bak = runSqliteBackup({
        source: resolvedDbPath,
        backupDir: resolvedBackupDir,
        prefix: 'pre-import',
        rotate: false,
        busyTimeoutMs,
        orgId,
        isAlive,
        now: clock,
        env,
      });
      preImportBackupPath = bak.backupPath;
    }

    const wasCutoverLocked = Boolean(
      mode === 'danger_overwrite_business' || targetInfo.cutoverLocked || targetInfo.businessWriteCount > 0
    );
    const effectiveStorageId = targetInfo.storageId || randomUUID();
    const effectiveBoundJsonPath = targetInfo.boundJsonPath || null;

    let previousFingerprint = null;
    let recoveryRecord = null;
    let nextRecoveryHistory = targetInfo.recoveryHistory || [];
    let effectiveRecoveryEpoch;
    let effectiveRecoveryEpochSeq;

    if (wasCutoverLocked) {
      const nextEpoch = createNextRecoveryEpoch([
        targetInfo.recoveryEpochSeq || 0,
        targetInfo.recoveryEpoch || null,
        targetInfo.manifest?.recoveryEpochSeq || 0,
        targetInfo.manifest?.recoveryEpoch || null,
        targetInfo.jsonManifest?.recoveryEpochSeq || 0,
        targetInfo.jsonManifest?.recoveryEpoch || null,
        ...nextRecoveryHistory.flatMap(r => [r?.recoveryEpochSeq || 0, r?.recoveryEpoch || null]),
      ]);
      effectiveRecoveryEpoch = nextEpoch.recoveryEpoch;
      effectiveRecoveryEpochSeq = nextEpoch.recoveryEpochSeq;

      previousFingerprint = {
        storageId: targetInfo.storageId || null,
        recoveryEpoch: targetInfo.recoveryEpoch || targetInfo.manifest?.recoveryEpoch || targetInfo.jsonManifest?.recoveryEpoch || null,
        recoveryEpochSeq: targetInfo.recoveryEpochSeq || 0,
        businessWriteCount: targetInfo.businessWriteCount || 0,
        cutoverLocked: true,
        lastBusinessWriteAt: targetInfo.lastBusinessWriteAt || null,
        lastBusinessWriteAction: targetInfo.lastBusinessWriteAction || null,
        lastBusinessWriteId: targetInfo.lastBusinessWriteId || null,
        schemaVersion: targetInfo.schemaVersion || targetInfo.manifest?.schemaVersion || targetInfo.jsonManifest?.schemaVersion || null,
        preImportBackupPath,
      };
      recoveryRecord = {
        recoveryId: randomUUID(),
        type: 'danger_import_overwrite',
        at: clock.toISOString(),
        sourcePath: resolvedSourcePath,
        sourceSha256,
        preImportBackupPath,
        recoveryEpoch: effectiveRecoveryEpoch,
        recoveryEpochSeq: effectiveRecoveryEpochSeq,
        previousFingerprint,
        restoredFingerprint: {
          storageId: effectiveStorageId,
          recoveryEpoch: effectiveRecoveryEpoch,
          recoveryEpochSeq: effectiveRecoveryEpochSeq,
          businessWriteCount: 0,
          lastBusinessWriteAt: null,
          lastBusinessWriteAction: null,
          lastBusinessWriteId: null,
          schemaVersion: null,
        },
        cutoverLockedAfter: true,
      };
      nextRecoveryHistory = [...nextRecoveryHistory, recoveryRecord].slice(-20);
    } else {
      effectiveRecoveryEpoch = targetInfo.recoveryEpoch || createInitialRecoveryEpoch();
      effectiveRecoveryEpochSeq = targetInfo.recoveryEpoch ? (targetInfo.recoveryEpochSeq || 0) : 0;
    }

    mkdirSync(dirname(resolvedDbPath), { recursive: true });
    const stagingPath = `${resolvedDbPath}.import.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let importedCounts;
    let migrationResult;
    let reconciliation;

    const stagingDb = openDatabase({ path: stagingPath, busyTimeoutMs, env });
    try {
      migrationResult = runMigrations(stagingDb, { now: () => clock });
      if (recoveryRecord) {
        recoveryRecord.restoredFingerprint.schemaVersion = migrationResult.currentVersion;
      }
      const txResult = executeImportInSingleTransaction(stagingDb, jsonState, {
        catalog: activeCatalog,
        now: clock,
        orgId,
        sourcePath: resolvedSourcePath,
        sourceSha256,
        targetDbPath: resolvedDbPath,
        storageId: effectiveStorageId,
        boundJsonPath: effectiveBoundJsonPath,
        cutoverLocked: wasCutoverLocked,
        recoveryEpoch: effectiveRecoveryEpoch,
        recoveryEpochSeq: effectiveRecoveryEpochSeq,
        recoveryRecord,
        recoveryHistory: nextRecoveryHistory,
        _injectFaultAfterStep,
      });
      importedCounts = txResult.importedCounts;
      reconciliation = txResult.reconciliation;

      stagingDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      stagingDb.close();
    } catch (err) {
      try { stagingDb.close(); } catch { /* ignore */ }
      removeDbAndSidecars(stagingPath);
      throw err;
    }

    try {
      removeSidecarsOnly(stagingPath);
      tryChmod(stagingPath, 0o600);
      fsyncPathChecked(stagingPath, { isDirectory: false });

      if (typeof _beforeAtomicReplace === 'function') {
        _beforeAtomicReplace({ sourcePath: resolvedSourcePath, dbPath: resolvedDbPath, stagingPath });
      }

      // Verify source file identity & SHA-256 have NOT changed during import before replacing target DB
      const sourceAfter = captureSourceSnapshot(resolvedSourcePath);
      if (
        sourceAfter.dev !== sourceSnap.dev ||
        sourceAfter.ino !== sourceSnap.ino ||
        sourceAfter.size !== sourceSnap.size ||
        sourceAfter.sha256 !== sourceSnap.sha256
      ) {
        throw new JsonImportError(
          `源 JSON 文件 ${resolvedSourcePath} 在导入期间被修改或替换（摘要 ${sourceSnap.sha256} -> ${sourceAfter.sha256}），已中止原子替换且原目标库未动`,
          {
            code: 'ERR_SOURCE_MODIFIED_DURING_IMPORT',
            details: { sourcePath: resolvedSourcePath, beforeSha256: sourceSnap.sha256, afterSha256: sourceAfter.sha256 },
          }
        );
      }

      removeSidecarsOnly(resolvedDbPath);
      renameSync(stagingPath, resolvedDbPath);
      tryChmod(resolvedDbPath, 0o600);
      fsyncPathChecked(dirname(resolvedDbPath), { isDirectory: true });
    } catch (err) {
      removeDbAndSidecars(stagingPath);
      throw err;
    }

    // If danger-overwriting a cutover-locked DB, archive & sync BOTH SQLite & JSON manifests while KEEPING cutoverLocked=true!
    const syncedManifestPaths = [];
    if (wasCutoverLocked) {
      const manifestItems = [];
      const seenManifestPaths = new Set();
      const pushManifestItem = (mPath, mObj) => {
        if (!mPath || seenManifestPaths.has(mPath)) return;
        seenManifestPaths.add(mPath);
        manifestItems.push({ path: mPath, manifest: mObj || null });
      };
      if (targetInfo.manifestPath && targetInfo.manifest) {
        pushManifestItem(targetInfo.manifestPath, targetInfo.manifest);
      }
      if (
        targetInfo.jsonManifestPath &&
        targetInfo.jsonManifest &&
        targetInfo.jsonManifestPath !== targetInfo.manifestPath
      ) {
        pushManifestItem(targetInfo.jsonManifestPath, targetInfo.jsonManifest);
      }
      if (manifestItems.length > 0) {
        const baseManifest = manifestItems[0].manifest;
        const derivedSqlManifestPath = deriveStorageStatePath(resolvedDbPath);
        if (derivedSqlManifestPath && !seenManifestPaths.has(derivedSqlManifestPath) && !existsSync(derivedSqlManifestPath)) {
          pushManifestItem(derivedSqlManifestPath, null);
        }
        const effectiveJsonForManifest = effectiveBoundJsonPath || baseManifest.jsonPath || null;
        const derivedJsonManifestPath = effectiveJsonForManifest ? deriveStorageStatePath(effectiveJsonForManifest) : null;
        if (derivedJsonManifestPath && !seenManifestPaths.has(derivedJsonManifestPath) && !existsSync(derivedJsonManifestPath)) {
          pushManifestItem(derivedJsonManifestPath, null);
        }
        const archiveStamp = clock.getTime();
        const nextManifestPayload = {
          ...baseManifest,
          storageId: effectiveStorageId,
          jsonPath: effectiveJsonForManifest,
          sqlitePath: resolvedDbPath,
          cutoverLocked: true,
          businessWriteCount: 0,
          lastBusinessWriteAt: null,
          lastBusinessWriteAction: null,
          lastBusinessWriteId: null,
          schemaVersion: migrationResult.currentVersion,
          recoveryEpoch: effectiveRecoveryEpoch,
          recoveryEpochSeq: effectiveRecoveryEpochSeq,
          lastRecovery: recoveryRecord,
          recoveryHistory: nextRecoveryHistory,
          updatedAt: clock.toISOString(),
        };
        for (let idx = 0; idx < manifestItems.length; idx++) {
          const item = manifestItems[idx];
          try {
            if (typeof _beforeManifestWrite === 'function') {
              _beforeManifestWrite({
                index: idx,
                total: manifestItems.length,
                manifestPath: item.path,
                syncedManifestPaths: [...syncedManifestPaths],
                recoveryEpoch: effectiveRecoveryEpoch,
              });
            }
            if (existsSync(item.path)) {
              const archivePath = `${item.path}.pre-import-${archiveStamp}.bak`;
              writeFileSync(archivePath, readFileSync(item.path), { mode: 0o600 });
              warnings.push(
                `[DANGER WARNING] 已归档原切流状态清单至 ${archivePath}，并同步更新 ${item.path}（recoveryEpoch=${effectiveRecoveryEpoch}，businessWriteCount=0，保持 cutoverLocked=true，JSON 写入仍禁止）。`
              );
            } else {
              warnings.push(
                `[DANGER WARNING] 已补写同步切流状态清单 ${item.path}（recoveryEpoch=${effectiveRecoveryEpoch}，businessWriteCount=0，保持 cutoverLocked=true，JSON 写入仍禁止）。`
              );
            }
            writeStorageManifest(item.path, nextManifestPayload);
            syncedManifestPaths.push(item.path);
          } catch (manifestErr) {
            const remainingManifestPaths = manifestItems.slice(idx).map(x => x.path);
            throw new JsonImportError(
              `危险重导已将 SQLite 替换为新世代（recoveryEpoch=${effectiveRecoveryEpoch}），但同步切流状态清单 ${item.path} 失败：${manifestErr?.message || manifestErr}。` +
                '当前处于可识别的安全阻塞态（服务将因世代分叉拒绝启动，JSON 写入仍禁止）；请排查原因后重新执行危险重导或从 preImportBackupPath 执行带 --sync-manifest 的恢复。',
              {
                code: 'ERR_RECOVERY_MANIFEST_SYNC_FAILED',
                details: {
                  dbPath: resolvedDbPath,
                  preImportBackupPath,
                  recoveryEpoch: effectiveRecoveryEpoch,
                  recoveryEpochSeq: effectiveRecoveryEpochSeq,
                  cutoverLocked: true,
                  syncedManifestPaths: [...syncedManifestPaths],
                  failedManifestPath: item.path,
                  remainingManifestPaths,
                },
              }
            );
          }
        }
      }
    }

    // Re-verify gate cleanly
    inspectRollbackGate(resolvedDbPath, { orgId });

    const action =
      mode === 'fresh'
        ? 'imported'
        : (mode === 'danger_overwrite_business' ? 'overwritten_business_data' : 'overwritten_force');

    return {
      ok: true,
      dryRun: false,
      action,
      imported: true,
      sourcePath: resolvedSourcePath,
      dbPath: resolvedDbPath,
      schema: jsonState.schema,
      sqliteSchemaVersion: migrationResult.currentVersion,
      sourceSha256,
      storageId: effectiveStorageId,
      recoveryEpoch: effectiveRecoveryEpoch,
      recoveryEpochSeq: effectiveRecoveryEpochSeq,
      cutoverLocked: wasCutoverLocked,
      importedCounts,
      warnings,
      preImportBackupPath,
      syncedManifestPaths,
      previousFingerprint,
      recoveryRecord,
      reconciliation,
      importedAt: clock.toISOString(),
    };
  } finally {
    for (const handle of [...lockHandles.values()].reverse()) {
      handle.release();
    }
    lockHandles.clear();
  }
}
