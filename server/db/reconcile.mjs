import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { catalog as defaultCatalog, BUILTIN_CATALOG, loadCatalog, MAX_ORDER_TOTAL_FEN, MAX_STOCK_QTY } from '../catalog.mjs';
import { bizDate, safeAdd, safeMul, safeSub, safeSum } from '../model.mjs';
import { DISCREPANCY_STATUSES, supplyView } from '../supply.mjs';
import { SUPPORTED_SCHEMA_VERSION, validateStateObject } from '../state-validate.mjs';
import { openReadOnlyDatabase } from './connection.mjs';
import {
  compareJsonAndSqlite,
  extractDomainDetails,
  summarizeDomainState,
} from './dual-read.mjs';
import { exportSqliteStateProjection } from './store-service.mjs';
import { DEFAULT_ORG_ID } from './repositories/catalog.mjs';
import { DEFAULT_INITIAL_WALLET_FEN } from './repositories/payments.mjs';

export const ANOMALY_CATEGORIES = Object.freeze({
  UNKNOWN_SCHEMA: 'unknown_schema',
  NEGATIVE_INVENTORY: 'negative_inventory',
  AMOUNT_IMBALANCE: 'amount_imbalance',
  ORPHAN_REFERENCE: 'orphan_reference',
  DUPLICATE_ID: 'duplicate_id',
  RECEIPT_INCONSISTENCY: 'receipt_inconsistency',
  SCHEMA_VALIDATION: 'schema_validation',
});

