import { randomUUID } from 'node:crypto';
import { BUILTIN_CATALOG, MAX_STOCK_QTY } from '../../catalog.mjs';
import { Fault, bizDate, offsetDate, safeAdd, safeMul, safeSub } from '../../model.mjs';

const ISO_TIMESTAMP_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/i;

function toClockDate(now) {
  if (now instanceof Date) return now;
  if (now === undefined || now === null) return new Date();
  return new Date(now);
}

function nowIso(now) {
  return toClockDate(now).toISOString();
}

/**
 * 规范化预占到期时间为统一毫秒时间戳与 UTC ISO-8601（YYYY-MM-DDTHH:mm:ss.sssZ）。
 * 同一实际时刻的不同合法格式（如 Date、毫秒时间戳、无毫秒 Z、带毫秒 Z、±HH:MM 偏移）归一为相同口径，
 * 任何实际时刻差异（哪怕 1 毫秒）均被精确区分；非法或缺失时区的时间戳返回 null。
 */
export function normalizeReservationExpiresAt(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    return { ms, iso: new Date(ms).toISOString() };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const ms = Math.trunc(value);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return { ms, iso: d.toISOString() };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!ISO_TIMESTAMP_WITH_TZ_RE.test(trimmed)) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    return { ms, iso: new Date(ms).toISOString() };
  }
  return null;
}

/**
 * 统一判断库存预占在指定时刻是否已到期（实际时间戳口径，与勾稽/双读/读取/释放/扣减完全一致）。
 * 无法解析或缺少显式时区的非法 expires_at 一律视为已失效。
 */
