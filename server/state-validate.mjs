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
  const seenIds = new Set();
  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    const p = `orders[${i}]`;
    if (!isPlainObject(order)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(order.id, `${p}.id`);
    if (seenIds.has(order.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${order.id}`);
    }
    seenIds.add(order.id);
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

function validateDiscrepancy(disc, path, validStoreIds) {
  if (!isPlainObject(disc)) {
    throw new Error(`字段 ${path} 必须为非空对象`);
  }
  assertNonEmptyString(disc.id, `${path}.id`);
  assertNonEmptyString(disc.orderId, `${path}.orderId`);
  assertStoreId(disc.storeId, `${path}.storeId`, validStoreIds);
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
  const seenIds = new Set();
  for (let i = 0; i < procurement.length; i++) {
    const order = procurement[i];
    const p = `procurement[${i}]`;
    if (!isPlainObject(order)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(order.id, `${p}.id`);
    if (seenIds.has(order.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${order.id}`);
    }
    seenIds.add(order.id);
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
    if (order.receipt !== undefined && order.receipt !== null) {
      validateReceiptRows(order.receipt, `${p}.receipt`);
    }
    if (order.reshipReceipt !== undefined && order.reshipReceipt !== null) {
      validateReceiptRows(order.reshipReceipt, `${p}.reshipReceipt`);
    }
    if (order.discrepancy !== undefined && order.discrepancy !== null) {
      validateDiscrepancy(order.discrepancy, `${p}.discrepancy`, validStoreIds);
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
}

function validateLedger(ledger, validStoreIds) {
  const seenIds = new Set();
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const p = `ledger[${i}]`;
    if (!isPlainObject(row)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(row.id, `${p}.id`);
    if (seenIds.has(row.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${row.id}`);
    }
    seenIds.add(row.id);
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
  }
}

function validateBatches(batches, validStoreIds) {
  const seenIds = new Set();
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const p = `batches[${i}]`;
    if (!isPlainObject(batch)) {
      throw new Error(`核心集合元素 ${p} 必须为非空对象`);
    }
    assertNonEmptyString(batch.id, `${p}.id`);
    if (seenIds.has(batch.id)) {
      throw new Error(`核心集合元素 ${p}.id 重复: ${batch.id}`);
    }
    seenIds.add(batch.id);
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
      assertNonEmptyString(batch.entries[j], `${p}.entries[${j}]`);
    }
  }
}

function validateStoreOps(storeOps, validStoreIds) {
  for (const [storeId, ops] of Object.entries(storeOps)) {
    assertStoreId(storeId, `storeOps.${storeId}`, validStoreIds);
    if (!isPlainObject(ops)) {
      throw new Error(`字段 storeOps.${storeId} 必须为非空对象`);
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

function validateSupply(supply, validStoreIds) {
  if (!isPlainObject(supply)) {
    throw new Error('可选字段 supply 格式异常，应为对象');
  }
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
          assertNonEmptyString(entry.orderId, `${p}.orderId`);
          assertEnum(entry.kind, WALLET_ENTRY_KINDS, `${p}.kind`);
          if (entry.kind === 'debit') {
            assertSignedFen(entry.amountFen, `${p}.amountFen`, { min: -MAX_ORDER_TOTAL_FEN, max: 0 });
          } else {
            assertNonNegFen(entry.amountFen, `${p}.amountFen`);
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
      assertNonEmptyString(ev.orderId, `${p}.orderId`);
      assertStoreId(ev.storeId, `${p}.storeId`, validStoreIds);
      assertEnum(ev.kind, PAYMENT_EVENT_KINDS, `${p}.kind`);
      if (ev.kind === 'paid') {
        assertNonNegFen(ev.amountFen, `${p}.amountFen`);
      } else {
        assertSignedFen(ev.amountFen, `${p}.amountFen`, { min: -MAX_ORDER_TOTAL_FEN, max: 0 });
      }
    }
  }
}

function validateInventory(inventory, validStoreIds) {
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
      }
    }
    if (row.movements !== undefined) {
      if (!Array.isArray(row.movements)) {
        throw new Error(`字段 inventory.${storeId}.movements 必须为数组`);
      }
      for (let i = 0; i < row.movements.length; i++) {
        if (!isPlainObject(row.movements[i])) {
          throw new Error(`元素 inventory.${storeId}.movements[${i}] 必须为非空对象`);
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

  validateOrders(parsed.orders, validStoreIds);
  validateProcurement(parsed.procurement, validStoreIds);
  validateLedger(parsed.ledger, validStoreIds);
  validateBatches(parsed.batches, validStoreIds);
  validateStoreOps(parsed.storeOps, validStoreIds);
  validatePickupCounters(parsed.pickupCounters, validStoreIds);

  if (parsed.supply !== undefined) {
    validateSupply(parsed.supply, validStoreIds);
  }
  if (parsed.inventory !== undefined) {
    validateInventory(parsed.inventory, validStoreIds);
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
