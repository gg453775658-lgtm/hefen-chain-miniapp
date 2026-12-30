import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireExclusiveLock,
  deriveBackupLockPath,
  deriveServerLockPath,
  isProcessAlive,
} from '../locks.mjs';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_SQLITE_DB_PATH,
  openDatabase,
  openReadOnlyDatabase,
  resolveDatabasePath,
} from './connection.mjs';
import {
  DEFAULT_MIGRATIONS_DIR,
  ensureSchemaMigrationsTable,
  loadMigrationFiles,
} from './migrate.mjs';
import { withTransaction } from './transaction.mjs';
import {
  createNextRecoveryEpoch,
  deriveStorageStatePath,
  normalizeRecoveryEpoch,
  parseRecoveryEpochSeq,
  readStorageManifest,
  writeStorageManifest,
} from './dual-read.mjs';
import {
  DEFAULT_ORG_CODE,
  DEFAULT_ORG_ID,
  createCatalogRepository,
} from './repositories/catalog.mjs';
import { createAuditRepository } from './repositories/audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_SQLITE_BACKUP_DIR = resolve(root, 'backups');
export const DEFAULT_SQLITE_BACKUP_KEEP = 30;
export const DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS = 5000;

const EMBEDDED_SQLITE_SHA256_RE = /-sha256-([0-9a-f]{64})\.sqlite$/i;

export const REQUIRED_CORE_TABLES = Object.freeze([
  'schema_migrations',
  'organizations',
  'stores',
  'users',
  'roles',
  'permissions',
  'sessions',
  'products',
  'product_variants',
  'store_products',
  'ingredients',
  'recipes',
  'recipe_items',
  'orders',
  'order_items',
  'order_events',
  'inventory_balances',
  'inventory_reservations',
  'inventory_movements',
  'inventory_batches',
  'batch_movements',
  'purchase_orders',
  'purchase_items',
  'purchase_approvals',
  'shipments',
  'purchase_receipts',
  'receipt_items',
  'purchase_discrepancies',
  'discrepancy_events',
  'payment_intents',
  'payment_transactions',
  'refunds',
  'ledger_entries',
  'settlement_batches',
  'settlement_items',
  'idempotency_keys',
  'audit_logs',
]);

const DEFAULT_FS_OPS = Object.freeze({
  openSync,
  fsyncSync,
  closeSync,
});

function computeSha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function extractSqliteBackupSha256(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const match = basename(filePath).match(EMBEDDED_SQLITE_SHA256_RE);
  return match ? match[1].toLowerCase() : null;
}

function formatBeijingTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${get('year')}${get('month')}${get('day')}-${hour}${get('minute')}${get('second')}-${ms}`;
}

function sanitizePrefix(prefix) {
  const clean = String(prefix || 'sqlite')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'sqlite';
}

function derivePrefixFromDbPath(dbPath) {
  const base = basename(dbPath, extname(dbPath));
  return sanitizePrefix(base || 'sqlite');
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeManagedSqliteBackupRegex(prefix) {
  return new RegExp(
    `^${escapeRegex(prefix)}-\\d{8}-\\d{6}-\\d{3}-(?:\\d{2}|[0-9a-f]{6})-sha256-[0-9a-f]{64}\\.sqlite$`,
    'i'
  );
}

function tryChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore on non-POSIX filesystems
  }
}

export function isUnsupportedFsyncError(err, { isDirectory = false, platform = process.platform } = {}) {
  const code = err?.code;
  if (!code || typeof code !== 'string') return false;
  if (isDirectory) {
    if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EISDIR'].includes(code)) return true;
    if (platform === 'win32' && ['EPERM', 'EBADF'].includes(code)) return true;
    return false;
  }
  if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code)) return true;
  if (platform === 'win32' && code === 'EINVAL') return true;
  return false;
}

function createDurabilityError(label, targetPath, err) {
  const codePart = err?.code ? ` (${err.code})` : '';
  const wrapped = new Error(`${label}持久化刷盘（fsync）失败${codePart}: ${targetPath}: ${err?.message || err}`, {
    cause: err,
  });
  wrapped.code = 'ERR_BACKUP_DURABILITY_FAILED';
  wrapped.fsErrorCode = err?.code || null;
  wrapped.targetPath = targetPath;
  return wrapped;
}

function durableFsyncFile(filePath, { fsOps = DEFAULT_FS_OPS, durabilityWarnings = null, platform = process.platform } = {}) {
  let fd;
  try {
    const flags = platform === 'win32' ? 'r+' : 'r';
    fd = fsOps.openSync(filePath, flags);
    fsOps.fsyncSync(fd);
    return { synced: true, unsupported: false };
  } catch (err) {
    if (isUnsupportedFsyncError(err, { isDirectory: false, platform })) {
      if (Array.isArray(durabilityWarnings)) {
        durabilityWarnings.push(`当前文件系统不支持文件 fsync (${err.code}): ${filePath}`);
      }
      return { synced: false, unsupported: true, code: err.code };
    }
    throw createDurabilityError('备份文件', filePath, err);
  } finally {
    if (fd !== undefined) {
      try { fsOps.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function durableFsyncDirectory(dirPath, { fsOps = DEFAULT_FS_OPS, durabilityWarnings = null, platform = process.platform } = {}) {
  let fd;
  try {
    fd = fsOps.openSync(dirPath, 'r');
    fsOps.fsyncSync(fd);
    return { synced: true, unsupported: false };
  } catch (err) {
    if (isUnsupportedFsyncError(err, { isDirectory: true, platform })) {
      if (Array.isArray(durabilityWarnings)) {
        durabilityWarnings.push(`当前文件系统不支持目录 fsync (${err.code}): ${dirPath}`);
      }
      return { synced: false, unsupported: true, code: err.code };
    }
    throw createDurabilityError('目录元数据', dirPath, err);
  } finally {
    if (fd !== undefined) {
      try { fsOps.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractCreatedTableNames(sql) {
  const names = [];
  const re = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?)/gi;
  let m;
  while ((m = re.exec(sql)) !== null) {
    if (m[1]) names.push(m[1]);
  }
  return names;
}

function quoteSqliteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

/**
 * 规范化 SQLite DDL（CREATE TABLE / INDEX / TRIGGER / VIEW）：
 * - 剥离注释（-- 与 /* ... *\/），完整保留单引号字面量与带引号标识符；
 * - 折叠空白、统一未加引号 SQL 关键字/标识符大小写与括号/逗号间距；
 * 用于生成跨空白格式差异稳定的规范化 Schema Fingerprint，同时精确捕获任何约束/外键/检查/索引/触发器变动。
 */
export function normalizeSqliteDdl(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return '';
  let out = '';
  let i = 0;
  const len = sql.length;
  let pendingSpace = false;

  const flushSpace = () => {
    if (pendingSpace && out.length > 0 && !out.endsWith('(')) {
      out += ' ';
    }
    pendingSpace = false;
  };

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment --
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i += 1;
      pendingSpace = true;
      continue;
    }
    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = i + 1 < len ? i + 2 : len;
      pendingSpace = true;
      continue;
    }
    // Single-quoted string literal (preserve exact content & case)
    if (ch === "'") {
      flushSpace();
      let lit = "'";
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          lit += "''";
          i += 2;
          continue;
        }
        lit += sql[i];
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += lit;
      continue;
    }
    // Quoted identifier: "...", `...`, [...]
    if (ch === '"' || ch === '`' || ch === '[') {
      flushSpace();
      const closeCh = ch === '[' ? ']' : ch;
      let ident = ch;
      i += 1;
      while (i < len) {
        if (closeCh !== ']' && sql[i] === closeCh && sql[i + 1] === closeCh) {
          ident += closeCh + closeCh;
          i += 2;
          continue;
        }
        ident += sql[i];
        if (sql[i] === closeCh) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ident;
      continue;
    }
    // Whitespace
    if (/\s/.test(ch)) {
      pendingSpace = true;
      i += 1;
      continue;
    }
    // Punctuation spacing normalization
    if (ch === '(') {
      flushSpace();
      out += '(';
      pendingSpace = false;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ';') {
      pendingSpace = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      pendingSpace = false;
      out += ',';
      pendingSpace = true;
      i += 1;
      continue;
    }

    flushSpace();
    out += ch.toUpperCase();
    i += 1;
  }

  return out.replace(/;+$/g, '').trim();
}

const SQLITE_INTERNAL_TABLE_DDL = Object.freeze(Object.assign(Object.create(null), {
  sqlite_sequence: 'CREATE TABLE SQLITE_SEQUENCE(NAME, SEQ)',
  sqlite_stat1: 'CREATE TABLE SQLITE_STAT1(TBL, IDX, STAT)',
  sqlite_stat2: 'CREATE TABLE SQLITE_STAT2(TBL, IDX, SAMPLENO, SAMPLE)',
  sqlite_stat3: 'CREATE TABLE SQLITE_STAT3(TBL, IDX, NLT, NEQ, NDV, SAMPLE)',
  sqlite_stat4: 'CREATE TABLE SQLITE_STAT4(TBL, IDX, NEQ, NLT, NDLT, SAMPLE)',
}));

function createSchemaObjectDict() {
  return Object.create(null);
}

