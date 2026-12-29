import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SQLITE_BACKUP_DIR,
  runSqliteRestore,
  verifySqliteBackup,
} from '../server/db/backup.mjs';

export { DEFAULT_SQLITE_BACKUP_DIR, runSqliteRestore, verifySqliteBackup };

export function parseDbRestoreArgs(argv, env = process.env) {
  const opts = {
    from: env.RESTORE_SQLITE_FROM || undefined,
    target: env.RESTORE_SQLITE_TARGET || env.XUNWEI_DB_PATH || env.SQLITE_DB_PATH || undefined,
    jsonPath: env.DEMO_DB_PATH || undefined,
    backupDir: env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR,
    syncManifest: false,
    json: false,
    help: false,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--sync-manifest') {
      opts.syncManifest = true;
    } else if (arg === '--from' || arg === '--backup' || arg === '--file') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少待恢复备份文件路径`);
      opts.from = val;
    } else if (arg.startsWith('--from=')) {
      opts.from = arg.slice('--from='.length);
    } else if (arg.startsWith('--backup=')) {
      opts.from = arg.slice('--backup='.length);
    } else if (arg.startsWith('--file=')) {
      opts.from = arg.slice('--file='.length);
    } else if (arg === '--target' || arg === '--dest' || arg === '--db') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少目标 SQLite 路径`);
      opts.target = val;
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else if (arg.startsWith('--dest=')) {
      opts.target = arg.slice('--dest='.length);
    } else if (arg.startsWith('--db=')) {
      opts.target = arg.slice('--db='.length);
    } else if (arg === '--json-path') {
      const val = argv[++i];
      if (!val) throw new Error('--json-path 缺少 JSON 数据文件路径');
      opts.jsonPath = val;
    } else if (arg.startsWith('--json-path=')) {
      opts.jsonPath = arg.slice('--json-path='.length);
    } else if (arg === '--backup-dir' || arg === '--dir') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少恢复前快照目录`);
      opts.backupDir = val;
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = arg.slice('--backup-dir='.length);
    } else if (arg.startsWith('--dir=')) {
      opts.backupDir = arg.slice('--dir='.length);
    } else if (
      arg === '--lock'
      || arg === '--lock-file'
      || arg.startsWith('--lock=')
      || arg.startsWith('--lock-file=')
    ) {
      throw new Error('禁止通过 --lock / --lock-file 自定义锁路径，服务锁路径固定由目标数据库路径推导');
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.from && positional[0]) opts.from = positional[0];
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const opts = parseDbRestoreArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/db-restore.mjs --from <backups/...-sha256-....sqlite> --db <.data/pilot.sqlite> [--json-path <.data/demo.json>] [--backup-dir backups] [--sync-manifest] [--json]');
      console.log('说明: 必须先停止服务；恢复前校验 SHA-256 与项目库真实性、获取独占 server.lock、自动热备当前库、清理旧 WAL/SHM 后原子替换；历史恢复不解除已切流保护。');
      process.exit(0);
    }
    const result = runSqliteRestore(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[db:restore] SQLite 恢复成功: ${result.restoredFrom} -> ${result.targetPath}`);
      console.log(`  文件大小: ${result.sizeBytes} bytes (migrations=v${result.schemaVersion}, writes=${result.businessWriteCount}, cutoverLocked=${result.cutoverLocked}, journal=${result.journalMode})`);
      console.log(`  SHA-256 : ${result.sha256}`);
      if (result.preRestoreBackupPath) {
        console.log(`  恢复前热备: ${result.preRestoreBackupPath}`);
      }
      if (result.manifestSynced && result.syncedManifestPaths?.length) {
        console.log(`  已同步清单: ${result.syncedManifestPaths.join(', ')}`);
      }
      if (result.manifestWarning) {
        console.warn(`  [提示] ${result.manifestWarning}`);
      }
    }
  } catch (err) {
    console.error(`[db:restore] 失败: ${err.message}`);
    process.exit(1);
  }
}
