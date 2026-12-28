import { randomUUID } from 'node:crypto';
import { withTransaction } from '../transaction.mjs';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function assertNonNegInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} 必须为非负安全整数（分/件）`);
  }
  return value;
}

function assertPosInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${field} 必须为正安全整数`);
  }
  return value;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    orderNo: row.order_no,
    businessDate: row.business_date,
    pickupNo: row.pickup_no,
    channel: row.channel,
    diningMode: row.dining_mode,
    customerUserId: row.customer_user_id,
    createdByUserId: row.created_by_user_id,
    status: row.status,
    paymentStatus: row.payment_status,
    subtotalFen: row.subtotal_fen,
    discountFen: row.discount_fen,
    totalFen: row.total_fen,
    paidFen: row.paid_fen,
    refundedFen: row.refunded_fen,
    isSimulated: row.is_simulated === 1,
    snapshot: parseJsonSafe(row.snapshot_json, {}),
    ext: parseJsonSafe(row.ext_json, {}),
    paidAt: row.paid_at,
    cancelledAt: row.cancelled_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOrderItem(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    storeId: row.store_id,
    lineNo: row.line_no,
    productId: row.product_id,
    variantId: row.variant_id,
    productNameSnapshot: row.product_name_snapshot,
    variantNameSnapshot: row.variant_name_snapshot,
    unitPriceFen: row.unit_price_fen,
    qty: row.qty,
    lineTotalFen: row.line_total_fen,
    optionsSnapshot: parseJsonSafe(row.options_snapshot_json, {}),
    createdAt: row.created_at,
  };
}

