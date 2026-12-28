import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SOURCE = resolve(root, '.data/demo.json');
export const DEFAULT_BACKUP_DIR = resolve(root, 'backups');
export const DEFAULT_KEEP = 30;

const MANAGED_BACKUP_RE = /^demo-\d{8}-\d{6}-\d{3}-\d{2}\.json$/;

export function formatBeijingTimestamp(date = new Date()) {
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

export function validateDemoData(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('备份文件内容为空，校验失败');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`JSON 解析失败: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('数据根节点必须是 JSON 对象');
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'schema') || !Number.isInteger(parsed.schema) || parsed.schema < 1) {
    throw new Error('缺少有效的 schema 字段（需为正整数）');
  }
  for (const arrayField of ['orders', 'ledger', 'batches', 'procurement']) {
    if (parsed[arrayField] !== undefined && !Array.isArray(parsed[arrayField])) {
      throw new Error(`字段 ${arrayField} 格式异常，应为数组`);
    }
  }
  return parsed;
}

export function allocateBackupPath(backupDir, prefix = 'demo', now = new Date()) {
  const stamp = formatBeijingTimestamp(now);
  for (let seq = 0; seq < 100; seq++) {
    const name = `${prefix}-${stamp}-${String(seq).padStart(2, '0')}.json`;
    const candidate = join(backupDir, name);
    if (!existsSync(candidate)) return candidate;
  }
  return join(backupDir, `${prefix}-${stamp}-${randomBytes(3).toString('hex')}.json`);
}

export function atomicWriteFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function parseKeepCount(value, fallback = DEFAULT_KEEP) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`保留份数 keep 必须是大于等于 1 的整数，收到: ${value}`);
  }
  return n;
}

export function runBackup({
  source,
  backupDir,
  keep,
  now = new Date(),
  env = process.env,
} = {}) {
  const sourcePath = resolve(source || env.DEMO_DB_PATH || env.BACKUP_SOURCE || DEFAULT_SOURCE);
  const targetDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_BACKUP_DIR);
  const keepCount = parseKeepCount(keep ?? env.BACKUP_KEEP, DEFAULT_KEEP);

  if (!existsSync(sourcePath)) {
    throw new Error(`源文件不存在: ${sourcePath}`);
  }

  const raw = readFileSync(sourcePath, 'utf8');
  const parsed = validateDemoData(raw);

  mkdirSync(targetDir, { recursive: true });
  const backupPath = allocateBackupPath(targetDir, 'demo', now);
  atomicWriteFile(backupPath, raw);
  const sizeBytes = statSync(backupPath).size;

  const managedFiles = readdirSync(targetDir)
    .filter(name => MANAGED_BACKUP_RE.test(name))
    .sort();

  const removedFiles = [];
  if (managedFiles.length > keepCount) {
    const excess = managedFiles.slice(0, managedFiles.length - keepCount);
    for (const name of excess) {
      const fullPath = join(targetDir, name);
      unlinkSync(fullPath);
      removedFiles.push(fullPath);
    }
  }

  return {
    sourcePath,
    backupPath,
    sizeBytes,
    schema: parsed.schema,
    keptCount: managedFiles.length - removedFiles.length,
    removedFiles,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--source' || arg === '--src' || arg === '--db') {
      opts.source = argv[++i];
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice('--source='.length);
    } else if (arg.startsWith('--src=')) {
      opts.source = arg.slice('--src='.length);
    } else if (arg.startsWith('--db=')) {
      opts.source = arg.slice('--db='.length);
    } else if (arg === '--dir' || arg === '--backup-dir' || arg === '--out') {
      opts.backupDir = argv[++i];
    } else if (arg.startsWith('--dir=')) {
      opts.backupDir = arg.slice('--dir='.length);
    } else if (arg.startsWith('--backup-dir=')) {
      opts.backupDir = arg.slice('--backup-dir='.length);
    } else if (arg.startsWith('--out=')) {
      opts.backupDir = arg.slice('--out='.length);
    } else if (arg === '--keep' || arg === '--retain') {
      opts.keep = argv[++i];
    } else if (arg.startsWith('--keep=')) {
      opts.keep = arg.slice('--keep='.length);
    } else if (arg.startsWith('--retain=')) {
      opts.keep = arg.slice('--retain='.length);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.source && positional[0]) opts.source = positional[0];
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/backup.mjs [--source .data/demo.json] [--dir backups] [--keep 30]');
      console.log('环境变量: DEMO_DB_PATH / BACKUP_SOURCE, BACKUP_DIR, BACKUP_KEEP');
      process.exit(0);
    }
    const result = runBackup(opts);
    console.log(`备份成功: ${result.backupPath}`);
    console.log(`文件大小: ${result.sizeBytes} bytes (schema=${result.schema})`);
    console.log(`当前保留备份数: ${result.keptCount}${result.removedFiles.length ? `，已清理旧备份: ${result.removedFiles.length} 份` : ''}`);
  } catch (err) {
    console.error(`备份失败: ${err.message}`);
    process.exit(1);
  }
}
