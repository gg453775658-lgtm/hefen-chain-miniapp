import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_SQLITE_DB_PATH = resolve(root, '.data/xunwei.sqlite');
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const MIN_BUSY_TIMEOUT_MS = 100;
export const MAX_BUSY_TIMEOUT_MS = 30000;
export const DEFAULT_INIT_RETRY_BASE_MS = 10;
export const DEFAULT_INIT_RETRY_MAX_DELAY_MS = 100;
export const REQUIRED_NODE_VERSION_NOTE =
  'Node.js >= 22.13.0（推荐 CI 验证的 Node 22 最新维护版或 Node 24+；Node 22.5–22.12 需启用 --experimental-sqlite）';

const SQLITE_BUSY_PRIMARY_CODE = 5;
const SQLITE_LOCKED_PRIMARY_CODE = 6;
const SQLITE_BUSY_MESSAGE_RE =
  /\b(?:SQLITE_BUSY(?:_[A-Z]+)?|SQLITE_LOCKED(?:_[A-Z]+)?)\b|database (?:is|table is|schema is) locked/i;
const RETRYABLE_WAL_MODE = Symbol('retryableWalMode');
const SYNC_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  const duration = Math.floor(Number(ms));
  if (!Number.isFinite(duration) || duration <= 0) return;
  Atomics.wait(SYNC_SLEEP_VIEW, 0, 0, duration);
}

export function isSqliteBusyError(err) {
  if (!err || typeof err !== 'object') return false;
  const errcode = Number(err.errcode);
  if (Number.isInteger(errcode) && errcode > 0) {
    const primary = errcode & 0xff;
    return primary === SQLITE_BUSY_PRIMARY_CODE || primary === SQLITE_LOCKED_PRIMARY_CODE;
  }
  const errstr = typeof err.errstr === 'string' ? err.errstr : '';
  const message = typeof err.message === 'string' ? err.message : '';
  return SQLITE_BUSY_MESSAGE_RE.test(errstr) || SQLITE_BUSY_MESSAGE_RE.test(message);
}

/**
 * 针对 SQLite 初始化/元数据阶段的瞬时忙锁（如多进程首开 WAL 模式转换触发的锁升级 SQLITE_BUSY）
 * 执行带指数退避与随机抖动的有界同步重试，总等待时长严格受 maxWaitMs（与 busyTimeoutMs 对齐）约束。
 * 非忙锁错误立即抛出，不吞错、不无限重试。
 */
export function retryOnSqliteBusy(fn, options = {}) {
  const {
    maxWaitMs = DEFAULT_BUSY_TIMEOUT_MS,
    baseDelayMs = DEFAULT_INIT_RETRY_BASE_MS,
    maxDelayMs = DEFAULT_INIT_RETRY_MAX_DELAY_MS,
    shouldRetry = isSqliteBusyError,
    nowMs = () => performance.now(),
    sleep = sleepSync,
    random = Math.random,
  } = options;

  const budgetMs = Math.max(0, Number(maxWaitMs) || 0);
  const startMs = nowMs();
  const deadlineMs = startMs + budgetMs;

  let attempt = 0;
  for (;;) {
    const remainingBeforeAttempt = Math.max(0, Math.ceil(deadlineMs - nowMs()));
    try {
      return fn({ attempt, remainingMs: remainingBeforeAttempt });
    } catch (err) {
      if (!shouldRetry(err)) {
        throw err;
      }
      const remainingMs = deadlineMs - nowMs();
      if (remainingMs < 1) {
        throw err;
      }
      const cappedStep = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(attempt, 6)));
      const rawRandom = Number(random());
      const boundedRandom = Number.isFinite(rawRandom) ? Math.max(0, Math.min(1, rawRandom)) : 0.5;
      const jitterRatio = 0.5 + boundedRandom * 0.5;
      const delayMs = Math.max(1, Math.min(Math.ceil(cappedStep * jitterRatio), Math.floor(remainingMs)));
      sleep(delayMs);
      attempt += 1;
    }
  }
}

let cachedBuiltinSqlite = null;
let cachedBuiltinSqliteError = null;
try {
  cachedBuiltinSqlite = await import('node:sqlite');
} catch (err) {
  cachedBuiltinSqliteError = err;
}

