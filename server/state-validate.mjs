import {
  loadCatalog,
  MAX_ORDER_TOTAL_FEN,
  MAX_STOCK_QTY,
} from './catalog.mjs';

export const SUPPORTED_SCHEMA_VERSION = 1;

const REQUIRED_ARRAY_FIELDS = ['orders', 'ledger', 'batches', 'procurement'];
const REQUIRED_OBJECT_FIELDS = ['banner', 'storeOps', 'pickupCounters'];

export const ORDER_STATUSES = Object.freeze(new Set([
  'pending_payment',
  'paid',
  'preparing',
  'ready',
  'completed',
  'refunded',
  'expired',
]));

export const ORDER_REFUNDABLE_STATUSES = Object.freeze(new Set([
  'paid',
  'preparing',
  'ready',
  'completed',
]));

export const ORDER_CHANNELS = Object.freeze(new Set(['mini', 'pos']));
export const ORDER_DINING_TYPES = Object.freeze(new Set(['pickup', 'dine_in']));
export const LEDGER_TYPES = Object.freeze(new Set(['sale', 'refund']));
export const BATCH_STATUSES = Object.freeze(new Set(['simulated', 'settled']));
export const PROCUREMENT_STATUSES = Object.freeze(new Set(['submitted']));

export const DELIVERY_STATUSES = Object.freeze(new Set([
  'await_pay',
  'await_dispatch',
  'packed',
  'in_transit',
  'delivered',
  'received',
  'received_with_issue',
  'reship_pending',
  'cancelled',
]));

export const PAYMENT_STATUSES = Object.freeze(new Set([
  'unpaid',
  'paid',
  'partially_refunded',
  'refunded',
]));

export const APPROVAL_STATUSES = Object.freeze(new Set([
  'pending',
  'approved',
  'rejected',
]));

export const DISCREPANCY_TYPES = Object.freeze(new Set(['shortage', 'damaged']));

export const DISCREPANCY_STATUSES_VALID = Object.freeze(new Set([
  'pending',
  'offset_confirmed',
  'reship_pending',
  'reship_received',
  'closed_no_offset',
  'reshipped', // 旧版兼容值，服务端加载时由 hydrateDiscrepancy 迁移
]));

export const WALLET_ENTRY_KINDS = Object.freeze(new Set(['debit', 'refund']));
export const PAYMENT_EVENT_KINDS = Object.freeze(new Set(['paid', 'refunded']));

const RETAIL_MOVEMENT_KINDS = Object.freeze(new Set([
  'retail_debit',
  'recipe_debit',
  'retail_refund',
  'recipe_refund',
]));

const PROCUREMENT_MOVEMENT_KINDS = Object.freeze(new Set([
  'supply_receipt',
  'supply_reship_receipt',
]));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ts = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ts)) return false;
  return new Date(ts).toISOString().slice(0, 10) === value;
}

function assertNonEmptyString(value, path) {
  if (!isNonEmptyString(value)) {
    throw new Error(`字段 ${path} 必须为非空字符串`);
  }
}

function assertStoreId(value, path, validStoreIds) {
  assertNonEmptyString(value, path);
  if (validStoreIds && !validStoreIds.has(value)) {
    throw new Error(`字段 ${path} 关联的门店不存在: ${JSON.stringify(value)}`);
  }
}

function assertNonNegFen(value, path, max = MAX_ORDER_TOTAL_FEN) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`金额字段 ${path} 必须为合法非负整数分（0..${max}），收到: ${JSON.stringify(value)}`);
  }
}

function assertSignedFen(value, path, { min = -MAX_ORDER_TOTAL_FEN, max = MAX_ORDER_TOTAL_FEN } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`金额字段 ${path} 必须为合法整数分（${min}..${max}），收到: ${JSON.stringify(value)}`);
  }
}

function assertPosInt(value, path, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`数量字段 ${path} 必须为合法正整数，收到: ${JSON.stringify(value)}`);
  }
}

function assertNonNegInt(value, path, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`字段 ${path} 必须为合法非负整数，收到: ${JSON.stringify(value)}`);
  }
}

function assertEnum(value, allowedSet, path) {
  if (typeof value !== 'string' || !allowedSet.has(value)) {
    throw new Error(`枚举字段 ${path} 值不合法: ${JSON.stringify(value)}`);
  }
}