function mapOrderEvent(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    storeId: row.store_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actorUserId: row.actor_user_id,
    reason: row.reason,
    payload: parseJsonSafe(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

export function createOrdersRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createOrdersRepository 需要抽象数据库连接接口（get/all/run）');
  }

  function fetchOrderOnHandle(handle, orderId, storeId = null) {
    const orderRow = storeId
      ? handle.get('SELECT * FROM orders WHERE id = ? AND store_id = ?', [orderId, storeId])
      : handle.get('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!orderRow) return null;
    const items = (
      storeId
        ? handle.all('SELECT * FROM order_items WHERE order_id = ? AND store_id = ? ORDER BY line_no ASC', [
            orderId,
            storeId,
          ])
        : handle.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY line_no ASC', [orderId])
    ).map(mapOrderItem);
    const events = (
      storeId
        ? handle.all(
            'SELECT * FROM order_events WHERE order_id = ? AND store_id = ? ORDER BY created_at ASC, id ASC',
            [orderId, storeId]
          )
        : handle.all('SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC', [orderId])
    ).map(mapOrderEvent);
    return { ...mapOrder(orderRow), items, events };
  }

  return {
    createOrderWithItems(input, now = new Date()) {
      const orderId = input.id || randomUUID();
      const ts = nowIso(now);
      const subtotalFen = assertNonNegInt(input.subtotalFen, 'subtotalFen');
      const discountFen = assertNonNegInt(input.discountFen ?? 0, 'discountFen');
      const totalFen = assertNonNegInt(input.totalFen, 'totalFen');
      const paidFen = assertNonNegInt(input.paidFen ?? 0, 'paidFen');
      const refundedFen = assertNonNegInt(input.refundedFen ?? 0, 'refundedFen');
      const items = Array.isArray(input.items) ? input.items : [];

      if (discountFen > subtotalFen) {
        throw new RangeError(`discountFen(${discountFen}) 不得大于 subtotalFen(${subtotalFen})`);
      }
      if (subtotalFen - discountFen !== totalFen) {
        throw new RangeError(
          `订单金额勾稽失败：subtotalFen(${subtotalFen}) - discountFen(${discountFen}) !== totalFen(${totalFen})`
        );
      }
      if (paidFen > totalFen) {
        throw new RangeError(`paidFen(${paidFen}) 不得大于 totalFen(${totalFen})`);
      }
      if (refundedFen > paidFen) {
        throw new RangeError(`refundedFen(${refundedFen}) 不得大于 paidFen(${paidFen})`);
      }

      let itemsSum = 0;
      for (const item of items) {
        const unitPriceFen = assertNonNegInt(item.unitPriceFen, 'unitPriceFen');
        const qty = assertPosInt(item.qty, 'qty');
        const lineTotalFen = assertNonNegInt(item.lineTotalFen, 'lineTotalFen');
        const expectedLine = unitPriceFen * qty;
        if (!Number.isSafeInteger(expectedLine) || lineTotalFen !== expectedLine) {
          throw new RangeError(
            `订单明细金额勾稽失败：unitPriceFen(${unitPriceFen}) * qty(${qty}) !== lineTotalFen(${lineTotalFen})`
          );
        }
        itemsSum += lineTotalFen;
        if (!Number.isSafeInteger(itemsSum)) {
          throw new RangeError('订单明细汇总超出安全整数范围');
        }
      }
      if (itemsSum !== subtotalFen) {
        throw new RangeError(`订单明细合计(${itemsSum})与订单小计(${subtotalFen})不一致`);
      }

      return withTransaction(db, tx => {
        tx.run(
          `INSERT INTO orders (
            id, organization_id, store_id, order_no, business_date, pickup_no,
            channel, dining_mode, customer_user_id, created_by_user_id,
            status, payment_status, subtotal_fen, discount_fen, total_fen, paid_fen, refunded_fen,
            is_simulated, snapshot_json, ext_json, paid_at, cancelled_at, completed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            input.organizationId,
            input.storeId,
            input.orderNo,
            input.businessDate,
            input.pickupNo ?? null,
            input.channel || 'mini',
            input.diningMode || 'dine_in',
            input.customerUserId ?? null,
            input.createdByUserId ?? null,
            input.status || 'pending_payment',
            input.paymentStatus || 'unpaid',
            subtotalFen,
            discountFen,
            totalFen,
            paidFen,
            refundedFen,
            input.isSimulated === false ? 0 : 1,
            JSON.stringify(input.snapshot || {}),
            JSON.stringify(input.ext || {}),
            input.paidAt ?? null,
            input.cancelledAt ?? null,
            input.completedAt ?? null,
            ts,
            ts,
          ]
        );

        items.forEach((item, index) => {
          const lineNo = item.lineNo ?? index + 1;
          tx.run(
            `INSERT INTO order_items (
              id, order_id, store_id, line_no, product_id, variant_id,
              product_name_snapshot, variant_name_snapshot, unit_price_fen, qty, line_total_fen,
              options_snapshot_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              item.id || randomUUID(),
              orderId,
              item.storeId || input.storeId,
              lineNo,
              item.productId,
              item.variantId ?? null,
              item.productNameSnapshot,
              item.variantNameSnapshot || '',
              assertNonNegInt(item.unitPriceFen, 'unitPriceFen'),
              assertPosInt(item.qty, 'qty'),
              assertNonNegInt(item.lineTotalFen, 'lineTotalFen'),
              JSON.stringify(item.optionsSnapshot || {}),
              ts,
            ]
          );
        });

        tx.run(
          `INSERT INTO order_events (
            id, order_id, store_id, event_type, from_status, to_status,
            actor_user_id, reason, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            orderId,
            input.storeId,
            'order.created',
            null,
            input.status || 'pending_payment',
            input.createdByUserId ?? null,
            input.reason || '',
            JSON.stringify({ itemCount: items.length }),
            ts,
          ]
        );

        return fetchOrderOnHandle(tx, orderId);
      });
    },

    getOrderById(orderId) {
      return fetchOrderOnHandle(db, orderId);
    },

    getOrderByIdForStore(orderId, storeId) {
      return fetchOrderOnHandle(db, orderId, storeId);
    },

    listOrdersByStoreAndDate(storeId, businessDate) {
      return db
        .all(
          'SELECT * FROM orders WHERE store_id = ? AND business_date = ? ORDER BY created_at ASC, id ASC',
          [storeId, businessDate]
        )
        .map(mapOrder);
    },

    updateOrderStatus(orderId, storeId, { status, paymentStatus, pickupNo, actorUserId = null, reason = '' }, now = new Date()) {
      const ts = nowIso(now);
      return withTransaction(db, tx => {
        const existing = tx.get('SELECT * FROM orders WHERE id = ? AND store_id = ?', [orderId, storeId]);
        if (!existing) return null;
        const nextStatus = status ?? existing.status;
        const nextPaymentStatus = paymentStatus ?? existing.payment_status;
        const nextPickupNo = pickupNo !== undefined ? pickupNo : existing.pickup_no;

        tx.run(
          `UPDATE orders
             SET status = ?, payment_status = ?, pickup_no = ?, updated_at = ?
           WHERE id = ? AND store_id = ?`,
          [nextStatus, nextPaymentStatus, nextPickupNo, ts, orderId, storeId]
        );

        tx.run(
          `INSERT INTO order_events (
            id, order_id, store_id, event_type, from_status, to_status,
            actor_user_id, reason, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            orderId,
            storeId,
            'order.status_changed',
            existing.status,
            nextStatus,
            actorUserId,
            reason,
            JSON.stringify({ paymentStatus: nextPaymentStatus, pickupNo: nextPickupNo }),
            ts,
          ]
        );

        return fetchOrderOnHandle(tx, orderId, storeId);
      });
    },

    deleteOrder(orderId, storeId) {
      return withTransaction(db, tx => {
        tx.run('DELETE FROM order_events WHERE order_id = ? AND store_id = ?', [orderId, storeId]);
        tx.run('DELETE FROM order_items WHERE order_id = ? AND store_id = ?', [orderId, storeId]);
        const res = tx.run('DELETE FROM orders WHERE id = ? AND store_id = ?', [orderId, storeId]);
        return res.changes > 0;
      });
    },
  };
}