export class SqliteUnavailableError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SqliteUnavailableError';
    this.code = 'ERR_SQLITE_UNAVAILABLE';
  }
}

export function assertSqliteAvailable({
  sqliteModule = cachedBuiltinSqlite,
  loadError = cachedBuiltinSqliteError,
  nodeVersion = process.version,
} = {}) {
  if (!sqliteModule || typeof sqliteModule.DatabaseSync !== 'function') {
    const detail = loadError && loadError.message ? `（底层错误：${loadError.message}）` : '';
    throw new SqliteUnavailableError(
      `内置模块 node:sqlite 不可用，拒绝静默降级。当前 Node.js 版本：${nodeVersion}；所需版本：${REQUIRED_NODE_VERSION_NOTE}${detail}`,
      loadError || undefined
    );
  }
  return sqliteModule;
}

export function resolveDatabasePath(dbPath, env = process.env) {
  const candidate =
    dbPath !== undefined && dbPath !== null && String(dbPath).trim() !== ''
      ? String(dbPath).trim()
      : (env.XUNWEI_DB_PATH && env.XUNWEI_DB_PATH.trim()) ||
        (env.SQLITE_DB_PATH && env.SQLITE_DB_PATH.trim()) ||
        DEFAULT_SQLITE_DB_PATH;
  if (candidate === ':memory:') return ':memory:';
  return resolve(candidate);
}

export function normalizeBusyTimeoutMs(value) {
  const raw = value === undefined || value === null ? DEFAULT_BUSY_TIMEOUT_MS : Number(value);
  if (
    !Number.isSafeInteger(raw) ||
    raw < MIN_BUSY_TIMEOUT_MS ||
    raw > MAX_BUSY_TIMEOUT_MS
  ) {
    throw new RangeError(
      `busyTimeoutMs 必须为 ${MIN_BUSY_TIMEOUT_MS}..${MAX_BUSY_TIMEOUT_MS} 之间的整数毫秒值，当前收到：${value}`
    );
  }
  return raw;
}

function toPlainObject(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row };
}

function invokeStatement(stmt, method, params) {
  if (params === undefined || params === null) {
    return stmt[method]();
  }
  if (Array.isArray(params)) {
    return stmt[method](...params);
  }
  if (typeof params === 'object') {
    return stmt[method](params);
  }
  throw new TypeError('SQL 参数绑定必须为数组或具名参数对象');
}

function tryChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // 部分只读或非 POSIX 文件系统不支持 chmod，忽略即可
  }
}

/**
 * 仅对程序本次新建的专用数据目录设置 0700；
 * 已存在的目录（特别是 /tmp 等公共目录或既有业务目录）一律不改动其权限。
 */
function ensurePrivateParentDir(filePath) {
  const parentDir = dirname(filePath);
  if (existsSync(parentDir)) {
    return [];
  }
  const missingDirs = [];
  let cursor = parentDir;
  while (cursor && !existsSync(cursor)) {
    missingDirs.push(cursor);
    const next = dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  for (let i = missingDirs.length - 1; i >= 0; i--) {
    tryChmod(missingDirs[i], 0o700);
  }
  return missingDirs;
}

function restrictDbFilePermissions(dbPath) {
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (existsSync(target)) {
      tryChmod(target, 0o600);
    }
  }
}

export function isRawDbInTransaction(rawDb) {
  if (!rawDb || typeof rawDb !== 'object') return false;
  if (typeof rawDb.isTransaction === 'boolean') {
    return rawDb.isTransaction;
  }
  // 兼容 Node 22.13–22.15（尚未引入 DatabaseSync.prototype.isTransaction）：
  // 使用无锁 BEGIN DEFERRED 探测；若已在事务中 SQLite 直接报错且不破坏当前事务，
  // 若不在事务中则立即 ROLLBACK 回到自动提交模式。
  try {
    rawDb.exec('BEGIN DEFERRED;');
  } catch (err) {
    if (err && typeof err.message === 'string' && /cannot start a transaction within a transaction/i.test(err.message)) {
      return true;
    }
    throw err;
  }
  rawDb.exec('ROLLBACK;');
  return false;
}

