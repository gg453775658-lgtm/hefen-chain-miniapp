import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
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
  deriveStorageStatePath,
  inspectRollbackGate,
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

export class JsonImportError extends Error {
  constructor(message, { code = 'ERR_JSON_IMPORT_FAILED', details = null } = {}) {
    super(message);
    this.name = 'JsonImportError';
    this.code = code;
    this.details = details;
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
 * 只读检查目标 SQLite 数据库现状（绝不创建文件或修改原库）。
 */
export function inspectImportTarget(dbPath, { orgId = DEFAULT_ORG_ID } = {}) {
  const absPath = resolve(dbPath);
  const manifestPath = deriveStorageStatePath(absPath);
  const manifest = manifestPath ? readStorageManifest(manifestPath) : null;
  const manifestApplies = Boolean(
    manifest && (!manifest.sqlitePath || manifest.sqlitePath === absPath)
  );
  const manifestLocked = Boolean(
    manifestApplies && (manifest.cutoverLocked || manifest.businessWriteCount > 0)
  );

  if (!existsSync(absPath)) {
    return {
      exists: false,
      emptyFile: false,
      hasSchema: false,
      hasData: false,
      businessWriteCount: manifestLocked ? manifest.businessWriteCount : 0,
      cutoverLocked: manifestLocked,
      seededDemoData: false,
      importedFromJson: null,
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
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
      businessWriteCount: manifestLocked ? manifest.businessWriteCount : 0,
      cutoverLocked: manifestLocked,
      seededDemoData: false,
      importedFromJson: null,
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
      counts: { orders: 0, procurement: 0, retailLedger: 0, batches: 0 },
    };
  }

  const roDb = openReadOnlyDatabase({ path: absPath });
  try {
    const tables = new Set(
      roDb.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name)
    );
    const hasSchema = tables.has('organizations') && tables.has('orders') && tables.has('purchase_orders');
    if (!hasSchema) {
      return {
        exists: true,
        emptyFile: false,
        hasSchema: false,
        hasData: false,
        businessWriteCount: manifestLocked ? manifest.businessWriteCount : 0,
        cutoverLocked: manifestLocked,
        seededDemoData: false,
        importedFromJson: null,
        manifestPath: manifestApplies ? manifestPath : null,
        manifest: manifestApplies ? manifest : null,
        counts: { orders: 0, procurement: 0, retailLedger: 0, batches: 0 },
      };
    }

    const catRepo = createCatalogRepository(roDb);
    const orgRow = roDb.get('SELECT id FROM organizations WHERE id = ?', [orgId]);
    const meta = orgRow ? catRepo.getOrganizationMetadata(orgId) : {};
    const sqliteWrites = Number.isSafeInteger(meta.businessWriteCount) ? meta.businessWriteCount : 0;
    const businessWriteCount = Math.max(sqliteWrites, manifestLocked ? manifest.businessWriteCount : 0);
    const cutoverLocked = businessWriteCount > 0 || manifestLocked;

    const counts = {
      orders: Number(roDb.get('SELECT COUNT(*) AS c FROM orders')?.c ?? 0),
      procurement: Number(roDb.get('SELECT COUNT(*) AS c FROM purchase_orders')?.c ?? 0),
      retailLedger: Number(roDb.get("SELECT COUNT(*) AS c FROM ledger_entries WHERE account_type IN ('retail_revenue', 'retail_refund')")?.c ?? 0),
      batches: Number(roDb.get('SELECT COUNT(*) AS c FROM settlement_batches')?.c ?? 0),
    };
    const hasData =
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
      businessWriteCount,
      sqliteBusinessWriteCount: sqliteWrites,
      cutoverLocked,
      seededDemoData: Boolean(meta.seededDemoData),
      importedFromJson: meta.importedFromJson || null,
      storageId: typeof meta.storageId === 'string' ? meta.storageId : (manifestApplies ? manifest.storageId : null),
      manifestPath: manifestApplies ? manifestPath : null,
      manifest: manifestApplies ? manifest : null,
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
      for (const b of inv.batches || []) {
        const stage = b.receiptStage === 'reship' ? 'reship' : 'initial';
        let sourceType;
        let sourceId;
        if (b.orderId) {
          sourceType = stage === 'reship' ? 'reship_receipt' : 'purchase_receipt';
          sourceId = stage === 'reship' ? reshipReceiptIdByPoId.get(b.orderId) : initialReceiptIdByPoId.get(b.orderId);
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
          movementType = isReship ? 'reship_receipt' : 'purchase_receipt';
          ingredientId = m.productId;
          qtyDelta = ingredientId === 'rice-pho'
            ? (Number.isSafeInteger(m.grams) && m.grams !== 0 ? m.grams : m.qty * caseGrams)
            : m.qty;
          sourceType = isReship ? 'reship_receipt' : 'purchase_receipt';
          sourceId = isReship ? reshipReceiptIdByPoId.get(m.orderId) : initialReceiptIdByPoId.get(m.orderId);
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
    //    - businessWriteCount stays 0 (preserves Batch C rollback window before cutover)
    //    - importedFromJson records sourceSha256 for idempotent re-import detection
    catRepo.updateOrganizationMetadata(
      orgId,
      {
        seededDemoData: true,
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
      },
      clock
    );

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
        },
      },
      clock
    );

    return importedCounts;
  });
}

