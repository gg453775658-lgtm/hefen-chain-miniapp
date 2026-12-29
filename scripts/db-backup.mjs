import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SQLITE_BACKUP_DIR,
  DEFAULT_SQLITE_BACKUP_KEEP,
  DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS,
  DEFAULT_SQLITE_DB_PATH,
  extractSqliteBackupSha256,
  runSqliteBackup,
  verifySqliteBackup,
} from '../server/db/backup.mjs';

export {
  DEFAULT_SQLITE_BACKUP_DIR,
  DEFAULT_SQLITE_BACKUP_KEEP,
  DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS,
  DEFAULT_SQLITE_DB_PATH,
  extractSqliteBackupSha256,
  runSqliteBackup,
  verifySqliteBackup,
};

export function parseDbBackupArgs(argv, env = process.env) {
  const opts = {
    source: env.XUNWEI_DB_PATH || env.SQLITE_DB_PATH || undefined,
    backupDir: env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR,
    keep: env.BACKUP_KEEP || undefined,
    prefix: undefined,
    lockTimeoutMs: env.BACKUP_LOCK_TIMEOUT_MS || undefined,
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
    } else if (arg === '--source' || arg === '--src' || arg === '--db') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少源 SQLite 路径`);
      opts.source = val;
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice('--source='.length);
    } else if (arg.startsWith('--src=')) {
      opts.source = arg.slice('--src='.length);
    } else if (arg.startsWith('--db=')) {
      opts.source = arg.slice('--db='.length);
    } else if (arg === '--dir' || arg === '--backup-dir' || arg === '--out') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少备份目录路径`);
      opts.backupDir = val;
    } else if (arg.startsWith('--dir=')) {
      opts.backupDir = arg.slice('--dir='.length);
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = arg.slice('--backup-dir='.length);
    } else if (arg.startsWith('--out=')) {
      opts.backupDir = arg.slice('--out='.length);
    } else if (arg === '--keep' || arg === '--retain') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} 缺少保留份数`);
      opts.keep = val;
    } else if (arg.startsWith('--keep=')) {
      opts.keep = arg.slice('--keep='.length);
    } else if (arg.startsWith('--retain=')) {
      opts.keep = arg.slice('--retain='.length);
    } else if (arg === '--prefix') {
      const val = argv[++i];
      if (!val) throw new Error('--prefix 缺少前缀名');
      opts.prefix = val;
    } else if (arg.startsWith('--prefix=')) {
      opts.prefix = arg.slice('--prefix='.length);
    } else if (arg === '--lock-timeout') {
      const val = argv[++i];
      if (!val) throw new Error('--lock-timeout 缺少毫秒数');
      opts.lockTimeoutMs = val;
    } else if (arg.startsWith('--lock-timeout=')) {
      opts.lockTimeoutMs = arg.slice('--lock-timeout='.length);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.source && positional[0]) opts.source = positional[0];
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const opts = parseDbBackupArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/db-backup.mjs [--db .data/pilot.sqlite] [--dir backups] [--keep 30] [--prefix pilot] [--lock-timeout 5000] [--json]');
      console.log('说明: WAL 模式下使用 SQLite VACUUM INTO 生成一致性单文件快照（禁止仅拷贝主库文件），内嵌北京时间时间戳与 SHA-256。');
      process.exit(0);
    }
    const result = runSqliteBackup(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[db:backup] SQLite WAL 热备成功 (${result.method}): ${result.backupPath}`);
      console.log(`  文件大小: ${result.sizeBytes} bytes (migrations=v${result.schemaVersion}, writes=${result.businessWriteCount}, integrity=${result.integrityCheck}, fkViolations=${result.foreignKeyViolations})`);
      console.log(`  SHA-256 : ${result.sha256}`);
      console.log(`  当前保留: ${result.keptCount} 份${result.removedFiles.length ? `，已清理旧备份: ${result.removedFiles.length} 份` : ''}`);
      for (const w of result.durabilityWarnings || []) {
        console.warn(`  [持久化提示] ${w}`);
      }
    }
  } catch (err) {
    console.error(`[db:backup] 失败: ${err.message}`);
    process.exit(1);
  }
}