function validateOrderLineItems(items, basePath) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`字段 ${basePath} 必须为非空数组`);
  }
  for (let j = 0; j < items.length; j++) {
    const item = items[j];
    const p = `${basePath}[${j}]`;
    if (!isPlainObject(item)) {
      throw new Error(`元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(item.productId, `${p}.productId`);
    assertPosInt(item.qty, `${p}.qty`, 1000);
    assertNonNegFen(item.unitFen, `${p}.unitFen`);
    assertNonNegFen(item.totalFen, `${p}.totalFen`);
  }
}

function validateOrders(orders, validStoreIds) {
  const ordersById = new Map();
  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    const p = `orders[${i}]`;
    if (!isPlainObject(order)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(order.id, `${p}.id`);
    if (ordersById.has(order.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${order.id}`);
    }
    ordersById.set(order.id, order);
    assertStoreId(order.storeId, `${p}.storeId`, validStoreIds);
    assertEnum(order.status, ORDER_STATUSES, `${p}.status`);
    assertNonNegFen(order.totalFen, `${p}.totalFen`);
    validateOrderLineItems(order.items, `${p}.items`);

    if (order.number !== undefined) assertNonEmptyString(order.number, `${p}.number`);
    if (order.channel !== undefined) assertEnum(order.channel, ORDER_CHANNELS, `${p}.channel`);
    if (order.diningType !== undefined) assertEnum(order.diningType, ORDER_DINING_TYPES, `${p}.diningType`);
    if (order.refundedFromStatus !== undefined && order.refundedFromStatus !== null) {
      assertEnum(order.refundedFromStatus, ORDER_REFUNDABLE_STATUSES, `${p}.refundedFromStatus`);
    }
    if (order.businessDate !== undefined && !isValidDateString(order.businessDate)) {
      throw new Error(`字段 ${p}.businessDate 日期格式异常: ${JSON.stringify(order.businessDate)}`);
    }
    if (order.paidBusinessDate !== undefined && order.paidBusinessDate !== null && !isValidDateString(order.paidBusinessDate)) {
      throw new Error(`字段 ${p}.paidBusinessDate 日期格式异常: ${JSON.stringify(order.paidBusinessDate)}`);
    }
    if (order.refundedBusinessDate !== undefined && order.refundedBusinessDate !== null && !isValidDateString(order.refundedBusinessDate)) {
      throw new Error(`字段 ${p}.refundedBusinessDate 日期格式异常: ${JSON.stringify(order.refundedBusinessDate)}`);
    }
  }
  return ordersById;
}

function validateReceiptRows(rows, path) {
  if (!Array.isArray(rows)) {
    throw new Error(`字段 ${path} 必须为数组`);
  }
  for (let j = 0; j < rows.length; j++) {
    const row = rows[j];
    const p = `${path}[${j}]`;
    if (!isPlainObject(row)) {
      throw new Error(`元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(row.productId, `${p}.productId`);
    assertNonNegInt(row.acceptedQty, `${p}.acceptedQty`, 1000);
  }
}

function validateDiscrepancy(disc, path, validStoreIds, parentOrder, seenDiscrepancyIds) {
  if (!isPlainObject(disc)) {
    throw new Error(`字段 ${path} 必须为非空对象`);
  }
  assertNonEmptyString(disc.id, `${path}.id`);
  if (seenDiscrepancyIds.has(disc.id)) {
    throw new Error(`采购差异单 ${path}.id 重复: ${disc.id}`);
  }
  seenDiscrepancyIds.add(disc.id);
  assertNonEmptyString(disc.orderId, `${path}.orderId`);
  assertStoreId(disc.storeId, `${path}.storeId`, validStoreIds);
  if (disc.orderId !== parentOrder.id) {
    throw new Error(`采购差异单 ${path}.orderId (${disc.orderId}) 与所属采购单 ID (${parentOrder.id}) 不一致`);
  }
  if (disc.storeId !== parentOrder.storeId) {
    throw new Error(`采购差异单 ${path}.storeId (${disc.storeId}) 与所属采购单 ${parentOrder.id} 所属门店 (${parentOrder.storeId}) 不一致`);
  }
  assertEnum(disc.type, DISCREPANCY_TYPES, `${path}.type`);
  assertEnum(disc.status, DISCREPANCY_STATUSES_VALID, `${path}.status`);
  assertNonNegFen(disc.amountFen, `${path}.amountFen`);
  if (disc.refundFen !== undefined && disc.refundFen !== null) {
    assertNonNegFen(disc.refundFen, `${path}.refundFen`);
  }
  if (!Array.isArray(disc.items)) {
    throw new Error(`字段 ${path}.items 必须为数组`);
  }
  for (let j = 0; j < disc.items.length; j++) {
    const item = disc.items[j];
    const ip = `${path}.items[${j}]`;
    if (!isPlainObject(item)) {
      throw new Error(`元素 ${ip} 必须为非空对象`);
    }
    assertNonEmptyString(item.productId, `${ip}.productId`);
    assertNonNegInt(item.diffQty, `${ip}.diffQty`, 1000);
    assertNonNegFen(item.unitFen, `${ip}.unitFen`);
    assertNonNegFen(item.diffFen, `${ip}.diffFen`);
  }
}

function validateProcurement(procurement, validStoreIds) {
  const procurementById = new Map();
  const seenDiscrepancyIds = new Set();
  for (let i = 0; i < procurement.length; i++) {
    const order = procurement[i];
    const p = `procurement[${i}]`;
    if (!isPlainObject(order)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(order.id, `${p}.id`);
    if (procurementById.has(order.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${order.id}`);
    }
    procurementById.set(order.id, order);
    assertStoreId(order.storeId, `${p}.storeId`, validStoreIds);
    assertNonNegFen(order.totalFen, `${p}.totalFen`);
    validateOrderLineItems(order.items, `${p}.items`);

    if (order.status === undefined && order.deliveryStatus === undefined) {
      throw new Error(`字段 ${p}.status 缺失`);
    }
    if (order.status !== undefined) {
      assertEnum(order.status, PROCUREMENT_STATUSES, `${p}.status`);
    }
    if (order.deliveryStatus !== undefined) {
      assertEnum(order.deliveryStatus, DELIVERY_STATUSES, `${p}.deliveryStatus`);
    }
    if (order.paymentStatus !== undefined) {
      assertEnum(order.paymentStatus, PAYMENT_STATUSES, `${p}.paymentStatus`);
    }
    if (order.approvalStatus !== undefined) {
      assertEnum(order.approvalStatus, APPROVAL_STATUSES, `${p}.approvalStatus`);
    }
    if (order.refundAmountFen !== undefined && order.refundAmountFen !== null) {
      assertNonNegFen(order.refundAmountFen, `${p}.refundAmountFen`);
    }
    if (order.purchasePaymentId !== undefined && order.purchasePaymentId !== null) {
      assertNonEmptyString(order.purchasePaymentId, `${p}.purchasePaymentId`);
    }
    if (order.refundId !== undefined && order.refundId !== null) {
      assertNonEmptyString(order.refundId, `${p}.refundId`);
    }
    if (order.receipt !== undefined && order.receipt !== null) {
      validateReceiptRows(order.receipt, `${p}.receipt`);
    }
    if (order.reshipReceipt !== undefined && order.reshipReceipt !== null) {
      validateReceiptRows(order.reshipReceipt, `${p}.reshipReceipt`);
    }
    if (order.discrepancy !== undefined && order.discrepancy !== null) {
      validateDiscrepancy(order.discrepancy, `${p}.discrepancy`, validStoreIds, order, seenDiscrepancyIds);
    }
    if (order.issueResolution !== undefined && order.issueResolution !== null) {
      if (!isPlainObject(order.issueResolution)) {
        throw new Error(`字段 ${p}.issueResolution 必须为对象`);
      }
      if (order.issueResolution.refundFen !== undefined && order.issueResolution.refundFen !== null) {
        assertNonNegFen(order.issueResolution.refundFen, `${p}.issueResolution.refundFen`);
      }
    }
  }
  return procurementById;
}

