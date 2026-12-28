import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { catalog as defaultCatalog } from '../catalog.mjs';
import { bizDate, getStoreOps, safeSub, safeSum } from '../model.mjs';
import { inventoryView } from '../inventory.mjs';
import { supplyPayables, supplyView } from '../supply.mjs';
import { openDatabase } from './connection.mjs';
import { DEFAULT_ORG_ID, createCatalogRepository } from './repositories/catalog.mjs';
import { exportSqliteStateProjection } from './store-service.mjs';

export const STORAGE_BACKENDS = Object.freeze({
  JSON: 'json',
  SQLITE: 'sqlite',
});

export class RollbackGateError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RollbackGateError';
    this.code = 'ERR_JSON_ROLLBACK_FORBIDDEN';
    this.details = details;
  }
}

export function resolveStorageBackend(explicitBackend, env = process.env) {
  const raw =
    explicitBackend !== undefined && explicitBackend !== null && String(explicitBackend).trim() !== ''
      ? String(explicitBackend).trim().toLowerCase()
      : (
          (env?.STORAGE_BACKEND && String(env.STORAGE_BACKEND).trim()) ||
          (env?.XUNWEI_STORAGE_BACKEND && String(env.XUNWEI_STORAGE_BACKEND).trim()) ||
          STORAGE_BACKENDS.JSON
        ).toLowerCase();

  if (raw !== STORAGE_BACKENDS.JSON && raw !== STORAGE_BACKENDS.SQLITE) {
    throw new RangeError(`不支持的存储后端 STORAGE_BACKEND=${raw}（仅支持 json 或 sqlite）`);
  }
  return raw;
}

/**
 * 检查 SQLite 数据库是否已产生真实业务写入（回滚闸门）。
 * 接受已打开的数据库连接对象或文件路径字符串。
 */
export function inspectRollbackGate(dbOrPath, { orgId = DEFAULT_ORG_ID } = {}) {
  if (!dbOrPath) {
    return {
      exists: false,
      locked: false,
      rollbackAllowed: true,
      businessWriteCount: 0,
      lastBusinessWriteAt: null,
      lastBusinessWriteAction: null,
      reason: '未检测到 SQLite 数据库文件，允许使用 JSON 模式',
    };
  }

  let db = null;
  let shouldClose = false;
  if (typeof dbOrPath === 'string') {
    const absPath = dbOrPath === ':memory:' ? ':memory:' : resolve(dbOrPath);
    if (absPath !== ':memory:' && !existsSync(absPath)) {
      return {
        exists: false,
        locked: false,
        rollbackAllowed: true,
        businessWriteCount: 0,
        lastBusinessWriteAt: null,
        lastBusinessWriteAction: null,
        sqlitePath: absPath,
        reason: 'SQLite 数据库文件尚未创建，允许使用 JSON 模式',
      };
    }
    db = openDatabase({ path: absPath });
    shouldClose = true;
  } else {
    db = dbOrPath;
  }

  try {
    const hasOrgTable = db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'organizations'"
    ).length > 0;
    if (!hasOrgTable) {
      return {
        exists: true,
        locked: false,
        rollbackAllowed: true,
        businessWriteCount: 0,
        lastBusinessWriteAt: null,
        lastBusinessWriteAction: null,
        sqlitePath: db.path,
        reason: 'SQLite 尚未初始化业务表，允许回退 JSON',
      };
    }

    const catRepo = createCatalogRepository(db);
    const meta = catRepo.getOrganizationMetadata(orgId);
    const businessWriteCount = Number.isSafeInteger(meta.businessWriteCount) ? meta.businessWriteCount : 0;
    const locked = businessWriteCount > 0;
    return {
      exists: true,
      locked,
      rollbackAllowed: !locked,
      businessWriteCount,
      lastBusinessWriteAt: meta.lastBusinessWriteAt || null,
      lastBusinessWriteAction: meta.lastBusinessWriteAction || null,
      sqlitePath: db.path,
      reason: locked
        ? `SQLite 数据库（${db.path}）已产生 ${businessWriteCount} 次业务写入（最近一次：${meta.lastBusinessWriteAction || 'unknown'} @ ${meta.lastBusinessWriteAt || 'unknown'}），禁止回滚至 JSON 写入路径以防双写脑裂与丢单`
        : 'SQLite 尚未产生业务写入，允许安全回退至 JSON',
    };
  } finally {
    if (shouldClose && db) {
      db.close();
    }
  }
}

/**
 * JSON 模式启动闸门检查：若检测到关联 SQLite 库已产生业务写入，默认拒绝回退 JSON。
 * 仅在紧急人工演练显式设置 ALLOW_UNSAFE_JSON_ROLLBACK=1 时放行。
 */
export function assertJsonRollbackAllowed(sqlitePath, env = process.env, { orgId = DEFAULT_ORG_ID } = {}) {
  const gate = inspectRollbackGate(sqlitePath, { orgId });
  if (!gate.locked) return gate;
  const allowUnsafe = String(env?.ALLOW_UNSAFE_JSON_ROLLBACK || '').trim() === '1';
  if (allowUnsafe) {
    return { ...gate, bypassed: true };
  }
  throw new RollbackGateError(
    `${gate.reason}。如需继续服务请保持 STORAGE_BACKEND=sqlite；若确需紧急演练回滚，请先封存备份 SQLite 并显式设置 ALLOW_UNSAFE_JSON_ROLLBACK=1`,
    gate
  );
}

/**
 * 从统一状态结构（JSON state 或 SQLite 投影 state）抽取标准化对账摘要，
 * 供批次 C 双读校验与批次 D 导入后勾稽复用。
 */