const FIVE_DISCREPANCY_STATUSES = Object.freeze([
  DISCREPANCY_STATUSES.PENDING,
  DISCREPANCY_STATUSES.OFFSET_CONFIRMED,
  DISCREPANCY_STATUSES.RESHIP_PENDING,
  DISCREPANCY_STATUSES.RESHIP_RECEIVED,
  DISCREPANCY_STATUSES.CLOSED_NO_OFFSET,
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJsonStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`).join(',')}}`;
}

export function computeStateSha256(rawOrObject) {
  if (typeof rawOrObject === 'string' || Buffer.isBuffer(rawOrObject)) {
    return createHash('sha256').update(rawOrObject).digest('hex');
  }
  return createHash('sha256').update(stableJsonStringify(rawOrObject)).digest('hex');
}

function resolveCatalog(catalog, env) {
  if (catalog) return catalog;
  if (env?.CATALOG_CONFIG_PATH) return loadCatalog(env.CATALOG_CONFIG_PATH);
  return defaultCatalog;
}

function buildCategoryCounts(anomalies) {
  const counts = {};
  for (const cat of Object.values(ANOMALY_CATEGORIES)) {
    counts[cat] = 0;
  }
  for (const a of anomalies) {
    counts[a.category] = (counts[a.category] || 0) + 1;
  }
  return counts;
}

/**
 * 源 JSON 深度异常审计（纯只读，绝不自动修正/补造数据）：
 * 覆盖：未知 schema、负库存（含预占大于在库致可用库存为负）、金额不平（订单/采购/账本/结算/差异/钱包）、
 * 孤儿引用（门店/商品/单据/流水/批次/签收/钱包/付款事件）、重复 ID（主 ID/单号/取餐号/请求幂等键/批次号/重复签收）
 * 及 state-validate 完整结构校验。
 */
export function auditJsonSourceState(
  rawOrObj,
  { catalog, now = new Date(), env = process.env, initialWalletFen = DEFAULT_INITIAL_WALLET_FEN } = {}
) {
  const clock = now instanceof Date ? now : new Date(now);
  const anomalies = [];
  const addAnomaly = (category, code, path, message, detail = null) => {
    anomalies.push({ category, code, path, message, detail });
  };

  let parsed = null;
  let sourceSha256 = null;

  if (typeof rawOrObj === 'string' || Buffer.isBuffer(rawOrObj)) {
    const rawStr = Buffer.isBuffer(rawOrObj) ? rawOrObj.toString('utf8') : rawOrObj;
    sourceSha256 = computeStateSha256(rawOrObj);
    if (rawStr.trim().length === 0) {
      addAnomaly(ANOMALY_CATEGORIES.UNKNOWN_SCHEMA, 'EMPTY_SOURCE', '$', '源 JSON 内容为空');
      return {
        ok: false,
        schema: null,
        sourceSha256,
        checkedAt: clock.toISOString(),
        anomalyCount: anomalies.length,
        summaryByCategory: buildCategoryCounts(anomalies),
        anomalies,
        parsed: null,
      };
    }
    try {
      parsed = JSON.parse(rawStr);
    } catch (err) {
      addAnomaly(ANOMALY_CATEGORIES.UNKNOWN_SCHEMA, 'INVALID_JSON', '$', `JSON 解析失败: ${err.message}`);
      return {
        ok: false,
        schema: null,
        sourceSha256,
        checkedAt: clock.toISOString(),
        anomalyCount: anomalies.length,
        summaryByCategory: buildCategoryCounts(anomalies),
        anomalies,
        parsed: null,
      };
    }
  } else {
    parsed = rawOrObj;
    sourceSha256 = computeStateSha256(parsed);
  }

  if (!isPlainObject(parsed)) {
    addAnomaly(ANOMALY_CATEGORIES.UNKNOWN_SCHEMA, 'NON_OBJECT_ROOT', '$', '数据根节点必须是 JSON 对象');
    return {
      ok: false,
      schema: null,
      sourceSha256,
      checkedAt: clock.toISOString(),
      anomalyCount: anomalies.length,
      summaryByCategory: buildCategoryCounts(anomalies),
      anomalies,
      parsed: null,
    };
  }

  if (parsed.schema !== SUPPORTED_SCHEMA_VERSION) {
    addAnomaly(
      ANOMALY_CATEGORIES.UNKNOWN_SCHEMA,
      'UNSUPPORTED_SCHEMA_VERSION',
      '$.schema',
      `不支持的 schema 版本（仅支持 schema=${SUPPORTED_SCHEMA_VERSION}），收到: ${JSON.stringify(parsed.schema)}`,
      { expected: SUPPORTED_SCHEMA_VERSION, actual: parsed.schema ?? null }
    );
  }

  const activeCatalog = resolveCatalog(catalog, env);
  const validStoreIds = new Set((activeCatalog.stores || []).map(s => s.id));
  const validProductIds = new Set((activeCatalog.products || []).map(p => p.id));
  const validSupplyIds = new Set((activeCatalog.supplies || []).map(s => s.id));
  const invCfg = activeCatalog.inventory ?? BUILTIN_CATALOG.inventory;
  const validIngredientIds = new Set([
    'rice-pho',
    ...(invCfg.ingredients || []).map(i => i.id),
    ...(activeCatalog.supplies || []).map(s => s.id),
  ]);

  const orders = Array.isArray(parsed.orders) ? parsed.orders : [];
  const ledger = Array.isArray(parsed.ledger) ? parsed.ledger : [];
  const batches = Array.isArray(parsed.batches) ? parsed.batches : [];
  const procurement = Array.isArray(parsed.procurement) ? parsed.procurement : [];

  // 1) Orders: duplicate ID/number/pickupNo/(clientId,requestId), orphan store/product, amount balance
  const ordersById = new Map();
  const seenOrderNos = new Set();
  const seenPickupNos = new Set();
  const seenOrderReqKeys = new Set();

  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    const p = `orders[${i}]`;
    if (!isPlainObject(o)) {
      addAnomaly(ANOMALY_CATEGORIES.SCHEMA_VALIDATION, 'INVALID_ORDER_ROW', p, '订单元素必须为对象');
      continue;
    }
    if (isNonEmptyStr(o.id)) {
      if (ordersById.has(o.id)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_ORDER_ID', `${p}.id`, `订单 ID 重复: ${o.id}`, { id: o.id });
      } else {
        ordersById.set(o.id, o);
      }
    }
    if (isNonEmptyStr(o.number)) {
      if (seenOrderNos.has(o.number)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_ORDER_NO', `${p}.number`, `订单号重复: ${o.number}`, { number: o.number });
      }
      seenOrderNos.add(o.number);
    }
    if (isNonEmptyStr(o.storeId) && !validStoreIds.has(o.storeId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', `${p}.storeId`, `订单引用未知门店: ${o.storeId}`, { storeId: o.storeId });
    }
    if (isNonEmptyStr(o.storeId) && isNonEmptyStr(o.businessDate) && isNonEmptyStr(o.pickupNo)) {
      const pkKey = `${o.storeId}:${o.businessDate}:${o.pickupNo}`;
      if (seenPickupNos.has(pkKey)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PICKUP_NO', `${p}.pickupNo`, `同店同营业日取餐号重复: ${pkKey}`, { key: pkKey });
      }
      seenPickupNos.add(pkKey);
    }
    if (isNonEmptyStr(o.clientId) && isNonEmptyStr(o.requestId)) {
      const reqKey = `${o.clientId}:${o.requestId}`;
      if (seenOrderReqKeys.has(reqKey)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_ORDER_REQUEST_KEY', `${p}.requestId`, `订单幂等键 (clientId:requestId) 重复: ${reqKey}`, { key: reqKey });
      }
      seenOrderReqKeys.add(reqKey);
    }

    if (!Number.isSafeInteger(o.totalFen) || o.totalFen <= 0 || o.totalFen > MAX_ORDER_TOTAL_FEN) {
      addAnomaly(
        ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
        'INVALID_ORDER_TOTAL',
        `${p}.totalFen`,
        `订单总金额必须为正整数分（1..${MAX_ORDER_TOTAL_FEN}），收到: ${JSON.stringify(o.totalFen)}`,
        { orderId: o.id, totalFen: o.totalFen }
      );
    }

    if (Array.isArray(o.items) && o.items.length > 0) {
      let itemSum = 0;
      let itemsValid = true;
      for (let j = 0; j < o.items.length; j++) {
        const it = o.items[j];
        const ip = `${p}.items[${j}]`;
        if (!isPlainObject(it)) {
          itemsValid = false;
          continue;
        }
        if (isNonEmptyStr(it.productId) && !validProductIds.has(it.productId)) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_PRODUCT_ID', `${ip}.productId`, `订单明细引用未知商品: ${it.productId}`, { productId: it.productId });
        }
        if (Number.isSafeInteger(it.unitFen) && Number.isSafeInteger(it.qty) && Number.isSafeInteger(it.totalFen)) {
          const expectedLine = it.unitFen * it.qty;
          if (expectedLine !== it.totalFen) {
            addAnomaly(
              ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
              'ORDER_ITEM_TOTAL_MISMATCH',
              `${ip}.totalFen`,
              `订单行金额不平：unitFen(${it.unitFen}) * qty(${it.qty}) = ${expectedLine} !== totalFen(${it.totalFen})`,
              { orderId: o.id, expected: expectedLine, actual: it.totalFen }
            );
          }
          itemSum += it.totalFen;
        } else {
          itemsValid = false;
        }
      }
      if (itemsValid && Number.isSafeInteger(o.totalFen) && itemSum !== o.totalFen) {
        addAnomaly(
          ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
          'ORDER_ITEMS_SUM_MISMATCH',
          `${p}.totalFen`,
          `订单明细合计(${itemSum})与订单总额(${o.totalFen})不一致`,
          { orderId: o.id, itemsSumFen: itemSum, orderTotalFen: o.totalFen }
        );
      }
    }
  }

  // 2) Retail Ledger: duplicate ID, duplicate (orderId,type), orphan order, store mismatch, amount balance
  const ledgerById = new Map();
  const ledgerByOrderType = new Map();
  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    const p = `ledger[${i}]`;
    if (!isPlainObject(row)) continue;
    if (isNonEmptyStr(row.id)) {
      if (ledgerById.has(row.id)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_LEDGER_ID', `${p}.id`, `账本流水 ID 重复: ${row.id}`, { id: row.id });
      } else {
        ledgerById.set(row.id, row);
      }
    }
    if (isNonEmptyStr(row.storeId) && !validStoreIds.has(row.storeId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', `${p}.storeId`, `账本流水引用未知门店: ${row.storeId}`, { storeId: row.storeId });
    }
    const linkedOrder = isNonEmptyStr(row.orderId) ? ordersById.get(row.orderId) : null;
    if (!linkedOrder) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_LEDGER_ORDER', `${p}.orderId`, `账本流水关联的订单不存在: ${JSON.stringify(row.orderId)}`, { ledgerId: row.id, orderId: row.orderId });
    } else {
      if (row.storeId !== linkedOrder.storeId) {
        addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'LEDGER_ORDER_STORE_MISMATCH', `${p}.storeId`, `账本流水门店(${row.storeId})与关联订单门店(${linkedOrder.storeId})不一致`, { ledgerId: row.id, orderId: row.orderId });
      }
      if (row.type === 'sale' && Number.isSafeInteger(linkedOrder.totalFen) && row.amountFen !== linkedOrder.totalFen) {
        addAnomaly(
          ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
          'LEDGER_SALE_AMOUNT_MISMATCH',
          `${p}.amountFen`,
          `收款流水金额(${row.amountFen})与订单金额(${linkedOrder.totalFen})不一致`,
          { ledgerId: row.id, orderId: row.orderId, ledgerFen: row.amountFen, orderFen: linkedOrder.totalFen }
        );
      }
      if (row.type === 'refund' && Number.isSafeInteger(linkedOrder.totalFen) && row.amountFen !== -linkedOrder.totalFen) {
        addAnomaly(
          ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
          'LEDGER_REFUND_AMOUNT_MISMATCH',
          `${p}.amountFen`,
          `退款流水金额(${row.amountFen})与订单负金额(${-linkedOrder.totalFen})不一致`,
          { ledgerId: row.id, orderId: row.orderId, ledgerFen: row.amountFen, expectedFen: -linkedOrder.totalFen }
        );
      }
      if (row.type === 'sale' && ['pending_payment', 'expired'].includes(linkedOrder.status)) {
        addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'UNPAID_ORDER_HAS_SALE_LEDGER', p, `未支付订单(${linkedOrder.id}, status=${linkedOrder.status})存在收款流水`);
      }
      if (row.type === 'refund' && linkedOrder.status !== 'refunded') {
        addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'NON_REFUNDED_ORDER_HAS_REFUND_LEDGER', p, `非已退款订单(${linkedOrder.id}, status=${linkedOrder.status})存在退款流水`);
      }
    }
    if (isNonEmptyStr(row.orderId) && isNonEmptyStr(row.type)) {
      const key = `${row.orderId}:${row.type}`;
      if (ledgerByOrderType.has(key)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_ORDER_LEDGER_ENTRY', p, `同一订单存在重复 ${row.type} 账本流水: ${row.orderId}`, { orderId: row.orderId, type: row.type });
      } else {
        ledgerByOrderType.set(key, row);
      }
    }
  }

  // Verify every paid/refunded order has its corresponding ledger entries
  for (const [orderId, o] of ordersById.entries()) {
    if (['paid', 'preparing', 'ready', 'completed', 'refunded'].includes(o.status)) {
      if (!ledgerByOrderType.has(`${orderId}:sale`)) {
        addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'PAID_ORDER_MISSING_SALE_LEDGER', `orders[id=${orderId}]`, `已支付订单(${o.number || orderId})缺少收款账本流水`);
      }
    }
    if (o.status === 'refunded') {
      if (!ledgerByOrderType.has(`${orderId}:refund`)) {
        addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'REFUNDED_ORDER_MISSING_REFUND_LEDGER', `orders[id=${orderId}]`, `已退款订单(${o.number || orderId})缺少退款账本流水`);
      }
    }
  }

  // 3) Settlement Batches: duplicate id/(storeId,date), orphan ledger entries, amount balance, bidirectional link
  const batchesById = new Map();
  const seenBatchStoreDate = new Set();
  const allocatedLedgerToBatch = new Map();

  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    const p = `batches[${i}]`;
    if (!isPlainObject(b)) continue;
    if (isNonEmptyStr(b.id)) {
      if (batchesById.has(b.id)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_BATCH_ID', `${p}.id`, `结算批次 ID 重复: ${b.id}`, { id: b.id });
      } else {
        batchesById.set(b.id, b);
      }
    }
    if (isNonEmptyStr(b.storeId) && !validStoreIds.has(b.storeId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', `${p}.storeId`, `结算批次引用未知门店: ${b.storeId}`);
    }
    if (isNonEmptyStr(b.storeId) && isNonEmptyStr(b.date)) {
      const sdKey = `${b.storeId}:${b.date}`;
      if (seenBatchStoreDate.has(sdKey)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_BATCH_STORE_DATE', p, `同门店同结算日存在重复结算批次: ${sdKey}`);
      }
      seenBatchStoreDate.add(sdKey);
    }
    if (
      Number.isSafeInteger(b.salesFen) &&
      Number.isSafeInteger(b.refundsFen) &&
      Number.isSafeInteger(b.feeFen) &&
      Number.isSafeInteger(b.netFen)
    ) {
      if (b.salesFen - b.refundsFen - b.feeFen !== b.netFen) {
        addAnomaly(
          ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
          'BATCH_NET_FORMULA_MISMATCH',
          `${p}.netFen`,
          `结算批次净额公式不平：salesFen(${b.salesFen}) - refundsFen(${b.refundsFen}) - feeFen(${b.feeFen}) !== netFen(${b.netFen})`,
          { batchId: b.id }
        );
      }
    }

    if (!Array.isArray(b.entries) || b.entries.length === 0) {
      addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'EMPTY_SETTLEMENT_BATCH', `${p}.entries`, `结算批次(${b.id})缺少归集账本流水明细`);
    } else {
      let sumSales = 0;
      let sumRefunds = 0;
      let sumEntries = 0;
      let allEntriesFound = true;
      for (let j = 0; j < b.entries.length; j++) {
        const lid = b.entries[j];
        const lRow = ledgerById.get(lid);
        if (!lRow) {
          allEntriesFound = false;
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_BATCH_LEDGER_ENTRY', `${p}.entries[${j}]`, `结算批次引用不存在的账本流水: ${JSON.stringify(lid)}`);
          continue;
        }
        if (lRow.storeId !== b.storeId) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'BATCH_LEDGER_STORE_MISMATCH', `${p}.entries[${j}]`, `结算批次流水(${lid})门店与批次门店不一致`);
        }
        if (allocatedLedgerToBatch.has(lid)) {
          addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_LEDGER_ALLOCATION', `${p}.entries[${j}]`, `账本流水(${lid})被重复归集至结算批次`);
        } else {
          allocatedLedgerToBatch.set(lid, b.id);
        }
        if (lRow.allocatedBatchId !== b.id) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'BATCH_LEDGER_BACKLINK_MISMATCH', `${p}.entries[${j}]`, `账本流水(${lid}).allocatedBatchId(${JSON.stringify(lRow.allocatedBatchId)})与批次(${b.id})不一致`);
        }
        if (Number.isSafeInteger(lRow.amountFen)) {
          sumEntries += lRow.amountFen;
          if (lRow.type === 'sale') sumSales += lRow.amountFen;
          else sumRefunds += -lRow.amountFen;
        }
      }
      if (allEntriesFound && Number.isSafeInteger(b.netFen)) {
        if (sumEntries !== b.netFen) {
          addAnomaly(
            ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
            'BATCH_ENTRIES_SUM_MISMATCH',
            `${p}.netFen`,
            `结算批次(${b.id})明细净额合计(${sumEntries})与批次 netFen(${b.netFen})不一致`,
            { batchId: b.id, entriesNetFen: sumEntries, batchNetFen: b.netFen }
          );
        }
        if (Number.isSafeInteger(b.salesFen) && sumSales !== b.salesFen) {
          addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'BATCH_SALES_SUM_MISMATCH', `${p}.salesFen`, `结算批次(${b.id})收款明细合计(${sumSales})与 salesFen(${b.salesFen})不一致`);
        }
        if (Number.isSafeInteger(b.refundsFen) && sumRefunds !== b.refundsFen) {
          addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'BATCH_REFUNDS_SUM_MISMATCH', `${p}.refundsFen`, `结算批次(${b.id})退款明细合计(${sumRefunds})与 refundsFen(${b.refundsFen})不一致`);
        }
      }
    }
  }

  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    if (!isPlainObject(row) || !isNonEmptyStr(row.allocatedBatchId)) continue;
    const batch = batchesById.get(row.allocatedBatchId);
    if (!batch) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_LEDGER_BATCH', `ledger[${i}].allocatedBatchId`, `账本流水指向不存在的结算批次: ${row.allocatedBatchId}`);
    } else if (allocatedLedgerToBatch.get(row.id) !== batch.id) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'LEDGER_MISSING_FROM_BATCH', `ledger[${i}].allocatedBatchId`, `账本流水(${row.id})指向批次(${batch.id})，但批次 entries 未包含该流水`);
    }
  }

  // 4) Procurement: duplicate id/number/requestId/discrepancyId, orphan store/supply, amount balance, receipt consistency
  const procurementById = new Map();
  const seenPoNos = new Set();
  const seenPoReqKeys = new Set();
  const seenDiscIds = new Set();

  for (let i = 0; i < procurement.length; i++) {
    const po = procurement[i];
    const p = `procurement[${i}]`;
    if (!isPlainObject(po)) continue;
    if (isNonEmptyStr(po.id)) {
      if (procurementById.has(po.id)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PO_ID', `${p}.id`, `采购单 ID 重复: ${po.id}`, { id: po.id });
      } else {
        procurementById.set(po.id, po);
      }
    }
    if (isNonEmptyStr(po.number)) {
      if (seenPoNos.has(po.number)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PO_NO', `${p}.number`, `采购单号重复: ${po.number}`, { number: po.number });
      }
      seenPoNos.add(po.number);
    }
    if (isNonEmptyStr(po.storeId) && !validStoreIds.has(po.storeId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', `${p}.storeId`, `采购单引用未知门店: ${po.storeId}`);
    }
    if (isNonEmptyStr(po.storeId) && isNonEmptyStr(po.requestId)) {
      const reqKey = `${po.storeId}:${po.requestId}`;
      if (seenPoReqKeys.has(reqKey)) {
        addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PO_REQUEST_ID', `${p}.requestId`, `同门店采购单 requestId 重复: ${reqKey}`);
      }
      seenPoReqKeys.add(reqKey);
    }

    if (!Number.isSafeInteger(po.totalFen) || po.totalFen <= 0 || po.totalFen > MAX_ORDER_TOTAL_FEN) {
      addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'INVALID_PO_TOTAL', `${p}.totalFen`, `采购单总金额必须为正整数分，收到: ${JSON.stringify(po.totalFen)}`);
    }

    const orderedQtyByProd = new Map();
    if (Array.isArray(po.items)) {
      let itemSum = 0;
      let itemsValid = true;
      for (let j = 0; j < po.items.length; j++) {
        const it = po.items[j];
        const ip = `${p}.items[${j}]`;
        if (!isPlainObject(it)) {
          itemsValid = false;
          continue;
        }
        if (isNonEmptyStr(it.productId)) {
          if (!validSupplyIds.has(it.productId)) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_SUPPLY_ID', `${ip}.productId`, `采购明细引用未知物料: ${it.productId}`);
          }
          if (orderedQtyByProd.has(it.productId)) {
            addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PO_ITEM_PRODUCT', `${ip}.productId`, `采购单内物料重复: ${it.productId}`);
          } else if (Number.isSafeInteger(it.qty)) {
            orderedQtyByProd.set(it.productId, it.qty);
          }
        }
        if (Number.isSafeInteger(it.unitFen) && Number.isSafeInteger(it.qty) && Number.isSafeInteger(it.totalFen)) {
          const expected = it.unitFen * it.qty;
          if (expected !== it.totalFen) {
            addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'PO_ITEM_TOTAL_MISMATCH', `${ip}.totalFen`, `采购明细金额不平：${it.unitFen} * ${it.qty} !== ${it.totalFen}`);
          }
          itemSum += it.totalFen;
        } else {
          itemsValid = false;
        }
      }
      if (itemsValid && Number.isSafeInteger(po.totalFen) && itemSum !== po.totalFen) {
        addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'PO_ITEMS_SUM_MISMATCH', `${p}.totalFen`, `采购明细合计(${itemSum})与采购总额(${po.totalFen})不一致`);
      }
    }

    if (Number.isSafeInteger(po.refundAmountFen) && Number.isSafeInteger(po.totalFen) && po.refundAmountFen > po.totalFen) {
      addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'PO_REFUND_EXCEEDS_TOTAL', `${p}.refundAmountFen`, `采购退款金额(${po.refundAmountFen})超过采购总额(${po.totalFen})`);
    }

    // Initial & reship receipt consistency
    const initialAcceptedByProd = new Map();
    if (Array.isArray(po.receipt)) {
      for (let j = 0; j < po.receipt.length; j++) {
        const r = po.receipt[j];
        if (!isPlainObject(r)) continue;
        if (initialAcceptedByProd.has(r.productId)) {
          addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_RECEIPT_PRODUCT', `${p}.receipt[${j}]`, `初次签收重复物料: ${r.productId}`);
        } else {
          initialAcceptedByProd.set(r.productId, r.acceptedQty);
        }
        const ordered = orderedQtyByProd.get(r.productId);
        if (ordered === undefined) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_RECEIPT_PRODUCT', `${p}.receipt[${j}]`, `初次签收物料(${r.productId})不在原采购单中`);
        } else if (Number.isSafeInteger(r.acceptedQty) && r.acceptedQty > ordered) {
          addAnomaly(ANOMALY_CATEGORIES.RECEIPT_INCONSISTENCY, 'RECEIPT_EXCEEDS_ORDERED', `${p}.receipt[${j}]`, `初次签收数量(${r.acceptedQty})超过采购数量(${ordered})`);
        }
      }
    }

    if (Array.isArray(po.reshipReceipt)) {
      if (!Array.isArray(po.receipt)) {
        addAnomaly(ANOMALY_CATEGORIES.RECEIPT_INCONSISTENCY, 'RESHIP_WITHOUT_INITIAL_RECEIPT', `${p}.reshipReceipt`, '存在补发签收但缺少初次签收记录');
      }
      const seenReshipProd = new Set();
      for (let j = 0; j < po.reshipReceipt.length; j++) {
        const r = po.reshipReceipt[j];
        if (!isPlainObject(r)) continue;
        if (seenReshipProd.has(r.productId)) {
          addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_RESHIP_RECEIPT_PRODUCT', `${p}.reshipReceipt[${j}]`, `补发签收重复物料: ${r.productId}`);
        }
        seenReshipProd.add(r.productId);
        const ordered = orderedQtyByProd.get(r.productId);
        if (ordered === undefined) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_RESHIP_PRODUCT', `${p}.reshipReceipt[${j}]`, `补发签收物料(${r.productId})不在原采购单中`);
        } else if (Number.isSafeInteger(r.acceptedQty)) {
          const initialAcc = initialAcceptedByProd.get(r.productId) ?? 0;
          if (initialAcc + r.acceptedQty > ordered) {
            addAnomaly(ANOMALY_CATEGORIES.RECEIPT_INCONSISTENCY, 'CUMULATIVE_RECEIPT_EXCEEDS_ORDERED', `${p}.reshipReceipt[${j}]`, `初次(${initialAcc})+补发(${r.acceptedQty})超过采购数量(${ordered})`);
          }
        }
      }
    }

    if (po.discrepancy !== undefined && po.discrepancy !== null) {
      const d = po.discrepancy;
      const dp = `${p}.discrepancy`;
      if (isPlainObject(d)) {
        if (!Array.isArray(po.receipt)) {
          addAnomaly(ANOMALY_CATEGORIES.RECEIPT_INCONSISTENCY, 'DISCREPANCY_WITHOUT_RECEIPT', dp, '存在采购差异单但缺少初次签收记录');
        }
        if (isNonEmptyStr(d.id)) {
          if (seenDiscIds.has(d.id)) {
            addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_DISCREPANCY_ID', `${dp}.id`, `采购差异单 ID 重复: ${d.id}`);
          }
          seenDiscIds.add(d.id);
        }
        if (d.orderId !== po.id || d.storeId !== po.storeId) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'DISCREPANCY_PARENT_MISMATCH', dp, '差异单 orderId 或 storeId 与所属采购单不一致');
        }
        if (Number.isSafeInteger(d.amountFen) && Number.isSafeInteger(po.totalFen) && d.amountFen > po.totalFen) {
          addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'DISCREPANCY_EXCEEDS_PO_TOTAL', `${dp}.amountFen`, `差异金额(${d.amountFen})超过采购总额(${po.totalFen})`);
        }
        if (Number.isSafeInteger(d.refundFen) && Number.isSafeInteger(d.amountFen) && d.refundFen > d.amountFen) {
          addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'DISCREPANCY_REFUND_EXCEEDS_AMOUNT', `${dp}.refundFen`, `差异冲销退款(${d.refundFen})超过差异金额(${d.amountFen})`);
        }
        if (Array.isArray(d.items)) {
          let diffSum = 0;
          let validDiff = true;
          for (let j = 0; j < d.items.length; j++) {
            const di = d.items[j];
            if (!isPlainObject(di)) { validDiff = false; continue; }
            if (Number.isSafeInteger(di.diffQty) && Number.isSafeInteger(di.unitFen) && Number.isSafeInteger(di.diffFen)) {
              if (di.diffQty * di.unitFen !== di.diffFen) {
                addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'DISCREPANCY_ITEM_TOTAL_MISMATCH', `${dp}.items[${j}]`, `差异明细金额不平：${di.diffQty} * ${di.unitFen} !== ${di.diffFen}`);
              }
              diffSum += di.diffFen;
            } else {
              validDiff = false;
            }
          }
          if (validDiff && Number.isSafeInteger(d.amountFen) && diffSum !== d.amountFen) {
            addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'DISCREPANCY_ITEMS_SUM_MISMATCH', `${dp}.amountFen`, `差异明细合计(${diffSum})与差异总额(${d.amountFen})不一致`);
          }
        }
      }
    }
  }

  // 5) Supply wallets & paymentEvents: balance reconciliation, orphan PO, duplicate entry IDs
  const paymentEventsById = new Map();
  if (isPlainObject(parsed.supply)) {
    const wallets = parsed.supply.wallets;
    if (isPlainObject(wallets)) {
      const seenWalletEntryIds = new Set();
      for (const [storeId, w] of Object.entries(wallets)) {
        const wp = `supply.wallets.${storeId}`;
        if (!validStoreIds.has(storeId)) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', wp, `采购钱包引用未知门店: ${storeId}`);
        }
        if (!isPlainObject(w)) continue;
        if (!Number.isSafeInteger(w.balanceFen) || w.balanceFen < 0) {
          addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'NEGATIVE_WALLET_BALANCE', `${wp}.balanceFen`, `采购钱包余额无效或为负: ${JSON.stringify(w.balanceFen)}`);
        }
        if (Array.isArray(w.entries)) {
          let entriesSum = 0;
          let allInts = true;
          for (let i = 0; i < w.entries.length; i++) {
            const e = w.entries[i];
            const ep = `${wp}.entries[${i}]`;
            if (!isPlainObject(e)) { allInts = false; continue; }
            if (isNonEmptyStr(e.id)) {
              if (seenWalletEntryIds.has(e.id)) {
                addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_WALLET_ENTRY_ID', `${ep}.id`, `采购钱包流水 ID 重复: ${e.id}`);
              }
              seenWalletEntryIds.add(e.id);
            }
            const po = isNonEmptyStr(e.orderId) ? procurementById.get(e.orderId) : null;
            if (!po) {
              addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_WALLET_PO', `${ep}.orderId`, `采购钱包流水关联采购单不存在: ${JSON.stringify(e.orderId)}`);
            } else if (po.storeId !== storeId) {
              addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'WALLET_PO_STORE_MISMATCH', `${ep}.orderId`, `采购钱包流水门店(${storeId})与采购单门店(${po.storeId})不一致`);
            }
            if (Number.isSafeInteger(e.amountFen)) {
              if (e.kind === 'debit' && e.amountFen >= 0) {
                addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'INVALID_WALLET_DEBIT_AMOUNT', `${ep}.amountFen`, `钱包扣款流水金额应为负数，收到: ${e.amountFen}`);
              } else if (e.kind === 'refund' && e.amountFen <= 0) {
                addAnomaly(ANOMALY_CATEGORIES.AMOUNT_IMBALANCE, 'INVALID_WALLET_REFUND_AMOUNT', `${ep}.amountFen`, `钱包退款流水金额应为正数，收到: ${e.amountFen}`);
              }
              entriesSum += e.amountFen;
            } else {
              allInts = false;
            }
          }
          if (allInts && Number.isSafeInteger(w.balanceFen)) {
            const expectedBalance = initialWalletFen + entriesSum;
            if (w.balanceFen !== expectedBalance) {
              addAnomaly(
                ANOMALY_CATEGORIES.AMOUNT_IMBALANCE,
                'WALLET_BALANCE_MISMATCH',
                `${wp}.balanceFen`,
                `门店 ${storeId} 采购钱包余额(${w.balanceFen})与初始额度(${initialWalletFen})+流水合计(${entriesSum})=${expectedBalance} 不平`,
                { storeId, actualFen: w.balanceFen, expectedFen: expectedBalance, initialWalletFen, entriesSum }
              );
            }
          }
        }
      }
    }

    if (Array.isArray(parsed.supply.paymentEvents)) {
      for (let i = 0; i < parsed.supply.paymentEvents.length; i++) {
        const ev = parsed.supply.paymentEvents[i];
        const ep = `supply.paymentEvents[${i}]`;
        if (!isPlainObject(ev)) continue;
        if (isNonEmptyStr(ev.id)) {
          if (paymentEventsById.has(ev.id)) {
            addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_PAYMENT_EVENT_ID', `${ep}.id`, `采购付款事件 ID 重复: ${ev.id}`);
          }
          paymentEventsById.set(ev.id, ev);
        }
        const po = isNonEmptyStr(ev.orderId) ? procurementById.get(ev.orderId) : null;
        if (!po) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_PAYMENT_EVENT_PO', `${ep}.orderId`, `采购付款事件关联采购单不存在: ${JSON.stringify(ev.orderId)}`);
        } else if (ev.storeId !== po.storeId) {
          addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'PAYMENT_EVENT_STORE_MISMATCH', `${ep}.storeId`, `采购付款事件门店与采购单门店不一致`);
        }
      }
    }
  }

  for (let i = 0; i < procurement.length; i++) {
    const po = procurement[i];
    if (!isPlainObject(po)) continue;
    if (isNonEmptyStr(po.purchasePaymentId) && !paymentEventsById.has(po.purchasePaymentId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_PO_PAYMENT_ID', `procurement[${i}].purchasePaymentId`, `采购单 purchasePaymentId 关联事件不存在: ${po.purchasePaymentId}`);
    }
    if (isNonEmptyStr(po.refundId) && !paymentEventsById.has(po.refundId)) {
      addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_PO_REFUND_ID', `procurement[${i}].refundId`, `采购单 refundId 关联事件不存在: ${po.refundId}`);
    }
  }

  // 6) Inventory: negative stock, holds exceeding on-hand (negative available), orphan refs, duplicate batchNo
  if (isPlainObject(parsed.inventory)) {
    for (const [storeId, inv] of Object.entries(parsed.inventory)) {
      const ip = `inventory.${storeId}`;
      if (!validStoreIds.has(storeId)) {
        addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_STORE_ID', ip, `库存记录引用未知门店: ${storeId}`);
      }
      if (!isPlainObject(inv)) continue;

      if (!Number.isSafeInteger(inv.riceGrams) || inv.riceGrams < 0 || inv.riceGrams > MAX_STOCK_QTY) {
        addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'NEGATIVE_RICE_STOCK', `${ip}.riceGrams`, `门店 ${storeId} 河粉库存为负或超限: ${JSON.stringify(inv.riceGrams)}`);
      }
      if (isPlainObject(inv.ingredients)) {
        for (const [ingId, qty] of Object.entries(inv.ingredients)) {
          if (!validIngredientIds.has(ingId)) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_INGREDIENT_ID', `${ip}.ingredients.${ingId}`, `库存引用未知原料: ${ingId}`);
          }
          if (!Number.isSafeInteger(qty) || qty < 0 || qty > MAX_STOCK_QTY) {
            addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'NEGATIVE_INGREDIENT_STOCK', `${ip}.ingredients.${ingId}`, `门店 ${storeId} 原料 ${ingId} 库存为负或超限: ${JSON.stringify(qty)}`);
          }
        }
      }
      if (isPlainObject(inv.supplies)) {
        for (const [supId, qty] of Object.entries(inv.supplies)) {
          if (!validIngredientIds.has(supId)) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_SUPPLY_ID', `${ip}.supplies.${supId}`, `库存引用未知采购物料: ${supId}`);
          }
          if (!Number.isSafeInteger(qty) || qty < 0 || qty > MAX_STOCK_QTY) {
            addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'NEGATIVE_SUPPLY_STOCK', `${ip}.supplies.${supId}`, `门店 ${storeId} 采购物料 ${supId} 库存为负或超限: ${JSON.stringify(qty)}`);
          }
        }
      }

      // Check holds: negative values, orphan order, and active holds exceeding on-hand (available < 0)
      if (isPlainObject(inv.holds)) {
        let activeRiceHold = 0;
        const activeIngHold = new Map();
        for (const [orderId, hold] of Object.entries(inv.holds)) {
          const hp = `${ip}.holds.${orderId}`;
          const linkedOrder = ordersById.get(orderId);
          if (!linkedOrder) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_HOLD_ORDER', hp, `库存预占关联订单不存在: ${orderId}`);
          } else if (linkedOrder.storeId !== storeId) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'HOLD_ORDER_STORE_MISMATCH', hp, `库存预占门店(${storeId})与订单门店(${linkedOrder.storeId})不一致`);
          }
          if (!isPlainObject(hold)) continue;
          if (!Number.isSafeInteger(hold.grams) || hold.grams < 0) {
            addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'NEGATIVE_HOLD_GRAMS', `${hp}.grams`, `河粉预占量为负或无效: ${JSON.stringify(hold.grams)}`);
          }
          const isActive = typeof hold.expiresAt === 'number' && Number.isFinite(hold.expiresAt) && hold.expiresAt > clock.getTime();
          if (isActive && Number.isSafeInteger(hold.grams) && hold.grams > 0) {
            activeRiceHold += hold.grams;
          }
          if (isPlainObject(hold.ingredients)) {
            for (const [ingId, qty] of Object.entries(hold.ingredients)) {
              if (!Number.isSafeInteger(qty) || qty < 0) {
                addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'NEGATIVE_HOLD_INGREDIENT', `${hp}.ingredients.${ingId}`, `原料预占量为负或无效: ${JSON.stringify(qty)}`);
              } else if (isActive && qty > 0) {
                activeIngHold.set(ingId, (activeIngHold.get(ingId) || 0) + qty);
              }
            }
          }
        }
        if (Number.isSafeInteger(inv.riceGrams) && inv.riceGrams >= 0 && activeRiceHold > inv.riceGrams) {
          addAnomaly(
            ANOMALY_CATEGORIES.NEGATIVE_INVENTORY,
            'NEGATIVE_AVAILABLE_RICE',
            `${ip}.holds`,
            `门店 ${storeId} 河粉有效预占(${activeRiceHold})超过在库量(${inv.riceGrams})，导致可用库存为负(${inv.riceGrams - activeRiceHold})`
          );
        }
        for (const [ingId, held] of activeIngHold.entries()) {
          const onHand = inv.ingredients?.[ingId] ?? 0;
          if (Number.isSafeInteger(onHand) && onHand >= 0 && held > onHand) {
            addAnomaly(
              ANOMALY_CATEGORIES.NEGATIVE_INVENTORY,
              'NEGATIVE_AVAILABLE_INGREDIENT',
              `${ip}.holds`,
              `门店 ${storeId} 原料 ${ingId} 有效预占(${held})超过在库量(${onHand})，导致可用库存为负(${onHand - held})`
            );
          }
        }
      }

      // Check debits / refunds / receipts orphan refs
      for (const mapName of ['debits', 'refunds']) {
        if (isPlainObject(inv[mapName])) {
          for (const orderId of Object.keys(inv[mapName])) {
            const linkedOrder = ordersById.get(orderId);
            if (!linkedOrder || linkedOrder.storeId !== storeId) {
              addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, `ORPHAN_INVENTORY_${mapName.toUpperCase()}`, `${ip}.${mapName}.${orderId}`, `库存 ${mapName} 关联订单不存在或跨店: ${orderId}`);
            }
          }
        }
      }
      if (isPlainObject(inv.receipts)) {
        for (const receiptKey of Object.keys(inv.receipts)) {
          const poId = receiptKey.endsWith(':reship') ? receiptKey.slice(0, -':reship'.length) : receiptKey;
          const po = procurementById.get(poId);
          if (!po || po.storeId !== storeId) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_INVENTORY_RECEIPT', `${ip}.receipts.${receiptKey}`, `库存签收标记关联采购单不存在或跨店: ${receiptKey}`);
          }
        }
      }

      // Check batches: negative qty, duplicate batchNo, orphan PO/product/stage receipt
      if (Array.isArray(inv.batches)) {
        const seenBatchNos = new Set();
        for (let i = 0; i < inv.batches.length; i++) {
          const b = inv.batches[i];
          const bp = `${ip}.batches[${i}]`;
          if (!isPlainObject(b)) continue;
          if (isNonEmptyStr(b.batchNo)) {
            if (seenBatchNos.has(b.batchNo)) {
              addAnomaly(ANOMALY_CATEGORIES.DUPLICATE_ID, 'DUPLICATE_INVENTORY_BATCH_NO', `${bp}.batchNo`, `门店 ${storeId} 入库批次号重复: ${b.batchNo}`);
            }
            seenBatchNos.add(b.batchNo);
          }
          if (isNonEmptyStr(b.productId) && !validIngredientIds.has(b.productId)) {
            addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'UNKNOWN_BATCH_PRODUCT', `${bp}.productId`, `库存批次引用未知物料: ${b.productId}`);
          }
          if (!Number.isSafeInteger(b.qty) || b.qty <= 0 || b.qty > MAX_STOCK_QTY) {
            addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'INVALID_BATCH_QTY', `${bp}.qty`, `库存批次数量必须为正整数，收到: ${JSON.stringify(b.qty)}`);
          }
          if (b.receivedQty !== undefined && (!Number.isSafeInteger(b.receivedQty) || b.receivedQty < b.qty)) {
            addAnomaly(ANOMALY_CATEGORIES.NEGATIVE_INVENTORY, 'INVALID_BATCH_RECEIVED_QTY', `${bp}.receivedQty`, `库存批次初始量(${b.receivedQty})小于剩余量(${b.qty})或无效`);
          }
          if (isNonEmptyStr(b.orderId)) {
            const po = procurementById.get(b.orderId);
            if (!po || po.storeId !== storeId) {
              addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'ORPHAN_BATCH_PO', `${bp}.orderId`, `库存批次关联采购单不存在或跨店: ${b.orderId}`);
            } else {
              const stage = b.receiptStage === 'reship' ? 'reship' : 'initial';
              const hasReceipt = stage === 'reship' ? Array.isArray(po.reshipReceipt) : Array.isArray(po.receipt);
              if (!hasReceipt) {
                addAnomaly(ANOMALY_CATEGORIES.ORPHAN_REFERENCE, 'BATCH_MISSING_STAGE_RECEIPT', `${bp}.orderId`, `库存批次(${b.batchNo})关联采购单(${po.id})但缺少 ${stage} 阶段签收记录`);
              }
            }
          }
        }
      }
    }
  }

  // 7) Run existing shared state-validate.mjs as final structural gate
  try {
    validateStateObject(parsed, { catalog: activeCatalog, env });
  } catch (err) {
    // Only append if not already fully covered by a more specific anomaly or always record if no other anomalies exist
    const alreadyHasSameMsg = anomalies.some(a => a.message === err.message);
    if (!alreadyHasSameMsg) {
      let category = ANOMALY_CATEGORIES.SCHEMA_VALIDATION;
      const msg = String(err.message || '');
      if (/不支持的 schema 版本/.test(msg)) category = ANOMALY_CATEGORIES.UNKNOWN_SCHEMA;
      else if (/重复/.test(msg)) category = ANOMALY_CATEGORIES.DUPLICATE_ID;
      else if (/不存在|不一致/.test(msg) && !/金额/.test(msg)) category = ANOMALY_CATEGORIES.ORPHAN_REFERENCE;
      else if (/金额/.test(msg)) category = ANOMALY_CATEGORIES.AMOUNT_IMBALANCE;
      else if (/riceGrams|ingredients|supplies|holds/.test(msg)) category = ANOMALY_CATEGORIES.NEGATIVE_INVENTORY;
      addAnomaly(category, 'STATE_VALIDATE_FAILED', '$', msg);
    }
  }

  return {
    ok: anomalies.length === 0,
    schema: parsed.schema ?? null,
    sourceSha256,
    checkedAt: clock.toISOString(),
    anomalyCount: anomalies.length,
    summaryByCategory: buildCategoryCounts(anomalies),
    anomalies,
    parsed: anomalies.length === 0 ? parsed : null,
  };
}

