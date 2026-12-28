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

    createSettlementBatchWithItems(input, now = new Date()) {
      const batchId = input.id || randomUUID();
      const ts = nowIso(now);
      const items = Array.isArray(input.items) ? input.items : [];

      return withTransaction(db, tx => {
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
            assertSafeInt(input.grossFen ?? 0, 'grossFen'),
            assertSafeInt(input.refundFen ?? 0, 'refundFen'),
            assertSafeInt(input.feeFen ?? 0, 'feeFen'),
            assertSafeInt(input.netFen ?? 0, 'netFen'),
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
              assertSafeInt(item.amountFen, 'amountFen'),
              ts,
            ]
          );
        }

        return this.getSettlementBatchById(batchId);
      });
    },

    getSettlementBatchById(batchId) {
      const row = db.get('SELECT * FROM settlement_batches WHERE id = ?', [batchId]);
      if (!row) return null;
      const items = db
        .all('SELECT * FROM settlement_items WHERE settlement_batch_id = ? ORDER BY created_at ASC, id ASC', [batchId])
        .map(mapSettlementItem);
      return { ...mapSettlementBatch(row), items };
    },

    deleteEntry(entryId) {
      const res = db.run('DELETE FROM ledger_entries WHERE id = ?', [entryId]);
      return res.changes > 0;
    },
  };
}