export function summarizeDomainState(state, { catalog = defaultCatalog, now = new Date() } = {}) {
  const stores = catalog.stores || [];
  const orders = state.orders || [];
  const ledger = state.ledger || [];
  const batches = state.batches || [];
  const procurement = state.procurement || [];

  const ordersByStatus = {};
  for (const o of orders) {
    ordersByStatus[o.status] = (ordersByStatus[o.status] || 0) + 1;
  }

  const orderSummary = {
    count: orders.length,
    totalFen: safeSum(orders.map(o => o.totalFen), '订单总额汇总'),
    byStatus: ordersByStatus,
    byStore: Object.fromEntries(
      stores.map(s => {
        const list = orders.filter(o => o.storeId === s.id);
        return [s.id, { count: list.length, totalFen: safeSum(list.map(o => o.totalFen), '门店订单总额') }];
      })
    ),
  };

  const saleRows = ledger.filter(r => r.type === 'sale');
  const refundRows = ledger.filter(r => r.type === 'refund');
  const salesFen = safeSum(saleRows.map(r => r.amountFen), '账本收款汇总');
  const refundsFen = safeSum(refundRows.map(r => safeSub(0, r.amountFen, '账本退款金额')), '账本退款汇总');
  const ledgerSummary = {
    count: ledger.length,
    saleCount: saleRows.length,
    refundCount: refundRows.length,
    salesFen,
    refundsFen,
    netFen: safeSub(salesFen, refundsFen, '账本净额'),
  };

  const batchSummary = {
    count: batches.length,
    totalNetFen: safeSum(batches.map(b => b.netFen), '结算批次净额汇总'),
    allocatedEntryCount: safeSum(batches.map(b => (Array.isArray(b.entries) ? b.entries.length : 0)), '已归集流水数'),
  };

  const payables = supplyPayables(state, null, now, catalog);
  const procurementSummary = {
    count: procurement.length,
    totals: payables.totals,
    byStore: Object.fromEntries(payables.stores.map(r => [r.storeId, r])),
  };

  const inventorySummary = {};
  const walletSummary = {};
  const storeOpsSummary = {};
  for (const s of stores) {
    const inv = inventoryView(state, s.id, now, catalog);
    inventorySummary[s.id] = {
      riceGrams: inv.riceGrams,
      heldRiceGrams: inv.heldRiceGrams,
      availableRiceGrams: inv.availableRiceGrams,
      ingredients: Object.fromEntries(
        inv.ingredients.map(i => [
          i.ingredientId,
          { stockQty: i.stockQty, heldQty: i.heldQty, availableQty: i.availableQty },
        ])
      ),
      supplies: Object.fromEntries(inv.supplies.map(x => [x.productId, x.qty])),
      totalBatchCount: inv.totalBatchCount,
      expiringCount: inv.expiringCount,
    };

    const sv = supplyView(state, s.id, now, catalog);
    walletSummary[s.id] = {
      balanceFen: sv.wallet?.balanceFen ?? 0,
      entryCount: sv.wallet?.entries?.length ?? 0,
    };

    const ops = getStoreOps(state, s.id, catalog);
    storeOpsSummary[s.id] = {
      isOpen: ops.isOpen,
      soldOutProductIds: [...ops.soldOutProductIds].sort(),
    };
  }

  return {
    businessDate: bizDate(now),
    banner: {
      active: Boolean(state.banner?.active),
      title: state.banner?.title || '',
    },
    storeOps: storeOpsSummary,
    orders: orderSummary,
    ledger: ledgerSummary,
    batches: batchSummary,
    procurement: procurementSummary,
    inventory: inventorySummary,
    wallets: walletSummary,
  };
}

function collectDiffs(left, right, path = '', diffs = []) {
  if (left === right) return diffs;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    diffs.push({ path: path || '$', json: left, sqlite: right });
    return diffs;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      diffs.push({ path: path || '$', json: left, sqlite: right });
      return diffs;
    }
    for (let i = 0; i < left.length; i++) {
      collectDiffs(left[i], right[i], `${path}[${i}]`, diffs);
    }
    return diffs;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of [...keys].sort()) {
    const nextPath = path ? `${path}.${key}` : key;
    collectDiffs(left[key], right[key], nextPath, diffs);
  }
  return diffs;
}

/**
 * 双读校验核心函数：逐项比对 JSON 状态与 SQLite 服务（或只读数据库连接）当前状态，
 * 输出结构化勾稽结果 { matched, diffCount, checkedAt, businessDate, summary, diffs }。
 * 传入原始数据库连接时严格只读，不触发建表、迁移或种子写入。
 */
export function compareJsonAndSqlite(
  jsonState,
  sqliteServiceOrDb,
  { catalog = defaultCatalog, now = new Date(), orgId = DEFAULT_ORG_ID } = {}
) {
  const sqliteProjection = typeof sqliteServiceOrDb?.exportLegacyStateProjection === 'function'
    ? sqliteServiceOrDb.exportLegacyStateProjection(now)
    : exportSqliteStateProjection(sqliteServiceOrDb, { catalog, now, orgId });
  const jsonSummary = summarizeDomainState(jsonState, { catalog, now });
  const sqliteSummary = summarizeDomainState(sqliteProjection, { catalog, now });
  const diffs = collectDiffs(jsonSummary, sqliteSummary);

  return {
    matched: diffs.length === 0,
    diffCount: diffs.length,
    checkedAt: now.toISOString(),
    businessDate: bizDate(now),
    summary: {
      json: jsonSummary,
      sqlite: sqliteSummary,
    },
    diffs,
  };
}
