import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_SOURCE,
  atomicWriteFile,
  computeSha256,
  createExclusiveBackupFile,
  extractEmbeddedSha256,
  validateDemoData,
} from './backup.mjs';

export function getServerLockPath(targetPath, env = process.env, explicitLockPath = undefined) {
  if (explicitLockPath !== undefined) {
    return explicitLockPath ? resolve(String(explicitLockPath)) : null;
  }
  if (env?.SERVER_LOCK_PATH && String(env.SERVER_LOCK_PATH).trim() !== '') {
    return resolve(String(env.SERVER_LOCK_PATH).trim());
  }
  return resolve(dirname(resolve(targetPath)), 'server.lock');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'ESRCH') return false;
    // EPERM 等错误表示进程仍存在（仅无权发信号）
    return true;
  }
}

function parseLockPid(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
  } catch {
    // ignore parse failure
  }
  return null;
}

export function inspectServerLock(lockPath, { isAlive = isProcessAlive } = {}) {
  if (!lockPath || !existsSync(lockPath)) {
    return { exists: false, alive: false, stale: false, pid: null, lockPath };
  }
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, alive: false, stale: false, pid: null, lockPath };
    }
    throw new Error(`无法读取服务锁文件 ${lockPath}: ${err.message}`);
  }
  const pid = parseLockPid(raw);
  if (pid === null) {
    throw new Error(
      `检测到异常服务锁文件 ${lockPath}（无法解析有效 PID）。请确认服务已停止后手动检查并清理该锁文件，再执行恢复`
    );
  }
  const alive = Boolean(isAlive(pid));
  return { exists: true, alive, stale: !alive, pid, lockPath };
}

export function verifyBackupIntegrity(fromPath, rawBuf) {
  const raw = rawBuf.toString('utf8');
  const expectedSha256 = extractEmbeddedSha256(fromPath);
  const actualSha256 = computeSha256(rawBuf);

  if (expectedSha256) {
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `备份文件 SHA-256 校验失败（内容可能已被篡改或损坏）：期望 ${expectedSha256}，实际 ${actualSha256}`
      );
    }
    const parsed = validateDemoData(raw);
    return { parsed, sha256: actualSha256 };
  }

  // 无内嵌校验值：仍先校验基础结构以返回精准语法/schema 错误，再明确拒绝无校验值的旧备份。
  validateDemoData(raw);
  throw new Error(
    '备份文件缺少 SHA-256 校验值（明确拒绝无校验值的旧备份），请使用带 -sha256-<64位摘要>.json 校验的新版备份文件恢复'
  );
}

export function runRestore({
  from,
  target,
  backupDir,
  lockPath,
  isAlive = isProcessAlive,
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
  const resolvedLockPath = getServerLockPath(targetPath, env, lockPath);

  if (!existsSync(fromPath)) {
    throw new Error(`备份文件不存在: ${fromPath}`);
  }

  // 1) 强制检查服务运行锁：若服务仍在运行，立即拒绝恢复，避免内存状态覆盖磁盘文件。
  const lockInfo = inspectServerLock(resolvedLockPath, { isAlive });
  if (lockInfo.alive) {
    throw new Error(
      `检测到服务正在运行（锁文件 ${resolvedLockPath}，PID=${lockInfo.pid}）。在线恢复会被服务端内存状态覆盖，必须先停止服务后再执行恢复！`
    );
  }

  // 2) 完整读取并校验 SHA-256 与数据结构；若损坏或无校验值则立即拒绝，绝不触碰目标文件。
  const backupBuf = readFileSync(fromPath);
  const { parsed, sha256 } = verifyBackupIntegrity(fromPath, backupBuf);

  // 3) 若存在已退出进程的残留锁文件，允许恢复并自动清理残留锁。
  let staleLockCleared = false;
  if (lockInfo.stale && resolvedLockPath) {
    try {
      unlinkSync(resolvedLockPath);
      staleLockCleared = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }

  mkdirSync(dirname(targetPath), { recursive: true });

  // 4) 恢复前若目标文件存在，自动先独占落盘备份当前文件一份（含 SHA-256 校验，原样保留）。
  let preRestoreBackupPath = null;
  if (existsSync(targetPath)) {
    mkdirSync(preBackupDir, { recursive: true });
    const currentRaw = readFileSync(targetPath);
    const currentSha256 = computeSha256(currentRaw);
    preRestoreBackupPath = createExclusiveBackupFile(preBackupDir, currentRaw, {
      prefix: 'pre-restore',
      now,
      sha256: currentSha256,
    });
  }

  // 5) 原子替换：先写同目录临时文件并 fsync，再 rename 替换目标文件。
  atomicWriteFile(targetPath, backupBuf);
  const sizeBytes = statSync(targetPath).size;

  return {
    restoredFrom: fromPath,
    targetPath,
    sizeBytes,
    schema: parsed.schema,
    sha256,
    preRestoreBackupPath,
    lockPath: resolvedLockPath,
    staleLockCleared,
    staleLockPid: staleLockCleared ? lockInfo.pid : null,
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
    } else if (arg === '--lock' || arg === '--lock-file') {
      opts.lockPath = argv[++i];
    } else if (arg.startsWith('--lock=')) {
      opts.lockPath = arg.slice('--lock='.length);
    } else if (arg.startsWith('--lock-file=')) {
      opts.lockPath = arg.slice('--lock-file='.length);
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
      console.log('用法: node scripts/restore.mjs --from <backups/demo-...-sha256-....json> [--target .data/demo.json] [--backup-dir backups] [--lock .data/server.lock]');
      console.log('环境变量: RESTORE_FROM, DEMO_DB_PATH / RESTORE_TARGET, BACKUP_DIR, SERVER_LOCK_PATH');
      process.exit(0);
    }
    const result = runRestore(opts);
    if (result.staleLockCleared) {
      console.log(`已清理失效的服务残留锁文件: ${result.lockPath} (原 PID=${result.staleLockPid})`);
    }
    console.log(`恢复成功: ${result.restoredFrom} -> ${result.targetPath}`);
    console.log(`文件大小: ${result.sizeBytes} bytes (schema=${result.schema}, sha256=${result.sha256})`);
    if (result.preRestoreBackupPath) {
      console.log(`恢复前已自动备份当前文件至: ${result.preRestoreBackupPath}`);
    }
  } catch (err) {
    console.error(`恢复失败: ${err.message}`);
    process.exit(1);
  }
}
