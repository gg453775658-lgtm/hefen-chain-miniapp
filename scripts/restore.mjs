import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_SOURCE,
  atomicWriteFile,
  computeSha256,
  createExclusiveBackupFile,
  extractEmbeddedSha256,
} from './backup.mjs';
import { validateDemoData } from '../server/state-validate.mjs';
import {
  acquireExclusiveLock,
  deriveServerLockPath,
  inspectLockFile,
  isProcessAlive,
} from '../server/locks.mjs';

export { isProcessAlive };

export function getServerLockPath(targetPath) {
  return deriveServerLockPath(targetPath);
}

export function inspectServerLock(lockPath, { isAlive = isProcessAlive } = {}) {
  return inspectLockFile(lockPath, { isAlive });
}

export function verifyBackupIntegrity(fromPath, rawBuf, { catalog, env = process.env } = {}) {
  const raw = rawBuf.toString('utf8');
  const expectedSha256 = extractEmbeddedSha256(fromPath);
  const actualSha256 = computeSha256(rawBuf);

  if (expectedSha256) {
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `备份文件 SHA-256 校验失败（内容可能已被篡改或损坏）：期望 ${expectedSha256}，实际 ${actualSha256}`
      );
    }
    const parsed = validateDemoData(raw, { catalog, env });
    return { parsed, sha256: actualSha256 };
  }

  // 无内嵌校验值：仍先校验完整结构以返回精准语法/schema/字段错误，再明确拒绝无校验值的旧备份。
  validateDemoData(raw, { catalog, env });
  throw new Error(
    '备份文件缺少 SHA-256 校验值（明确拒绝无校验值的旧备份），请使用带 -sha256-<64位摘要>.json 校验的新版备份文件恢复'
  );
}

export function runRestore({
  from,
  target,
  backupDir,
  lockPath,
  catalog,
  isAlive = isProcessAlive,
  onLockAcquired,
  now = new Date(),
  env = process.env,
} = {}) {
  if (lockPath !== undefined) {
    throw new Error('禁止自定义服务锁路径（lockPath），服务锁路径固定由目标数据文件路径推导');
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'SERVER_LOCK_PATH') && env.SERVER_LOCK_PATH !== undefined) {
    throw new Error('禁止通过环境变量 SERVER_LOCK_PATH 自定义服务锁路径，服务锁路径固定由目标数据文件路径推导');
  }

  const rawFrom = from || env.RESTORE_FROM;
  if (!rawFrom || String(rawFrom).trim() === '') {
    throw new Error('请通过 --from <备份文件路径> 或环境变量 RESTORE_FROM 指定待恢复的备份文件');
  }

  const fromPath = resolve(String(rawFrom).trim());
  const targetPath = resolve(target || env.DEMO_DB_PATH || env.RESTORE_TARGET || DEFAULT_SOURCE);
  const preBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_BACKUP_DIR);
  const resolvedLockPath = deriveServerLockPath(targetPath);

  if (!existsSync(fromPath)) {
    throw new Error(`备份文件不存在: ${fromPath}`);
  }

  // 1) 完整读取并校验 SHA-256 与深层内部数据结构；若损坏或无校验值立即拒绝，绝不触碰目标文件与锁目录。
  const backupBuf = readFileSync(fromPath);
  const { parsed, sha256 } = verifyBackupIntegrity(fromPath, backupBuf, { catalog, env });

  // 2) 独占获取与服务端同一把锁（wx + 原子接管残留死锁），并持有至恢复原子落盘完成，防止服务在恢复期间并发启动。
  const lockHandle = acquireExclusiveLock(resolvedLockPath, {
    owner: 'restore',
    meta: { dbPath: targetPath, fromPath },
    now: () => (now instanceof Date ? now : new Date()),
    isAlive,
    timeoutMs: 0,
    onConflictMessage: existing => (
      existing.owner === 'restore'
        ? `检测到另一个恢复任务正在执行（锁文件 ${resolvedLockPath}，PID=${existing.pid}），拒绝并发恢复！`
        : `检测到服务正在运行（锁文件 ${resolvedLockPath}，PID=${existing.pid}）。在线恢复会被服务端内存状态覆盖，必须先停止服务后再执行恢复！`
    ),
  });

  try {
    if (typeof onLockAcquired === 'function') {
      onLockAcquired({
        lockPath: resolvedLockPath,
        targetPath,
        pid: lockHandle.pid,
        token: lockHandle.token,
      });
    }

    mkdirSync(dirname(targetPath), { recursive: true });

    // 3) 恢复前若目标文件存在，自动先独占落盘备份当前文件一份（含 SHA-256 校验，原样保留）。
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

    // 4) 原子替换：先写同目录临时文件并 fsync，再 rename 替换目标文件。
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
    } else if (
      arg === '--lock'
      || arg === '--lock-file'
      || arg.startsWith('--lock=')
      || arg.startsWith('--lock-file=')
    ) {
      throw new Error('禁止通过 --lock / --lock-file 自定义锁路径，服务锁路径固定由目标数据文件路径推导');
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
      console.log('用法: node scripts/restore.mjs --from <backups/demo-...-sha256-....json> [--target .data/demo.json] [--backup-dir backups]');
      console.log('环境变量: RESTORE_FROM, DEMO_DB_PATH / RESTORE_TARGET, BACKUP_DIR（锁路径固定由目标数据文件路径推导为同目录 server.lock）');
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
