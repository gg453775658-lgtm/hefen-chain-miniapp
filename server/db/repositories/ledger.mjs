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

export const SETTLEMENT_REVERSAL_REASONS = Object.freeze([
  'RECONCILIATION_ERROR', 'OPERATION_ERROR', 'DUPLICATE_SIMULATION',
]);

function mapSettlementReversal(row) {
  return row ? {
    id: row.id,
    originalBatchId: row.original_batch_id,
    organizationId: row.organization_id,
    storeId: row.store_id,
    deltaFen: row.delta_fen,
    businessDate: row.business_date,
    actorUserId: row.actor_user_id,
    reasonCode: row.reason_code,
    isSimulated: row.is_simulated === 1,
    createdAt: row.created_at,
  } : null;
}

// A genuine pre-010 read-only snapshot has no reversal rows. If its migration ledger
// declares 010 or newer but the table is absent, it is not a zero-reversal snapshot.
export function listSettlementReversals(db, { organizationId = null } = {}) {
  const hasTable = db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='settlement_reversals'");
  if (!hasTable) {
    const version = db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      ? Number(db.get('SELECT COALESCE(MAX(version),0) AS v FROM schema_migrations')?.v ?? 0) : 0;
    if (version >= 10) {
      const err = new Error('已声明010冲正迁移但缺少冲正子账，拒绝静默按零冲正处理');
      err.code = 'ERR_SETTLEMENT_REVERSAL_SCHEMA_MISSING';
      throw err;
    }
    return [];
  }
  const rows = organizationId
    ? db.all('SELECT * FROM settlement_reversals WHERE organization_id=? ORDER BY business_date,created_at,id', [organizationId])
    : db.all('SELECT * FROM settlement_reversals ORDER BY business_date,created_at,id');
  return rows.map(mapSettlementReversal);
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
     * 同事务按“先草稿 → 挂齐明细勾稽 → 流转正式状态”状态机创建结算批次：
     * 1. net_fen = gross_fen - refund_fen - fee_fen
     * 2. 每条明细 amount_fen === 对应 ledger_entries.amount_fen（且同组织同门店）
     * 3. 正式批次至少包含 1 条结算明细，且批次 net_fen === SUM(settlement_items.amount_fen)
     */
    createSettlementBatchWithItems(input, now = new Date()) {
      const batchId = input.id || randomUUID();
      const ts = nowIso(now);
      const items = Array.isArray(input.items) ? input.items : [];
      const targetStatus = input.status || 'pending_payout';
      const grossFen = assertNonNegSafeInt(input.grossFen ?? 0, 'grossFen');
      const refundFen = assertNonNegSafeInt(input.refundFen ?? 0, 'refundFen');
      const feeFen = assertNonNegSafeInt(input.feeFen ?? 0, 'feeFen');
      const netFen = assertSafeInt(input.netFen ?? 0, 'netFen');

      if (!['draft', 'pending_payout', 'transferred', 'settled', 'carry_forward', 'void'].includes(targetStatus)) {
        throw new RangeError(`不支持的结算批次状态：${targetStatus}`);
      }

      if (grossFen - refundFen - feeFen !== netFen) {
        const err = new RangeError(
          `结算批次净额勾稽失败：grossFen(${grossFen}) - refundFen(${refundFen}) - feeFen(${feeFen}) !== netFen(${netFen})`
        );
        err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
        throw err;
      }

      const isFormalTarget = ['pending_payout', 'transferred', 'settled', 'carry_forward'].includes(targetStatus);
      if (isFormalTarget && items.length === 0) {
        const err = new RangeError('正式结算批次必须包含至少一条结算明细');
        err.code = 'ERR_SETTLEMENT_ITEMS_REQUIRED';
        throw err;
      }
      if (targetStatus === 'void' && items.length > 0) {
        const err = new RangeError('已归集明细的结算批次禁止直接作废（void）；正式批次冲正机制留待后续批次统一实现');
        err.code = 'ERR_SETTLEMENT_VOID_HAS_ITEMS';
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

        if (isFormalTarget && computedSum !== netFen) {
          const err = new RangeError(
            `结算批次净额(${netFen})与结算明细合计(${computedSum})不一致`
          );
          err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
          throw err;
        }

        // 1. 先以 draft 草稿落库（满足数据库状态机触发器约束）
        tx.run(
          `INSERT INTO settlement_batches (
            id, organization_id, store_id, batch_no, settlement_date, period_start_date, period_end_date,
            gross_fen, refund_fen, fee_fen, net_fen, status, is_simulated,
            created_by_user_id, settled_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, NULL, ?, ?, ?)`,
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
            input.isSimulated === false ? 0 : 1,
            input.createdByUserId ?? null,
            JSON.stringify(input.metadata || {}),
            ts,
            ts,
          ]
        );

        // 2. 写入结算明细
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

        // 3. 复核明细合计并按状态机推进至目标正式状态（由 DB 触发器兜底校验非空与勾稽）
        if (isFormalTarget) {
          const sumRow = tx.get(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_fen), 0) AS total FROM settlement_items WHERE settlement_batch_id = ?',
            [batchId]
          );
          if (Number(sumRow?.cnt ?? 0) === 0) {
            const err = new RangeError('正式结算批次落库复核失败：缺少结算明细');
            err.code = 'ERR_SETTLEMENT_ITEMS_REQUIRED';
            throw err;
          }
          if (Number(sumRow?.total ?? 0) !== netFen) {
            const err = new RangeError(
              `结算批次落库复核失败：明细合计(${sumRow?.total}) !== 批次净额(${netFen})`
            );
            err.code = 'ERR_SETTLEMENT_NET_MISMATCH';
            throw err;
          }
        }

        if (targetStatus === 'pending_payout' || targetStatus === 'carry_forward' || targetStatus === 'void') {
          tx.run(
            'UPDATE settlement_batches SET status = ?, settled_at = ?, updated_at = ? WHERE id = ?',
            [targetStatus, input.settledAt ?? null, ts, batchId]
          );
        } else if (targetStatus === 'transferred') {
          tx.run(
            "UPDATE settlement_batches SET status = 'pending_payout', updated_at = ? WHERE id = ?",
            [ts, batchId]
          );
          tx.run(
            "UPDATE settlement_batches SET status = 'transferred', settled_at = ?, updated_at = ? WHERE id = ?",
            [input.settledAt ?? null, ts, batchId]
          );
        } else if (targetStatus === 'settled') {
          tx.run(
            "UPDATE settlement_batches SET status = 'pending_payout', updated_at = ? WHERE id = ?",
            [ts, batchId]
          );
          tx.run(
            "UPDATE settlement_batches SET status = 'transferred', updated_at = ? WHERE id = ?",
            [ts, batchId]
          );
          tx.run(
            "UPDATE settlement_batches SET status = 'settled', settled_at = ?, updated_at = ? WHERE id = ?",
            [input.settledAt ?? ts, ts, batchId]
          );
        }

        return fetchSettlementBatchOnHandle(tx, batchId);
      });
    },

    getSettlementBatchById(batchId) {
      return fetchSettlementBatchOnHandle(db, batchId);
    },

    getSettlementReversalByBatchId(batchId) {
      return mapSettlementReversal(db.get('SELECT * FROM settlement_reversals WHERE original_batch_id=?', [batchId]));
    },

    createSettlementReversal(input, now = new Date()) {
      const id = randomUUID();
      const ts = nowIso(now);
      const deltaFen = assertSafeInt(input.deltaFen, '冲正金额');
      if (!SETTLEMENT_REVERSAL_REASONS.includes(input.reasonCode)) throw new RangeError('无效冲正原因码');
      db.run(
        `INSERT INTO settlement_reversals
          (id,organization_id,store_id,original_batch_id,delta_fen,business_date,actor_user_id,reason_code,is_simulated,created_at)
          VALUES (?,?,?,?,?,?,?,?,1,?)`,
        [id,input.organizationId,input.storeId,input.originalBatchId,deltaFen,input.businessDate,input.actorUserId,input.reasonCode,ts]
      );
      return mapSettlementReversal(db.get('SELECT * FROM settlement_reversals WHERE id=?',[id]));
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
