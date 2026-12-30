import { randomUUID } from 'node:crypto';
import {
  catalog as defaultCatalog,
  BUILTIN_CATALOG,
  MAX_PRICE_FEN,
  MAX_ORDER_TOTAL_FEN,
  MAX_SUPPLY_MIN_QTY,
} from '../catalog.mjs';
import {
  Fault,
  requireThat,
  bizDate,
  offsetDate,
  checkDate,
  storeById,
  shortText,
  safeAdd,
  safeSub,
  safeMul,
  safeSum,
  hqView as computeHqView,
  decorateSettlementBatch,
} from '../model.mjs';
import {
  consumeOrderUsage,
  pendingExpired,
  canRestoreRetailOnRefund,
  inventoryView as computeInventoryView,
  hqLowStockSummary as computeHqLowStockSummary,
  visibleCatalog as computeVisibleCatalog,
} from '../inventory.mjs';
import {
  DISCREPANCY_STATUSES,
  supplyQuote,
  supplyPayables as computeSupplyPayables,
  supplyView as computeSupplyView,
} from '../supply.mjs';
import { buildReportsView, exportReportCsv } from '../reports.mjs';
import { formatActor, trustedSystemAuditReference } from '../audit.mjs';
import { SCOPE_LEVELS, authorize, hasPermission, isSelfApproval } from '../rbac.mjs';
import { DEFAULT_BUSY_TIMEOUT_MS, retryOnSqliteBusy } from './connection.mjs';
import { isInTransaction, withTransaction } from './transaction.mjs';
import { runMigrations } from './migrate.mjs';
import { createOrdersRepository } from './repositories/orders.mjs';
import { createLedgerRepository, listSettlementReversals, SETTLEMENT_REVERSAL_REASONS } from './repositories/ledger.mjs';
import { posReceipt } from '../pos-intent.mjs';
import { buildIdempotencyNamespace, createIdempotencyRepository } from './repositories/idempotency.mjs';
import { createCatalogRepository, DEFAULT_ORG_ID } from './repositories/catalog.mjs';
import {
  createInventoryRepository,
  isReservationExpired,
  normalizeReservationExpiresAt,
} from './repositories/inventory.mjs';
import { createProcurementRepository } from './repositories/procurement.mjs';
import { createPaymentsRepository } from './repositories/payments.mjs';
import { createAuditRepository } from './repositories/audit.mjs';

const HOLD_MS = 15 * 60 * 1000;
const validId = x => typeof x === 'string' && /^[\w-]{8,90}$/.test(x);

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function requirePriceFen(value, label = '单价') {
  requireThat(Number.isSafeInteger(value) && value >= 0 && value <= MAX_PRICE_FEN, `${label}超出允许的安全金额范围`, 400);
  return value;
}

function requireItemQty(qty, max) {
  requireThat(Number.isSafeInteger(qty) && qty >= 1 && qty <= max, '数量不在允许范围内', 400);
  return qty;
}

function validateRetailItems(items, catalog) {
  requireThat(Array.isArray(items) && items.length >= 1 && items.length <= 25, '请选择 1–25 个商品规格', 400);
  return items.map(row => {
    requireThat(row && typeof row === 'object', '请选择商品', 400);
    const { productId, sizeId, toppingIds = [], qty } = row;
    const p = catalog.products.find(x => x.id === productId);
    requireThat(p, '商品不存在或已下架', 400);
    const s = p.sizes.find(x => x.id === sizeId);
    requireThat(s, '请选择正确的份量', 400);
    requireThat(
      Array.isArray(toppingIds) && toppingIds.length <= p.toppings.length && new Set(toppingIds).size === toppingIds.length,
      '配菜不合法或重复',
      400
    );
    const toppings = toppingIds.map(t => p.toppings.find(opt => opt.id === t));
    requireThat(toppings.every(Boolean), '有配菜不可选', 400);
    const quantity = requireItemQty(qty, 20);
    const baseFen = requirePriceFen(p.priceFen, '商品单价');
    const sizeFen = requirePriceFen(s.priceFen, '规格加价');
    const toppingsFen = safeSum(toppings.map(t => requirePriceFen(t.priceFen, '配菜加价')), '配菜金额');
    const unitFen = safeAdd(safeAdd(baseFen, sizeFen, '商品金额'), toppingsFen, '单碗金额');
    const totalFen = safeMul(unitFen, quantity, '订单行金额');
    requireThat(totalFen <= MAX_ORDER_TOTAL_FEN, '订单行金额超出安全上限', 400);
    return {
      productId,
      name: p.name,
      sizeId,
      sizeName: s.name,
      toppingIds: [...toppingIds],
      toppingNames: toppings.map(t => t.name),
      qty: quantity,
      unitFen,
      totalFen,
    };
  });
}

function validateSupplyItems(items, catalog) {
  requireThat(Array.isArray(items) && items.length >= 1 && items.length <= catalog.supplies.length, '请选择采购商品', 400);
  requireThat(
    items.every(x => x && typeof x === 'object') && new Set(items.map(x => x.productId)).size === items.length,
    '采购商品重复或无效',
    400
  );
  return items.map(({ productId, qty }) => {
    const p = catalog.supplies.find(x => x.id === productId);
    requireThat(p, '采购商品不存在', 400);
    const unitFen = requirePriceFen(p.priceFen, '采购商品单价');
    requireThat(Number.isSafeInteger(p.minimum) && p.minimum >= 1 && p.minimum <= MAX_SUPPLY_MIN_QTY, '采购最低起订量配置无效', 400);
    const quantity = requireItemQty(qty, 99);
    requireThat(quantity >= p.minimum, '未达最低采购量', 400);
    const totalFen = safeMul(unitFen, quantity, '采购行金额');
    requireThat(totalFen <= MAX_ORDER_TOTAL_FEN, '采购行金额超出安全上限', 400);
    return {
      productId,
      name: p.name,
      unit: p.unit,
      qty: quantity,
      unitFen,
      totalFen,
      shelfLifeDays: p.shelfLifeDays ?? 30,
    };
  });
}

function resolveReceiptStage(input) {
  const rawStage = input?.receiptStage;
  const hasStage = rawStage !== undefined && rawStage !== null && rawStage !== '';
  if (hasStage) {
    requireThat(rawStage === 'initial' || rawStage === 'reship', '签收阶段仅支持初次签收（initial）或补发签收（reship）', 400);
  }
  const rawPhase = input?.phase;
  const hasPhase = rawPhase !== undefined && rawPhase !== null && rawPhase !== '';
  if (hasPhase) {
    requireThat(rawPhase === 'initial' || rawPhase === 'reship', '签收阶段仅支持初次签收（initial）或补发签收（reship）', 400);
  }
  if (hasStage && hasPhase) {
    requireThat(rawStage === rawPhase, '签收阶段参数冲突', 400);
  }
  if (input?.reship !== undefined) {
    requireThat(typeof input.reship === 'boolean', 'reship 参数必须为布尔值', 400);
  }
  const explicitStage = hasStage ? rawStage : (hasPhase ? rawPhase : null);
  if (input?.reship === true && explicitStage === 'initial') {
    requireThat(false, '签收阶段参数冲突', 400);
  }
  if (input?.reship === false && explicitStage === 'reship') {
    requireThat(false, '签收阶段参数冲突', 400);
  }
  if (explicitStage === 'reship' || input?.reship === true) return 'reship';
  return 'initial';
}

function normalizeOptionalKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function actorLabelFromWho(who, session) {
  if (session) return formatActor(session);
  if (!who || who.role === 'customer') return 'anonymous';
  return who.username ? `${who.role}/${who.username}` : who.role;
}

function toApiOrder(dbOrder) {
  if (!dbOrder) return null;
  const ext = dbOrder.ext || {};
  const items = (dbOrder.items || []).map(item => {
    const opts = item.optionsSnapshot || {};
    return {
      productId: item.productId,
      name: item.productNameSnapshot,
      sizeId: opts.sizeId || '',
      sizeName: item.variantNameSnapshot || opts.sizeName || '',
      toppingIds: Array.isArray(opts.toppingIds) ? opts.toppingIds : [],
      toppingNames: Array.isArray(opts.toppingNames) ? opts.toppingNames : [],
      qty: item.qty,
      unitFen: item.unitPriceFen,
      totalFen: item.lineTotalFen,
    };
  });
  const out = {
    id: dbOrder.id,
    number: dbOrder.orderNo,
    storeId: dbOrder.storeId,
    clientId: ext.clientId || '',
    requestId: ext.requestId || '',
    status: dbOrder.status,
    channel: dbOrder.channel,
    diningType: ext.diningType || (dbOrder.diningMode === 'dine_in' ? 'dine_in' : 'pickup'),
    tableNo: ext.tableNo ?? null,
    pickupNo: dbOrder.pickupNo,
    totalFen: dbOrder.totalFen,
    items,
    note: ext.note || '',
    createdAt: dbOrder.createdAt,
    businessDate: dbOrder.businessDate,
  };
  if (dbOrder.customerUserId || ext.customerUserId) out.customerUserId = dbOrder.customerUserId || ext.customerUserId;
  if (ext.demoAnonymous === true) out.demoAnonymous = true;
  if (dbOrder.paidAt) out.paidAt = dbOrder.paidAt;
  if (ext.paidBusinessDate) out.paidBusinessDate = ext.paidBusinessDate;
  if (ext.refundedAt) out.refundedAt = ext.refundedAt;
  if (ext.refundedBusinessDate) out.refundedBusinessDate = ext.refundedBusinessDate;
  if (ext.refundedFromStatus) out.refundedFromStatus = ext.refundedFromStatus;
  if (ext.inventoryRestored !== undefined) out.inventoryRestored = ext.inventoryRestored;
  if (ext.inventoryReturnReason !== undefined) out.inventoryReturnReason = ext.inventoryReturnReason;
  if (dbOrder.updatedAt && dbOrder.updatedAt !== dbOrder.createdAt) out.updatedAt = dbOrder.updatedAt;
  return out;
}

function toApiPurchaseOrder(po, now, catalog, { historicalStore = false } = {}) {
  if (!po) return null;
  const snap = po.snapshot || {};
  // Retired stores need a read-only historical rendering path: prefer persisted
  // facts, not a route inferred from the current store registration or clock.
  const originalShipment = historicalStore
    ? (po.shipments || []).find(sh => sh.stage === 'initial' && sh.purchase_order_id === po.id && sh.store_id === po.storeId)
    : null;
  const historicalText = value => typeof value === 'string' && value.trim() ? value : null;
  const historicalTime = value => historicalText(value) && Number.isFinite(Date.parse(value)) ? value : null;
  const historicalRoute = historicalStore ? parseJsonSafe(originalShipment?.route_snapshot_json, []) : [];
  const recordedPoRoute = historicalStore && Array.isArray(snap.nodes) && snap.nodes.length > 0;
  const recordedShipmentRoute = historicalStore && Array.isArray(historicalRoute) && historicalRoute.length > 0;
  const routeSource = recordedPoRoute ? 'purchase_snapshot' : recordedShipmentRoute ? 'shipment_snapshot' : 'unknown';
  const historyPlannedStart = historicalStore ? historicalTime(snap.plannedStart) || historicalTime(originalShipment?.planned_start_at) : null;
  const historyPlannedEnd = historicalStore ? historicalTime(snap.plannedEnd) || historicalTime(originalShipment?.planned_end_at) : null;
  const initialReceipt = (po.receipts || []).find(r => r.stage === 'initial') || null;
  const reshipReceiptRec = (po.receipts || []).find(r => r.stage === 'reship') || null;
  const receiptRows = initialReceipt
    ? initialReceipt.items.map(i => ({ productId: i.product_id, acceptedQty: i.received_qty }))
    : (snap.receipt ?? null);
  const reshipReceiptRows = reshipReceiptRec
    ? reshipReceiptRec.items.map(i => ({ productId: i.product_id, acceptedQty: i.received_qty }))
    : (snap.reshipReceipt ?? null);

  let discrepancy = null;
  if (po.discrepancyRecord) {
    const d = po.discrepancyRecord;
    const closed = [
      DISCREPANCY_STATUSES.OFFSET_CONFIRMED,
      DISCREPANCY_STATUSES.RESHIP_RECEIVED,
      DISCREPANCY_STATUSES.CLOSED_NO_OFFSET,
    ].includes(d.status);
    const items = Array.isArray(d.itemsSnapshot) ? d.itemsSnapshot : [];
    const isReship = d.status === DISCREPANCY_STATUSES.RESHIP_PENDING || d.status === DISCREPANCY_STATUSES.RESHIP_RECEIVED;
    discrepancy = {
      id: d.id,
      orderId: po.id,
      orderNumber: po.poNo,
      storeId: po.storeId,
      type: d.discrepancyType,
      status: d.status,
      closed,
      amountFen: d.discrepancyFen,
      items,
      note: snap.discrepancyNote || d.resolutionNote || '',
      createdAt: d.createdAt,
      resolvedAt: closed ? (d.resolvedAt || null) : null,
      resolvedBy: closed ? (snap.discrepancyResolvedBy || 'hq') : null,
      resolutionNote: d.status === DISCREPANCY_STATUSES.PENDING ? null : (d.resolutionNote || null),
      refundFen: d.refundFen || 0,
      reshippedAt: snap.reshippedAt ?? null,
      reshippedBy: snap.reshippedBy ?? null,
      reshipItems: isReship
        ? items.filter(x => x.diffQty > 0).map(x => ({ productId: x.productId, name: x.name, unit: x.unit, qty: x.diffQty }))
        : [],
      reshipReceivedAt: reshipReceiptRec?.receivedAt ?? snap.reshipReceivedAt ?? null,
      reshipReceivedBy: snap.reshipReceivedBy ?? null,
      reshipReceipt: reshipReceiptRows,
      reshipReceiptNote: reshipReceiptRec?.note ?? snap.reshipReceiptNote ?? null,
    };
  }

  let issueResolution = snap.issueResolution ?? null;
  if (discrepancy) {
    if (discrepancy.status === DISCREPANCY_STATUSES.PENDING) {
      issueResolution = null;
    } else {
      issueResolution = {
        status: discrepancy.status,
        note: discrepancy.resolutionNote || '',
        at: discrepancy.status === DISCREPANCY_STATUSES.RESHIP_PENDING
          ? (discrepancy.reshippedAt || null)
          : (discrepancy.resolvedAt || discrepancy.reshippedAt || null),
        by: discrepancy.status === DISCREPANCY_STATUSES.RESHIP_PENDING
          ? (discrepancy.reshippedBy || 'hq')
          : (discrepancy.resolvedBy || discrepancy.reshippedBy || 'hq'),
        refundFen: discrepancy.refundFen || 0,
        closed: discrepancy.closed,
        ...(discrepancy.reshippedAt ? { reshippedAt: discrepancy.reshippedAt } : {}),
        ...(discrepancy.reshippedBy ? { reshippedBy: discrepancy.reshippedBy } : {}),
        ...(discrepancy.reshipReceivedAt ? { reshipReceivedAt: discrepancy.reshipReceivedAt } : {}),
        ...(discrepancy.reshipReceivedBy ? { reshipReceivedBy: discrepancy.reshipReceivedBy } : {}),
        ...(discrepancy.reshipReceiptNote !== null && discrepancy.reshipReceiptNote !== undefined ? { reshipReceiptNote: discrepancy.reshipReceiptNote } : {}),
      };
    }
  }

  const out = {
    id: po.id,
    number: po.poNo,
    storeId: po.storeId,
    requestId: snap.requestId || '',
    items: (po.items || []).map(item => ({
      productId: item.productId,
      name: item.name,
      unit: item.unit,
      qty: item.qty,
      unitFen: item.unitFen,
      totalFen: item.totalFen,
    })),
    totalFen: po.totalFen,
    status: 'submitted',
    createdAt: po.createdAt,
    businessDate: po.businessDate,
    deliveryDate: po.deliveryDate,
    plannedStart: historicalStore ? historyPlannedStart : snap.plannedStart || `${po.deliveryDate}T09:00:00+08:00`,
    plannedEnd: historicalStore ? historyPlannedEnd : snap.plannedEnd || `${po.deliveryDate}T12:00:00+08:00`,
    cutoff: historicalStore ? historicalText(snap.cutoff) : snap.cutoff || '16:00',
    timezone: historicalStore ? historicalText(snap.timezone) : snap.timezone || 'Asia/Shanghai',
    nodes: historicalStore ? (recordedPoRoute ? snap.nodes : recordedShipmentRoute ? historicalRoute : []) : snap.nodes || supplyQuote(po.storeId, now, catalog).nodes,
    deliveryAddress: historicalStore ? historicalText(snap.deliveryAddress) : snap.deliveryAddress || storeById(po.storeId, catalog).address,
    ...(historicalStore ? { routeSource, deliveryAddressSource: historicalText(snap.deliveryAddress) ? 'purchase_snapshot' : 'unknown' } : {}),
    deliveryStatus: po.deliveryStatus,
    paymentStatus: po.paymentStatus,
    paymentMethod: snap.paymentMethod ?? null,
    paymentIntentId: snap.paymentIntentId ?? null,
    events: Array.isArray(snap.events) ? snap.events : [],
    receivedAt: initialReceipt?.receivedAt ?? snap.receivedAt ?? null,
    deliveredAt: snap.deliveredAt ?? null,
    receipt: receiptRows,
    receiptNote: initialReceipt?.note ?? snap.receiptNote ?? undefined,
    issue: snap.issue ?? null,
    issueResolution,
    approvalStatus: po.approvalStatus,
    approvalReason: snap.approvalReason ?? null,
    approvedAt: snap.approvedAt ?? null,
    approvedBy: snap.approvedBy ?? null,
    rejectedAt: snap.rejectedAt ?? null,
    rejectedBy: snap.rejectedBy ?? null,
    discrepancy,
    reshipReceipt: reshipReceiptRows,
    reshipReceivedAt: reshipReceiptRec?.receivedAt ?? snap.reshipReceivedAt ?? null,
    reshipReceiptNote: reshipReceiptRec?.note ?? snap.reshipReceiptNote ?? null,
    ...(po.createdByUserId || snap.createdByUserId ? { createdByUserId: po.createdByUserId || snap.createdByUserId } : {}),
    ...(snap.createdByUsername ? { createdByUsername: snap.createdByUsername } : {}),
  };
  if (snap.previousDeliveryDate) out.previousDeliveryDate = snap.previousDeliveryDate;
  if (snap.paidAt) out.paidAt = snap.paidAt;
  if (snap.purchasePaymentId) out.purchasePaymentId = snap.purchasePaymentId;
  if (snap.refundId) out.refundId = snap.refundId;
  if (snap.refundAmountFen !== undefined) out.refundAmountFen = snap.refundAmountFen;
  if (snap.dispatchedAt) out.dispatchedAt = snap.dispatchedAt;

  // SLA calculation matching server/supply.mjs viewOrder
  const deadline = Date.parse(out.plannedEnd);
  const actual = Date.parse(out.deliveredAt);
  const isFinal = Number.isFinite(actual);
  const reference = isFinal ? actual : now.getTime();
  const slaStatus = historicalStore && (!Number.isFinite(deadline) ||
      (!isFinal && ['delivered','received','received_with_issue','reship_pending'].includes(out.deliveryStatus)))
    ? 'unknown'
    : out.deliveryStatus === 'cancelled'
    ? 'cancelled'
    : out.approvalStatus === 'rejected'
      ? 'rejected'
      : out.approvalStatus !== 'approved'
        ? 'await_approval'
        : out.paymentStatus === 'unpaid'
          ? 'await_payment'
          : isFinal
            ? (actual > deadline ? 'late' : 'on_time')
            : (reference > deadline ? 'overdue' : 'scheduled');
  const transitMinutes = isFinal && out.dispatchedAt
    ? Math.max(0, Math.round((actual - Date.parse(out.dispatchedAt)) / 60000))
    : null;
  const lateMinutes = slaStatus === 'unknown' ? null : ['late', 'overdue'].includes(slaStatus)
    ? Math.max(1, Math.ceil((reference - deadline) / 60000))
    : 0;
  out.sla = { status: slaStatus, transitMinutes, lateMinutes };
  return out;
}