function summarizeFiveDiscrepancies(state, catalog, clock) {
  const cloned = structuredClone(state);
  const view = supplyView(cloned, null, clock, catalog);
  const byStatus = {};
  for (const st of FIVE_DISCREPANCY_STATUSES) {
    byStatus[st] = { count: 0, amountFen: 0, refundFen: 0 };
  }
  for (const po of view.orders || []) {
    if (!po.discrepancy) continue;
    const d = po.discrepancy;
    const st = d.status;
    if (!byStatus[st]) byStatus[st] = { count: 0, amountFen: 0, refundFen: 0 };
    byStatus[st].count += 1;
    byStatus[st].amountFen = safeAdd(byStatus[st].amountFen, d.amountFen || 0, '差异状态金额汇总');
    byStatus[st].refundFen = safeAdd(byStatus[st].refundFen, d.refundFen || 0, '差异冲销金额汇总');
  }
  return byStatus;
}

function checkPolymorphicIntegrity(db) {
  const violations = [];
  const checkQuery = (name, sql) => {
    const rows = db.all(sql);
    if (rows.length > 0) {
      violations.push({ check: name, count: rows.length, sampleIds: rows.slice(0, 10).map(r => r.id) });
    }
  };

  checkQuery(
    'ledger_entries.order',
    `SELECT le.id FROM ledger_entries le
      WHERE le.source_type = 'order'
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = le.source_id AND o.store_id = le.store_id AND o.organization_id = le.organization_id)`
  );
  checkQuery(
    'ledger_entries.refund',
    `SELECT le.id FROM ledger_entries le
      WHERE le.source_type = 'refund'
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.id = le.source_id AND r.store_id = le.store_id AND r.organization_id = le.organization_id)`
  );
  checkQuery(
    'ledger_entries.purchase_order',
    `SELECT le.id FROM ledger_entries le
      WHERE le.source_type = 'purchase_order'
        AND NOT EXISTS (SELECT 1 FROM purchase_orders po WHERE po.id = le.source_id AND po.store_id = le.store_id AND po.organization_id = le.organization_id)`
  );
  checkQuery(
    'ledger_entries.discrepancy',
    `SELECT le.id FROM ledger_entries le
      WHERE le.source_type = 'discrepancy'
        AND NOT EXISTS (
          SELECT 1 FROM purchase_discrepancies pd
          JOIN purchase_orders po ON po.id = pd.purchase_order_id
          WHERE pd.id = le.source_id AND pd.store_id = le.store_id AND po.organization_id = le.organization_id
        )`
  );
  checkQuery(
    'ledger_entries.wallet_adjustment',
    `SELECT le.id FROM ledger_entries le
      WHERE le.source_type = 'wallet_adjustment'
        AND NOT EXISTS (
          SELECT 1 FROM payment_transactions pt
          JOIN payment_intents pi ON pi.id = pt.payment_intent_id
          WHERE pt.id = le.source_id AND pi.biz_type = 'wallet_topup' AND pt.store_id = le.store_id AND pt.organization_id = le.organization_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM audit_logs al
          WHERE al.id = le.source_id AND al.store_id = le.store_id AND al.organization_id = le.organization_id
        )`
  );
  checkQuery(
    'inventory_batches.purchase_receipt',
    `SELECT ib.id FROM inventory_batches ib
      WHERE ib.source_type = 'purchase_receipt'
        AND NOT EXISTS (
          SELECT 1 FROM purchase_receipts pr
          JOIN purchase_orders po ON po.id = pr.purchase_order_id
          WHERE pr.id = ib.source_id AND pr.store_id = ib.store_id AND po.organization_id = ib.organization_id AND pr.stage = 'initial'
        )`
  );
  checkQuery(
    'inventory_batches.reship_receipt',
    `SELECT ib.id FROM inventory_batches ib
      WHERE ib.source_type = 'reship_receipt'
        AND NOT EXISTS (
          SELECT 1 FROM purchase_receipts pr
          JOIN purchase_orders po ON po.id = pr.purchase_order_id
          WHERE pr.id = ib.source_id AND pr.store_id = ib.store_id AND po.organization_id = ib.organization_id AND pr.stage = 'reship'
        )`
  );
  checkQuery(
    'inventory_movements.order',
    `SELECT im.id FROM inventory_movements im
      WHERE im.source_type = 'order'
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = im.source_id AND o.store_id = im.store_id AND o.organization_id = im.organization_id)`
  );
  checkQuery(
    'inventory_movements.refund',
    `SELECT im.id FROM inventory_movements im
      WHERE im.source_type = 'refund'
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.id = im.source_id AND r.store_id = im.store_id AND r.organization_id = im.organization_id)`
  );
  return violations;
}

