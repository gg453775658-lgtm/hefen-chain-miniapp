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
import { SUPPORTED_SCHEMA_VERSION, validateDemoData } from '../server/state-validate.mjs';
import {
  acquireExclusiveLock,
  deriveBackupLockPath,
  isProcessAlive,
} from '../server/locks.mjs';

export { SUPPORTED_SCHEMA_VERSION, validateDemoData, deriveBackupLockPath };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SOURCE = resolve(root, '.data/demo.json');
export const DEFAULT_BACKUP_DIR = resolve(root, 'backups');
export const DEFAULT_KEEP = 30;
export const DEFAULT_BACKUP_LOCK_TIMEOUT_MS = 5000;

const MANAGED_BACKUP_RE = /^demo-\d{8}-\d{6}-\d{3}-(?:\d{2}|[0-9a-f]{6})(?:-sha256-[0-9a-f]{64})?\.json$/i;
const EMBEDDED_SHA256_RE = /-sha256-([0-9a-f]{64})\.json$/i;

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

export function parseLockTimeoutMs(value, fallback = DEFAULT_BACKUP_LOCK_TIMEOUT_MS) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 10 || n > 600_000) {
    throw new Error(`备份锁等待超时 lockTimeoutMs 必须是 10..600000 之间的整数毫秒，收到: ${value}`);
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
  lockTimeoutMs,
  catalog,
  isAlive = isProcessAlive,
  now = new Date(),
  env = process.env,
} = {}) {
  const sourcePath = resolve(source || env.DEMO_DB_PATH || env.BACKUP_SOURCE || DEFAULT_SOURCE);
  const targetDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_BACKUP_DIR);
  const keepCount = parseKeepCount(keep ?? env.BACKUP_KEEP, DEFAULT_KEEP);
  const timeoutMs = parseLockTimeoutMs(lockTimeoutMs ?? env.BACKUP_LOCK_TIMEOUT_MS, DEFAULT_BACKUP_LOCK_TIMEOUT_MS);

  if (!existsSync(sourcePath)) {
    throw new Error(`源文件不存在: ${sourcePath}`);
  }

  // 先预校验源文件结构，避免损坏源文件时提前创建空备份目录或无谓竞争锁。
  const preRawBuf = readFileSync(sourcePath);
  validateDemoData(preRawBuf.toString('utf8'), { catalog, env });

  mkdirSync(targetDir, { recursive: true });
  const backupLockPath = deriveBackupLockPath(targetDir);
  const lockHandle = acquireExclusiveLock(backupLockPath, {
    owner: 'backup',
    meta: { backupDir: targetDir, sourcePath },
    now: () => (now instanceof Date ? now : new Date()),
    isAlive,
    timeoutMs,
    onConflictMessage: (existing, { timedOut }) => (
      timedOut
        ? `获取备份目录独占锁超时（${timeoutMs}ms）：${backupLockPath} 正被存活进程 PID=${existing.pid} 占用`
        : `备份目录独占锁被占用：${backupLockPath}（PID=${existing.pid}）`
    ),
  });

  try {
    // 在备份目录独占锁保护下执行完整的 读取 → 校验 → 独占落盘 → 回读校验 → 轮转删除。
    const rawBuf = readFileSync(sourcePath);
    const raw = rawBuf.toString('utf8');
    const parsed = validateDemoData(raw, { catalog, env });
    const sha256 = computeSha256(rawBuf);

    const backupPath = createExclusiveBackupFile(targetDir, rawBuf, {
      prefix: 'demo',
      now,
      sha256,
    });

    // 回读校验新落盘的备份文件，确认完整落盘且摘要与内部结构无损后再允许轮转旧备份。
    try {
      const writtenBuf = readFileSync(backupPath);
      const writtenSha256 = computeSha256(writtenBuf);
      if (writtenSha256 !== sha256) {
        throw new Error(`新备份文件落盘后 SHA-256 校验不一致: 期望 ${sha256}，实际 ${writtenSha256}`);
      }
      validateDemoData(writtenBuf.toString('utf8'), { catalog, env });
    } catch (verifyErr) {
      try { unlinkSync(backupPath); } catch { /* ignore */ }
      throw verifyErr;
    }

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
      lockPath: backupLockPath,
      staleLockCleared: lockHandle.staleLockCleared,
      staleLockPid: lockHandle.staleLockPid,
    };
  } finally {
    lockHandle.release();
  }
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
    } else if (arg === '--lock-timeout') {
      opts.lockTimeoutMs = argv[++i];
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: node scripts/backup.mjs [--source .data/demo.json] [--dir backups] [--keep 30] [--lock-timeout 5000]');
      console.log('环境变量: DEMO_DB_PATH / BACKUP_SOURCE, BACKUP_DIR, BACKUP_KEEP, BACKUP_LOCK_TIMEOUT_MS');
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
