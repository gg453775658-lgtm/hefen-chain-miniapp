import {
  closeSync,
  existsSync,
  fsyncSync,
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
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SOURCE = resolve(root, '.data/demo.json');
export const DEFAULT_BACKUP_DIR = resolve(root, 'backups');
export const DEFAULT_KEEP = 30;
export const SUPPORTED_SCHEMA_VERSION = 1;

const MANAGED_BACKUP_RE = /^demo-\d{8}-\d{6}-\d{3}-(?:\d{2}|[0-9a-f]{6})(?:-sha256-[0-9a-f]{64})?\.json$/i;
const EMBEDDED_SHA256_RE = /-sha256-([0-9a-f]{64})\.json$/i;

const REQUIRED_ARRAY_FIELDS = ['orders', 'ledger', 'batches', 'procurement'];
const REQUIRED_OBJECT_FIELDS = ['banner', 'storeOps', 'pickupCounters'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function computeSha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

export function extractEmbeddedSha256(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const match = basename(filePath).match(EMBEDDED_SHA256_RE);
  return match ? match[1].toLowerCase() : null;
}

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
  if (!isPlainObject(parsed)) {
    throw new Error('数据根节点必须是 JSON 对象');
  }
  if (!hasOwn(parsed, 'schema') || parsed.schema !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `不支持的 schema 版本（仅支持 schema=${SUPPORTED_SCHEMA_VERSION}），收到: ${JSON.stringify(parsed.schema)}`
    );
  }

  for (const field of REQUIRED_ARRAY_FIELDS) {
    if (!hasOwn(parsed, field) || !Array.isArray(parsed[field])) {
      throw new Error(`缺少必要数组字段或类型异常: ${field}（应为数组）`);
    }
  }

  for (const field of REQUIRED_OBJECT_FIELDS) {
    if (!hasOwn(parsed, field) || !isPlainObject(parsed[field])) {
      throw new Error(`缺少必要对象字段或类型异常: ${field}（应为对象）`);
    }
  }

  const { banner } = parsed;
  if (
    typeof banner.kicker !== 'string'
    || typeof banner.title !== 'string'
    || banner.title.trim().length === 0
    || typeof banner.subtitle !== 'string'
    || typeof banner.cta !== 'string'
    || banner.cta.trim().length === 0
    || typeof banner.active !== 'boolean'
  ) {
    throw new Error('必要字段 banner 结构异常（需包含合法的 kicker/title/subtitle/cta/active）');
  }

  if (parsed.supply !== undefined) {
    if (!isPlainObject(parsed.supply)) {
      throw new Error('可选字段 supply 格式异常，应为对象');
    }
    if (parsed.supply.wallets !== undefined && !isPlainObject(parsed.supply.wallets)) {
      throw new Error('字段 supply.wallets 格式异常，应为对象');
    }
    if (parsed.supply.paymentEvents !== undefined && !Array.isArray(parsed.supply.paymentEvents)) {
      throw new Error('字段 supply.paymentEvents 格式异常，应为数组');
    }
  }

  if (parsed.inventory !== undefined && !isPlainObject(parsed.inventory)) {
    throw new Error('可选字段 inventory 格式异常，应为对象');
  }

  return parsed;
}

function buildBackupFilename(prefix, stamp, seqToken, sha256) {
  const hashPart = sha256 ? `-sha256-${sha256.toLowerCase()}` : '';
  return `${prefix}-${stamp}-${seqToken}${hashPart}.json`;
}

export function allocateBackupPath(backupDir, prefix = 'demo', now = new Date(), sha256 = null) {
  const stamp = formatBeijingTimestamp(now);
  for (let seq = 0; seq < 100; seq++) {
    const name = buildBackupFilename(prefix, stamp, String(seq).padStart(2, '0'), sha256);
    const candidate = join(backupDir, name);
    if (!existsSync(candidate)) return candidate;
  }
  return join(backupDir, buildBackupFilename(prefix, stamp, randomBytes(3).toString('hex'), sha256));
}