function publicLogistics(order) {
  const {
    id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd,
    nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla,
  } = order;
  return {
    id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd,
    nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla,
    items: order.items.map(({ productId, name, qty, unit }) => ({ productId, name, qty, unit })),
  };
}

export function exportSqliteStateProjection(
  db,
  { catalog = defaultCatalog, now = new Date(), orgId = DEFAULT_ORG_ID, organizationOnly = false } = {}
) {
  const clock = now instanceof Date ? now : new Date(now);
  const catRepo = createCatalogRepository(db);
  const ordersRepo = createOrdersRepository(db);
  const invRepo = createInventoryRepository(db);
  const procRepo = createProcurementRepository(db);
  const payRepo = createPaymentsRepository(db);

  const banner = catRepo.getBanner(orgId, catalog.defaultBanner);
  const validProductIds = new Set((catalog.products || []).map(p => p.id));

  // Store ops
  const storeOps = {};
  for (const store of catalog.stores || []) {
    const ops = catRepo.getStoreOps(store.id, validProductIds);
    storeOps[store.id] = {
      isOpen: ops ? ops.isOpen : true,
      soldOutProductIds: ops ? ops.soldOutProductIds : [],
      updatedAt: ops?.updatedAt ?? null,
      updatedBy: ops?.updatedBy ?? null,
    };
  }

  // Orders
  // Only the authorized HQ projection opts into an organization filter.
  // Storage reconciliation/backup callers retain the full storage projection by default.
  const scopeParams = organizationOnly ? [orgId] : [];
  const orderRows = db.all(
    `SELECT id FROM orders ${organizationOnly ? 'WHERE organization_id = ?' : ''} ORDER BY created_at ASC, rowid ASC`,
    scopeParams
  );
  const orders = orderRows.map(r => toApiOrder(ordersRepo.getOrderById(r.id)));

  // Retail ledger + allocated batch ids
  const retailLedgerRows = db.all(
    `SELECT le.*, si.settlement_batch_id
       FROM ledger_entries le
       LEFT JOIN settlement_items si ON si.ledger_entry_id = le.id
      WHERE le.account_type IN ('retail_revenue', 'retail_refund')
        ${organizationOnly ? 'AND le.organization_id = ?' : ''}
      ORDER BY le.created_at ASC, le.rowid ASC`,
    scopeParams
  );
  const ledger = retailLedgerRows.map(r => {
    const snap = parseJsonSafe(r.snapshot_json, {});
    const isSale = r.account_type === 'retail_revenue';
    return {
      id: r.id,
      orderId: snap.orderId || (isSale ? r.source_id : ''),
      orderNumber: snap.orderNumber || '',
      storeId: r.store_id,
      type: isSale ? 'sale' : 'refund',
      amountFen: r.amount_fen,
      allocatedBatchId: r.settlement_batch_id || null,
      createdAt: r.created_at,
      businessDate: r.business_date,
    };
  });

  // Settlement batches (formal batches only)
  const batchRows = db.all(
    `SELECT * FROM settlement_batches
      WHERE status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')
        ${organizationOnly ? 'AND organization_id = ?' : ''}
      ORDER BY settlement_date ASC, created_at ASC, rowid ASC`,
    scopeParams
  );
  const batches = batchRows.map(b => {
    const items = db.all(
      'SELECT ledger_entry_id FROM settlement_items WHERE settlement_batch_id = ? ORDER BY created_at ASC, rowid ASC',
      [b.id]
    );
    return {
      id: b.id,
      storeId: b.store_id,
      date: b.settlement_date,
      businessDate: b.period_start_date,
      salesFen: b.gross_fen,
      refundsFen: b.refund_fen,
      feeFen: b.fee_fen,
      netFen: b.net_fen,
      status: b.is_simulated === 1 ? 'simulated' : b.status,
      entries: items.map(i => i.ledger_entry_id),
      createdAt: b.created_at,
    };
  });

  // Procurement
  const purchaseOrders = organizationOnly
    ? db.all('SELECT id FROM purchase_orders WHERE organization_id = ? ORDER BY created_at ASC, rowid ASC', [orgId])
      .map(row => procRepo.getById(row.id))
    : procRepo.listAll();
  // For the authorized HQ view only, check removed stores against actual DB
  // ownership. Use persisted procurement/shipment snapshots and mark unknown
  // evidence; a retired store cannot be a new card or a fabricated route.
  const currentStoreIds = new Set(catalog.stores.map(store => store.id));
  const historicalStoreIds = organizationOnly
    ? new Set(db.all('SELECT id FROM stores WHERE organization_id = ?', [orgId])
      .filter(row => !currentStoreIds.has(row.id)).map(row => row.id))
    : new Set();
  const procurement = purchaseOrders.map(po => {
    const historicalStore = historicalStoreIds.has(po.storeId);
    if (organizationOnly && !currentStoreIds.has(po.storeId) && !historicalStore) {
      throw new Error('历史采购门店归属不一致');
    }
    return toApiPurchaseOrder(po, clock, catalog, { historicalStore });
  });

  // Supply wallets & payment events
  const wallets = {};
  for (const store of catalog.stores || []) {
    wallets[store.id] = payRepo.getWalletView(store.id);
  }

  // Inventory per store
  const inventory = {};
  const invCfg = catalog.inventory ?? BUILTIN_CATALOG.inventory;
  const ingIds = new Set((invCfg.ingredients || []).map(i => i.id));
  const supplyIds = new Set((catalog.supplies || []).filter(s => s.id !== 'rice-pho').map(s => s.id));

  for (const store of catalog.stores || []) {
    const balances = invRepo.listBalancesByStore(store.id);
    let riceGrams = 0;
    const ingredients = {};
    const supplies = {};
    const balanceSnapshot = {};
    for (const b of balances) {
      balanceSnapshot[b.ingredient_id] = {
        onHandQty: b.on_hand_qty,
        reservedQty: b.reserved_qty,
        availableQty: b.available_qty,
      };
      if (b.ingredient_id === 'rice-pho') {
        riceGrams = b.on_hand_qty;
      } else if (ingIds.has(b.ingredient_id)) {
        ingredients[b.ingredient_id] = b.on_hand_qty;
      } else if (supplyIds.has(b.ingredient_id)) {
        supplies[b.ingredient_id] = b.on_hand_qty;
      }
    }

    const holds = {};
    const expiredActiveReservations = {};
    const clockMs = clock.getTime();
    const allStoreActiveResvs = db.all(
      `SELECT * FROM inventory_reservations
        WHERE store_id = ? AND status = 'active'
        ORDER BY order_id ASC, ingredient_id ASC`,
      [store.id]
    );
    for (const r of allStoreActiveResvs) {
      const normExp = normalizeReservationExpiresAt(r.expires_at);
      if (!normExp || normExp.ms <= clockMs) {
        expiredActiveReservations[r.ingredient_id] =
          (expiredActiveReservations[r.ingredient_id] || 0) + Number(r.qty || 0);
        continue;
      }
      const expMs = normExp.ms;
      const expIso = normExp.iso;
      if (!holds[r.order_id]) {
        holds[r.order_id] = { grams: 0, ingredients: {}, expiresAt: expMs, itemExpiresAt: {} };
      }
      holds[r.order_id].itemExpiresAt[r.ingredient_id] = expIso;
      if (expMs < holds[r.order_id].expiresAt) {
        holds[r.order_id].expiresAt = expMs;
      }
      if (r.ingredient_id === 'rice-pho') {
        holds[r.order_id].grams += r.qty;
      } else {
        holds[r.order_id].ingredients[r.ingredient_id] = (holds[r.order_id].ingredients[r.ingredient_id] || 0) + r.qty;
      }
    }

    const storeReceipts = db.all('SELECT id, purchase_order_id, stage FROM purchase_receipts WHERE store_id = ?', [store.id]);
    const receiptPoMap = new Map(storeReceipts.map(sr => [sr.id, sr.purchase_order_id]));
    const batchRecords = invRepo.listBatchesByStore(store.id).map(b => {
      const meta = b.metadata || {};
      const stage = b.source_type === 'reship_receipt'
        ? 'reship'
        : (b.source_type === 'purchase_receipt' ? 'initial' : (meta.receiptStage || 'initial'));
      return {
        batchNo: b.batch_no,
        receiptStage: stage,
        recordType: meta.recordType || 'inbound_batch_history',
        productId: b.ingredient_id || meta.productId || '',
        name: meta.name || b.ingredient_id,
        qty: b.initial_qty,
        receivedQty: b.initial_qty,
        unit: meta.unit || '',
        productionDate: b.produced_date,
        shelfLifeDays: meta.shelfLifeDays || 30,
        expiryDate: b.expiry_date,
        receivedAt: b.created_at,
        orderId: receiptPoMap.get(b.source_id) || meta.orderId || b.source_id,
        simulated: true,
      };
    });

    const movRows = db.all(
      'SELECT * FROM inventory_movements WHERE store_id = ? ORDER BY rowid ASC',
      [store.id]
    );
    const movements = movRows.map(m => {
      if (m.movement_type === 'order_deduct') {
        const meta = parseJsonSafe(m.note, { orderId: m.source_id, number: m.note || '' });
        if (m.ingredient_id === 'rice-pho') {
          return { kind: 'retail_debit', orderId: meta.orderId || m.source_id, number: meta.number || '', grams: m.qty_delta, at: m.created_at };
        }
        const def = (invCfg.ingredients || []).find(i => i.id === m.ingredient_id);
        return { kind: 'recipe_debit', orderId: meta.orderId || m.source_id, number: meta.number || '', ingredientId: m.ingredient_id, ingredientName: def?.name || m.ingredient_id, qty: m.qty_delta, unit: def?.unit || '份', at: m.created_at };
      }
      if (m.movement_type === 'order_refund_return') {
        const meta = parseJsonSafe(m.note, { orderId: m.source_id, number: m.note || '' });
        if (m.ingredient_id === 'rice-pho') {
          return { kind: 'retail_refund', orderId: meta.orderId || m.source_id, number: meta.number || '', grams: m.qty_delta, at: m.created_at };
        }
        const def = (invCfg.ingredients || []).find(i => i.id === m.ingredient_id);
        return { kind: 'recipe_refund', orderId: meta.orderId || m.source_id, number: meta.number || '', ingredientId: m.ingredient_id, ingredientName: def?.name || m.ingredient_id, qty: m.qty_delta, unit: def?.unit || '份', at: m.created_at };
      }
      const meta = parseJsonSafe(m.note, {});
      return {
        kind: m.movement_type === 'reship_receipt' ? 'supply_reship_receipt' : 'supply_receipt',
        orderId: meta.orderId || m.source_id,
        number: meta.number || '',
        productId: meta.productId || m.ingredient_id,
        qty: meta.qty ?? Math.abs(m.qty_delta),
        grams: meta.grams ?? (m.ingredient_id === 'rice-pho' ? m.qty_delta : 0),
        at: m.created_at,
      };
    });

    const receipts = {};
    for (const sr of storeReceipts) {
      receipts[sr.stage === 'reship' ? `${sr.purchase_order_id}:reship` : sr.purchase_order_id] = true;
    }

    inventory[store.id] = {
      riceGrams,
      ingredients,
      holds,
      debits: {},
      refunds: {},
      receipts,
      supplies,
      batches: batchRecords,
      movements,
      balanceSnapshot,
      expiredActiveReservations,
    };
  }

  const pickupCounters = {};
  for (const o of orders) {
    if (typeof o.pickupNo === 'string') {
      const m = o.pickupNo.match(/^A(\d+)$/);
      if (m) {
        const key = `${o.storeId}:${o.businessDate}`;
        pickupCounters[key] = Math.max(pickupCounters[key] || 0, Number(m[1]));
      }
    }
  }

  return {
    schema: 1,
    banner,
    orders,
    ledger,
    batches,
    reversals: listSettlementReversals(db, organizationOnly ? { organizationId: orgId } : {}),
    procurement,
    storeOps,
    pickupCounters,
    inventory,
    supply: { wallets, paymentEvents: [] },
  };
}

