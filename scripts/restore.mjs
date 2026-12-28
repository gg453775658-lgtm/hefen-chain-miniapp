import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_SOURCE,
  allocateBackupPath,
  atomicWriteFile,
  validateDemoData,
} from './backup.mjs';

export function runRestore({
  from,
  target,
  backupDir,
  now = new Date(),
  env = process.env,
} = {}) {
  const rawFrom = from || env.RESTORE_FROM;
  if (!rawFrom || String(rawFrom).trim() === '') {
    throw new Error('请通过 --from <备份文件路径> 或环境变量 RESTORE_FROM 指定待恢复的备份文件');
  }

  const fromPath = resolve(String(rawFrom).trim());
  const targetPath = resolve(target || env.DEMO_DB_PATH || env.RESTORE_TARGET || DEFAULT_SOURCE);
  const preBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_BACKUP_DIR);

  if (!existsSync(fromPath)) {
    throw new Error(`备份文件不存在: ${fromPath}`);
  }

  // 先完整读取并校验备份文件；若损坏则立即拒绝，绝不触碰目标文件。
  const backupRaw = readFileSync(fromPath, 'utf8');
  const parsed = validateDemoData(backupRaw);

  mkdirSync(dirname(targetPath), { recursive: true });

  // 恢复前若目标文件存在，自动先备份当前文件一份（原样保留，即便当前文件已损坏也不阻断恢复）。
  let preRestoreBackupPath = null;
  if (existsSync(targetPath)) {
    mkdirSync(preBackupDir, { recursive: true });
    preRestoreBackupPath = allocateBackupPath(preBackupDir, 'pre-restore', now);
    const currentRaw = readFileSync(targetPath);
    atomicWriteFile(preRestoreBackupPath, currentRaw);
  }

  // 原子替换：先写同目录临时文件，再 rename 替换目标文件。
  atomicWriteFile(targetPath, backupRaw);
  const sizeBytes = statSync(targetPath).size;

  return {
    restoredFrom: fromPath,
    targetPath,
    sizeBytes,
    schema: parsed.schema,
    preRestoreBackupPath,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--from' || arg === '--backup' || arg === '--file') {
      opts.from = argv[++i];
    } else if (arg.startsWith('--from=')) {
      opts.from = arg.slice('--from='.length);
    } else if (arg.startsWith('--backup=')) {
      opts.from = arg.slice('--backup='.length);
    } else if (arg.startsWith('--file=')) {
      opts.from = arg.slice('--file='.length);
    } else if (arg === '--target' || arg === '--dest' || arg === '--db') {
      opts.target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length);
    } else if (arg.startsWith('--dest=')) {
      opts.target = arg.slice('--dest='.length);
    } else if (arg.startsWith('--db=')) {
      opts.target = arg.slice('--db='.length);
    } else if (arg === '--backup-dir' || arg === '--dir') {
      opts.backupDir = argv[++i];
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = arg.slice('--backup-dir='.length);
    } else if (arg.startsWith('--dir=')) {
      opts.backupDir = arg.slice('--dir='.length);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.from && positional[0]) opts.from = positional[0];
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/restore.mjs --from <backups/demo-....json> [--target .data/demo.json] [--backup-dir backups]');
      console.log('环境变量: RESTORE_FROM, DEMO_DB_PATH / RESTORE_TARGET, BACKUP_DIR');
      process.exit(0);
    }
    const result = runRestore(opts);
    console.log(`恢复成功: ${result.restoredFrom} -> ${result.targetPath}`);
    console.log(`文件大小: ${result.sizeBytes} bytes (schema=${result.schema})`);
    if (result.preRestoreBackupPath) {
      console.log(`恢复前已自动备份当前文件至: ${result.preRestoreBackupPath}`);
    }
  } catch (err) {
    console.error(`恢复失败: ${err.message}`);
    process.exit(1);
  }
}