/**
 * 批次 D 完整勾稽核验（严格只读，禁止自动补造/修正数据）：
 * 复用批次 C 的 compareJsonAndSqlite / summarizeDomainState / extractDomainDetails，
 * 并逐项扩展核对：各集合数量、金额合计（分）、库存三量（可用/预占/批次）、采购余额与流水、
 * 五类差异、签收不重复、结算批次与明细、外键与多态完整性、幂等记录。
 */
export function reconcileJsonAndSqlite(
  jsonState,
  dbOrPath,
  { catalog = defaultCatalog, now = new Date(), orgId = DEFAULT_ORG_ID } = {}
) {
  const clock = now instanceof Date ? now : new Date(now);
  let db = dbOrPath;
  let shouldClose = false;

  if (typeof dbOrPath === 'string') {
    const absPath = resolve(dbOrPath);
    if (!existsSync(absPath)) {
      throw new Error(`目标 SQLite 数据库不存在: ${absPath}`);
    }
    db = openReadOnlyDatabase({ path: absPath });
    shouldClose = true;
  }

  try {
    const projection = exportSqliteStateProjection(db, { catalog, now: clock, orgId });
    const baseCompare = compareJsonAndSqlite(jsonState, db, { catalog, now: clock, orgId });
    const jsonSummary = baseCompare.summary.json;
    const sqliteSummary = baseCompare.summary.sqlite;
    const jsonDetails = baseCompare.details.json;
    const sqliteDetails = baseCompare.details.sqlite;

    const allDiffs = [];
    const pushCheckDiff = (section, path, jsonVal, sqliteVal, message) => {
      allDiffs.push({ section, path, json: jsonVal, sqlite: sqliteVal, message });
    };

    // 1) Collections counts (各集合数量)
    const countItems = list => (list || []).reduce((acc, row) => acc + (Array.isArray(row.items) ? row.items.length : 0), 0);
    const jsonCollections = {
      stores: (catalog.stores || []).length,
      orders: (jsonState.orders || []).length,
      orderItems: countItems(jsonState.orders),
      retailLedger: (jsonState.ledger || []).length,
      settlementBatches: (jsonState.batches || []).length,
      settlementItems: (jsonState.batches || []).reduce((acc, b) => acc + (Array.isArray(b.entries) ? b.entries.length : 0), 0),
      procurement: (jsonState.procurement || []).length,
      purchaseItems: countItems(jsonState.procurement),
      discrepancies: jsonDetails.procurement.filter(p => Boolean(p.discrepancy)).length,
      initialReceipts: jsonDetails.procurement.filter(p => Array.isArray(p.receipt)).length,
      reshipReceipts: jsonDetails.procurement.filter(p => Array.isArray(p.reshipReceipt)).length,
      inventoryBatches: Object.values(jsonDetails.inventoryBatches).reduce((acc, arr) => acc + arr.length, 0),
      walletEntries: Object.values(jsonDetails.wallets).reduce((acc, w) => acc + w.entries.length, 0),
    };
    const sqliteCollections = {
      stores: Number(db.get('SELECT COUNT(*) AS c FROM stores')?.c ?? 0),
      orders: Number(db.get('SELECT COUNT(*) AS c FROM orders')?.c ?? 0),
      orderItems: Number(db.get('SELECT COUNT(*) AS c FROM order_items')?.c ?? 0),
      retailLedger: Number(db.get("SELECT COUNT(*) AS c FROM ledger_entries WHERE account_type IN ('retail_revenue', 'retail_refund')")?.c ?? 0),
      settlementBatches: Number(db.get("SELECT COUNT(*) AS c FROM settlement_batches WHERE status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')")?.c ?? 0),
      settlementItems: Number(db.get('SELECT COUNT(*) AS c FROM settlement_items')?.c ?? 0),
      procurement: Number(db.get('SELECT COUNT(*) AS c FROM purchase_orders')?.c ?? 0),
      purchaseItems: Number(db.get('SELECT COUNT(*) AS c FROM purchase_items')?.c ?? 0),
      discrepancies: Number(db.get('SELECT COUNT(*) AS c FROM purchase_discrepancies')?.c ?? 0),
      initialReceipts: Number(db.get("SELECT COUNT(*) AS c FROM purchase_receipts WHERE stage = 'initial'")?.c ?? 0),
      reshipReceipts: Number(db.get("SELECT COUNT(*) AS c FROM purchase_receipts WHERE stage = 'reship'")?.c ?? 0),
      inventoryBatches: Number(db.get('SELECT COUNT(*) AS c FROM inventory_batches')?.c ?? 0),
      walletEntries: Number(db.get("SELECT COUNT(*) AS c FROM ledger_entries WHERE account_type = 'supply_wallet' AND source_type != 'wallet_adjustment'")?.c ?? 0),
    };
    const collectionMismatches = [];
    for (const key of Object.keys(jsonCollections)) {
      if (jsonCollections[key] !== sqliteCollections[key]) {
        const msg = `集合 ${key} 数量不一致：JSON=${jsonCollections[key]}，SQLite=${sqliteCollections[key]}`;
        collectionMismatches.push({ field: key, json: jsonCollections[key], sqlite: sqliteCollections[key], message: msg });
        pushCheckDiff('collections', `collections.${key}`, jsonCollections[key], sqliteCollections[key], msg);
      }
    }

    // 2) Amounts in fen (金额合计，整数分)
    const jsonAmounts = {
      ordersTotalFen: jsonSummary.orders.totalFen,
      ledgerSalesFen: jsonSummary.ledger.salesFen,
      ledgerRefundsFen: jsonSummary.ledger.refundsFen,
      ledgerNetFen: jsonSummary.ledger.netFen,
      batchesTotalNetFen: jsonSummary.batches.totalNetFen,
      procurementTotalPurchaseFen: jsonSummary.procurement.totals.totalPurchaseFen,
      procurementGrossPaidFen: jsonSummary.procurement.totals.grossPaidFen,
      procurementPaidFen: jsonSummary.procurement.totals.paidFen,
      procurementUnpaidFen: jsonSummary.procurement.totals.unpaidFen,
      procurementDiscrepancyFen: jsonSummary.procurement.totals.discrepancyFen,
      procurementOffsetConfirmedFen: jsonSummary.procurement.totals.offsetConfirmedFen,
      procurementNetPayableFen: jsonSummary.procurement.totals.netPayableFen,
      walletsTotalBalanceFen: safeSum(Object.values(jsonSummary.wallets).map(w => w.balanceFen), 'JSON钱包余额汇总'),
    };
    const sqliteAmounts = {
      ordersTotalFen: sqliteSummary.orders.totalFen,
      ledgerSalesFen: sqliteSummary.ledger.salesFen,
      ledgerRefundsFen: sqliteSummary.ledger.refundsFen,
      ledgerNetFen: sqliteSummary.ledger.netFen,
      batchesTotalNetFen: sqliteSummary.batches.totalNetFen,
      procurementTotalPurchaseFen: sqliteSummary.procurement.totals.totalPurchaseFen,
      procurementGrossPaidFen: sqliteSummary.procurement.totals.grossPaidFen,
      procurementPaidFen: sqliteSummary.procurement.totals.paidFen,
      procurementUnpaidFen: sqliteSummary.procurement.totals.unpaidFen,
      procurementDiscrepancyFen: sqliteSummary.procurement.totals.discrepancyFen,
      procurementOffsetConfirmedFen: sqliteSummary.procurement.totals.offsetConfirmedFen,
      procurementNetPayableFen: sqliteSummary.procurement.totals.netPayableFen,
      walletsTotalBalanceFen: safeSum(Object.values(sqliteSummary.wallets).map(w => w.balanceFen), 'SQLite钱包余额汇总'),
    };
    const amountMismatches = [];
    for (const key of Object.keys(jsonAmounts)) {
      if (jsonAmounts[key] !== sqliteAmounts[key]) {
        const msg = `金额项 ${key}（分）不一致：JSON=${jsonAmounts[key]}，SQLite=${sqliteAmounts[key]}`;
        amountMismatches.push({ field: key, json: jsonAmounts[key], sqlite: sqliteAmounts[key], message: msg });
        pushCheckDiff('amountsFen', `amountsFen.${key}`, jsonAmounts[key], sqliteAmounts[key], msg);
      }
    }

    // 3) Inventory three-way (库存三量：可用 / 预占 / 批次)
    const invViolations = db.all(
      `SELECT store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty
         FROM inventory_balances
        WHERE on_hand_qty < 0 OR reserved_qty < 0 OR available_qty < 0 OR available_qty != (on_hand_qty - reserved_qty)`
    );
    const invDiffs = baseCompare.diffs.filter(d => d.path.startsWith('inventory.') || d.path.startsWith('details.inventoryBatches.'));
    for (const v of invViolations) {
      pushCheckDiff('inventoryThreeWay', `inventory_balances.${v.store_id}.${v.ingredient_id}`, 'valid', v, '库存余额三量公式不平或出现负值');
    }

    // 4) Procurement wallets (采购余额与流水)
    const walletDiffs = baseCompare.diffs.filter(d => d.path.startsWith('wallets.') || d.path.startsWith('details.wallets.'));

    // 5) Five discrepancy statuses (五类差异)
    const jsonFiveDisc = summarizeFiveDiscrepancies(jsonState, catalog, clock);
    const sqliteFiveDisc = summarizeFiveDiscrepancies(projection, catalog, clock);
    const fiveDiscMismatches = [];
    for (const st of FIVE_DISCREPANCY_STATUSES) {
      for (const metric of ['count', 'amountFen', 'refundFen']) {
        const jv = jsonFiveDisc[st]?.[metric] ?? 0;
        const sv = sqliteFiveDisc[st]?.[metric] ?? 0;
        if (jv !== sv) {
          const msg = `五类差异[${st}].${metric} 不一致：JSON=${jv}，SQLite=${sv}`;
          fiveDiscMismatches.push({ status: st, metric, json: jv, sqlite: sv, message: msg });
          pushCheckDiff('discrepanciesFiveTypes', `discrepanciesFiveTypes.${st}.${metric}`, jv, sv, msg);
        }
      }
    }

    // 6) Receipt uniqueness (签收不重复)
    const dupStageReceipts = db.all(
      `SELECT purchase_order_id, stage, COUNT(*) AS cnt
         FROM purchase_receipts
        GROUP BY purchase_order_id, stage
        HAVING cnt > 1`
    );
    const dupReceiptItems = db.all(
      `SELECT receipt_id, purchase_item_id, COUNT(*) AS cnt
         FROM receipt_items
        GROUP BY receipt_id, purchase_item_id
        HAVING cnt > 1`
    );
    const dupInvBatches = db.all(
      `SELECT store_id, batch_no, COUNT(*) AS cnt
         FROM inventory_batches
        GROUP BY store_id, batch_no
        HAVING cnt > 1`
    );
    const receivedQtyMismatches = db.all(
      `SELECT pi.id, pi.purchase_order_id, pi.supply_code, pi.ordered_qty, pi.received_qty,
              COALESCE(SUM(ri.received_qty), 0) AS sum_receipt_qty
         FROM purchase_items pi
         LEFT JOIN receipt_items ri ON ri.purchase_item_id = pi.id
        GROUP BY pi.id
        HAVING pi.received_qty != COALESCE(SUM(ri.received_qty), 0) OR pi.received_qty > pi.ordered_qty`
    );
    const receiptIssues = [
      ...dupStageReceipts.map(r => ({ kind: 'duplicate_stage_receipt', ...r })),
      ...dupReceiptItems.map(r => ({ kind: 'duplicate_receipt_item', ...r })),
      ...dupInvBatches.map(r => ({ kind: 'duplicate_batch_no', ...r })),
      ...receivedQtyMismatches.map(r => ({ kind: 'received_qty_mismatch', ...r })),
    ];
    for (const issue of receiptIssues) {
      pushCheckDiff('receiptUniqueness', `receiptUniqueness.${issue.kind}`, 0, issue, `签收不重复核验异常: ${issue.kind}`);
    }

    // 7) Settlement batches & items (结算批次与明细)
    const badSettlementBatches = db.all(
      `SELECT sb.id, sb.store_id, sb.settlement_date, sb.gross_fen, sb.refund_fen, sb.fee_fen, sb.net_fen,
              COUNT(si.id) AS item_count,
              COALESCE(SUM(si.amount_fen), 0) AS items_sum_fen
         FROM settlement_batches sb
         LEFT JOIN settlement_items si ON si.settlement_batch_id = sb.id
        WHERE sb.status IN ('pending_payout', 'transferred', 'settled', 'carry_forward')
        GROUP BY sb.id
        HAVING sb.net_fen != (sb.gross_fen - sb.refund_fen - sb.fee_fen)
            OR COUNT(si.id) = 0
            OR COALESCE(SUM(si.amount_fen), 0) != sb.net_fen`
    );
    const dupSettledLedger = db.all(
      `SELECT ledger_entry_id, COUNT(*) AS cnt
         FROM settlement_items
        GROUP BY ledger_entry_id
        HAVING cnt > 1`
    );
    const settlementDiffs = baseCompare.diffs.filter(d => d.path.startsWith('batches.') || d.path.startsWith('details.batches'));
    for (const b of badSettlementBatches) {
      pushCheckDiff('settlementBatchesAndItems', `settlement_batches.${b.id}`, 'balanced', b, '结算批次与明细金额不平或明细为空');
    }
    for (const d of dupSettledLedger) {
      pushCheckDiff('settlementBatchesAndItems', `settlement_items.${d.ledger_entry_id}`, 1, d.cnt, '账本流水被重复归集至结算明细');
    }

    // 8) Foreign keys & SQLite integrity (外键完整性 + 多态来源完整性)
    const fkEnabled = Number(db.get('PRAGMA foreign_keys')?.foreign_keys ?? 0) === 1;
    const fkViolations = db.all('PRAGMA foreign_key_check');
    const integrityRows = db.all('PRAGMA integrity_check');
    const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    const polymorphicViolations = checkPolymorphicIntegrity(db);
    if (!fkEnabled) {
      pushCheckDiff('foreignKeysAndIntegrity', 'pragma.foreign_keys', true, false, 'PRAGMA foreign_keys 未开启');
    }
    if (fkViolations.length > 0) {
      pushCheckDiff('foreignKeysAndIntegrity', 'pragma.foreign_key_check', [], fkViolations, `检测到 ${fkViolations.length} 条外键完整性违规`);
    }
    if (!integrityOk) {
      pushCheckDiff('foreignKeysAndIntegrity', 'pragma.integrity_check', 'ok', integrityRows, 'SQLite integrity_check 未通过');
    }
    for (const pv of polymorphicViolations) {
      pushCheckDiff('foreignKeysAndIntegrity', `polymorphic.${pv.check}`, 0, pv.count, `多态来源完整性异常: ${pv.check}`);
    }

    // 9) Idempotency records (幂等记录)
    const expectedOrderKeys = (jsonState.orders || [])
      .filter(o => isNonEmptyStr(o.clientId) && isNonEmptyStr(o.requestId))
      .map(o => `${o.clientId}:${o.requestId}`);
    const expectedPoKeys = (jsonState.procurement || [])
      .filter(po => isNonEmptyStr(po.storeId) && isNonEmptyStr(po.requestId))
      .map(po => ({ storeId: po.storeId, key: po.requestId }));

    const dbIdemRows = db.all(
      'SELECT scope, business_type, idempotency_key, store_id, status, retention_policy FROM idempotency_keys'
    );
    const dbOrderCreateKeys = new Set(
      dbIdemRows.filter(r => r.scope === 'order.create' && r.status === 'completed').map(r => r.idempotency_key)
    );
    const dbPoCreateKeys = new Set(
      dbIdemRows.filter(r => r.scope === 'purchase.create' && r.status === 'completed').map(r => `${r.store_id || ''}:${r.idempotency_key}`)
    );

    const missingOrderIdemKeys = expectedOrderKeys.filter(k => !dbOrderCreateKeys.has(k));
    const missingPoIdemKeys = expectedPoKeys.filter(x => !dbPoCreateKeys.has(`${x.storeId}:${x.key}`)).map(x => `${x.storeId}:${x.key}`);
    const danglingInProgress = dbIdemRows.filter(r => r.status === 'in_progress');
    const nonPermanentFinancial = dbIdemRows.filter(
      r => ['order', 'payment', 'refund', 'settlement', 'ledger', 'purchase', 'wallet', 'financial'].includes(r.business_type) &&
        r.retention_policy !== 'permanent'
    );

    if (missingOrderIdemKeys.length > 0) {
      pushCheckDiff('idempotencyRecords', 'idempotency.order.create', expectedOrderKeys.length, dbOrderCreateKeys.size, `缺少 ${missingOrderIdemKeys.length} 条零售下单幂等记录`);
    }
    if (missingPoIdemKeys.length > 0) {
      pushCheckDiff('idempotencyRecords', 'idempotency.purchase.create', expectedPoKeys.length, dbPoCreateKeys.size, `缺少 ${missingPoIdemKeys.length} 条采购下单幂等记录`);
    }
    if (danglingInProgress.length > 0) {
      pushCheckDiff('idempotencyRecords', 'idempotency.in_progress', 0, danglingInProgress.length, `存在 ${danglingInProgress.length} 条未闭环的 in_progress 幂等记录`);
    }
    if (nonPermanentFinancial.length > 0) {
      pushCheckDiff('idempotencyRecords', 'idempotency.retention_policy', 0, nonPermanentFinancial.length, '存在资金类幂等记录未设置为 permanent 永久保留');
    }

    const scopeCounts = {};
    for (const r of dbIdemRows) {
      scopeCounts[r.scope] = (scopeCounts[r.scope] || 0) + 1;
    }

    const checks = {
      collections: {
        ok: collectionMismatches.length === 0,
        json: jsonCollections,
        sqlite: sqliteCollections,
        mismatches: collectionMismatches,
      },
      amountsFen: {
        ok: amountMismatches.length === 0,
        json: jsonAmounts,
        sqlite: sqliteAmounts,
        mismatches: amountMismatches,
      },
      inventoryThreeWay: {
        ok: invViolations.length === 0 && invDiffs.length === 0,
        balanceViolations: invViolations,
        diffCount: invDiffs.length,
        byStore: { json: jsonSummary.inventory, sqlite: sqliteSummary.inventory },
      },
      procurementWallet: {
        ok: walletDiffs.length === 0,
        diffCount: walletDiffs.length,
        byStore: { json: jsonSummary.wallets, sqlite: sqliteSummary.wallets },
      },
      discrepanciesFiveTypes: {
        ok: fiveDiscMismatches.length === 0,
        json: jsonFiveDisc,
        sqlite: sqliteFiveDisc,
        mismatches: fiveDiscMismatches,
      },
      receiptUniqueness: {
        ok: receiptIssues.length === 0 && jsonCollections.initialReceipts === sqliteCollections.initialReceipts && jsonCollections.reshipReceipts === sqliteCollections.reshipReceipts,
        initialReceipts: { json: jsonCollections.initialReceipts, sqlite: sqliteCollections.initialReceipts },
        reshipReceipts: { json: jsonCollections.reshipReceipts, sqlite: sqliteCollections.reshipReceipts },
        issues: receiptIssues,
      },
      settlementBatchesAndItems: {
        ok: badSettlementBatches.length === 0 && dupSettledLedger.length === 0 && settlementDiffs.length === 0,
        batchCount: { json: jsonCollections.settlementBatches, sqlite: sqliteCollections.settlementBatches },
        itemCount: { json: jsonCollections.settlementItems, sqlite: sqliteCollections.settlementItems },
        badBatches: badSettlementBatches,
        duplicateLedgerAllocations: dupSettledLedger,
        diffCount: settlementDiffs.length,
      },
      foreignKeysAndIntegrity: {
        ok: fkEnabled && fkViolations.length === 0 && integrityOk && polymorphicViolations.length === 0,
        foreignKeysEnabled: fkEnabled,
        foreignKeyViolations: fkViolations,
        integrityCheck: integrityOk ? 'ok' : integrityRows,
        polymorphicViolations,
      },
      idempotencyRecords: {
        ok: missingOrderIdemKeys.length === 0 && missingPoIdemKeys.length === 0 && danglingInProgress.length === 0 && nonPermanentFinancial.length === 0,
        totalCount: dbIdemRows.length,
        scopeCounts,
        expectedOrderCreateCount: expectedOrderKeys.length,
        expectedPurchaseCreateCount: expectedPoKeys.length,
        missingOrderIdemKeys,
        missingPoIdemKeys,
        danglingInProgressCount: danglingInProgress.length,
        nonPermanentFinancialCount: nonPermanentFinancial.length,
      },
      domainCompare: {
        ok: baseCompare.matched,
        summaryMatched: baseCompare.summaryMatched,
        detailsMatched: baseCompare.detailsMatched,
        summaryDiffCount: baseCompare.summaryDiffCount,
        detailDiffCount: baseCompare.detailDiffCount,
      },
    };

    const ok = Object.values(checks).every(c => c.ok);
    const report = {
      ok,
      matched: ok,
      checkedAt: clock.toISOString(),
      businessDate: bizDate(clock),
      checks,
      summary: baseCompare.summary,
      diffCount: baseCompare.diffCount + allDiffs.length,
      domainDiffs: baseCompare.diffs,
      checkDiffs: allDiffs,
    };
    report.humanSummary = formatReconciliationSummary(report);
    return report;
  } finally {
    if (shouldClose && db) {
      db.close();
    }
  }
}

