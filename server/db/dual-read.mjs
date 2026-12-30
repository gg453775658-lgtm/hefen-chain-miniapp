import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { catalog as defaultCatalog } from '../catalog.mjs';
import { bizDate, getStoreOps, safeSub, safeSum } from '../model.mjs';
import { inventoryView } from '../inventory.mjs';
import { supplyPayables, supplyView } from '../supply.mjs';
import { openDatabase } from './connection.mjs';
import { DEFAULT_ORG_ID, createCatalogRepository } from './repositories/catalog.mjs';
import { isReservationExpired, normalizeReservationExpiresAt } from './repositories/inventory.mjs';
import { exportSqliteStateProjection } from './store-service.mjs';

export const STORAGE_BACKENDS = Object.freeze({
  JSON: 'json',
  SQLITE: 'sqlite',
});

export const STORAGE_STATE_FILENAME = 'storage-state.json';
export const STORAGE_STATE_SCHEMA_VERSION = 1;

const RECOVERY_EPOCH_SEQ_RE = /^epoch-(\d+)-/i;

export function normalizeRecoveryEpoch(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseRecoveryEpochSeq(epoch) {
  const norm = normalizeRecoveryEpoch(epoch);
  if (!norm) return 0;
  const m = norm.match(RECOVERY_EPOCH_SEQ_RE);
  if (!m) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function createInitialRecoveryEpoch() {
  return `epoch-0-${randomUUID()}`;
}

export function createNextRecoveryEpoch(priorSeqsOrEpochs = []) {
  let maxSeq = 0;
  for (const item of priorSeqsOrEpochs) {
    if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0) {
      maxSeq = Math.max(maxSeq, item);
    } else if (typeof item === 'string') {
      maxSeq = Math.max(maxSeq, parseRecoveryEpochSeq(item));
    }
  }
  const nextSeq = maxSeq + 1;
  return {
    recoveryEpoch: `epoch-${nextSeq}-${randomUUID()}`,
    recoveryEpochSeq: nextSeq,
  };
}

export { isReservationExpired, normalizeReservationExpiresAt };

export class RollbackGateError extends Error {
  constructor(message, details = {}, code = 'ERR_JSON_ROLLBACK_FORBIDDEN') {
    super(message);
    this.name = 'RollbackGateError';
    this.code = code;
    this.details = details;
  }
}

export class StorageConfigError extends RollbackGateError {
  constructor(message, details = {}, code = 'ERR_STORAGE_CONFIG_MISMATCH') {
    super(message, details, code);
    this.name = 'StorageConfigError';
  }
}

export function deriveStorageStatePath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.trim() === ':memory:') {
    return null;
  }
  return resolve(dirname(resolve(filePath.trim())), STORAGE_STATE_FILENAME);
}

