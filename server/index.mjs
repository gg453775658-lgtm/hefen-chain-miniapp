import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from './catalog.mjs';
import { validateDemoData } from './state-validate.mjs';
import { acquireExclusiveLock, deriveServerLockPath } from './locks.mjs';
import {
  Fault, requireThat, bizDate, storeById, seedState,
  createOrder, payOrder, refundOrder, changeStatus, settle,
  hqView, updateBanner,
  getStoreOps, setStoreBusinessStatus, setProductSoldOut,
} from './model.mjs';
import {
  supplyView, supplyPayables, placeSupplyOrder, supplyApproval,
  supplyPayment, supplyDispatch, supplyReceipt, supplyResolveDiscrepancy, supplyCancel,
} from './supply.mjs';
import {
  visibleCatalog, inventoryView, hqLowStockSummary,
  reserveRetail, consumeRetail, restoreRetail, canRestoreRetailOnRefund,
  migrateLegacyHolds, pendingExpired, expireTimedOutOrders, acceptProcurementStock,
} from './inventory.mjs';
import { buildReportsView, exportReportCsv } from './reports.mjs';
import {
  createAuth,
  extractToken,
  resolveTrustedClientIp,
  requiredPermissionForRoleGovernance,
  requiredPermissionForTargetUserGovernance,
} from './auth.mjs';
import {
  SCOPE_LEVELS,
  authorize,
  hasPermission,
  isFinanceControlledRole,
  isFinancialPermission,
  isPrivilegedRole,
  roleHasFinancialPermission,
} from './rbac.mjs';
import { readJsonPosIntent } from './pos-intent.mjs';
import { createWechatAuth } from './wechat-auth.mjs';
import { createAuditLogger, maskIdentifier, trustedSystemAuditReference } from './audit.mjs';
import {
  openDatabase,
  resolveDatabasePath,
  IdempotencyConflictError,
  createSqliteStoreService,
  STORAGE_BACKENDS,
  StorageConfigError,
  createInitialRecoveryEpoch,
  parseRecoveryEpochSeq,
  deriveStorageStatePath,
  readStorageManifest,
  writeStorageManifest,
  resolveStorageBackend,
  inspectRollbackGate,
  assertJsonRollbackAllowed,
  compareJsonAndSqlite,
} from './db/index.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultDb = resolve(root, '.data/demo.json');
const staticRoutes = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['web/index.html', 'text/html; charset=utf-8']],
  ['/store', ['web/store.html', 'text/html; charset=utf-8']],
  ['/store/', ['web/store.html', 'text/html; charset=utf-8']],
  ['/store.html', ['web/store.html', 'text/html; charset=utf-8']],
  ['/hq', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/hq/', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/hq.html', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/common.js', ['web/common.js', 'application/javascript; charset=utf-8']],
  ['/app.js', ['web/app.js', 'application/javascript; charset=utf-8']],
  ['/store.js', ['web/store.js', 'application/javascript; charset=utf-8']],
  ['/hq.js', ['web/hq.js', 'application/javascript; charset=utf-8']],
  ['/art/xunwei-final.png', ['miniprogram/art/xunwei-final.png', 'image/png']],
  ['/art/banner-bowl.png', ['miniprogram/art/banner-bowl.png', 'image/png']],
]);
const isLoopbackIP = x => x === '127.0.0.1' || x === '::1' || x === '::ffff:127.0.0.1';
const statusText = { 500: '演示服务发生错误' };

function load(db, now, catalog) {
  if (!db) return seedState(now, catalog);
  let raw;
  try { raw = readFileSync(db, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return seedState(now, catalog); throw error; }
  const state = validateDemoData(raw, { catalog });
  // 升级兼容：将旧版未含配方字段的待付款占用迁移为完整占用，无法满足配方库存时直接失效以便重下单。
  migrateLegacyHolds(state, now, catalog);
  return state;
}
function persist(db, state) {
  if (!db) return;
  mkdirSync(dirname(db), { recursive: true });
  const tmp = db + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, db);
}
function json(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data));
}
async function requestBody(req) {
  requireThat((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json', '请求必须为 JSON', 415);
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length; requireThat(size <= 32768, '请求过大', 413); chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Fault('请求 JSON 无效', 400); }
  requireThat(data !== null && typeof data === 'object' && !Array.isArray(data), '请求必须是 JSON 对象'); return data;
}
function extractIdempotencyKey(req, body) {
  const headerVal = req.headers['idempotency-key'];
  if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  if (body && typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim().length > 0) {
    return body.idempotencyKey.trim();
  }
  return null;
}
function readJsonAuditLines(filePath, { action = null, limit = 100 } = {}) {
  if (!filePath || !existsSync(filePath)) return [];
  try {
    const lines = readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    const parsed = [];
    for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i--) {
      try {
        const rec = JSON.parse(lines[i]);
        if (action && rec.action !== action) continue;
        parsed.push(rec);
      } catch { /* ignore malformed line */ }
    }
    return parsed;
  } catch {
    return [];
  }
}
function publicLogistics(order) {
  const { id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd, nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla } = order;
  return {
    id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd, nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla,
    items: order.items.map(({ productId, name, qty, unit }) => ({ productId, name, qty, unit })),
  };
}