export function readDatabasePragmas(rawDb) {
  const journalModeRow = rawDb.prepare('PRAGMA journal_mode').get();
  const foreignKeysRow = rawDb.prepare('PRAGMA foreign_keys').get();
  const recursiveTriggersRow = rawDb.prepare('PRAGMA recursive_triggers').get();
  const synchronousRow = rawDb.prepare('PRAGMA synchronous').get();
  const busyTimeoutRow = rawDb.prepare('PRAGMA busy_timeout').get();
  const versionRow = rawDb.prepare('SELECT sqlite_version() AS version').get();

  const synchronousCode = Number(synchronousRow?.synchronous ?? -1);
  const synchronousNames = { 0: 'OFF', 1: 'NORMAL', 2: 'FULL', 3: 'EXTRA' };

  return {
    sqliteVersion: String(versionRow?.version || ''),
    journalMode: String(journalModeRow?.journal_mode || '').toLowerCase(),
    foreignKeys: Number(foreignKeysRow?.foreign_keys ?? 0) === 1,
    recursiveTriggers: Number(recursiveTriggersRow?.recursive_triggers ?? 0) === 1,
    synchronous: synchronousNames[synchronousCode] || String(synchronousCode),
    synchronousCode,
    busyTimeoutMs: Number(busyTimeoutRow?.timeout ?? busyTimeoutRow?.busy_timeout ?? 0),
  };
}