export function readStorageManifest(manifestPath) {
  if (!manifestPath) return null;
  const absPath = resolve(manifestPath);
  if (!existsSync(absPath)) return null;

  let raw;
  try {
    raw = readFileSync(absPath, 'utf8');
  } catch (err) {
    throw new StorageConfigError(
      `无法读取存储绑定状态文件 ${absPath}: ${err.message}`,
      { manifestPath: absPath },
      'ERR_STORAGE_STATE_CORRUPT'
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageConfigError(
      `存储绑定状态文件 ${absPath} JSON 语法损坏，默认拒绝启动以防配置错配或绕过回滚闸门`,
      { manifestPath: absPath },
      'ERR_STORAGE_STATE_CORRUPT'
    );
  }

  const valid =
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    parsed.schema === STORAGE_STATE_SCHEMA_VERSION &&
    typeof parsed.storageId === 'string' &&
    parsed.storageId.trim().length > 0 &&
    (parsed.activeBackend === STORAGE_BACKENDS.JSON || parsed.activeBackend === STORAGE_BACKENDS.SQLITE) &&
    (parsed.jsonPath === null || (typeof parsed.jsonPath === 'string' && parsed.jsonPath.trim().length > 0)) &&
    (parsed.sqlitePath === null || (typeof parsed.sqlitePath === 'string' && parsed.sqlitePath.trim().length > 0)) &&
    typeof parsed.cutoverLocked === 'boolean' &&
    Number.isSafeInteger(parsed.businessWriteCount) &&
    parsed.businessWriteCount >= 0 &&
    (parsed.lastBusinessWriteId === undefined ||
      parsed.lastBusinessWriteId === null ||
      (typeof parsed.lastBusinessWriteId === 'string' && parsed.lastBusinessWriteId.trim().length > 0)) &&
    (parsed.schemaVersion === undefined ||
      parsed.schemaVersion === null ||
      (Number.isSafeInteger(parsed.schemaVersion) && parsed.schemaVersion >= 1)) &&
    (parsed.recoveryEpoch === undefined ||
      parsed.recoveryEpoch === null ||
      (typeof parsed.recoveryEpoch === 'string' && parsed.recoveryEpoch.trim().length > 0)) &&
    (parsed.recoveryEpochSeq === undefined ||
      parsed.recoveryEpochSeq === null ||
      (Number.isSafeInteger(parsed.recoveryEpochSeq) && parsed.recoveryEpochSeq >= 0)) &&
    (parsed.lastRecovery === undefined ||
      parsed.lastRecovery === null ||
      (typeof parsed.lastRecovery === 'object' &&
        !Array.isArray(parsed.lastRecovery) &&
        typeof parsed.lastRecovery.recoveryId === 'string' &&
        parsed.lastRecovery.recoveryId.trim().length > 0)) &&
    (parsed.recoveryHistory === undefined || Array.isArray(parsed.recoveryHistory));

  if (!valid) {
    throw new StorageConfigError(
      `存储绑定状态文件 ${absPath} 结构无效或版本不兼容，默认拒绝启动`,
      { manifestPath: absPath },
      'ERR_STORAGE_STATE_CORRUPT'
    );
  }

  return {
    schema: STORAGE_STATE_SCHEMA_VERSION,
    storageId: parsed.storageId.trim(),
    activeBackend: parsed.activeBackend,
    jsonPath: parsed.jsonPath ? resolve(parsed.jsonPath) : null,
    sqlitePath: parsed.sqlitePath ? resolve(parsed.sqlitePath) : null,
    cutoverLocked: parsed.cutoverLocked,
    businessWriteCount: parsed.businessWriteCount,
    lastBusinessWriteAt: typeof parsed.lastBusinessWriteAt === 'string' ? parsed.lastBusinessWriteAt : null,
    lastBusinessWriteAction: typeof parsed.lastBusinessWriteAction === 'string' ? parsed.lastBusinessWriteAction : null,
    lastBusinessWriteId: typeof parsed.lastBusinessWriteId === 'string' && parsed.lastBusinessWriteId.trim()
      ? parsed.lastBusinessWriteId.trim()
      : null,
    schemaVersion: Number.isSafeInteger(parsed.schemaVersion) && parsed.schemaVersion >= 1
      ? parsed.schemaVersion
      : null,
    recoveryEpoch: normalizeRecoveryEpoch(parsed.recoveryEpoch),
    recoveryEpochSeq: Number.isSafeInteger(parsed.recoveryEpochSeq) && parsed.recoveryEpochSeq >= 0
      ? parsed.recoveryEpochSeq
      : parseRecoveryEpochSeq(parsed.recoveryEpoch),
    lastRecovery: parsed.lastRecovery && typeof parsed.lastRecovery === 'object' ? parsed.lastRecovery : null,
    recoveryHistory: Array.isArray(parsed.recoveryHistory) ? parsed.recoveryHistory : [],
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    manifestPath: absPath,
  };
}

export function writeStorageManifest(manifestPath, manifest) {
  if (!manifestPath) return null;
  const absPath = resolve(manifestPath);
  mkdirSync(dirname(absPath), { recursive: true });
  const payload = {
    schema: STORAGE_STATE_SCHEMA_VERSION,
    storageId: manifest.storageId || randomUUID(),
    activeBackend: manifest.activeBackend,
    jsonPath: manifest.jsonPath ? resolve(manifest.jsonPath) : null,
    sqlitePath: manifest.sqlitePath && manifest.sqlitePath !== ':memory:' ? resolve(manifest.sqlitePath) : null,
    cutoverLocked: Boolean(manifest.cutoverLocked || (manifest.businessWriteCount || 0) > 0),
    businessWriteCount: Number.isSafeInteger(manifest.businessWriteCount) && manifest.businessWriteCount >= 0
      ? manifest.businessWriteCount
      : 0,
    lastBusinessWriteAt: manifest.lastBusinessWriteAt || null,
    lastBusinessWriteAction: manifest.lastBusinessWriteAction || null,
    lastBusinessWriteId: typeof manifest.lastBusinessWriteId === 'string' && manifest.lastBusinessWriteId.trim()
      ? manifest.lastBusinessWriteId.trim()
      : null,
    schemaVersion: Number.isSafeInteger(manifest.schemaVersion) && manifest.schemaVersion >= 1
      ? manifest.schemaVersion
      : null,
    ...(normalizeRecoveryEpoch(manifest.recoveryEpoch)
      ? {
          recoveryEpoch: normalizeRecoveryEpoch(manifest.recoveryEpoch),
          recoveryEpochSeq: Number.isSafeInteger(manifest.recoveryEpochSeq) && manifest.recoveryEpochSeq >= 0
            ? manifest.recoveryEpochSeq
            : parseRecoveryEpochSeq(manifest.recoveryEpoch),
        }
      : {}),
    ...(manifest.lastRecovery && typeof manifest.lastRecovery === 'object'
      ? { lastRecovery: manifest.lastRecovery }
      : {}),
    ...(Array.isArray(manifest.recoveryHistory) && manifest.recoveryHistory.length > 0
      ? { recoveryHistory: manifest.recoveryHistory.slice(-20) }
      : {}),
    updatedAt: manifest.updatedAt || new Date().toISOString(),
  };

  const tmpPath = `${absPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  return { ...payload, manifestPath: absPath };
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
 * 检查 SQLite 数据库（及关联持久化切流状态清单）是否已产生真实业务写入（回滚闸门）。
 * 接受已打开的数据库连接对象或文件路径字符串。
 */
export function inspectRollbackGate(dbOrPath, { orgId = DEFAULT_ORG_ID, manifestPath = null } = {}) {
  const explicitManifest = manifestPath ? readStorageManifest(manifestPath) : null;

  if (!dbOrPath) {
    const manifestLocked = Boolean(explicitManifest?.cutoverLocked || (explicitManifest?.businessWriteCount || 0) > 0);
    return {
      exists: false,
      emptyFile: false,
      hasOrgTable: false,
      hasOrgRow: false,
      locked: manifestLocked,
      rollbackAllowed: !manifestLocked,
      storageId: explicitManifest?.storageId || null,
      sqliteStorageId: null,
      boundJsonPath: explicitManifest?.jsonPath ?? null,
      boundSqlitePath: explicitManifest?.sqlitePath ?? null,
      businessWriteCount: explicitManifest?.businessWriteCount || 0,
      sqliteBusinessWriteCount: 0,
      lastBusinessWriteAt: explicitManifest?.lastBusinessWriteAt || null,
      lastBusinessWriteAction: explicitManifest?.lastBusinessWriteAction || null,
      lastBusinessWriteId: explicitManifest?.lastBusinessWriteId || null,
      sqliteLastBusinessWriteAt: null,
      sqliteLastBusinessWriteAction: null,
      sqliteLastBusinessWriteId: null,
      recoveryEpoch: explicitManifest?.recoveryEpoch || null,
      sqliteRecoveryEpoch: null,
      sqliteRecoveryEpochSeq: 0,
      sqliteSchemaVersion: 0,
      reason: manifestLocked
        ? (
            explicitManifest.businessWriteCount > 0
              ? `持久化切流状态清单已记录 ${explicitManifest.businessWriteCount} 次 SQLite 业务写入，禁止回滚至 JSON 写入路径`
              : '持久化切流状态清单已锁定正式切流保护（即使经过历史恢复或重导亦不得自动解除），禁止回滚至 JSON 写入路径'
          )
        : '未检测到 SQLite 数据库文件，允许使用 JSON 模式',
    };
  }

  let db = null;
  let shouldClose = false;
  let siblingManifest = explicitManifest;
  if (typeof dbOrPath === 'string') {
    const absPath = dbOrPath === ':memory:' ? ':memory:' : resolve(dbOrPath);
    if (!siblingManifest && absPath !== ':memory:') {
      siblingManifest = readStorageManifest(deriveStorageStatePath(absPath));
    }
    if (absPath !== ':memory:' && !existsSync(absPath)) {
      const manifestMatchesTarget = siblingManifest && (!siblingManifest.sqlitePath || siblingManifest.sqlitePath === absPath);
      const manifestLocked = Boolean(
        manifestMatchesTarget && (siblingManifest.cutoverLocked || siblingManifest.businessWriteCount > 0)
      );
      return {
        exists: false,
        emptyFile: false,
        hasOrgTable: false,
        hasOrgRow: false,
        locked: manifestLocked,
        rollbackAllowed: !manifestLocked,
        storageId: manifestMatchesTarget ? siblingManifest.storageId : null,
        sqliteStorageId: null,
        boundJsonPath: manifestMatchesTarget ? siblingManifest.jsonPath : null,
        boundSqlitePath: manifestMatchesTarget ? siblingManifest.sqlitePath : null,
        businessWriteCount: manifestLocked ? siblingManifest.businessWriteCount : 0,
        sqliteBusinessWriteCount: 0,
        lastBusinessWriteAt: manifestLocked ? siblingManifest.lastBusinessWriteAt : null,
        lastBusinessWriteAction: manifestLocked ? siblingManifest.lastBusinessWriteAction : null,
        lastBusinessWriteId: manifestLocked ? siblingManifest.lastBusinessWriteId : null,
        sqliteLastBusinessWriteAt: null,
        sqliteLastBusinessWriteAction: null,
        sqliteLastBusinessWriteId: null,
        recoveryEpoch: manifestMatchesTarget ? siblingManifest.recoveryEpoch : null,
        sqliteRecoveryEpoch: null,
        sqliteRecoveryEpochSeq: 0,
        sqliteSchemaVersion: 0,
        sqlitePath: absPath,
        reason: manifestLocked
          ? `持久化切流状态清单（${siblingManifest.manifestPath}）已锁定切流且关联 SQLite（${absPath}）已产生业务写入，禁止回滚至 JSON`
          : 'SQLite 数据库文件尚未创建，允许使用 JSON 模式',
      };
    }
    if (absPath !== ':memory:') {
      let fileSize = 0;
      try {
        fileSize = statSync(absPath).size;
      } catch (err) {
        throw new StorageConfigError(
          `无法检查 SQLite 数据库文件 ${absPath}: ${err.message}`,
          { sqlitePath: absPath },
          'ERR_SQLITE_DB_INVALID'
        );
      }
      if (fileSize === 0) {
        const manifestMatchesTarget = siblingManifest && (!siblingManifest.sqlitePath || siblingManifest.sqlitePath === absPath);
        const manifestLocked = Boolean(
          manifestMatchesTarget && (siblingManifest.cutoverLocked || siblingManifest.businessWriteCount > 0)
        );
        return {
          exists: true,
          emptyFile: true,
          hasOrgTable: false,
          hasOrgRow: false,
          locked: manifestLocked,
          rollbackAllowed: !manifestLocked,
          storageId: manifestMatchesTarget ? siblingManifest.storageId : null,
          sqliteStorageId: null,
          boundJsonPath: manifestMatchesTarget ? siblingManifest.jsonPath : null,
          boundSqlitePath: manifestMatchesTarget ? siblingManifest.sqlitePath : null,
          businessWriteCount: manifestLocked ? siblingManifest.businessWriteCount : 0,
          sqliteBusinessWriteCount: 0,
          lastBusinessWriteAt: manifestLocked ? siblingManifest.lastBusinessWriteAt : null,
          lastBusinessWriteAction: manifestLocked ? siblingManifest.lastBusinessWriteAction : null,
          lastBusinessWriteId: manifestLocked ? siblingManifest.lastBusinessWriteId : null,
          sqliteLastBusinessWriteAt: null,
          sqliteLastBusinessWriteAction: null,
          sqliteLastBusinessWriteId: null,
          recoveryEpoch: manifestMatchesTarget ? siblingManifest.recoveryEpoch : null,
          sqliteRecoveryEpoch: null,
          sqliteRecoveryEpochSeq: 0,
          sqliteSchemaVersion: 0,
          sqlitePath: absPath,
          reason: manifestLocked
            ? `检测到 SQLite 数据库文件（${absPath}）为空文件（0 字节），且持久化切流状态清单已锁定切流，禁止回滚或自动初始化空库`
            : 'SQLite 数据库文件为空文件，尚未初始化业务表',
        };
      }
    }
    try {
      db = openDatabase({ path: absPath });
    } catch (err) {
      throw new StorageConfigError(
        `SQLite 数据库文件 ${absPath} 损坏或无法打开，拒绝启动：${err.message}`,
        { sqlitePath: absPath },
        'ERR_SQLITE_DB_INVALID'
      );
    }
    shouldClose = true;
  } else {
    db = dbOrPath;
    if (!siblingManifest && db.path && db.path !== ':memory:') {
      siblingManifest = readStorageManifest(deriveStorageStatePath(db.path));
    }
  }

  try {
    const hasMigrationsTable = db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    ).length > 0;
    const sqliteSchemaVersion = hasMigrationsTable
      ? Number(db.get('SELECT COALESCE(MAX(version), 0) AS ver FROM schema_migrations')?.ver ?? 0)
      : 0;

    const hasOrgTable = db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'organizations'"
    ).length > 0;
    if (!hasOrgTable) {
      const manifestMatchesTarget = Boolean(
        siblingManifest && (!siblingManifest.sqlitePath || siblingManifest.sqlitePath === db.path)
      );
      const manifestLocked = Boolean(
        manifestMatchesTarget && (siblingManifest.cutoverLocked || siblingManifest.businessWriteCount > 0)
      );
      return {
        exists: true,
        emptyFile: false,
        hasOrgTable: false,
        hasOrgRow: false,
        locked: manifestLocked,
        rollbackAllowed: !manifestLocked,
        storageId: manifestMatchesTarget ? siblingManifest.storageId : null,
        sqliteStorageId: null,
        boundJsonPath: manifestMatchesTarget ? siblingManifest.jsonPath : null,
        boundSqlitePath: manifestMatchesTarget ? siblingManifest.sqlitePath : null,
        businessWriteCount: manifestLocked ? siblingManifest.businessWriteCount : 0,
        sqliteBusinessWriteCount: 0,
        lastBusinessWriteAt: manifestLocked ? siblingManifest.lastBusinessWriteAt : null,
        lastBusinessWriteAction: manifestLocked ? siblingManifest.lastBusinessWriteAction : null,
        lastBusinessWriteId: manifestLocked ? siblingManifest.lastBusinessWriteId : null,
        sqliteLastBusinessWriteAt: null,
        sqliteLastBusinessWriteAction: null,
        sqliteLastBusinessWriteId: null,
        recoveryEpoch: manifestMatchesTarget ? siblingManifest.recoveryEpoch : null,
        sqliteRecoveryEpoch: null,
        sqliteRecoveryEpochSeq: 0,
        sqliteSchemaVersion,
        sqlitePath: db.path,
        reason: manifestLocked
          ? `检测到 SQLite 数据库（${db.path}）缺少业务表，但持久化切流状态清单已锁定切流，禁止回滚或自动初始化空库`
          : 'SQLite 尚未初始化业务表，允许回退 JSON',
      };
    }

    const orgRow = db.get('SELECT id FROM organizations WHERE id = ?', [orgId]);
    const hasOrgRow = Boolean(orgRow);
    const catRepo = createCatalogRepository(db);
    const meta = hasOrgRow ? catRepo.getOrganizationMetadata(orgId) : {};
    const sqliteStorageId = typeof meta.storageId === 'string' && meta.storageId.trim() ? meta.storageId.trim() : null;
    const sqliteWrites = Number.isSafeInteger(meta.businessWriteCount) && meta.businessWriteCount >= 0
      ? meta.businessWriteCount
      : 0;
    const sqliteCutoverLocked = Boolean(meta.cutoverLocked || sqliteWrites > 0);
    const sqliteRecoveryEpoch = normalizeRecoveryEpoch(meta.recoveryEpoch);
    const sqliteRecoveryEpochSeq = Number.isSafeInteger(meta.recoveryEpochSeq) && meta.recoveryEpochSeq >= 0
      ? meta.recoveryEpochSeq
      : parseRecoveryEpochSeq(sqliteRecoveryEpoch);
    const sqliteLastRecovery = meta.lastRecovery && typeof meta.lastRecovery === 'object' && !Array.isArray(meta.lastRecovery)
      ? meta.lastRecovery
      : null;
    const sqliteLastBusinessWriteAt = typeof meta.lastBusinessWriteAt === 'string' && meta.lastBusinessWriteAt.trim()
      ? meta.lastBusinessWriteAt.trim()
      : null;
    const sqliteLastBusinessWriteAction = typeof meta.lastBusinessWriteAction === 'string' && meta.lastBusinessWriteAction.trim()
      ? meta.lastBusinessWriteAction.trim()
      : null;
    const sqliteLastBusinessWriteId = typeof meta.lastBusinessWriteId === 'string' && meta.lastBusinessWriteId.trim()
      ? meta.lastBusinessWriteId.trim()
      : null;
    const manifestApplies = Boolean(
      siblingManifest &&
      (!siblingManifest.sqlitePath || siblingManifest.sqlitePath === db.path) &&
      (!sqliteStorageId || siblingManifest.storageId === sqliteStorageId)
    );
    const businessWriteCount = manifestApplies
      ? Math.max(sqliteWrites, siblingManifest.businessWriteCount || 0)
      : sqliteWrites;
    const locked = sqliteCutoverLocked || businessWriteCount > 0 || Boolean(manifestApplies && siblingManifest.cutoverLocked);
    const lastBusinessWriteAt = sqliteLastBusinessWriteAt || (manifestApplies ? siblingManifest.lastBusinessWriteAt : null) || null;
    const lastBusinessWriteAction = sqliteLastBusinessWriteAction || (manifestApplies ? siblingManifest.lastBusinessWriteAction : null) || null;
    const lastBusinessWriteId = sqliteLastBusinessWriteId || (manifestApplies ? siblingManifest.lastBusinessWriteId : null) || null;

    return {
      exists: true,
      emptyFile: false,
      hasOrgTable: true,
      hasOrgRow,
      locked,
      rollbackAllowed: !locked,
      storageId: sqliteStorageId || (manifestApplies ? siblingManifest.storageId : null),
      sqliteStorageId,
      sqliteCutoverLocked,
      recoveryEpoch: sqliteRecoveryEpoch || (manifestApplies ? siblingManifest.recoveryEpoch : null),
      sqliteRecoveryEpoch,
      sqliteRecoveryEpochSeq,
      sqliteLastRecovery,
      boundJsonPath: typeof meta.boundJsonPath === 'string' && meta.boundJsonPath.trim() ? resolve(meta.boundJsonPath) : null,
      boundSqlitePath: typeof meta.boundSqlitePath === 'string' && meta.boundSqlitePath.trim() ? resolve(meta.boundSqlitePath) : null,
      businessWriteCount,
      sqliteBusinessWriteCount: sqliteWrites,
      lastBusinessWriteAt,
      lastBusinessWriteAction,
      lastBusinessWriteId,
      sqliteLastBusinessWriteAt,
      sqliteLastBusinessWriteAction,
      sqliteLastBusinessWriteId,
      sqliteSchemaVersion,
      sqlitePath: db.path,
      reason: locked
        ? (
            businessWriteCount > 0
              ? `SQLite 数据库（${db.path}）已产生 ${businessWriteCount} 次业务写入（最近一次：${lastBusinessWriteAction || 'unknown'} @ ${lastBusinessWriteAt || 'unknown'}），禁止回滚至 JSON 写入路径以防双写脑裂与丢单`
              : `SQLite 环境（${db.path}）已锁定正式切流保护（即使经过历史恢复或重导亦不得自动解除），禁止回滚至 JSON 写入路径`
          )
        : 'SQLite 尚未产生业务写入，允许安全回退至 JSON',
    };
  } catch (err) {
    if (err instanceof StorageConfigError) throw err;
    throw new StorageConfigError(
      `读取 SQLite 数据库（${db?.path || dbOrPath}）元数据失败，拒绝启动：${err.message}`,
      { sqlitePath: db?.path || (typeof dbOrPath === 'string' ? dbOrPath : null) },
      'ERR_SQLITE_DB_INVALID'
    );
  } finally {
    if (shouldClose && db) {
      db.close();
    }
  }
}

/**
 * JSON 模式启动闸门检查：若检测到关联 SQLite 库或切流清单已锁定业务写入，默认拒绝回退 JSON。
 * 仅在紧急人工演练显式设置 ALLOW_UNSAFE_JSON_ROLLBACK=1 时放行。
 */
export function assertJsonRollbackAllowed(
  sqlitePath,
  env = process.env,
  { orgId = DEFAULT_ORG_ID, manifestPath = null, precomputedGate = null } = {}
) {
  const gate = precomputedGate ?? inspectRollbackGate(sqlitePath, { orgId, manifestPath });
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
 * 从统一状态结构（JSON state 或 SQLite 投影 state）抽取标准化汇总对账摘要（第 1 层：汇总层），
 * 供批次 C 双读校验与批次 D 导入后勾稽复用。
 */
export function summarizeDomainState(state, { catalog = defaultCatalog, now = new Date() } = {}) {
  const stores = catalog.stores || [];
  const orders = state.orders || [];
  const ledger = state.ledger || [];
  const batches = state.batches || [];
  const reversals = state.reversals === undefined ? [] : state.reversals;
  if (!Array.isArray(reversals)) throw new TypeError('冲正子账投影应为数组');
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

  const reversalSummary = {
    count: reversals.length,
    signedFen: safeSum(reversals.map(r=>r.deltaFen),'冲正子账净额汇总'),
    byStore: Object.fromEntries(stores.map(s=> {
      const rows=reversals.filter(r=>r.storeId===s.id);
      return [s.id,{count:rows.length,signedFen:safeSum(rows.map(r=>r.deltaFen),'门店冲正子账净额')}];
    })),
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
    const snap = state.inventory?.[s.id]?.balanceSnapshot || null;
    const expActive = state.inventory?.[s.id]?.expiredActiveReservations || {};
    const resolveBalTriple = (ingId, fallbackOnHand, fallbackHeld, fallbackAvail) => {
      if (!snap || !snap[ingId]) {
        return { onHandQty: fallbackOnHand, heldQty: fallbackHeld, availableQty: fallbackAvail };
      }
      const b = snap[ingId];
      const expired = Number(expActive[ingId] || 0);
      return {
        onHandQty: b.onHandQty,
        heldQty: b.reservedQty - expired,
        availableQty: b.availableQty + expired,
      };
    };
    const riceTriple = resolveBalTriple('rice-pho', inv.riceGrams, inv.heldRiceGrams, inv.availableRiceGrams);
    inventorySummary[s.id] = {
      riceGrams: riceTriple.onHandQty,
      heldRiceGrams: riceTriple.heldQty,
      availableRiceGrams: riceTriple.availableQty,
      ingredients: Object.fromEntries(
        inv.ingredients.map(i => {
          const t = resolveBalTriple(i.ingredientId, i.stockQty, i.heldQty, i.availableQty);
          return [
            i.ingredientId,
            { stockQty: t.onHandQty, heldQty: t.heldQty, availableQty: t.availableQty },
          ];
        })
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
    reversals: reversalSummary,
    procurement: procurementSummary,
    inventory: inventorySummary,
    wallets: walletSummary,
  };
}

function cmpStr(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function normalizeReceiptRows(rows) {
  if (!Array.isArray(rows)) return null;
  return rows
    .map(r => ({ productId: r.productId || '', acceptedQty: Number(r.acceptedQty ?? 0) }))
    .sort((a, b) => cmpStr(a.productId, b.productId));
}

/**
 * 从统一状态结构抽取逐单、逐流水、门店、营业日期与结算归属明细（第 2 层：明细层），
 * 与 summarizeDomainState 组成「汇总 + 明细」双层双读校验，彻底拦截金额汇总相同但
 * 营业日期、门店归属、单据状态或结算批次归属漂移的隐蔽不一致。
 */
export function extractDomainDetails(state, { catalog = defaultCatalog, now = new Date() } = {}) {
  const cloned = structuredClone(state);
  const stores = catalog.stores || [];
  const orders = cloned.orders || [];
  const ledger = cloned.ledger || [];
  const batches = cloned.batches || [];
  const reversals=cloned.reversals===undefined?[]:cloned.reversals;
  if(!Array.isArray(reversals)) throw new TypeError('冲正子账投影应为数组');

  const orderById = new Map(orders.map(o => [o.id, o]));
  const batchById = new Map(batches.map(b => [b.id, b]));
  const ledgerById = new Map(ledger.map(r => [r.id, r]));

  // 1) 逐单明细（零售订单）：单号/门店/渠道/就餐/状态/金额/营业日期/付款营业日期/退款营业日期/明细行
  const orderDetails = orders
    .map(o => ({
      number: o.number || '',
      storeId: o.storeId || '',
      clientId: o.clientId || '',
      requestId: o.requestId || '',
      channel: o.channel || '',
      diningType: o.diningType || 'pickup',
      tableNo: o.tableNo ?? null,
      pickupNo: o.pickupNo ?? null,
      status: o.status || '',
      totalFen: o.totalFen ?? 0,
      businessDate: o.businessDate || null,
      paidBusinessDate: o.paidBusinessDate || null,
      refundedBusinessDate: o.refundedBusinessDate || null,
      refundedFromStatus: o.refundedFromStatus || null,
      note: o.note || '',
      items: (o.items || []).map(item => ({
        productId: item.productId || '',
        sizeId: item.sizeId || '',
        toppingIds: [...(item.toppingIds || [])].sort(cmpStr),
        qty: item.qty ?? 0,
        unitFen: item.unitFen ?? 0,
        totalFen: item.totalFen ?? 0,
      })),
    }))
    .sort((a, b) => (
      cmpStr(a.number, b.number) ||
      cmpStr(a.storeId, b.storeId) ||
      cmpStr(a.businessDate, b.businessDate) ||
      cmpStr(a.clientId, b.clientId) ||
      cmpStr(a.requestId, b.requestId)
    ));

  // 2) 逐流水明细（零售账本）：订单号/门店/类型/金额/营业日期/结算归属（指向具体门店+结算日并核对双向引用）
  const ledgerDetails = ledger
    .map(row => {
      const linkedOrder = orderById.get(row.orderId);
      const orderNumber = row.orderNumber || linkedOrder?.number || '';
      let settlementRef = null;
      if (row.allocatedBatchId) {
        const batch = batchById.get(row.allocatedBatchId);
        const batchListsEntry = Boolean(batch && Array.isArray(batch.entries) && batch.entries.includes(row.id));
        const storeMatches = Boolean(batch && batch.storeId === row.storeId);
        if (batch && batchListsEntry && storeMatches) {
          settlementRef = `${batch.storeId}:${batch.date}`;
        } else {
          settlementRef = `INVALID:${row.allocatedBatchId}`;
        }
      }
      return {
        orderNumber,
        storeId: row.storeId || '',
        type: row.type || '',
        amountFen: row.amountFen ?? 0,
        businessDate: row.businessDate || null,
        allocated: Boolean(row.allocatedBatchId),
        settlementRef,
      };
    })
    .sort((a, b) => (
      cmpStr(a.orderNumber, b.orderNumber) ||
      cmpStr(a.type, b.type) ||
      cmpStr(a.storeId, b.storeId) ||
      cmpStr(a.businessDate, b.businessDate) ||
      (a.amountFen - b.amountFen) ||
      cmpStr(a.settlementRef, b.settlementRef)
    ));

  // 3) 逐结算批次明细：门店/结算日/首笔流水营业日/各金额分项/状态/归属流水明细键清单
  const batchDetails = batches
    .map(batch => {
      const entryKeys = (Array.isArray(batch.entries) ? batch.entries : [])
        .map(entryId => {
          const entry = ledgerById.get(entryId);
          if (!entry) return `MISSING:${entryId}`;
          const linkedOrder = orderById.get(entry.orderId);
          const orderNumber = entry.orderNumber || linkedOrder?.number || '';
          const backLinkOk = entry.allocatedBatchId === batch.id;
          return `${entry.storeId}|${orderNumber}|${entry.type}|${entry.businessDate || ''}|${entry.amountFen}${backLinkOk ? '' : '|UNLINKED'}`;
        })
        .sort(cmpStr);
      return {
        storeId: batch.storeId || '',
        date: batch.date || null,
        businessDate: batch.businessDate || null,
        salesFen: batch.salesFen ?? 0,
        refundsFen: batch.refundsFen ?? 0,
        feeFen: batch.feeFen ?? 0,
        netFen: batch.netFen ?? 0,
        status: batch.status || '',
        entryCount: entryKeys.length,
        entryKeys,
      };
    })
    .sort((a, b) => (
      cmpStr(a.storeId, b.storeId) ||
      cmpStr(a.date, b.date) ||
      cmpStr(a.businessDate, b.businessDate)
    ));

  // 4) 逐采购单明细：采购单号/门店/请求号/营业日/送达日/审批/支付/配送/签收/补发签收/差异单
  const hydratedSupply = supplyView(cloned, null, now, catalog).orders || [];
  const poById = new Map(hydratedSupply.map(po => [po.id, po]));
  const procurementDetails = hydratedSupply
    .map(po => ({
      number: po.number || '',
      storeId: po.storeId || '',
      requestId: po.requestId || '',
      businessDate: po.businessDate || null,
      deliveryDate: po.deliveryDate || null,
      totalFen: po.totalFen ?? 0,
      approvalStatus: po.approvalStatus || '',
      paymentStatus: po.paymentStatus || '',
      paymentMethod: po.paymentMethod ?? null,
      deliveryStatus: po.deliveryStatus || '',
      items: (po.items || [])
        .map(item => ({
          productId: item.productId || '',
          qty: item.qty ?? 0,
          unitFen: item.unitFen ?? 0,
          totalFen: item.totalFen ?? 0,
        }))
        .sort((a, b) => cmpStr(a.productId, b.productId)),
      receipt: normalizeReceiptRows(po.receipt),
      reshipReceipt: normalizeReceiptRows(po.reshipReceipt),
      discrepancy: po.discrepancy
        ? {
            type: po.discrepancy.type || '',
            status: po.discrepancy.status || '',
            amountFen: po.discrepancy.amountFen ?? 0,
            refundFen: po.discrepancy.refundFen ?? 0,
            items: (po.discrepancy.items || [])
              .map(di => ({
                productId: di.productId || '',
                orderedQty: di.orderedQty ?? 0,
                acceptedQty: di.acceptedQty ?? 0,
                diffQty: di.diffQty ?? 0,
                diffFen: di.diffFen ?? 0,
              }))
              .sort((a, b) => cmpStr(a.productId, b.productId)),
          }
        : null,
    }))
    .sort((a, b) => (
      cmpStr(a.number, b.number) ||
      cmpStr(a.storeId, b.storeId) ||
      cmpStr(a.requestId, b.requestId)
    ));

  // 5) 门店钱包流水与全量入库批次明细（直接读取完整批次数据，绝不复用仅含最近 50 条的展示视图）
  const walletDetails = {};
  const inventoryBatchDetails = {};
  for (const s of stores) {
    const sv = supplyView(cloned, s.id, now, catalog);
    const walletEntries = (sv.wallet?.entries || [])
      .map(e => ({
        poNumber: poById.get(e.orderId)?.number || e.orderId || '',
        kind: e.kind || '',
        amountFen: e.amountFen ?? 0,
      }))
      .sort((a, b) => (
        cmpStr(a.poNumber, b.poNumber) ||
        cmpStr(a.kind, b.kind) ||
        (a.amountFen - b.amountFen)
      ));
    walletDetails[s.id] = {
      balanceFen: sv.wallet?.balanceFen ?? 0,
      entries: walletEntries,
    };
  }

  const allInventoryStoreIds = [...new Set([
    ...stores.map(s => s.id),
    ...Object.keys(cloned.inventory || {}),
  ])].sort(cmpStr);
  const inventoryHoldDetails = {};
  const nowMs = now.getTime();
  for (const storeId of allInventoryStoreIds) {
    const rawHolds = cloned.inventory?.[storeId]?.holds && typeof cloned.inventory[storeId].holds === 'object'
      ? cloned.inventory[storeId].holds
      : {};
    const holdRows = [];
    for (const [orderId, hold] of Object.entries(rawHolds)) {
      if (!hold || typeof hold !== 'object') continue;
      const baseExp = normalizeReservationExpiresAt(hold.expiresAt);
      if (!baseExp || baseExp.ms <= nowMs) {
        continue;
      }
      const linkedOrder = orderById.get(orderId);
      const orderRef = linkedOrder
        ? (linkedOrder.storeId === storeId
            ? `${linkedOrder.storeId}:${linkedOrder.number}`
            : `CROSS_STORE:${linkedOrder.storeId}:${linkedOrder.number}`)
        : `UNRESOLVED:${orderId}`;
      const itemExpMap = hold.itemExpiresAt && typeof hold.itemExpiresAt === 'object' ? hold.itemExpiresAt : null;
      const resolveItemExpIso = ingId => {
        const raw = itemExpMap && Object.prototype.hasOwnProperty.call(itemExpMap, ingId)
          ? itemExpMap[ingId]
          : hold.expiresAt;
        const norm = normalizeReservationExpiresAt(raw);
        return norm ? norm.iso : null;
      };
      if (Number.isSafeInteger(hold.grams) && hold.grams > 0) {
        holdRows.push({
          storeId,
          orderRef,
          ingredientId: 'rice-pho',
          qty: hold.grams,
          expiresAt: resolveItemExpIso('rice-pho'),
        });
      }
      if (hold.ingredients && typeof hold.ingredients === 'object') {
        for (const [ingId, qty] of Object.entries(hold.ingredients)) {
          if (Number.isSafeInteger(qty) && qty > 0) {
            holdRows.push({
              storeId,
              orderRef,
              ingredientId: ingId,
              qty,
              expiresAt: resolveItemExpIso(ingId),
            });
          }
        }
      }
    }
    inventoryHoldDetails[storeId] = holdRows.sort((a, b) => (
      cmpStr(a.orderRef, b.orderRef) ||
      cmpStr(a.ingredientId, b.ingredientId) ||
      (a.qty - b.qty) ||
      cmpStr(a.expiresAt, b.expiresAt)
    ));

    const rawBatches = Array.isArray(cloned.inventory?.[storeId]?.batches)
      ? cloned.inventory[storeId].batches
      : [];
    inventoryBatchDetails[storeId] = rawBatches
      .map(b => {
        const linkedPo = b?.orderId ? poById.get(b.orderId) : null;
        const orderRef = linkedPo
          ? (linkedPo.storeId === storeId
              ? `${linkedPo.storeId}:${linkedPo.number}`
              : `CROSS_STORE:${linkedPo.storeId}:${linkedPo.number}`)
          : (b?.orderId ? `UNRESOLVED:${b.orderId}` : null);
        return {
          storeId,
          batchNo: b?.batchNo || '',
          receiptStage: b?.receiptStage || 'initial',
          productId: b?.productId || '',
          orderRef,
          qty: b?.qty ?? 0,
          receivedQty: b?.receivedQty ?? b?.qty ?? 0,
          productionDate: b?.productionDate || null,
          expiryDate: b?.expiryDate || null,
          shelfLifeDays: b?.shelfLifeDays ?? 0,
        };
      })
      .sort((a, b) => (
        cmpStr(a.batchNo, b.batchNo) ||
        cmpStr(a.productId, b.productId) ||
        cmpStr(a.receiptStage, b.receiptStage) ||
        cmpStr(a.orderRef, b.orderRef) ||
        cmpStr(a.productionDate, b.productionDate) ||
        cmpStr(a.expiryDate, b.expiryDate) ||
        (a.qty - b.qty) ||
        (a.receivedQty - b.receivedQty)
      ));
  }

  return {
    orders: orderDetails,
    ledger: ledgerDetails,
    batches: batchDetails,
    reversals: reversals.map(r=>({
      id:r.id, originalBatchId:r.originalBatchId, organizationId:r.organizationId, storeId:r.storeId,
      deltaFen:r.deltaFen, businessDate:r.businessDate, actorUserId:r.actorUserId, reasonCode:r.reasonCode,
      isSimulated:r.isSimulated, createdAt:r.createdAt,
    })).sort((a,b)=>cmpStr(a.id,b.id)),
    procurement: procurementDetails,
    wallets: walletDetails,
    inventoryBatches: inventoryBatchDetails,
    inventoryHolds: inventoryHoldDetails,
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
 * 双读校验核心函数（汇总 + 明细双层核对）：
 * 1) 汇总层（summarizeDomainState）：比对全连锁及门店汇总口径；
 * 2) 明细层（extractDomainDetails）：逐单、逐流水、门店、营业日期、结算归属、采购、钱包与批次核对；
 * 仅当汇总层与明细层全部零差异时 matched === true。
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
  const summaryDiffs = collectDiffs(jsonSummary, sqliteSummary);

  const jsonDetails = extractDomainDetails(jsonState, { catalog, now });
  const sqliteDetails = extractDomainDetails(sqliteProjection, { catalog, now });
  const detailDiffs = collectDiffs(jsonDetails, sqliteDetails, 'details');

  const diffs = [...summaryDiffs, ...detailDiffs];
  const summaryMatched = summaryDiffs.length === 0;
  const detailsMatched = detailDiffs.length === 0;

  return {
    matched: summaryMatched && detailsMatched,
    summaryMatched,
    detailsMatched,
    diffCount: diffs.length,
    summaryDiffCount: summaryDiffs.length,
    detailDiffCount: detailDiffs.length,
    checkedAt: now.toISOString(),
    businessDate: bizDate(now),
    summary: {
      json: jsonSummary,
      sqlite: sqliteSummary,
    },
    details: {
      json: jsonDetails,
      sqlite: sqliteDetails,
    },
    diffs,
  };
}