export function createDemoServer({
  db = defaultDb,
  now = () => new Date(),
  env = process.env,
  storeAccounts,
  personalUsers,
  catalogPath,
  catalog,
  auditLogPath,
  compensationLogPath: explicitCompensationLogPath,
  compensationFsOps,
  lockPath,
  storageBackend,
  sqlitePath,
  seed = true,
  wechatFetch,
  allowWechatMockForTest = false,
} = {}) {
  if (lockPath !== undefined) {
    throw new Error('禁止自定义服务锁路径（lockPath），服务锁路径固定由数据文件路径推导');
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'SERVER_LOCK_PATH') && env.SERVER_LOCK_PATH !== undefined) {
    throw new Error('禁止通过环境变量 SERVER_LOCK_PATH 自定义服务锁路径，服务锁路径固定由数据文件路径推导');
  }
  if (db !== null && (typeof db !== 'string' || db.trim() === '')) {
    throw new Error('数据文件路径 db 无效');
  }

  const resolvedBackend = resolveStorageBackend(storageBackend, env);
  const resolvedDbPath = typeof db === 'string' ? resolve(db) : null;

  let configuredSqlitePath = null;
  if (sqlitePath !== undefined && sqlitePath !== null && String(sqlitePath).trim() !== '') {
    const trimmed = String(sqlitePath).trim();
    configuredSqlitePath = trimmed === ':memory:' ? ':memory:' : resolve(trimmed);
  } else if ((env?.XUNWEI_DB_PATH && env.XUNWEI_DB_PATH.trim()) || (env?.SQLITE_DB_PATH && env.SQLITE_DB_PATH.trim())) {
    configuredSqlitePath = resolveDatabasePath(undefined, env);
  }

  if (resolvedBackend === STORAGE_BACKENDS.JSON && configuredSqlitePath === ':memory:') {
    throw new StorageConfigError(
      'JSON 模式下禁止配置 sqlitePath=:memory:（存储配置不一致），默认拒绝启动',
      { backend: resolvedBackend, sqlitePath: configuredSqlitePath }
    );
  }

  let resolvedSqlitePath = resolvedBackend === STORAGE_BACKENDS.SQLITE
    ? (configuredSqlitePath ?? (resolvedDbPath === null ? ':memory:' : resolve(dirname(resolvedDbPath), 'xunwei.sqlite')))
    : configuredSqlitePath;

  // 统一业务排他锁：先按锁路径字典序独占获取所有涉及目录的 server.lock，
  // 取锁后再读取持久化切流状态清单并校验配置一致性与回滚闸门（彻底消除锁前竞态窗口）。
  const lockHandles = new Map();
  let sqliteDb = null;
  let sqliteService = null;

  function cleanupResources() {
    process.off('exit', cleanupResources);
    if (sqliteDb) {
      try { sqliteDb.close(); } catch { /* ignore */ }
      sqliteDb = null;
    }
    for (const handle of [...lockHandles.values()].reverse()) {
      handle.release();
    }
    lockHandles.clear();
  }

  function acquireDirLock(targetFilePath) {
    if (!targetFilePath || targetFilePath === ':memory:') return null;
    const lockFilePath = deriveServerLockPath(targetFilePath);
    if (lockHandles.has(lockFilePath)) return lockHandles.get(lockFilePath);
    const handle = acquireExclusiveLock(lockFilePath, {
      owner: 'server',
      meta: { dbPath: targetFilePath, backend: resolvedBackend },
      now,
      timeoutMs: 0,
      onConflictMessage: existing => (
        existing.owner === 'restore'
          ? `检测到数据恢复任务正在执行（锁文件 ${lockFilePath}，PID=${existing.pid}），拒绝启动服务，请等待恢复完成后再启动！`
          : `检测到同一数据文件已有存活服务实例在运行（锁文件 ${lockFilePath}，PID=${existing.pid}），拒绝重复启动！`
      ),
    });
    lockHandles.set(lockFilePath, handle);
    return handle;
  }

  const initialLockTargets = new Map();
  if (resolvedDbPath) {
    initialLockTargets.set(deriveServerLockPath(resolvedDbPath), resolvedDbPath);
  }
  if (resolvedSqlitePath && resolvedSqlitePath !== ':memory:') {
    const sqLock = deriveServerLockPath(resolvedSqlitePath);
    if (!initialLockTargets.has(sqLock)) {
      initialLockTargets.set(sqLock, resolvedSqlitePath);
    }
  }
  try {
    for (const lockFilePath of [...initialLockTargets.keys()].sort()) {
      acquireDirLock(initialLockTargets.get(lockFilePath));
    }
  } catch (err) {
    cleanupResources();
    throw err;
  }

  if (lockHandles.size > 0) {
    process.on('exit', cleanupResources);
  }

  let activeCatalog;
  let stores;
  let products;
  let state = null;
  let auth;
  let wechatAuth;
  let audit;
  let storageId = null;
  let manifestTargets = [];
  let storageManifestState = null;

  function persistStorageManifest(patch = {}) {
    if (manifestTargets.length === 0 || !storageManifestState) return;
    const nextWriteCount = Number.isSafeInteger(patch.businessWriteCount)
      ? Math.max(storageManifestState.businessWriteCount, patch.businessWriteCount)
      : storageManifestState.businessWriteCount;
    storageManifestState = {
      ...storageManifestState,
      ...patch,
      businessWriteCount: nextWriteCount,
      cutoverLocked: Boolean(storageManifestState.cutoverLocked || patch.cutoverLocked || nextWriteCount > 0),
      updatedAt: patch.updatedAt || now().toISOString(),
    };
    for (const target of manifestTargets) {
      writeStorageManifest(target, storageManifestState);
    }
  }

  try {
    // 1) 在持有统一排他锁的前提下，读取 JSON/SQLite 目录的持久化存储身份与切流状态清单
    const dbManifestPath = resolvedDbPath ? deriveStorageStatePath(resolvedDbPath) : null;
    const dbManifest = dbManifestPath ? readStorageManifest(dbManifestPath) : null;
    if (dbManifest?.sqlitePath) {
      acquireDirLock(dbManifest.sqlitePath);
    }

    const sqliteManifestPath = resolvedSqlitePath && resolvedSqlitePath !== ':memory:'
      ? deriveStorageStatePath(resolvedSqlitePath)
      : null;
    const sqliteManifest = sqliteManifestPath && sqliteManifestPath !== dbManifestPath
      ? readStorageManifest(sqliteManifestPath)
      : null;
    if (sqliteManifest?.jsonPath) {
      acquireDirLock(sqliteManifest.jsonPath);
    }
    if (sqliteManifest?.sqlitePath) {
      acquireDirLock(sqliteManifest.sqlitePath);
    }

    const boundSqliteManifestPath = dbManifest?.sqlitePath
      ? deriveStorageStatePath(dbManifest.sqlitePath)
      : null;
    const boundSqliteManifest = boundSqliteManifestPath &&
      boundSqliteManifestPath !== dbManifestPath &&
      boundSqliteManifestPath !== sqliteManifestPath
      ? readStorageManifest(boundSqliteManifestPath)
      : null;

    // 2) 配置一致性校验（任何路径/存储身份不一致一律默认拒绝，防止异路径绕过回滚闸门或脑裂）
    if (dbManifest) {
      if (dbManifest.jsonPath !== null && resolvedDbPath !== dbManifest.jsonPath) {
        throw new StorageConfigError(
          `数据目录已绑定 JSON 路径 ${dbManifest.jsonPath}，与当前配置 ${resolvedDbPath ?? '<none>'} 不一致，默认拒绝启动`,
          { expectedJsonPath: dbManifest.jsonPath, actualJsonPath: resolvedDbPath, storageId: dbManifest.storageId }
        );
      }
      if (dbManifest.sqlitePath !== null) {
        if (resolvedBackend === STORAGE_BACKENDS.SQLITE && resolvedSqlitePath !== dbManifest.sqlitePath) {
          throw new StorageConfigError(
            `数据目录已绑定 SQLite 路径 ${dbManifest.sqlitePath}，与当前配置 ${resolvedSqlitePath ?? '<none>'} 不一致，默认拒绝启动`,
            { expectedSqlitePath: dbManifest.sqlitePath, actualSqlitePath: resolvedSqlitePath, storageId: dbManifest.storageId }
          );
        }
        if (resolvedBackend === STORAGE_BACKENDS.JSON && configuredSqlitePath && configuredSqlitePath !== dbManifest.sqlitePath) {
          throw new StorageConfigError(
            `数据目录已绑定 SQLite 路径 ${dbManifest.sqlitePath}，与当前配置 ${configuredSqlitePath} 不一致，默认拒绝启动`,
            { expectedSqlitePath: dbManifest.sqlitePath, actualSqlitePath: configuredSqlitePath, storageId: dbManifest.storageId }
          );
        }
      }
    }

    if (sqliteManifest) {
      if (sqliteManifest.sqlitePath !== null && resolvedSqlitePath && resolvedSqlitePath !== ':memory:' && sqliteManifest.sqlitePath !== resolvedSqlitePath) {
        throw new StorageConfigError(
          `SQLite 目录已绑定数据库路径 ${sqliteManifest.sqlitePath}，与当前配置 ${resolvedSqlitePath} 不一致，默认拒绝启动`,
          { expectedSqlitePath: sqliteManifest.sqlitePath, actualSqlitePath: resolvedSqlitePath, storageId: sqliteManifest.storageId }
        );
      }
      if (sqliteManifest.jsonPath !== null && resolvedDbPath !== sqliteManifest.jsonPath) {
        throw new StorageConfigError(
          `SQLite 目录已绑定 JSON 数据路径 ${sqliteManifest.jsonPath}，与当前配置 ${resolvedDbPath ?? '<none>'} 不一致，默认拒绝启动`,
          { expectedJsonPath: sqliteManifest.jsonPath, actualJsonPath: resolvedDbPath, storageId: sqliteManifest.storageId }
        );
      }
      if (dbManifest && dbManifest.storageId !== sqliteManifest.storageId) {
        throw new StorageConfigError(
          `JSON 目录与 SQLite 目录存储身份 storageId 不一致（${dbManifest.storageId} !== ${sqliteManifest.storageId}），默认拒绝启动`,
          { jsonStorageId: dbManifest.storageId, sqliteStorageId: sqliteManifest.storageId }
        );
      }
    }

    if (boundSqliteManifest && dbManifest && boundSqliteManifest.storageId !== dbManifest.storageId) {
      throw new StorageConfigError(
        `数据目录与已绑定 SQLite 目录的 storageId 不一致（${dbManifest.storageId} !== ${boundSqliteManifest.storageId}），默认拒绝启动`,
        { jsonStorageId: dbManifest.storageId, sqliteStorageId: boundSqliteManifest.storageId }
      );
    }

    // JSON 模式下自动关联清单绑定的 SQLite 路径或同目录默认 xunwei.sqlite，并防止通过异路径空库绕过同目录已写入库
    const siblingSqlite = resolvedDbPath ? resolve(dirname(resolvedDbPath), 'xunwei.sqlite') : null;
    if (resolvedBackend === STORAGE_BACKENDS.JSON) {
      if (!resolvedSqlitePath && dbManifest?.sqlitePath) {
        resolvedSqlitePath = dbManifest.sqlitePath;
      } else if (!resolvedSqlitePath && siblingSqlite && existsSync(siblingSqlite)) {
        resolvedSqlitePath = siblingSqlite;
      }
    }

    if (siblingSqlite && resolvedSqlitePath && resolvedSqlitePath !== ':memory:' && siblingSqlite !== resolvedSqlitePath && existsSync(siblingSqlite)) {
      const siblingGate = inspectRollbackGate(siblingSqlite);
      const knownStorageId = dbManifest?.storageId || sqliteManifest?.storageId || null;
      if (
        siblingGate.locked ||
        (siblingGate.boundJsonPath && siblingGate.boundJsonPath === resolvedDbPath) ||
        (knownStorageId && siblingGate.storageId && siblingGate.storageId !== knownStorageId)
      ) {
        throw new StorageConfigError(
          `同目录已存在关联或已写入的 SQLite 数据库 ${siblingSqlite}，与当前配置路径 ${resolvedSqlitePath} 不一致，默认拒绝启动`,
          { siblingSqlitePath: siblingSqlite, configuredSqlitePath: resolvedSqlitePath }
        );
      }
    }

    // 3) 检查目标 SQLite 元数据与清单一致性
    const sqliteGate = resolvedSqlitePath && resolvedSqlitePath !== ':memory:'
      ? inspectRollbackGate(resolvedSqlitePath)
      : null;

    if (sqliteGate && sqliteGate.exists) {
      const dbStorageId = sqliteGate.sqliteStorageId ?? sqliteGate.storageId;
      if (dbStorageId) {
        if (dbManifest && dbManifest.storageId !== dbStorageId) {
          throw new StorageConfigError(
            `SQLite 数据库存储身份 storageId（${dbStorageId}）与 JSON 目录状态（${dbManifest.storageId}）不一致，默认拒绝启动`,
            { dbStorageId, manifestStorageId: dbManifest.storageId }
          );
        }
        if (sqliteManifest && sqliteManifest.storageId !== dbStorageId) {
          throw new StorageConfigError(
            `SQLite 数据库存储身份 storageId（${dbStorageId}）与目录状态（${sqliteManifest.storageId}）不一致，默认拒绝启动`,
            { dbStorageId, manifestStorageId: sqliteManifest.storageId }
          );
        }
      }
      if (sqliteGate.boundJsonPath !== null && resolvedDbPath !== sqliteGate.boundJsonPath) {
        throw new StorageConfigError(
          `SQLite 数据库已绑定 JSON 数据路径 ${sqliteGate.boundJsonPath}，与当前配置 ${resolvedDbPath ?? '<none>'} 不一致，默认拒绝启动`,
          { expectedJsonPath: sqliteGate.boundJsonPath, actualJsonPath: resolvedDbPath }
        );
      }
      if (sqliteGate.boundSqlitePath !== null && resolvedSqlitePath !== sqliteGate.boundSqlitePath) {
        throw new StorageConfigError(
          `SQLite 数据库已绑定路径 ${sqliteGate.boundSqlitePath}，与当前路径 ${resolvedSqlitePath} 不一致，默认拒绝启动`,
          { expectedSqlitePath: sqliteGate.boundSqlitePath, actualSqlitePath: resolvedSqlitePath }
        );
      }
    }

    const manifests = [dbManifest, sqliteManifest, boundSqliteManifest].filter(Boolean);
    const manifestStorageId = manifests[0]?.storageId || null;
    const manifestBusinessWriteCount = manifests.reduce((max, m) => Math.max(max, m.businessWriteCount || 0), 0);
    const manifestCutoverLocked = manifests.some(m => m.cutoverLocked) || manifestBusinessWriteCount > 0;
    const manifestSchemaVersion = manifests.reduce((max, m) => Math.max(max, m.schemaVersion || 0), 0);
    const nonNullManifestEpochs = [...new Set(manifests.map(m => m.recoveryEpoch).filter(Boolean))];
    if (resolvedBackend === STORAGE_BACKENDS.JSON && (manifestCutoverLocked || sqliteGate?.locked)) {
      assertJsonRollbackAllowed(resolvedSqlitePath, env, {
        precomputedGate: {
          exists: Boolean(sqliteGate?.exists),
          locked: true,
          rollbackAllowed: false,
          storageId: manifestStorageId || sqliteGate?.sqliteStorageId || sqliteGate?.storageId || null,
          boundJsonPath: resolvedDbPath,
          boundSqlitePath: resolvedSqlitePath,
          businessWriteCount: Math.max(manifestBusinessWriteCount, sqliteGate?.businessWriteCount || 0),
          lastBusinessWriteAt: manifests.find(m => m.lastBusinessWriteAt)?.lastBusinessWriteAt || sqliteGate?.lastBusinessWriteAt || null,
          lastBusinessWriteAction: manifests.find(m => m.lastBusinessWriteAction)?.lastBusinessWriteAction || sqliteGate?.lastBusinessWriteAction || null,
          sqlitePath: resolvedSqlitePath,
          reason: sqliteGate?.locked
            ? sqliteGate.reason
            : `持久化存储状态（storageId=${manifestStorageId || 'unknown'}）已锁定正式切流保护，禁止回滚至 JSON 写入路径以防双写脑裂与丢单`,
        },
      });
    }
    if (nonNullManifestEpochs.length > 1) {
      throw new StorageConfigError(
        `检测到双目录持久化切流清单恢复世代（recoveryEpoch）发生分叉（${nonNullManifestEpochs.join(' !== ')}），疑似历史恢复或危险重导中途失败；拒绝启动，请重新执行带 --sync-manifest 的授权恢复以收口一致`,
        {
          reason: 'manifest_recovery_epoch_diverged',
          sqlitePath: resolvedSqlitePath,
          storageId: manifestStorageId,
          manifestRecoveryEpochs: manifests.map(m => ({ path: m.manifestPath, recoveryEpoch: m.recoveryEpoch })),
        },
        'ERR_SQLITE_STATE_REGRESSION'
      );
    }
    if (
      manifestCutoverLocked &&
      manifests.length > 1 &&
      nonNullManifestEpochs.length === 1 &&
      manifests.some(m => !m.recoveryEpoch)
    ) {
      throw new StorageConfigError(
        `检测到双目录持久化切流清单恢复世代（recoveryEpoch）部分缺失/滞后（部分清单为 ${nonNullManifestEpochs[0]}，另一目录清单未记录世代），疑似历史恢复或危险重导中途失败；拒绝启动，请重新执行带 --sync-manifest 的授权恢复`,
        {
          reason: 'manifest_recovery_epoch_diverged',
          sqlitePath: resolvedSqlitePath,
          storageId: manifestStorageId,
          manifestRecoveryEpochs: manifests.map(m => ({ path: m.manifestPath, recoveryEpoch: m.recoveryEpoch })),
        },
        'ERR_SQLITE_STATE_REGRESSION'
      );
    }
    const manifestRecoveryEpoch = nonNullManifestEpochs[0] || null;
    const manifestRecoveryEpochSeq = manifests.reduce(
      (max, m) => Math.max(max, m.recoveryEpochSeq || 0, parseRecoveryEpochSeq(m.recoveryEpoch)),
      0
    );
    const authoritativeManifest = [...manifests]
      .filter(m => (m.businessWriteCount || 0) > 0 || m.cutoverLocked)
      .sort((a, b) => (b.businessWriteCount - a.businessWriteCount) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0] || null;

    // 3.5) 已切流 SQLite 数据库完整性防护：文件缺失、空库替换、恢复世代不一致或旧版本恢复一律拒绝正常启动，严禁自动初始化空库或清零业务写入计数
    if (resolvedBackend === STORAGE_BACKENDS.SQLITE && resolvedSqlitePath && resolvedSqlitePath !== ':memory:') {
      if (manifestCutoverLocked) {
        if (!sqliteGate || !sqliteGate.exists) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库文件缺失（期望路径：${resolvedSqlitePath}，已记录业务写入 ${manifestBusinessWriteCount} 次，storageId=${manifestStorageId}），拒绝启动并禁止自动初始化空库；请先从完整备份恢复数据库`,
            {
              sqlitePath: resolvedSqlitePath,
              storageId: manifestStorageId,
              expectedBusinessWriteCount: manifestBusinessWriteCount,
            },
            'ERR_SQLITE_DB_MISSING'
          );
        }
        if (sqliteGate.emptyFile || !sqliteGate.hasOrgTable || !sqliteGate.hasOrgRow) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库被替换为空文件或未初始化空库（路径：${resolvedSqlitePath}，已记录业务写入 ${manifestBusinessWriteCount} 次，storageId=${manifestStorageId}），拒绝启动并禁止自动初始化空库`,
            {
              sqlitePath: resolvedSqlitePath,
              storageId: manifestStorageId,
              expectedBusinessWriteCount: manifestBusinessWriteCount,
              emptyFile: Boolean(sqliteGate.emptyFile),
              hasOrgTable: Boolean(sqliteGate.hasOrgTable),
              hasOrgRow: Boolean(sqliteGate.hasOrgRow),
            },
            'ERR_SQLITE_DB_EMPTY_REPLACEMENT'
          );
        }
        if (!sqliteGate.sqliteStorageId || (manifestStorageId && sqliteGate.sqliteStorageId !== manifestStorageId)) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库存储身份缺失或不匹配（期望：${manifestStorageId || '<none>'}，实际：${sqliteGate.sqliteStorageId || '<none>'}），疑似空库或异库替换，拒绝启动`,
            {
              sqlitePath: resolvedSqlitePath,
              expectedStorageId: manifestStorageId,
              actualStorageId: sqliteGate.sqliteStorageId,
            },
            'ERR_STORAGE_CONFIG_MISMATCH'
          );
        }
        if (
          (authoritativeManifest?.jsonPath && sqliteGate.boundJsonPath !== authoritativeManifest.jsonPath) ||
          (authoritativeManifest?.sqlitePath && sqliteGate.boundSqlitePath !== authoritativeManifest.sqlitePath)
        ) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库内部绑定路径缺失或不匹配，疑似空库替换，拒绝启动`,
            {
              sqlitePath: resolvedSqlitePath,
              expectedJsonPath: authoritativeManifest?.jsonPath ?? null,
              actualJsonPath: sqliteGate.boundJsonPath,
              expectedSqlitePath: authoritativeManifest?.sqlitePath ?? null,
              actualSqlitePath: sqliteGate.boundSqlitePath,
            },
            'ERR_STORAGE_CONFIG_MISMATCH'
          );
        }
        // 持续数据世代（recoveryEpoch）校验：独立于 businessWriteCount，
        // 旧世代副本无论写入计数高于、等于还是低于当前清单，均不得直接接受！
        const actualRecoveryEpoch = sqliteGate.sqliteRecoveryEpoch || null;
        if (manifestRecoveryEpoch !== null && actualRecoveryEpoch !== manifestRecoveryEpoch) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库恢复世代（recoveryEpoch）与持久化切流清单不一致（期望：${manifestRecoveryEpoch}，数据库实际：${actualRecoveryEpoch || '<none>'}），疑似替换了旧数据历史副本或未完成授权恢复同步；拒绝启动`,
            {
              reason: 'recovery_epoch_mismatch',
              sqlitePath: resolvedSqlitePath,
              storageId: manifestStorageId,
              expectedRecoveryEpoch: manifestRecoveryEpoch,
              actualRecoveryEpoch,
              expectedBusinessWriteCount: manifestBusinessWriteCount,
              actualBusinessWriteCount: sqliteGate.sqliteBusinessWriteCount,
            },
            'ERR_SQLITE_STATE_REGRESSION'
          );
        }
        if (manifestRecoveryEpoch === null && actualRecoveryEpoch !== null) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库已进入新恢复世代（${actualRecoveryEpoch}），但持久化切流清单尚未同步该世代（缺少 --sync-manifest 授权同步），拒绝启动`,
            {
              reason: 'recovery_epoch_mismatch',
              sqlitePath: resolvedSqlitePath,
              storageId: manifestStorageId,
              expectedRecoveryEpoch: null,
              actualRecoveryEpoch,
            },
            'ERR_SQLITE_STATE_REGRESSION'
          );
        }
        if (manifestBusinessWriteCount > 0) {
          if (sqliteGate.sqliteBusinessWriteCount === 0 || sqliteGate.sqliteBusinessWriteCount < manifestBusinessWriteCount) {
            throw new StorageConfigError(
              `检测到已切流 SQLite 数据库业务写入计数异常回退（期望 >= ${manifestBusinessWriteCount}，数据库实际：${sqliteGate.sqliteBusinessWriteCount}，疑似空库替换或旧版本恢复），拒绝启动并保留原切流计数`,
              {
                sqlitePath: resolvedSqlitePath,
                storageId: manifestStorageId,
                expectedBusinessWriteCount: manifestBusinessWriteCount,
                actualBusinessWriteCount: sqliteGate.sqliteBusinessWriteCount,
              },
              'ERR_SQLITE_STATE_REGRESSION'
            );
          }
        } else if (sqliteGate.sqliteBusinessWriteCount === 0) {
          const expectedRecoveryId = authoritativeManifest?.lastRecovery?.recoveryId || null;
          const actualRecoveryId = sqliteGate.sqliteLastRecovery?.recoveryId || null;
          const authorizedZeroWriteRecovery = Boolean(
            expectedRecoveryId &&
            actualRecoveryId &&
            expectedRecoveryId === actualRecoveryId &&
            sqliteGate.sqliteCutoverLocked
          );
          if (!authorizedZeroWriteRecovery) {
            throw new StorageConfigError(
              `检测到已切流 SQLite 数据库业务写入计数为 0 且缺少匹配的合法恢复记录（疑似空库替换或未同步恢复），拒绝启动并保留切流保护`,
              {
                sqlitePath: resolvedSqlitePath,
                storageId: manifestStorageId,
                expectedRecoveryId,
                actualRecoveryId,
              },
              'ERR_SQLITE_STATE_REGRESSION'
            );
          }
        }
        if (sqliteGate.sqliteBusinessWriteCount === manifestBusinessWriteCount && manifestBusinessWriteCount > 0) {
          const idMismatch = Boolean(
            authoritativeManifest?.lastBusinessWriteId &&
            sqliteGate.sqliteLastBusinessWriteId !== authoritativeManifest.lastBusinessWriteId
          );
          const timeMismatch = Boolean(
            authoritativeManifest?.lastBusinessWriteAt &&
            sqliteGate.sqliteLastBusinessWriteAt !== authoritativeManifest.lastBusinessWriteAt
          );
          if (idMismatch || timeMismatch) {
            throw new StorageConfigError(
              `检测到已切流 SQLite 数据库最近写入指纹与持久化切流清单不一致（疑似旧版本或分叉备份恢复），拒绝启动`,
              {
                sqlitePath: resolvedSqlitePath,
                storageId: manifestStorageId,
                expectedBusinessWriteCount: manifestBusinessWriteCount,
                expectedLastBusinessWriteId: authoritativeManifest?.lastBusinessWriteId ?? null,
                actualLastBusinessWriteId: sqliteGate.sqliteLastBusinessWriteId,
                expectedLastBusinessWriteAt: authoritativeManifest?.lastBusinessWriteAt ?? null,
                actualLastBusinessWriteAt: sqliteGate.sqliteLastBusinessWriteAt,
              },
              'ERR_SQLITE_STATE_REGRESSION'
            );
          }
        }
        if (manifestSchemaVersion > 0 && sqliteGate.sqliteSchemaVersion < manifestSchemaVersion) {
          throw new StorageConfigError(
            `检测到已切流 SQLite 数据库迁移版本回退（期望 >= ${manifestSchemaVersion}，数据库实际：${sqliteGate.sqliteSchemaVersion}，疑似旧版本恢复），拒绝启动`,
            {
              sqlitePath: resolvedSqlitePath,
              storageId: manifestStorageId,
              expectedSchemaVersion: manifestSchemaVersion,
              actualSchemaVersion: sqliteGate.sqliteSchemaVersion,
            },
            'ERR_SQLITE_SCHEMA_REGRESSION'
          );
        }
      } else if (
        sqliteGate?.exists &&
        sqliteGate.emptyFile &&
        manifests.some(m => m.activeBackend === STORAGE_BACKENDS.SQLITE && m.sqlitePath === resolvedSqlitePath)
      ) {
        throw new StorageConfigError(
          `检测到已绑定 SQLite 数据库文件被替换为空文件（0 字节，路径：${resolvedSqlitePath}），拒绝启动并禁止自动初始化空库`,
          { sqlitePath: resolvedSqlitePath, storageId: manifestStorageId },
          'ERR_SQLITE_DB_EMPTY_REPLACEMENT'
        );
      } else if (
        manifestRecoveryEpoch !== null &&
        sqliteGate?.exists &&
        !sqliteGate.emptyFile &&
        sqliteGate.hasOrgTable &&
        sqliteGate.hasOrgRow &&
        (sqliteGate.sqliteRecoveryEpoch || null) !== manifestRecoveryEpoch
      ) {
        throw new StorageConfigError(
          `检测到 SQLite 数据库恢复世代（recoveryEpoch）与持久化清单不一致（期望：${manifestRecoveryEpoch}，数据库实际：${sqliteGate.sqliteRecoveryEpoch || '<none>'}），疑似替换为旧世代或未同步恢复副本，拒绝启动`,
          {
            reason: 'recovery_epoch_mismatch',
            sqlitePath: resolvedSqlitePath,
            storageId: manifestStorageId,
            expectedRecoveryEpoch: manifestRecoveryEpoch,
            actualRecoveryEpoch: sqliteGate.sqliteRecoveryEpoch || null,
          },
          'ERR_SQLITE_STATE_REGRESSION'
        );
      }
    }

    storageId = manifestStorageId || sqliteGate?.sqliteStorageId || sqliteGate?.storageId || randomUUID();
    const sqliteRawWrites = sqliteGate?.exists ? (sqliteGate.sqliteBusinessWriteCount || 0) : 0;
    const sqliteAheadOrEqual = Boolean(sqliteGate?.exists && sqliteRawWrites >= manifestBusinessWriteCount && sqliteRawWrites > 0);
    const mergedBusinessWriteCount = Math.max(
      sqliteGate?.businessWriteCount || 0,
      sqliteRawWrites,
      manifestBusinessWriteCount
    );
    const mergedCutoverLocked = Boolean(
      sqliteGate?.locked ||
      manifestCutoverLocked ||
      mergedBusinessWriteCount > 0
    );
    const mergedLastWriteAt =
      (sqliteAheadOrEqual ? sqliteGate.sqliteLastBusinessWriteAt : null) ||
      authoritativeManifest?.lastBusinessWriteAt ||
      sqliteGate?.lastBusinessWriteAt ||
      null;
    const mergedLastWriteAction =
      (sqliteAheadOrEqual ? sqliteGate.sqliteLastBusinessWriteAction : null) ||
      authoritativeManifest?.lastBusinessWriteAction ||
      sqliteGate?.lastBusinessWriteAction ||
      null;
    const mergedLastWriteId =
      (sqliteAheadOrEqual ? sqliteGate.sqliteLastBusinessWriteId : null) ||
      authoritativeManifest?.lastBusinessWriteId ||
      sqliteGate?.lastBusinessWriteId ||
      null;
    const mergedSchemaVersion = Math.max(
      sqliteGate?.sqliteSchemaVersion || 0,
      manifestSchemaVersion
    ) || null;
    const mergedRecoveryEpoch =
      manifestRecoveryEpoch ||
      sqliteGate?.sqliteRecoveryEpoch ||
      (resolvedBackend === STORAGE_BACKENDS.SQLITE && (!sqliteGate || !sqliteGate.exists || !sqliteGate.hasOrgRow)
        ? createInitialRecoveryEpoch()
        : null);
    const mergedRecoveryEpochSeq = mergedRecoveryEpoch
      ? Math.max(
          manifestRecoveryEpochSeq,
          sqliteGate?.sqliteRecoveryEpochSeq || 0,
          parseRecoveryEpochSeq(mergedRecoveryEpoch)
        )
      : 0;

    // 4) 持锁状态下执行 JSON 回滚闸门判定：SQLite 已产生业务写入后，无论同路径还是异路径，默认拒绝回退至 JSON
    if (resolvedBackend === STORAGE_BACKENDS.JSON && mergedCutoverLocked) {
      assertJsonRollbackAllowed(resolvedSqlitePath, env, {
        precomputedGate: {
          exists: Boolean(sqliteGate?.exists),
          locked: true,
          rollbackAllowed: false,
          storageId,
          boundJsonPath: resolvedDbPath,
          boundSqlitePath: resolvedSqlitePath,
          businessWriteCount: mergedBusinessWriteCount,
          lastBusinessWriteAt: mergedLastWriteAt,
          lastBusinessWriteAction: mergedLastWriteAction,
          sqlitePath: resolvedSqlitePath,
          reason: sqliteGate?.locked
            ? sqliteGate.reason
            : `持久化存储状态（storageId=${storageId}）已锁定 SQLite 业务写入（共 ${mergedBusinessWriteCount} 次，目标库：${resolvedSqlitePath || 'unknown'}），禁止回滚至 JSON 写入路径以防双写脑裂与丢单`,
        },
      });
    }

    manifestTargets = [...new Set([
      resolvedDbPath ? deriveStorageStatePath(resolvedDbPath) : null,
      resolvedSqlitePath && resolvedSqlitePath !== ':memory:' ? deriveStorageStatePath(resolvedSqlitePath) : null,
    ].filter(Boolean))];
    const mergedLastRecovery =
      authoritativeManifest?.lastRecovery ||
      manifests.find(m => m.lastRecovery)?.lastRecovery ||
      sqliteGate?.sqliteLastRecovery ||
      null;
    const mergedRecoveryHistory =
      (authoritativeManifest?.recoveryHistory?.length ? authoritativeManifest.recoveryHistory : null) ||
      manifests.find(m => m.recoveryHistory?.length)?.recoveryHistory ||
      (mergedLastRecovery ? [mergedLastRecovery] : []);
    storageManifestState = {
      schema: 1,
      storageId,
      activeBackend: resolvedBackend,
      jsonPath: resolvedDbPath,
      sqlitePath: resolvedSqlitePath && resolvedSqlitePath !== ':memory:' ? resolvedSqlitePath : null,
      cutoverLocked: mergedCutoverLocked,
      businessWriteCount: mergedBusinessWriteCount,
      lastBusinessWriteAt: mergedLastWriteAt,
      lastBusinessWriteAction: mergedLastWriteAction,
      lastBusinessWriteId: mergedLastWriteId,
      schemaVersion: mergedSchemaVersion,
      ...(mergedRecoveryEpoch
        ? { recoveryEpoch: mergedRecoveryEpoch, recoveryEpochSeq: mergedRecoveryEpochSeq }
        : {}),
      ...(mergedLastRecovery ? { lastRecovery: mergedLastRecovery } : {}),
      ...(mergedRecoveryHistory.length > 0 ? { recoveryHistory: mergedRecoveryHistory } : {}),
      updatedAt: now().toISOString(),
    };

    activeCatalog = catalog ?? loadCatalog(catalogPath ?? env?.CATALOG_CONFIG_PATH);
    ({ stores, products } = activeCatalog);

    if (resolvedBackend === STORAGE_BACKENDS.SQLITE) {
      sqliteDb = openDatabase({ path: resolvedSqlitePath, env });
      sqliteService = createSqliteStoreService({
        db: sqliteDb,
        catalog: activeCatalog,
        now,
        seed,
        storageBinding: {
          storageId,
          jsonPath: resolvedDbPath,
          sqlitePath: resolvedSqlitePath !== ':memory:' ? resolvedSqlitePath : null,
          recoveryEpoch: mergedRecoveryEpoch,
          recoveryEpochSeq: mergedRecoveryEpochSeq,
        },
        onBusinessWrite: meta => {
          persistStorageManifest({
            activeBackend: STORAGE_BACKENDS.SQLITE,
            cutoverLocked: true,
            businessWriteCount: meta.businessWriteCount,
            lastBusinessWriteAt: meta.lastBusinessWriteAt,
            lastBusinessWriteAction: meta.lastBusinessWriteAction,
            lastBusinessWriteId: meta.lastBusinessWriteId,
            ...(meta.recoveryEpoch
              ? { recoveryEpoch: meta.recoveryEpoch, recoveryEpochSeq: meta.recoveryEpochSeq }
              : {}),
            schemaVersion: meta.schemaVersion,
          });
        },
      });
    } else {
      state = load(resolvedDbPath, now(), activeCatalog);
    }

    const lockSourcePath = resolvedBackend === STORAGE_BACKENDS.SQLITE
      ? (resolvedSqlitePath && resolvedSqlitePath !== ':memory:' ? resolvedSqlitePath : null)
      : resolvedDbPath;
    const defaultAuditDirPath = lockSourcePath
      ? resolve(dirname(lockSourcePath), 'audit.log')
      : (resolvedDbPath ? resolve(dirname(resolvedDbPath), 'audit.log') : null);
    const resolvedAuditPath = auditLogPath !== undefined
      ? auditLogPath
      : (env?.AUDIT_LOG_PATH ? resolve(env.AUDIT_LOG_PATH) : defaultAuditDirPath);
    audit = createAuditLogger({ filePath: resolvedAuditPath, now });
    const compensationLogPath = explicitCompensationLogPath !== undefined
      ? explicitCompensationLogPath
      : (resolvedAuditPath
          ? `${resolvedAuditPath}.compensation.jsonl`
          : (resolvedSqlitePath && resolvedSqlitePath !== ':memory:' ? `${resolvedSqlitePath}.audit-compensation.jsonl` : null));
    const onSecurityWrite = resolvedBackend === STORAGE_BACKENDS.SQLITE
      ? () => sqliteService.syncBusinessWriteIfNeeded()
      : null;

    auth = createAuth(env, now, {
      storeAccounts,
      personalUsers,
      catalog: activeCatalog,
      sqliteDb,
      onSecurityWrite,
      getAuditLogger: () => audit,
      compensationLogPath,
      compensationFsOps,
      allowWechatMockForTest,
    });
    wechatAuth = createWechatAuth({
      auth,
      env,
      now,
      sqliteDb,
      fetchImpl: wechatFetch,
      allowWechatMockForTest,
      onSecurityWrite,
    });

    // 数据与认证初始化全部通过后再落盘持久化存储身份与切流状态，避免损坏启动残留脏清单
    persistStorageManifest({
      activeBackend: resolvedBackend,
      ...(sqliteService?.migrationResult?.currentVersion
        ? { schemaVersion: sqliteService.migrationResult.currentVersion }
        : {}),
    });
  } catch (err) {
    cleanupResources();
    throw err;
  }

  const isSqlite = resolvedBackend === STORAGE_BACKENDS.SQLITE;

  function recordSecurityAudit(entry, clock, { skipSqlite = false } = {}) {
    audit.log(entry);
    if (isSqlite && !skipSqlite) {
      sqliteService.recordAuthAudit(entry, clock);
    }
  }

  function authorizeRoute(who, session, permission, { storeId = null, organizationId = null, message = null, path = '', method = '', clock = now() } = {}) {
    return authorize(who, permission, {
      storeId,
      organizationId,
      message,
      onDenied: decision => {
        const financial = isFinancialPermission(permission);
        const shouldAudit = financial
          || who?.authenticated
          || permission.startsWith('auth:')
          || permission.startsWith('audit:')
          || permission.startsWith('wechat:');
        if (!shouldAudit) return;
        recordSecurityAudit({
          session: session || (who?.authenticated ? who : null),
          action: 'rbac.permission.denied',
          permissionCode: permission,
          targetType: 'route',
          target: path || permission,
          storeId: storeId || who?.storeId || null,
          outcome: 'denied',
          detail: {
            permission,
            financial,
            roles: Array.isArray(who?.roles) ? who.roles : [],
            storeId: who?.storeId || null,
            targetStoreId: storeId || null,
            method,
            path,
            code: decision.code || 'PERMISSION_DENIED',
            reason: decision.reason || '权限不足',
            outcome: 'denied',
          },
        }, clock);
      },
    });
  }

  function resolveScopedStoreId(who, decision, requestedStoreId = null) {
    if (requestedStoreId) return requestedStoreId;
    if (who?.storeId) return who.storeId;
    if (Array.isArray(decision?.storeIds) && decision.storeIds.length > 0) return decision.storeIds[0];
    return null;
  }

  const server = createServer(async (req, res) => {
    try {
      requireThat(isLoopbackIP(req.socket.remoteAddress), '仅允许在本机使用演示服务', 403);
      requireThat(/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || ''), '仅接受本机地址', 403);
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (!pathname.startsWith('/api/')) {
        const file = staticRoutes.get(pathname);
        requireThat(file && ['GET', 'HEAD'].includes(req.method), '找不到页面', 404);
        let content;
        try { content = readFileSync(resolve(root, file[0])); } catch (error) { if (error.code === 'ENOENT') throw new Fault('找不到文件', 404); throw error; }
        res.writeHead(200, { 'content-type': file[1], 'content-length': content.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        return res.end(req.method === 'HEAD' ? undefined : content);
      }

      let clock = now(), day = bizDate(clock);
      const method = req.method;
      const trustedClientIp = resolveTrustedClientIp(req, env);

      if (pathname === '/api/health' && method === 'GET') {
        const baseAuditHealth = audit.getHealth();
        const compHealth = auth.getAuditCompensationHealth();
        const compatRevokeHealth = auth.getCompatRevocationHealth();
        const unpersistedCompensationCount = Number(compHealth.unpersistedCount || 0);
        const corruptCompensationCount = Number(compHealth.corruptRecordCount || 0);
        const auditHealthy = Boolean(
          baseAuditHealth.healthy &&
          compHealth.healthy &&
          unpersistedCompensationCount === 0 &&
          corruptCompensationCount === 0
        );
        const securityHealthy = Boolean(compatRevokeHealth.healthy);
        return json(res, {
          mode: 'simulation',
          businessDate: day,
          healthy: auditHealthy && securityHealthy,
          audit: {
            ...baseAuditHealth,
            healthy: auditHealthy,
            unpersistedCompensationCount,
            corruptCompensationCount,
            compensation: compHealth,
          },
          security: {
            healthy: securityHealthy,
            compatRevocation: compatRevokeHealth,
          },
          storage: {
            backend: resolvedBackend,
          },
        });
      }
      if (pathname === '/api/stores' && method === 'GET') return json(res, { stores });
      if (pathname === '/api/catalog' && method === 'GET') {
        const targetStoreId = searchParams.get('storeId') || stores[0].id;
        if (isSqlite) {
          return json(res, sqliteService.getCatalogView(targetStoreId, clock));
        }
        const store = storeById(targetStoreId, activeCatalog);
        return json(res, { store, stores, banner: state.banner, ...visibleCatalog(state, store.id, products, clock, activeCatalog) });
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const session = auth.resolveSession(req);
        requireThat(session, '未登录或会话已过期', 401);
        return json(res, { authenticated: true, ...session });
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const session = auth.resolveSession(req);
        const logoutResult = auth.logout(req, { session });
        const logoutAudit = {
          session,
          action: 'auth.logout',
          target: session?.storeId ? `store:${session.storeId}` : (session ? `role:${session.role}` : 'session'),
          detail: {
            hadSession: Boolean(session),
            userId: session?.userId || null,
            role: session?.role || null,
            storeId: session?.storeId || null,
            outcome: 'success',
          },
        };
        // SQLite 模式下 auth.logout 已同事务写库审计（或已落补偿记录），此处仅写外部 JSONL
        recordSecurityAudit({ ...logoutAudit, outcome: 'success' }, clock, { skipSqlite: true });
        return json(res, logoutResult);
      }
      if (pathname === '/api/auth/wechat/login' && method === 'POST') {
        try {
          const body = await requestBody(req);
          const { response, auditMeta } = await wechatAuth.loginCustomer({
            code: body.code,
            clientIp: trustedClientIp,
          });
          // SQLite 模式下 wechatAuth.loginCustomer 已在签发会话同事务内写入 audit_logs
          recordSecurityAudit({
            session: { role: response.role, userId: response.userId },
            action: 'auth.wechat.login.success',
            target: `user:${response.userId}`,
            outcome: 'success',
            detail: {
              userId: auditMeta.userId,
              openidDigest: auditMeta.openidDigest,
              provider: auditMeta.provider,
              authMethod: auditMeta.authMethod,
              simulated: auditMeta.simulated,
              isNewUser: auditMeta.isNewUser,
              outcome: 'success',
            },
          }, clock, { skipSqlite: true });
          return json(res, response);
        } catch (err) {
          recordSecurityAudit({
            session: null,
            action: 'auth.wechat.login.failure',
            target: 'wechat:login',
            outcome: 'failure',
            detail: {
              status: err instanceof Fault ? err.status : 500,
              code: err instanceof Fault && err.code ? err.code : null,
              reason: err instanceof Fault ? err.message : '微信登录异常',
              dimension: err?.dimension ?? null,
              retryAfterSeconds: err?.retryAfterSeconds ?? null,
              outcome: 'failure',
            },
          }, clock);
          throw err;
        }
      }
      if (method === 'POST' && ['/api/auth/login', '/api/auth/store/login', '/api/auth/hq/login', '/api/auth/logistics/login'].includes(pathname)) {
        let existingSession = null;
        const pathRole = pathname === '/api/auth/store/login'
          ? 'store'
          : pathname === '/api/auth/hq/login'
            ? 'hq'
            : pathname === '/api/auth/logistics/login'
              ? 'logistics'
              : null;
        let role = pathRole;
        let attemptedUsername = null;
        let attemptedStoreId = null;
        try {
          const body = await requestBody(req);
          clock = now();
          existingSession = auth.resolveSession(req);
          role = pathRole ?? (typeof body.role === 'string' && body.role.trim() ? body.role.trim() : null);
          attemptedUsername = typeof body.username === 'string' && body.username.trim() ? body.username.trim() : null;
          attemptedStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          const issued = auth.login(role, body, {
            clientIp: trustedClientIp,
            entry: `password:${pathRole || role || 'personal'}`,
            existingSession,
          });
          const successAudit = {
            session: { role: issued.role, userId: issued.userId, username: issued.username, storeId: issued.storeId },
            action: 'auth.login.success',
            target: issued.storeId ? `store:${issued.storeId}` : `role:${issued.role}`,
            detail: {
              role: issued.role,
              roles: issued.roles,
              userId: issued.userId,
              storeId: issued.storeId || null,
              authMethod: issued.authMethod || 'password',
              demo: Boolean(issued.demo),
              outcome: 'success',
            },
          };
          // SQLite 模式下 auth.login 已同事务写入 auth.login.success 审计，此处仅写外部 JSONL
          recordSecurityAudit({ ...successAudit, outcome: 'success' }, clock, { skipSqlite: true });
          return json(res, issued);
        } catch (err) {
          const safeRole = ['store', 'hq', 'logistics', 'customer', 'auditor', 'personal'].includes(role) ? role : 'unknown';
          const safeStoreId = attemptedStoreId
            ? (stores.some(s => s.id === attemptedStoreId) ? attemptedStoreId : maskIdentifier(attemptedStoreId))
            : null;
          if (err instanceof Fault && err.code === 'LOGIN_RATE_LIMITED') {
            recordSecurityAudit({
              session: existingSession,
              action: 'auth.login.locked',
              target: safeStoreId ? `store:${safeStoreId}` : `role:${safeRole}`,
              outcome: 'denied',
              detail: {
                role: safeRole === 'unknown' ? null : safeRole,
                usernameDigest: maskIdentifier(attemptedUsername),
                failedCount: err.failedCount ?? null,
                lockedUntil: err.lockedUntil ?? null,
                retryAfterSeconds: err.retryAfterSeconds ?? null,
                dimension: err.dimension ?? null,
                code: 'LOGIN_RATE_LIMITED',
                outcome: 'denied',
              },
            }, clock, { skipSqlite: Boolean(err.sqliteAudited) });
            throw err;
          }
          const failAudit = {
            session: existingSession,
            action: 'auth.login.failure',
            target: safeStoreId ? `store:${safeStoreId}` : `role:${safeRole}`,
            detail: {
              role: safeRole === 'unknown' ? null : safeRole,
              usernameDigest: maskIdentifier(attemptedUsername),
              storeId: safeStoreId,
              status: err instanceof Fault ? err.status : 500,
              code: err instanceof Fault && err.code ? err.code : null,
              reason: err instanceof Fault ? err.message : '登录异常',
              dimension: err?.dimension ?? null,
              outcome: 'failure',
            },
          };
          recordSecurityAudit({ ...failAudit, outcome: 'failure' }, clock, { skipSqlite: Boolean(err?.sqliteAudited) });
          throw err;
        }
      }

      if (method === 'GET' && pathname === '/api/store/pos-intent') {
        // The handler is synchronous, from the first authorization read through the evidence read.
        // data_version detects commits on other connections; total_changes detects in-connection writes.
        // A changed epoch never yields a receipt (including a misleading absence).
        const epoch = () => {
          if (!isSqlite) return null;
          if (sqliteDb !== sqliteService.db || sqliteDb.isTransaction !== false) throw new Error('invalid read context');
          const v={data_version:sqliteDb.get('PRAGMA main.data_version')?.data_version,
            changes:sqliteDb.get('SELECT total_changes() AS n')?.n};
          if (!Number.isSafeInteger(v?.data_version) || !Number.isSafeInteger(v?.changes)) throw new Error('invalid read epoch');
          return v;
        };
        try {
          const before = epoch();
          const current = auth.verifyStorePortal(req,clock);
          const actor = auth.actor(req,current);
          const notFound = () => { throw new Fault('未找到可访问的门店查询入口',404); };
          const denied = code => {
            // An anonymous non-financial read is not audited by existing policy. Never log
            // the presented credential, user-supplied store/query, client or request identifier.
            if (current || req.headers.authorization !== undefined || req.headers['x-auth-token'] !== undefined) {
              recordSecurityAudit({ session:current, action:'rbac.permission.denied', targetType:'route',
                target:pathname, outcome:'denied', permissionCode:'orders:read',
                storeId:current && activeCatalog.stores.some(s=>s.id===actor.storeId) ? actor.storeId : null,
                detail:{method,path:pathname,code,outcome:'denied'} },clock);
            }
            notFound();
          };
          if (!current || !actor.userId || !actor.organizationId || !actor.storeId ||
              !activeCatalog.stores.some(s => s.id === actor.storeId)) denied('STORE_PORTAL_REQUIRED');
          const context = { storeId:actor.storeId, organizationId:actor.organizationId, path:pathname,method,clock };
          for (const cap of ['orders:read','orders:create']) {
            try { authorizeRoute(actor,current,cap,context); }
            catch (err) { if (err instanceof Fault && err.status === 403) notFound(); throw err; }
          }
          const fields=['storeId','clientId','requestId'];
          requireThat(fields.every(k=>searchParams.getAll(k).length === 1) &&
            [...searchParams.keys()].every(k=>fields.includes(k)), '查询参数缺失、重复或不支持',400);
          const [storeId,clientId,requestId]=fields.map(k=>searchParams.get(k));
          if (storeId !== actor.storeId) denied('STORE_SCOPE_MISMATCH');
          requireThat([clientId,requestId].every(x=>/^[\w-]{8,90}$/.test(x)),'客户端或请求编号无效',400);
          const scope={storeId,clientId,requestId,userId:actor.userId,organizationId:actor.organizationId};
          const result=isSqlite ? sqliteService.readPosIntent(scope,clock) : readJsonPosIntent(state,scope,clock);
          const after=epoch();
          if (before && (after.data_version !== before.data_version || after.changes !== before.changes))
            throw new Fault('门店订单核对暂不可用',503);
          return json(res,result);
        } catch(err) {
          if (err instanceof Fault && [400,404,503].includes(err.status)) throw err;
          throw new Fault('门店订单核对暂不可用',503);
        }
      }

      let session = method === 'POST' ? null : auth.resolveSession(req);
      let who = auth.actor(req, session);
      function requireCurrentCredential({ customerFlow = false } = {}) {
        const presented = req.headers.authorization !== undefined || req.headers['x-auth-token'] !== undefined;
        if (!presented || (extractToken(req) && session)) return;
        const binding = pathname === '/api/auth/wechat/bind-staff';
        const err = new Fault('登录会话失效，请重新登录', binding || customerFlow ? 401 : 403);
        err.code = binding ? 'SESSION_REVOKED' : (customerFlow ? 'CUSTOMER_AUTH_REQUIRED' : 'PERMISSION_DENIED');
        recordSecurityAudit({
          session: null, action: 'rbac.permission.denied', targetType: 'route', target: pathname, outcome: 'denied',
          detail: { method, path: pathname, code: err.code, reason: '会话失效', outcome: 'denied' },
        }, clock);
        throw err;
      }

      // ===== 批次E RBAC 用户 / 角色 / 会话 / 审计 / 微信员工绑定接口 =====
      if (pathname === '/api/hq/users' && method === 'GET') {
        const canListUsers = hasPermission(who, 'auth:manage_users')
          || hasPermission(who, 'auth:grant_privileged_roles')
          || hasPermission(who, 'auth:manage_finance_roles');
        if (!canListUsers) {
          authorizeRoute(who, session, 'auth:manage_users', { path: pathname, method, clock });
        }
        return json(res, { users: auth.listUsers() });
      }
      if (pathname === '/api/hq/audit' && method === 'GET') {
        authorizeRoute(who, session, 'audit:read', { path: pathname, method, clock });
        const actionFilter = searchParams.get('action') || null;
        const limitRaw = Number(searchParams.get('limit') || 100);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;
        const logs = isSqlite
          ? sqliteService.listAuditLogs({ action: actionFilter, limit })
          : readJsonAuditLines(audit.filePath, { action: actionFilter, limit });
        return json(res, { logs });
      }

      // ===== 批次C 运维与双读校验接口（需要 storage:read 权限）=====
      if (pathname === '/api/hq/storage/status' && method === 'GET') {
        authorizeRoute(who, session, 'storage:read', { path: pathname, method, clock });
        if (isSqlite) {
          const info = sqliteDb.getInfo();
          return json(res, {
            backend: resolvedBackend,
            storageId,
            inMemory: info.inMemory,
            sqliteVersion: info.sqliteVersion,
            pragmas: info.pragmas,
            migrationVersion: sqliteService.migrationResult.currentVersion,
            rollbackGate: sqliteService.getRollbackGateStatus(),
            hasJsonSource: Boolean(resolvedDbPath && existsSync(resolvedDbPath)),
          });
        }
        return json(res, {
          backend: resolvedBackend,
          storageId,
          inMemory: resolvedDbPath === null,
          sqliteVersion: null,
          pragmas: null,
          migrationVersion: null,
          rollbackGate: inspectRollbackGate(resolvedSqlitePath),
          hasJsonSource: Boolean(resolvedDbPath && existsSync(resolvedDbPath)),
        });
      }

      if (pathname === '/api/hq/storage/verify' && method === 'GET') {
        authorizeRoute(who, session, 'storage:read', { path: pathname, method, clock });
        if (isSqlite) {
          requireThat(resolvedDbPath && existsSync(resolvedDbPath), '未找到用于双读比对的 JSON 源文件', 404);
          const jsonState = load(resolvedDbPath, clock, activeCatalog);
          return json(res, {
            backend: resolvedBackend,
            ...compareJsonAndSqlite(jsonState, sqliteService, { catalog: activeCatalog, now: clock }),
          });
        }
        requireThat(resolvedSqlitePath && existsSync(resolvedSqlitePath), '未找到用于双读比对的 SQLite 数据库文件', 404);
        const tmpDb = openDatabase({ path: resolvedSqlitePath, env });
        try {
          const hasCoreTables = tmpDb.all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('organizations', 'orders', 'inventory_balances', 'purchase_orders', 'ledger_entries', 'settlement_batches')"
          ).length === 6;
          requireThat(hasCoreTables, 'SQLite 数据库尚未初始化完整业务表，无法执行双读校验', 409);
          return json(res, {
            backend: resolvedBackend,
            ...compareJsonAndSqlite(state, tmpDb, { catalog: activeCatalog, now: clock }),
          });
        } finally {
          tmpDb.close();
        }
      }

      if (pathname === '/api/orders' && method === 'GET') {
        requireCurrentCredential({ customerFlow: !searchParams.get('storeId') && searchParams.get('channel') !== 'pos' });
        const clientId = searchParams.get('clientId');
        const channel = searchParams.get('channel');
        let storeId = searchParams.get('storeId');

        if (who.authenticated && who.role === 'customer') {
          if (storeId) {
            authorizeRoute(who, session, 'orders:read', { storeId, path: pathname, method, clock, message: '顾客不能查询门店全部订单' });
          }
          authorizeRoute(who, session, 'orders:read_own', { path: pathname, method, clock });
          requireThat(channel !== 'pos', '顾客不能查询线下 POS 订单', 403);
        } else if (!who.authenticated) {
          if (storeId) {
            authorizeRoute(who, session, 'orders:read', { storeId, path: pathname, method, clock, message: '不能操作此门店的订单' });
          }
          requireThat(channel !== 'pos', '顾客不能查询线下 POS 订单', 403);
          if (!auth.demoMode) {
            const err = new Fault('非演示模式下顾客查单须先登录顾客会话', 401);
            err.code = 'CUSTOMER_AUTH_REQUIRED';
            throw err;
          }
          requireThat(typeof clientId === 'string' && /^[\w-]{8,90}$/.test(clientId), '缺少有效客户端编号', 400);
        } else {
          const decision = authorizeRoute(who, session, 'orders:read', {
            storeId: storeId || null,
            path: pathname,
            method,
            clock,
            message: '无权查看此门店的订单记录',
          });
          if (storeId) {
            storeId = storeById(storeId, activeCatalog).id;
          } else if (decision.scopeLevel === SCOPE_LEVELS.STORE) {
            storeId = resolveScopedStoreId(who, decision);
          }
        }

        if (isSqlite) {
          return json(res, sqliteService.listOrders({ who, storeId, clientId, channel }, clock));
        }
        const isAuthenticatedCustomer = Boolean(who.authenticated && who.role === 'customer' && who.userId);
        const isAnonymousCustomer = !who.authenticated;
        const list = state.orders.filter(x => {
          if (isAuthenticatedCustomer) {
            if (x.channel !== 'mini') return false;
            if (x.customerUserId !== who.userId) return false;
          } else if (isAnonymousCustomer) {
            if (x.channel !== 'mini') return false;
            if (x.customerUserId) return false;
            if (clientId && x.clientId !== clientId) return false;
          } else {
            if (clientId && x.clientId !== clientId) return false;
          }
          if (storeId && x.storeId !== storeId) return false;
          if (channel && x.channel !== channel) return false;
          return true;
        });
        return json(res, { orders: [...list].reverse().map(order => pendingExpired(order, clock) ? { ...order, status: 'expired' } : order) });
      }
      if (pathname === '/api/procurement' && method === 'GET') {
        const qStore = searchParams.get('storeId');
        const decision = authorizeRoute(who, session, 'procurement:read', {
          storeId: qStore || null,
          path: pathname,
          method,
          clock,
          message: '采购仅供已授权门店账号使用',
        });
        const targetStoreId = resolveScopedStoreId(who, decision, qStore || null);
        requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
        authorizeRoute(who, session, 'procurement:read', { storeId: targetStoreId, path: pathname, method, clock, message: '不能查看其他门店的采购信息' });
        if (isSqlite) {
          return json(res, sqliteService.getProcurementView(targetStoreId, clock));
        }
        return json(res, { ...supplyView(state, targetStoreId, clock, activeCatalog), inventory: inventoryView(state, targetStoreId, clock, activeCatalog) });
      }
      if (pathname === '/api/store/operations' && method === 'GET') {
        const qStore = searchParams.get('storeId');
        const decision = authorizeRoute(who, session, 'store:ops_read', {
          storeId: qStore || null,
          path: pathname,
          method,
          clock,
          message: '门店营业状态与售罄设置仅供已授权本店账号查看',
        });
        const targetStoreId = resolveScopedStoreId(who, decision, qStore || null);
        requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
        authorizeRoute(who, session, 'store:ops_read', { storeId: targetStoreId, path: pathname, method, clock, message: '不能查看其他门店的营业状态或售罄设置' });
        if (isSqlite) {
          return json(res, sqliteService.getStoreOperationsView(targetStoreId, clock));
        }
        const ops = getStoreOps(state, targetStoreId, activeCatalog);
        const view = visibleCatalog(state, targetStoreId, products, clock, activeCatalog);
        const inv = inventoryView(state, targetStoreId, clock, activeCatalog);
        return json(res, { ...ops, stockGrams: view.stockGrams, products: view.products, lowStockItems: inv.lowStockItems, lowStockCount: inv.lowStockCount, ingredients: inv.ingredients });
      }
      if (pathname === '/api/supply/payables' && method === 'GET') {
        authorizeRoute(who, session, 'supply:payables', { path: pathname, method, clock, message: '仅供已授权总部角色查看应付账款' });
        if (isSqlite) {
          return json(res, sqliteService.getSupplyPayables(null, clock));
        }
        return json(res, supplyPayables(state, null, clock, activeCatalog));
      }
      if (pathname === '/api/supply/overview' && method === 'GET') {
        const canFullSupply = hasPermission(who, 'supply:read');
        const canLogistics = hasPermission(who, 'supply:read_logistics');
        if (!canFullSupply && !canLogistics) {
          authorizeRoute(who, session, 'supply:read', { path: pathname, method, clock, message: '采购配送仅供已授权总部或配送员查看' });
        }
        if (isSqlite) {
          return json(res, sqliteService.getSupplyOverview(who, clock));
        }
        const v = supplyView(state, null, clock, activeCatalog);
        if (!canFullSupply && canLogistics) {
          return json(res, { stores, orders: v.orders.filter(x => ['in_transit', 'delivered'].includes(x.deliveryStatus)).map(publicLogistics) });
        }
        return json(res, {
          orders: v.orders,
          products: v.products,
          stores,
          inventory: stores.map(x => inventoryView(state, x.id, clock, activeCatalog)),
          lowStockAlerts: hqLowStockSummary(state, clock, activeCatalog),
          accountsPayable: v.accountsPayable,
          discrepancies: v.discrepancies,
        });
      }
      if (pathname === '/api/hq' && method === 'GET') {
        authorizeRoute(who, session, 'hq:read', { path: pathname, method, clock, organizationId: isSqlite ? sqliteService.orgId : null, message: '仅供本组织已授权总部账号查看' });
        const targetDate = searchParams.get('date') || day;
        if (isSqlite) {
          return json(res, sqliteService.getHqView(targetDate, clock));
        }
        return json(res, hqView(state, targetDate, activeCatalog));
      }
      if (pathname === '/api/hq/reports' && method === 'GET') {
        authorizeRoute(who, session, 'hq:reports', { path: pathname, method, clock, message: '仅供已授权总部账号查看经营报表' });
        const options = {
          startDate: searchParams.get('startDate') || undefined,
          endDate: searchParams.get('endDate') || undefined,
          storeId: searchParams.get('storeId') || undefined,
        };
        if (isSqlite) {
          return json(res, sqliteService.getReportsView(options, clock));
        }
        return json(res, buildReportsView(state, options, clock, activeCatalog));
      }
      if (pathname === '/api/hq/reports/export' && method === 'GET') {
        authorizeRoute(who, session, 'hq:reports', { path: pathname, method, clock, message: '仅供已授权总部账号导出经营报表' });
        const type = searchParams.get('type') || '';
        const options = {
          startDate: searchParams.get('startDate') || undefined,
          endDate: searchParams.get('endDate') || undefined,
          storeId: searchParams.get('storeId') || undefined,
        };
        const exported = isSqlite
          ? sqliteService.exportReportCsv(type, options, clock)
          : exportReportCsv(state, type, options, clock, activeCatalog);
        res.writeHead(200, {
          'content-type': exported.contentType,
          'content-disposition': 'attachment; filename="' + exported.filename + '"',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        return res.end(exported.csv);
      }

      if (method !== 'POST') throw new Fault('找不到接口', 404);
      const body = await requestBody(req);
      // 正文读取完成后，再以当前会话和权限进入同步业务事务。
      clock = now();
      day = bizDate(clock);
      session = auth.resolveSession(req);
      who = auth.actor(req, session);
      requireCurrentCredential({ customerFlow: pathname === '/api/orders' && (body.channel === undefined || body.channel === 'mini') });
      const idempotencyKey = extractIdempotencyKey(req, body);

      // ===== 批次E 治理与微信员工绑定 POST 接口 =====
      if (pathname === '/api/hq/users') {
        authorizeRoute(who, session, 'auth:manage_users', { path: pathname, method, clock });
        const requestedRoles = Array.isArray(body.roleScopes)
          ? body.roleScopes.map(rs => (typeof rs === 'string' ? rs : rs?.role)).filter(Boolean)
          : (Array.isArray(body.roles) ? body.roles.map(r => (typeof r === 'string' ? r : r?.role)).filter(Boolean) : []);
        if (requestedRoles.some(isFinanceControlledRole)) {
          authorizeRoute(who, session, 'auth:manage_finance_roles', {
            path: pathname,
            method,
            clock,
            message: '创建包含财务角色的账号需要独立财务角色授权权限（auth:manage_finance_roles）',
          });
        }
        if (requestedRoles.some(r => isPrivilegedRole(r) && !isFinanceControlledRole(r))) {
          authorizeRoute(who, session, 'auth:grant_privileged_roles', {
            path: pathname,
            method,
            clock,
            message: '创建高权限角色账号需要独立高权角色授权权限（auth:grant_privileged_roles）',
          });
        }
        const created = auth.createUser(body, who);
        recordSecurityAudit({
          session,
          action: 'rbac.user.create',
          permissionCode: requiredPermissionForTargetUserGovernance(requestedRoles, { userType: created.userType }),
          targetType: 'user',
          target: `user:${created.id}`,
          outcome: 'success',
          detail: {
            targetUserId: created.id,
            username: created.username,
            userType: created.userType,
            roles: created.roles,
            storeIds: created.roleScopes.map(rs => rs.storeId).filter(Boolean),
            outcome: 'success',
          },
        }, clock, { skipSqlite: true });
        return json(res, created, 201);
      }
      if (pathname === '/api/hq/sessions/revoke') {
        authorizeRoute(who, session, 'auth:revoke_sessions', { path: pathname, method, clock });
        const out = auth.revokeUserSessions(body, who);
        recordSecurityAudit({
          session,
          action: 'auth.session.revoke',
          permissionCode: 'auth:revoke_sessions',
          targetType: 'user',
          target: `user:${out.userId}`,
          outcome: 'success',
          detail: {
            targetUserId: out.userId,
            revokedCount: out.revokedCount,
            reason: body.reason || 'admin_revoke',
            outcome: 'success',
          },
        }, clock, { skipSqlite: true });
        return json(res, out);
      }
      if (pathname === '/api/hq/wechat/invites') {
        authorizeRoute(who, session, 'wechat:invite_staff', { path: pathname, method, clock });
        const invite = wechatAuth.createStaffInvite(body, who);
        recordSecurityAudit({
          session,
          action: 'wechat.invite.create',
          permissionCode: 'wechat:invite_staff',
          targetType: 'user_invite',
          target: `invite:${invite.inviteId}`,
          outcome: 'success',
          detail: {
            inviteId: invite.inviteId,
            targetUserId: invite.targetUserId,
            expiresAt: invite.expiresAt,
            outcome: 'success',
          },
        }, clock, { skipSqlite: true });
        return json(res, invite, 201);
      }
      if (pathname === '/api/auth/wechat/bind-staff') {
        if (!who.authenticated) {
          const err = new Fault('员工微信绑定必须先登录本人员工账号', 401);
          err.code = 'AUTH_REQUIRED';
          throw err;
        }
        if (who.role === 'customer' || who.sessionType === 'customer') {
          const err = new Fault('顾客微信身份不能直接升级或绑定为员工账号', 403);
          err.code = 'CUSTOMER_CANNOT_ELEVATE_TO_STAFF';
          throw err;
        }
        authorizeRoute(who, session, 'wechat:bind_staff', { path: pathname, method, clock });
        const { response, auditMeta } = await wechatAuth.bindStaffWechat(
          { inviteToken: body.inviteToken, code: body.code, req, clientIp: trustedClientIp },
          who
        );
        recordSecurityAudit({
          session,
          action: 'wechat.staff.bind',
          permissionCode: 'wechat:bind_staff',
          targetType: 'user',
          target: `user:${who.userId}`,
          outcome: 'success',
          detail: {
            userId: auditMeta.userId,
            inviteId: auditMeta.inviteId,
            provider: auditMeta.provider,
            openidDigest: auditMeta.openidDigest,
            simulated: auditMeta.simulated,
            outcome: 'success',
          },
        }, clock, { skipSqlite: true });
        return json(res, response);
      }
      if (pathname === '/api/auth/wechat/unbind-staff') {
        if (!who.authenticated) {
          const err = new Fault('请先登录', 401);
          err.code = 'AUTH_REQUIRED';
          throw err;
        }
        const targetUid = typeof body.userId === 'string' && body.userId.trim() ? body.userId.trim() : who.userId;
        let unbindPerm = 'wechat:bind_staff';
        if (targetUid !== who.userId) {
          const existingTarget = auth.loadUserWithScopesById(targetUid);
          unbindPerm = requiredPermissionForTargetUserGovernance(existingTarget?.roleScopes || [], {
            userType: existingTarget?.userType || null,
          });
          authorizeRoute(who, session, unbindPerm, { path: pathname, method, clock });
        } else {
          authorizeRoute(who, session, 'wechat:bind_staff', { path: pathname, method, clock });
        }
        const { response, auditMeta } = wechatAuth.unbindStaffWechat({ targetUserId: targetUid, permissionCode: unbindPerm }, who);
        recordSecurityAudit({
          session,
          action: 'wechat.staff.unbind',
          permissionCode: unbindPerm,
          targetType: 'user',
          target: `user:${targetUid}`,
          outcome: 'success',
          detail: {
            targetUserId: auditMeta.targetUserId,
            provider: auditMeta.provider,
            revokedCount: auditMeta.revokedCount,
            outcome: 'success',
          },
        }, clock, { skipSqlite: true });
        return json(res, response);
      }
      if (pathname.startsWith('/api/hq/users/')) {
        const userActionMatch = pathname.match(/^\/api\/hq\/users\/([^/]+)\/(roles\/grant|roles\/revoke|disable|password)$/);
        if (userActionMatch) {
          const targetUserId = decodeURIComponent(userActionMatch[1]);
          const subAction = userActionMatch[2];
          if (subAction === 'roles/grant') {
            if (who.authenticated && who.userId === targetUserId && roleHasFinancialPermission(body.role)) {
              recordSecurityAudit({
                session,
                action: 'rbac.permission.denied',
                permissionCode: requiredPermissionForRoleGovernance(body.role),
                targetType: 'user',
                target: `user:${targetUserId}`,
                outcome: 'denied',
                detail: {
                  permission: requiredPermissionForRoleGovernance(body.role),
                  financial: true,
                  roles: Array.isArray(who.roles) ? who.roles : [],
                  method,
                  path: pathname,
                  code: 'SELF_FINANCIAL_GRANT_FORBIDDEN',
                  reason: '职责分离禁止管理员为本人授予资金权限角色',
                  outcome: 'denied',
                },
              }, clock);
              const err = new Fault('职责分离禁止管理员为本人授予任何资金权限角色', 403);
              err.code = 'SELF_FINANCIAL_GRANT_FORBIDDEN';
              throw err;
            }
            const reqPerm = requiredPermissionForRoleGovernance(body.role);
            authorizeRoute(who, session, reqPerm, { path: pathname, method, clock });
            const updated = auth.grantUserRole(targetUserId, body, who);
            recordSecurityAudit({
              session,
              action: 'rbac.role.grant',
              permissionCode: reqPerm,
              targetType: 'user',
              target: `user:${targetUserId}`,
              storeId: body.storeId || null,
              outcome: 'success',
              detail: { targetUserId, role: body.role, storeId: body.storeId || null, outcome: 'success' },
            }, clock, { skipSqlite: true });
            return json(res, updated);
          }
          if (subAction === 'roles/revoke') {
            const reqPerm = requiredPermissionForRoleGovernance(body.role);
            authorizeRoute(who, session, reqPerm, { path: pathname, method, clock });
            const updated = auth.revokeUserRole(targetUserId, body, who);
            recordSecurityAudit({
              session,
              action: 'rbac.role.revoke',
              permissionCode: reqPerm,
              targetType: 'user',
              target: `user:${targetUserId}`,
              storeId: body.storeId || null,
              outcome: 'success',
              detail: { targetUserId, role: body.role, storeId: body.storeId || null, outcome: 'success' },
            }, clock, { skipSqlite: true });
            return json(res, updated);
          }
          const existingTarget = auth.loadUserWithScopesById(targetUserId);
          const targetPerm = requiredPermissionForTargetUserGovernance(existingTarget?.roleScopes || [], {
            userType: existingTarget?.userType || null,
          });
          authorizeRoute(who, session, targetPerm, { path: pathname, method, clock });
          if (subAction === 'disable') {
            const out = auth.disableUser(targetUserId, body, who);
            recordSecurityAudit({
              session,
              action: 'rbac.user.disable',
              permissionCode: targetPerm,
              targetType: 'user',
              target: `user:${targetUserId}`,
              outcome: 'success',
              detail: { targetUserId, status: 'disabled', revokedSessions: out.revokedSessions, outcome: 'success' },
            }, clock, { skipSqlite: true });
            return json(res, out);
          }
          const out = auth.changeUserPassword(targetUserId, body, who);
          recordSecurityAudit({
            session,
            action: 'rbac.user.password_change',
            permissionCode: targetPerm,
            targetType: 'user',
            target: `user:${targetUserId}`,
            outcome: 'success',
            detail: { targetUserId, revokedSessions: out.revokedSessions, outcome: 'success' },
          }, clock, { skipSqlite: true });
          return json(res, out);
        }
      }

      const reverseSettlementMatch = pathname.match(/^\/api\/hq\/settlements\/([^/]+)\/reverse$/);
      if (reverseSettlementMatch) {
        authorizeRoute(who,session,'hq:settle',{path:pathname,method,clock,message:'无权执行总部模拟结算冲正'});
        requireThat(isSqlite,'模拟结算冲正只支持SQLite，不允许由JSON模式切流',503,'SETTLEMENT_REVERSAL_SQLITE_REQUIRED');
        requireThat(auth.demoMode,'模拟结算冲正仅在显式演示模式中启用',503,'SETTLEMENT_REVERSAL_DEMO_REQUIRED');
        let originalBatchId;
        try { originalBatchId=decodeURIComponent(reverseSettlementMatch[1]); }
        catch { throw new Fault('原结算批次标识无效',400); }
        const out=sqliteService.reverseSettlement(who,originalBatchId,body,{
          idempotencyKey:req.headers['idempotency-key'],
          resolveCurrentAuthority:(tx,commitClock)=>{
            const verified=auth.verifyActiveSession(req,commitClock,tx);
            return {session:verified,actor:auth.actor(req,verified),demoMode:auth.demoMode};
          },
        });
        if(!out.replayed){
          const r=out.result.reversal;
          audit.log({session,action:'hq.settlement.reverse',target:`settlement-reversal:${r.id}`,
            resourceReference:trustedSystemAuditReference('settlement_reversal',r.id,{originalBatchId:r.originalBatchId}),detail:{
            originalBatchId:r.originalBatchId,storeId:r.storeId,deltaFen:r.deltaFen,businessDate:r.businessDate,
            reasonCode:r.reasonCode,outcome:'success',simulated:true,
          }});
        }
        return json(res,out.result);
      }

      if (isSqlite) {
        let result;
        let auditEntry = null;

        if (pathname === '/api/orders') {
          let demoAnonymous = false;
          if (who.authenticated && who.role === 'customer') {
            requireThat(body.channel !== 'pos', '线下开单仅供已授权门店或总部使用', 403);
            requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
            authorizeRoute(who, session, 'orders:create_own', { path: pathname, method, clock });
          } else if (!who.authenticated) {
            requireThat(body.channel !== 'pos', '线下开单仅供已授权门店或总部使用', 403);
            requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
            if (!auth.demoMode) {
              const err = new Fault('非演示模式下顾客下单须先登录顾客会话', 401);
              err.code = 'CUSTOMER_AUTH_REQUIRED';
              throw err;
            }
            demoAnonymous = true;
          } else {
            const targetStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
            authorizeRoute(who, session, 'orders:create', { storeId: targetStoreId, path: pathname, method, clock, message: '无权创建该门店订单' });
          }
          result = sqliteService.createOrder(who, body, clock, { session, idempotencyKey, demoAnonymous });
        } else if (pathname === '/api/procurement') {
          const targetStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          authorizeRoute(who, session, 'procurement:create', { storeId: targetStoreId, path: pathname, method, clock, message: '采购仅供已授权门店使用' });
          result = sqliteService.placeSupplyOrder(who, body, clock, { session, idempotencyKey });
        } else if (pathname === '/api/store/status') {
          const targetStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          authorizeRoute(who, session, 'store:status', { storeId: targetStoreId, path: pathname, method, clock, message: '营业状态开关仅供已授权本店管理员操作' });
          const out = sqliteService.setStoreStatus(who, body, clock, { session });
          result = out.result;
          auditEntry = {
            session,
            action: 'store.status.change',
            target: `store:${result.storeId}`,
            detail: out.auditDetail,
          };
        } else if (pathname === '/api/store/sold-out') {
          const targetStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          authorizeRoute(who, session, 'store:soldout', { storeId: targetStoreId, path: pathname, method, clock, message: '商品手动售罄仅供已授权本店账号操作' });
          result = sqliteService.setProductSoldOut(who, body, clock, { session });
        } else if (pathname.startsWith('/api/supply/orders/')) {
          const match = pathname.match(/^\/api\/supply\/orders\/([a-f0-9-]+)\/(pay|dispatch|receipt|cancel|approval|discrepancy)$/);
          requireThat(match, '找不到采购接口', 404);
          const [, orderId, action] = match;
          if (action === 'approval') {
            authorizeRoute(who, session, 'procurement:approve', { path: pathname, method, clock, message: '无权审批采购单' });
            try {
              result = sqliteService.approveSupplyOrder(who, orderId, body, clock, { session, idempotencyKey });
            } catch (err) {
              if (err instanceof Fault && err.code === 'SELF_APPROVAL_FORBIDDEN') {
                audit.log({
                  session,
                  action: 'supply.approval.self_blocked',
                  target: `supply_order:${err.orderId || orderId}`,
                  resourceReference: trustedSystemAuditReference('purchase_order', err.orderId),
                  detail: {
                    orderId: err.orderId || orderId,
                    orderNumber: err.orderNumber || null,
                    storeId: err.storeId || null,
                    applicantUserId: err.applicantUserId || null,
                    approverUserId: who.userId || null,
                    decision: body.action,
                    code: 'SELF_APPROVAL_FORBIDDEN',
                    outcome: 'denied',
                  },
                });
              }
              throw err;
            }
            auditEntry = {
              session,
              action: body.action === 'approve' ? 'supply.approval.approve' : 'supply.approval.reject',
              target: `supply_order:${result.id}`,
              resourceReference: trustedSystemAuditReference('purchase_order', result.id),
              detail: {
                orderId: result.id,
                orderNumber: result.number,
                storeId: result.storeId,
                decision: body.action,
                approvalStatus: result.approvalStatus,
                hasReason: Boolean(result.approvalReason),
                reasonLength: typeof result.approvalReason === 'string' ? result.approvalReason.length : 0,
                totalFen: result.totalFen,
              },
            };
          } else if (action === 'discrepancy') {
            const neededPerm = body.action === 'offset_confirmed' ? 'procurement:discrepancy_offset' : 'procurement:discrepancy';
            authorizeRoute(who, session, neededPerm, { path: pathname, method, clock, message: '无权处理采购签收差异' });
            result = sqliteService.resolveSupplyDiscrepancy(who, orderId, body, clock, { session, idempotencyKey });
          } else if (action === 'dispatch') {
            const routeActions = ['arrive', 'deliver', 'exception'];
            const isOffset = body.action === 'resolve_issue' && (body.refundShortage === true || body.resolution === 'offset_confirmed');
            if (isOffset) {
              authorizeRoute(who, session, 'procurement:discrepancy_offset', { path: pathname, method, clock, message: '确认差异冲销退款需要财务权限' });
            } else if (routeActions.includes(body.action)) {
              if (!hasPermission(who, 'procurement:dispatch') && !hasPermission(who, 'procurement:dispatch_route')) {
                authorizeRoute(who, session, 'procurement:dispatch', { path: pathname, method, clock, message: '没有相应的配送操作权限' });
              }
            } else {
              authorizeRoute(who, session, 'procurement:dispatch', { path: pathname, method, clock, message: '没有相应的配送操作权限' });
            }
            result = sqliteService.dispatchSupplyOrder(who, orderId, body, clock, { session, idempotencyKey });
          } else if (action === 'pay') {
            authorizeRoute(who, session, 'procurement:pay', { path: pathname, method, clock, message: '无权执行采购单付款' });
            result = sqliteService.paySupplyOrder(who, orderId, body, clock, { session, idempotencyKey });
          } else if (action === 'cancel') {
            authorizeRoute(who, session, 'procurement:cancel', { path: pathname, method, clock, message: '无权取消采购单' });
            result = sqliteService.cancelSupplyOrder(who, orderId, body, clock, { session, idempotencyKey });
          } else {
            authorizeRoute(who, session, 'procurement:receipt', { path: pathname, method, clock, message: '无权签收采购单' });
            result = sqliteService.receiptSupplyOrder(who, orderId, body, clock, { session, idempotencyKey });
          }
        } else if (pathname === '/api/hq/settle') {
          authorizeRoute(who, session, 'hq:settle', { path: pathname, method, clock, message: '无权执行总部资金结算（需要 hq:settle 财务权限）' });
          const out = sqliteService.settleDay(who, body, clock, { session, idempotencyKey });
          result = out.result;
          auditEntry = {
            session,
            action: 'hq.settle',
            target: `settlement:${body.date ?? day}`,
            resourceReference: trustedSystemAuditReference('settlement', out.auditDetail.date, { batchIds: result.batches.map(b => b.id) }),
            detail: out.auditDetail,
          };
        } else if (pathname === '/api/hq/banner') {
          authorizeRoute(who, session, 'hq:banner', { path: pathname, method, clock, message: '无权修改首页宣传 Banner' });
          result = sqliteService.updateBanner(who, body, clock, { session });
        } else {
          const match = pathname.match(/^\/api\/orders\/([a-f0-9-]+)\/(pay|refund|status)$/);
          requireThat(match, '找不到接口', 404);
          const [, orderId, action] = match;
          if (action === 'pay') {
            if (who.authenticated && who.role === 'customer') {
              authorizeRoute(who, session, 'orders:pay_own', { path: pathname, method, clock });
            } else if (!who.authenticated) {
              if (!auth.demoMode) {
                const err = new Fault('非演示模式下顾客支付须先登录顾客会话', 401);
                err.code = 'CUSTOMER_AUTH_REQUIRED';
                throw err;
              }
            } else {
              authorizeRoute(who, session, 'orders:pay', { path: pathname, method, clock, message: '无权执行零售订单付款' });
            }
            result = sqliteService.payOrder(who, orderId, body, clock, { session, idempotencyKey, demoMode: auth.demoMode });
          } else if (action === 'refund') {
            authorizeRoute(who, session, 'orders:refund', { path: pathname, method, clock, message: '无权执行订单退款（需要 orders:refund 权限）' });
            const out = sqliteService.refundOrder(who, orderId, body, clock, { session, idempotencyKey });
            result = out.order;
            auditEntry = {
              session,
              action: 'order.refund',
              target: `order:${result.id}`,
              resourceReference: trustedSystemAuditReference('order', result.id),
              detail: out.auditDetail,
            };
          } else {
            authorizeRoute(who, session, 'orders:status', { path: pathname, method, clock, message: '无权推进订单制作状态' });
            result = sqliteService.changeOrderStatus(who, orderId, body, clock, { session });
          }
        }

        if (auditEntry) audit.log(auditEntry);
        return json(res, result);
      }

      // ===== JSON 兼容写入路径 =====
      const next = structuredClone(state);
      let result;
      let auditEntry = null;

      if (pathname === '/api/orders') {
        let customerUserId = null;
        let demoAnonymous = false;
        let orderBody = body;
        if (who.authenticated && who.role === 'customer') {
          requireThat(body.channel !== 'pos', '线下开单仅供已授权门店或总部使用', 403);
          requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
          authorizeRoute(who, session, 'orders:create_own', { path: pathname, method, clock });
          customerUserId = who.userId;
          if (!body.clientId) {
            orderBody = { ...body, clientId: `usr-${who.userId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48)}` };
          }
        } else if (!who.authenticated) {
          requireThat(body.channel !== 'pos', '线下开单仅供已授权门店或总部使用', 403);
          requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
          if (!auth.demoMode) {
            const err = new Fault('非演示模式下顾客下单须先登录顾客会话', 401);
            err.code = 'CUSTOMER_AUTH_REQUIRED';
            throw err;
          }
          demoAnonymous = true;
        } else {
          const targetStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          authorizeRoute(who, session, 'orders:create', { storeId: targetStoreId, path: pathname, method, clock, message: '无权创建该门店订单' });
        }
        if (typeof orderBody.storeId === 'string' && activeCatalog.stores.some(s => s.id === orderBody.storeId)) {
          expireTimedOutOrders(next, clock, activeCatalog, { storeId: orderBody.storeId });
        }
        const staffActorUserId = who.authenticated && who.role !== 'customer' ? who.userId : null;
        result = createOrder(next, orderBody, clock, activeCatalog, {
          customerUserId,
          actorUserId: staffActorUserId,
          demoAnonymous,
          idempotencyKey,
        });
        if (customerUserId && result.customerUserId !== customerUserId) {
          const err = new Fault('无权访问其他顾客的订单', 403);
          err.code = 'ORDER_OWNERSHIP_DENIED';
          throw err;
        }
        if (demoAnonymous && result.customerUserId) {
          const err = new Fault('匿名会话不可访问已绑定内部用户的订单', 403);
          err.code = 'ORDER_OWNERSHIP_DENIED';
          throw err;
        }
        if (result.status === 'pending_payment') {
          reserveRetail(next, result, clock, activeCatalog);
        }
      } else if (pathname === '/api/procurement') {
        const reqStore = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
        const decision = authorizeRoute(who, session, 'procurement:create', { storeId: reqStore, path: pathname, method, clock, message: '采购仅供已授权门店使用' });
        const targetStoreId = resolveScopedStoreId(who, decision, reqStore);
        requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
        authorizeRoute(who, session, 'procurement:create', { storeId: targetStoreId, path: pathname, method, clock, message: '不能跨店提交采购单' });
        result = placeSupplyOrder(next, targetStoreId, body, clock, activeCatalog, { userId: who.userId, username: who.username });
      } else if (pathname === '/api/store/status') {
        const reqStore = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
        const decision = authorizeRoute(who, session, 'store:status', { storeId: reqStore, path: pathname, method, clock, message: '营业状态开关仅供已授权本店管理员操作' });
        const targetStoreId = resolveScopedStoreId(who, decision, reqStore);
        requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
        authorizeRoute(who, session, 'store:status', { storeId: targetStoreId, path: pathname, method, clock, message: '不能操作其他门店的营业状态' });
        const previousIsOpen = getStoreOps(next, targetStoreId, activeCatalog).isOpen;
        result = setStoreBusinessStatus(next, targetStoreId, body, clock, activeCatalog, who.username);
        auditEntry = {
          session,
          action: 'store.status.change',
          target: `store:${result.storeId}`,
          detail: {
            storeId: result.storeId,
            previousIsOpen,
            isOpen: result.isOpen,
          },
        };
      } else if (pathname === '/api/store/sold-out') {
        const reqStore = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
        const decision = authorizeRoute(who, session, 'store:soldout', { storeId: reqStore, path: pathname, method, clock, message: '商品手动售罄仅供已授权本店账号操作' });
        const targetStoreId = resolveScopedStoreId(who, decision, reqStore);
        requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
        authorizeRoute(who, session, 'store:soldout', { storeId: targetStoreId, path: pathname, method, clock, message: '不能操作其他门店的商品售罄状态' });
        result = setProductSoldOut(next, targetStoreId, body, clock, activeCatalog, who.username);
      } else if (pathname.startsWith('/api/supply/orders/')) {
        const match = pathname.match(/^\/api\/supply\/orders\/([a-f0-9-]+)\/(pay|dispatch|receipt|cancel|approval|discrepancy)$/);
        requireThat(match, '找不到采购接口', 404);
        const [, orderId, action] = match;
        if (action === 'approval') {
          authorizeRoute(who, session, 'procurement:approve', { path: pathname, method, clock, message: '无权审批采购单' });
          try {
            result = supplyApproval(next, orderId, body, clock, activeCatalog, { userId: who.userId, username: who.username });
          } catch (err) {
            if (err instanceof Fault && err.code === 'SELF_APPROVAL_FORBIDDEN') {
              audit.log({
                session,
                action: 'supply.approval.self_blocked',
                target: `supply_order:${err.orderId || orderId}`,
                resourceReference: trustedSystemAuditReference('purchase_order', err.orderId),
                detail: {
                  orderId: err.orderId || orderId,
                  orderNumber: err.orderNumber || null,
                  storeId: err.storeId || null,
                  applicantUserId: err.applicantUserId || null,
                  approverUserId: who.userId || null,
                  decision: body.action,
                  code: 'SELF_APPROVAL_FORBIDDEN',
                  outcome: 'denied',
                },
              });
            }
            throw err;
          }
          auditEntry = {
            session,
            action: body.action === 'approve' ? 'supply.approval.approve' : 'supply.approval.reject',
            target: `supply_order:${result.id}`,
            resourceReference: trustedSystemAuditReference('purchase_order', result.id),
            detail: {
              orderId: result.id,
              orderNumber: result.number,
              storeId: result.storeId,
              decision: body.action,
              approvalStatus: result.approvalStatus,
              hasReason: Boolean(result.approvalReason),
              reasonLength: typeof result.approvalReason === 'string' ? result.approvalReason.length : 0,
              totalFen: result.totalFen,
            },
          };
        } else if (action === 'discrepancy') {
          const neededPerm = body.action === 'offset_confirmed' ? 'procurement:discrepancy_offset' : 'procurement:discrepancy';
          authorizeRoute(who, session, neededPerm, { path: pathname, method, clock, message: '无权处理采购签收差异' });
          result = supplyResolveDiscrepancy(next, orderId, body, clock, activeCatalog, who.username);
        } else if (action === 'dispatch') {
          const routeActions = ['arrive', 'deliver', 'exception'];
          const isOffset = body.action === 'resolve_issue' && (body.refundShortage === true || body.resolution === 'offset_confirmed');
          let logisticsOnly = false;
          if (isOffset) {
            authorizeRoute(who, session, 'procurement:discrepancy_offset', { path: pathname, method, clock, message: '确认差异冲销退款需要财务权限' });
          } else if (routeActions.includes(body.action)) {
            const canFull = hasPermission(who, 'procurement:dispatch');
            const canRoute = hasPermission(who, 'procurement:dispatch_route');
            if (!canFull && !canRoute) {
              authorizeRoute(who, session, 'procurement:dispatch', { path: pathname, method, clock, message: '没有相应的配送操作权限' });
            }
            logisticsOnly = !canFull && canRoute;
          } else {
            authorizeRoute(who, session, 'procurement:dispatch', { path: pathname, method, clock, message: '没有相应的配送操作权限' });
          }
          result = supplyDispatch(next, orderId, body, clock, activeCatalog, who.username);
          if (logisticsOnly) result = publicLogistics(result);
        } else if (action === 'pay') {
          const decision = authorizeRoute(who, session, 'procurement:pay', { path: pathname, method, clock, message: '无权执行采购单付款' });
          const targetStoreId = decision.scopeLevel === SCOPE_LEVELS.ORGANIZATION
            ? null
            : resolveScopedStoreId(who, decision);
          if (decision.scopeLevel !== SCOPE_LEVELS.ORGANIZATION) {
            requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
          }
          result = supplyPayment(next, targetStoreId, orderId, body, clock, activeCatalog);
        } else if (action === 'cancel') {
          const decision = authorizeRoute(who, session, 'procurement:cancel', { path: pathname, method, clock, message: '仅已授权门店可取消自己的采购单' });
          const targetStoreId = resolveScopedStoreId(who, decision);
          requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
          result = supplyCancel(next, targetStoreId, orderId, body, clock, activeCatalog);
        } else {
          const decision = authorizeRoute(who, session, 'procurement:receipt', { path: pathname, method, clock, message: '仅已授权门店可签收自己的采购单' });
          const targetStoreId = resolveScopedStoreId(who, decision);
          requireThat(Boolean(targetStoreId), '缺少有效门店范围', 403);
          result = supplyReceipt(next, targetStoreId, orderId, body, clock, activeCatalog, who.username);
          if (result.applied) {
            const stage = result.receiptStage || result.phase || 'initial';
            acceptProcurementStock(next, result.order, result.accepted, clock, activeCatalog, {
              receiptKey: result.receiptKey,
              receiptStage: stage,
              movementKind: stage === 'reship' ? 'supply_reship_receipt' : 'supply_receipt',
            });
          }
        }
      } else if (pathname === '/api/hq/settle') {
        authorizeRoute(who, session, 'hq:settle', { path: pathname, method, clock, message: '无权执行总部资金结算（需要 hq:settle 财务权限）' });
        const settleDate = body.date ?? day;
        result = { batches: settle(next, settleDate, clock, activeCatalog) };
        auditEntry = {
          session,
          action: 'hq.settle',
          target: `settlement:${settleDate}`,
          resourceReference: trustedSystemAuditReference('settlement', settleDate, { batchIds: result.batches.map(b => b.id) }),
          detail: {
            date: settleDate,
            batchCount: result.batches.length,
            batchIds: result.batches.map(b => b.id),
            totalNetFen: result.batches.reduce((sum, b) => sum + b.netFen, 0),
            simulated: true,
          },
        };
      } else if (pathname === '/api/hq/banner') {
        authorizeRoute(who, session, 'hq:banner', { path: pathname, method, clock, message: '无权修改首页宣传 Banner' });
        result = updateBanner(next, body);
      } else {
        const match = pathname.match(/^\/api\/orders\/([a-f0-9-]+)\/(pay|refund|status)$/);
        requireThat(match, '找不到接口', 404);
        const [, orderId, action] = match;
        if (action === 'pay') {
          if (who.authenticated && who.role === 'customer') {
            authorizeRoute(who, session, 'orders:pay_own', { path: pathname, method, clock });
          } else if (!who.authenticated) {
            if (!auth.demoMode) {
              const err = new Fault('非演示模式下顾客支付须先登录顾客会话', 401);
              err.code = 'CUSTOMER_AUTH_REQUIRED';
              throw err;
            }
          } else {
            authorizeRoute(who, session, 'orders:pay', { path: pathname, method, clock, message: '无权操作零售订单付款' });
          }
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          if (who.authenticated && who.role === 'customer') {
            if (order.channel !== 'mini' || order.customerUserId !== who.userId) {
              const err = new Fault('顾客仅可支付本人账号创建的点单渠道订单', 403);
              err.code = 'ORDER_OWNERSHIP_DENIED';
              throw err;
            }
          } else if (!who.authenticated) {
            const ownMini = order.channel === 'mini' && !order.customerUserId && typeof body.clientId === 'string' && body.clientId === order.clientId;
            if (!ownMini) {
              const err = new Fault('顾客仅可支付本人的点单渠道订单', 403);
              err.code = 'ORDER_OWNERSHIP_DENIED';
              throw err;
            }
          } else {
            authorizeRoute(who, session, 'orders:pay', { storeId: order.storeId, path: pathname, method, clock, message: '无权操作该门店订单付款' });
          }
          // 预留规则：待付款单若已在下单时成功占用库存且未超时，即使门店后续手动售罄该商品，仍允许完成付款。
          consumeRetail(next, order, clock, activeCatalog);
          result = payOrder(next, order, clock);
        } else if (action === 'refund') {
          authorizeRoute(who, session, 'orders:refund', { path: pathname, method, clock, message: '无权执行订单退款（需要 orders:refund 权限）' });
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          authorizeRoute(who, session, 'orders:refund', { storeId: order.storeId, path: pathname, method, clock, message: '不能操作此门店的订单退款' });
          const wasAlreadyRefunded = order.status === 'refunded';
          const priorStatus = wasAlreadyRefunded ? order.refundedFromStatus : order.status;
          result = refundOrder(next, order, clock);
          const restoredNow = restoreRetail(next, result, clock, activeCatalog, { previousStatus: priorStatus });
          if (!wasAlreadyRefunded) {
            result.inventoryRestored = restoredNow;
            result.inventoryReturnReason = restoredNow
              ? 'unmade_auto_restored'
              : (canRestoreRetailOnRefund(result, priorStatus) ? 'no_inventory_debit' : 'prepared_no_auto_restore');
          }
          auditEntry = {
            session,
            action: 'order.refund',
            target: `order:${result.id}`,
            resourceReference: trustedSystemAuditReference('order', result.id),
            detail: {
              orderId: result.id,
              orderNumber: result.number,
              storeId: result.storeId,
              totalFen: result.totalFen,
              priorStatus,
              alreadyRefunded: wasAlreadyRefunded,
              inventoryRestored: Boolean(result.inventoryRestored),
              inventoryReturnReason: result.inventoryReturnReason || null,
            },
          };
        } else {
          authorizeRoute(who, session, 'orders:status', { path: pathname, method, clock, message: '无权推进订单制作状态' });
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          authorizeRoute(who, session, 'orders:status', { storeId: order.storeId, path: pathname, method, clock, message: '不能操作此门店的订单' });
          result = changeStatus(order, body.status, clock);
        }
      }

      persist(resolvedDbPath, next); state = next;
      if (auditEntry) audit.log(auditEntry);
      return json(res, result);
    } catch (error) {
      const isConflict = error instanceof IdempotencyConflictError;
      const status = error instanceof Fault ? error.status : (isConflict ? 409 : 500);
      if (status === 500) console.error(error.message);
      if (!res.headersSent && !res.destroyed) {
        const code = (error instanceof Fault || isConflict) && error.code ? { code: error.code } : {};
        const rateMeta = status === 429 && error instanceof Fault
          ? {
              ...(error.dimension ? { dimension: error.dimension } : {}),
              ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
              ...(error.lockedUntil ? { lockedUntil: error.lockedUntil } : {}),
            }
          : {};
        json(res, { error: statusText[status] || error.message, ...code, ...rateMeta }, status);
      }
    }
  });

  server.storageBackend = resolvedBackend;
  server.storageId = storageId;
  server.sqliteService = sqliteService;
  server.auth = auth;
  server.wechatAuth = wechatAuth;

  server.on('error', () => {
    if (!server.listening) cleanupResources();
  });
  server.on('close', cleanupResources);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8787;
  const cliDb = process.env.DEMO_DB_PATH ? resolve(process.env.DEMO_DB_PATH) : defaultDb;
  let server;
  try {
    server = createDemoServer({ db: cliDb });
  } catch (err) {
    console.error(`启动失败: ${err.message}`);
    process.exit(1);
  }
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.on('error', err => {
    console.error(`服务监听失败: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const actualPort = server.address()?.port ?? port;
    console.log(`河粉工厂｜本地模拟已启动（存储后端：${server.storageBackend}）：`);
    console.log('  顾客点单：http://127.0.0.1:' + actualPort + '/');
    console.log('  门店工作台：http://127.0.0.1:' + actualPort + '/store');
    console.log('  总部运营：http://127.0.0.1:' + actualPort + '/hq');
  });
}