export function openDatabase(options = {}) {
  const {
    path: dbPath,
    busyTimeoutMs: rawBusyTimeoutMs = process.env.SQLITE_BUSY_TIMEOUT_MS
      ? Number(process.env.SQLITE_BUSY_TIMEOUT_MS)
      : DEFAULT_BUSY_TIMEOUT_MS,
    sqliteModule = cachedBuiltinSqlite,
    loadError = cachedBuiltinSqliteError,
    env = process.env,
  } = options;

  const sqlite = assertSqliteAvailable({ sqliteModule, loadError });
  const resolvedPath = resolveDatabasePath(dbPath, env);
  const inMemory = resolvedPath === ':memory:';
  const busyTimeoutMs = normalizeBusyTimeoutMs(rawBusyTimeoutMs);

  if (!inMemory) {
    ensurePrivateParentDir(resolvedPath);
  }

  const rawDb = new sqlite.DatabaseSync(resolvedPath);
  let closed = false;
  let walSecured = false;
  let shmSecured = false;

  const ensureSidecarPermissions = () => {
    if (inMemory) return;
    if (!walSecured && existsSync(`${resolvedPath}-wal`)) {
      tryChmod(`${resolvedPath}-wal`, 0o600);
      walSecured = true;
    }
    if (!shmSecured && existsSync(`${resolvedPath}-shm`)) {
      tryChmod(`${resolvedPath}-shm`, 0o600);
      shmSecured = true;
    }
  };

  try {
    rawDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    rawDb.exec('PRAGMA foreign_keys = ON;');
    rawDb.exec('PRAGMA recursive_triggers = ON;');
    rawDb.exec('PRAGMA synchronous = FULL;');

    const initDeadlineMs = performance.now() + busyTimeoutMs;
    const getRemainingInitBudgetMs = () => Math.max(0, Math.ceil(initDeadlineMs - performance.now()));
    let timeoutClamped = false;

    const restoreBusyTimeoutIfClamped = () => {
      if (!timeoutClamped) return;
      rawDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      timeoutClamped = false;
    };

    if (inMemory) {
      rawDb.exec('PRAGMA journal_mode = WAL;');
    } else {
      retryOnSqliteBusy(
        ({ attempt, remainingMs }) => {
          if (attempt > 0) {
            const clampedTimeout = Math.max(1, Math.min(busyTimeoutMs, remainingMs || 1));
            rawDb.exec(`PRAGMA busy_timeout = ${clampedTimeout};`);
            timeoutClamped = true;
          }
          const row = rawDb.prepare('PRAGMA journal_mode = WAL').get();
          const mode = String(row?.journal_mode || '').toLowerCase();
          if (mode !== 'wal') {
            const err = new Error(`SQLite PRAGMA journal_mode 未成功开启 WAL（当前：${mode}）`);
            err[RETRYABLE_WAL_MODE] = true;
            throw err;
          }
        },
        {
          maxWaitMs: busyTimeoutMs,
          shouldRetry: err => isSqliteBusyError(err) || Boolean(err?.[RETRYABLE_WAL_MODE]),
        }
      );
      restoreBusyTimeoutIfClamped();
    }

    const pragmas = inMemory
      ? readDatabasePragmas(rawDb)
      : retryOnSqliteBusy(
          ({ attempt, remainingMs }) => {
            if (attempt > 0) {
              const clampedTimeout = Math.max(1, Math.min(busyTimeoutMs, remainingMs || 1));
              rawDb.exec(`PRAGMA busy_timeout = ${clampedTimeout};`);
              timeoutClamped = true;
            }
            const current = readDatabasePragmas(rawDb);
            if (timeoutClamped) {
              restoreBusyTimeoutIfClamped();
              const restoredRow = rawDb.prepare('PRAGMA busy_timeout').get();
              current.busyTimeoutMs = Number(restoredRow?.timeout ?? restoredRow?.busy_timeout ?? 0);
            }
            return current;
          },
          {
            maxWaitMs: getRemainingInitBudgetMs(),
            shouldRetry: isSqliteBusyError,
          }
        );

    if (!pragmas.foreignKeys) {
      throw new Error('SQLite PRAGMA foreign_keys 未成功开启');
    }
    if (!pragmas.recursiveTriggers) {
      throw new Error('SQLite PRAGMA recursive_triggers 未成功开启');
    }
    if (pragmas.synchronousCode !== 2) {
      throw new Error(`SQLite PRAGMA synchronous 未成功设为 FULL（当前：${pragmas.synchronous}）`);
    }
    if (!inMemory && pragmas.journalMode !== 'wal') {
      throw new Error(`SQLite PRAGMA journal_mode 未成功开启 WAL（当前：${pragmas.journalMode}）`);
    }
    if (pragmas.busyTimeoutMs !== busyTimeoutMs) {
      throw new Error(
        `SQLite PRAGMA busy_timeout 设置不符（期望：${busyTimeoutMs}，实际：${pragmas.busyTimeoutMs}）`
      );
    }

    if (!inMemory) {
      restrictDbFilePermissions(resolvedPath);
      walSecured = existsSync(`${resolvedPath}-wal`);
      shmSecured = existsSync(`${resolvedPath}-shm`);
    }

    const ensureOpen = () => {
      if (closed) {
        const err = new Error('数据库连接已关闭，无法执行操作');
        err.code = 'ERR_DB_CLOSED';
        throw err;
      }
    };

    const connection = {
      dialect: 'sqlite',
      path: resolvedPath,
      inMemory,
      sqliteVersion: pragmas.sqliteVersion,
      nodeVersion: process.version,
      pragmas,

      get(sql, params) {
        ensureOpen();
        const row = invokeStatement(rawDb.prepare(sql), 'get', params);
        return row === undefined ? null : toPlainObject(row);
      },

      all(sql, params) {
        ensureOpen();
        const rows = invokeStatement(rawDb.prepare(sql), 'all', params);
        return rows.map(toPlainObject);
      },

      run(sql, params) {
        ensureOpen();
        const res = invokeStatement(rawDb.prepare(sql), 'run', params);
        ensureSidecarPermissions();
        return {
          changes: Number(res?.changes ?? 0),
          lastInsertRowid: res?.lastInsertRowid ?? null,
        };
      },

      exec(sql) {
        ensureOpen();
        rawDb.exec(sql);
        ensureSidecarPermissions();
      },

      getInfo() {
        ensureOpen();
        const current = readDatabasePragmas(rawDb);
        return {
          dialect: 'sqlite',
          path: resolvedPath,
          inMemory,
          sqliteVersion: current.sqliteVersion,
          nodeVersion: process.version,
          pragmas: {
            journalMode: current.journalMode,
            foreignKeys: current.foreignKeys,
            recursiveTriggers: current.recursiveTriggers,
            synchronous: current.synchronous,
            synchronousCode: current.synchronousCode,
            busyTimeoutMs: current.busyTimeoutMs,
          },
        };
      },

      isClosed() {
        return closed;
      },

      get isTransaction() {
        if (closed) return false;
        return isRawDbInTransaction(rawDb);
      },

      close() {
        if (closed) return;
        if (!inMemory) {
          restrictDbFilePermissions(resolvedPath);
        }
        closed = true;
        rawDb.close();
      },
    };

    return connection;
  } catch (err) {
    closed = true;
    try {
      rawDb.close();
    } catch {
      // ignore close error on failed init
    }
    throw err;
  }
}