/**
 * 将 JSON 状态（schema=1）安全导入 SQLite：
 * - 导入前完整校验 schema 版本、state-validate 与五类异常（发现异常出报告并拒绝导入，绝不自动修正）；
 * - 目标库已存在业务写入（businessWriteCount > 0 或切流锁定）时默认拒绝，仅传 --force 亦拒绝，
 *   必须显式传入 force + allowOverwriteBusinessData 危险开关并先热备原库、发出大声警告；
 * - 重复导入同一源 JSON（sourceSha256 相同且无业务写入、未传 force）执行幂等跳过并复核勾稽，不重复造数据；
 * - 导入全程单事务（BEGIN IMMEDIATE），任何失败整体回滚不留半成品；
 * - 导入完成后自动执行全项勾稽核验（reconcileJsonAndSqlite）。
 */
export function importJsonToSqlite({
  source,
  dbPath,
  dryRun = false,
  force = false,
  allowOverwriteBusinessData = false,
  backupDir,
  verify = true,
  catalog,
  now = new Date(),
  orgId = DEFAULT_ORG_ID,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  isAlive = isProcessAlive,
  env = process.env,
  _injectFaultAfterStep = null,
} = {}) {
  const clock = now instanceof Date ? now : new Date(now);
  const resolvedSourcePath = resolve(source || env.DEMO_DB_PATH || DEFAULT_JSON_SOURCE_PATH);
  const resolvedDbPath = resolveDatabasePath(dbPath, env);
  if (resolvedDbPath === ':memory:') {
    throw new JsonImportError('导入目标不支持 :memory:，请指定 SQLite 文件路径', {
      code: 'ERR_IMPORT_MEMORY_NOT_SUPPORTED',
    });
  }
  const activeCatalog = resolveCatalog(catalog, env);

  if (!existsSync(resolvedSourcePath)) {
    throw new JsonImportError(`源 JSON 文件不存在: ${resolvedSourcePath}`, {
      code: 'ERR_SOURCE_NOT_FOUND',
      details: { sourcePath: resolvedSourcePath },
    });
  }

  // 1) Read & audit source JSON (strictly read-only, zero auto-fix)
  const rawBuf = readFileSync(resolvedSourcePath);
  const auditReport = auditJsonSourceState(rawBuf, { catalog: activeCatalog, now: clock, env });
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
  const sourceSha256 = auditReport.sourceSha256;
  const sourceSummary = summarizeDomainState(jsonState, { catalog: activeCatalog, now: clock });

  // 2) Inspect target DB (read-only) & determine import mode
  const targetInfo = inspectImportTarget(resolvedDbPath, { orgId });
  const warnings = [];
  let mode = 'fresh';

  if (targetInfo.businessWriteCount > 0 || targetInfo.cutoverLocked) {
    if (force && allowOverwriteBusinessData) {
      mode = 'danger_overwrite_business';
      warnings.push(
        `[DANGER WARNING] 目标数据库 ${resolvedDbPath} 已存在 ${targetInfo.businessWriteCount} 次业务写入（cutoverLocked=${targetInfo.cutoverLocked}），已因显式危险开关 (--force --allow-overwrite-business-data) 强制覆盖！执行前将自动生成 pre-import 热备快照。`
      );
    } else {
      throw new JsonImportError(
        `目标数据库 ${resolvedDbPath} 已存在业务写入（businessWriteCount=${targetInfo.businessWriteCount}, cutoverLocked=${targetInfo.cutoverLocked}），坚决拒绝覆盖！` +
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

  // 3) Dry-run returns full preview without creating or touching target SQLite
  if (dryRun) {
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

  // 4) Real import: acquire exclusive server.lock on target DB directory
  const serverLockPath = deriveServerLockPath(resolvedDbPath);
  const lockHandle = acquireExclusiveLock(serverLockPath, {
    owner: 'db-import-json',
    meta: { dbPath: resolvedDbPath, sourcePath: resolvedSourcePath },
    now: () => clock,
    isAlive,
    timeoutMs: 0,
    onConflictMessage: existing =>
      `检测到服务或其他任务正在使用目标数据库目录（锁文件 ${serverLockPath}，PID=${existing.pid}，owner=${existing.owner || 'unknown'}），请先停止服务后再执行导入！`,
  });

  try {
    // 4a) Idempotent skip: verify existing DB still matches source 100%, never duplicate rows
    if (mode === 'idempotent_skip') {
      const reconciliation = verify
        ? reconcileJsonAndSqlite(jsonState, resolvedDbPath, { catalog: activeCatalog, now: clock, orgId })
        : null;
      if (reconciliation && !reconciliation.ok) {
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

    // 4b) Fresh import directly into targetDbPath (single transaction; cleans up new file on failure)
    if (mode === 'fresh') {
      const existedBefore = existsSync(resolvedDbPath);
      const db = openDatabase({ path: resolvedDbPath, busyTimeoutMs, env });
      let importedCounts;
      let migrationResult;
      try {
        migrationResult = runMigrations(db, { now: () => clock });
        importedCounts = executeImportInSingleTransaction(db, jsonState, {
          catalog: activeCatalog,
          now: clock,
          orgId,
          sourcePath: resolvedSourcePath,
          sourceSha256,
          _injectFaultAfterStep,
        });
      } catch (err) {
        db.close();
        if (!existedBefore) {
          removeDbAndSidecars(resolvedDbPath);
        }
        throw err;
      }

      let reconciliation = null;
      try {
        if (verify) {
          reconciliation = reconcileJsonAndSqlite(jsonState, db, {
            catalog: activeCatalog,
            now: clock,
            orgId,
          });
          if (!reconciliation.ok) {
            throw new JsonImportError(
              `导入后勾稽核验未通过（差异数=${reconciliation.diffCount}），请人工核查`,
              {
                code: 'ERR_POST_IMPORT_RECONCILE_FAILED',
                details: { reconciliation },
              }
            );
          }
        }
      } catch (err) {
        db.close();
        if (!existedBefore) {
          removeDbAndSidecars(resolvedDbPath);
        }
        throw err;
      }

      db.close();
      return {
        ok: true,
        dryRun: false,
        action: 'imported',
        imported: true,
        sourcePath: resolvedSourcePath,
        dbPath: resolvedDbPath,
        schema: jsonState.schema,
        sqliteSchemaVersion: migrationResult.currentVersion,
        sourceSha256,
        importedCounts,
        warnings,
        preImportBackupPath: null,
        reconciliation,
        importedAt: clock.toISOString(),
      };
    }

    // 4c) Force / danger overwrite of existing non-empty DB:
    //     1) Take pre-import WAL hot backup
    //     2) Build into sibling staging file in a single transaction
    //     3) Reconcile staging DB
    //     4) Checkpoint & atomically rename over target DB (original untouched on any error!)
    const resolvedBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
    let preImportBackupPath = null;
    if (existsSync(resolvedDbPath) && statSync(resolvedDbPath).size > 0) {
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

    mkdirSync(dirname(resolvedDbPath), { recursive: true });
    const stagingPath = `${resolvedDbPath}.import.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let importedCounts;
    let migrationResult;
    let reconciliation = null;

    const stagingDb = openDatabase({ path: stagingPath, busyTimeoutMs, env });
    try {
      migrationResult = runMigrations(stagingDb, { now: () => clock });
      importedCounts = executeImportInSingleTransaction(stagingDb, jsonState, {
        catalog: activeCatalog,
        now: clock,
        orgId,
        sourcePath: resolvedSourcePath,
        sourceSha256,
        _injectFaultAfterStep,
      });
      if (verify) {
        reconciliation = reconcileJsonAndSqlite(jsonState, stagingDb, {
          catalog: activeCatalog,
          now: clock,
          orgId,
        });
        if (!reconciliation.ok) {
          throw new JsonImportError(
            `重建导入后勾稽核验未通过（差异数=${reconciliation.diffCount}），原目标库保持未动`,
            {
              code: 'ERR_POST_IMPORT_RECONCILE_FAILED',
              details: { reconciliation },
            }
          );
        }
      }
      stagingDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      stagingDb.close();
    } catch (err) {
      try { stagingDb.close(); } catch { /* ignore */ }
      removeDbAndSidecars(stagingPath);
      throw err;
    }

    removeSidecarsOnly(stagingPath);
    removeSidecarsOnly(resolvedDbPath);
    renameSync(stagingPath, resolvedDbPath);
    tryChmod(resolvedDbPath, 0o600);

    // If danger-overwriting a cutover-locked DB that has a storage-state.json manifest, archive & reset manifest counters
    if (mode === 'danger_overwrite_business' && targetInfo.manifestPath && targetInfo.manifest) {
      const archivePath = `${targetInfo.manifestPath}.pre-import-${Date.now()}.bak`;
      writeFileSync(archivePath, readFileSync(targetInfo.manifestPath), { mode: 0o600 });
      writeStorageManifest(targetInfo.manifestPath, {
        ...targetInfo.manifest,
        cutoverLocked: false,
        businessWriteCount: 0,
        lastBusinessWriteAt: null,
        lastBusinessWriteAction: null,
        lastBusinessWriteId: null,
        schemaVersion: migrationResult.currentVersion,
        updatedAt: clock.toISOString(),
      });
      warnings.push(
        `[DANGER WARNING] 已归档原切流状态清单至 ${archivePath}，并重置 ${targetInfo.manifestPath} 的 businessWriteCount=0 / cutoverLocked=false。`
      );
    }

    // Re-verify gate cleanly
    inspectRollbackGate(resolvedDbPath, { orgId });

    return {
      ok: true,
      dryRun: false,
      action: mode === 'danger_overwrite_business' ? 'overwritten_business_data' : 'overwritten_force',
      imported: true,
      sourcePath: resolvedSourcePath,
      dbPath: resolvedDbPath,
      schema: jsonState.schema,
      sqliteSchemaVersion: migrationResult.currentVersion,
      sourceSha256,
      importedCounts,
      warnings,
      preImportBackupPath,
      reconciliation,
      importedAt: clock.toISOString(),
    };
  } finally {
    lockHandle.release();
  }
}