function validateLedger(ledger, validStoreIds, ordersById) {
  const ledgerById = new Map();
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const p = `ledger[${i}]`;
    if (!isPlainObject(row)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(row.id, `${p}.id`);
    if (ledgerById.has(row.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${row.id}`);
    }
    ledgerById.set(row.id, row);
    assertNonEmptyString(row.orderId, `${p}.orderId`);
    assertStoreId(row.storeId, `${p}.storeId`, validStoreIds);
    assertEnum(row.type, LEDGER_TYPES, `${p}.type`);
    if (row.type === 'sale') {
      assertNonNegFen(row.amountFen, `${p}.amountFen`);
    } else {
      assertSignedFen(row.amountFen, `${p}.amountFen`, { min: -MAX_ORDER_TOTAL_FEN, max: 0 });
    }
    if (!isValidDateString(row.businessDate)) {
      throw new Error(`字段 ${p}.businessDate 日期格式异常: ${JSON.stringify(row.businessDate)}`);
    }
    if (row.allocatedBatchId !== undefined && row.allocatedBatchId !== null) {
      assertNonEmptyString(row.allocatedBatchId, `${p}.allocatedBatchId`);
    }

    const order = ordersById.get(row.orderId);
    if (!order) {
      throw new Error(`账本流水 ${p}.orderId 关联的订单不存在: ${JSON.stringify(row.orderId)}`);
    }
    if (row.storeId !== order.storeId) {
      throw new Error(
        `账本流水 ${p}.storeId (${row.storeId}) 与关联订单 ${row.orderId} 所属门店 (${order.storeId}) 不一致`
      );
    }
  }
  return ledgerById;
}

function validateBatches(batches, validStoreIds, ledgerById) {
  const batchesById = new Map();
  const allocatedLedgerToBatch = new Map();
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const p = `batches[${i}]`;
    if (!isPlainObject(batch)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(batch.id, `${p}.id`);
    if (batchesById.has(batch.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${batch.id}`);
    }
    batchesById.set(batch.id, batch);
    assertStoreId(batch.storeId, `${p}.storeId`, validStoreIds);
    if (!isValidDateString(batch.date)) {
      throw new Error(`字段 ${p}.date 日期格式异常: ${JSON.stringify(batch.date)}`);
    }
    assertEnum(batch.status, BATCH_STATUSES, `${p}.status`);
    assertNonNegFen(batch.salesFen, `${p}.salesFen`, Number.MAX_SAFE_INTEGER);
    assertNonNegFen(batch.refundsFen, `${p}.refundsFen`, Number.MAX_SAFE_INTEGER);
    assertNonNegFen(batch.feeFen, `${p}.feeFen`, Number.MAX_SAFE_INTEGER);
    assertNonNegFen(batch.netFen, `${p}.netFen`, Number.MAX_SAFE_INTEGER);
    if (!Array.isArray(batch.entries)) {
      throw new Error(`字段 ${p}.entries 必须为数组`);
    }
    for (let j = 0; j < batch.entries.length; j++) {
      const ledgerId = batch.entries[j];
      assertNonEmptyString(ledgerId, `${p}.entries[${j}]`);
      const ledgerRow = ledgerById.get(ledgerId);
      if (!ledgerRow) {
        throw new Error(`结算批次 ${p}.entries[${j}] 关联的账本流水不存在: ${JSON.stringify(ledgerId)}`);
      }
      if (ledgerRow.storeId !== batch.storeId) {
        throw new Error(
          `结算批次 ${p}.entries[${j}] 关联的账本流水 ${ledgerId} 所属门店 (${ledgerRow.storeId}) 与批次门店 (${batch.storeId}) 不一致`
        );
      }
      if (allocatedLedgerToBatch.has(ledgerId)) {
        const prevBatchId = allocatedLedgerToBatch.get(ledgerId);
        throw new Error(
          prevBatchId === batch.id
            ? `结算批次 ${p}.entries[${j}] 重复包含账本流水: ${ledgerId}`
            : `账本流水 ${ledgerId} 被多个结算批次重复分配: ${prevBatchId} 与 ${batch.id}`
        );
      }
      allocatedLedgerToBatch.set(ledgerId, batch.id);
      if (ledgerRow.allocatedBatchId !== batch.id) {
        throw new Error(
          `账本流水 ${ledgerId} 的 allocatedBatchId (${JSON.stringify(ledgerRow.allocatedBatchId ?? null)}) 与所属结算批次 ${batch.id} 不一致`
        );
      }
    }
  }
  return { batchesById, allocatedLedgerToBatch };
}