export function closeDatabase(connection) {
  if (connection && typeof connection.close === 'function') {
    connection.close();
  }
}

/**
 * 以只读模式打开已有 SQLite 文件（不修改 journal_mode、不创建 WAL/SHM、不改动文件字节），
 * 适用于快照完整性检验、只读勾稽与离线巡检。
 */
export function openReadOnlyDatabase(options = {}) {
  const {
    path: dbPath,
    busyTimeoutMs: rawBusyTimeoutMs = process.env.SQLITE_BUSY_TIMEOUT_MS
      ? Number(process.env.SQLITE_BUSY_TIMEOUT_MS)
      : DEFAULT_BUSY_TIMEOUT_MS,
    sqliteModule = cachedBuiltinSqlite,
    loadError = cachedBuiltinSqliteError,
    env = process.env,
  } = options;

  const sqlite = assertSqliteAvailable({ sqliteModule, loadError });
  const resolvedPath = resolveDatabasePath(dbPath, env);
  if (resolvedPath === ':memory:') {
    throw new RangeError('openReadOnlyDatabase 仅支持文件路径，不支持 :memory:');
  }
  if (!existsSync(resolvedPath)) {
    const err = new Error(`SQLite 数据库文件不存在: ${resolvedPath}`);
    err.code = 'ERR_SQLITE_DB_MISSING';
    throw err;
  }
  const busyTimeoutMs = normalizeBusyTimeoutMs(rawBusyTimeoutMs);
  const rawDb = new sqlite.DatabaseSync(resolvedPath, { readOnly: true });
  let closed = false;

  try {
    rawDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    rawDb.exec('PRAGMA foreign_keys = ON;');
    const pragmas = readDatabasePragmas(rawDb);

    const ensureOpen = () => {
      if (closed) {
        const err = new Error('数据库连接已关闭，无法执行操作');
        err.code = 'ERR_DB_CLOSED';
        throw err;
      }
    };

    return {
      dialect: 'sqlite',
      path: resolvedPath,
      inMemory: false,
      readOnly: true,
      sqliteVersion: pragmas.sqliteVersion,
      nodeVersion: process.version,
      pragmas,

      get(sql, params) {
        ensureOpen();
        const row = invokeStatement(rawDb.prepare(sql), 'get', params);
        return row === undefined ? null : toPlainObject(row);
      },

      all(sql, params) {
        ensureOpen();
        const rows = invokeStatement(rawDb.prepare(sql), 'all', params);
        return rows.map(toPlainObject);
      },

      run() {
        const err = new Error('只读数据库连接禁止执行写入操作');
        err.code = 'ERR_DB_READ_ONLY';
        throw err;
      },

      exec() {
        const err = new Error('只读数据库连接禁止执行写入操作');
        err.code = 'ERR_DB_READ_ONLY';
        throw err;
      },

      getInfo() {
        ensureOpen();
        const current = readDatabasePragmas(rawDb);
        return {
          dialect: 'sqlite',
          path: resolvedPath,
          inMemory: false,
          readOnly: true,
          sqliteVersion: current.sqliteVersion,
          nodeVersion: process.version,
          pragmas: {
            journalMode: current.journalMode,
            foreignKeys: current.foreignKeys,
            recursiveTriggers: current.recursiveTriggers,
            synchronous: current.synchronous,
            synchronousCode: current.synchronousCode,
            busyTimeoutMs: current.busyTimeoutMs,
          },
        };
      },

      isClosed() {
        return closed;
      },

      get isTransaction() {
        return false;
      },

      close() {
        if (closed) return;
        closed = true;
        rawDb.close();
      },
    };
  } catch (err) {
    closed = true;
    try {
      rawDb.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

export function getSqliteEngineVersion(connection) {
  if (!connection || typeof connection.get !== 'function') {
    throw new TypeError('需要有效的数据库连接对象');
  }
  const row = connection.get('SELECT sqlite_version() AS version');
  return String(row?.version || '');
}
