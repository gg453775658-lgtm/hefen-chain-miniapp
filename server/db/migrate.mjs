import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransactionRollbackError, withTransaction } from './transaction.mjs';

export const DEFAULT_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'migrations'
);

const MIGRATION_FILE_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;
const FORBIDDEN_TX_KEYWORDS = new Set([
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
]);

export class MigrationError extends Error {
  constructor(message, code = 'ERR_MIGRATION_FAILED', details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'MigrationError';
    this.code = code;
    this.details = details;
  }
}

export function computeMigrationChecksum(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 剥离 SQL 注释与字面量/引号标识符，用于准确扫描语句起始关键字，
 * 避免注释或字符串中的 COMMIT/BEGIN/ROLLBACK 造成误报。
 */
function stripSqlCommentsAndLiterals(sql) {
  let out = '';
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // 单行注释 -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }

    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      out += ' ';
      continue;
    }

    // 单引号字符串 '...'
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += "''";
      continue;
    }

    // 双引号或反引号标识符
    if (ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += '""';
      continue;
    }

    // 方括号标识符 [...]
    if (ch === '[') {
      i++;
      while (i < len && sql[i] !== ']') i++;
      i = Math.min(len, i + 1);
      out += '""';
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * 迁移文件严禁自带事务控制语句（BEGIN/COMMIT/END/ROLLBACK/SAVEPOINT/RELEASE），
 * 防止提前提交外层事务导致错误 SQL 留下半建表或破坏原子性。
 * 同时允许合法的 `CREATE TRIGGER ... BEGIN ... END;` 触发器块语法。
 */
export function assertNoTransactionControlStatements(sql, filename = '<migration>') {
  const cleaned = stripSqlCommentsAndLiterals(sql);
  const parts = cleaned.split(';');
  let inTrigger = false;

  const checkStatementLead = (stmt, context) => {
    const trimmed = stmt.trim();
    if (!trimmed) return;
    const match = trimmed.match(/^([A-Z_]+)/i);
    if (!match) return;
    const keyword = match[1].toUpperCase();
    if (FORBIDDEN_TX_KEYWORDS.has(keyword)) {
      throw new MigrationError(
        `迁移文件 ${filename} 包含禁止的事务控制语句（${keyword}，位置：${context}），迁移事务必须由框架统一管理`,
        'ERR_MIGRATION_FORBIDDEN_TX_SQL',
        { filename, keyword, context }
      );
    }
  };

  for (const part of parts) {
    const stmt = part.trim();
    if (!stmt) continue;

    if (!inTrigger) {
      if (/^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(stmt)) {
        const beginMatch = stmt.match(/\bBEGIN\b/i);
        if (beginMatch) {
          inTrigger = true;
          const tail = stmt.slice(beginMatch.index + beginMatch[0].length).trim();
          if (tail) {
            checkStatementLead(tail, 'trigger_body');
          }
        }
        continue;
      }
      checkStatementLead(stmt, 'top_level');
    } else {
      if (/^END$/i.test(stmt)) {
        inTrigger = false;
        continue;
      }
      checkStatementLead(stmt, 'trigger_body');
    }
  }
}

export function ensureSchemaMigrationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY CHECK (version >= 1),
      filename TEXT NOT NULL UNIQUE CHECK (length(filename) >= 5),
      checksum TEXT NOT NULL CHECK (length(checksum) = 64),
      applied_at TEXT NOT NULL CHECK (length(applied_at) >= 20)
    ) STRICT;
  `);
}

export function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR, options = {}) {
  const { allowEmpty = false } = options;
  const dir = resolve(migrationsDir);
  if (!existsSync(dir)) {
    throw new MigrationError(`迁移目录不存在：${dir}`, 'ERR_MIGRATIONS_DIR_MISSING', { dir });
  }

  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.sql'))
    .map(e => e.name)
    .sort();

  if (entries.length === 0 && !allowEmpty) {
    throw new MigrationError(`迁移目录为空，未发现任何 .sql 迁移文件：${dir}`, 'ERR_MIGRATIONS_DIR_EMPTY', {
      dir,
    });
  }

  const seenVersions = new Set();
  const files = [];

  for (const filename of entries) {
    const match = filename.match(MIGRATION_FILE_RE);
    if (!match) {
      throw new MigrationError(
        `迁移文件名不符合规范（应为 NNN_description.sql）：${filename}`,
        'ERR_MIGRATION_INVALID_FILENAME',
        { filename }
      );
    }
    const version = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new MigrationError(
        `迁移版本号无效：${filename}`,
        'ERR_MIGRATION_INVALID_VERSION',
        { filename, version }
      );
    }
    if (seenVersions.has(version)) {
      throw new MigrationError(
        `检测到重复的迁移版本号 ${version}（文件：${filename}）`,
        'ERR_MIGRATION_DUPLICATE_VERSION',
        { filename, version }
      );
    }
    seenVersions.add(version);

    const fullPath = join(dir, filename);
    const rawBuffer = readFileSync(fullPath);
    const sql = rawBuffer.toString('utf8');
    if (sql.trim().length === 0) {
      throw new MigrationError(
        `迁移文件内容为空：${filename}`,
        'ERR_MIGRATION_EMPTY_FILE',
        { filename, version }
      );
    }

    assertNoTransactionControlStatements(sql, filename);

    files.push({
      version,
      filename,
      fullPath,
      checksum: computeMigrationChecksum(rawBuffer),
      sql,
    });
  }

  files.sort((a, b) => a.version - b.version);

  // 严格连续性校验：版本号必须从 1 开始严格递增无缺号（1, 2, ..., N）
  for (let i = 0; i < files.length; i++) {
    const expectedVersion = i + 1;
    if (files[i].version !== expectedVersion) {
      throw new MigrationError(
        `迁移版本号不连续：期望版本 ${expectedVersion}，实际发现版本 ${files[i].version}（${files[i].filename}），拒绝启动`,
        'ERR_MIGRATION_VERSION_GAP',
        {
          expectedVersion,
          actualVersion: files[i].version,
          filename: files[i].filename,
        }
      );
    }
  }

  return files;
}

export function listAppliedMigrations(db) {
  ensureSchemaMigrationsTable(db);
  return db.all(
    'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
  );
}

function validateAppliedConsistency(diskMigrations, diskByVersion, appliedRows) {
  const appliedByVersion = new Map(appliedRows.map(r => [r.version, r]));

  // 1. 所有已执行迁移必须在磁盘上存在，且文件名与 SHA-256 校验值完全一致
  for (const applied of appliedRows) {
    const onDisk = diskByVersion.get(applied.version);
    if (!onDisk) {
      throw new MigrationError(
        `已执行的迁移版本 ${applied.version}（${applied.filename}）在磁盘上缺失，拒绝启动`,
        'ERR_MIGRATION_MISSING_FILE',
        { version: applied.version, filename: applied.filename }
      );
    }
    if (onDisk.filename !== applied.filename) {
      throw new MigrationError(
        `已执行的迁移版本 ${applied.version} 文件名被篡改（记录：${applied.filename}，当前：${onDisk.filename}），拒绝启动`,
        'ERR_MIGRATION_FILENAME_MISMATCH',
        { version: applied.version, expected: applied.filename, actual: onDisk.filename }
      );
    }
    if (onDisk.checksum !== applied.checksum) {
      throw new MigrationError(
        `已执行的迁移文件 ${applied.filename} 校验值不符（疑似被修改），拒绝启动`,
        'ERR_MIGRATION_CHECKSUM_MISMATCH',
        {
          version: applied.version,
          filename: applied.filename,
          expectedChecksum: applied.checksum,
          actualChecksum: onDisk.checksum,
        }
      );
    }
  }

  // 2. 防止乱序插入低于已执行最大版本的未执行迁移
  const maxAppliedVersion = appliedRows.length > 0 ? appliedRows[appliedRows.length - 1].version : 0;
  for (const migration of diskMigrations) {
    if (!appliedByVersion.has(migration.version) && migration.version < maxAppliedVersion) {
      throw new MigrationError(
        `发现版本号低于当前已应用最高版本（${maxAppliedVersion}）的未执行迁移：${migration.filename}，拒绝启动`,
        'ERR_MIGRATION_OUT_OF_ORDER',
        { version: migration.version, filename: migration.filename, maxAppliedVersion }
      );
    }
  }

  return appliedByVersion;
}

export function runMigrations(db, options = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.all !== 'function') {
    throw new TypeError('runMigrations 需要有效的数据库连接对象');
  }

  const {
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    now = () => new Date(),
  } = options;

  // 先在磁盘侧校验非空、命名规范、无事务控制语句、版本号严格连续
  // 注意：若存在“已执行迁移文件缺失”场景，需先读取已应用记录再与磁盘核对，
  // 以便报告更精确的 ERR_MIGRATION_MISSING_FILE（而非仅报缺号）。
  let diskMigrations;
  try {
    diskMigrations = loadMigrationFiles(migrationsDir);
  } catch (loadErr) {
    if (loadErr instanceof MigrationError && (loadErr.code === 'ERR_MIGRATION_VERSION_GAP' || loadErr.code === 'ERR_MIGRATIONS_DIR_EMPTY')) {
      // 检查是否是因为已应用的历史迁移文件被删除导致的缺号/空目录
      const appliedSnapshot = db.all(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
      ).length > 0
        ? db.all('SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
        : [];
      if (appliedSnapshot.length > 0) {
        const dir = resolve(migrationsDir);
        const existingFiles = new Set(
          readdirSync(dir, { withFileTypes: true })
            .filter(e => e.isFile() && e.name.endsWith('.sql'))
            .map(e => e.name)
        );
        for (const applied of appliedSnapshot) {
          if (!existingFiles.has(applied.filename)) {
            throw new MigrationError(
              `已执行的迁移版本 ${applied.version}（${applied.filename}）在磁盘上缺失，拒绝启动`,
              'ERR_MIGRATION_MISSING_FILE',
              { version: applied.version, filename: applied.filename }
            );
          }
        }
      }
    }
    throw loadErr;
  }

  const diskByVersion = new Map(diskMigrations.map(m => [m.version, m]));

  // 在写锁内初始化元数据表并核对已应用记录
  const initialAppliedByVersion = withTransaction(db, tx => {
    ensureSchemaMigrationsTable(tx);
    const rows = tx.all(
      'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
    );
    return validateAppliedConsistency(diskMigrations, diskByVersion, rows);
  });

  const newlyApplied = [];
  const skipped = [];

  for (const migration of diskMigrations) {
    const alreadyKnown = initialAppliedByVersion.get(migration.version);
    if (alreadyKnown) {
      skipped.push({
        version: alreadyKnown.version,
        filename: alreadyKnown.filename,
        checksum: alreadyKnown.checksum,
        appliedAt: alreadyKnown.applied_at,
      });
      continue;
    }

    const appliedAt = (typeof now === 'function' ? now() : now).toISOString();
    let outcome;
    try {
      // 逐个在 BEGIN IMMEDIATE 写锁内重查 schema_migrations（防多进程并发过期快照），
      // 并将迁移 SQL 与 schema_migrations 记录在同一事务中原子提交。
      outcome = withTransaction(db, tx => {
        ensureSchemaMigrationsTable(tx);
        const currentAppliedRows = tx.all(
          'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
        );
        const currentAppliedByVersion = validateAppliedConsistency(
          diskMigrations,
          diskByVersion,
          currentAppliedRows
        );

        const existingInLock = currentAppliedByVersion.get(migration.version);
        if (existingInLock) {
          return {
            status: 'skipped',
            record: {
              version: existingInLock.version,
              filename: existingInLock.filename,
              checksum: existingInLock.checksum,
              appliedAt: existingInLock.applied_at,
            },
          };
        }

        tx.exec(migration.sql);
        tx.run(
          'INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)',
          [migration.version, migration.filename, migration.checksum, appliedAt]
        );
        return {
          status: 'applied',
          record: {
            version: migration.version,
            filename: migration.filename,
            checksum: migration.checksum,
            appliedAt,
          },
        };
      });
    } catch (err) {
      if (err instanceof MigrationError) {
        throw err;
      }
      if (err instanceof TransactionRollbackError || err?.code === 'ERR_TRANSACTION_ROLLBACK_FAILED') {
        throw new MigrationError(
          `执行迁移 ${migration.filename}（版本 ${migration.version}）失败且事务回滚失败，数据库可能存在未回滚的部分变更，请人工核查：${err.message}`,
          'ERR_MIGRATION_ROLLBACK_FAILED',
          {
            version: migration.version,
            filename: migration.filename,
            rollbackSucceeded: false,
            originalError: err.originalError || null,
            rollbackError: err.rollbackError || null,
            cause: err,
          }
        );
      }
      throw new MigrationError(
        `执行迁移 ${migration.filename}（版本 ${migration.version}）失败，已回滚当前迁移并中止启动：${err.message}`,
        'ERR_MIGRATION_EXECUTION_FAILED',
        {
          version: migration.version,
          filename: migration.filename,
          rollbackSucceeded: true,
          cause: err,
        }
      );
    }

    if (outcome.status === 'skipped') {
      skipped.push(outcome.record);
    } else {
      newlyApplied.push(outcome.record);
    }
  }

  const finalRows = listAppliedMigrations(db);
  const currentVersion = finalRows.length > 0 ? finalRows[finalRows.length - 1].version : 0;

  return {
    currentVersion,
    applied: newlyApplied,
    skipped,
    totalApplied: finalRows.length,
    migrations: finalRows.map(r => ({
      version: r.version,
      filename: r.filename,
      checksum: r.checksum,
      appliedAt: r.applied_at,
    })),
  };
}

export function getMigrationStatus(db, options = {}) {
  const { migrationsDir = DEFAULT_MIGRATIONS_DIR } = options;
  ensureSchemaMigrationsTable(db);
  const diskMigrations = loadMigrationFiles(migrationsDir);
  const appliedRows = listAppliedMigrations(db);
  const appliedVersions = new Set(appliedRows.map(r => r.version));

  return {
    currentVersion: appliedRows.length > 0 ? appliedRows[appliedRows.length - 1].version : 0,
    appliedCount: appliedRows.length,
    pendingCount: diskMigrations.filter(m => !appliedVersions.has(m.version)).length,
    applied: appliedRows.map(r => ({
      version: r.version,
      filename: r.filename,
      checksum: r.checksum,
      appliedAt: r.applied_at,
    })),
    pending: diskMigrations
      .filter(m => !appliedVersions.has(m.version))
      .map(m => ({
        version: m.version,
        filename: m.filename,
        checksum: m.checksum,
      })),
  };
}

export function listDatabaseTables(db) {
  const rows = db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
  );
  return rows.map(r => r.name);
}