function validateLedgerBatchLinks(ledger, batchesById, allocatedLedgerToBatch) {
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const p = `ledger[${i}]`;
    if (row.allocatedBatchId === undefined || row.allocatedBatchId === null) continue;
    const batch = batchesById.get(row.allocatedBatchId);
    if (!batch) {
      throw new Error(`账本流水 ${p}.allocatedBatchId 关联的结算批次不存在: ${JSON.stringify(row.allocatedBatchId)}`);
    }
    if (batch.storeId !== row.storeId) {
      throw new Error(
        `账本流水 ${p}.storeId (${row.storeId}) 与关联结算批次 ${batch.id} 所属门店 (${batch.storeId}) 不一致`
      );
    }
    if (allocatedLedgerToBatch.get(row.id) !== batch.id) {
      throw new Error(
        `账本流水 ${p} (id=${row.id}) 指向结算批次 ${batch.id}，但该批次 entries 未包含此流水`
      );
    }
  }
}

function validateStoreOps(storeOps, validStoreIds) {
  for (const [storeId, ops] of Object.entries(storeOps)) {
    assertStoreId(storeId, `storeOps.${storeId}`, validStoreIds);
    if (!isPlainObject(ops)) {
      throw new Error(`字段 storeOps.${storeId} 必须为非空对象`);
    }
    if (ops.storeId !== undefined && ops.storeId !== null) {
      assertStoreId(ops.storeId, `storeOps.${storeId}.storeId`, validStoreIds);
      if (ops.storeId !== storeId) {
        throw new Error(`字段 storeOps.${storeId}.storeId (${ops.storeId}) 与所属门店键 (${storeId}) 不一致`);
      }
    }
    if (ops.isOpen !== undefined && typeof ops.isOpen !== 'boolean') {
      throw new Error(`字段 storeOps.${storeId}.isOpen 必须为布尔值`);
    }
    if (ops.soldOutProductIds !== undefined) {
      if (!Array.isArray(ops.soldOutProductIds)) {
        throw new Error(`字段 storeOps.${storeId}.soldOutProductIds 必须为数组`);
      }
      for (let i = 0; i < ops.soldOutProductIds.length; i++) {
        assertNonEmptyString(ops.soldOutProductIds[i], `storeOps.${storeId}.soldOutProductIds[${i}]`);
      }
    }
  }
}

function validatePickupCounters(pickupCounters, validStoreIds) {
  for (const [key, count] of Object.entries(pickupCounters)) {
    assertNonEmptyString(key, 'pickupCounters 键名');
    const sep = key.indexOf(':');
    if (sep > 0) {
      const storeId = key.slice(0, sep);
      assertStoreId(storeId, `pickupCounters[${key}]`, validStoreIds);
    }
    assertNonNegInt(count, `pickupCounters[${key}]`);
  }
}