export function createSqliteStoreService({
  db,
  catalog = defaultCatalog,
  now = () => new Date(),
  seed = true,
  orgId = DEFAULT_ORG_ID,
  storageBinding = null,
  onBusinessWrite = null,
} = {}) {
  if (!db) {
    throw new TypeError('createSqliteStoreService 需要有效的数据库连接对象');
  }

  const migrationResult = runMigrations(db, { now });

  // 初始化基础主数据（组织/门店/商品/原料/配方/初始余额/钱包）、持久化存储身份绑定及可选演示种子数据
  let lastNotifiedWriteCount = 0;
  const runInitialSeed = () =>
    withTransaction(db, tx => {
      const catRepo = createCatalogRepository(tx);
      const invRepo = createInventoryRepository(tx);
      const payRepo = createPaymentsRepository(tx);

      catRepo.ensureSeeded(catalog, now(), { orgId });
      for (const store of catalog.stores || []) {
        invRepo.ensureStoreBalances(orgId, store.id, catalog, now());
        payRepo.ensureStoreWalletSeeded(orgId, store.id, now());
      }

      if (storageBinding && typeof storageBinding === 'object') {
        const meta = catRepo.getOrganizationMetadata(orgId);
        const patch = {};
        if (storageBinding.storageId && !meta.storageId) {
          patch.storageId = storageBinding.storageId;
        }
        if (storageBinding.jsonPath !== undefined && storageBinding.jsonPath !== null && !meta.boundJsonPath) {
          patch.boundJsonPath = storageBinding.jsonPath;
        }
        if (
          storageBinding.sqlitePath !== undefined &&
          storageBinding.sqlitePath !== null &&
          storageBinding.sqlitePath !== ':memory:' &&
          !meta.boundSqlitePath
        ) {
          patch.boundSqlitePath = storageBinding.sqlitePath;
        }
        if (
          typeof storageBinding.recoveryEpoch === 'string' &&
          storageBinding.recoveryEpoch.trim() &&
          !meta.recoveryEpoch
        ) {
          patch.recoveryEpoch = storageBinding.recoveryEpoch.trim();
          patch.recoveryEpochSeq = Number.isSafeInteger(storageBinding.recoveryEpochSeq) && storageBinding.recoveryEpochSeq >= 0
            ? storageBinding.recoveryEpochSeq
            : 0;
        }
        if (Object.keys(patch).length > 0) {
          catRepo.updateOrganizationMetadata(orgId, patch, now());
        }
      }

      if (seed) {
        const orderCount = Number(tx.get('SELECT COUNT(*) AS cnt FROM orders')?.cnt ?? 0);
        const poCount = Number(tx.get('SELECT COUNT(*) AS cnt FROM purchase_orders')?.cnt ?? 0);
        const meta = catRepo.getOrganizationMetadata(orgId);
        if (orderCount === 0 && poCount === 0 && !meta.seededDemoData) {
          seedInitialDemoRecords(tx, orgId, catalog, now());
          catRepo.updateOrganizationMetadata(orgId, { seededDemoData: true }, now());
        }
      }

      const finalMeta = catRepo.getOrganizationMetadata(orgId);
      lastNotifiedWriteCount = Number.isSafeInteger(finalMeta.businessWriteCount) ? finalMeta.businessWriteCount : 0;
    });

  if (isInTransaction(db)) {
    runInitialSeed();
  } else {
    const initBusyBudgetMs = Number(db?.pragmas?.busyTimeoutMs);
    retryOnSqliteBusy(runInitialSeed, {
      maxWaitMs:
        Number.isFinite(initBusyBudgetMs) && initBusyBudgetMs > 0
          ? initBusyBudgetMs
          : DEFAULT_BUSY_TIMEOUT_MS,
    });
  }

  function syncBusinessWriteIfNeeded() {
    if (typeof onBusinessWrite !== 'function') return;
    const meta = createCatalogRepository(db).getOrganizationMetadata(orgId);
    const count = Number.isSafeInteger(meta.businessWriteCount) ? meta.businessWriteCount : 0;
    if (count > lastNotifiedWriteCount) {
      onBusinessWrite({
        storageId: meta.storageId || storageBinding?.storageId || null,
        businessWriteCount: count,
        lastBusinessWriteAt: meta.lastBusinessWriteAt || null,
        lastBusinessWriteAction: meta.lastBusinessWriteAction || null,
        lastBusinessWriteId: meta.lastBusinessWriteId || null,
        recoveryEpoch: typeof meta.recoveryEpoch === 'string' && meta.recoveryEpoch.trim() ? meta.recoveryEpoch.trim() : null,
        recoveryEpochSeq: Number.isSafeInteger(meta.recoveryEpochSeq) && meta.recoveryEpochSeq >= 0 ? meta.recoveryEpochSeq : 0,
        schemaVersion: migrationResult.currentVersion,
      });
      lastNotifiedWriteCount = count;
    }
  }

  function runServiceTx(fn) {
    const out = withTransaction(db, fn);
    syncBusinessWriteIfNeeded();
    return out;
  }

  function seedInitialDemoRecords(tx, organizationId, activeCatalog, clock) {
    const ordersRepo = createOrdersRepository(tx);
    const payRepo = createPaymentsRepository(tx);
    const procRepo = createProcurementRepository(tx);
    const yesterday = offsetDate(bizDate(clock), -1);
    const seedAt = new Date(yesterday + 'T04:00:00Z');
    const seedIso = seedAt.toISOString();

    for (const [i, store] of (activeCatalog.stores || []).entries()) {
      const preferredProductId = i ? 'tomato-pho' : 'beef-pho';
      const positiveProduct = p => p.priceFen > 0 || (p.sizes || []).some(s => s.priceFen > 0);
      const product = activeCatalog.products.find(p => p.id === preferredProductId && positiveProduct(p))
        || activeCatalog.products.find(positiveProduct)
        || null;
      if (product) {
        const size = product.sizes.find(s => s.id === 'regular' && (product.priceFen + s.priceFen) > 0)
          || product.sizes.find(s => (product.priceFen + s.priceFen) > 0)
          || product.sizes[0];
        const toppingIds = product.toppings.some(t => t.id === 'egg') ? ['egg'] : [];
        const qty = i ? 3 : 2;
        const items = validateRetailItems([{ productId: product.id, sizeId: size.id, toppingIds, qty }], activeCatalog);
        const totalFen = safeSum(items.map(x => x.totalFen), '种子订单总金额');
        const orderNo = `HF${yesterday.slice(2).replaceAll('-', '')}-${String(i + 1).padStart(4, '0')}`;
        const pickupNo = 'A001';
        const orderId = randomUUID();

        const created = ordersRepo.createOrderWithItems({
          id: orderId,
          organizationId,
          storeId: store.id,
          orderNo,
          businessDate: yesterday,
          pickupNo,
          channel: 'mini',
          diningMode: 'takeaway',
          status: 'completed',
          paymentStatus: 'paid',
          subtotalFen: totalFen,
          discountFen: 0,
          totalFen,
          paidFen: totalFen,
          refundedFen: 0,
          isSimulated: true,
          paidAt: seedIso,
          completedAt: seedIso,
          ext: {
            clientId: 'demo-seed-' + store.id,
            requestId: 'demo-seed-order-' + store.id,
            diningType: 'pickup',
            tableNo: null,
            note: '',
            paidBusinessDate: yesterday,
            seed: true,
          },
          items: items.map((item, idx) => ({
            lineNo: idx + 1,
            productId: item.productId,
            variantId: `${item.productId}:size:${item.sizeId}`,
            productNameSnapshot: item.name,
            variantNameSnapshot: item.sizeName,
            unitPriceFen: item.unitFen,
            qty: item.qty,
            lineTotalFen: item.totalFen,
            optionsSnapshot: {
              sizeId: item.sizeId,
              sizeName: item.sizeName,
              toppingIds: item.toppingIds,
              toppingNames: item.toppingNames,
            },
          })),
        }, seedAt);

        payRepo.recordRetailPayment(organizationId, store.id, created, seedAt);
      }

      if (i === 0) {
        const supply = activeCatalog.supplies.find(s => s.id === 'rice-pho' && s.priceFen > 0)
          || activeCatalog.supplies.find(s => s.priceFen > 0)
          || null;
        if (supply) {
          const poItems = validateSupplyItems([{ productId: supply.id, qty: Math.max(2, supply.minimum) }], activeCatalog);
          const poTotalFen = safeSum(poItems.map(x => x.totalFen), '种子采购总金额');
          const quote = supplyQuote(store.id, seedAt, activeCatalog);
          const po = procRepo.createPurchaseOrder({
            organizationId,
            storeId: store.id,
            businessDate: yesterday,
            deliveryDate: quote.deliveryDate,
            approvalStatus: 'pending',
            paymentStatus: 'unpaid',
            deliveryStatus: 'await_pay',
            totalFen: poTotalFen,
            items: poItems,
            snapshot: {
              requestId: 'demo-seed-procurement',
              ...quote,
              deliveryAddress: store.address,
              apiDeliveryStatus: 'await_pay',
              events: [{ type: 'placed', at: seedIso, nodeId: null, note: '' }],
              seed: true,
            },
          }, seedAt);
          procRepo.ensureShipment(po.id, store.id, po.poNo, 'initial', {
            status: 'scheduled',
            plannedStart: quote.plannedStart,
            plannedEnd: quote.plannedEnd,
            routeSnapshot: quote.nodes,
          }, seedAt);
        }
      }
    }
  }

  function nextOrderNoOnTx(tx, businessDate) {
    const prefix = 'HF' + businessDate.slice(2).replaceAll('-', '') + '-';
    const count = Number(tx.get('SELECT COUNT(*) AS cnt FROM orders')?.cnt ?? 0);
    let seq = count + 1;
    while (tx.get('SELECT id FROM orders WHERE order_no = ?', [prefix + String(seq).padStart(4, '0')])) {
      seq += 1;
    }
    return prefix + String(seq).padStart(4, '0');
  }

  function nextPickupNoOnTx(tx, storeId, businessDate) {
    const rows = tx.all(
      "SELECT pickup_no FROM orders WHERE store_id = ? AND business_date = ? AND pickup_no LIKE 'A%'",
      [storeId, businessDate]
    );
    let maxSeq = 0;
    for (const r of rows) {
      const m = typeof r.pickup_no === 'string' ? r.pickup_no.match(/^A(\d+)$/) : null;
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    }
    return 'A' + String(maxSeq + 1).padStart(3, '0');
  }

  function expireTimedOutOrdersOnTx(tx, clock, { storeId = null } = {}) {
    const invRepo = createInventoryRepository(tx);
    const auditRepo = createAuditRepository(tx);
    const ts = clock.toISOString();
    const expiredEntries = invRepo.releaseExpiredReservations(clock, { storeId });

    // 同时检查超过 HOLD_MS 但尚未标 expired 的待付款订单（按实际时间戳比较，与 pendingExpired 口径一致）
    const cutoffMs = clock.getTime() - HOLD_MS;
    const pendingOrders = storeId
      ? tx.all(
          "SELECT id, store_id, order_no, created_at FROM orders WHERE store_id = ? AND status = 'pending_payment'",
          [storeId]
        )
      : tx.all(
          "SELECT id, store_id, order_no, created_at FROM orders WHERE status = 'pending_payment'"
        );
    const staleOrders = pendingOrders.filter(row => {
      const created = normalizeReservationExpiresAt(row.created_at);
      return Boolean(created && created.ms <= cutoffMs);
    });

    const expiredOrderIds = new Map();
    for (const item of expiredEntries) {
      expiredOrderIds.set(item.orderId, item.storeId);
    }
    for (const row of staleOrders) {
      expiredOrderIds.set(row.id, row.store_id);
    }

    const transitioned = [];
    for (const [orderId, sId] of expiredOrderIds.entries()) {
      const upd = tx.run(
        `UPDATE orders
            SET status = 'expired', cancelled_at = COALESCE(cancelled_at, ?), updated_at = ?
          WHERE id = ? AND store_id = ? AND status = 'pending_payment'`,
        [ts, ts, orderId, sId]
      );
      if (upd.changes === 1) {
        tx.run(
          `INSERT INTO order_events (
            id, order_id, store_id, event_type, from_status, to_status,
            actor_user_id, reason, payload_json, created_at
          ) VALUES (?, ?, ?, 'order.expired', 'pending_payment', 'expired', NULL, '支付超时自动取消并释放库存预占', '{}', ?)`,
          [randomUUID(), orderId, sId, ts]
        );
        auditRepo.appendAuditLog({
          organizationId: orgId,
          storeId: sId,
          actorUserId: null,
          actorLabel: 'system/timeout',
          action: 'order.expire',
          targetType: 'order',
          targetId: orderId,
          outcome: 'success',
          detail: { orderId, storeId: sId, reason: 'payment_timeout' },
        }, clock);
        transitioned.push({ orderId, storeId: sId });
      }
    }

    // 仅当本次超时处理真实变更了预占释放、订单状态或审计记录时，才在同事务内登记业务写入并更新恢复保护指纹
    if (expiredEntries.length > 0 || transitioned.length > 0) {
      createCatalogRepository(tx).recordBusinessWrite(orgId, 'order.expire', clock);
    }
    return transitioned;
  }

  /**
   * 将 SQLite 当前关系数据投影为与 JSON 模式兼容的视图结构，
   * 供 reports.mjs、双读勾稽与兼容读视图统一复用，零重复口径漂移。
   */
  function exportLegacyStateProjection(clock = now()) {
    return exportSqliteStateProjection(db, { catalog, now: clock, orgId });
  }

  return {
    dialect: 'sqlite',
    orgId,
    db,
    migrationResult,

    getRollbackGateStatus() {
      const catRepo = createCatalogRepository(db);
      const meta = catRepo.getOrganizationMetadata(orgId);
      const businessWriteCount = Number.isSafeInteger(meta.businessWriteCount) ? meta.businessWriteCount : 0;
      const locked = Boolean(meta.cutoverLocked) || businessWriteCount > 0;
      return {
        locked,
        rollbackAllowed: !locked,
        storageId: meta.storageId || storageBinding?.storageId || null,
        boundJsonPath: meta.boundJsonPath ?? storageBinding?.jsonPath ?? null,
        boundSqlitePath: meta.boundSqlitePath ?? storageBinding?.sqlitePath ?? null,
        businessWriteCount,
        lastBusinessWriteAt: meta.lastBusinessWriteAt || null,
        lastBusinessWriteAction: meta.lastBusinessWriteAction || null,
        lastBusinessWriteId: meta.lastBusinessWriteId || null,
        recoveryEpoch: typeof meta.recoveryEpoch === 'string' && meta.recoveryEpoch.trim() ? meta.recoveryEpoch.trim() : null,
        recoveryEpochSeq: Number.isSafeInteger(meta.recoveryEpochSeq) && meta.recoveryEpochSeq >= 0 ? meta.recoveryEpochSeq : 0,
        lastRecovery: meta.lastRecovery && typeof meta.lastRecovery === 'object' ? meta.lastRecovery : null,
        reason: locked
          ? (
              businessWriteCount > 0
                ? `SQLite 已产生 ${businessWriteCount} 次业务写入（最近一次：${meta.lastBusinessWriteAction || 'unknown'} @ ${meta.lastBusinessWriteAt || 'unknown'}），禁止回滚至 JSON 写入路径以防双写脑裂与丢单`
                : 'SQLite 环境已锁定正式切流保护（历史恢复或重导不得自动解除），禁止回滚至 JSON 写入路径'
            )
          : 'SQLite 尚未产生业务写入，允许安全回退至 JSON',
      };
    },

    exportLegacyStateProjection,

    expireTimedOutOrders(clock = now(), { storeId = null } = {}) {
      return runServiceTx(tx => expireTimedOutOrdersOnTx(tx, clock, { storeId }));
    },

    // ================= READ VIEWS =================

    getCatalogView(storeId, clock = now()) {
      const store = storeById(storeId || catalog.stores[0].id, catalog);
      const proj = exportLegacyStateProjection(clock);
      return {
        store,
        stores: catalog.stores,
        banner: proj.banner,
        ...computeVisibleCatalog(proj, store.id, catalog.products, clock, catalog),
      };
    },

    readPosIntent(scope, clock) {
      const {organizationId,storeId,userId,clientId,requestId} = scope;
      const namespace = buildIdempotencyNamespace({scope:'order.create',organizationId,actorUserId:userId});
      // The receipt and its ownership evidence are sampled in ONE SQLite statement.
      // Keep two candidate IDs: duplicate legacy requests must never choose an arbitrary order.
      const rows = db.all(`WITH candidates AS (
        SELECT * FROM orders WHERE organization_id=? AND store_id=? AND created_by_user_id=?
          AND channel='pos' AND json_extract(ext_json,'$.clientId')=? AND json_extract(ext_json,'$.requestId')=?
        LIMIT 2
      ), proof AS (
        SELECT id,status,response_status,response_body_json,business_type FROM idempotency_keys
        WHERE namespace=? AND idempotency_key=? AND scope='order.create' AND organization_id=?
          AND store_id IS NULL AND actor_user_id=?
      )
      SELECT o.*, k.id AS key_id,k.status AS key_status,k.response_status AS key_http,
        k.response_body_json AS key_body,k.business_type AS key_type,
        (SELECT json_group_array(json_object('productId',product_id,'name',product_name_snapshot,
          'sizeName',variant_name_snapshot,'options',options_snapshot_json,'unitFen',unit_price_fen,
          'totalFen',line_total_fen,'qty',qty) ORDER BY line_no)
         FROM order_items WHERE order_id=o.id AND store_id=o.store_id) AS receipt_items
      FROM (SELECT 1) LEFT JOIN candidates o ON 1 LEFT JOIN proof k ON 1`,
      [organizationId,storeId,userId,clientId,requestId,namespace,clientId+':'+requestId,organizationId,userId]);
      const unknown = {status:'unconfirmed'};
      if (rows.length !== 1) return unknown;
      const r = rows[0];
      const cached = parseJsonSafe(r.key_body,null);
      if (!r.id) {
        if (!r.key_id || (typeof cached?.storeId === 'string' && cached.storeId !== storeId)) return {status:'absent'};
        return unknown;
      }
      const ext=JSON.parse(r.ext_json);
      if (!ext || r.is_simulated !== 1 || r.customer_user_id !== null || ext.customerUserId != null || ext.demoAnonymous ||
          r.key_status !== 'completed' || r.key_http !== 200 || r.key_type !== 'order' ||
          cached?.id !== r.id || cached.storeId !== storeId || cached.clientId !== clientId ||
          cached.requestId !== requestId || cached.channel !== 'pos' || cached.customerUserId != null ||
          cached.demoAnonymous || (cached.createdByUserId != null && cached.createdByUserId !== userId)) return unknown;
      if (cached.number !== r.order_no || cached.pickupNo !== r.pickup_no || cached.createdAt !== r.created_at ||
          cached.businessDate !== r.business_date || cached.totalFen !== r.total_fen || cached.note !== ext.note ||
          cached.diningType !== ext.diningType || (cached.tableNo ?? null) !== (ext.tableNo ?? null)) return unknown;
      const paid = ['paid','preparing','ready','completed','refunded'].includes(r.status);
      const refunded = r.status === 'refunded';
      if (r.payment_status !== (refunded?'refunded':paid?'paid':'unpaid') ||
          r.paid_fen !== (paid?r.total_fen:0) || r.refunded_fen !== (refunded?r.total_fen:0)) return unknown;
      const items = JSON.parse(r.receipt_items).map(({options,...i}) => {
        const opts=JSON.parse(options);
        return {...i,sizeId:opts?.sizeId,toppingIds:opts?.toppingIds,toppingNames:opts?.toppingNames};
      });
      if (!Array.isArray(cached.items) || cached.items.length !== items.length ||
          items.some((it,i) => {
            const old=cached.items[i];
            return !old || ['productId','name','sizeId','sizeName','qty','unitFen','totalFen'].some(k=>old[k]!==it[k]) ||
              ['toppingIds','toppingNames'].some(k=>!Array.isArray(it[k]) || !Array.isArray(old[k]) ||
                it[k].length!==old[k].length || it[k].some((v,n)=>v!==old[k][n]));
          })) return unknown;
      return posReceipt({id:r.id,number:r.order_no,storeId,clientId,requestId,channel:'pos',
        createdByUserId:r.created_by_user_id, status:r.status,totalFen:r.total_fen,items,
        businessDate:r.business_date,createdAt:r.created_at,updatedAt:r.updated_at,paidAt:r.paid_at,
        cancelledAt:r.cancelled_at,completedAt:r.completed_at,refundedAt:ext.refundedAt,
        pickupNo:r.pickup_no,diningType:ext.diningType,tableNo:ext.tableNo,note:ext.note},scope,clock);
    },

    listOrders({ who, storeId = null, clientId = null, channel = null }, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      const isAuthenticatedCustomer = Boolean(who?.authenticated && who.role === 'customer' && who.userId);
      const isAnonymousCustomer = !who?.authenticated && who?.role === 'customer';
      const list = proj.orders.filter(x => {
        if (isAuthenticatedCustomer) {
          if (x.channel !== 'mini') return false;
          if (x.customerUserId !== who.userId) return false;
        } else if (isAnonymousCustomer) {
          if (x.channel !== 'mini') return false;
          if (x.customerUserId) return false;
          if (clientId && x.clientId !== clientId) return false;
        } else {
          if (clientId && x.clientId !== clientId) return false;
        }
        if (storeId && x.storeId !== storeId) return false;
        if (channel && x.channel !== channel) return false;
        return true;
      });
      return {
        orders: [...list].reverse().map(order => pendingExpired(order, clock) ? { ...order, status: 'expired' } : order),
      };
    },

    getStoreOperationsView(storeId, clock = now()) {
      storeById(storeId, catalog);
      const proj = exportLegacyStateProjection(clock);
      const ops = { storeId, ...proj.storeOps[storeId] };
      const view = computeVisibleCatalog(proj, storeId, catalog.products, clock, catalog);
      const inv = computeInventoryView(proj, storeId, clock, catalog);
      return {
        ...ops,
        stockGrams: view.stockGrams,
        products: view.products,
        lowStockItems: inv.lowStockItems,
        lowStockCount: inv.lowStockCount,
        ingredients: inv.ingredients,
      };
    },

    getProcurementView(storeId, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      return {
        ...computeSupplyView(proj, storeId, clock, catalog),
        inventory: computeInventoryView(proj, storeId, clock, catalog),
      };
    },

    getSupplyPayables(storeId = null, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      return computeSupplyPayables(proj, storeId, clock, catalog);
    },

    getSupplyOverview(who, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      const v = computeSupplyView(proj, null, clock, catalog);
      if (!hasPermission(who, 'supply:read') && hasPermission(who, 'supply:read_logistics')) {
        return {
          stores: catalog.stores,
          orders: v.orders.filter(x => ['in_transit', 'delivered'].includes(x.deliveryStatus)).map(publicLogistics),
        };
      }
      return {
        orders: v.orders,
        products: v.products,
        stores: catalog.stores,
        inventory: catalog.stores.map(x => computeInventoryView(proj, x.id, clock, catalog)),
        lowStockAlerts: computeHqLowStockSummary(proj, clock, catalog),
        accountsPayable: v.accountsPayable,
        discrepancies: v.discrepancies,
      };
    },

    getHqView(date, clock = now()) {
      // Catalog controls active dashboard cards only. All authoritative org facts,
      // including the history of a store removed from the catalog, remain visible.
      const ownedStoreIds = new Set(db.all('SELECT id FROM stores WHERE organization_id = ?', [orgId]).map(r => r.id));
      const scopedCatalog = { ...catalog, stores: catalog.stores.filter(store => ownedStoreIds.has(store.id)) };
      const proj = exportSqliteStateProjection(db, { catalog: scopedCatalog, now: clock, orgId, organizationOnly: true });
      return computeHqView(proj, date || bizDate(clock), scopedCatalog);
    },

    getReportsView(options = {}, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      return buildReportsView(proj, options, clock, catalog);
    },

    exportReportCsv(type, options = {}, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      return exportReportCsv(proj, type, options, clock, catalog);
    },

    getInventoryView(storeId, clock = now()) {
      const proj = exportLegacyStateProjection(clock);
      return computeInventoryView(proj, storeId, clock, catalog);
    },

    // ================= TRANSACTIONAL WRITES =================

    createOrder(who, body, clock = now(), { session = null, idempotencyKey = null, demoAnonymous = false } = {}) {
      const { storeId, clientId, requestId, channel = 'mini', note = '', diningType = 'pickup', tableNo } = body;
      storeById(storeId, catalog);
      const customerUserId = who?.authenticated && who.role === 'customer' && who.userId ? who.userId : null;
      const effectiveClientId = clientId || (customerUserId ? `usr-${customerUserId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)}` : '');
      requireThat(validId(effectiveClientId) && validId(requestId), '客户端或请求编号无效', 400);
      requireThat(channel === 'mini' || channel === 'pos', '订单渠道不支持', 400);
      requireThat(diningType === 'dine_in' || diningType === 'pickup', '就餐方式仅支持堂食或自提', 400);
      let normalizedTableNo = null;
      if (diningType === 'dine_in') {
        requireThat(typeof tableNo === 'string' && tableNo.trim().length >= 1 && tableNo.trim().length <= 20, '堂食请填写桌号（1–20 字）', 400);
        normalizedTableNo = tableNo.trim();
      } else if (tableNo !== undefined && tableNo !== null && tableNo !== '') {
        requireThat(typeof tableNo === 'string' && tableNo.trim().length <= 20, '桌号格式无效', 400);
        normalizedTableNo = null;
      }
      const items = validateRetailItems(body.items, catalog);
      const noteText = shortText(note, 120);
      const totalFen = safeSum(items.map(i => i.totalFen), '订单总金额');
      requireThat(totalFen > 0, '本阶段不支持零金额订单，订单总金额必须大于 0 分', 400, 'ZERO_AMOUNT_NOT_ALLOWED');
      requireThat(totalFen <= MAX_ORDER_TOTAL_FEN, '订单总金额超出安全上限', 400);

      const explicitKey = normalizeOptionalKey(idempotencyKey);
      const day = bizDate(clock);
      const expiresAtIso = new Date(clock.getTime() + HOLD_MS).toISOString();

      return runServiceTx(tx => {
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const ordersRepo = createOrdersRepository(tx);
        const invRepo = createInventoryRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        // P1-04：显式与隐式幂等键统一绑定内部 User ID（ownerActorId），彻底隔离跨顾客/匿名/员工幂等重放
        const ownerActorId = customerUserId || actorUserId || null;
        const idemInput = {
          scope: 'order.create',
          businessType: 'order',
          idempotencyKey: explicitKey || `${effectiveClientId}:${requestId}`,
          organizationId: orgId,
          storeId: explicitKey ? storeId : null,
          actorUserId: ownerActorId,
          payload: {
            clientId: effectiveClientId,
            requestId,
            storeId,
            channel,
            diningType,
            tableNo: normalizedTableNo,
            note: noteText,
            items,
          },
        };

        const assertOrderReplayAccess = apiOrder => {
          if (customerUserId) {
            if (apiOrder.customerUserId !== customerUserId || apiOrder.channel !== 'mini') {
              const err = new Fault('无权访问其他顾客的订单', 403);
              err.code = 'ORDER_OWNERSHIP_DENIED';
              throw err;
            }
          } else if (demoAnonymous || !who?.authenticated) {
            if (apiOrder.customerUserId || apiOrder.channel !== 'mini') {
              const err = new Fault('匿名会话不可访问已绑定内部用户的订单', 403);
              err.code = 'ORDER_OWNERSHIP_DENIED';
              throw err;
            }
          } else {
            authorize(who, 'orders:create', { storeId: apiOrder.storeId, message: '无权访问该门店订单' });
          }
        };

        // 重放与新下单前均先统一执行超时订单过期处理与库存预占释放，确保已超时订单不会被误返回为 pending_payment
        expireTimedOutOrdersOnTx(tx, clock, { storeId });

        const executed = idemRepo.executeInTransaction(idemInput, innerTx => {
          // 若显式幂等键不同但同一归属主体的 (clientId, requestId) 已被既有订单占用，按归属隔离复核同参重放/异参 409
          let existingByReq = null;
          if (customerUserId) {
            existingByReq = innerTx.get(
              `SELECT id FROM orders
                WHERE customer_user_id = ?
                  AND json_extract(ext_json, '$.clientId') = ?
                  AND json_extract(ext_json, '$.requestId') = ?
                LIMIT 1`,
              [customerUserId, effectiveClientId, requestId]
            );
          } else if (demoAnonymous || !who?.authenticated) {
            existingByReq = innerTx.get(
              `SELECT id FROM orders
                WHERE customer_user_id IS NULL
                  AND created_by_user_id IS NULL
                  AND json_extract(ext_json, '$.clientId') = ?
                  AND json_extract(ext_json, '$.requestId') = ?
                LIMIT 1`,
              [effectiveClientId, requestId]
            );
          } else {
            existingByReq = innerTx.get(
              `SELECT id FROM orders
                WHERE customer_user_id IS NULL
                  AND created_by_user_id IS ?
                  AND json_extract(ext_json, '$.clientId') = ?
                  AND json_extract(ext_json, '$.requestId') = ?
                LIMIT 1`,
              [actorUserId, effectiveClientId, requestId]
            );
          }
          if (existingByReq) {
            const existingApi = toApiOrder(createOrdersRepository(innerTx).getOrderById(existingByReq.id));
            assertOrderReplayAccess(existingApi);
            requireThat(
              existingApi.storeId === storeId &&
                existingApi.channel === channel &&
                (existingApi.diningType || 'pickup') === diningType &&
                (existingApi.tableNo ?? null) === normalizedTableNo &&
                existingApi.note === noteText &&
                JSON.stringify(existingApi.items) === JSON.stringify(items),
              '请求编号已使用，请刷新重试',
              409
            );
            return { responseStatus: 200, responseBody: existingApi };
          }

          const validProductIds = new Set(catalog.products.map(p => p.id));
          const ops = catRepo.getStoreOps(storeId, validProductIds);
          requireThat(ops && ops.isOpen, '当前门店已打烊，暂不接单', 409, 'STORE_CLOSED');
          const soldOutSet = new Set(ops.soldOutProductIds);
          const blockedItem = items.find(i => soldOutSet.has(i.productId));
          requireThat(
            !blockedItem,
            blockedItem ? `商品「${blockedItem.name}」已售罄，暂不可下单` : '商品已售罄',
            409,
            'PRODUCT_SOLD_OUT'
          );

          const orderId = randomUUID();
          const orderNo = nextOrderNoOnTx(innerTx, day);
          const pickupNo = nextPickupNoOnTx(innerTx, storeId, day);

          const created = ordersRepo.createOrderWithItems({
            id: orderId,
            organizationId: orgId,
            storeId,
            orderNo,
            businessDate: day,
            pickupNo,
            channel,
            diningMode: diningType === 'dine_in' ? 'dine_in' : 'takeaway',
            customerUserId,
            createdByUserId: actorUserId,
            status: 'pending_payment',
            paymentStatus: 'unpaid',
            subtotalFen: totalFen,
            discountFen: 0,
            totalFen,
            paidFen: 0,
            refundedFen: 0,
            isSimulated: true,
            ext: {
              clientId: effectiveClientId,
              requestId,
              diningType,
              tableNo: normalizedTableNo,
              note: noteText,
              ...(customerUserId ? { customerUserId } : {}),
              ...(demoAnonymous ? { demoAnonymous: true } : {}),
            },
            items: items.map((item, idx) => ({
              lineNo: idx + 1,
              productId: item.productId,
              variantId: `${item.productId}:size:${item.sizeId}`,
              productNameSnapshot: item.name,
              variantNameSnapshot: item.sizeName,
              unitPriceFen: item.unitFen,
              qty: item.qty,
              lineTotalFen: item.totalFen,
              optionsSnapshot: {
                sizeId: item.sizeId,
                sizeName: item.sizeName,
                toppingIds: item.toppingIds,
                toppingNames: item.toppingNames,
              },
            })),
          }, clock);

          const usage = consumeOrderUsage({ items }, catalog);
          invRepo.reserveOrderUsage(orgId, storeId, orderId, usage, expiresAtIso, catalog, clock);

          const apiOrder = toApiOrder(created);
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'order.create',
            targetType: 'order',
            targetId: orderId,
            requestId,
            outcome: 'success',
            detail: {
              orderId,
              orderNumber: apiOrder.number,
              storeId,
              channel,
              diningType,
              totalFen,
              itemCount: items.length,
            },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'order.create', clock);

          return { responseStatus: 200, responseBody: apiOrder };
        }, clock);

        // 1) 未传显式幂等键的旧客户端重放下单：返回订单当前最新持久化状态（如 paid / refunded / expired）；
        // 2) 携带显式幂等键重放时，若订单已超时过期，同样必须返回最新 expired 状态（绝不返回陈旧 pending_payment）；
        // 3) P1-04：返回任何已有订单前强制重新校验订单所有者与访问权限。
        if (executed.replayed && executed.responseBody?.id) {
          let latest = ordersRepo.getOrderById(executed.responseBody.id);
          if (latest) {
            const latestApi = toApiOrder(latest);
            assertOrderReplayAccess(latestApi);
            if (latest.status === 'pending_payment' && pendingExpired(latestApi, clock)) {
              expireTimedOutOrdersOnTx(tx, clock, { storeId: latest.storeId });
              latest = ordersRepo.getOrderById(executed.responseBody.id);
            }
            if (latest && (!explicitKey || latest.status === 'expired')) {
              return toApiOrder(latest);
            }
          }
          assertOrderReplayAccess(executed.responseBody);
        }
        return executed.responseBody;
      });
    },

    payOrder(who, orderId, body = {}, clock = now(), { session = null, idempotencyKey = null, demoMode = true } = {}) {
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      // 1) 先只读查询并完成权限与归属校验，严禁越权请求触发任何数据库状态变更
      const preOrder = createOrdersRepository(db).getOrderById(orderId);
      requireThat(preOrder, '订单不存在', 404);
      const preApi = toApiOrder(preOrder);

      if (who?.authenticated && who.role === 'customer' && who.userId) {
        authorize(who, 'orders:pay_own', { message: '顾客无权执行订单支付' });
        if (preApi.channel !== 'mini' || preApi.customerUserId !== who.userId) {
          const err = new Fault('顾客仅可支付本人账号创建的点单渠道订单', 403);
          err.code = 'ORDER_OWNERSHIP_DENIED';
          throw err;
        }
      } else if (!who?.authenticated && who?.role === 'customer') {
        if (!demoMode) {
          const err = new Fault('非演示模式下顾客支付须先登录顾客会话', 401);
          err.code = 'CUSTOMER_AUTH_REQUIRED';
          throw err;
        }
        const ownDemoMini = preApi.channel === 'mini'
          && !preApi.customerUserId
          && typeof body.clientId === 'string'
          && body.clientId === preApi.clientId;
        if (!ownDemoMini) {
          const err = new Fault('顾客仅可支付本人的点单渠道订单', 403);
          err.code = 'ORDER_OWNERSHIP_DENIED';
          throw err;
        }
      } else {
        authorize(who, 'orders:pay', { storeId: preOrder.storeId, message: '无权操作该门店订单付款' });
      }

      // 2) 权限通过后再清理该订单可能已超时的预占（独立短事务落库 expired 并同步业务写入清单，防止后续 409 回滚丢失超时状态）
      const hasExpiredActiveResv = preOrder.status === 'pending_payment' && db.all(
        `SELECT expires_at FROM inventory_reservations
          WHERE order_id = ? AND store_id = ? AND status = 'active'`,
        [preOrder.id, preOrder.storeId]
      ).some(r => isReservationExpired(r.expires_at, clock));
      if (preOrder.status === 'pending_payment' && (pendingExpired(preApi, clock) || hasExpiredActiveResv)) {
        runServiceTx(tx => {
          expireTimedOutOrdersOnTx(tx, clock, { storeId: preOrder.storeId });
        });
      }

      return runServiceTx(tx => {
        const ordersRepo = createOrdersRepository(tx);
        const invRepo = createInventoryRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const existingOrder = ordersRepo.getOrderById(orderId);
        requireThat(existingOrder, '订单不存在', 404);
        const existingApi = toApiOrder(existingOrder);

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const paymentIntentIdemKey = explicitKey
          ? `${actorUserId || 'anonymous'}:${explicitKey}`
          : null;

        const performPay = innerTx => {
          const curOrder = createOrdersRepository(innerTx).getOrderById(orderId);
          const curApi = toApiOrder(curOrder);
          if (['paid', 'preparing', 'ready', 'completed'].includes(curOrder.status)) {
            return { responseStatus: 200, responseBody: curApi };
          }
          if (curOrder.status === 'expired' || pendingExpired(curApi, clock)) {
            throw new Fault('订单已过库存保留时间，请重新下单', 409);
          }
          requireThat(curOrder.status === 'pending_payment', '该订单不能支付', 409);

          invRepo.consumeOrderReservations(orgId, curOrder.storeId, curOrder, clock, actorLabelFromWho(who, session));
          const payResult = payRepo.recordRetailPayment(orgId, curOrder.storeId, curOrder, clock, {
            idempotencyKey: paymentIntentIdemKey,
          });

          const ts = clock.toISOString();
          const day = bizDate(clock);
          const nextExt = {
            ...(curOrder.ext || {}),
            paidBusinessDate: day,
          };
          innerTx.run(
            `UPDATE orders
                SET status = 'paid',
                    payment_status = 'paid',
                    paid_fen = total_fen,
                    paid_at = ?,
                    ext_json = ?,
                    updated_at = ?
              WHERE id = ? AND store_id = ? AND status = 'pending_payment'`,
            [ts, JSON.stringify(nextExt), ts, curOrder.id, curOrder.storeId]
          );
          innerTx.run(
            `INSERT INTO order_events (
              id, order_id, store_id, event_type, from_status, to_status,
              actor_user_id, reason, payload_json, created_at
            ) VALUES (?, ?, ?, 'order.paid', 'pending_payment', 'paid', ?, '模拟付款成功', ?, ?)`,
            [randomUUID(), curOrder.id, curOrder.storeId, actorUserId, JSON.stringify({ paymentTransactionId: payResult.paymentTransactionId, simulated: true }), ts]
          );

          const updatedApi = toApiOrder(createOrdersRepository(innerTx).getOrderById(orderId));
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: curOrder.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'order.pay',
            targetType: 'order',
            targetId: curOrder.id,
            outcome: 'success',
            detail: {
              orderId: curOrder.id,
              orderNumber: curOrder.orderNo,
              storeId: curOrder.storeId,
              totalFen: curOrder.totalFen,
              paidBusinessDate: day,
              simulated: true,
            },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'order.pay', clock);
          return { responseStatus: 200, responseBody: updatedApi };
        };

        if (explicitKey) {
          const executed = idemRepo.executeInTransaction({
            scope: 'order.pay',
            businessType: 'payment',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: existingOrder.storeId,
            actorUserId,
            payload: { orderId, clientId: body?.clientId ?? null },
          }, performPay, clock);
          return executed.responseBody;
        }

        // 无显式幂等键时，先校验当前订单状态机（避免已退款/已取消/已过期订单误重放 auto 键），仅待支付订单登记 auto 幂等键
        if (['paid', 'preparing', 'ready', 'completed'].includes(existingOrder.status)) {
          return existingApi;
        }
        if (existingOrder.status === 'expired' || pendingExpired(existingApi, clock)) {
          throw new Fault('订单已过库存保留时间，请重新下单', 409);
        }
        requireThat(existingOrder.status === 'pending_payment', '该订单不能支付', 409);
        const executed = idemRepo.executeInTransaction({
          scope: 'order.pay',
          businessType: 'payment',
          idempotencyKey: `auto:order.pay:${orderId}`,
          organizationId: orgId,
          storeId: existingOrder.storeId,
          actorUserId: null,
          payload: { orderId },
        }, performPay, clock);
        return executed.responseBody;
      });
    },

    refundOrder(who, orderId, body = {}, clock = now(), { session = null, idempotencyKey = null } = {}) {
      authorize(who, 'orders:refund', { message: '无权执行订单退款（需要 orders:refund 权限）' });
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const ordersRepo = createOrdersRepository(tx);
        const invRepo = createInventoryRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const existingOrder = ordersRepo.getOrderById(orderId);
        requireThat(existingOrder, '订单不存在', 404);
        authorize(who, 'orders:refund', { storeId: existingOrder.storeId, message: '不能操作此门店的订单退款' });

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const reason = typeof body?.reason === 'string' ? shortText(body.reason, 120) : '';

        const performRefund = innerTx => {
          const curOrder = createOrdersRepository(innerTx).getOrderById(orderId);
          const curApi = toApiOrder(curOrder);
          const wasAlreadyRefunded = curOrder.status === 'refunded';
          const priorStatus = wasAlreadyRefunded ? (curOrder.ext?.refundedFromStatus || 'paid') : curOrder.status;

          if (wasAlreadyRefunded) {
            return {
              responseStatus: 200,
              responseBody: {
                order: curApi,
                auditDetail: {
                  orderId: curApi.id,
                  orderNumber: curApi.number,
                  storeId: curApi.storeId,
                  totalFen: curApi.totalFen,
                  priorStatus,
                  alreadyRefunded: true,
                  inventoryRestored: Boolean(curApi.inventoryRestored),
                  inventoryReturnReason: curApi.inventoryReturnReason || null,
                },
              },
            };
          }

          requireThat(['paid', 'preparing', 'ready', 'completed'].includes(curOrder.status), '只有已支付订单可退款', 409);

          const hasDeduct = Boolean(
            innerTx.get(
              "SELECT id FROM inventory_movements WHERE store_id = ? AND source_type = 'order' AND source_id = ? AND movement_type = 'order_deduct' LIMIT 1",
              [curOrder.storeId, curOrder.id]
            )
          );
          const canRestore = canRestoreRetailOnRefund({ status: 'refunded', refundedFromStatus: priorStatus }, priorStatus);
          const willRestore = canRestore && hasDeduct;

          const refundRec = payRepo.recordRetailRefund(orgId, curOrder.storeId, curOrder, {
            reason,
            inventoryRestored: willRestore,
            actorUserId,
          }, clock);

          const restoredNow = willRestore
            ? invRepo.restoreOrderInventoryOnRefund(orgId, curOrder.storeId, curOrder, refundRec.refundId, clock, actorLabelFromWho(who, session))
            : false;

          const inventoryReturnReason = restoredNow
            ? 'unmade_auto_restored'
            : (canRestore ? 'no_inventory_debit' : 'prepared_no_auto_restore');

          const ts = clock.toISOString();
          const day = bizDate(clock);
          const nextExt = {
            ...(curOrder.ext || {}),
            refundedAt: ts,
            refundedBusinessDate: day,
            refundedFromStatus: priorStatus,
            inventoryRestored: restoredNow,
            inventoryReturnReason,
          };
          innerTx.run(
            `UPDATE orders
                SET status = 'refunded',
                    payment_status = 'refunded',
                    refunded_fen = paid_fen,
                    ext_json = ?,
                    updated_at = ?
              WHERE id = ? AND store_id = ?`,
            [JSON.stringify(nextExt), ts, curOrder.id, curOrder.storeId]
          );
          innerTx.run(
            `INSERT INTO order_events (
              id, order_id, store_id, event_type, from_status, to_status,
              actor_user_id, reason, payload_json, created_at
            ) VALUES (?, ?, ?, 'order.refunded', ?, 'refunded', ?, ?, ?, ?)`,
            [
              randomUUID(),
              curOrder.id,
              curOrder.storeId,
              priorStatus,
              actorUserId,
              reason || '订单模拟退款',
              JSON.stringify({ refundId: refundRec.refundId, inventoryRestored: restoredNow, inventoryReturnReason }),
              ts,
            ]
          );

          const updatedApi = toApiOrder(createOrdersRepository(innerTx).getOrderById(orderId));
          const auditDetail = {
            orderId: updatedApi.id,
            orderNumber: updatedApi.number,
            storeId: updatedApi.storeId,
            totalFen: updatedApi.totalFen,
            priorStatus,
            alreadyRefunded: false,
            inventoryRestored: Boolean(updatedApi.inventoryRestored),
            inventoryReturnReason: updatedApi.inventoryReturnReason || null,
          };
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: updatedApi.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'order.refund',
            targetType: 'order',
            targetId: updatedApi.id,
            resourceReference: trustedSystemAuditReference('order', updatedApi.id),
            outcome: 'success',
            detail: auditDetail,
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'order.refund', clock);

          return {
            responseStatus: 200,
            responseBody: { order: updatedApi, auditDetail },
          };
        };

        if (explicitKey) {
          const executed = idemRepo.executeInTransaction({
            scope: 'order.refund',
            businessType: 'refund',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: existingOrder.storeId,
            actorUserId,
            payload: { orderId, reason },
          }, performRefund, clock);
          return executed.responseBody;
        }

        if (existingOrder.status === 'refunded') {
          const curApi = toApiOrder(existingOrder);
          const priorStatus = existingOrder.ext?.refundedFromStatus || 'paid';
          const auditDetail = {
            orderId: curApi.id,
            orderNumber: curApi.number,
            storeId: curApi.storeId,
            totalFen: curApi.totalFen,
            priorStatus,
            alreadyRefunded: true,
            inventoryRestored: Boolean(curApi.inventoryRestored),
            inventoryReturnReason: curApi.inventoryReturnReason || null,
          };
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: curApi.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'order.refund',
            targetType: 'order',
            targetId: curApi.id,
            resourceReference: trustedSystemAuditReference('order', curApi.id),
            outcome: 'success',
            detail: auditDetail,
          }, clock);
          return { order: curApi, auditDetail };
        }

        const executed = idemRepo.executeInTransaction({
          scope: 'order.refund',
          businessType: 'refund',
          idempotencyKey: `auto:order.refund:${orderId}`,
          organizationId: orgId,
          storeId: existingOrder.storeId,
          actorUserId: null,
          payload: { orderId },
        }, performRefund, clock);
        return executed.responseBody;
      });
    },

    changeOrderStatus(who, orderId, body = {}, clock = now(), { session = null } = {}) {
      authorize(who, 'orders:status', { message: '无权操作门店订单状态' });
      return runServiceTx(tx => {
        const ordersRepo = createOrdersRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);

        const existing = ordersRepo.getOrderById(orderId);
        requireThat(existing, '订单不存在', 404);
        authorize(who, 'orders:status', { storeId: existing.storeId, message: '不能操作此门店的订单' });
        const status = body.status;
        if (existing.status === status) return toApiOrder(existing);
        const allowedNext = { paid: 'preparing', preparing: 'ready', ready: 'completed' };
        requireThat(typeof status === 'string' && allowedNext[existing.status] === status, '不能跳过订单状态', 409);

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const ts = clock.toISOString();
        tx.run(
          `UPDATE orders
              SET status = ?,
                  completed_at = CASE WHEN ? = 'completed' THEN ? ELSE completed_at END,
                  updated_at = ?
            WHERE id = ? AND store_id = ?`,
          [status, status, ts, ts, existing.id, existing.storeId]
        );
        tx.run(
          `INSERT INTO order_events (
            id, order_id, store_id, event_type, from_status, to_status,
            actor_user_id, reason, payload_json, created_at
          ) VALUES (?, ?, ?, 'order.status_changed', ?, ?, ?, '', '{}', ?)`,
          [randomUUID(), existing.id, existing.storeId, existing.status, status, actorUserId, ts]
        );
        auditRepo.appendAuditLog({
          organizationId: orgId,
          storeId: existing.storeId,
          actorUserId,
          actorLabel: actorLabelFromWho(who, session),
          action: 'order.status.change',
          targetType: 'order',
          targetId: existing.id,
          outcome: 'success',
          detail: { orderId: existing.id, fromStatus: existing.status, toStatus: status },
        }, clock);
        catRepo.recordBusinessWrite(orgId, 'order.status.change', clock);
        return toApiOrder(ordersRepo.getOrderById(orderId));
      });
    },

    setStoreStatus(who, body, clock = now(), { session = null } = {}) {
      const requestedStoreId = typeof body?.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
      const decision = authorize(who, 'store:status', { storeId: requestedStoreId, message: '营业状态开关仅供已授权本店管理员操作' });
      const targetStoreId = requestedStoreId || who.storeId || (decision.storeIds && decision.storeIds[0]);
      requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
      authorize(who, 'store:status', { storeId: targetStoreId, message: '不能操作其他门店的营业状态' });
      storeById(targetStoreId, catalog);
      requireThat(body && typeof body.isOpen === 'boolean', '请选择有效的营业状态（营业中或已打烊）', 400);

      return runServiceTx(tx => {
        const catRepo = createCatalogRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const validProductIds = new Set(catalog.products.map(p => p.id));
        const previousIsOpen = catRepo.getStoreOps(targetStoreId, validProductIds).isOpen;
        const nextOps = catRepo.setStoreOpenStatus(targetStoreId, body.isOpen, who.username, clock);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const auditDetail = {
          storeId: nextOps.storeId,
          previousIsOpen,
          isOpen: nextOps.isOpen,
        };
        auditRepo.appendAuditLog({
          organizationId: orgId,
          storeId: nextOps.storeId,
          actorUserId,
          actorLabel: actorLabelFromWho(who, session),
          permissionCode: 'store:status',
          action: 'store.status.change',
          targetType: 'store',
          targetId: nextOps.storeId,
          outcome: 'success',
          detail: auditDetail,
        }, clock);
        catRepo.recordBusinessWrite(orgId, 'store.status.change', clock);
        return { result: nextOps, auditDetail };
      });
    },

    setProductSoldOut(who, body, clock = now(), { session = null } = {}) {
      const requestedStoreId = typeof body?.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
      const decision = authorize(who, 'store:soldout', { storeId: requestedStoreId, message: '商品手动售罄仅供已授权本店账号操作' });
      const targetStoreId = requestedStoreId || who.storeId || (decision.storeIds && decision.storeIds[0]);
      requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
      authorize(who, 'store:soldout', { storeId: targetStoreId, message: '不能操作其他门店的商品售罄状态' });
      storeById(targetStoreId, catalog);
      requireThat(body && typeof body.productId === 'string' && body.productId.trim().length > 0, '请选择商品', 400);
      requireThat(typeof body.soldOut === 'boolean', '请指定售罄状态', 400);
      const product = catalog.products.find(p => p.id === body.productId);
      requireThat(product, '商品不存在或已下架', 404);

      return runServiceTx(tx => {
        const catRepo = createCatalogRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const nextOps = catRepo.setProductSoldOut(targetStoreId, product.id, body.soldOut, who.username, clock, orgId);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        auditRepo.appendAuditLog({
          organizationId: orgId,
          storeId: targetStoreId,
          actorUserId,
          actorLabel: actorLabelFromWho(who, session),
          permissionCode: 'store:soldout',
          action: 'store.sold_out.change',
          targetType: 'store_product',
          targetId: `${targetStoreId}:${product.id}`,
          outcome: 'success',
          detail: { storeId: targetStoreId, productId: product.id, soldOut: body.soldOut },
        }, clock);
        catRepo.recordBusinessWrite(orgId, 'store.sold_out.change', clock);
        return { storeId: targetStoreId, productId: product.id, soldOut: body.soldOut, ...nextOps };
      });
    },

    // ================= PROCUREMENT / SUPPLY =================

    placeSupplyOrder(who, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const requestedStoreId = typeof body?.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
      const decision = authorize(who, 'procurement:create', { storeId: requestedStoreId, message: '采购仅供已授权门店账号使用' });
      const storeId = requestedStoreId || who.storeId || (decision.storeIds && decision.storeIds[0]);
      requireThat(Boolean(storeId), '缺少有效的采购门店范围', 403);
      authorize(who, 'procurement:create', { storeId, message: '不能跨店提交采购单' });
      storeById(storeId, catalog);
      requireThat(validId(body.requestId), '请求编号无效', 400);
      const items = validateSupplyItems(body.items, catalog);
      const totalFen = safeSum(items.map(i => i.totalFen), '采购单总金额');
      requireThat(totalFen > 0, '本阶段不支持零金额采购单，采购单总金额必须大于 0 分', 400, 'ZERO_AMOUNT_NOT_ALLOWED');
      requireThat(totalFen <= MAX_ORDER_TOTAL_FEN, '采购单总金额超出安全上限', 400);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const executed = idemRepo.executeInTransaction({
          scope: 'purchase.create',
          businessType: 'purchase',
          idempotencyKey: explicitKey || body.requestId,
          organizationId: orgId,
          storeId,
          actorUserId: explicitKey ? actorUserId : null,
          payload: {
            requestId: body.requestId,
            storeId,
            items: items.map(({ productId, qty, unitFen, totalFen: tf }) => ({ productId, qty, unitFen, totalFen: tf })),
          },
        }, innerTx => {
          const existingPoRow = innerTx.get(
            `SELECT id FROM purchase_orders
              WHERE store_id = ? AND json_extract(snapshot_json, '$.requestId') = ?
              LIMIT 1`,
            [storeId, body.requestId]
          );
          if (existingPoRow) {
            const existingPo = toApiPurchaseOrder(procRepo.getById(existingPoRow.id, storeId), clock, catalog);
            const expectedItems = items.map(({ productId, name, unit, qty, unitFen, totalFen: tf }) => ({
              productId, name, unit, qty, unitFen, totalFen: tf,
            }));
            requireThat(JSON.stringify(existingPo.items) === JSON.stringify(expectedItems), '请求编号已使用，请刷新重试', 409);
            return { responseStatus: 200, responseBody: existingPo };
          }
          const quote = supplyQuote(storeId, clock, catalog);
          const day = bizDate(clock);
          const ts = clock.toISOString();
          const po = procRepo.createPurchaseOrder({
            organizationId: orgId,
            storeId,
            businessDate: day,
            deliveryDate: quote.deliveryDate,
            approvalStatus: 'pending',
            paymentStatus: 'unpaid',
            deliveryStatus: 'await_pay',
            totalFen,
            createdByUserId: actorUserId,
            items,
            snapshot: {
              requestId: body.requestId,
              ...quote,
              deliveryAddress: storeById(storeId, catalog).address,
              apiDeliveryStatus: 'await_pay',
              createdByUserId: actorUserId,
              createdByUsername: who.username || null,
              events: [{ type: 'placed', at: ts, nodeId: null, note: '' }],
            },
          }, clock);

          procRepo.ensureShipment(po.id, storeId, po.poNo, 'initial', {
            status: 'scheduled',
            plannedStart: quote.plannedStart,
            plannedEnd: quote.plannedEnd,
            routeSnapshot: quote.nodes,
          }, clock);

          const apiPo = toApiPurchaseOrder(procRepo.getById(po.id), clock, catalog);
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'supply.order.create',
            targetType: 'purchase_order',
            targetId: po.id,
            requestId: body.requestId,
            outcome: 'success',
            detail: { orderId: po.id, orderNumber: po.poNo, storeId, totalFen },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'supply.order.create', clock);
          return { responseStatus: 200, responseBody: apiPo };
        }, clock);

        // 未传显式幂等键的旧客户端重放采购创建：不重复写入，返回采购单当前最新状态（如已批准/已付款/已签收）
        if (!explicitKey && executed.replayed && executed.responseBody?.id) {
          const latest = procRepo.getById(executed.responseBody.id, storeId);
          if (latest) return toApiPurchaseOrder(latest, clock, catalog);
        }
        return executed.responseBody;
      });
    },

    approveSupplyOrder(who, orderId, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      authorize(who, 'procurement:approve', { message: '无权审批采购单（需要 procurement:approve 权限）' });
      const action = body?.action;
      requireThat(action === 'approve' || action === 'reject', '审批操作仅支持批准（approve）或驳回（reject）', 400);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      // 自审拦截前置校验：申请人不得审批本人提交的采购单，触发时单独落审计日志（避免被 403 回滚）
      const prePo = createProcurementRepository(db).getById(orderId);
      requireThat(prePo, '采购单不存在', 404);
      const applicantInfo = {
        userId: prePo.createdByUserId || prePo.snapshot?.createdByUserId || null,
        username: prePo.snapshot?.createdByUsername || null,
      };
      const approverInfo = {
        userId: who.userId || null,
        username: who.username || null,
      };
      if (isSelfApproval(applicantInfo, approverInfo)) {
        try {
          withTransaction(db, tx => {
            const auditRepo = createAuditRepository(tx);
            const approverUserId = auditRepo.ensureActorUser(orgId, who, clock);
            auditRepo.appendAuditLog({
              organizationId: orgId,
              storeId: prePo.storeId,
              actorUserId: approverUserId,
              actorLabel: actorLabelFromWho(who, session),
              permissionCode: 'procurement:approve',
              action: 'supply.approval.self_blocked',
              targetType: 'purchase_order',
              targetId: prePo.id,
              resourceReference: trustedSystemAuditReference('purchase_order', prePo.id),
              outcome: 'denied',
              detail: {
                orderId: prePo.id,
                orderNumber: prePo.poNo,
                storeId: prePo.storeId,
                applicantUserId: applicantInfo.userId,
                approverUserId,
                decision: action,
                code: 'SELF_APPROVAL_FORBIDDEN',
                outcome: 'denied',
              },
            }, clock);
          });
        } catch { /* ignore */ }
        const err = new Fault('采购申请人不得审批本人提交的采购单', 403);
        err.code = 'SELF_APPROVAL_FORBIDDEN';
        err.orderId = prePo.id;
        err.orderNumber = prePo.poNo;
        err.storeId = prePo.storeId;
        err.applicantUserId = applicantInfo.userId;
        throw err;
      }

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId);
        requireThat(po, '采购单不存在', 404);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performApproval = () => {
          const cur = procRepo.getById(orderId);
          requireThat(cur.deliveryStatus !== 'cancelled', '已取消的采购单不能审批', 409);
          const events = [...(cur.snapshot.events || [])];
          const ts = clock.toISOString();

          if (action === 'approve') {
            if (cur.approvalStatus === 'approved') {
              const apiPo = toApiPurchaseOrder(cur, clock, catalog);
              return { responseStatus: 200, responseBody: apiPo };
            }
            requireThat(cur.approvalStatus === 'pending', '已驳回的采购单不能再批准，请门店重新提交采购单', 409);
            const note = shortText(body.reason ?? body.note ?? '', 120);
            events.push({ type: 'approved', at: ts, nodeId: null, note });
            procRepo.insertApproval(cur.id, cur.storeId, { decision: 'approved', approverUserId: actorUserId, reason: note }, clock);
            const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
              approvalStatus: 'approved',
              snapshot: {
                approvalReason: note || null,
                approvedAt: ts,
                approvedBy: who.username || 'hq',
                events,
              },
            }, clock);
            const apiPo = toApiPurchaseOrder(updated, clock, catalog);
            auditRepo.appendAuditLog({
              organizationId: orgId,
              storeId: cur.storeId,
              actorUserId,
              actorLabel: actorLabelFromWho(who, session),
              action: 'supply.approval.approve',
              targetType: 'purchase_order',
              targetId: cur.id,
              resourceReference: trustedSystemAuditReference('purchase_order', cur.id),
              outcome: 'success',
              detail: {
                orderId: apiPo.id,
                orderNumber: apiPo.number,
                storeId: apiPo.storeId,
                decision: 'approve',
                approvalStatus: apiPo.approvalStatus,
                hasReason: Boolean(apiPo.approvalReason),
                reasonLength: typeof apiPo.approvalReason === 'string' ? apiPo.approvalReason.length : 0,
                totalFen: apiPo.totalFen,
              },
            }, clock);
            catRepo.recordBusinessWrite(orgId, 'supply.approval.approve', clock);
            return { responseStatus: 200, responseBody: apiPo };
          }

          const rawReason = body?.reason ?? body?.note ?? '';
          requireThat(typeof rawReason === 'string' && rawReason.trim().length > 0 && rawReason.trim().length <= 120, '驳回采购单必须填写驳回原因（1–120 字）', 400);
          const reason = rawReason.trim();
          if (cur.approvalStatus === 'rejected') {
            requireThat(cur.snapshot.approvalReason === reason, '该采购单已驳回，不能修改驳回原因', 409);
            const apiPo = toApiPurchaseOrder(cur, clock, catalog);
            return { responseStatus: 200, responseBody: apiPo };
          }
          requireThat(cur.approvalStatus === 'pending', '已批准的采购单不能驳回', 409);
          events.push({ type: 'rejected', at: ts, nodeId: null, note: reason });
          procRepo.insertApproval(cur.id, cur.storeId, { decision: 'rejected', approverUserId: actorUserId, reason }, clock);
          const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
            approvalStatus: 'rejected',
            snapshot: {
              approvalReason: reason,
              rejectedAt: ts,
              rejectedBy: who.username || 'hq',
              events,
            },
          }, clock);
          const apiPo = toApiPurchaseOrder(updated, clock, catalog);
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: cur.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'supply.approval.reject',
            targetType: 'purchase_order',
            targetId: cur.id,
            resourceReference: trustedSystemAuditReference('purchase_order', cur.id),
            outcome: 'success',
            detail: {
              orderId: apiPo.id,
              orderNumber: apiPo.number,
              storeId: apiPo.storeId,
              decision: 'reject',
              approvalStatus: apiPo.approvalStatus,
              hasReason: Boolean(apiPo.approvalReason),
              reasonLength: typeof apiPo.approvalReason === 'string' ? apiPo.approvalReason.length : 0,
              totalFen: apiPo.totalFen,
            },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'supply.approval.reject', clock);
          return { responseStatus: 200, responseBody: apiPo };
        };

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.approval',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: po.storeId,
            actorUserId,
            payload: { orderId, action, reason: body?.reason ?? body?.note ?? '' },
          }, performApproval, clock).responseBody;
        }
        return performApproval().responseBody;
      });
    },

    paySupplyOrder(who, orderId, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const decision = authorize(who, 'procurement:pay', { message: '无权执行采购单付款（需要 procurement:pay 权限）' });
      const { action, intentId } = body || {};
      requireThat(['wallet', 'qr_intent', 'qr_confirm'].includes(action), '付款方式不支持', 400);
      const method = action === 'wallet' ? 'wallet' : 'qr';
      const explicitKey = normalizeOptionalKey(idempotencyKey);
      const isOrgScoped = decision.scopeLevel === SCOPE_LEVELS.ORGANIZATION;
      const scopedStoreId = isOrgScoped ? null : (who.storeId || (decision.storeIds && decision.storeIds[0]) || null);
      if (!isOrgScoped) {
        requireThat(Boolean(scopedStoreId), '缺少有效门店范围', 403);
      }

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId, scopedStoreId);
        requireThat(po, '采购单不存在', 404);
        authorize(who, 'procurement:pay', { storeId: po.storeId, message: '无权支付该门店采购单' });
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performPay = () => {
          const cur = procRepo.getById(orderId, po.storeId);
          if (cur.paymentStatus === 'paid') {
            requireThat(
              cur.snapshot.paymentMethod === method && (action !== 'qr_confirm' || cur.snapshot.paymentIntentId === intentId),
              '该采购单已使用其他付款记录',
              409
            );
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
          }
          requireThat(cur.approvalStatus !== 'rejected', '采购单已被总部驳回，不得付款', 409, 'APPROVAL_REJECTED');
          requireThat(cur.approvalStatus === 'approved', '采购单尚未经总部批准，不得付款', 409, 'APPROVAL_REQUIRED');
          requireThat(cur.deliveryStatus === 'await_pay' && cur.paymentStatus === 'unpaid', '当前不能支付', 409);

          const ts = clock.toISOString();
          const events = [...(cur.snapshot.events || [])];

          if (action === 'qr_intent') {
            const hadIntent = Boolean(cur.snapshot.paymentIntentId);
            const intent = payRepo.createPurchaseQrIntent(orgId, cur.storeId, cur, clock);
            if (!hadIntent) {
              events.push({ type: 'qr_intent', at: ts, nodeId: null, note: '' });
            }
            const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
              snapshot: { paymentIntentId: intent.id, events },
            }, clock);
            if (!hadIntent) {
              auditRepo.appendAuditLog({
                organizationId: orgId,
                storeId: cur.storeId,
                actorUserId,
                actorLabel: actorLabelFromWho(who, session),
                action: 'supply.pay.qr_intent',
                targetType: 'purchase_order',
                targetId: cur.id,
                outcome: 'success',
                detail: { orderId: cur.id, orderNumber: cur.poNo, storeId: cur.storeId, paymentIntentId: intent.id, simulated: true },
              }, clock);
              catRepo.recordBusinessWrite(orgId, 'supply.pay.qr_intent', clock);
            }
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
          }

          if (action === 'qr_confirm') {
            requireThat(typeof intentId === 'string' && cur.snapshot.paymentIntentId === intentId, '模拟扫码凭证不匹配', 409);
          }

          const currentQuote = supplyQuote(cur.storeId, clock, catalog);
          const snapPatch = {};
          let nextDeliveryDate = cur.deliveryDate;
          if (currentQuote.deliveryDate !== cur.deliveryDate) {
            snapPatch.previousDeliveryDate = cur.deliveryDate;
            Object.assign(snapPatch, currentQuote);
            nextDeliveryDate = currentQuote.deliveryDate;
            events.push({ type: 'schedule_updated', at: ts, nodeId: null, note: '以付款完成时点重算预计到店窗口' });
          }

          const payRec = payRepo.confirmPurchasePayment(orgId, cur.storeId, cur, { method, intentId }, clock);
          events.push({ type: 'paid', at: ts, nodeId: null, note: '' });

          const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
            deliveryDate: nextDeliveryDate,
            paymentStatus: 'paid',
            deliveryStatus: 'await_dispatch',
            paidFen: cur.totalFen,
            snapshot: {
              ...snapPatch,
              paymentMethod: method,
              paymentIntentId: payRec.paymentIntentId,
              paidAt: ts,
              purchasePaymentId: payRec.paymentTransactionId,
              events,
            },
          }, clock);

          const apiPo = toApiPurchaseOrder(updated, clock, catalog);
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: cur.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'supply.pay',
            targetType: 'purchase_order',
            targetId: cur.id,
            outcome: 'success',
            detail: { orderId: cur.id, orderNumber: cur.poNo, storeId: cur.storeId, method, totalFen: cur.totalFen, simulated: true },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'supply.pay', clock);
          return { responseStatus: 200, responseBody: apiPo };
        };

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.pay',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: po.storeId,
            actorUserId,
            payload: { orderId, action, intentId: intentId ?? null },
          }, performPay, clock).responseBody;
        }

        if (action === 'qr_intent' || po.paymentStatus === 'paid') {
          return performPay().responseBody;
        }
        requireThat(po.approvalStatus !== 'rejected', '采购单已被总部驳回，不得付款', 409, 'APPROVAL_REJECTED');
        requireThat(po.approvalStatus === 'approved', '采购单尚未经总部批准，不得付款', 409, 'APPROVAL_REQUIRED');
        requireThat(po.deliveryStatus === 'await_pay' && po.paymentStatus === 'unpaid', '当前不能支付', 409);

        return idemRepo.executeInTransaction({
          scope: 'purchase.pay',
          businessType: 'purchase',
          idempotencyKey: `auto:purchase.pay:${orderId}`,
          organizationId: orgId,
          storeId: po.storeId,
          actorUserId: null,
          payload: { orderId, method, intentId: action === 'qr_confirm' ? intentId : null },
        }, performPay, clock).responseBody;
      });
    },

    cancelSupplyOrder(who, orderId, body = {}, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const decision = authorize(who, 'procurement:cancel', { message: '仅已授权门店可取消自己的采购单' });
      const scopedStoreId = who.storeId || (decision.storeIds && decision.storeIds[0]) || null;
      requireThat(Boolean(scopedStoreId), '缺少有效门店范围', 403);
      const note = shortText(body.note ?? '', 120);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId, scopedStoreId);
        requireThat(po, '采购单不存在', 404);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performCancel = () => {
          const cur = procRepo.getById(orderId, scopedStoreId);
          if (cur.deliveryStatus === 'cancelled') {
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
          }
          requireThat(cur.approvalStatus !== 'rejected', '采购单已被总部驳回，无需取消', 409);
          requireThat(['await_pay', 'await_dispatch'].includes(cur.deliveryStatus), '开始备货后请联系工厂处理，不能在门店直接取消', 409);

          const ts = clock.toISOString();
          const events = [...(cur.snapshot.events || [])];
          const snapPatch = {};
          let nextPaymentStatus = cur.paymentStatus;
          let nextOffsetFen = cur.offsetFen;

          if (cur.paymentStatus === 'paid') {
            const ref = payRepo.recordPurchaseRefund(orgId, cur.storeId, cur, {
              amountFen: cur.totalFen,
              reason: note || '门店取消采购单冲销',
              method: cur.snapshot.paymentMethod,
              actorUserId,
            }, clock);
            snapPatch.refundId = ref.refundId;
            snapPatch.refundAmountFen = cur.totalFen;
            nextPaymentStatus = 'refunded';
            nextOffsetFen = cur.totalFen;
          }

          events.push({ type: 'cancelled', at: ts, nodeId: null, note });
          const initialShipment = (cur.shipments || []).find(s => s.stage === 'initial');
          if (initialShipment) {
            procRepo.updateShipmentStatus(initialShipment.id, { status: 'cancelled' }, clock);
          }

          const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
            paymentStatus: nextPaymentStatus,
            deliveryStatus: 'cancelled',
            offsetFen: nextOffsetFen,
            snapshot: { ...snapPatch, events },
          }, clock);

          const apiPo = toApiPurchaseOrder(updated, clock, catalog);
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: cur.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'supply.cancel',
            targetType: 'purchase_order',
            targetId: cur.id,
            outcome: 'success',
            detail: { orderId: cur.id, orderNumber: cur.poNo, storeId: cur.storeId, refunded: cur.paymentStatus === 'paid' },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'supply.cancel', clock);
          return { responseStatus: 200, responseBody: apiPo };
        };

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.cancel',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: scopedStoreId,
            actorUserId,
            payload: { orderId, note },
          }, performCancel, clock).responseBody;
        }
        return performCancel().responseBody;
      });
    },

    resolveSupplyDiscrepancy(who, orderId, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const neededPerm = body?.action === 'offset_confirmed' ? 'procurement:discrepancy_offset' : 'procurement:discrepancy';
      authorize(who, neededPerm, { message: '无权处理该采购签收差异' });
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId);
        requireThat(po, '采购单不存在', 404);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performResolve = () => resolveDiscrepancyOnTx(tx, {
          poId: orderId,
          body,
          who,
          session,
          actorUserId,
          clock,
          procRepo,
          payRepo,
          auditRepo,
          catRepo,
        });

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.discrepancy',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: po.storeId,
            actorUserId,
            payload: { orderId, action: body?.action, note: body?.note ?? '' },
          }, performResolve, clock).responseBody;
        }
        return performResolve().responseBody;
      });
    },

    dispatchSupplyOrder(who, orderId, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const routeActions = ['arrive', 'deliver', 'exception'];
      const isOffsetAction = body?.action === 'resolve_issue' && (body?.refundShortage === true || body?.resolution === 'offset_confirmed');
      if (isOffsetAction) {
        authorize(who, 'procurement:discrepancy_offset', { message: '确认差异冲销退款需要财务资金权限' });
      } else if (routeActions.includes(body?.action)) {
        if (!hasPermission(who, 'procurement:dispatch') && !hasPermission(who, 'procurement:dispatch_route')) {
          authorize(who, 'procurement:dispatch', { message: '没有相应的配送操作权限' });
        }
      } else {
        authorize(who, 'procurement:dispatch', { message: '没有相应的配送操作权限' });
      }
      const { action, nodeId } = body || {};
      const note = shortText(body?.note ?? '', 120);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      const apiResult = runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const payRepo = createPaymentsRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId);
        requireThat(po, '采购单不存在', 404);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performDispatch = () => {
          const cur = procRepo.getById(orderId);
          const events = [...(cur.snapshot.events || [])];
          const nodes = cur.snapshot.nodes || supplyQuote(cur.storeId, clock, catalog).nodes;
          const ts = clock.toISOString();

          if (action === 'resolve_issue') {
            requireThat(cur.snapshot.issue && note, '需要有异常记录并填写处理说明', 409);
            if (body.refundShortage !== undefined) {
              requireThat(typeof body.refundShortage === 'boolean', 'refundShortage 必须为布尔值', 400);
            }
            const rawRes = body.resolution;
            const hasRes = rawRes !== undefined && rawRes !== null && rawRes !== '';
            if (hasRes) {
              requireThat(
                ['offset_confirmed', 'reshipped', 'reship_pending', 'closed_no_offset'].includes(rawRes),
                '异常处理结论仅支持 offset_confirmed、reshipped 或 closed_no_offset',
                400
              );
            }
            if (body.refundShortage === true && hasRes && rawRes !== 'offset_confirmed') {
              requireThat(false, '按短少冲销与所选异常处理结论冲突', 400);
            }
            if (body.refundShortage === false && rawRes === 'offset_confirmed') {
              requireThat(false, '按短少冲销与所选异常处理结论冲突', 400);
            }
            if (cur.discrepancyRecord) {
              const mappedAction = (body.refundShortage === true || rawRes === 'offset_confirmed')
                ? 'offset_confirmed'
                : (rawRes === 'reshipped' || rawRes === 'reship_pending')
                  ? 'reshipped'
                  : 'closed_no_offset';
              return resolveDiscrepancyOnTx(tx, {
                poId: orderId,
                body: { action: mappedAction, note },
                who,
                session,
                actorUserId,
                clock,
                procRepo,
                payRepo,
                auditRepo,
                catRepo,
              });
            }
            requireThat(
              body.refundShortage !== true && (!hasRes || rawRes === 'closed_no_offset'),
              '仅签收差异单可执行冲销或补发处理',
              409
            );
            if (cur.snapshot.issueResolution) {
              requireThat(cur.snapshot.issueResolution.note === note, '该配送异常已处理闭环，不能修改处理结论', 409);
              return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
            }
            events.push({ type: action, at: ts, nodeId: null, note });
            const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
              snapshot: {
                issueResolution: { status: 'resolved', note, at: ts, by: who.username || 'hq', refundFen: 0, closed: true },
                events,
              },
            }, clock);
            auditRepo.appendAuditLog({
              organizationId: orgId,
              storeId: cur.storeId,
              actorUserId,
              actorLabel: actorLabelFromWho(who, session),
              action: 'supply.resolve_issue',
              targetType: 'purchase_order',
              targetId: cur.id,
              outcome: 'success',
              detail: { orderId: cur.id, storeId: cur.storeId, status: 'resolved' },
            }, clock);
            catRepo.recordBusinessWrite(orgId, 'supply.resolve_issue', clock);
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
          }

          if (action === 'exception') {
            requireThat(['packed', 'in_transit', 'delivered'].includes(cur.deliveryStatus) && note, '须在有效配送阶段填写异常原因', 409);
            if (cur.snapshot.issue?.type === 'logistics' && cur.snapshot.issue.note === note && !cur.snapshot.issueResolution) {
              return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
            }
            events.push({ type: action, at: ts, nodeId: null, note });
            const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
              snapshot: {
                issue: { type: 'logistics', note, at: ts },
                issueResolution: null,
                events,
              },
            }, clock);
            auditRepo.appendAuditLog({
              organizationId: orgId,
              storeId: cur.storeId,
              actorUserId,
              actorLabel: actorLabelFromWho(who, session),
              action: 'supply.dispatch.exception',
              targetType: 'purchase_order',
              targetId: cur.id,
              outcome: 'success',
              detail: { orderId: cur.id, storeId: cur.storeId, deliveryStatus: cur.deliveryStatus },
            }, clock);
            catRepo.recordBusinessWrite(orgId, 'supply.dispatch.exception', clock);
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
          }

          requireThat(cur.approvalStatus === 'approved', '采购单未经总部批准，不得备货或配送', 409, 'APPROVAL_REQUIRED');
          requireThat(cur.paymentStatus === 'paid', '未完成采购付款', 409);

          const replayMap = { pack: 'packed', dispatch: 'dispatched', deliver: 'delivered', arrive: 'arrived' };
          const replay = replayMap[action];
          if (replay && events.some(x => x.type === replay && (action !== 'arrive' || x.nodeId === nodeId))) {
            return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
          }

          const shipment = procRepo.ensureShipment(cur.id, cur.storeId, cur.poNo, 'initial', {
            status: 'scheduled',
            plannedStart: cur.snapshot.plannedStart,
            plannedEnd: cur.snapshot.plannedEnd,
            routeSnapshot: nodes,
          }, clock);

          let nextDeliveryStatus = cur.deliveryStatus;
          const snapPatch = {};

          if (action === 'pack') {
            requireThat(cur.deliveryStatus === 'await_dispatch', '当前不可备货', 409);
            nextDeliveryStatus = 'packed';
            events.push({ type: 'packed', at: ts, nodeId: nodes[0].id, note });
          } else if (action === 'dispatch') {
            requireThat(cur.deliveryStatus === 'packed', '尚未备货', 409);
            nextDeliveryStatus = 'in_transit';
            snapPatch.dispatchedAt = ts;
            events.push({ type: 'dispatched', at: ts, nodeId: nodes[0].id, note });
            procRepo.updateShipmentStatus(shipment.id, { status: 'in_transit', dispatchedAt: ts }, clock);
          } else if (action === 'arrive') {
            requireThat(cur.deliveryStatus === 'in_transit' && nodes[1].id === nodeId, '请按配送顺序到达分拨节点', 409);
            events.push({ type: 'arrived', at: ts, nodeId, note });
            procRepo.updateShipmentStatus(shipment.id, { status: 'in_transit', courierUserId: actorUserId }, clock);
          } else if (action === 'deliver') {
            requireThat(cur.deliveryStatus === 'in_transit' && events.some(x => x.type === 'arrived' && x.nodeId === nodes[1].id), '尚未通过分拨节点', 409);
            nextDeliveryStatus = 'delivered';
            snapPatch.deliveredAt = ts;
            events.push({ type: 'delivered', at: ts, nodeId: nodes[2].id, note });
            procRepo.updateShipmentStatus(shipment.id, { status: 'arrived', arrivedAt: ts, courierUserId: actorUserId }, clock);
          } else {
            requireThat(false, '未知物流操作', 400);
          }

          const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
            deliveryStatus: nextDeliveryStatus,
            snapshot: { ...snapPatch, events },
          }, clock);

          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: cur.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: `supply.dispatch.${action}`,
            targetType: 'purchase_order',
            targetId: cur.id,
            outcome: 'success',
            detail: { orderId: cur.id, action, nodeId: nodeId || null, deliveryStatus: nextDeliveryStatus },
          }, clock);
          catRepo.recordBusinessWrite(orgId, `supply.dispatch.${action}`, clock);
          return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
        };

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.dispatch',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: po.storeId,
            actorUserId,
            payload: { orderId, action, nodeId: nodeId ?? null, note, refundShortage: body?.refundShortage ?? null, resolution: body?.resolution ?? null },
          }, performDispatch, clock).responseBody;
        }
        return performDispatch().responseBody;
      });

      return who.role === 'logistics' ? publicLogistics(apiResult) : apiResult;
    },

    receiptSupplyOrder(who, orderId, body, clock = now(), { session = null, idempotencyKey = null } = {}) {
      const decision = authorize(who, 'procurement:receipt', { message: '仅已授权门店可签收自己的采购单' });
      const scopedStoreId = who.storeId || (decision.storeIds && decision.storeIds[0]) || null;
      requireThat(Boolean(scopedStoreId), '缺少有效门店范围', 403);
      const stage = resolveReceiptStage(body);
      const note = shortText(body?.note ?? '', 120);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const procRepo = createProcurementRepository(tx);
        const invRepo = createInventoryRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const po = procRepo.getById(orderId, scopedStoreId);
        requireThat(po, '采购单不存在', 404);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const executeReceiptCore = () => {
          const cur = procRepo.getById(orderId, scopedStoreId);
          const ts = clock.toISOString();
          const day = bizDate(clock);
          const events = [...(cur.snapshot.events || [])];
          const nodes = cur.snapshot.nodes || supplyQuote(cur.storeId, clock, catalog).nodes;

          if (stage === 'reship') {
            const disc = cur.discrepancyRecord;
            requireThat(disc, '该采购单没有签收差异单', 409);
            const discItems = Array.isArray(disc.itemsSnapshot) ? disc.itemsSnapshot : [];
            requireThat(discItems.length > 0, '该采购单没有待补发签收的差异明细', 409);

            const rawIssueType = body?.issueType;
            if (rawIssueType !== undefined && rawIssueType !== null && rawIssueType !== '') {
              requireThat(false, '补发签收仅用于验收补发合格数量，不能再附带差异类型', 400);
            }
            requireThat(Array.isArray(body?.items) && body.items.length > 0, '请填写补发商品实收数量', 400);

            const orderItemMap = new Map(cur.items.map(line => [line.productId, line]));
            const diffMap = new Map(discItems.map(item => [item.productId, item]));
            const seen = new Set();
            const submitted = new Map();
            for (const entry of body.items) {
              const pid = entry?.productId;
              const qty = entry?.acceptedQty;
              requireThat(typeof pid === 'string' && orderItemMap.has(pid) && !seen.has(pid), '补发签收商品无效或重复', 400);
              requireThat(Number.isInteger(qty) && qty >= 0, '补发实收数量无效', 400);
              seen.add(pid);
              submitted.set(pid, qty);
              if (!diffMap.has(pid)) {
                requireThat(qty === 0, '非差异商品无待补发数量，不能超额入库', 400);
              }
            }

            const existingReship = procRepo.getReceiptByStage(cur.id, 'reship');
            const initialReceipt = procRepo.getReceiptByStage(cur.id, 'initial');
            const initialAcceptedMap = new Map((initialReceipt?.items || []).map(i => [i.product_id, i.received_qty]));

            const rows = [];
            for (const line of cur.items) {
              const diff = diffMap.get(line.productId);
              if (!diff) continue;
              requireThat(submitted.has(line.productId), '请填写全部待补发商品的实收数量', 400);
              const acceptedQty = submitted.get(line.productId);
              const initialAccepted = initialAcceptedMap.get(line.productId) ?? 0;
              requireThat(acceptedQty > 0 && acceptedQty <= diff.diffQty, '补发实收数量须大于 0 且不超过待补发差异数量', 400);
              requireThat(safeAdd(initialAccepted, acceptedQty, '累计实收数量') <= line.qty, '累计实收数量不能超过原采购数量', 400);
              requireThat(acceptedQty === diff.diffQty, '补发实收数量须与待补发差异数量一致，才能完成补发签收闭环', 400);
              rows.push({ productId: line.productId, acceptedQty, purchaseItemId: line.id, expectedQty: diff.diffQty });
            }
            const publicRows = rows.map(({ productId, acceptedQty }) => ({ productId, acceptedQty }));

            if (disc.status === DISCREPANCY_STATUSES.RESHIP_RECEIVED && existingReship) {
              const existingRows = existingReship.items.map(i => ({ productId: i.product_id, acceptedQty: i.received_qty }));
              requireThat(
                JSON.stringify(existingRows) === JSON.stringify(publicRows) && note === (existingReship.note ?? ''),
                '补发已签收闭环，不能重复签收或修改',
                409
              );
              return {
                responseStatus: 200,
                responseBody: {
                  order: toApiPurchaseOrder(cur, clock, catalog),
                  applied: false,
                  accepted: [],
                  phase: 'reship',
                  receiptStage: 'reship',
                  receiptKey: `${cur.id}:reship`,
                },
              };
            }

            requireThat(
              disc.status === DISCREPANCY_STATUSES.RESHIP_PENDING && cur.deliveryStatus === 'reship_pending',
              '当前采购单不处于已补发待签收状态，不能执行补发签收',
              409
            );

            const reshipShipment = procRepo.ensureShipment(cur.id, cur.storeId, cur.poNo, 'reship', {
              status: 'dispatched',
              routeSnapshot: nodes,
            }, clock);
            procRepo.updateShipmentStatus(reshipShipment.id, { status: 'delivered', arrivedAt: ts }, clock);

            const receipt = procRepo.createReceipt({
              poId: cur.id,
              storeId: cur.storeId,
              shipmentId: reshipShipment.id,
              stage: 'reship',
              status: 'received',
              receivedByUserId: actorUserId,
              businessDate: day,
              note,
              items: rows.map(r => ({
                purchaseItemId: r.purchaseItemId,
                expectedQty: r.expectedQty,
                receivedQty: r.acceptedQty,
                damagedQty: 0,
                shortageQty: 0,
                batchNo: `${cur.poNo}-${r.productId}-reship`,
              })),
            }, clock);

            invRepo.receiveProcurementStock(orgId, cur.storeId, cur, receipt.id, 'reship', publicRows, catalog, clock, actorLabelFromWho(who, session));

            const by = who.username || cur.storeId;
            procRepo.updateDiscrepancyStatus(disc.id, cur.storeId, {
              status: DISCREPANCY_STATUSES.RESHIP_RECEIVED,
              resolvedByUserId: actorUserId,
              resolvedAt: ts,
              eventType: 'discrepancy.reship_received',
              payload: { receiptId: receipt.id, items: publicRows },
            }, clock);

            events.push({ type: 'discrepancy_reship_received', at: ts, nodeId: nodes[2].id, note });
            const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
              deliveryStatus: 'received',
              snapshot: {
                reshipReceivedAt: ts,
                reshipReceivedBy: by,
                reshipReceipt: publicRows,
                reshipReceiptNote: note,
                discrepancyResolvedBy: by,
                events,
              },
            }, clock);

            auditRepo.appendAuditLog({
              organizationId: orgId,
              storeId: cur.storeId,
              actorUserId,
              actorLabel: actorLabelFromWho(who, session),
              action: 'supply.receipt.reship',
              targetType: 'purchase_receipt',
              targetId: receipt.id,
              outcome: 'success',
              detail: { orderId: cur.id, orderNumber: cur.poNo, storeId: cur.storeId, receiptId: receipt.id, stage: 'reship', acceptedCount: publicRows.length },
            }, clock);
            catRepo.recordBusinessWrite(orgId, 'supply.receipt.reship', clock);

            return {
              responseStatus: 200,
              responseBody: {
                order: toApiPurchaseOrder(updated, clock, catalog),
                applied: true,
                accepted: publicRows,
                phase: 'reship',
                receiptStage: 'reship',
                receiptKey: `${cur.id}:reship`,
              },
            };
          }

          // ===== Initial Receipt =====
          const rawIssueType = body?.issueType;
          if (rawIssueType !== undefined && rawIssueType !== null && rawIssueType !== '') {
            requireThat(rawIssueType === 'shortage' || rawIssueType === 'damaged', '差异类型仅支持短少（shortage）或破损（damaged）', 400);
          }
          requireThat(Array.isArray(body?.items) && body.items.length === cur.items.length, '请填写每种商品实收数量', 400);

          const rows = cur.items.map(line => {
            const found = body.items.filter(x => x?.productId === line.productId);
            const acceptedQty = found[0]?.acceptedQty;
            requireThat(found.length === 1 && Number.isInteger(acceptedQty) && acceptedQty >= 0 && acceptedQty <= line.qty, '实收数量无效', 400);
            return { productId: line.productId, acceptedQty, purchaseItemId: line.id, orderedQty: line.qty, line };
          });
          const publicRows = rows.map(({ productId, acceptedQty }) => ({ productId, acceptedQty }));

          const diffItems = [];
          for (const row of rows) {
            const diffQty = safeSub(row.orderedQty, row.acceptedQty, '签收差异数量');
            if (diffQty > 0) {
              diffItems.push({
                productId: row.productId,
                name: row.line.name,
                unit: row.line.unit,
                orderedQty: row.orderedQty,
                acceptedQty: row.acceptedQty,
                diffQty,
                unitFen: row.line.unitFen,
                diffFen: safeMul(diffQty, row.line.unitFen, '签收差异金额'),
              });
            }
          }
          const hasDiff = diffItems.length > 0;
          const issueType = hasDiff ? (rawIssueType || 'shortage') : null;
          if (!hasDiff && (rawIssueType === 'shortage' || rawIssueType === 'damaged')) {
            requireThat(false, '申报短少或破损差异时，实收合格数量须少于采购数量', 400);
          }

          const existingInitial = procRepo.getReceiptByStage(cur.id, 'initial');
          if (existingInitial) {
            const existingRows = existingInitial.items.map(i => ({ productId: i.product_id, acceptedQty: i.received_qty }));
            const existingIssueType = cur.discrepancyRecord?.discrepancyType || null;
            requireThat(
              JSON.stringify(existingRows) === JSON.stringify(publicRows) && note === existingInitial.note && existingIssueType === issueType,
              '收货内容已确认，不能再次修改',
              409
            );
            return {
              responseStatus: 200,
              responseBody: {
                order: toApiPurchaseOrder(cur, clock, catalog),
                applied: false,
                accepted: [],
                phase: 'initial',
                receiptStage: 'initial',
                receiptKey: cur.id,
              },
            };
          }

          requireThat(cur.deliveryStatus === 'delivered', '到店后才能验收', 409);

          const initialShipment = procRepo.ensureShipment(cur.id, cur.storeId, cur.poNo, 'initial', {
            status: 'arrived',
            plannedStart: cur.snapshot.plannedStart,
            plannedEnd: cur.snapshot.plannedEnd,
            routeSnapshot: nodes,
          }, clock);
          procRepo.updateShipmentStatus(initialShipment.id, { status: 'delivered' }, clock);

          const receiptStatus = hasDiff ? 'received_with_issue' : 'received';
          const receipt = procRepo.createReceipt({
            poId: cur.id,
            storeId: cur.storeId,
            shipmentId: initialShipment.id,
            stage: 'initial',
            status: receiptStatus,
            receivedByUserId: actorUserId,
            businessDate: day,
            note,
            items: rows.map(r => {
              const diff = r.orderedQty - r.acceptedQty;
              return {
                purchaseItemId: r.purchaseItemId,
                expectedQty: r.orderedQty,
                receivedQty: r.acceptedQty,
                damagedQty: issueType === 'damaged' ? diff : 0,
                shortageQty: issueType === 'shortage' ? diff : 0,
                batchNo: r.acceptedQty > 0 ? `${cur.poNo}-${r.productId}-initial` : null,
              };
            }),
          }, clock);

          invRepo.receiveProcurementStock(orgId, cur.storeId, cur, receipt.id, 'initial', publicRows, catalog, clock, actorLabelFromWho(who, session));

          const snapPatch = { receivedAt: ts, receiptNote: note };
          if (hasDiff) {
            const amountFen = safeSum(diffItems.map(x => x.diffFen), '签收差异总金额');
            const finalNote = note || (issueType === 'damaged' ? '门店签收发现破损' : '门店实收少于采购数量');
            procRepo.createDiscrepancy({
              poId: cur.id,
              storeId: cur.storeId,
              receiptId: receipt.id,
              discrepancyType: issueType,
              discrepancyFen: amountFen,
              itemsSnapshot: diffItems,
              note: finalNote,
              actorUserId,
            }, clock);
            snapPatch.issue = { type: issueType, note: finalNote, at: ts };
            snapPatch.issueResolution = null;
            snapPatch.discrepancyNote = finalNote;
          }

          events.push({ type: receiptStatus, at: ts, nodeId: nodes[2].id, note });
          const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
            deliveryStatus: receiptStatus,
            snapshot: { ...snapPatch, events },
          }, clock);

          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: cur.storeId,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'supply.receipt.initial',
            targetType: 'purchase_receipt',
            targetId: receipt.id,
            outcome: 'success',
            detail: { orderId: cur.id, orderNumber: cur.poNo, storeId: cur.storeId, receiptId: receipt.id, stage: 'initial', hasDiff, issueType },
          }, clock);
          catRepo.recordBusinessWrite(orgId, 'supply.receipt.initial', clock);

          return {
            responseStatus: 200,
            responseBody: {
              order: toApiPurchaseOrder(updated, clock, catalog),
              applied: true,
              accepted: publicRows,
              phase: 'initial',
              receiptStage: 'initial',
              receiptKey: cur.id,
            },
          };
        };

        if (explicitKey) {
          return idemRepo.executeInTransaction({
            scope: 'purchase.receipt',
            businessType: 'purchase',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: scopedStoreId,
            actorUserId,
            payload: { orderId, stage, items: body?.items ?? null, note, issueType: body?.issueType ?? null },
          }, executeReceiptCore, clock).responseBody;
        }

        // 无显式键时：若该阶段尚未签收，通过 auto 幂等键落库登记；已签收重放则由 executeReceiptCore 校验参数一致并返 applied: false + 最新订单状态
        const existingStageReceipt = procRepo.getReceiptByStage(orderId, stage);
        if (existingStageReceipt) {
          return executeReceiptCore().responseBody;
        }
        return idemRepo.executeInTransaction({
          scope: 'purchase.receipt',
          businessType: 'purchase',
          idempotencyKey: `auto:purchase.receipt:${orderId}:${stage}`,
          organizationId: orgId,
          storeId: scopedStoreId,
          actorUserId: null,
          payload: { orderId, stage, items: body?.items ?? null, note, issueType: body?.issueType ?? null },
        }, executeReceiptCore, clock).responseBody;
      });
    },

    // ================= SETTLEMENT & BANNER =================

    reverseSettlement(who, batchId, body = {}, { idempotencyKey = null, resolveCurrentAuthority = null } = {}) {
      authorize(who, 'hq:settle', { organizationId: orgId, message: '无权执行模拟结算冲正' });
      requireThat(who?.authenticated && typeof who.userId === 'string' && who.userId, '请以真实财务身份登录', 401, 'AUTH_REQUIRED');
      requireThat(typeof batchId === 'string' && batchId.length > 0 && batchId.length <= 200, '原结算批次标识无效', 400);
      requireThat(body && typeof body === 'object' && !Array.isArray(body) &&
        Object.keys(body).length === 1 && Object.hasOwn(body, 'reasonCode') &&
        SETTLEMENT_REVERSAL_REASONS.includes(body.reasonCode), '仅接受有效的冲正原因码', 400, 'SETTLEMENT_REVERSAL_REASON_INVALID');
      const explicitKey = normalizeOptionalKey(idempotencyKey);
      requireThat(explicitKey && explicitKey.length <= 160, '模拟冲正必须提供有效的 Idempotency-Key 请求头', 400, 'IDEMPOTENCY_KEY_REQUIRED');
      requireThat(typeof resolveCurrentAuthority === 'function', '缺少当前会话校验', 401, 'AUTH_REQUIRED');

      return runServiceTx(tx => {
        const commitClock = now();
        // The route constructs this trusted callback from the original HTTP request.
        // The same transaction verifies the session/roles immediately before any write.
        const current = resolveCurrentAuthority(tx, commitClock);
        const live = current?.actor;
        requireThat(current?.session && live?.authenticated && live.userId === who.userId,
          '登录会话失效，请重新登录', 401, 'SESSION_REVOKED');
        authorize(live, 'hq:settle', { organizationId: orgId, message: '当前账号已失去财务结算权限' });
        requireThat(current.demoMode === true, '模拟冲正仅在显式演示模式中启用', 503, 'SETTLEMENT_REVERSAL_DEMO_REQUIRED');

        const batchRow = tx.get('SELECT * FROM settlement_batches WHERE id=? AND organization_id=?', [batchId,orgId]);
        requireThat(batchRow, '原结算批次不存在', 404, 'SETTLEMENT_BATCH_NOT_FOUND');
        const decision = authorize(live, 'hq:settle', { organizationId: orgId, storeId: batchRow.store_id,
          message: '无权冲正所选门店的结算批次' });
        requireThat(decision.scopeLevel === SCOPE_LEVELS.ORGANIZATION && decision.matchedRole === 'hq_finance',
          '仅总部财务角色可冲正模拟批次', 403, 'PERMISSION_DENIED');
        const actualUser = tx.get("SELECT id FROM users WHERE id=? AND organization_id=? AND status='active' AND user_type='staff'", [live.userId, orgId]);
        requireThat(actualUser, '财务账号无效', 403, 'PERMISSION_DENIED');
        const businessDate = bizDate(commitClock);
        requireThat(batchRow.is_simulated === 1 && ['pending_payout','transferred','settled','carry_forward'].includes(batchRow.status)
          && batchRow.settlement_date <= businessDate, '仅可冲正已归集的正式模拟结算批次', 409, 'SETTLEMENT_REVERSAL_SOURCE_INVALID');
        const items = tx.all(`SELECT si.amount_fen, le.is_simulated AS simulated, le.amount_fen AS ledger_amount
          FROM settlement_items si JOIN ledger_entries le ON le.id=si.ledger_entry_id
          WHERE si.settlement_batch_id=? AND si.organization_id=? AND si.store_id=?`,
          [batchRow.id,orgId,batchRow.store_id]);
        requireThat(items.length > 0 && items.every(i=>i.simulated===1&&i.amount_fen===i.ledger_amount)
          && safeSum(items.map(i=>i.amount_fen),'原批明细净额') === batchRow.net_fen,
          '原批结算明细未满足模拟守恒条件', 409, 'SETTLEMENT_REVERSAL_SOURCE_INVALID');
        const deltaFen = safeSub(0,batchRow.net_fen,'模拟冲正金额');
        const idemRepo=createIdempotencyRepository(tx);
        const executed=idemRepo.executeInTransaction({
          scope:'hq.settlement.reverse', businessType:'settlement', idempotencyKey:explicitKey,
          organizationId:orgId, storeId:batchRow.store_id, actorUserId:actualUser.id,
          payload:{ originalBatchId:batchRow.id, reasonCode:body.reasonCode },
        }, innerTx => {
          const ledgerRepo=createLedgerRepository(innerTx);
          requireThat(!ledgerRepo.getSettlementReversalByBatchId(batchRow.id),
            '原结算批次已冲正，禁止再次记逆向金额', 409, 'SETTLEMENT_ALREADY_REVERSED');
          const reversal=ledgerRepo.createSettlementReversal({
            organizationId:orgId, storeId:batchRow.store_id, originalBatchId:batchRow.id,
            deltaFen, businessDate, actorUserId:actualUser.id, reasonCode:body.reasonCode,
          }, commitClock);
          const auditDetail={originalBatchId:batchRow.id,reversalId:reversal.id,storeId:batchRow.store_id,
            deltaFen,businessDate,reasonCode:body.reasonCode,simulated:true,outcome:'success'};
          createAuditRepository(innerTx).appendAuditLog({
            organizationId:orgId,storeId:batchRow.store_id,actorUserId:actualUser.id,
            actorLabel:actorLabelFromWho(live,current.session), permissionCode:'hq:settle',
            action:'hq.settlement.reverse',targetType:'settlement_reversal',targetId:reversal.id,
            resourceReference:trustedSystemAuditReference('settlement_reversal',reversal.id,{originalBatchId:batchRow.id}),
            outcome:'success',detail:auditDetail,
          }, commitClock);
          createCatalogRepository(innerTx).recordBusinessWrite(orgId,'hq.settlement.reverse',commitClock);
          return {responseStatus:200,responseBody:{reversal,reviewRequired:true,simulated:true}};
        },commitClock);
        return {result:executed.responseBody,replayed:executed.replayed};
      });
    },

    settleDay(who, body = {}, clock = now(), { session = null, idempotencyKey = null } = {}) {
      authorize(who, 'hq:settle', { message: '无权执行资金结算（需要 hq:settle 财务权限）' });
      const day = bizDate(clock);
      const settleDate = body.date ?? day;
      checkDate(settleDate);
      requireThat(settleDate === day, '模拟结算只允许执行北京时间今日，历史日期仅供查看', 409);
      const explicitKey = normalizeOptionalKey(idempotencyKey);

      return runServiceTx(tx => {
        const auditRepo = createAuditRepository(tx);
        const catRepo = createCatalogRepository(tx);
        const idemRepo = createIdempotencyRepository(tx);

        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);

        const performSettle = innerTx => {
          const innerLedgerRepo = createLedgerRepository(innerTx);
          const allRetailRows = innerTx.all(
            `SELECT le.*, si.settlement_batch_id
               FROM ledger_entries le
               LEFT JOIN settlement_items si ON si.ledger_entry_id = le.id
              WHERE le.account_type IN ('retail_revenue', 'retail_refund')
              ORDER BY le.business_date ASC, le.created_at ASC, le.rowid ASC`
          ).map(r => {
            const snap = parseJsonSafe(r.snapshot_json, {});
            const isSale = r.account_type === 'retail_revenue';
            return {
              id: r.id,
              storeId: r.store_id,
              orderId: snap.orderId || (isSale ? r.source_id : ''),
              type: isSale ? 'sale' : 'refund',
              amountFen: r.amount_fen,
              businessDate: r.business_date,
              allocatedBatchId: r.settlement_batch_id || null,
            };
          });

          const saleByOrderId = new Map();
          for (const row of allRetailRows) {
            if (row.type === 'sale') saleByOrderId.set(row.orderId, row);
          }

          const isRowEligible = row => {
            if (row.allocatedBatchId || row.businessDate > settleDate) return false;
            if (row.type === 'sale') return row.businessDate < settleDate;
            const origSale = saleByOrderId.get(row.orderId);
            if (!origSale) return false;
            if (!origSale.allocatedBatchId) return origSale.businessDate < settleDate;
            return row.businessDate < settleDate;
          };

          const resultBatches = [];
          let createdCount = 0;

          for (const store of catalog.stores || []) {
            const existingFormal = innerTx.get(
              `SELECT * FROM settlement_batches
                WHERE store_id = ? AND settlement_date = ?
                  AND status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')
                LIMIT 1`,
              [store.id, settleDate]
            );
            if (existingFormal) {
              const items = innerTx.all(
                'SELECT ledger_entry_id FROM settlement_items WHERE settlement_batch_id = ? ORDER BY created_at ASC, rowid ASC',
                [existingFormal.id]
              );
              resultBatches.push({
                id: existingFormal.id,
                storeId: existingFormal.store_id,
                date: existingFormal.settlement_date,
                businessDate: existingFormal.period_start_date,
                salesFen: existingFormal.gross_fen,
                refundsFen: existingFormal.refund_fen,
                feeFen: existingFormal.fee_fen,
                netFen: existingFormal.net_fen,
                status: existingFormal.is_simulated === 1 ? 'simulated' : existingFormal.status,
                entries: items.map(i => i.ledger_entry_id),
                createdAt: existingFormal.created_at,
              });
              continue;
            }

            const eligible = allRetailRows.filter(r => r.storeId === store.id && isRowEligible(r));
            if (eligible.length === 0) continue;

            const salesFen = safeSum(eligible.filter(x => x.type === 'sale').map(x => x.amountFen), '待结算收款汇总');
            const refundsFen = safeSum(
              eligible.filter(x => x.type === 'refund').map(x => safeSub(0, x.amountFen, '待结算退款金额')),
              '待结算退款汇总'
            );
            const netFen = safeSub(salesFen, refundsFen, '待结算净额');
            if (netFen < 0) continue;

            const sortedDates = eligible.map(x => x.businessDate).sort();
            const firstDate = sortedDates[0];
            const lastDate = sortedDates[sortedDates.length - 1];
            const batchNo = `STL-${settleDate.replaceAll('-', '')}-${store.id}-${randomUUID().slice(0, 6)}`;

            const created = innerLedgerRepo.createSettlementBatchWithItems({
              organizationId: orgId,
              storeId: store.id,
              batchNo,
              settlementDate: settleDate,
              periodStartDate: firstDate,
              periodEndDate: lastDate,
              grossFen: salesFen,
              refundFen: refundsFen,
              feeFen: 0,
              netFen,
              status: 'settled',
              isSimulated: true,
              createdByUserId: actorUserId,
              metadata: { apiStatus: 'simulated' },
              items: eligible.map(e => ({
                ledgerEntryId: e.id,
                amountFen: e.amountFen,
                organizationId: orgId,
                storeId: store.id,
              })),
            }, clock);

            createdCount += 1;
            resultBatches.push({
              id: created.id,
              storeId: created.storeId,
              date: created.settlementDate,
              businessDate: created.periodStartDate,
              salesFen: created.grossFen,
              refundsFen: created.refundFen,
              feeFen: created.feeFen,
              netFen: created.netFen,
              status: created.isSimulated ? 'simulated' : created.status,
              entries: created.items.map(i => i.ledgerEntryId),
              createdAt: created.createdAt,
            });
          }

          const auditDetail = {
            date: settleDate,
            batchCount: resultBatches.length,
            batchIds: resultBatches.map(b => b.id),
            totalNetFen: resultBatches.reduce((sum, b) => sum + b.netFen, 0),
            simulated: true,
          };
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: null,
            actorUserId,
            actorLabel: actorLabelFromWho(who, session),
            action: 'hq.settle',
            targetType: 'settlement',
            targetId: settleDate,
            resourceReference: trustedSystemAuditReference('settlement', settleDate, { batchIds: resultBatches.map(b => b.id) }),
            outcome: 'success',
            detail: auditDetail,
          }, clock);
          if (createdCount > 0) {
            catRepo.recordBusinessWrite(orgId, 'hq.settle', clock);
          }

          return {
            responseStatus: 200,
            responseBody: { result: { batches: resultBatches }, auditDetail },
          };
        };

        const decorateResult = out => {
          const reversals=listSettlementReversals(tx,{organizationId:orgId});
          return {...out,result:{...out.result,batches:out.result.batches.map(b=>decorateSettlementBatch(b,reversals))}};
        };
        if (explicitKey) {
          const recorded = idemRepo.executeInTransaction({
            scope: 'hq.settle',
            businessType: 'settlement',
            idempotencyKey: explicitKey,
            organizationId: orgId,
            storeId: null,
            actorUserId,
            payload: { date: settleDate },
          }, performSettle, clock).responseBody;
          return decorateResult(recorded);
        }

        const out = performSettle(tx).responseBody;
        if (out.result.batches.length > 0) {
          const autoOwner = {
            scope: 'hq.settle',
            businessType: 'settlement',
            idempotencyKey: `auto:hq.settle:${settleDate}`,
            organizationId: orgId,
            storeId: null,
            actorUserId: null,
            payload: { date: settleDate },
          };
          const existingAuto = idemRepo.getKey(autoOwner);
          if (!existingAuto) {
            idemRepo.executeInTransaction(autoOwner, () => ({ responseStatus: 200, responseBody: out.result }), clock);
          }
        }
        return decorateResult(out);
      });
    },

    updateBanner(who, body, clock = now(), { session = null } = {}) {
      authorize(who, 'hq:banner', { message: '无权修改首页宣传 Banner（需要 hq:banner 权限）' });
      requireThat(typeof body.active === 'boolean', '请选择是否启用宣传图', 400);
      const banner = {
        kicker: shortText(body.kicker, 24),
        title: shortText(body.title, 32, false),
        subtitle: shortText(body.subtitle, 70),
        cta: shortText(body.cta, 16, false),
        active: body.active,
      };
      return runServiceTx(tx => {
        const catRepo = createCatalogRepository(tx);
        const auditRepo = createAuditRepository(tx);
        const actorUserId = auditRepo.ensureActorUser(orgId, who, clock);
        const saved = catRepo.setBanner(orgId, banner, clock);
        auditRepo.appendAuditLog({
          organizationId: orgId,
          storeId: null,
          actorUserId,
          actorLabel: actorLabelFromWho(who, session),
          action: 'hq.banner.update',
          targetType: 'banner',
          targetId: orgId,
          outcome: 'success',
          detail: { active: saved.active, title: saved.title },
        }, clock);
        catRepo.recordBusinessWrite(orgId, 'hq.banner.update', clock);
        return saved;
      });
    },

    recordAuthAudit({
      session = null,
      actor = null,
      action,
      target = 'auth',
      targetType = 'auth',
      permissionCode = null,
      storeId = null,
      before = null,
      after = null,
      detail = {},
      outcome = 'success',
    }, clock = now()) {
      try {
        withTransaction(db, tx => {
          const auditRepo = createAuditRepository(tx);
          const actorUserId = session?.userId || session?.username
            ? auditRepo.ensureActorUser(orgId, { userId: session.userId, role: session.role, username: session.username }, clock)
            : null;
          auditRepo.appendAuditLog({
            organizationId: orgId,
            storeId: storeId ?? session?.storeId ?? null,
            actorUserId,
            actorLabel: actor || formatActor(session),
            permissionCode,
            action,
            targetType,
            targetId: target,
            outcome,
            before,
            after,
            detail,
          }, clock);
        });
        return true;
      } catch (err) {
        console.error('[sqlite-audit] 安全审计写入失败:', err?.message || err);
        return false;
      }
    },

    syncBusinessWriteIfNeeded,

    listAuditLogs(filter = {}) {
      return createAuditRepository(db).listAuditLogs(filter);
    },
  };

  function resolveDiscrepancyOnTx(tx, { poId, body, who, session, actorUserId, clock, procRepo, payRepo, auditRepo, catRepo }) {
    const cur = procRepo.getById(poId);
    const disc = cur.discrepancyRecord;
    requireThat(disc, '该采购单没有签收差异单', 409);
    const rawAction = body?.action;
    const action = rawAction === DISCREPANCY_STATUSES.RESHIP_PENDING ? 'reshipped' : rawAction;
    requireThat(
      action === 'offset_confirmed' || action === 'reshipped' || action === 'closed_no_offset',
      '差异处理状态仅支持已确认冲销（offset_confirmed）、已补发（reshipped）或核实闭环（closed_no_offset）',
      400
    );
    const rawNote = body?.note ?? '';
    requireThat(typeof rawNote === 'string' && rawNote.trim().length > 0 && rawNote.trim().length <= 120, '请填写差异处理说明（1–120 字）', 400);
    const note = rawNote.trim();
    const targetStatus = action === 'reshipped' ? DISCREPANCY_STATUSES.RESHIP_PENDING : action;

    if (disc.status !== DISCREPANCY_STATUSES.PENDING) {
      if (disc.status === targetStatus && disc.resolutionNote === note) {
        return { responseStatus: 200, responseBody: toApiPurchaseOrder(cur, clock, catalog) };
      }
      requireThat(
        false,
        disc.status === DISCREPANCY_STATUSES.RESHIP_PENDING
          ? '该差异单已标记补发，正等待门店签收入库，不能修改处理结论'
          : '该差异单已处理闭环，不能重复处理或修改状态',
        409
      );
    }

    const ts = clock.toISOString();
    const by = who.username || 'hq';
    const events = [...(cur.snapshot.events || [])];

    if (action === 'offset_confirmed') {
      const initialReceipt = procRepo.getReceiptByStage(cur.id, 'initial');
      requireThat(initialReceipt && cur.paymentStatus === 'paid', '只有已付款且已验收的签收差异单可执行确认冲销', 409);
      const acceptedByPid = new Map(initialReceipt.items.map(i => [i.product_id, i.received_qty]));
      const refundFen = safeSum(
        cur.items.map(line => {
          const missing = safeSub(line.qty, acceptedByPid.get(line.productId) ?? 0, '差异数量');
          return safeMul(missing, line.unitFen, '差异冲销金额');
        }),
        '差异冲销汇总'
      );
      requireThat(refundFen > 0 && refundFen <= cur.totalFen && refundFen === disc.discrepancyFen, '差异冲销金额异常', 409);

      const ref = payRepo.recordPurchaseRefund(orgId, cur.storeId, cur, {
        amountFen: refundFen,
        reason: note,
        method: cur.snapshot.paymentMethod,
        discrepancyId: disc.id,
        actorUserId,
      }, clock);

      procRepo.updateDiscrepancyStatus(disc.id, cur.storeId, {
        status: DISCREPANCY_STATUSES.OFFSET_CONFIRMED,
        refundFen,
        resolutionNote: note,
        resolvedByUserId: actorUserId,
        resolvedAt: ts,
        eventType: 'discrepancy.offset_confirmed',
        payload: { refundFen, refundId: ref.refundId },
      }, clock);

      events.push({ type: 'discrepancy_offset', at: ts, nodeId: null, note });
      const nextPaymentStatus = refundFen === cur.totalFen ? 'refunded' : 'partially_refunded';
      const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
        paymentStatus: nextPaymentStatus,
        offsetFen: refundFen,
        snapshot: {
          refundId: ref.refundId,
          refundAmountFen: refundFen,
          discrepancyResolvedBy: by,
          events,
        },
      }, clock);

      auditRepo.appendAuditLog({
        organizationId: orgId,
        storeId: cur.storeId,
        actorUserId,
        actorLabel: actorLabelFromWho(who, session),
        action: 'supply.discrepancy.offset',
        targetType: 'purchase_discrepancy',
        targetId: disc.id,
        outcome: 'success',
        detail: { orderId: cur.id, discrepancyId: disc.id, storeId: cur.storeId, refundFen, status: DISCREPANCY_STATUSES.OFFSET_CONFIRMED },
      }, clock);
      catRepo.recordBusinessWrite(orgId, 'supply.discrepancy.offset', clock);
      return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
    }

    if (action === 'closed_no_offset') {
      procRepo.updateDiscrepancyStatus(disc.id, cur.storeId, {
        status: DISCREPANCY_STATUSES.CLOSED_NO_OFFSET,
        refundFen: 0,
        resolutionNote: note,
        resolvedByUserId: actorUserId,
        resolvedAt: ts,
        eventType: 'discrepancy.closed_no_offset',
        payload: {},
      }, clock);
      events.push({ type: 'discrepancy_closed_no_offset', at: ts, nodeId: null, note });
      const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
        snapshot: { discrepancyResolvedBy: by, events },
      }, clock);
      auditRepo.appendAuditLog({
        organizationId: orgId,
        storeId: cur.storeId,
        actorUserId,
        actorLabel: actorLabelFromWho(who, session),
        action: 'supply.discrepancy.close',
        targetType: 'purchase_discrepancy',
        targetId: disc.id,
        outcome: 'success',
        detail: { orderId: cur.id, discrepancyId: disc.id, storeId: cur.storeId, status: DISCREPANCY_STATUSES.CLOSED_NO_OFFSET },
      }, clock);
      catRepo.recordBusinessWrite(orgId, 'supply.discrepancy.close', clock);
      return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
    }

    // reshipped -> reship_pending
    procRepo.ensureShipment(cur.id, cur.storeId, cur.poNo, 'reship', {
      status: 'dispatched',
      routeSnapshot: cur.snapshot.nodes || [],
    }, clock);
    procRepo.updateDiscrepancyStatus(disc.id, cur.storeId, {
      status: DISCREPANCY_STATUSES.RESHIP_PENDING,
      refundFen: 0,
      resolutionNote: note,
      resolvedByUserId: null,
      resolvedAt: null,
      eventType: 'discrepancy.reshipped',
      payload: {},
    }, clock);
    events.push({ type: 'discrepancy_reshipped', at: ts, nodeId: null, note });
    const updated = procRepo.updateOrderFields(cur.id, cur.storeId, {
      deliveryStatus: 'reship_pending',
      snapshot: {
        reshippedAt: ts,
        reshippedBy: by,
        reshipReceivedAt: null,
        reshipReceivedBy: null,
        reshipReceipt: null,
        reshipReceiptNote: null,
        events,
      },
    }, clock);
    auditRepo.appendAuditLog({
      organizationId: orgId,
      storeId: cur.storeId,
      actorUserId,
      actorLabel: actorLabelFromWho(who, session),
      action: 'supply.discrepancy.reship',
      targetType: 'purchase_discrepancy',
      targetId: disc.id,
      outcome: 'success',
      detail: { orderId: cur.id, discrepancyId: disc.id, storeId: cur.storeId, status: DISCREPANCY_STATUSES.RESHIP_PENDING },
    }, clock);
    catRepo.recordBusinessWrite(orgId, 'supply.discrepancy.reship', clock);
    return { responseStatus: 200, responseBody: toApiPurchaseOrder(updated, clock, catalog) };
  }
}