export function isReservationExpired(expiresAt, now = new Date()) {
  const clockMs = toClockDate(now).getTime();
  if (!Number.isFinite(clockMs)) {
    throw new RangeError('判断库存预占是否到期需要有效时钟时间');
  }
  const norm = normalizeReservationExpiresAt(expiresAt);
  return !norm || norm.ms <= clockMs;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function stockFault(message) {
  return new Fault(message, 409, 'INSUFFICIENT_STOCK');
}

export function createInventoryRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createInventoryRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    ensureStoreBalances(orgId, storeId, catalog, now = new Date()) {
      const ts = nowIso(now);
      const invCfg = catalog?.inventory ?? BUILTIN_CATALOG.inventory;

      const ensureBalance = (ingredientId, initialQty) => {
        const existing = db.get(
          'SELECT id FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
          [storeId, ingredientId]
        );
        if (existing) return;
        const safeQty = Number.isSafeInteger(initialQty) && initialQty >= 0 && initialQty <= MAX_STOCK_QTY ? initialQty : 0;
        db.run(
          `INSERT INTO inventory_balances (
            id, organization_id, store_id, ingredient_id, on_hand_qty, reserved_qty, available_qty, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)`,
          [randomUUID(), orgId, storeId, ingredientId, safeQty, safeQty, ts]
        );
      };

      ensureBalance('rice-pho', invCfg.rice?.initialStock?.[storeId] ?? 0);
      for (const ing of invCfg.ingredients || []) {
        ensureBalance(ing.id, ing.initialStock?.[storeId] ?? 0);
      }
      for (const supply of catalog.supplies || []) {
        if (supply.id === 'rice-pho') continue;
        ensureBalance(supply.id, 0);
      }
    },

    listBalancesByStore(storeId) {
      return db.all(
        `SELECT ib.*, i.name AS ingredient_name, i.unit AS ingredient_unit, i.low_stock_threshold
           FROM inventory_balances ib
           JOIN ingredients i ON i.id = ib.ingredient_id
          WHERE ib.store_id = ?
          ORDER BY ib.ingredient_id ASC`,
        [storeId]
      );
    },

    getBalance(storeId, ingredientId) {
      return db.get(
        'SELECT * FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
        [storeId, ingredientId]
      );
    },

    /**
     * 释放指定门店（或全部门店）所有已超过 expires_at 的 active 预占，
     * 并同步回补 inventory_balances.reserved_qty / available_qty，返回被释放的 orderId 列表。
     */
    releaseExpiredReservations(now = new Date(), { storeId = null } = {}) {
      const clock = toClockDate(now);
      const ts = clock.toISOString();
      const activeRows = storeId
        ? db.all(
            `SELECT * FROM inventory_reservations
              WHERE store_id = ? AND status = 'active'
              ORDER BY order_id ASC, ingredient_id ASC`,
            [storeId]
          )
        : db.all(
            `SELECT * FROM inventory_reservations
              WHERE status = 'active'
              ORDER BY store_id ASC, order_id ASC, ingredient_id ASC`
          );
      const expiredRows = activeRows.filter(resv => isReservationExpired(resv.expires_at, clock));

      const affectedOrders = new Map();
      for (const resv of expiredRows) {
        const upd = db.run(
          `UPDATE inventory_reservations
              SET status = 'expired', released_at = ?, updated_at = ?
            WHERE id = ? AND status = 'active'`,
          [ts, ts, resv.id]
        );
        if (upd.changes !== 1) continue;

        const balUpd = db.run(
          `UPDATE inventory_balances
              SET reserved_qty = reserved_qty - ?,
                  available_qty = available_qty + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE store_id = ?
              AND ingredient_id = ?
              AND reserved_qty >= ?
              AND (on_hand_qty - (reserved_qty - ?)) = (available_qty + ?)`,
          [resv.qty, resv.qty, ts, resv.store_id, resv.ingredient_id, resv.qty, resv.qty, resv.qty]
        );
        if (balUpd.changes !== 1) {
          throw new Error(`释放超时库存预占失败（store=${resv.store_id}, ingredient=${resv.ingredient_id}）`);
        }
        affectedOrders.set(resv.order_id, resv.store_id);
      }

      return [...affectedOrders.entries()].map(([orderId, sId]) => ({ orderId, storeId: sId }));
    },

    /**
     * 条件更新防超卖：对单个订单所需全部原料按稳定顺序原子加锁预占。
     * 任一原料可用库存不足时直接抛 409 INSUFFICIENT_STOCK，由外层事务整体回滚。
     */
    reserveOrderUsage(orgId, storeId, orderId, usage, expiresAtIso, catalog, now = new Date()) {
      const ts = nowIso(now);
      const normExpiresAt = normalizeReservationExpiresAt(expiresAtIso);
      if (!normExpiresAt) {
        throw new Fault('库存预占到期时间格式无效，必须提供带时区的 ISO-8601 时间或毫秒时间戳', 400);
      }
      const canonicalExpiresAt = normExpiresAt.iso;
      const needed = [];
      if (usage.grams > 0) {
        needed.push({ ingredientId: 'rice-pho', qty: usage.grams, isRice: true });
      }
      const ingMap = new Map((catalog?.inventory?.ingredients || []).map(x => [x.id, x]));
      for (const ingId of Object.keys(usage.ingredients || {}).sort()) {
        const qty = usage.ingredients[ingId];
        if (qty > 0) {
          needed.push({ ingredientId: ingId, qty, isRice: false });
        }
      }

      for (const item of needed) {
        const existing = db.get(
          'SELECT id, status FROM inventory_reservations WHERE order_id = ? AND ingredient_id = ?',
          [orderId, item.ingredientId]
        );
        if (existing && existing.status === 'active') {
          continue;
        }

        const res = db.run(
          `UPDATE inventory_balances
              SET reserved_qty = reserved_qty + ?,
                  available_qty = available_qty - ?,
                  version = version + 1,
                  updated_at = ?
            WHERE store_id = ?
              AND ingredient_id = ?
              AND available_qty >= ?
              AND (on_hand_qty - (reserved_qty + ?)) >= 0`,
          [item.qty, item.qty, ts, storeId, item.ingredientId, item.qty, item.qty]
        );
        if (res.changes !== 1) {
          if (item.isRice) {
            throw stockFault('门店河粉库存不足或规格已售罄，请刷新菜单后修改数量');
          }
          const name = ingMap.get(item.ingredientId)?.name || item.ingredientId;
          throw stockFault(`门店配菜/原料「${name}」库存不足或已售罄，请刷新菜单后调整配菜或数量`);
        }

        db.run(
          `INSERT INTO inventory_reservations (
            id, organization_id, store_id, order_id, ingredient_id, qty, status,
            expires_at, consumed_at, released_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, ?, ?)`,
          [randomUUID(), orgId, storeId, orderId, item.ingredientId, item.qty, canonicalExpiresAt, ts, ts]
        );
      }
      return needed;
    },

    /**
     * 模拟付款实扣库存：将 active 预占转为 consumed，同步条件扣减 on_hand_qty 与 reserved_qty，
     * 并写入 inventory_movements（movement_type = 'order_deduct'）。
     */
    consumeOrderReservations(orgId, storeId, order, now = new Date(), createdBy = null) {
      const clock = toClockDate(now);
      const ts = clock.toISOString();
      const day = bizDate(clock);
      const reservations = db.all(
        `SELECT * FROM inventory_reservations
          WHERE order_id = ? AND store_id = ? AND status = 'active'
          ORDER BY ingredient_id ASC`,
        [order.id, storeId]
      );

      if (reservations.length === 0) {
        const alreadyConsumed = db.get(
          `SELECT id FROM inventory_reservations
            WHERE order_id = ? AND store_id = ? AND status = 'consumed' LIMIT 1`,
          [order.id, storeId]
        );
        if (alreadyConsumed) return [];
        throw stockFault('门店库存状态发生变化，请重新下单');
      }

      const consumed = [];
      for (const resv of reservations) {
        if (isReservationExpired(resv.expires_at, clock)) {
          throw new Fault('订单已过库存保留时间，请重新下单', 409);
        }
        const upd = db.run(
          `UPDATE inventory_balances
              SET on_hand_qty = on_hand_qty - ?,
                  reserved_qty = reserved_qty - ?,
                  version = version + 1,
                  updated_at = ?
            WHERE store_id = ?
              AND ingredient_id = ?
              AND on_hand_qty >= ?
              AND reserved_qty >= ?
              AND (on_hand_qty - ?) >= (reserved_qty - ?)`,
          [resv.qty, resv.qty, ts, storeId, resv.ingredient_id, resv.qty, resv.qty, resv.qty, resv.qty]
        );
        if (upd.changes !== 1) {
          throw stockFault('门店库存状态发生变化，请重新下单');
        }

        const resvUpd = db.run(
          `UPDATE inventory_reservations
              SET status = 'consumed', consumed_at = ?, updated_at = ?
            WHERE id = ? AND status = 'active'`,
          [ts, ts, resv.id]
        );
        if (resvUpd.changes !== 1) {
          throw stockFault('门店库存预占状态异常，请重新下单');
        }

        const bal = db.get(
          'SELECT on_hand_qty FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
          [storeId, resv.ingredient_id]
        );
        db.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, note, created_by, created_at
          ) VALUES (?, ?, ?, ?, 'order_deduct', ?, ?, 'order', ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            orgId,
            storeId,
            resv.ingredient_id,
            -resv.qty,
            bal.on_hand_qty,
            order.id,
            day,
            JSON.stringify({ orderId: order.id, number: order.orderNo || order.number || '' }),
            createdBy,
            ts,
          ]
        );
        consumed.push({ ingredientId: resv.ingredient_id, qty: resv.qty });
      }
      return consumed;
    },

    /**
     * 退款回补库存（仅限未制作订单 priorStatus === 'paid'，且每个订单仅回补一次）。
     */
    restoreOrderInventoryOnRefund(orgId, storeId, order, refundId, now = new Date(), createdBy = null) {
      const ts = nowIso(now);
      const day = bizDate(now);
      const alreadyReturned = db.get(
        `SELECT id FROM inventory_movements
          WHERE store_id = ? AND movement_type = 'order_refund_return'
            AND source_type = 'refund' AND source_id = ? LIMIT 1`,
        [storeId, refundId]
      );
      if (alreadyReturned) return false;

      const deductedRows = db.all(
        `SELECT ingredient_id, ABS(qty_delta) AS qty
           FROM inventory_movements
          WHERE store_id = ? AND source_type = 'order' AND source_id = ? AND movement_type = 'order_deduct'
          ORDER BY ingredient_id ASC`,
        [storeId, order.id]
      );
      if (deductedRows.length === 0) return false;

      for (const row of deductedRows) {
        const qty = Number(row.qty);
        if (!Number.isSafeInteger(qty) || qty <= 0) continue;
        db.run(
          `UPDATE inventory_balances
              SET on_hand_qty = on_hand_qty + ?,
                  available_qty = available_qty + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE store_id = ? AND ingredient_id = ?`,
          [qty, qty, ts, storeId, row.ingredient_id]
        );
        const bal = db.get(
          'SELECT on_hand_qty FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
          [storeId, row.ingredient_id]
        );
        db.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, note, created_by, created_at
          ) VALUES (?, ?, ?, ?, 'order_refund_return', ?, ?, 'refund', ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            orgId,
            storeId,
            row.ingredient_id,
            qty,
            bal.on_hand_qty,
            refundId,
            day,
            JSON.stringify({ orderId: order.id, number: order.orderNo || order.number || '' }),
            createdBy,
            ts,
          ]
        );
      }
      return true;
    },

    /**
     * 采购签收入库（初次签收 initial 与补发签收 reship）：
     * 同步更新 inventory_balances、写入 inventory_batches、batch_movements、inventory_movements。
     */
    receiveProcurementStock(orgId, storeId, po, receiptId, stage, acceptedRows, catalog, now = new Date(), createdBy = null) {
      const ts = nowIso(now);
      const productionDate = bizDate(now);
      const invCfg = catalog?.inventory ?? BUILTIN_CATALOG.inventory;
      const caseGrams = invCfg.rice?.caseGrams ?? 10000;
      const sourceType = stage === 'reship' ? 'reship_receipt' : 'purchase_receipt';
      const movementType = stage === 'reship' ? 'reship_receipt' : 'purchase_receipt';

      const createdBatches = [];
      for (const line of acceptedRows) {
        if (!Number.isSafeInteger(line.acceptedQty) || line.acceptedQty <= 0) continue;
        const supplyDef = (catalog.supplies || []).find(s => s.id === line.productId);
        const shelfLifeDays = Number.isSafeInteger(supplyDef?.shelfLifeDays) && supplyDef.shelfLifeDays > 0
          ? supplyDef.shelfLifeDays
          : 30;
        const expiryDate = offsetDate(productionDate, shelfLifeDays);
        const isRice = line.productId === 'rice-pho';
        const deltaQty = isRice
          ? safeMul(line.acceptedQty, caseGrams, '采购河粉入库克重')
          : line.acceptedQty;

        const existingBal = db.get(
          'SELECT on_hand_qty FROM inventory_balances WHERE store_id = ? AND ingredient_id = ?',
          [storeId, line.productId]
        );
        if (!existingBal) {
          throw new Fault(`库存原料 ${line.productId} 未初始化`, 500);
        }
        const nextOnHand = safeAdd(existingBal.on_hand_qty, deltaQty, '采购入库库存');
        if (nextOnHand > MAX_STOCK_QTY) {
          throw new Fault('采购入库后库存超出安全上限', 400);
        }

        db.run(
          `UPDATE inventory_balances
              SET on_hand_qty = on_hand_qty + ?,
                  available_qty = available_qty + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE store_id = ? AND ingredient_id = ?`,
          [deltaQty, deltaQty, ts, storeId, line.productId]
        );

        const batchId = randomUUID();
        const batchNo = `${po.poNo}-${line.productId}-${stage}`;
        const batchMeta = {
          receiptStage: stage,
          recordType: 'inbound_batch_history',
          productId: line.productId,
          name: supplyDef?.name || line.productId,
          unit: supplyDef?.unit || '',
          shelfLifeDays,
          orderId: po.id,
          orderNumber: po.poNo,
          simulated: true,
        };
        db.run(
          `INSERT INTO inventory_batches (
            id, organization_id, store_id, ingredient_id, batch_no, source_type, source_id,
            initial_qty, remaining_qty, produced_date, expiry_date, status, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
          [
            batchId,
            orgId,
            storeId,
            line.productId,
            batchNo,
            sourceType,
            receiptId,
            line.acceptedQty,
            line.acceptedQty,
            productionDate,
            expiryDate,
            JSON.stringify(batchMeta),
            ts,
            ts,
          ]
        );

        db.run(
          `INSERT INTO batch_movements (
            id, batch_id, store_id, ingredient_id, movement_type, qty_delta, remaining_after,
            source_type, source_id, created_at
          ) VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            batchId,
            storeId,
            line.productId,
            line.acceptedQty,
            line.acceptedQty,
            sourceType,
            receiptId,
            ts,
          ]
        );

        db.run(
          `INSERT INTO inventory_movements (
            id, organization_id, store_id, ingredient_id, movement_type, qty_delta, balance_after,
            source_type, source_id, business_date, note, created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            orgId,
            storeId,
            line.productId,
            movementType,
            deltaQty,
            nextOnHand,
            sourceType,
            receiptId,
            productionDate,
            JSON.stringify({ orderId: po.id, number: po.poNo, productId: line.productId, qty: line.acceptedQty, grams: isRice ? deltaQty : 0 }),
            createdBy,
            ts,
          ]
        );

        createdBatches.push({
          batchId,
          batchNo,
          productId: line.productId,
          qty: line.acceptedQty,
          productionDate,
          expiryDate,
        });
      }
      return createdBatches;
    },

    listActiveReservationsByStore(storeId, now = new Date()) {
      const clock = toClockDate(now);
      return db.all(
        `SELECT * FROM inventory_reservations
          WHERE store_id = ? AND status = 'active'
          ORDER BY order_id ASC, ingredient_id ASC`,
        [storeId]
      ).filter(r => !isReservationExpired(r.expires_at, clock));
    },

    listBatchesByStore(storeId) {
      return db.all(
        `SELECT * FROM inventory_batches
          WHERE store_id = ?
          ORDER BY created_at ASC, id ASC`,
        [storeId]
      ).map(row => ({
        ...row,
        metadata: parseJsonSafe(row.metadata_json, {}),
      }));
    },

    listMovementsByStore(storeId, limit = 30) {
      return db.all(
        `SELECT * FROM inventory_movements
          WHERE store_id = ?
          ORDER BY rowid DESC
          LIMIT ?`,
        [storeId, limit]
      );
    },

    computeLiveAvailableByStore(storeId, now = new Date()) {
      const clock = toClockDate(now);
      const balances = this.listBalancesByStore(storeId);
      const activeRows = db.all(
        `SELECT ingredient_id, qty, expires_at
           FROM inventory_reservations
          WHERE store_id = ? AND status = 'active'`,
        [storeId]
      );
      const expiredByIng = new Map();
      for (const r of activeRows) {
        if (isReservationExpired(r.expires_at, clock)) {
          expiredByIng.set(r.ingredient_id, (expiredByIng.get(r.ingredient_id) || 0) + Number(r.qty || 0));
        }
      }
      const out = new Map();
      for (const bal of balances) {
        const expiredQty = expiredByIng.get(bal.ingredient_id) || 0;
        const liveReserved = Math.max(0, safeSub(bal.reserved_qty, expiredQty, '实时库存占用'));
        const liveAvailable = safeSub(bal.on_hand_qty, liveReserved, '实时可用库存');
        out.set(bal.ingredient_id, {
          ingredientId: bal.ingredient_id,
          name: bal.ingredient_name,
          unit: bal.ingredient_unit,
          lowStockThreshold: bal.low_stock_threshold,
          onHandQty: bal.on_hand_qty,
          reservedQty: liveReserved,
          availableQty: liveAvailable,
          version: bal.version,
        });
      }
      return out;
    },
  };
}
