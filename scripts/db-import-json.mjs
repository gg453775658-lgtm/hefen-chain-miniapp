import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_JSON_SOURCE_PATH,
  JsonImportError,
  importJsonToSqlite,
  inspectImportTarget,
} from '../server/db/import-json.mjs';

export { DEFAULT_JSON_SOURCE_PATH, JsonImportError, importJsonToSqlite, inspectImportTarget };

export function parseDbImportArgs(argv, env = process.env) {
  const opts = {
    source: env.DEMO_DB_PATH || DEFAULT_JSON_SOURCE_PATH,
    dbPath: env.XUNWEI_DB_PATH || env.SQLITE_DB_PATH || undefined,
    backupDir: env.BACKUP_DIR || undefined,
    dryRun: false,
    force: false,
    allowOverwriteBusinessData: false,
    verify: true,
    json: false,
    reportPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--allow-overwrite-business-data') {
      opts.allowOverwriteBusinessData = true;
    } else if (arg === '--no-verify') {
      opts.verify = false;
    } else if (arg === '--expected-sha256') {
      const val = argv[++i];
      if (!val) throw new Error('--expected-sha256 缺少摘要值');
      opts.expectedSourceSha256 = val;
    } else if (arg.startsWith('--expected-sha256=')) {
      const val = arg.slice('--expected-sha256='.length);
      if (!val.trim()) throw new Error('--expected-sha256 缺少摘要值');
      opts.expectedSourceSha256 = val;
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
    } else if (arg === '--db' || arg === '--target' || arg === '--sqlite') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少目标 SQLite 路径`);
      opts.dbPath = val;
    } else if (arg.startsWith('--db=')) {
      opts.dbPath = arg.slice('--db='.length);
    } else if (arg.startsWith('--target=')) {
      opts.dbPath = arg.slice('--target='.length);
    } else if (arg.startsWith('--sqlite=')) {
      opts.dbPath = arg.slice('--sqlite='.length);
    } else if (arg === '--backup-dir' || arg === '--dir') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少备份目录路径`);
      opts.backupDir = val;
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = arg.slice('--backup-dir='.length);
    } else if (arg.startsWith('--dir=')) {
      opts.backupDir = arg.slice('--dir='.length);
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

  if (!opts.dryRun && opts.verify === false) {
    throw new JsonImportError('正式导入禁止传入 --no-verify 跳过强制勾稽验收', {
      code: 'ERR_IMPORT_VERIFY_MANDATORY',
    });
  }

  return opts;
}

function formatImportHumanSummary(result) {
  const counts = result.importedCounts || result.plannedCounts || {};
  const lines = [
    `[db:import] ${result.dryRun ? '预演完成 (DRY-RUN)' : '执行完成'} | action=${result.action}`,
    `  源 JSON 路径: ${result.sourcePath} (schema=${result.schema}, sha256=${result.sourceSha256})`,
    `  目标 SQLite : ${result.dbPath}${result.sqliteSchemaVersion ? ` (migrations=v${result.sqliteSchemaVersion})` : ''}`,
    `  数据规模    : 门店=${counts.stores ?? 0}, 订单=${counts.orders ?? 0} (明细=${counts.orderItems ?? 0}), 零售账本=${counts.retailLedger ?? 0}, 结算批次=${counts.settlementBatches ?? 0} (明细=${counts.settlementItems ?? 0}), 采购单=${counts.procurement ?? 0} (明细=${counts.purchaseItems ?? 0}), 库存批次=${counts.inventoryBatches ?? 0}, 钱包流水=${counts.walletEntries ?? 0}`,
  ];
  if (result.preImportBackupPath) {
    lines.push(`  覆盖前热备  : ${result.preImportBackupPath}`);
  }
  for (const w of result.warnings || []) {
    lines.push(`  ${w}`);
  }
  if (result.reconciliation?.humanSummary) {
    lines.push('');
    lines.push(result.reconciliation.humanSummary);
  }
  return lines.join('\n');
}

function printUsage() {
  console.log(
    [
      '用法: node scripts/db-import-json.mjs --source <.data/demo.json> --db <.data/pilot.sqlite> [--dry-run] [--force] [--allow-overwrite-business-data] [--expected-sha256 <sha256>] [--backup-dir backups] [--report report.json] [--json]',
      '说明:',
      '  --dry-run                        仅校验源 JSON 异常并预演导入计划，不创建或修改目标 SQLite',
      '  --force                          允许覆盖已有数据但 businessWriteCount=0 的非空目标库（先自动热备）',
      '  --allow-overwrite-business-data  危险开关（需与 --force 同传）：允许覆盖已有真实业务写入的库并大声警告',
      '  重复导入同一源 JSON（SHA-256 相同且无业务写入、未传 --force）自动幂等跳过并复核勾稽，不重复造数据。',
    ].join('\n')
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let opts;
  try {
    opts = parseDbImportArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const result = importJsonToSqlite(opts);
    if (opts.reportPath) {
      mkdirSync(dirname(opts.reportPath), { recursive: true });
      writeFileSync(opts.reportPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    }
    for (const w of result.warnings || []) {
      console.error(w);
    }
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatImportHumanSummary(result));
    }
  } catch (err) {
    const errorPayload = {
      ok: false,
      code: err?.code || 'ERR_JSON_IMPORT_FAILED',
      message: err?.message || String(err),
      details: err?.details || null,
    };
    if (opts?.reportPath) {
      try {
        mkdirSync(dirname(opts.reportPath), { recursive: true });
        writeFileSync(opts.reportPath, JSON.stringify(errorPayload, null, 2) + '\n', { mode: 0o600 });
      } catch { /* ignore */ }
    }
    if (opts?.json) {
      console.log(JSON.stringify(errorPayload, null, 2));
    } else {
      console.error(`[db:import] 失败 (${errorPayload.code}): ${errorPayload.message}`);
      const anomalies = err?.details?.audit?.anomalies;
      if (Array.isArray(anomalies) && anomalies.length > 0) {
        console.error(`  异常明细（共 ${anomalies.length} 条）:`);
        for (const a of anomalies.slice(0, 30)) {
          console.error(`    - [${a.category}/${a.code}] ${a.path}: ${a.message}`);
        }
      }
    }
    process.exit(1);
  }
}