function tryFsyncDirectory(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // 部分平台或文件系统不支持对目录执行 fsync，忽略即可
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function createExclusiveBackupFile(backupDir, content, { prefix = 'demo', now = new Date(), sha256 = null } = {}) {
  mkdirSync(backupDir, { recursive: true });
  const stamp = formatBeijingTimestamp(now);
  const candidates = [];
  for (let seq = 0; seq < 100; seq++) {
    candidates.push(join(backupDir, buildBackupFilename(prefix, stamp, String(seq).padStart(2, '0'), sha256)));
  }
  for (let retry = 0; retry < 16; retry++) {
    candidates.push(join(backupDir, buildBackupFilename(prefix, stamp, randomBytes(3).toString('hex'), sha256)));
  }

  for (const candidate of candidates) {
    let fd;
    try {
      fd = openSync(candidate, 'wx', 0o600);
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }

    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } catch (writeErr) {
      try { closeSync(fd); } catch { /* ignore */ }
      try { unlinkSync(candidate); } catch { /* ignore */ }
      throw writeErr;
    }
    closeSync(fd);
    tryFsyncDirectory(backupDir);
    return candidate;
  }

  throw new Error('并发备份文件名冲突，多次独占创建重试失败');
}

export function atomicWriteFile(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    tryFsyncDirectory(dir);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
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

  const rawBuf = readFileSync(sourcePath);
  const raw = rawBuf.toString('utf8');
  const parsed = validateDemoData(raw);
  const sha256 = computeSha256(rawBuf);

  mkdirSync(targetDir, { recursive: true });
  const backupPath = createExclusiveBackupFile(targetDir, rawBuf, {
    prefix: 'demo',
    now,
    sha256,
  });
  const sizeBytes = statSync(backupPath).size;

  // 删除旧备份前再次确认保留份数有效且本次新备份已落盘存在
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new Error(`无效的保留份数 keep: ${keepCount}`);
  }
  if (!existsSync(backupPath)) {
    throw new Error(`新备份文件未落盘，终止轮转: ${backupPath}`);
  }

  const sourceId = getFileIdentity(sourcePath);
  const newBackupId = getFileIdentity(backupPath);

  // 仅列举受管备份文件；源文件与本次新生成的备份永远受保护，不参与本轮删除。
  const otherManaged = readdirSync(targetDir)
    .filter(name => MANAGED_BACKUP_RE.test(name))
    .map(name => ({ name, fullPath: join(targetDir, name), id: getFileIdentity(join(targetDir, name)) }))
    .filter(entry => !isSameFileIdentity(entry.id, sourceId) && !isSameFileIdentity(entry.id, newBackupId))
    .sort((a, b) => a.name.localeCompare(b.name));

  // 本次新备份占 1 个保留名额，其余旧备份最多保留 keepCount - 1 份
  const maxOtherToKeep = keepCount - 1;
  const removedFiles = [];
  if (otherManaged.length > maxOtherToKeep) {
    const excess = otherManaged.slice(0, otherManaged.length - maxOtherToKeep);
    for (const entry of excess) {
      if (isSameFileIdentity(entry.id, sourceId) || isSameFileIdentity(entry.id, newBackupId)) {
        continue;
      }
      unlinkSync(entry.fullPath);
      removedFiles.push(entry.fullPath);
    }
  }

  return {
    sourcePath,
    backupPath,
    sizeBytes,
    schema: parsed.schema,
    sha256,
    keptCount: 1 + (otherManaged.length - removedFiles.length),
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
    console.log(`文件大小: ${result.sizeBytes} bytes (schema=${result.schema}, sha256=${result.sha256})`);
    console.log(`当前保留备份数: ${result.keptCount}${result.removedFiles.length ? `，已清理旧备份: ${result.removedFiles.length} 份` : ''}`);
  } catch (err) {
    console.error(`备份失败: ${err.message}`);
    process.exit(1);
  }
}