function validateSupply(supply, validStoreIds, procurementById) {
  if (!isPlainObject(supply)) {
    throw new Error('可选字段 supply 格式异常，应为对象');
  }
  const paymentEventsById = new Map();
  const seenWalletEntryIds = new Set();

  if (supply.wallets !== undefined) {
    if (!isPlainObject(supply.wallets)) {
      throw new Error('字段 supply.wallets 格式异常，应为对象');
    }
    for (const [storeId, wallet] of Object.entries(supply.wallets)) {
      assertStoreId(storeId, `supply.wallets.${storeId}`, validStoreIds);
      if (!isPlainObject(wallet)) {
        throw new Error(`字段 supply.wallets.${storeId} 必须为非空对象`);
      }
      assertNonNegFen(wallet.balanceFen, `supply.wallets.${storeId}.balanceFen`, Number.MAX_SAFE_INTEGER);
      if (wallet.entries !== undefined) {
        if (!Array.isArray(wallet.entries)) {
          throw new Error(`字段 supply.wallets.${storeId}.entries 必须为数组`);
        }
        for (let i = 0; i < wallet.entries.length; i++) {
          const entry = wallet.entries[i];
          const p = `supply.wallets.${storeId}.entries[${i}]`;
          if (!isPlainObject(entry)) {
            throw new Error(`元素 ${p} 必须为非空对象`);
          }
          assertNonEmptyString(entry.id, `${p}.id`);
          if (seenWalletEntryIds.has(entry.id)) {
            throw new Error(`采购钱包流水 ${p}.id 重复: ${entry.id}`);
          }
          seenWalletEntryIds.add(entry.id);
          assertNonEmptyString(entry.orderId, `${p}.orderId`);
          assertEnum(entry.kind, WALLET_ENTRY_KINDS, `${p}.kind`);
          if (entry.kind === 'debit') {
            assertSignedFen(entry.amountFen, `${p}.amountFen`, { min: -MAX_ORDER_TOTAL_FEN, max: 0 });
          } else {
            assertNonNegFen(entry.amountFen, `${p}.amountFen`);
          }
          if (entry.storeId !== undefined && entry.storeId !== null) {
            assertStoreId(entry.storeId, `${p}.storeId`, validStoreIds);
            if (entry.storeId !== storeId) {
              throw new Error(`采购钱包流水 ${p}.storeId (${entry.storeId}) 与所属钱包门店 (${storeId}) 不一致`);
            }
          }
          const order = procurementById.get(entry.orderId);
          if (!order) {
            throw new Error(`采购钱包流水 ${p}.orderId 关联的采购单不存在: ${JSON.stringify(entry.orderId)}`);
          }
          if (order.storeId !== storeId) {
            throw new Error(
              `采购钱包流水 ${p} 归属门店 (${storeId}) 与关联采购单 ${entry.orderId} 所属门店 (${order.storeId}) 不一致`
            );
          }
        }
      }
    }
  }
  if (supply.paymentEvents !== undefined) {
    if (!Array.isArray(supply.paymentEvents)) {
      throw new Error('字段 supply.paymentEvents 格式异常，应为数组');
    }
    for (let i = 0; i < supply.paymentEvents.length; i++) {
      const ev = supply.paymentEvents[i];
      const p = `supply.paymentEvents[${i}]`;
      if (!isPlainObject(ev)) {
        throw new Error(`元素 ${p} 必须为非空对象`);
      }
      assertNonEmptyString(ev.id, `${p}.id`);
      if (paymentEventsById.has(ev.id)) {
        throw new Error(`采购付款事件 ${p}.id 重复: ${ev.id}`);
      }
      paymentEventsById.set(ev.id, ev);
      assertNonEmptyString(ev.orderId, `${p}.orderId`);
      assertStoreId(ev.storeId, `${p}.storeId`, validStoreIds);
      assertEnum(ev.kind, PAYMENT_EVENT_KINDS, `${p}.kind`);
      if (ev.kind === 'paid') {
        assertNonNegFen(ev.amountFen, `${p}.amountFen`);
      } else {
        assertSignedFen(ev.amountFen, `${p}.amountFen`, { min: -MAX_ORDER_TOTAL_FEN, max: 0 });
      }
      const order = procurementById.get(ev.orderId);
      if (!order) {
        throw new Error(`采购付款事件 ${p}.orderId 关联的采购单不存在: ${JSON.stringify(ev.orderId)}`);
      }
      if (ev.storeId !== order.storeId) {
        throw new Error(
          `采购付款事件 ${p}.storeId (${ev.storeId}) 与关联采购单 ${ev.orderId} 所属门店 (${order.storeId}) 不一致`
        );
      }
    }
  }
  return paymentEventsById;
}

function validateProcurementPaymentRefs(procurement, paymentEventsById) {
  for (let i = 0; i < procurement.length; i++) {
    const order = procurement[i];
    const p = `procurement[${i}]`;
    if (order.purchasePaymentId !== undefined && order.purchasePaymentId !== null) {
      const ev = paymentEventsById.get(order.purchasePaymentId);
      if (!ev) {
        throw new Error(`采购单 ${p}.purchasePaymentId 关联的采购付款事件不存在: ${JSON.stringify(order.purchasePaymentId)}`);
      }
      if (ev.orderId !== order.id) {
        throw new Error(`采购单 ${p}.purchasePaymentId 关联的付款事件 ${ev.id} 指向其他采购单 (${ev.orderId})`);
      }
      if (ev.storeId !== order.storeId) {
        throw new Error(
          `采购单 ${p}.purchasePaymentId 关联的付款事件 ${ev.id} 所属门店 (${ev.storeId}) 与采购单门店 (${order.storeId}) 不一致`
        );
      }
      if (ev.kind !== 'paid') {
        throw new Error(`采购单 ${p}.purchasePaymentId 关联的付款事件 ${ev.id} 类型异常: ${JSON.stringify(ev.kind)}`);
      }
    }
    if (order.refundId !== undefined && order.refundId !== null) {
      const ev = paymentEventsById.get(order.refundId);
      if (!ev) {
        throw new Error(`采购单 ${p}.refundId 关联的采购退款事件不存在: ${JSON.stringify(order.refundId)}`);
      }
      if (ev.orderId !== order.id) {
        throw new Error(`采购单 ${p}.refundId 关联的退款事件 ${ev.id} 指向其他采购单 (${ev.orderId})`);
      }
      if (ev.storeId !== order.storeId) {
        throw new Error(
          `采购单 ${p}.refundId 关联的退款事件 ${ev.id} 所属门店 (${ev.storeId}) 与采购单门店 (${order.storeId}) 不一致`
        );
      }
      if (ev.kind !== 'refunded') {
        throw new Error(`采购单 ${p}.refundId 关联的退款事件 ${ev.id} 类型异常: ${JSON.stringify(ev.kind)}`);
      }
    }
  }
}

