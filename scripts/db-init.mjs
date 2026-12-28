import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  openDatabase,
} from '../server/db/connection.mjs';
import {
  DEFAULT_MIGRATIONS_DIR,
  listDatabaseTables,
  runMigrations,
} from '../server/db/migrate.mjs';

export function parseDbInitArgs(argv, env = process.env) {
  const opts = {
    path: env.XUNWEI_DB_PATH || env.SQLITE_DB_PATH || undefined,
    migrationsDir: DEFAULT_MIGRATIONS_DIR,
    busyTimeoutMs: env.SQLITE_BUSY_TIMEOUT_MS
      ? Number(env.SQLITE_BUSY_TIMEOUT_MS)
      : DEFAULT_BUSY_TIMEOUT_MS,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--db' || arg === '--path') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 缺少文件路径参数`);
      opts.path = value;
    } else if (arg.startsWith('--db=')) {
      opts.path = arg.slice('--db='.length);
    } else if (arg.startsWith('--path=')) {
      opts.path = arg.slice('--path='.length);
    } else if (arg === '--migrations') {
      const value = argv[++i];
      if (!value) throw new Error('--migrations 缺少目录路径参数');
      opts.migrationsDir = resolve(value);
    } else if (arg.startsWith('--migrations=')) {
      opts.migrationsDir = resolve(arg.slice('--migrations='.length));
    } else if (arg === '--busy-timeout') {
      const value = argv[++i];
      if (!value) throw new Error('--busy-timeout 缺少毫秒参数');
      opts.busyTimeoutMs = Number(value);
    } else if (arg.startsWith('--busy-timeout=')) {
      opts.busyTimeoutMs = Number(arg.slice('--busy-timeout='.length));
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return opts;
}

export function initDatabase(options = {}) {
  const {
    path: dbPath,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
    env = process.env,
  } = options;

  const db = openDatabase({ path: dbPath, busyTimeoutMs, env });
  try {
    const migrationResult = runMigrations(db, { migrationsDir });
    const info = db.getInfo();
    const tables = listDatabaseTables(db);
    return {
      path: info.path,
      inMemory: info.inMemory,
      nodeVersion: info.nodeVersion,
      sqliteVersion: info.sqliteVersion,
      pragmas: info.pragmas,
      schemaVersion: migrationResult.currentVersion,
      appliedCount: migrationResult.applied.length,
      skippedCount: migrationResult.skipped.length,
      totalMigrations: migrationResult.totalApplied,
      applied: migrationResult.applied,
      migrations: migrationResult.migrations,
      tableCount: tables.length,
      tables,
    };
  } finally {
    db.close();
  }
}

function formatSummary(summary) {
  const lines = [
    '[db:init] SQLite 数据库初始化与迁移完成',
    `  数据库路径: ${summary.path}`,
    `  运行时版本: Node ${summary.nodeVersion} / SQLite ${summary.sqliteVersion}`,
    `  PRAGMA 状态: journal_mode=${summary.pragmas.journalMode}, foreign_keys=${summary.pragmas.foreignKeys ? 'ON' : 'OFF'}, synchronous=${summary.pragmas.synchronous}, busy_timeout=${summary.pragmas.busyTimeoutMs}ms`,
    `  Schema 版本: v${summary.schemaVersion}（本次执行 ${summary.appliedCount} 个，已跳过 ${summary.skippedCount} 个，累计 ${summary.totalMigrations} 个）`,
    `  数据表数量: ${summary.tableCount}`,
    `  数据表清单: ${summary.tables.join(', ')}`,
  ];
  return lines.join('\n');
}

function printUsage() {
  console.log(
    [
      '用法: npm run db:init -- [--db <path>] [--migrations <dir>] [--busy-timeout <ms>] [--json]',
      '环境变量: XUNWEI_DB_PATH / SQLITE_DB_PATH（默认 .data/xunwei.sqlite）、SQLITE_BUSY_TIMEOUT_MS',
    ].join('\n')
  );
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const opts = parseDbInitArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const summary = initDatabase(opts);
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(formatSummary(summary));
    }
  } catch (err) {
    console.error(`[db:init] 失败: ${err.message}`);
    process.exit(1);
  }
}
