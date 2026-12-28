import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTransaction } from './transaction.mjs';

export const DEFAULT_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'migrations'
);

const MIGRATION_FILE_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;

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

export function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const dir = resolve(migrationsDir);
  if (!existsSync(dir)) {
    throw new MigrationError(`迁移目录不存在：${dir}`, 'ERR_MIGRATIONS_DIR_MISSING', { dir });
  }

  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.sql'))
    .map(e => e.name)
    .sort();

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

    files.push({
      version,
      filename,
      fullPath,
      checksum: computeMigrationChecksum(rawBuffer),
      sql,
    });
  }

  files.sort((a, b) => a.version - b.version);
  return files;
}

export function listAppliedMigrations(db) {
  ensureSchemaMigrationsTable(db);
  return db.all(
    'SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
  );
}

export function runMigrations(db, options = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.all !== 'function') {
    throw new TypeError('runMigrations 需要有效的数据库连接对象');
  }

  const {
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    now = () => new Date(),
  } = options;

  ensureSchemaMigrationsTable(db);

  const diskMigrations = loadMigrationFiles(migrationsDir);
  const diskByVersion = new Map(diskMigrations.map(m => [m.version, m]));
  const appliedRows = listAppliedMigrations(db);
  const appliedByVersion = new Map(appliedRows.map(r => [r.version, r]));

  // 1. 强校验：所有已执行迁移必须在磁盘上存在，且文件名与 SHA-256 校验值完全一致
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

  // 3. 逐个在 BEGIN IMMEDIATE 事务中执行待应用迁移；任何失败立即回滚当前迁移并停止启动
  const newlyApplied = [];
  const skipped = [];

  for (const migration of diskMigrations) {
    const existing = appliedByVersion.get(migration.version);
    if (existing) {
      skipped.push({
        version: existing.version,
        filename: existing.filename,
        checksum: existing.checksum,
        appliedAt: existing.applied_at,
      });
      continue;
    }

    const appliedAt = (typeof now === 'function' ? now() : now).toISOString();
    try {
      withTransaction(db, tx => {
        tx.exec(migration.sql);
        tx.run(
          'INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)',
          [migration.version, migration.filename, migration.checksum, appliedAt]
        );
      });
    } catch (err) {
      throw new MigrationError(
        `执行迁移 ${migration.filename}（版本 ${migration.version}）失败，已回滚当前迁移并中止启动：${err.message}`,
        'ERR_MIGRATION_EXECUTION_FAILED',
        { version: migration.version, filename: migration.filename, cause: err }
      );
    }

    newlyApplied.push({
      version: migration.version,
      filename: migration.filename,
      checksum: migration.checksum,
      appliedAt,
    });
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