function validateInventoryOrderRecordMap(records, label, pathPrefix, storeId, ordersById, validStoreIds) {
  if (!isPlainObject(records)) {
    throw new Error(`字段 ${pathPrefix} 必须为对象`);
  }
  for (const [orderId, rec] of Object.entries(records)) {
    assertNonEmptyString(orderId, `${pathPrefix} 键名`);
    if (!isPlainObject(rec)) {
      throw new Error(`字段 ${pathPrefix}.${orderId} 必须为非空对象`);
    }
    if (rec.grams !== undefined) {
      assertNonNegInt(rec.grams, `${pathPrefix}.${orderId}.grams`, MAX_STOCK_QTY);
    }
    if (rec.ingredients !== undefined) {
      if (!isPlainObject(rec.ingredients)) {
        throw new Error(`字段 ${pathPrefix}.${orderId}.ingredients 必须为对象`);
      }
      for (const [ingId, qty] of Object.entries(rec.ingredients)) {
        assertNonEmptyString(ingId, `${pathPrefix}.${orderId}.ingredients 键名`);
        assertNonNegInt(qty, `${pathPrefix}.${orderId}.ingredients.${ingId}`, MAX_STOCK_QTY);
      }
    }
    if (rec.storeId !== undefined && rec.storeId !== null) {
      assertStoreId(rec.storeId, `${pathPrefix}.${orderId}.storeId`, validStoreIds);
      if (rec.storeId !== storeId) {
        throw new Error(`${label} ${pathPrefix}.${orderId}.storeId (${rec.storeId}) 与所属库存门店 (${storeId}) 不一致`);
      }
    }
    const order = ordersById.get(orderId);
    if (!order) {
      throw new Error(`${label} ${pathPrefix}.${orderId} 关联的订单不存在`);
    }
    if (order.storeId !== storeId) {
      throw new Error(
        `${label} ${pathPrefix}.${orderId} 归属门店 (${storeId}) 与关联订单所属门店 (${order.storeId}) 不一致`
      );
    }
  }
}

