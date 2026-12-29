import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../server/catalog.mjs';
import { resolveDatabasePath } from '../server/db/connection.mjs';
import {
  auditJsonSourceState,
  formatReconciliationSummary,
  reconcileJsonAndSqlite,
} from '../server/db/reconcile.mjs';
import { DEFAULT_JSON_SOURCE_PATH } from '../server/db/import-json.mjs';

export { auditJsonSourceState, reconcileJsonAndSqlite, formatReconciliationSummary };

export function parseDbVerifyArgs(argv, env = process.env) {
  const opts = {
    source: env.DEMO_DB_PATH || DEFAULT_JSON_SOURCE_PATH,
    dbPath: env.XUNWEI_DB_PATH || env.SQLITE_DB_PATH || undefined,
    reportPath: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--source' || arg === '--src' || arg === '--from') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少源 JSON 文件路径`);
      opts.source = val;
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice('--source='.length);
    } else if (arg.startsWith('--src=')) {
      opts.source = arg.slice('--src='.length);
    } else if (arg.startsWith('--from=')) {
      opts.source = arg.slice('--from='.length);
    } else if (arg === '--db' || arg === '--sqlite' || arg === '--target') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少 SQLite 数据库路径`);
      opts.dbPath = val;
    } else if (arg.startsWith('--db=')) {
      opts.dbPath = arg.slice('--db='.length);
    } else if (arg.startsWith('--sqlite=')) {
      opts.dbPath = arg.slice('--sqlite='.length);
    } else if (arg.startsWith('--target=')) {
      opts.dbPath = arg.slice('--target='.length);
    } else if (arg === '--report') {
      const val = argv[++i];
      if (!val) throw new Error('--report 缺少输出报告路径');
      opts.reportPath = resolve(val);
    } else if (arg.startsWith('--report=')) {
      opts.reportPath = resolve(arg.slice('--report='.length));
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

export function runVerifyMigration({
  source,
  dbPath,
  catalog,
  now = new Date(),
  env = process.env,
} = {}) {
  const sourcePath = resolve(source || env.DEMO_DB_PATH || DEFAULT_JSON_SOURCE_PATH);
  const sqlitePath = resolveDatabasePath(dbPath, env);
  if (!existsSync(sourcePath)) {
    throw new Error(`源 JSON 文件不存在: ${sourcePath}`);
  }
  if (sqlitePath === ':memory:' || !existsSync(sqlitePath)) {
    throw new Error(`SQLite 数据库文件不存在: ${sqlitePath}`);
  }
  const activeCatalog = catalog ?? loadCatalog(env?.CATALOG_CONFIG_PATH);
  const rawBuf = readFileSync(sourcePath);
  const audit = auditJsonSourceState(rawBuf, { catalog: activeCatalog, now, env });
  if (!audit.ok) {
    return {
      ok: false,
      matched: false,
      sourcePath,
      dbPath: sqlitePath,
      sourceAudit: audit,
      reconciliation: null,
      humanSummary: `[勾稽核验失败] 源 JSON 存在 ${audit.anomalyCount} 项异常，已中止核验（禁止自动修正）`,
    };
  }
  const reconciliation = reconcileJsonAndSqlite(audit.parsed, sqlitePath, {
    catalog: activeCatalog,
    now,
  });
  return {
    ok: reconciliation.ok,
    matched: reconciliation.matched,
    sourcePath,
    dbPath: sqlitePath,
    sourceSha256: audit.sourceSha256,
    sourceAudit: {
      ok: true,
      schema: audit.schema,
      anomalyCount: 0,
    },
    reconciliation,
    humanSummary: reconciliation.humanSummary,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let opts;
  try {
    opts = parseDbVerifyArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/db-verify-migration.mjs --source <.data/demo.json> --db <.data/pilot.sqlite> [--report report.json] [--json]');
      process.exit(0);
    }
    const result = runVerifyMigration(opts);
    if (opts.reportPath) {
      mkdirSync(dirname(opts.reportPath), { recursive: true });
      writeFileSync(opts.reportPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    }
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.humanSummary);
    }
    if (!result.ok) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`[db:verify] 失败: ${err.message}`);
    process.exit(1);
  }
}
