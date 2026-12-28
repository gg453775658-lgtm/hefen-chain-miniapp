import { randomUUID } from 'node:crypto';
import { Fault, bizDate } from '../../model.mjs';

export const DEFAULT_INITIAL_WALLET_FEN = 50000;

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

export function createPaymentsRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createPaymentsRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    /**
     * 为门店初始化 500.00 元（50000 分）模拟采购钱包余额（通过 wallet_topup + supply_wallet 账本流水）。
     */
    ensureStoreWalletSeeded(orgId, storeId, now = new Date(), initialBalanceFen = DEFAULT_INITIAL_WALLET_FEN) {
      const existing = db.get(
        `SELECT id FROM ledger_entries
          WHERE store_id = ? AND account_type = 'supply_wallet' AND source_type = 'wallet_adjustment' LIMIT 1`,
        [storeId]
      );
      if (existing) return existing.id;

      const ts = nowIso(now);
      const day = bizDate(now);
      const intentId = randomUUID();
      const txId = randomUUID();
      const ledgerId = randomUUID();

      db.run(
        `INSERT INTO payment_intents (
          id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
          amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, 'wallet_topup', 'store_wallet', ?, 'CNY', 'succeeded', 1, NULL, NULL, ?, ?, ?)`,
        [intentId, orgId, storeId, initialBalanceFen, JSON.stringify({ seed: true }), ts, ts]
      );
      db.run(
        `INSERT INTO payment_transactions (
          id, payment_intent_id, organization_id, store_id, provider, provider_tx_no,
          amount_fen, status, is_simulated, business_date, paid_at, raw_receipt_json, created_at
        ) VALUES (?, ?, ?, ?, 'store_wallet', ?, ?, 'succeeded', 1, ?, ?, ?, ?)`,
        [txId, intentId, orgId, storeId, `SEED-WALLET-${storeId}-${txId.slice(0, 8)}`, initialBalanceFen, day, ts, JSON.stringify({ seed: true }), ts]
      );
      db.run(
        `INSERT INTO ledger_entries (
          id, organization_id, store_id, account_type, source_type, source_id,
          entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
        ) VALUES (?, ?, ?, 'supply_wallet', 'wallet_adjustment', ?, 'credit', 1, ?, ?, 1, '初始模拟采购钱包额度', ?, ?)`,
        [ledgerId, orgId, storeId, txId, initialBalanceFen, day, JSON.stringify({ seed: true }), ts]
      );
      return ledgerId;
    },

    getWalletView(storeId) {
      const sumRow = db.get(
        `SELECT COALESCE(SUM(amount_fen), 0) AS balance_fen
           FROM ledger_entries
          WHERE store_id = ? AND account_type = 'supply_wallet'`,
        [storeId]
      );
      const entryRows = db.all(
        `SELECT id, source_type, source_id, entry_type, amount_fen, snapshot_json, created_at
           FROM ledger_entries
          WHERE store_id = ? AND account_type = 'supply_wallet' AND source_type != 'wallet_adjustment'
          ORDER BY created_at ASC, rowid ASC`,
        [storeId]
      );
      return {
        balanceFen: Number(sumRow?.balance_fen ?? 0),
        entries: entryRows.map(row => {
          const snap = parseJsonSafe(row.snapshot_json, {});
          return {
            id: row.id,
            orderId: snap.orderId || row.source_id,
            kind: snap.kind || (row.amount_fen < 0 ? 'debit' : 'refund'),
            amountFen: row.amount_fen,
            at: row.created_at,
          };
        }),
      };
    },

    recordRetailPayment(orgId, storeId, order, now = new Date(), { idempotencyKey = null } = {}) {
      if (!Number.isSafeInteger(order.totalFen) || order.totalFen <= 0) {
        throw new Fault('本阶段不支持零金额订单支付，订单总金额必须大于 0 分', 400, 'ZERO_AMOUNT_NOT_ALLOWED');
      }
      const ts = nowIso(now);
      const day = bizDate(now);
      const intentId = randomUUID();
      const txId = randomUUID();

      db.run(
        `INSERT INTO payment_intents (
          id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
          amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 'retail_order', 'simulated', ?, 'CNY', 'succeeded', 1, ?, NULL, ?, ?, ?)`,
        [intentId, orgId, storeId, order.id, order.totalFen, idempotencyKey, JSON.stringify({ orderNo: order.orderNo }), ts, ts]
      );
      db.run(
        `INSERT INTO payment_transactions (
          id, payment_intent_id, organization_id, store_id, provider, provider_tx_no,
          amount_fen, status, is_simulated, business_date, paid_at, raw_receipt_json, created_at
        ) VALUES (?, ?, ?, ?, 'simulated', ?, ?, 'succeeded', 1, ?, ?, ?, ?)`,
        [txId, intentId, orgId, storeId, `SIM-PAY-${txId}`, order.totalFen, day, ts, JSON.stringify({ simulated: true, orderId: order.id }), ts]
      );

      const ledgerId = randomUUID();
      db.run(
        `INSERT INTO ledger_entries (
          id, organization_id, store_id, account_type, source_type, source_id,
          entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
        ) VALUES (?, ?, ?, 'retail_revenue', 'order', ?, 'credit', 1, ?, ?, 1, ?, ?, ?)`,
        [
          ledgerId,
          orgId,
          storeId,
          order.id,
          order.totalFen,
          day,
          `零售订单模拟收款 ${order.orderNo}`,
          JSON.stringify({ orderId: order.id, orderNumber: order.orderNo, type: 'sale' }),
          ts,
        ]
      );

      return { paymentIntentId: intentId, paymentTransactionId: txId, ledgerEntryId: ledgerId };
    },

    findSucceededRetailTransaction(orderId, storeId) {
      return db.get(
        `SELECT pt.*
           FROM payment_transactions pt
           JOIN payment_intents pi ON pi.id = pt.payment_intent_id
          WHERE pi.order_id = ? AND pi.store_id = ? AND pt.status = 'succeeded'
          ORDER BY pt.created_at DESC
          LIMIT 1`,
        [orderId, storeId]
      );
    },

    recordRetailRefund(orgId, storeId, order, { reason = '', inventoryRestored = false, actorUserId = null }, now = new Date()) {
      const ts = nowIso(now);
      const day = bizDate(now);
      const txRow = this.findSucceededRetailTransaction(order.id, storeId);
      if (!txRow) {
        throw new Fault('找不到原成功支付记录，无法执行退款', 409);
      }
      const refundId = randomUUID();
      db.run(
        `INSERT INTO refunds (
          id, organization_id, store_id, order_id, payment_transaction_id,
          refund_no, amount_fen, status, reason, inventory_restored, is_simulated,
          business_date, refunded_at, created_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, 1, ?, ?, ?, ?)`,
        [
          refundId,
          orgId,
          storeId,
          order.id,
          txRow.id,
          `SIM-REF-${refundId}`,
          order.totalFen,
          reason || '',
          inventoryRestored ? 1 : 0,
          day,
          ts,
          actorUserId,
          ts,
        ]
      );

      const ledgerId = randomUUID();
      db.run(
        `INSERT INTO ledger_entries (
          id, organization_id, store_id, account_type, source_type, source_id,
          entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
        ) VALUES (?, ?, ?, 'retail_refund', 'refund', ?, 'refund', 1, ?, ?, 1, ?, ?, ?)`,
        [
          ledgerId,
          orgId,
          storeId,
          refundId,
          -order.totalFen,
          day,
          `零售订单模拟退款 ${order.orderNo}`,
          JSON.stringify({ orderId: order.id, orderNumber: order.orderNo, type: 'refund', refundId }),
          ts,
        ]
      );

      return { refundId, ledgerEntryId: ledgerId, paymentTransactionId: txRow.id };
    },

    createPurchaseQrIntent(orgId, storeId, po, now = new Date()) {
      if (!Number.isSafeInteger(po.totalFen) || po.totalFen <= 0) {
        throw new Fault('本阶段不支持零金额采购单支付，采购单总金额必须大于 0 分', 400, 'ZERO_AMOUNT_NOT_ALLOWED');
      }
      const existing = db.get(
        `SELECT * FROM payment_intents
          WHERE purchase_order_id = ? AND store_id = ? AND biz_type = 'purchase_order' AND provider = 'simulated' AND status = 'created'
          ORDER BY created_at DESC LIMIT 1`,
        [po.id, storeId]
      );
      if (existing) return existing;
      const ts = nowIso(now);
      const id = randomUUID();
      db.run(
        `INSERT INTO payment_intents (
          id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
          amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, ?, 'purchase_order', 'simulated', ?, 'CNY', 'created', 1, NULL, NULL, ?, ?, ?)`,
        [id, orgId, storeId, po.id, po.totalFen, JSON.stringify({ poNo: po.poNo }), ts, ts]
      );
      return db.get('SELECT * FROM payment_intents WHERE id = ?', [id]);
    },

    confirmPurchasePayment(orgId, storeId, po, { method, intentId = null }, now = new Date()) {
      if (!Number.isSafeInteger(po.totalFen) || po.totalFen <= 0) {
        throw new Fault('本阶段不支持零金额采购单支付，采购单总金额必须大于 0 分', 400, 'ZERO_AMOUNT_NOT_ALLOWED');
      }
      const ts = nowIso(now);
      const day = bizDate(now);
      const provider = method === 'wallet' ? 'store_wallet' : 'simulated';

      if (method === 'wallet') {
        const walletView = this.getWalletView(storeId);
        if (walletView.balanceFen - po.totalFen < 0) {
          throw new Fault('采购余额不足，请使用模拟扫码', 409);
        }
      }

      let resolvedIntentId;
      if (method === 'qr') {
        const intent = db.get(
          `SELECT * FROM payment_intents
            WHERE id = ? AND purchase_order_id = ? AND store_id = ? AND biz_type = 'purchase_order' AND provider = 'simulated'`,
          [intentId, po.id, storeId]
        );
        if (!intent) {
          throw new Fault('模拟扫码凭证不匹配', 409);
        }
        resolvedIntentId = intent.id;
        db.run(
          "UPDATE payment_intents SET status = 'succeeded', updated_at = ? WHERE id = ?",
          [ts, resolvedIntentId]
        );
      } else {
        resolvedIntentId = randomUUID();
        db.run(
          `INSERT INTO payment_intents (
            id, organization_id, store_id, order_id, purchase_order_id, biz_type, provider,
            amount_fen, currency, status, is_simulated, idempotency_key, expires_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, ?, 'purchase_order', 'store_wallet', ?, 'CNY', 'succeeded', 1, NULL, NULL, ?, ?, ?)`,
          [resolvedIntentId, orgId, storeId, po.id, po.totalFen, JSON.stringify({ poNo: po.poNo }), ts, ts]
        );
      }

      const txId = randomUUID();
      db.run(
        `INSERT INTO payment_transactions (
          id, payment_intent_id, organization_id, store_id, provider, provider_tx_no,
          amount_fen, status, is_simulated, business_date, paid_at, raw_receipt_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', 1, ?, ?, ?, ?)`,
        [txId, resolvedIntentId, orgId, storeId, provider, `SIM-PO-PAY-${txId}`, po.totalFen, day, ts, JSON.stringify({ simulated: true, poId: po.id, method }), ts]
      );

      if (method === 'wallet') {
        db.run(
          `INSERT INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id,
            entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
          ) VALUES (?, ?, ?, 'supply_wallet', 'purchase_order', ?, 'debit', 1, ?, ?, 1, ?, ?, ?)`,
          [
            randomUUID(),
            orgId,
            storeId,
            po.id,
            -po.totalFen,
            day,
            `采购单余额付款 ${po.poNo}`,
            JSON.stringify({ orderId: po.id, kind: 'debit', poNo: po.poNo }),
            ts,
          ]
        );
      }

      return { paymentIntentId: resolvedIntentId, paymentTransactionId: txId };
    },

    findSucceededPurchaseTransaction(poId, storeId) {
      return db.get(
        `SELECT pt.*, pi.provider AS intent_provider
           FROM payment_transactions pt
           JOIN payment_intents pi ON pi.id = pt.payment_intent_id
          WHERE pi.purchase_order_id = ? AND pi.store_id = ? AND pt.status = 'succeeded'
          ORDER BY pt.created_at DESC
          LIMIT 1`,
        [poId, storeId]
      );
    },

    recordPurchaseRefund(orgId, storeId, po, { amountFen, reason = '', method, discrepancyId = null, actorUserId = null }, now = new Date()) {
      const ts = nowIso(now);
      const day = bizDate(now);
      const txRow = this.findSucceededPurchaseTransaction(po.id, storeId);
      if (!txRow) {
        throw new Fault('找不到原采购付款记录，无法冲销退款', 409);
      }
      const refundId = randomUUID();
      db.run(
        `INSERT INTO refunds (
          id, organization_id, store_id, order_id, payment_transaction_id,
          refund_no, amount_fen, status, reason, inventory_restored, is_simulated,
          business_date, refunded_at, created_by_user_id, created_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'succeeded', ?, 0, 1, ?, ?, ?, ?)`,
        [
          refundId,
          orgId,
          storeId,
          txRow.id,
          `SIM-PO-REF-${refundId}`,
          amountFen,
          reason || '',
          day,
          ts,
          actorUserId,
          ts,
        ]
      );

      if (method === 'wallet') {
        const sourceType = discrepancyId ? 'discrepancy' : 'refund';
        const sourceId = discrepancyId || refundId;
        const entryType = discrepancyId ? 'offset' : 'refund';
        db.run(
          `INSERT INTO ledger_entries (
            id, organization_id, store_id, account_type, source_type, source_id,
            entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
          ) VALUES (?, ?, ?, 'supply_wallet', ?, ?, ?, 1, ?, ?, 1, ?, ?, ?)`,
          [
            randomUUID(),
            orgId,
            storeId,
            sourceType,
            sourceId,
            entryType,
            amountFen,
            day,
            discrepancyId ? `采购差异冲销退回钱包 ${po.poNo}` : `采购取消退回钱包 ${po.poNo}`,
            JSON.stringify({ orderId: po.id, kind: 'refund', poNo: po.poNo, refundId }),
            ts,
          ]
        );
      }

      return { refundId, paymentTransactionId: txRow.id };
    },
  };
}
