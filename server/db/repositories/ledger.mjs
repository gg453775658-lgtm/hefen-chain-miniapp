import { randomUUID } from 'node:crypto';
import { withTransaction } from '../transaction.mjs';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function assertSafeNonZeroInt(value, field) {
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new RangeError(`${field} 必须为非零安全整数（分）`);
  }
  return value;
}

function assertSafeInt(value, field) {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${field} 必须为安全整数（分）`);
  }
  return value;
}

function assertNonNegSafeInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} 必须为非负安全整数（分）`);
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

function mapLedgerEntry(row) {
  if (!row) return null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    accountType: row.account_type,
    sourceType: row.source_type,
    sourceId: row.source_id,
    entryType: row.entry_type,
    lineNo: row.line_no,
    amountFen: row.amount_fen,
    businessDate: row.business_date,
    isSimulated: row.is_simulated === 1,
    description: row.description,
    snapshot: parseJsonSafe(row.snapshot_json, {}),
    createdAt: row.created_at,
  };
}

function mapSettlementBatch(row) {
  if (!row) return null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    batchNo: row.batch_no,
    settlementDate: row.settlement_date,
    periodStartDate: row.period_start_date,
    periodEndDate: row.period_end_date,
    grossFen: row.gross_fen,
    refundFen: row.refund_fen,
    feeFen: row.fee_fen,
    netFen: row.net_fen,
    status: row.status,
    isSimulated: row.is_simulated === 1,
    createdByUserId: row.created_by_user_id,
    settledAt: row.settled_at,
    metadata: parseJsonSafe(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSettlementItem(row) {
  return {
    id: row.id,
    settlementBatchId: row.settlement_batch_id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    ledgerEntryId: row.ledger_entry_id,
    amountFen: row.amount_fen,
    createdAt: row.created_at,
  };
}

export function createLedgerRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createLedgerRepository 需要抽象数据库连接接口（get/all/run）');
  }

  function fetchSettlementBatchOnHandle(handle, batchId) {
    const row = handle.get('SELECT * FROM settlement_batches WHERE id = ?', [batchId]);
    if (!row) return null;
    const items = handle
      .all('SELECT * FROM settlement_items WHERE settlement_batch_id = ? ORDER BY created_at ASC, id ASC', [batchId])
      .map(mapSettlementItem);
    return { ...mapSettlementBatch(row), items };
  }

  return {
    appendEntry(input, now = new Date()) {
      const id = input.id || randomUUID();
      const ts = nowIso(now);
      const amountFen = assertSafeNonZeroInt(input.amountFen, 'amountFen');
      const lineNo = input.lineNo ?? 1;
      db.run(
        `INSERT INTO ledger_entries (
          id, organization_id, store_id, account_type, source_type, source_id,
          entry_type, line_no, amount_fen, business_date, is_simulated, description, snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.organizationId,
          input.storeId,
          input.accountType,
          input.sourceType,
          input.sourceId,
          input.entryType,
          lineNo,
          amountFen,
          input.businessDate,
          input.isSimulated === false ? 0 : 1,
          input.description || '',
          JSON.stringify(input.snapshot || {}),
          ts,
        ]
      );
      return this.getEntryById(id);
    },

    getEntryById(id) {
      return mapLedgerEntry(db.get('SELECT * FROM ledger_entries WHERE id = ?', [id]));
    },

    listEntriesByStore(storeId, { businessDate = null } = {}) {
      if (businessDate) {
        return db
          .all(
            'SELECT * FROM ledger_entries WHERE store_id = ? AND business_date = ? ORDER BY created_at ASC, id ASC',
            [storeId, businessDate]
          )
          .map(mapLedgerEntry);
      }
      return db
        .all(
          'SELECT * FROM ledger_entries WHERE store_id = ? ORDER BY business_date ASC, created_at ASC, id ASC',
          [storeId]
        )
        .map(mapLedgerEntry);
    },

    listUnsettledEntriesByStore(storeId, upToBusinessDate) {
      return db
        .all(
          `SELECT le.*
             FROM ledger_entries le
             LEFT JOIN settlement_items si ON si.ledger_entry_id = le.id
            WHERE le.store_id = ?
              AND le.business_date <= ?
              AND si.id IS NULL
            ORDER BY le.business_date ASC, le.created_at ASC, le.id ASC`,
          [storeId, upToBusinessDate]
        )
        .map(mapLedgerEntry);
    },

    /**
     * 同事务创建结算批次与明细，并强制校验金额勾稽：
     * 1. net_fen = gross_fen - refund_fen - fee_fen
     * 2. 每条明细 amount_fen === 对应 ledger_entries.amount_fen（且同组织同门店）
     * 3. 批次 net_fen === SUM(settlement_items.amount_fen)
     */
    createSettlementBatchWithItems(input, now = new Date()) {
      const batchId = input.id || randomUUID();
      const ts = nowIso(now);
      const items = Array.isArray(input.items) ? input.items : [];
      const grossFen = assertNonNegSafeInt(input.grossFen ?? 0, 'grossFen');
      const refundFen = assertNonNegSafeInt(input.refundFen ?? 0, 'refundFen');
      const feeFen = assertNonNegSafeInt(input.feeFen ?? 0, 'feeFen');
      const netFen = assertSafeInt(input.netFen ?? 0, 'netFen');

      if (grossFen - refundFen - feeFen !== netFen) {
        const err = new RangeError(
          `结算批次净额勾稽失败：grossFen(${grossFen}) - refundFen(${refundFen}) - feeFen(${feeFen}) !== netFen(${netFen})`
        );
        err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
        throw err;
      }

      if ((grossFen > 0 || refundFen > 0 || feeFen > 0 || netFen !== 0) && items.length === 0) {
        const err = new RangeError('非零结算批次必须包含至少一条结算明细');
        err.code = 'ERR_SETTLEMENT_ITEMS_REQUIRED';
        throw err;
      }

      return withTransaction(db, tx => {
        let computedSum = 0;
        for (const item of items) {
          const itemAmountFen = assertSafeNonZeroInt(item.amountFen, 'item.amountFen');
          const itemOrgId = item.organizationId || input.organizationId;
          const itemStoreId = item.storeId || input.storeId;

          const ledgerRow = tx.get(
            'SELECT id, organization_id, store_id, amount_fen FROM ledger_entries WHERE id = ?',
            [item.ledgerEntryId]
          );
          if (ledgerRow) {
            if (ledgerRow.organization_id === itemOrgId && ledgerRow.store_id === itemStoreId) {
              if (ledgerRow.amount_fen !== itemAmountFen) {
                const err = new RangeError(
                  `结算明细金额(${itemAmountFen})与账本流水(${ledgerRow.id})金额(${ledgerRow.amount_fen})不一致`
                );
                err.code = 'ERR_SETTLEMENT_ITEM_AMOUNT_MISMATCH';
                throw err;
              }
            }
          }

          computedSum += itemAmountFen;
          if (!Number.isSafeInteger(computedSum)) {
            throw new RangeError('结算明细金额汇总超出安全整数范围');
          }
        }

        if (computedSum !== netFen) {
          const err = new RangeError(
            `结算批次净额(${netFen})与结算明细合计(${computedSum})不一致`
          );
          err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
          throw err;
        }

        tx.run(
          `INSERT INTO settlement_batches (
            id, organization_id, store_id, batch_no, settlement_date, period_start_date, period_end_date,
            gross_fen, refund_fen, fee_fen, net_fen, status, is_simulated,
            created_by_user_id, settled_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            batchId,
            input.organizationId,
            input.storeId,
            input.batchNo,
            input.settlementDate,
            input.periodStartDate,
            input.periodEndDate,
            grossFen,
            refundFen,
            feeFen,
            netFen,
            input.status || 'pending_payout',
            input.isSimulated === false ? 0 : 1,
            input.createdByUserId ?? null,
            input.settledAt ?? null,
            JSON.stringify(input.metadata || {}),
            ts,
            ts,
          ]
        );

        for (const item of items) {
          tx.run(
            `INSERT INTO settlement_items (
              id, settlement_batch_id, organization_id, store_id, ledger_entry_id, amount_fen, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              item.id || randomUUID(),
              batchId,
              item.organizationId || input.organizationId,
              item.storeId || input.storeId,
              item.ledgerEntryId,
              assertSafeNonZeroInt(item.amountFen, 'amountFen'),
              ts,
            ]
          );
        }

        const sumRow = tx.get(
          'SELECT COALESCE(SUM(amount_fen), 0) AS total FROM settlement_items WHERE settlement_batch_id = ?',
          [batchId]
        );
        if (Number(sumRow?.total ?? 0) !== netFen) {
          const err = new RangeError(
            `结算批次落库复核失败：明细合计(${sumRow?.total}) !== 批次净额(${netFen})`
          );
          err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
          throw err;
        }

        return fetchSettlementBatchOnHandle(tx, batchId);
      });
    },

    getSettlementBatchById(batchId) {
      return fetchSettlementBatchOnHandle(db, batchId);
    },

    /**
     * 账本遵循只追加记账原则，严禁普通删除；冲销必须通过 appendEntry 写入新红字冲销记录。
     */
    deleteEntry() {
      const err = new Error('账本流水采用只追加记账规则，禁止直接删除；如需冲销请追加新冲销流水记录');
      err.code = 'ERR_LEDGER_DELETE_FORBIDDEN';
      throw err;
    },
  };
}
