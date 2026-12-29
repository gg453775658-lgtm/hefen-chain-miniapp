import { randomUUID } from 'node:crypto';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function mapDbDeliveryStatusToApi(dbStatus, paymentStatus, snapshot = {}) {
  if (snapshot.apiDeliveryStatus) return snapshot.apiDeliveryStatus;
  if (dbStatus === 'pending') {
    return paymentStatus === 'unpaid' ? 'await_pay' : 'await_dispatch';
  }
  if (dbStatus === 'preparing') return 'packed';
  if (dbStatus === 'arrived') return 'delivered';
  return dbStatus;
}

export function mapApiDeliveryStatusToDb(apiStatus) {
  if (apiStatus === 'await_pay' || apiStatus === 'await_dispatch') return 'pending';
  if (apiStatus === 'packed') return 'preparing';
  if (apiStatus === 'delivered') return 'arrived';
  return apiStatus;
}

export function mapDbPaymentStatusToApi(dbStatus) {
  return dbStatus === 'partial_offset' ? 'partially_refunded' : dbStatus;
}

export function mapApiPaymentStatusToDb(apiStatus) {
  return apiStatus === 'partially_refunded' ? 'partial_offset' : apiStatus;
}

function mapPurchaseOrderRow(row) {
  if (!row) return null;
  const snapshot = parseJsonSafe(row.snapshot_json, {});
  return {
    id: row.id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    poNo: row.po_no,
    businessDate: row.business_date,
    deliveryDate: row.delivery_date,
    approvalStatus: row.approval_status,
    paymentStatus: mapDbPaymentStatusToApi(row.payment_status),
    dbPaymentStatus: row.payment_status,
    deliveryStatus: mapDbDeliveryStatusToApi(row.delivery_status, row.payment_status, snapshot),
    dbDeliveryStatus: row.delivery_status,
    totalFen: row.total_fen,
    paidFen: row.paid_fen,
    offsetFen: row.offset_fen,
    isSimulated: row.is_simulated === 1,
    createdByUserId: row.created_by_user_id,
    snapshot,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPurchaseItemRow(row) {
  return {
    id: row.id,
    purchaseOrderId: row.purchase_order_id,
    storeId: row.store_id,
    lineNo: row.line_no,
    productId: row.supply_code,
    ingredientId: row.ingredient_id,
    name: row.name_snapshot,
    unit: row.unit_snapshot,
    unitFen: row.unit_price_fen,
    qty: row.ordered_qty,
    receivedQty: row.received_qty,
    totalFen: row.line_total_fen,
    shelfLifeDays: row.shelf_life_days,
    createdAt: row.created_at,
  };
}

function mapReceiptRow(row, items = []) {
  if (!row) return null;
  return {
    id: row.id,
    purchaseOrderId: row.purchase_order_id,
    storeId: row.store_id,
    shipmentId: row.shipment_id,
    stage: row.stage,
    status: row.status,
    receivedByUserId: row.received_by_user_id,
    businessDate: row.business_date,
    note: row.note,
    receivedAt: row.received_at,
    createdAt: row.created_at,
    items,
  };
}

function mapDiscrepancyRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    purchaseOrderId: row.purchase_order_id,
    storeId: row.store_id,
    receiptId: row.receipt_id,
    discrepancyType: row.discrepancy_type,
    status: row.status,
    discrepancyFen: row.discrepancy_fen,
    refundFen: row.refund_fen,
    itemsSnapshot: parseJsonSafe(row.items_snapshot_json, []),
    resolutionNote: row.resolution_note,
    resolvedByUserId: row.resolved_by_user_id,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createProcurementRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createProcurementRepository 需要抽象数据库连接接口（get/all/run）');
  }

  function hydrateFullOrder(row) {
    if (!row) return null;
    const base = mapPurchaseOrderRow(row);
    const items = db
      .all('SELECT * FROM purchase_items WHERE purchase_order_id = ? ORDER BY line_no ASC', [base.id])
      .map(mapPurchaseItemRow);
    const shipments = db.all(
      'SELECT * FROM shipments WHERE purchase_order_id = ? ORDER BY created_at ASC',
      [base.id]
    );
    const receiptRows = db.all(
      'SELECT * FROM purchase_receipts WHERE purchase_order_id = ? ORDER BY created_at ASC',
      [base.id]
    );
    const receipts = receiptRows.map(rr => {
      const rItems = db.all(
        `SELECT ri.*, pi.supply_code AS product_id
           FROM receipt_items ri
           JOIN purchase_items pi ON pi.id = ri.purchase_item_id
          WHERE ri.receipt_id = ?
          ORDER BY pi.line_no ASC`,
        [rr.id]
      );
      return mapReceiptRow(rr, rItems);
    });
    const discRow = db.get(
      'SELECT * FROM purchase_discrepancies WHERE purchase_order_id = ? ORDER BY created_at DESC LIMIT 1',
      [base.id]
    );
    return {
      ...base,
      items,
      shipments,
      receipts,
      discrepancyRecord: mapDiscrepancyRow(discRow),
    };
  }

  return {
    countPurchaseOrders() {
      const row = db.get('SELECT COUNT(*) AS cnt FROM purchase_orders');
      return Number(row?.cnt ?? 0);
    },

    nextPoNo(businessDate) {
      const prefix = 'CG' + businessDate.slice(2).replaceAll('-', '') + '-';
      const total = this.countPurchaseOrders();
      let seq = total + 1;
      while (db.get('SELECT id FROM purchase_orders WHERE po_no = ?', [prefix + String(seq).padStart(4, '0')])) {
        seq += 1;
      }
      return prefix + String(seq).padStart(4, '0');
    },

    createPurchaseOrder(input, now = new Date()) {
      const id = input.id || randomUUID();
      const ts = nowIso(now);
      const poNo = input.poNo || this.nextPoNo(input.businessDate);

      db.run(
        `INSERT INTO purchase_orders (
          id, organization_id, store_id, po_no, business_date, delivery_date,
          approval_status, payment_status, delivery_status,
          total_fen, paid_fen, offset_fen, is_simulated,
          created_by_user_id, snapshot_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.organizationId,
          input.storeId,
          poNo,
          input.businessDate,
          input.deliveryDate,
          input.approvalStatus || 'pending',
          mapApiPaymentStatusToDb(input.paymentStatus || 'unpaid'),
          mapApiDeliveryStatusToDb(input.deliveryStatus || 'await_pay'),
          input.totalFen,
          input.paidFen ?? 0,
          input.offsetFen ?? 0,
          input.isSimulated === false ? 0 : 1,
          input.createdByUserId ?? null,
          JSON.stringify(input.snapshot || {}),
          ts,
          ts,
        ]
      );

      (input.items || []).forEach((item, index) => {
        db.run(
          `INSERT INTO purchase_items (
            id, purchase_order_id, store_id, line_no, supply_code, ingredient_id,
            name_snapshot, unit_snapshot, unit_price_fen, ordered_qty, received_qty,
            line_total_fen, shelf_life_days, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
          [
            item.id || randomUUID(),
            id,
            input.storeId,
            index + 1,
            item.productId,
            item.productId,
            item.name,
            item.unit,
            item.unitFen,
            item.qty,
            item.totalFen,
            item.shelfLifeDays ?? null,
            ts,
          ]
        );
      });

      return this.getById(id);
    },

    getById(id, storeId = null) {
      const row = storeId
        ? db.get('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?', [id, storeId])
        : db.get('SELECT * FROM purchase_orders WHERE id = ?', [id]);
      return hydrateFullOrder(row);
    },

    listAll({ storeId = null } = {}) {
      const rows = storeId
        ? db.all('SELECT * FROM purchase_orders WHERE store_id = ? ORDER BY created_at ASC, rowid ASC', [storeId])
        : db.all('SELECT * FROM purchase_orders ORDER BY created_at ASC, rowid ASC');
      return rows.map(hydrateFullOrder);
    },

    updateOrderFields(id, storeId, fields, now = new Date()) {
      const ts = nowIso(now);
      const current = db.get('SELECT * FROM purchase_orders WHERE id = ? AND store_id = ?', [id, storeId]);
      if (!current) return null;
      const snapshot = parseJsonSafe(current.snapshot_json, {});
      const nextSnapshot = fields.snapshot ? { ...snapshot, ...fields.snapshot } : snapshot;
      const nextApproval = fields.approvalStatus ?? current.approval_status;
      const nextPaymentDb = fields.paymentStatus !== undefined
        ? mapApiPaymentStatusToDb(fields.paymentStatus)
        : current.payment_status;
      const nextDeliveryDb = fields.deliveryStatus !== undefined
        ? mapApiDeliveryStatusToDb(fields.deliveryStatus)
        : current.delivery_status;
      if (fields.deliveryStatus !== undefined) {
        nextSnapshot.apiDeliveryStatus = fields.deliveryStatus;
      }

      db.run(
        `UPDATE purchase_orders
            SET delivery_date = ?,
                approval_status = ?,
                payment_status = ?,
                delivery_status = ?,
                paid_fen = ?,
                offset_fen = ?,
                snapshot_json = ?,
                updated_at = ?
          WHERE id = ? AND store_id = ?`,
        [
          fields.deliveryDate ?? current.delivery_date,
          nextApproval,
          nextPaymentDb,
          nextDeliveryDb,
          fields.paidFen ?? current.paid_fen,
          fields.offsetFen ?? current.offset_fen,
          JSON.stringify(nextSnapshot),
          ts,
          id,
          storeId,
        ]
      );
      return this.getById(id, storeId);
    },

    insertApproval(poId, storeId, { decision, approverUserId = null, reason = '' }, now = new Date()) {
      const ts = nowIso(now);
      const id = randomUUID();
      db.run(
        `INSERT INTO purchase_approvals (
          id, purchase_order_id, store_id, decision, approver_user_id, reason, decided_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, poId, storeId, decision, approverUserId, reason, ts, ts]
      );
      return id;
    },

    ensureShipment(poId, storeId, poNo, stage, { status = 'scheduled', plannedStart = null, plannedEnd = null, routeSnapshot = [] } = {}, now = new Date()) {
      const existing = db.get(
        'SELECT * FROM shipments WHERE purchase_order_id = ? AND stage = ?',
        [poId, stage]
      );
      if (existing) return existing;
      const id = randomUUID();
      const ts = nowIso(now);
      const shipmentNo = `${poNo}-${stage}`;
      db.run(
        `INSERT INTO shipments (
          id, purchase_order_id, store_id, stage, shipment_no, status,
          planned_start_at, planned_end_at, dispatched_at, arrived_at, courier_user_id,
          route_snapshot_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        [id, poId, storeId, stage, shipmentNo, status, plannedStart, plannedEnd, JSON.stringify(routeSnapshot), ts, ts]
      );
      return db.get('SELECT * FROM shipments WHERE id = ?', [id]);
    },

    updateShipmentStatus(shipmentId, { status, dispatchedAt, arrivedAt, courierUserId }, now = new Date()) {
      const ts = nowIso(now);
      const cur = db.get('SELECT * FROM shipments WHERE id = ?', [shipmentId]);
      if (!cur) return null;
      db.run(
        `UPDATE shipments
            SET status = ?,
                dispatched_at = ?,
                arrived_at = ?,
                courier_user_id = ?,
                updated_at = ?
          WHERE id = ?`,
        [
          status ?? cur.status,
          dispatchedAt !== undefined ? dispatchedAt : cur.dispatched_at,
          arrivedAt !== undefined ? arrivedAt : cur.arrived_at,
          courierUserId !== undefined ? courierUserId : cur.courier_user_id,
          ts,
          shipmentId,
        ]
      );
      return db.get('SELECT * FROM shipments WHERE id = ?', [shipmentId]);
    },

    getReceiptByStage(poId, stage) {
      const row = db.get(
        'SELECT * FROM purchase_receipts WHERE purchase_order_id = ? AND stage = ?',
        [poId, stage]
      );
      if (!row) return null;
      const items = db.all(
        `SELECT ri.*, pi.supply_code AS product_id
           FROM receipt_items ri
           JOIN purchase_items pi ON pi.id = ri.purchase_item_id
          WHERE ri.receipt_id = ?
          ORDER BY pi.line_no ASC`,
        [row.id]
      );
      return mapReceiptRow(row, items);
    },

    createReceipt({ poId, storeId, shipmentId, stage, status, receivedByUserId = null, businessDate, note = '', items }, now = new Date()) {
      const ts = nowIso(now);
      const receiptId = randomUUID();
      db.run(
        `INSERT INTO purchase_receipts (
          id, purchase_order_id, store_id, shipment_id, stage, status,
          received_by_user_id, business_date, note, received_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [receiptId, poId, storeId, shipmentId, stage, status, receivedByUserId, businessDate, note, ts, ts]
      );

      for (const item of items) {
        db.run(
          `INSERT INTO receipt_items (
            id, receipt_id, purchase_order_id, store_id, purchase_item_id,
            expected_qty, received_qty, damaged_qty, shortage_qty, batch_no, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            receiptId,
            poId,
            storeId,
            item.purchaseItemId,
            item.expectedQty,
            item.receivedQty,
            item.damagedQty ?? 0,
            item.shortageQty ?? 0,
            item.batchNo ?? null,
            ts,
          ]
        );
        if (item.receivedQty > 0) {
          db.run(
            `UPDATE purchase_items
                SET received_qty = received_qty + ?
              WHERE id = ? AND purchase_order_id = ? AND store_id = ?`,
            [item.receivedQty, item.purchaseItemId, poId, storeId]
          );
        }
      }

      return this.getReceiptByStage(poId, stage);
    },

    createDiscrepancy({ poId, storeId, receiptId, discrepancyType, discrepancyFen, itemsSnapshot, note = '', actorUserId = null }, now = new Date()) {
      const ts = nowIso(now);
      const id = randomUUID();
      db.run(
        `INSERT INTO purchase_discrepancies (
          id, purchase_order_id, store_id, receipt_id, discrepancy_type, status,
          discrepancy_fen, refund_fen, items_snapshot_json, resolution_note,
          resolved_by_user_id, resolved_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, '', NULL, NULL, ?, ?)`,
        [id, poId, storeId, receiptId, discrepancyType, discrepancyFen, JSON.stringify(itemsSnapshot || []), ts, ts]
      );
      db.run(
        `INSERT INTO discrepancy_events (
          id, discrepancy_id, store_id, event_type, from_status, to_status,
          actor_user_id, note, payload_json, created_at
        ) VALUES (?, ?, ?, 'discrepancy.created', NULL, 'pending', ?, ?, ?, ?)`,
        [randomUUID(), id, storeId, actorUserId, note, JSON.stringify({ discrepancyType, discrepancyFen }), ts]
      );
      return mapDiscrepancyRow(db.get('SELECT * FROM purchase_discrepancies WHERE id = ?', [id]));
    },

    updateDiscrepancyStatus(discrepancyId, storeId, { status, refundFen, resolutionNote, resolvedByUserId = null, resolvedAt = null, eventType = 'discrepancy.updated', payload = {} }, now = new Date()) {
      const ts = nowIso(now);
      const cur = db.get('SELECT * FROM purchase_discrepancies WHERE id = ? AND store_id = ?', [discrepancyId, storeId]);
      if (!cur) return null;
      db.run(
        `UPDATE purchase_discrepancies
            SET status = ?,
                refund_fen = ?,
                resolution_note = ?,
                resolved_by_user_id = ?,
                resolved_at = ?,
                updated_at = ?
          WHERE id = ? AND store_id = ?`,
        [
          status,
          refundFen ?? cur.refund_fen,
          resolutionNote ?? cur.resolution_note,
          resolvedByUserId !== undefined ? resolvedByUserId : cur.resolved_by_user_id,
          resolvedAt !== undefined ? resolvedAt : cur.resolved_at,
          ts,
          discrepancyId,
          storeId,
        ]
      );
      db.run(
        `INSERT INTO discrepancy_events (
          id, discrepancy_id, store_id, event_type, from_status, to_status,
          actor_user_id, note, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          discrepancyId,
          storeId,
          eventType,
          cur.status,
          status,
          resolvedByUserId,
          resolutionNote ?? '',
          JSON.stringify(payload),
          ts,
        ]
      );
      return mapDiscrepancyRow(db.get('SELECT * FROM purchase_discrepancies WHERE id = ?', [discrepancyId]));
    },
  };
}