function setSchemaObjectEntry(dict, name, value) {
  Object.defineProperty(dict, String(name), {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasOwnSchemaObject(dict, name) {
  if (!dict || typeof dict !== 'object') return false;
  if (dict instanceof Map) return dict.has(name);
  return Object.hasOwn(dict, name);
}

function getSchemaObject(dict, name) {
  if (!hasOwnSchemaObject(dict, name)) return undefined;
  return dict instanceof Map ? dict.get(name) : dict[name];
}

function getSortedSchemaObjectNames(dict) {
  if (!dict || typeof dict !== 'object') return [];
  const names = dict instanceof Map ? [...dict.keys()] : Object.keys(dict);
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function serializeSchemaObjectDict(dict) {
  return getSortedSchemaObjectNames(dict).map(name => [name, getSchemaObject(dict, name)]);
}

function diffSchemaObjectCategory(expectedDict, actualDict) {
  const expectedNames = getSortedSchemaObjectNames(expectedDict);
  const actualNames = getSortedSchemaObjectNames(actualDict);
  const missingNames = expectedNames.filter(name => !hasOwnSchemaObject(actualDict, name));
  const extraNames = actualNames.filter(name => !hasOwnSchemaObject(expectedDict, name));
  const commonNames = expectedNames.filter(name => hasOwnSchemaObject(actualDict, name));
  return { expectedNames, actualNames, missingNames, extraNames, commonNames };
}

/**
 * 精确识别 SQLite 真正内部对象（绝不使用未转义 LIKE 'sqlite_%' 宽泛通配）：
 * - 内部表：仅 sqlite_sequence（AUTOINCREMENT）与 sqlite_stat1..4（ANALYZE），
 *   且 tbl_name === name、DDL 与 SQLite 内部标准定义一致；
 * - 内部索引：仅 SQLite 自动为主键/唯一约束生成的 sqlite_autoindex_* 且 sql 为 NULL；
 * - 触发器与视图：SQLite 不存在内部 trigger / view，所有非系统 trigger / view 一律纳入 Schema Fingerprint。
 */
export function isSqliteInternalObject(row) {
  if (!row || typeof row !== 'object') return false;
  const type = String(row.type || '').toLowerCase();
  const name = String(row.name || '');
  const lowerName = name.toLowerCase();
  if (type === 'table') {
    if (!Object.hasOwn(SQLITE_INTERNAL_TABLE_DDL, lowerName)) return false;
    const expectedDdl = SQLITE_INTERNAL_TABLE_DDL[lowerName];
    return (
      String(row.tbl_name || '').toLowerCase() === lowerName &&
      normalizeSqliteDdl(row.sql || '') === expectedDdl
    );
  }
  if (type === 'index') {
    return row.sql === null && /^sqlite_autoindex_/i.test(name);
  }
  return false;
}

/**
 * 提取 SQLite 数据库的规范化实际 Schema 结构（表与字段、主键/唯一/检查约束、外键与组合外键、业务索引、必要触发器与视图）
 * 并计算 SHA-256 Schema Fingerprint。
 */
export function extractCanonicalDatabaseSchema(db) {
  const masterRows = db.all(
    `SELECT type, name, tbl_name, sql
       FROM sqlite_master
      WHERE type IN ('table', 'index', 'trigger', 'view')
      ORDER BY type ASC, name ASC`
  ).filter(row => !isSqliteInternalObject(row));

  const tables = createSchemaObjectDict();
  const indexes = createSchemaObjectDict();
  const triggers = createSchemaObjectDict();
  const views = createSchemaObjectDict();

  for (const row of masterRows) {
    const normalizedSql = normalizeSqliteDdl(row.sql || '');
    if (row.type === 'table') {
      const quotedTbl = quoteSqliteIdent(row.name);
      const columns = db.all(`PRAGMA table_xinfo(${quotedTbl})`).map(c => ({
        name: String(c.name),
        type: String(c.type || '').toUpperCase(),
        notnull: Number(c.notnull) === 1,
        dfltValue: c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
        pk: Number(c.pk || 0),
        hidden: Number(c.hidden || 0),
      }));

      const rawFks = db.all(`PRAGMA foreign_key_list(${quotedTbl})`);
      const fkGroups = new Map();
      for (const fk of rawFks) {
        const list = fkGroups.get(fk.id) || [];
        list.push(fk);
        fkGroups.set(fk.id, list);
      }
      const foreignKeys = [...fkGroups.values()]
        .map(group => {
          group.sort((a, b) => Number(a.seq) - Number(b.seq));
          return {
            table: String(group[0].table),
            from: group.map(g => String(g.from)),
            to: group.map(g => (g.to === null || g.to === undefined ? null : String(g.to))),
            onUpdate: String(group[0].on_update || '').toUpperCase(),
            onDelete: String(group[0].on_delete || '').toUpperCase(),
            match: String(group[0].match || '').toUpperCase(),
          };
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

      const rawIdxList = db.all(`PRAGMA index_list(${quotedTbl})`);
      const uniqueConstraints = rawIdxList
        .filter(idx => Number(idx.unique) === 1 && (idx.origin === 'u' || idx.origin === 'pk'))
        .map(idx => {
          const cols = db.all(`PRAGMA index_xinfo(${quoteSqliteIdent(idx.name)})`)
            .filter(ic => Number(ic.key) === 1)
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map(ic => ({
              name: ic.name === null || ic.name === undefined ? null : String(ic.name),
              desc: Number(ic.desc) === 1,
              coll: String(ic.coll || 'BINARY').toUpperCase(),
            }));
          return {
            origin: String(idx.origin),
            partial: Number(idx.partial) === 1,
            columns: cols,
          };
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

      setSchemaObjectEntry(tables, row.name, {
        columns,
        foreignKeys,
        uniqueConstraints,
        sql: normalizedSql,
      });
    } else if (row.type === 'index') {
      const idxList = db.all(`PRAGMA index_list(${quoteSqliteIdent(row.tbl_name)})`);
      const meta = idxList.find(i => i.name === row.name);
      const cols = db.all(`PRAGMA index_xinfo(${quoteSqliteIdent(row.name)})`)
        .filter(ic => Number(ic.key) === 1)
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map(ic => ({
          name: ic.name === null || ic.name === undefined ? null : String(ic.name),
          desc: Number(ic.desc) === 1,
          coll: String(ic.coll || 'BINARY').toUpperCase(),
        }));
      setSchemaObjectEntry(indexes, row.name, {
        table: row.tbl_name,
        unique: Number(meta?.unique ?? 0) === 1,
        partial: Number(meta?.partial ?? 0) === 1,
        columns: cols,
        sql: normalizedSql,
      });
    } else if (row.type === 'trigger') {
      setSchemaObjectEntry(triggers, row.name, {
        table: row.tbl_name,
        sql: normalizedSql,
      });
    } else if (row.type === 'view') {
      setSchemaObjectEntry(views, row.name, {
        sql: normalizedSql,
      });
    }
  }

  const canonical = { tables, indexes, triggers, views };
  const fingerprintPayload = {
    tables: serializeSchemaObjectDict(tables),
    indexes: serializeSchemaObjectDict(indexes),
    triggers: serializeSchemaObjectDict(triggers),
    views: serializeSchemaObjectDict(views),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');
  return { ...canonical, fingerprint };
}

const REFERENCE_SCHEMA_CACHE = new Map();

function getReferenceSchemaForMigrations(migrationsDir, diskMigrations, targetVersion) {
  const appliedSlice = diskMigrations.filter(m => m.version <= targetVersion);
  const cacheKey = `${resolve(migrationsDir)}|v${targetVersion}|${appliedSlice.map(m => `${m.version}:${m.filename}:${m.checksum}`).join(',')}`;
  const cached = REFERENCE_SCHEMA_CACHE.get(cacheKey);
  if (cached) return cached;

  const memDb = openDatabase({ path: ':memory:' });
  try {
    ensureSchemaMigrationsTable(memDb);
    for (const mig of appliedSlice) {
      memDb.exec(mig.sql);
    }
    const schema = extractCanonicalDatabaseSchema(memDb);
    REFERENCE_SCHEMA_CACHE.set(cacheKey, schema);
    return schema;
  } finally {
    memDb.close();
  }
}

export function compareCanonicalSchemas(expected, actual) {
  const mismatches = [];

  const tableDiff = diffSchemaObjectCategory(expected?.tables, actual?.tables);
  if (tableDiff.missingNames.length > 0) {
    mismatches.push({ kind: 'missing_tables', names: tableDiff.missingNames, message: `缺少数据表: ${tableDiff.missingNames.join(', ')}` });
  }
  if (tableDiff.extraNames.length > 0) {
    mismatches.push({ kind: 'unexpected_tables', names: tableDiff.extraNames, message: `存在超出迁移版本的额外数据表: ${tableDiff.extraNames.join(', ')}` });
  }

  for (const tbl of tableDiff.commonNames) {
    const exp = getSchemaObject(expected.tables, tbl);
    const act = getSchemaObject(actual.tables, tbl);
    if (JSON.stringify(exp.columns) !== JSON.stringify(act.columns)) {
      mismatches.push({ kind: 'table_columns_mismatch', table: tbl, message: `数据表 ${tbl} 字段定义/主键/非空或默认值与标准迁移结构不一致` });
    }
    if (JSON.stringify(exp.foreignKeys) !== JSON.stringify(act.foreignKeys)) {
      mismatches.push({ kind: 'foreign_keys_mismatch', table: tbl, message: `数据表 ${tbl} 外键或组合外键约束与标准迁移结构不一致` });
    }
    if (JSON.stringify(exp.uniqueConstraints) !== JSON.stringify(act.uniqueConstraints)) {
      mismatches.push({ kind: 'unique_constraints_mismatch', table: tbl, message: `数据表 ${tbl} 主键或唯一约束与标准迁移结构不一致` });
    }
    if (exp.sql !== act.sql) {
      mismatches.push({ kind: 'table_constraints_ddl_mismatch', table: tbl, message: `数据表 ${tbl} 建表约束结构（CHECK/UNIQUE/外键/STRICT）与标准迁移定义不一致` });
    }
  }

  const indexDiff = diffSchemaObjectCategory(expected?.indexes, actual?.indexes);
  if (indexDiff.missingNames.length > 0) {
    const missingUnique = indexDiff.missingNames.filter(i => Boolean(getSchemaObject(expected.indexes, i)?.unique));
    mismatches.push({
      kind: missingUnique.length > 0 ? 'missing_unique_indexes' : 'missing_indexes',
      names: indexDiff.missingNames,
      message: missingUnique.length > 0
        ? `缺少唯一索引或业务索引: ${indexDiff.missingNames.join(', ')}`
        : `缺少业务索引: ${indexDiff.missingNames.join(', ')}`,
    });
  }
  if (indexDiff.extraNames.length > 0) {
    mismatches.push({ kind: 'unexpected_indexes', names: indexDiff.extraNames, message: `存在超出迁移版本的额外索引: ${indexDiff.extraNames.join(', ')}` });
  }
  for (const idx of indexDiff.commonNames) {
    const expIdx = getSchemaObject(expected.indexes, idx);
    const actIdx = getSchemaObject(actual.indexes, idx);
    if (JSON.stringify(expIdx) !== JSON.stringify(actIdx)) {
      mismatches.push({
        kind: expIdx.unique ? 'unique_index_mismatch' : 'index_mismatch',
        index: idx,
        table: expIdx.table,
        message: `${expIdx.unique ? '唯一索引' : '业务索引'} ${idx} 定义与标准迁移结构不一致`,
      });
    }
  }

  const triggerDiff = diffSchemaObjectCategory(expected?.triggers, actual?.triggers);
  if (triggerDiff.missingNames.length > 0) {
    mismatches.push({ kind: 'missing_triggers', names: triggerDiff.missingNames, message: `缺少必要触发器（${triggerDiff.missingNames.length} 个）: ${triggerDiff.missingNames.slice(0, 6).join(', ')}` });
  }
  if (triggerDiff.extraNames.length > 0) {
    mismatches.push({ kind: 'unexpected_triggers', names: triggerDiff.extraNames, message: `存在超出迁移版本的额外触发器: ${triggerDiff.extraNames.slice(0, 6).join(', ')}` });
  }
  for (const tr of triggerDiff.commonNames) {
    const expTr = getSchemaObject(expected.triggers, tr);
    const actTr = getSchemaObject(actual.triggers, tr);
    if (expTr.table !== actTr.table || expTr.sql !== actTr.sql) {
      mismatches.push({ kind: 'trigger_mismatch', trigger: tr, table: expTr.table, message: `必要触发器 ${tr} 定义被修改或与标准迁移结构不一致` });
    }
  }

  const viewDiff = diffSchemaObjectCategory(expected?.views, actual?.views);
  if (viewDiff.missingNames.length > 0) {
    mismatches.push({ kind: 'missing_views', names: viewDiff.missingNames, message: `缺少视图: ${viewDiff.missingNames.join(', ')}` });
  }
  if (viewDiff.extraNames.length > 0) {
    mismatches.push({ kind: 'unexpected_views', names: viewDiff.extraNames, message: `存在额外视图: ${viewDiff.extraNames.join(', ')}` });
  }
  for (const v of viewDiff.commonNames) {
    const expView = getSchemaObject(expected.views, v);
    const actView = getSchemaObject(actual.views, v);
    if (expView.sql !== actView.sql) {
      mismatches.push({ kind: 'view_mismatch', view: v, message: `视图 ${v} 定义与标准迁移结构不一致` });
    }
  }

  if (mismatches.length === 0 && expected.fingerprint !== actual.fingerprint) {
    mismatches.push({
      kind: 'schema_fingerprint_mismatch',
      message: `Schema Fingerprint 不一致（期望 ${expected.fingerprint}，实际 ${actual.fingerprint}）`,
    });
  }

  return {
    ok: mismatches.length === 0,
    expectedFingerprint: expected.fingerprint,
    actualFingerprint: actual.fingerprint,
    mismatches,
  };
}

function getFileIdentity(filePath) {
  const abs = resolve(filePath);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    // ignore
  }
  let stat = null;
  try {
    stat = statSync(abs);
  } catch {
    // ignore
  }
  return { abs, real, dev: stat?.dev ?? null, ino: stat?.ino ?? null };
}

function isSameFileIdentity(a, b) {
  if (!a || !b) return false;
  if (a.abs === b.abs || a.real === b.real) return true;
  if (a.ino && b.ino && a.dev !== null && b.dev !== null) {
    return a.dev === b.dev && a.ino === b.ino;
  }
  return false;
}

function parseKeepCount(value, fallback = DEFAULT_SQLITE_BACKUP_KEEP) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`保留份数 keep 必须是大于等于 1 的整数，收到: ${value}`);
  }
  return n;
}

function parseLockTimeoutMs(value, fallback = DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 10 || n > 600_000) {
    throw new Error(`备份锁等待超时 lockTimeoutMs 必须是 10..600000 之间的整数毫秒，收到: ${value}`);
  }
  return n;
}

function removeSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try { unlinkSync(p); } catch { /* ignore */ }
    }
  }
}

function inspectExistingTargetDbReadOnly(targetPath, { orgId = DEFAULT_ORG_ID, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}) {
  if (!existsSync(targetPath)) return null;
  const st = statSync(targetPath);
  if (st.size === 0) return { exists: true, emptyFile: true };
  let roDb = null;
  try {
    roDb = openReadOnlyDatabase({ path: targetPath, busyTimeoutMs });
    const tables = new Set(
      roDb.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name)
    );
    const hasMigrations = tables.has('schema_migrations');
    const schemaVersion = hasMigrations
      ? Number(roDb.get('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')?.v ?? 0)
      : 0;
    const hasOrgTable = tables.has('organizations');
    const orgRow = hasOrgTable
      ? roDb.get('SELECT id, code, metadata_json FROM organizations WHERE id = ?', [orgId])
      : null;
    let meta = {};
    if (orgRow && typeof orgRow.metadata_json === 'string') {
      try { meta = JSON.parse(orgRow.metadata_json); } catch { meta = {}; }
    }
    const businessWriteCount = Number.isSafeInteger(meta.businessWriteCount) && meta.businessWriteCount >= 0
      ? meta.businessWriteCount
      : 0;
    const recoveryEpoch = normalizeRecoveryEpoch(meta.recoveryEpoch);
    const recoveryEpochSeq = Number.isSafeInteger(meta.recoveryEpochSeq) && meta.recoveryEpochSeq >= 0
      ? meta.recoveryEpochSeq
      : parseRecoveryEpochSeq(recoveryEpoch);
    return {
      exists: true,
      emptyFile: false,
      hasOrgRow: Boolean(orgRow),
      orgCode: orgRow?.code || null,
      schemaVersion,
      storageId: typeof meta.storageId === 'string' && meta.storageId.trim() ? meta.storageId.trim() : null,
      boundJsonPath: typeof meta.boundJsonPath === 'string' && meta.boundJsonPath.trim() ? resolve(meta.boundJsonPath.trim()) : null,
      boundSqlitePath: typeof meta.boundSqlitePath === 'string' && meta.boundSqlitePath.trim() ? resolve(meta.boundSqlitePath.trim()) : null,
      cutoverLocked: Boolean(meta.cutoverLocked || businessWriteCount > 0),
      businessWriteCount,
      lastBusinessWriteAt: typeof meta.lastBusinessWriteAt === 'string' ? meta.lastBusinessWriteAt : null,
      lastBusinessWriteAction: typeof meta.lastBusinessWriteAction === 'string' ? meta.lastBusinessWriteAction : null,
      lastBusinessWriteId: typeof meta.lastBusinessWriteId === 'string' ? meta.lastBusinessWriteId : null,
      recoveryEpoch,
      recoveryEpochSeq,
      lastRecovery: meta.lastRecovery && typeof meta.lastRecovery === 'object' ? meta.lastRecovery : null,
      recoveryHistory: Array.isArray(meta.recoveryHistory) ? meta.recoveryHistory : [],
    };
  } finally {
    if (roDb) roDb.close();
  }
}