function validateInventory(inventory, validStoreIds, { ordersById, procurementById }) {
  if (!isPlainObject(inventory)) {
    throw new Error('可选字段 inventory 格式异常，应为对象');
  }
  for (const [storeId, row] of Object.entries(inventory)) {
    assertStoreId(storeId, `inventory.${storeId}`, validStoreIds);
    if (!isPlainObject(row)) {
      throw new Error(`字段 inventory.${storeId} 必须为非空对象`);
    }
    assertNonNegInt(row.riceGrams, `inventory.${storeId}.riceGrams`, MAX_STOCK_QTY);
    if (row.ingredients !== undefined) {
      if (!isPlainObject(row.ingredients)) {
        throw new Error(`字段 inventory.${storeId}.ingredients 必须为对象`);
      }
      for (const [ingId, qty] of Object.entries(row.ingredients)) {
        assertNonEmptyString(ingId, `inventory.${storeId}.ingredients 键名`);
        assertNonNegInt(qty, `inventory.${storeId}.ingredients.${ingId}`, MAX_STOCK_QTY);
      }
    }
    if (row.holds !== undefined) {
      if (!isPlainObject(row.holds)) {
        throw new Error(`字段 inventory.${storeId}.holds 必须为对象`);
      }
      for (const [orderId, hold] of Object.entries(row.holds)) {
        assertNonEmptyString(orderId, `inventory.${storeId}.holds 键名`);
        if (!isPlainObject(hold)) {
          throw new Error(`字段 inventory.${storeId}.holds.${orderId} 必须为非空对象`);
        }
        assertNonNegInt(hold.grams, `inventory.${storeId}.holds.${orderId}.grams`, MAX_STOCK_QTY);
        if (typeof hold.expiresAt !== 'number' || !Number.isFinite(hold.expiresAt)) {
          throw new Error(`字段 inventory.${storeId}.holds.${orderId}.expiresAt 必须为有效时间戳`);
        }
        if (hold.ingredients !== undefined) {
          if (!isPlainObject(hold.ingredients)) {
            throw new Error(`字段 inventory.${storeId}.holds.${orderId}.ingredients 必须为对象`);
          }
          for (const [ingId, qty] of Object.entries(hold.ingredients)) {
            assertNonEmptyString(ingId, `inventory.${storeId}.holds.${orderId}.ingredients 键名`);
            assertNonNegInt(qty, `inventory.${storeId}.holds.${orderId}.ingredients.${ingId}`, MAX_STOCK_QTY);
          }
        }
        if (hold.storeId !== undefined && hold.storeId !== null) {
          assertStoreId(hold.storeId, `inventory.${storeId}.holds.${orderId}.storeId`, validStoreIds);
          if (hold.storeId !== storeId) {
            throw new Error(
              `库存占用 inventory.${storeId}.holds.${orderId}.storeId (${hold.storeId}) 与所属库存门店 (${storeId}) 不一致`
            );
          }
        }
        const order = ordersById.get(orderId);
        if (!order) {
          throw new Error(`库存占用 inventory.${storeId}.holds.${orderId} 关联的订单不存在`);
        }
        if (order.storeId !== storeId) {
          throw new Error(
            `库存占用 inventory.${storeId}.holds.${orderId} 归属门店 (${storeId}) 与关联订单所属门店 (${order.storeId}) 不一致`
          );
        }
      }
    }
    if (row.debits !== undefined) {
      validateInventoryOrderRecordMap(
        row.debits,
        '库存扣减记录',
        `inventory.${storeId}.debits`,
        storeId,
        ordersById,
        validStoreIds
      );
    }
    if (row.refunds !== undefined) {
      validateInventoryOrderRecordMap(
        row.refunds,
        '库存退款回补记录',
        `inventory.${storeId}.refunds`,
        storeId,
        ordersById,
        validStoreIds
      );
    }
    if (row.receipts !== undefined) {
      if (!isPlainObject(row.receipts)) {
        throw new Error(`字段 inventory.${storeId}.receipts 必须为对象`);
      }
      for (const [receiptKey, flag] of Object.entries(row.receipts)) {
        assertNonEmptyString(receiptKey, `inventory.${storeId}.receipts 键名`);
        if (typeof flag !== 'boolean') {
          throw new Error(`字段 inventory.${storeId}.receipts.${receiptKey} 必须为布尔值`);
        }
        const purchaseId = receiptKey.endsWith(':reship')
          ? receiptKey.slice(0, -':reship'.length)
          : receiptKey;
        assertNonEmptyString(purchaseId, `inventory.${storeId}.receipts.${receiptKey}`);
        const proc = procurementById.get(purchaseId);
        if (!proc) {
          throw new Error(
            `采购签收入库记录 inventory.${storeId}.receipts.${receiptKey} 关联的采购单不存在: ${JSON.stringify(purchaseId)}`
          );
        }
        if (proc.storeId !== storeId) {
          throw new Error(
            `采购签收入库记录 inventory.${storeId}.receipts.${receiptKey} 归属门店 (${storeId}) 与关联采购单 ${purchaseId} 所属门店 (${proc.storeId}) 不一致`
          );
        }
      }
    }
    if (row.supplies !== undefined) {
      if (!isPlainObject(row.supplies)) {
        throw new Error(`字段 inventory.${storeId}.supplies 必须为对象`);
      }
      for (const [supId, qty] of Object.entries(row.supplies)) {
        assertNonEmptyString(supId, `inventory.${storeId}.supplies 键名`);
        assertNonNegInt(qty, `inventory.${storeId}.supplies.${supId}`, MAX_STOCK_QTY);
      }
    }
    if (row.batches !== undefined) {
      if (!Array.isArray(row.batches)) {
        throw new Error(`字段 inventory.${storeId}.batches 必须为数组`);
      }
      for (let i = 0; i < row.batches.length; i++) {
        const b = row.batches[i];
        const bp = `inventory.${storeId}.batches[${i}]`;
        if (!isPlainObject(b)) {
          throw new Error(`元素 ${bp} 必须为非空对象`);
        }
        assertNonEmptyString(b.batchNo, `${bp}.batchNo`);
        assertNonEmptyString(b.productId, `${bp}.productId`);
        assertNonNegInt(b.qty, `${bp}.qty`, MAX_STOCK_QTY);
        if (b.storeId !== undefined) {
          assertStoreId(b.storeId, `${bp}.storeId`, validStoreIds);
          if (b.storeId !== storeId) {
            throw new Error(`库存批次 ${bp}.storeId (${b.storeId}) 与所属库存门店 (${storeId}) 不一致`);
          }
        }
        if (b.orderId !== undefined) {
          assertNonEmptyString(b.orderId, `${bp}.orderId`);
          const proc = procurementById.get(b.orderId);
          if (!proc) {
            throw new Error(`库存批次 ${bp}.orderId 关联的采购单不存在: ${JSON.stringify(b.orderId)}`);
          }
          if (proc.storeId !== storeId) {
            throw new Error(
              `库存批次 ${bp}.orderId 关联的采购单 ${b.orderId} 所属门店 (${proc.storeId}) 与库存门店 (${storeId}) 不一致`
            );
          }
        }
        if (b.purchaseId !== undefined) {
          assertNonEmptyString(b.purchaseId, `${bp}.purchaseId`);
          const proc = procurementById.get(b.purchaseId);
          if (!proc) {
            throw new Error(`库存批次 ${bp}.purchaseId 关联的采购单不存在: ${JSON.stringify(b.purchaseId)}`);
          }
          if (proc.storeId !== storeId) {
            throw new Error(
              `库存批次 ${bp}.purchaseId 关联的采购单 ${b.purchaseId} 所属门店 (${proc.storeId}) 与库存门店 (${storeId}) 不一致`
            );
          }
        }
      }
    }
    if (row.movements !== undefined) {
      if (!Array.isArray(row.movements)) {
        throw new Error(`字段 inventory.${storeId}.movements 必须为数组`);
      }
      for (let i = 0; i < row.movements.length; i++) {
        const m = row.movements[i];
        const mp = `inventory.${storeId}.movements[${i}]`;
        if (!isPlainObject(m)) {
          throw new Error(`元素 ${mp} 必须为非空对象`);
        }
        if (m.storeId !== undefined) {
          assertStoreId(m.storeId, `${mp}.storeId`, validStoreIds);
          if (m.storeId !== storeId) {
            throw new Error(`库存变动 ${mp}.storeId (${m.storeId}) 与所属库存门店 (${storeId}) 不一致`);
          }
        }
        if (m.purchaseId !== undefined) {
          assertNonEmptyString(m.purchaseId, `${mp}.purchaseId`);
          const proc = procurementById.get(m.purchaseId);
          if (!proc) {
            throw new Error(`库存变动 ${mp}.purchaseId 关联的采购单不存在: ${JSON.stringify(m.purchaseId)}`);
          }
          if (proc.storeId !== storeId) {
            throw new Error(
              `库存变动 ${mp}.purchaseId 关联的采购单 ${m.purchaseId} 所属门店 (${proc.storeId}) 与库存门店 (${storeId}) 不一致`
            );
          }
        }
        if (m.orderId !== undefined) {
          assertNonEmptyString(m.orderId, `${mp}.orderId`);
          if (RETAIL_MOVEMENT_KINDS.has(m.kind)) {
            const order = ordersById.get(m.orderId);
            if (!order) {
              throw new Error(`库存变动 ${mp}.orderId 关联的零售订单不存在: ${JSON.stringify(m.orderId)}`);
            }
            if (order.storeId !== storeId) {
              throw new Error(
                `库存变动 ${mp}.orderId 关联的零售订单 ${m.orderId} 所属门店 (${order.storeId}) 与库存门店 (${storeId}) 不一致`
              );
            }
          } else if (PROCUREMENT_MOVEMENT_KINDS.has(m.kind)) {
            const proc = procurementById.get(m.orderId);
            if (!proc) {
              throw new Error(`库存变动 ${mp}.orderId 关联的采购单不存在: ${JSON.stringify(m.orderId)}`);
            }
            if (proc.storeId !== storeId) {
              throw new Error(
                `库存变动 ${mp}.orderId 关联的采购单 ${m.orderId} 所属门店 (${proc.storeId}) 与库存门店 (${storeId}) 不一致`
              );
            }
          } else {
            const matched = ordersById.get(m.orderId) || procurementById.get(m.orderId);
            if (!matched) {
              throw new Error(`库存变动 ${mp}.orderId 关联的订单或采购单不存在: ${JSON.stringify(m.orderId)}`);
            }
            if (matched.storeId !== storeId) {
              throw new Error(
                `库存变动 ${mp}.orderId 关联的单据 ${m.orderId} 所属门店 (${matched.storeId}) 与库存门店 (${storeId}) 不一致`
              );
            }
          }
        }
      }
    }
  }
}