export function formatReconciliationSummary(report) {
  const c = report.checks;
  const mark = ok => (ok ? 'PASS' : 'FAIL');
  const lines = [
    `[勾稽核验结果] ${report.ok ? '全部一致 (PASS)' : '存在差异 (FAIL)'} | 营业日=${report.businessDate} | 核验时间=${report.checkedAt}`,
    `  1. 各集合数量         [${mark(c.collections.ok)}] 订单=${c.collections.sqlite.orders}/${c.collections.json.orders}, 明细=${c.collections.sqlite.orderItems}/${c.collections.json.orderItems}, 零售账本=${c.collections.sqlite.retailLedger}/${c.collections.json.retailLedger}, 结算批次=${c.collections.sqlite.settlementBatches}/${c.collections.json.settlementBatches}, 结算明细=${c.collections.sqlite.settlementItems}/${c.collections.json.settlementItems}, 采购单=${c.collections.sqlite.procurement}/${c.collections.json.procurement}, 差异单=${c.collections.sqlite.discrepancies}/${c.collections.json.discrepancies}, 库存批次=${c.collections.sqlite.inventoryBatches}/${c.collections.json.inventoryBatches}, 钱包流水=${c.collections.sqlite.walletEntries}/${c.collections.json.walletEntries}`,
    `  2. 金额合计（分）     [${mark(c.amountsFen.ok)}] 订单总额=${c.amountsFen.sqlite.ordersTotalFen}分, 账本收款=${c.amountsFen.sqlite.ledgerSalesFen}分, 账本退款=${c.amountsFen.sqlite.ledgerRefundsFen}分, 账本净额=${c.amountsFen.sqlite.ledgerNetFen}分, 结算净额=${c.amountsFen.sqlite.batchesTotalNetFen}分, 采购净应付=${c.amountsFen.sqlite.procurementNetPayableFen}分, 钱包总余额=${c.amountsFen.sqlite.walletsTotalBalanceFen}分`,
    `  3. 库存三量（可用/预占/批次）[${mark(c.inventoryThreeWay.ok)}] 余额违规=${c.inventoryThreeWay.balanceViolations.length}, 差异项=${c.inventoryThreeWay.diffCount}`,
    `  4. 采购余额与流水     [${mark(c.procurementWallet.ok)}] 差异项=${c.procurementWallet.diffCount}`,
    `  5. 五类差异状态       [${mark(c.discrepanciesFiveTypes.ok)}] pending=${c.discrepanciesFiveTypes.sqlite.pending.count}, offset_confirmed=${c.discrepanciesFiveTypes.sqlite.offset_confirmed.count}, reship_pending=${c.discrepanciesFiveTypes.sqlite.reship_pending.count}, reship_received=${c.discrepanciesFiveTypes.sqlite.reship_received.count}, closed_no_offset=${c.discrepanciesFiveTypes.sqlite.closed_no_offset.count}`,
    `  6. 签收不重复         [${mark(c.receiptUniqueness.ok)}] 初次签收=${c.receiptUniqueness.initialReceipts.sqlite}, 补发签收=${c.receiptUniqueness.reshipReceipts.sqlite}, 异常=${c.receiptUniqueness.issues.length}`,
    `  7. 结算批次与明细     [${mark(c.settlementBatchesAndItems.ok)}] 批次=${c.settlementBatchesAndItems.batchCount.sqlite}, 明细=${c.settlementBatchesAndItems.itemCount.sqlite}, 异常批次=${c.settlementBatchesAndItems.badBatches.length}, 重复归集=${c.settlementBatchesAndItems.duplicateLedgerAllocations.length}`,
    `  8. 外键与完整性       [${mark(c.foreignKeysAndIntegrity.ok)}] foreign_keys=${c.foreignKeysAndIntegrity.foreignKeysEnabled ? 'ON' : 'OFF'}, fk违规=${c.foreignKeysAndIntegrity.foreignKeyViolations.length}, integrity=${c.foreignKeysAndIntegrity.integrityCheck}, 多态违规=${c.foreignKeysAndIntegrity.polymorphicViolations.length}`,
    `  9. 幂等记录           [${mark(c.idempotencyRecords.ok)}] 总数=${c.idempotencyRecords.totalCount} (order.create=${c.idempotencyRecords.scopeCounts['order.create'] || 0}, purchase.create=${c.idempotencyRecords.scopeCounts['purchase.create'] || 0}), 缺失=${c.idempotencyRecords.missingOrderIdemKeys.length + c.idempotencyRecords.missingPoIdemKeys.length}, 悬挂=${c.idempotencyRecords.danglingInProgressCount}`,
    ` 10. 双读汇总+明细核对  [${mark(c.domainCompare.ok)}] 汇总差异=${c.domainCompare.summaryDiffCount}, 明细差异=${c.domainCompare.detailDiffCount}`,
  ];
  if (!report.ok) {
    lines.push('  差异明细:');
    for (const d of report.checkDiffs.slice(0, 20)) {
      lines.push(`    - [${d.section}] ${d.path}: ${d.message}`);
    }
    for (const d of report.domainDiffs.slice(0, 20)) {
      lines.push(`    - [domainCompare] ${d.path}: json=${JSON.stringify(d.json)} vs sqlite=${JSON.stringify(d.sqlite)}`);
    }
  }
  return lines.join('\n');
}

export { summarizeDomainState, extractDomainDetails, compareJsonAndSqlite };