/**
 * 以只读方式严格校验 SQLite 快照文件：
 * 1) 核对文件名内嵌 SHA-256 及可选期望摘要；
 * 2) 以只读连接打开，执行 PRAGMA integrity_check 与 PRAGMA foreign_key_check；
 * 3) 核验项目库真实性：schema_migrations 必须存在且非空，版本严格连续 1..N、无未知版本、文件名与 checksum 与磁盘迁移完全一致；
 * 4) 核验核心业务表与已应用迁移声明表全部存在；
 * 5) 核验组织标识（organizations 存在目标组织且标识匹配）及存储元数据。
 * 绝不修改快照文件字节或生成 -wal/-shm 文件。
 */
export function verifySqliteBackup(
  backupPath,
  {
    requireEmbeddedSha256 = true,
    requireStorageId = true,
    expectedSha256 = null,
    orgId = DEFAULT_ORG_ID,
    expectedOrgCode = orgId === DEFAULT_ORG_ID ? DEFAULT_ORG_CODE : null,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  } = {}
) {
  const absPath = resolve(backupPath);
  if (!existsSync(absPath)) {
    throw new Error(`SQLite 备份文件不存在: ${absPath}`);
  }
  const stat = statSync(absPath);
  if (stat.size === 0) {
    throw new Error(`SQLite 备份文件为空（0 字节）: ${absPath}`);
  }

  const rawBuf = readFileSync(absPath);
  const actualSha256 = computeSha256(rawBuf);
  const embeddedSha256 = extractSqliteBackupSha256(absPath);

  if (embeddedSha256 && embeddedSha256 !== actualSha256) {
    throw new Error(
      `SQLite 备份文件 SHA-256 校验失败（文件可能已被篡改或损坏）：期望 ${embeddedSha256}，实际 ${actualSha256}`
    );
  }
  if (requireEmbeddedSha256 && !embeddedSha256) {
    throw new Error(
      'SQLite 备份文件缺少内嵌 SHA-256 校验值（拒绝无校验值的备份文件），请使用带 -sha256-<64位摘要>.sqlite 的规范快照'
    );
  }
  if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha256) {
    throw new Error(
      `SQLite 待恢复文件 SHA-256 与预检摘要不一致（可能发生并发替换或篡改）：期望 ${expectedSha256}，实际 ${actualSha256}`
    );
  }

  const diskMigrations = loadMigrationFiles(migrationsDir);
  const diskByVersion = new Map(diskMigrations.map(m => [m.version, m]));

  let roDb = null;
  try {
    roDb = openReadOnlyDatabase({ path: absPath, busyTimeoutMs });
    const integrityRows = roDb.all('PRAGMA integrity_check');
    const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    if (!integrityOk) {
      throw new Error(`SQLite 备份文件 integrity_check 失败: ${JSON.stringify(integrityRows)}`);
    }

    const fkViolations = roDb.all('PRAGMA foreign_key_check');
    if (fkViolations.length > 0) {
      throw new Error(`SQLite 备份文件存在 ${fkViolations.length} 条外键完整性违规`);
    }

    const existingTables = new Set(
      roDb.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name)
    );

    // 1) 项目迁移表与版本连续性 / 文件名 / checksum 严格核验
    if (!existingTables.has('schema_migrations')) {
      throw new Error('非浔味项目数据库：缺少 schema_migrations 迁移元数据表，拒绝接受该 SQLite 文件');
    }
    const appliedRows = roDb.all(
      'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
    );
    if (appliedRows.length === 0) {
      throw new Error('非浔味项目数据库：schema_migrations 记录为空（schemaVersion=0），拒绝接受未迁移数据库');
    }

    const expectedTables = new Set(REQUIRED_CORE_TABLES);
    for (let i = 0; i < appliedRows.length; i++) {
      const row = appliedRows[i];
      const expectedVersion = i + 1;
      if (!Number.isSafeInteger(row.version) || row.version !== expectedVersion) {
        throw new Error(
          `SQLite 备份迁移版本不连续或非法：期望版本 ${expectedVersion}，实际发现版本 ${row.version}（${row.filename || 'unknown'}），拒绝恢复`
        );
      }
      const onDisk = diskByVersion.get(row.version);
      if (!onDisk) {
        throw new Error(
          `SQLite 备份包含未知迁移版本 ${row.version}（${row.filename || 'unknown'}），超出当前代码库已知迁移范围（1..${diskMigrations.length}），拒绝恢复`
        );
      }
      if (row.filename !== onDisk.filename) {
        throw new Error(
          `SQLite 备份迁移版本 ${row.version} 文件名不匹配：期望 ${onDisk.filename}，实际 ${row.filename}，拒绝恢复`
        );
      }
      if (row.checksum !== onDisk.checksum) {
        throw new Error(
          `SQLite 备份迁移文件 ${row.filename}（版本 ${row.version}）checksum 校验失败：期望 ${onDisk.checksum}，实际 ${row.checksum}，拒绝恢复`
        );
      }
      for (const tbl of extractCreatedTableNames(onDisk.sql)) {
        expectedTables.add(tbl);
      }
    }

    const schemaVersion = appliedRows[appliedRows.length - 1].version;

    // 1.5) 核验已应用迁移版本必须覆盖全部核心业务表的来源迁移，且不存在来自未应用高版本迁移的表结构
    const coreTableSet = new Set(REQUIRED_CORE_TABLES);
    let minRequiredSchemaVersion = 1;
    const unappliedMigrationTables = new Set();
    for (const mig of diskMigrations) {
      const created = extractCreatedTableNames(mig.sql);
      if (created.some(t => coreTableSet.has(t))) {
        minRequiredSchemaVersion = Math.max(minRequiredSchemaVersion, mig.version);
      }
      if (mig.version > schemaVersion) {
        for (const t of created) unappliedMigrationTables.add(t);
      }
    }
    if (schemaVersion < minRequiredSchemaVersion) {
      throw new Error(
        `SQLite 备份迁移版本不完整（当前 schemaVersion=${schemaVersion}，核心表要求至少 v${minRequiredSchemaVersion}），拒绝恢复`
      );
    }
    const unexpectedFutureTables = [...unappliedMigrationTables].filter(t => existingTables.has(t)).sort();
    if (unexpectedFutureTables.length > 0) {
      throw new Error(
        `SQLite 备份包含未在 schema_migrations 中记录的高版本表结构（${unexpectedFutureTables.slice(0, 6).join(', ')}），迁移元数据与表结构不一致，拒绝恢复`
      );
    }

    // 2) 项目核心表结构完整性核验
    const missingTables = [...expectedTables].filter(t => !existingTables.has(t)).sort();
    if (missingTables.length > 0) {
      throw new Error(
        `SQLite 备份结构不完整（缺少 ${missingTables.length} 张浔味核心表：${missingTables.slice(0, 8).join(', ')}），拒绝恢复`
      );
    }

    // 2.5) 以已应用迁移版本 1..schemaVersion 的标准结构为基准，完整校验实际 Schema Fingerprint
    //      （表与字段、主键/唯一/检查约束、外键与组合外键、业务索引、必要触发器与视图），
    //      杜绝缺触发器、缺业务约束/外键/唯一索引或 schema_migrations 与实际 Schema 不一致的库通过校验。
    const expectedSchema = getReferenceSchemaForMigrations(migrationsDir, diskMigrations, schemaVersion);
    const actualSchema = extractCanonicalDatabaseSchema(roDb);
    const schemaDiff = compareCanonicalSchemas(expectedSchema, actualSchema);
    if (!schemaDiff.ok) {
      const summary = schemaDiff.mismatches.slice(0, 4).map(m => m.message).join('；');
      const err = new Error(
        `SQLite 备份实际 Schema 结构与迁移版本 v${schemaVersion} 标准结构不一致（${summary}），拒绝恢复`
      );
      err.code = 'ERR_SQLITE_SCHEMA_MISMATCH';
      err.details = {
        schemaVersion,
        expectedFingerprint: schemaDiff.expectedFingerprint,
        actualFingerprint: schemaDiff.actualFingerprint,
        mismatches: schemaDiff.mismatches,
      };
      throw err;
    }

    // 3) 项目组织标识与元数据核验
    const orgRow = roDb.get(
      'SELECT id, code, name, org_type, status, metadata_json FROM organizations WHERE id = ?',
      [orgId]
    );
    if (!orgRow) {
      throw new Error(`非浔味项目数据库：organizations 表缺少目标组织标识 ${orgId}，拒绝恢复`);
    }
    if (expectedOrgCode && orgRow.code !== expectedOrgCode) {
      throw new Error(
        `非浔味项目数据库：组织代码不匹配（期望 ${expectedOrgCode}，实际 ${orgRow.code}），拒绝恢复`
      );
    }
    if (orgRow.org_type !== 'headquarters') {
      throw new Error(`非浔味项目数据库：组织类型异常（期望 headquarters，实际 ${orgRow.org_type}），拒绝恢复`);
    }

    let orgMeta;
    try {
      orgMeta = JSON.parse(orgRow.metadata_json || '{}');
    } catch {
      throw new Error('SQLite 备份 organizations.metadata_json 损坏，无法解析项目存储元数据，拒绝恢复');
    }
    if (!orgMeta || typeof orgMeta !== 'object' || Array.isArray(orgMeta)) {
      throw new Error('SQLite 备份 organizations.metadata_json 结构非法，拒绝恢复');
    }

    const storageId = typeof orgMeta.storageId === 'string' && orgMeta.storageId.trim()
      ? orgMeta.storageId.trim()
      : null;
    if (requireStorageId && !storageId) {
      throw new Error('非浔味合法存储环境：organizations.metadata_json 缺少有效存储身份 storageId，拒绝恢复');
    }

    const businessWriteCount = Number.isSafeInteger(orgMeta.businessWriteCount) && orgMeta.businessWriteCount >= 0
      ? orgMeta.businessWriteCount
      : 0;
    const recoveryEpoch = normalizeRecoveryEpoch(orgMeta.recoveryEpoch);
    const recoveryEpochSeq = Number.isSafeInteger(orgMeta.recoveryEpochSeq) && orgMeta.recoveryEpochSeq >= 0
      ? orgMeta.recoveryEpochSeq
      : parseRecoveryEpochSeq(recoveryEpoch);

    return {
      ok: true,
      backupPath: absPath,
      sizeBytes: stat.size,
      sha256: actualSha256,
      embeddedSha256,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
      schemaVersion,
      latestSchemaVersion: diskMigrations.length,
      minRequiredSchemaVersion,
      isHistoricalSchemaVersion: schemaVersion < diskMigrations.length,
      schemaFingerprint: actualSchema.fingerprint,
      appliedMigrationCount: appliedRows.length,
      orgId: orgRow.id,
      orgCode: orgRow.code,
      journalMode: roDb.pragmas.journalMode,
      storageId,
      boundJsonPath: typeof orgMeta.boundJsonPath === 'string' && orgMeta.boundJsonPath.trim()
        ? resolve(orgMeta.boundJsonPath.trim())
        : null,
      boundSqlitePath: typeof orgMeta.boundSqlitePath === 'string' && orgMeta.boundSqlitePath.trim()
        ? resolve(orgMeta.boundSqlitePath.trim())
        : null,
      cutoverLocked: Boolean(orgMeta.cutoverLocked || businessWriteCount > 0),
      businessWriteCount,
      lastBusinessWriteAt: typeof orgMeta.lastBusinessWriteAt === 'string' ? orgMeta.lastBusinessWriteAt : null,
      lastBusinessWriteAction: typeof orgMeta.lastBusinessWriteAction === 'string' ? orgMeta.lastBusinessWriteAction : null,
      lastBusinessWriteId: typeof orgMeta.lastBusinessWriteId === 'string' ? orgMeta.lastBusinessWriteId : null,
      recoveryEpoch,
      recoveryEpochSeq,
      lastRecovery: orgMeta.lastRecovery && typeof orgMeta.lastRecovery === 'object' ? orgMeta.lastRecovery : null,
      seededDemoData: Boolean(orgMeta.seededDemoData),
    };
  } finally {
    if (roDb) {
      roDb.close();
    }
  }
}