export function validateStateObject(parsed, { catalog, env = process.env } = {}) {
  if (!isPlainObject(parsed)) {
    throw new Error('数据根节点必须是 JSON 对象');
  }
  if (!hasOwn(parsed, 'schema') || parsed.schema !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `不支持的 schema 版本（仅支持 schema=${SUPPORTED_SCHEMA_VERSION}），收到: ${JSON.stringify(parsed.schema)}`
    );
  }

  for (const field of REQUIRED_ARRAY_FIELDS) {
    if (!hasOwn(parsed, field) || !Array.isArray(parsed[field])) {
      throw new Error(`缺少必要数组字段或类型异常: ${field}（应为数组）`);
    }
  }

  for (const field of REQUIRED_OBJECT_FIELDS) {
    if (!hasOwn(parsed, field) || !isPlainObject(parsed[field])) {
      throw new Error(`缺少必要对象字段或类型异常: ${field}（应为对象）`);
    }
  }

  const { banner } = parsed;
  if (
    typeof banner.kicker !== 'string'
    || typeof banner.title !== 'string'
    || banner.title.trim().length === 0
    || typeof banner.subtitle !== 'string'
    || typeof banner.cta !== 'string'
    || banner.cta.trim().length === 0
    || typeof banner.active !== 'boolean'
  ) {
    throw new Error('必要字段 banner 结构异常（需包含合法的 kicker/title/subtitle/cta/active）');
  }

  const activeCatalog = catalog ?? loadCatalog(env?.CATALOG_CONFIG_PATH);
  const validStoreIds = Array.isArray(activeCatalog?.stores) && activeCatalog.stores.length > 0
    ? new Set(activeCatalog.stores.map(s => s.id))
    : null;

  const ordersById = validateOrders(parsed.orders, validStoreIds);
  const procurementById = validateProcurement(parsed.procurement, validStoreIds);
  const ledgerById = validateLedger(parsed.ledger, validStoreIds, ordersById);
  const { batchesById, allocatedLedgerToBatch } = validateBatches(parsed.batches, validStoreIds, ledgerById);
  validateLedgerBatchLinks(parsed.ledger, batchesById, allocatedLedgerToBatch);
  validateStoreOps(parsed.storeOps, validStoreIds);
  validatePickupCounters(parsed.pickupCounters, validStoreIds);

  const paymentEventsById = parsed.supply !== undefined
    ? validateSupply(parsed.supply, validStoreIds, procurementById)
    : new Map();
  validateProcurementPaymentRefs(parsed.procurement, paymentEventsById);

  if (parsed.inventory !== undefined) {
    validateInventory(parsed.inventory, validStoreIds, { ordersById, procurementById });
  }

  return parsed;
}

export function validateDemoData(raw, options = {}) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('备份文件内容为空，校验失败');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`JSON 解析失败: ${err.message}`);
  }
  return validateStateObject(parsed, options);
}