function finalizeExclusiveFile(
  stagingPath,
  targetDir,
  prefix,
  stamp,
  sha256,
  { fsOps = DEFAULT_FS_OPS, durabilityWarnings = null, platform = process.platform } = {}
) {
  const candidates = [];
  for (let seq = 0; seq < 100; seq++) {
    candidates.push(join(targetDir, `${prefix}-${stamp}-${String(seq).padStart(2, '0')}-sha256-${sha256}.sqlite`));
  }
  for (let retry = 0; retry < 16; retry++) {
    candidates.push(join(targetDir, `${prefix}-${stamp}-${randomBytes(3).toString('hex')}-sha256-${sha256}.sqlite`));
  }

  for (const candidate of candidates) {
    let linked = false;
    try {
      linkSync(stagingPath, candidate);
      linked = true;
      tryChmod(candidate, 0o600);
      durableFsyncFile(candidate, { fsOps, durabilityWarnings, platform });
      durableFsyncDirectory(targetDir, { fsOps, durabilityWarnings, platform });
      try { unlinkSync(stagingPath); } catch { /* ignore */ }
      return candidate;
    } catch (err) {
      if (linked) {
        try { unlinkSync(candidate); } catch { /* ignore */ }
        throw err;
      }
      if (err && err.code === 'EEXIST') continue;
      // Fallback for filesystems without hard links (EXDEV/EPERM/ENOTSUP/ENOSYS)
      if (err && ['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(err.code)) {
        const buf = readFileSync(stagingPath);
        let fd;
        try {
          fd = fsOps.openSync(candidate, 'wx', 0o600);
        } catch (openErr) {
          if (openErr && openErr.code === 'EEXIST') continue;
          throw openErr;
        }
        try {
          writeFileSync(fd, buf);
          try {
            fsOps.fsyncSync(fd);
          } catch (syncErr) {
            if (isUnsupportedFsyncError(syncErr, { isDirectory: false, platform })) {
              if (Array.isArray(durabilityWarnings)) {
                durabilityWarnings.push(`当前文件系统不支持文件 fsync (${syncErr.code}): ${candidate}`);
              }
            } else {
              throw createDurabilityError('备份文件', candidate, syncErr);
            }
          }
          fsOps.closeSync(fd);
          fd = undefined;
          durableFsyncDirectory(targetDir, { fsOps, durabilityWarnings, platform });
        } catch (wErr) {
          if (fd !== undefined) {
            try { fsOps.closeSync(fd); } catch { /* ignore */ }
          }
          try { unlinkSync(candidate); } catch { /* ignore */ }
          throw wErr;
        }
        try { unlinkSync(stagingPath); } catch { /* ignore */ }
        return candidate;
      }
      throw err;
    }
  }
  throw new Error('并发 SQLite 备份文件名冲突，多次独占创建重试失败');
}

/**
 * WAL 模式一致热备：
 * 使用 SQLite 原生 `VACUUM INTO ?` 生成独立一致快照（彻底避免仅拷贝主库文件漏掉 WAL 页），
 * 严禁直接复制主库文件；完成后只读核验 integrity_check / foreign_key_check / 项目库真实性，
 * 计算 SHA-256 并嵌入文件名，独占落盘 + 持久化刷盘校验 + 回读校验 + 受管轮转。
 * 任何持久化 I/O 故障均立即报错且不删除任何既有备份。
 */
export function runSqliteBackup({
  source,
  backupDir,
  prefix,
  keep,
  rotate = true,
  lockTimeoutMs,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  orgId = DEFAULT_ORG_ID,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  isAlive = isProcessAlive,
  now = new Date(),
  env = process.env,
  _fsOps = DEFAULT_FS_OPS,
  _platform = process.platform,
} = {}) {
  const sourcePath = resolveDatabasePath(source, env);
  if (sourcePath === ':memory:') {
    throw new Error('内存数据库 :memory: 不支持文件热备，请指定 SQLite 文件路径');
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`源 SQLite 数据库不存在: ${sourcePath}`);
  }
  const sourceStat = statSync(sourcePath);
  if (sourceStat.size === 0) {
    throw new Error(`源 SQLite 数据库为空文件（0 字节），拒绝备份: ${sourcePath}`);
  }

  const targetDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
  const keepCount = parseKeepCount(keep ?? env.BACKUP_KEEP, DEFAULT_SQLITE_BACKUP_KEEP);
  const timeoutMs = parseLockTimeoutMs(lockTimeoutMs ?? env.BACKUP_LOCK_TIMEOUT_MS, DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS);
  const resolvedPrefix = sanitizePrefix(prefix || derivePrefixFromDbPath(sourcePath));
  const clock = now instanceof Date ? now : new Date(now);
  const durabilityWarnings = [];

  mkdirSync(targetDir, { recursive: true });
  const backupLockPath = deriveBackupLockPath(targetDir);
  const lockHandle = acquireExclusiveLock(backupLockPath, {
    owner: 'sqlite-backup',
    meta: { backupDir: targetDir, sourcePath, method: 'VACUUM_INTO' },
    now: () => clock,
    isAlive,
    timeoutMs,
    onConflictMessage: (existing, { timedOut }) => (
      timedOut
        ? `获取备份目录独占锁超时（${timeoutMs}ms）：${backupLockPath} 正被存活进程 PID=${existing.pid} 占用`
        : `备份目录独占锁被占用：${backupLockPath}（PID=${existing.pid}）`
    ),
  });

  const stagingPath = join(
    targetDir,
    `.tmp-vacuum-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`
  );
  let createdBackupPath = null;
  let newBackupVerified = false;

  try {
    let sourceWalMode = null;
    let sourceSqliteVersion = null;
    const srcDb = openDatabase({ path: sourcePath, busyTimeoutMs, env });
    try {
      const info = srcDb.getInfo();
      sourceWalMode = info.pragmas.journalMode;
      sourceSqliteVersion = info.sqliteVersion;
      if (existsSync(stagingPath)) {
        unlinkSync(stagingPath);
      }
      // 关键：VACUUM INTO 在单读事务快照内输出完整、一致、自包含的 SQLite 单文件，包含全部已提交的 WAL 帧。
      srcDb.run('VACUUM INTO ?', [stagingPath]);
    } finally {
      srcDb.close();
    }

    tryChmod(stagingPath, 0o600);
    // 确保快照没有附带任何 sidecar 文件
    removeSidecars(stagingPath);
    // 严格持久化校验：区分平台不支持与真实 I/O 故障
    durableFsyncFile(stagingPath, { fsOps: _fsOps, durabilityWarnings, platform: _platform });

    // 1) 在计算 SHA-256 之前以只读方式校验快照内部完整性、外键与项目库真实性
    const preCheck = verifySqliteBackup(stagingPath, {
      requireEmbeddedSha256: false,
      orgId,
      migrationsDir,
      busyTimeoutMs,
    });
    const sha256 = preCheck.sha256;
    const stamp = formatBeijingTimestamp(clock);

    // 2) 以内嵌 SHA-256 + 北京时间时间戳独占落盘，并执行文件与目录 fsync
    const backupPath = finalizeExclusiveFile(stagingPath, targetDir, resolvedPrefix, stamp, sha256, {
      fsOps: _fsOps,
      durabilityWarnings,
      platform: _platform,
    });
    createdBackupPath = backupPath;

    // 3) 回读校验最终备份文件的 SHA-256 与完整性
    let postCheck;
    try {
      postCheck = verifySqliteBackup(backupPath, {
        requireEmbeddedSha256: true,
        expectedSha256: sha256,
        orgId,
        migrationsDir,
        busyTimeoutMs,
      });
      newBackupVerified = true;
    } catch (verifyErr) {
      try { unlinkSync(backupPath); } catch { /* ignore */ }
      createdBackupPath = null;
      throw verifyErr;
    }

    // 4) 仅在新备份完整持久化且回读核验通过后，才对常规受管前缀执行旧备份轮转；
    //    pre-restore-* / pre-import-* 与源文件、本次新备份强制保护
    const removedFiles = [];
    const isProtectedPrefix = resolvedPrefix.startsWith('pre-restore') || resolvedPrefix.startsWith('pre-import');
    let keptCount = 1;
    if (rotate && !isProtectedPrefix) {
      const managedRe = makeManagedSqliteBackupRegex(resolvedPrefix);
      const sourceId = getFileIdentity(sourcePath);
      const newBackupId = getFileIdentity(backupPath);
      const otherManaged = readdirSync(targetDir)
        .filter(name => managedRe.test(name))
        .map(name => ({ name, fullPath: join(targetDir, name), id: getFileIdentity(join(targetDir, name)) }))
        .filter(entry => !isSameFileIdentity(entry.id, sourceId) && !isSameFileIdentity(entry.id, newBackupId))
        .sort((a, b) => a.name.localeCompare(b.name));

      const maxOther = keepCount - 1;
      if (otherManaged.length > maxOther) {
        const excess = otherManaged.slice(0, otherManaged.length - maxOther);
        for (const entry of excess) {
          if (isSameFileIdentity(entry.id, sourceId) || isSameFileIdentity(entry.id, newBackupId)) continue;
          unlinkSync(entry.fullPath);
          removedFiles.push(entry.fullPath);
        }
        if (removedFiles.length > 0) {
          durableFsyncDirectory(targetDir, { fsOps: _fsOps, durabilityWarnings, platform: _platform });
        }
      }
      keptCount = 1 + (otherManaged.length - removedFiles.length);
    }

    return {
      ok: true,
      method: 'VACUUM_INTO',
      sourcePath,
      sourceJournalMode: sourceWalMode,
      sqliteVersion: sourceSqliteVersion,
      backupPath,
      sizeBytes: postCheck.sizeBytes,
      sha256: postCheck.sha256,
      schemaVersion: postCheck.schemaVersion,
      storageId: postCheck.storageId,
      businessWriteCount: postCheck.businessWriteCount,
      cutoverLocked: postCheck.cutoverLocked,
      integrityCheck: postCheck.integrityCheck,
      foreignKeyViolations: postCheck.foreignKeyViolations,
      durabilityVerified: durabilityWarnings.length === 0,
      durabilityWarnings,
      keptCount,
      removedFiles,
      lockPath: backupLockPath,
      createdAt: clock.toISOString(),
    };
  } catch (err) {
    if (existsSync(stagingPath)) {
      try { unlinkSync(stagingPath); } catch { /* ignore */ }
    }
    removeSidecars(stagingPath);
    if (createdBackupPath && !newBackupVerified && err?.code === 'ERR_BACKUP_DURABILITY_FAILED' && existsSync(createdBackupPath)) {
      try { unlinkSync(createdBackupPath); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    lockHandle.release();
  }
}

/**
 * 从经 SHA-256 与项目库真实性校验的 SQLite 热备快照恢复目标数据库：
 * 1) 拒绝自定义锁路径；
 * 2) 恢复前完整校验快照 SHA-256、integrity_check、foreign_key_check、迁移连续性/文件名/checksum、核心表与项目组织标识；
 * 3) 独占获取目标库同目录（及跨目录关联 JSON 清单目录）的 server.lock；
 * 4) 拷贝到同目录临时文件并再次在替换前核验临时文件 SHA-256、完整性、存储身份与目标环境归属；
 * 5) 若目标库已存在，先用 VACUUM INTO 留存 pre-restore-* 热备；
 * 6) 原子替换主库、校验已安装文件摘要一致、以 WAL 模式复核完整性并写入恢复审计与元数据；
 * 7) 严禁自动解除已切流环境的 cutoverLocked 保护或重开 JSON 写入；
 *    若显式传入 syncManifest=true，则同步更新 JSON/SQLite 双清单（保持 cutoverLocked 不降级，并保留恢复前指纹与恢复记录）。
 */
export function runSqliteRestore({
  from,
  target,
  jsonPath,
  backupDir,
  lockPath,
  syncManifest = false,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  orgId = DEFAULT_ORG_ID,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  isAlive = isProcessAlive,
  onLockAcquired,
  now = new Date(),
  env = process.env,
  _fsOps = DEFAULT_FS_OPS,
  _platform = process.platform,
  _beforeStageCopy = null,
  _beforeManifestWrite = null,
} = {}) {
  if (lockPath !== undefined) {
    throw new Error('禁止自定义服务锁路径（lockPath），服务锁路径固定由目标数据库路径推导');
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'SERVER_LOCK_PATH') && env.SERVER_LOCK_PATH !== undefined) {
    throw new Error('禁止通过环境变量 SERVER_LOCK_PATH 自定义服务锁路径，服务锁路径固定由目标数据库路径推导');
  }

  const rawFrom = from || env.RESTORE_SQLITE_FROM;
  if (!rawFrom || String(rawFrom).trim() === '') {
    throw new Error('请通过 --from <backups/...-sha256-....sqlite> 或环境变量 RESTORE_SQLITE_FROM 指定待恢复的 SQLite 快照');
  }

  const fromPath = resolve(String(rawFrom).trim());
  const targetPath = resolveDatabasePath(target || env.RESTORE_SQLITE_TARGET, env);
  if (targetPath === ':memory:') {
    throw new Error('目标路径不支持 :memory:');
  }
  const explicitJsonPath = jsonPath ? resolve(String(jsonPath).trim()) : null;
  const preBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
  const resolvedLockPath = deriveServerLockPath(targetPath);
  const clock = now instanceof Date ? now : new Date(now);
  const durabilityWarnings = [];

  // 1) 预检待恢复快照（SHA-256 + integrity_check + foreign_key_check + 迁移/核心表/组织真实性）
  const verified = verifySqliteBackup(fromPath, {
    requireEmbeddedSha256: true,
    orgId,
    migrationsDir,
    busyTimeoutMs,
  });

  // 2) 按字典序独占获取目标目录及关联 JSON 目录的 server.lock
  const lockHandles = new Map();
  const acquireRestoreLock = filePath => {
    if (!filePath || filePath === ':memory:') return null;
    const lp = deriveServerLockPath(filePath);
    if (lockHandles.has(lp)) return lockHandles.get(lp);
    const handle = acquireExclusiveLock(lp, {
      owner: 'restore',
      meta: { dbPath: targetPath, fromPath, kind: 'sqlite' },
      now: () => clock,
      isAlive,
      timeoutMs: 0,
      onConflictMessage: existing => (
        existing.owner === 'restore'
          ? `检测到另一个恢复任务正在执行（锁文件 ${lp}，PID=${existing.pid}），拒绝并发恢复！`
          : `检测到服务正在运行（锁文件 ${lp}，PID=${existing.pid}）。在线替换 SQLite 文件会导致 WAL 损坏，必须先停止服务后再执行恢复！`
      ),
    });
    lockHandles.set(lp, handle);
    return handle;
  };

  const initialLockTargets = new Map();
  initialLockTargets.set(resolvedLockPath, targetPath);
  for (const candidateJson of [explicitJsonPath, verified.boundJsonPath]) {
    if (candidateJson) {
      const lp = deriveServerLockPath(candidateJson);
      if (!initialLockTargets.has(lp)) initialLockTargets.set(lp, candidateJson);
    }
  }

  try {
    for (const lp of [...initialLockTargets.keys()].sort()) {
      acquireRestoreLock(initialLockTargets.get(lp));
    }
    const primaryLock = lockHandles.get(resolvedLockPath);

    if (typeof onLockAcquired === 'function') {
      onLockAcquired({
        lockPath: resolvedLockPath,
        targetPath,
        pid: primaryLock.pid,
        token: primaryLock.token,
      });
    }

    mkdirSync(dirname(targetPath), { recursive: true });

    // 3) 持锁状态下读取现有目标环境信息（目标库 + SQLite 清单 + 跨目录 JSON 清单）
    const targetDbInfo = inspectExistingTargetDbReadOnly(targetPath, { orgId, busyTimeoutMs });
    const sqliteManifestPath = deriveStorageStatePath(targetPath);
    const sqliteManifest = sqliteManifestPath && existsSync(sqliteManifestPath)
      ? readStorageManifest(sqliteManifestPath)
      : null;

    const discoveredJsonPath =
      explicitJsonPath ||
      (sqliteManifest && (!sqliteManifest.sqlitePath || sqliteManifest.sqlitePath === targetPath) ? sqliteManifest.jsonPath : null) ||
      targetDbInfo?.boundJsonPath ||
      verified.boundJsonPath ||
      null;

    if (discoveredJsonPath) {
      acquireRestoreLock(discoveredJsonPath);
    }

    const jsonManifestPath = discoveredJsonPath ? deriveStorageStatePath(discoveredJsonPath) : null;
    const jsonManifest = jsonManifestPath && jsonManifestPath !== sqliteManifestPath && existsSync(jsonManifestPath)
      ? readStorageManifest(jsonManifestPath)
      : null;

    const sqliteManifestApplies = Boolean(
      sqliteManifest && (!sqliteManifest.sqlitePath || sqliteManifest.sqlitePath === targetPath)
    );
    const jsonManifestApplies = Boolean(
      jsonManifest && (!jsonManifest.sqlitePath || jsonManifest.sqlitePath === targetPath)
    );
    const applicableManifests = [
      sqliteManifestApplies ? sqliteManifest : null,
      jsonManifestApplies ? jsonManifest : null,
    ].filter(Boolean);

    if (sqliteManifestApplies && jsonManifestApplies && sqliteManifest.storageId !== jsonManifest.storageId) {
      throw new Error(
        `目标环境双目录 storage-state.json 存储身份 storageId 不一致（SQLite目录：${sqliteManifest.storageId}，JSON目录：${jsonManifest.storageId}），拒绝恢复`
      );
    }

    // 4) 校验待恢复快照与目标环境的存储身份与归属（全部在触碰目标库之前完成！）
    const envStorageIds = new Set(
      [
        targetDbInfo?.storageId,
        ...applicableManifests.map(m => m.storageId),
      ].filter(Boolean)
    );
    if (envStorageIds.size > 1) {
      throw new Error(
        `目标环境存储身份冲突（${[...envStorageIds].join(' vs ')}），拒绝恢复`
      );
    }
    const targetEnvStorageId = envStorageIds.size === 1 ? [...envStorageIds][0] : null;
    if (targetEnvStorageId) {
      if (!verified.storageId || verified.storageId !== targetEnvStorageId) {
        throw new Error(
          `待恢复快照存储身份（storageId=${verified.storageId || '<none>'}）与目标环境（storageId=${targetEnvStorageId}）不匹配，拒绝跨环境恢复`
        );
      }
    }

    if (verified.boundSqlitePath && resolve(verified.boundSqlitePath) !== targetPath) {
      throw new Error(
        `待恢复快照绑定的目标数据库路径为 ${verified.boundSqlitePath}，与当前恢复目标 ${targetPath} 不一致，拒绝错位恢复`
      );
    }
    const targetEnvJsonPath =
      applicableManifests.find(m => m.jsonPath)?.jsonPath ||
      targetDbInfo?.boundJsonPath ||
      explicitJsonPath ||
      null;
    if (verified.boundJsonPath && targetEnvJsonPath && resolve(verified.boundJsonPath) !== resolve(targetEnvJsonPath)) {
      throw new Error(
        `待恢复快照绑定的 JSON 数据路径为 ${verified.boundJsonPath}，与目标环境 ${targetEnvJsonPath} 不一致，拒绝错位恢复`
      );
    }
    const targetEnvSchemaVersion = Math.max(
      targetDbInfo?.schemaVersion || 0,
      ...applicableManifests.map(m => m.schemaVersion || 0)
    );
    const historicalSchemaDowngrade = Boolean(
      targetEnvSchemaVersion > 0 && verified.schemaVersion < targetEnvSchemaVersion
    );
    if (historicalSchemaDowngrade && !syncManifest) {
      throw new Error(
        `待恢复快照迁移版本（v${verified.schemaVersion}）低于目标环境当前版本（v${targetEnvSchemaVersion}），默认拒绝降级恢复；` +
          `若该快照为合法历史版本备份（>= v${verified.minRequiredSchemaVersion} 且完整通过对应版本 Schema 校验）并确需回退恢复，请显式传入 --sync-manifest（恢复后服务启动将按迁移序列自动前向升级）`
      );
    }
    const schemaCompatibility = {
      backupSchemaVersion: verified.schemaVersion,
      latestSchemaVersion: verified.latestSchemaVersion,
      minRequiredSchemaVersion: verified.minRequiredSchemaVersion,
      targetEnvSchemaVersion,
      isHistoricalSchemaVersion: verified.isHistoricalSchemaVersion,
      historicalSchemaDowngradeAuthorized: historicalSchemaDowngrade && Boolean(syncManifest),
      schemaFingerprint: verified.schemaFingerprint,
    };

    // 5) 在同目录构建临时安装文件并在替换前二次全量校验（防止源快照 TOCTOU 替换或落盘损坏）
    if (typeof _beforeStageCopy === 'function') {
      _beforeStageCopy({ fromPath, targetPath });
    }
    const backupBuf = readFileSync(fromPath);
    const copySha256 = computeSha256(backupBuf);
    if (copySha256 !== verified.sha256) {
      throw new Error(
        `待恢复快照在校验与拷贝之间发生变更（预期 SHA-256=${verified.sha256}，读取=${copySha256}），已中止恢复且原库未动`
      );
    }

    const tmpPath = `${targetPath}.restore.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let fd;
    let stagedVerified;
    try {
      fd = _fsOps.openSync(tmpPath, 'wx', 0o600);
      writeFileSync(fd, backupBuf);
      try {
        _fsOps.fsyncSync(fd);
      } catch (syncErr) {
        if (isUnsupportedFsyncError(syncErr, { isDirectory: false, platform: _platform })) {
          durabilityWarnings.push(`当前文件系统不支持临时恢复文件 fsync (${syncErr.code}): ${tmpPath}`);
        } else {
          throw createDurabilityError('待安装恢复文件', tmpPath, syncErr);
        }
      }
      _fsOps.closeSync(fd);
      fd = undefined;

      // 替换前直接对临时安装文件做完整项目库真实性与摘要校验
      stagedVerified = verifySqliteBackup(tmpPath, {
        requireEmbeddedSha256: false,
        expectedSha256: verified.sha256,
        orgId,
        migrationsDir,
        busyTimeoutMs,
      });
      if (targetEnvStorageId && stagedVerified.storageId !== targetEnvStorageId) {
        throw new Error(
          `临时安装文件存储身份（${stagedVerified.storageId || '<none>'}）与目标环境（${targetEnvStorageId}）不一致，已中止恢复`
        );
      }
    } catch (err) {
      if (fd !== undefined) {
        try { _fsOps.closeSync(fd); } catch { /* ignore */ }
      }
      if (existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      removeSidecars(tmpPath);
      throw err;
    }

    // 6) 若目标库已存在且非空，先做一份 pre-restore-* WAL 热备（此时所有待恢复校验均已通过）
    let preRestoreBackupPath = null;
    try {
      if (existsSync(targetPath) && statSync(targetPath).size > 0) {
        const preRes = runSqliteBackup({
          source: targetPath,
          backupDir: preBackupDir,
          prefix: `pre-restore-${derivePrefixFromDbPath(targetPath)}`,
          rotate: false,
          busyTimeoutMs,
          orgId,
          migrationsDir,
          isAlive,
          now: clock,
          env,
          _fsOps,
          _platform,
        });
        preRestoreBackupPath = preRes.backupPath;
      }
    } catch (err) {
      if (existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      removeSidecars(tmpPath);
      throw err;
    }

    // 7) 计算恢复前指纹、切流保护状态、新恢复世代（recoveryEpoch）与恢复记录
    //    - 正式历史恢复生成独立于 businessWriteCount 的全新 recoveryEpoch，彻底阻断旧世代副本绕过启动校验；
    //    - 恢复绝不得自动解除曾正式切流的 cutoverLocked 保护。
    const priorWriteCount = Math.max(
      targetDbInfo?.businessWriteCount || 0,
      ...applicableManifests.map(m => m.businessWriteCount || 0)
    );
    const wasCutoverLocked = Boolean(
      targetDbInfo?.cutoverLocked ||
      applicableManifests.some(m => m.cutoverLocked || (m.businessWriteCount || 0) > 0) ||
      priorWriteCount > 0
    );
    const finalCutoverLocked = Boolean(
      wasCutoverLocked || stagedVerified.cutoverLocked || stagedVerified.businessWriteCount > 0
    );
    const effectiveStorageId = targetEnvStorageId || stagedVerified.storageId || null;
    const effectiveJsonPath = targetEnvJsonPath || stagedVerified.boundJsonPath || null;

    const authPriorManifest = [...applicableManifests]
      .sort((a, b) => (
        (b.recoveryEpochSeq || 0) - (a.recoveryEpochSeq || 0) ||
        (b.businessWriteCount - a.businessWriteCount) ||
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
      ))[0] || null;
    const priorRecoveryHistory = [
      ...(authPriorManifest?.recoveryHistory || []),
      ...applicableManifests.flatMap(m => m.recoveryHistory || []),
      ...(targetDbInfo?.recoveryHistory || []),
    ].reduce((acc, rec) => {
      if (rec && rec.recoveryId && !acc.some(x => x.recoveryId === rec.recoveryId)) acc.push(rec);
      return acc;
    }, []);

    const nextEpoch = createNextRecoveryEpoch([
      targetDbInfo?.recoveryEpochSeq || 0,
      targetDbInfo?.recoveryEpoch || null,
      stagedVerified.recoveryEpochSeq || 0,
      stagedVerified.recoveryEpoch || null,
      ...applicableManifests.flatMap(m => [m.recoveryEpochSeq || 0, m.recoveryEpoch || null]),
      ...priorRecoveryHistory.flatMap(r => [r?.recoveryEpochSeq || 0, r?.recoveryEpoch || null]),
    ]);

    const previousFingerprint = {
      storageId: targetEnvStorageId || null,
      recoveryEpoch: targetDbInfo?.recoveryEpoch || authPriorManifest?.recoveryEpoch || null,
      recoveryEpochSeq: Math.max(
        targetDbInfo?.recoveryEpochSeq || 0,
        ...applicableManifests.map(m => m.recoveryEpochSeq || 0)
      ),
      businessWriteCount: priorWriteCount,
      cutoverLocked: wasCutoverLocked,
      lastBusinessWriteAt:
        ((targetDbInfo?.businessWriteCount || 0) >= (authPriorManifest?.businessWriteCount || 0)
          ? targetDbInfo?.lastBusinessWriteAt
          : null) ||
        authPriorManifest?.lastBusinessWriteAt ||
        targetDbInfo?.lastBusinessWriteAt ||
        null,
      lastBusinessWriteAction:
        ((targetDbInfo?.businessWriteCount || 0) >= (authPriorManifest?.businessWriteCount || 0)
          ? targetDbInfo?.lastBusinessWriteAction
          : null) ||
        authPriorManifest?.lastBusinessWriteAction ||
        targetDbInfo?.lastBusinessWriteAction ||
        null,
      lastBusinessWriteId:
        ((targetDbInfo?.businessWriteCount || 0) >= (authPriorManifest?.businessWriteCount || 0)
          ? targetDbInfo?.lastBusinessWriteId
          : null) ||
        authPriorManifest?.lastBusinessWriteId ||
        targetDbInfo?.lastBusinessWriteId ||
        null,
      schemaVersion: Math.max(
        targetDbInfo?.schemaVersion || 0,
        ...applicableManifests.map(m => m.schemaVersion || 0)
      ) || null,
      preRestoreBackupPath,
    };

    const recoveryRecord = {
      recoveryId: randomUUID(),
      type: 'sqlite_restore',
      at: clock.toISOString(),
      fromBackupPath: fromPath,
      backupSha256: stagedVerified.sha256,
      preRestoreBackupPath,
      syncManifest: Boolean(syncManifest),
      recoveryEpoch: nextEpoch.recoveryEpoch,
      recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
      previousFingerprint,
      restoredFingerprint: {
        storageId: effectiveStorageId,
        recoveryEpoch: nextEpoch.recoveryEpoch,
        recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
        backupRecoveryEpoch: stagedVerified.recoveryEpoch || null,
        businessWriteCount: stagedVerified.businessWriteCount,
        lastBusinessWriteAt: stagedVerified.lastBusinessWriteAt,
        lastBusinessWriteAction: stagedVerified.lastBusinessWriteAction,
        lastBusinessWriteId: stagedVerified.lastBusinessWriteId,
        schemaVersion: stagedVerified.schemaVersion,
      },
      cutoverLockedAfter: finalCutoverLocked,
    };

    const nextRecoveryHistory = [...priorRecoveryHistory, recoveryRecord].slice(-20);

    // 8) 在临时安装文件（tmpPath）内写入新 recoveryEpoch、切流锁继承状态与恢复审计，
    //    并完成 checkpoint + fsync；此步若失败，原目标库与双清单 100% 未动。
    let stagedDb = null;
    try {
      stagedDb = openDatabase({ path: tmpPath, busyTimeoutMs, env });
      const ic = stagedDb.all('PRAGMA integrity_check');
      if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok') {
        throw new Error(`临时安装文件 integrity_check 异常: ${JSON.stringify(ic)}`);
      }
      const fk = stagedDb.all('PRAGMA foreign_key_check');
      if (fk.length > 0) {
        throw new Error(`临时安装文件存在 ${fk.length} 条外键违规`);
      }

      withTransaction(stagedDb, tx => {
        const catRepo = createCatalogRepository(tx);
        const auditRepo = createAuditRepository(tx);

        // P1-08 历史恢复安全失效策略：恢复后既有活跃会话与未消费邀请全部置为 revoked，
        // 严禁历史副本恢复让已撤销/过期会话或未消费邀请重新生效。
        const ts = clock.toISOString();
        const hasSessionsTable = Boolean(
          tx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        );
        let invalidatedSessionsCount = 0;
        if (hasSessionsTable) {
          const sessRes = tx.run(
            `UPDATE sessions
                SET status = 'revoked',
                    revoked_at = ?,
                    revoke_reason = ?
              WHERE status = 'active'`,
            [ts, `db_restore:${nextEpoch.recoveryEpoch}`]
          );
          invalidatedSessionsCount = sessRes.changes;
        }
        const hasInvitesTable = Boolean(
          tx.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_invites'")
        );
        let invalidatedInvitesCount = 0;
        if (hasInvitesTable) {
          const invRes = tx.run(
            `UPDATE user_invites
                SET status = 'revoked',
                    updated_at = ?
              WHERE status = 'active'`,
            [ts]
          );
          invalidatedInvitesCount = invRes.changes;
        }
        recoveryRecord.securityInvalidation = {
          policy: 'revoke_all_active_sessions_and_unconsumed_invites_on_restore',
          invalidatedSessionsCount,
          invalidatedInvitesCount,
          invalidatedAt: ts,
        };

        const patch = {
          cutoverLocked: finalCutoverLocked,
          recoveryEpoch: nextEpoch.recoveryEpoch,
          recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
          lastRecovery: recoveryRecord,
          recoveryHistory: nextRecoveryHistory,
        };
        if (effectiveStorageId) patch.storageId = effectiveStorageId;
        if (effectiveJsonPath) patch.boundJsonPath = effectiveJsonPath;
        patch.boundSqlitePath = targetPath;
        catRepo.updateOrganizationMetadata(orgId, patch, clock);

        auditRepo.appendAuditLog(
          {
            organizationId: orgId,
            storeId: null,
            actorLabel: 'system/db-restore',
            action: 'db.restore.sqlite',
            targetType: 'organization',
            targetId: orgId,
            outcome: 'success',
            detail: recoveryRecord,
          },
          clock
        );
      });

      stagedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      stagedDb.close();
      stagedDb = null;

      removeSidecars(tmpPath);
      tryChmod(tmpPath, 0o600);
      durableFsyncFile(tmpPath, {
        fsOps: _fsOps,
        durabilityWarnings,
        platform: _platform,
      });

      // 9) 原子替换主库并清理旧 -wal/-shm，再以标准 WAL + PRAGMA 复核完整性
      removeSidecars(targetPath);
      renameSync(tmpPath, targetPath);
      tryChmod(targetPath, 0o600);
      durableFsyncDirectory(dirname(targetPath), {
        fsOps: _fsOps,
        durabilityWarnings,
        platform: _platform,
      });
    } catch (err) {
      if (stagedDb) {
        try { stagedDb.close(); } catch { /* ignore */ }
      }
      if (existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      removeSidecars(tmpPath);
      throw err;
    }

    const reopened = openDatabase({ path: targetPath, busyTimeoutMs, env });
    let restoredInfo;
    try {
      const ic = reopened.all('PRAGMA integrity_check');
      if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok') {
        throw new Error(`恢复后 SQLite integrity_check 异常: ${JSON.stringify(ic)}`);
      }
      const fk = reopened.all('PRAGMA foreign_key_check');
      if (fk.length > 0) {
        throw new Error(`恢复后 SQLite 存在 ${fk.length} 条外键违规`);
      }
      restoredInfo = reopened.getInfo();
    } finally {
      reopened.close();
    }

    // 10) JSON/SQLite 双清单同步处理：
    //     - 仅在显式 syncManifest=true 时同步写入新 recoveryEpoch 与切流状态；
    //     - 严禁解除已切流环境的 cutoverLocked（cutoverLocked 只能保持 true，不可降级为 false）；
    //     - 同目录或跨目录 JSON/SQLite 双清单保持完全一致；
    //     - 若中途清单落盘失败，抛出结构化可识别错误，保留 cutoverLocked 与 preRestoreBackupPath，
    //       启动阶段立即识别世代分叉并拒绝误启动，重跑带 --sync-manifest 的恢复即可安全收口。
    const manifestTargets = [];
    const seenManifestPaths = new Set();
    const pushManifestTarget = (mPath, existing) => {
      if (!mPath || seenManifestPaths.has(mPath)) return;
      seenManifestPaths.add(mPath);
      manifestTargets.push({ path: mPath, existing: existing || null });
    };
    if (sqliteManifestApplies && sqliteManifestPath) {
      pushManifestTarget(sqliteManifestPath, sqliteManifest);
    }
    if (jsonManifestApplies && jsonManifestPath) {
      pushManifestTarget(jsonManifestPath, jsonManifest);
    }
    // 灾备场景下若目标环境原本存在切流清单但双目录之一丢失（例如 SQLite 目录清空），
    // syncManifest=true 时补齐双目录清单以保持 JSON/SQLite 双清单完全一致。
    if (syncManifest && applicableManifests.length > 0) {
      if (sqliteManifestPath && (!sqliteManifest || sqliteManifestApplies)) {
        pushManifestTarget(sqliteManifestPath, sqliteManifest);
      }
      const derivedEffectiveJsonManifest = effectiveJsonPath ? deriveStorageStatePath(effectiveJsonPath) : null;
      if (
        derivedEffectiveJsonManifest &&
        derivedEffectiveJsonManifest !== sqliteManifestPath &&
        (!jsonManifest || jsonManifestApplies)
      ) {
        pushManifestTarget(derivedEffectiveJsonManifest, jsonManifest);
      }
    }

    const syncedManifestPaths = [];
    let manifestSynced = false;
    let manifestWarning = null;
    if (manifestTargets.length > 0) {
      if (syncManifest) {
        const baseManifest = authPriorManifest || applicableManifests[0] || manifestTargets.find(x => x.existing)?.existing;
        const nextManifestPayload = {
          ...baseManifest,
          storageId: effectiveStorageId || baseManifest.storageId,
          jsonPath: effectiveJsonPath || baseManifest.jsonPath || null,
          sqlitePath: targetPath,
          businessWriteCount: stagedVerified.businessWriteCount,
          cutoverLocked: finalCutoverLocked,
          lastBusinessWriteAt: stagedVerified.lastBusinessWriteAt,
          lastBusinessWriteAction: stagedVerified.lastBusinessWriteAction,
          lastBusinessWriteId: stagedVerified.lastBusinessWriteId,
          schemaVersion: stagedVerified.schemaVersion || baseManifest.schemaVersion,
          recoveryEpoch: nextEpoch.recoveryEpoch,
          recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
          lastRecovery: recoveryRecord,
          recoveryHistory: nextRecoveryHistory,
          updatedAt: clock.toISOString(),
        };
        for (let idx = 0; idx < manifestTargets.length; idx++) {
          const item = manifestTargets[idx];
          try {
            if (typeof _beforeManifestWrite === 'function') {
              _beforeManifestWrite({
                index: idx,
                total: manifestTargets.length,
                manifestPath: item.path,
                syncedManifestPaths: [...syncedManifestPaths],
                recoveryEpoch: nextEpoch.recoveryEpoch,
              });
            }
            writeStorageManifest(item.path, nextManifestPayload);
            syncedManifestPaths.push(item.path);
          } catch (manifestErr) {
            const remainingManifestPaths = manifestTargets.slice(idx).map(x => x.path);
            const wrapped = new Error(
              `SQLite 库已替换为新世代（recoveryEpoch=${nextEpoch.recoveryEpoch}），但同步切流状态清单 ${item.path} 失败：${manifestErr?.message || manifestErr}。` +
                '当前处于可识别的安全阻塞态（服务将因世代分叉拒绝启动，JSON 写入仍保持禁止）；请在排查磁盘/权限后重新执行带 --sync-manifest 的恢复（或恢复 preRestoreBackupPath）完成收口。',
              { cause: manifestErr }
            );
            wrapped.code = 'ERR_RECOVERY_MANIFEST_SYNC_FAILED';
            wrapped.details = {
              targetPath,
              preRestoreBackupPath,
              recoveryEpoch: nextEpoch.recoveryEpoch,
              recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
              cutoverLocked: finalCutoverLocked,
              syncedManifestPaths: [...syncedManifestPaths],
              failedManifestPath: item.path,
              remainingManifestPaths,
            };
            throw wrapped;
          }
        }
        manifestSynced = syncedManifestPaths.length > 0;
      } else {
        const diverged = manifestTargets.find(
          item =>
            item.existing && (
              item.existing.recoveryEpoch !== nextEpoch.recoveryEpoch ||
              item.existing.businessWriteCount > stagedVerified.businessWriteCount ||
              (item.existing.lastBusinessWriteId && item.existing.lastBusinessWriteId !== stagedVerified.lastBusinessWriteId)
            )
        );
        if (diverged) {
          manifestWarning =
            `持久化切流状态清单（${diverged.path}）仍停留在旧世代/状态（recoveryEpoch=${diverged.existing.recoveryEpoch || '<none>'}, businessWriteCount=${diverged.existing.businessWriteCount}），而恢复后 SQLite 已进入新世代（recoveryEpoch=${nextEpoch.recoveryEpoch}, businessWriteCount=${stagedVerified.businessWriteCount}）；` +
            '未传 --sync-manifest，启动防回退与世代校验闸门仍保持开启；如确认要以该历史时间点恢复对外服务，请显式传入 --sync-manifest（注：历史恢复仍不会解除切流保护，JSON 写入继续禁止）。';
        }
      }
    }

    return {
      ok: true,
      restoredFrom: fromPath,
      targetPath,
      sizeBytes: statSync(targetPath).size,
      sha256: stagedVerified.sha256,
      schemaVersion: stagedVerified.schemaVersion,
      schemaFingerprint: stagedVerified.schemaFingerprint,
      schemaCompatibility,
      storageId: effectiveStorageId,
      recoveryEpoch: nextEpoch.recoveryEpoch,
      recoveryEpochSeq: nextEpoch.recoveryEpochSeq,
      businessWriteCount: stagedVerified.businessWriteCount,
      cutoverLocked: finalCutoverLocked,
      journalMode: restoredInfo.pragmas.journalMode,
      preRestoreBackupPath,
      lockPath: resolvedLockPath,
      lockPaths: [...lockHandles.keys()],
      staleLockCleared: primaryLock.staleLockCleared,
      staleLockPid: primaryLock.staleLockPid,
      manifestSynced,
      syncedManifestPaths,
      manifestWarning,
      previousFingerprint,
      recoveryRecord,
      securityInvalidation: recoveryRecord.securityInvalidation || null,
      durabilityWarnings,
      restoredAt: clock.toISOString(),
    };
  } finally {
    for (const handle of [...lockHandles.values()].reverse()) {
      handle.release();
    }
    lockHandles.clear();
  }
}

export { DEFAULT_SQLITE_DB_PATH };
