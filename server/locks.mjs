import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  const duration = Math.max(0, Math.floor(ms));
  if (duration <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, duration);
}

export function deriveServerLockPath(dbPath) {
  if (typeof dbPath !== 'string' || dbPath.trim() === '') {
    throw new Error('数据文件路径无效，无法推导服务锁路径');
  }
  return resolve(dirname(resolve(dbPath.trim())), 'server.lock');
}

export function deriveBackupLockPath(backupDir) {
  if (typeof backupDir !== 'string' || backupDir.trim() === '') {
    throw new Error('备份目录路径无效，无法推导备份锁路径');
  }
  return join(resolve(backupDir.trim()), '.backup.lock');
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

export function parseLockPayload(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0
      ? { pid, token: null, owner: null, startedAt: null }
      : null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        token: typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : null,
        owner: typeof parsed.owner === 'string' && parsed.owner.length > 0 ? parsed.owner : null,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
        dbPath: typeof parsed.dbPath === 'string' ? parsed.dbPath : null,
      };
    }
  } catch {
    // ignore parse failure
  }
  return null;
}

function readLockWithRetry(lockPath, { retries = 6, retryDelayMs = 10 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    let raw;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { missing: true, payload: null, raw: '' };
      }
      throw new Error(`无法读取锁文件 ${lockPath}: ${err.message}`);
    }
    const payload = parseLockPayload(raw);
    if (payload) {
      return { missing: false, payload, raw };
    }
    // 刚由另一进程通过 wx 创建但尚未落盘写完时，文件内容可能短暂为空/半截，短暂重试读取。
    let fresh = false;
    try {
      const st = statSync(lockPath);
      fresh = (Date.now() - st.mtimeMs) < 2000;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { missing: true, payload: null, raw: '' };
      }
    }
    if (!fresh || attempt === retries) {
      return { missing: false, payload: null, raw };
    }
    sleepSync(retryDelayMs);
  }
  return { missing: false, payload: null, raw: '' };
}

export function inspectLockFile(lockPath, { isAlive = isProcessAlive } = {}) {
  if (!lockPath) {
    return { exists: false, alive: false, stale: false, pid: null, token: null, owner: null, lockPath: null };
  }
  const { missing, payload } = readLockWithRetry(lockPath);
  if (missing) {
    return { exists: false, alive: false, stale: false, pid: null, token: null, owner: null, lockPath };
  }
  if (!payload) {
    throw new Error(
      `检测到异常锁文件 ${lockPath}（无法解析有效 PID）。请确认相关进程已停止后手动检查并清理该锁文件`
    );
  }
  const alive = Boolean(isAlive(payload.pid));
  return {
    exists: true,
    alive,
    stale: !alive,
    pid: payload.pid,
    token: payload.token,
    owner: payload.owner,
    startedAt: payload.startedAt,
    lockPath,
  };
}

function tryCreateExclusiveFile(filePath, content) {
  let fd;
  try {
    fd = openSync(filePath, 'wx', 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return true;
  } catch (writeErr) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(filePath); } catch { /* ignore */ }
    throw writeErr;
  }
}

function releaseOwnedLockFile(lockPath, expectedPid, expectedToken) {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const current = parseLockPayload(raw);
    if (current && current.pid === expectedPid && current.token === expectedToken) {
      unlinkSync(lockPath);
      return true;
    }
  } catch {
    // 锁文件不存在或已不可读，不强制删除他人锁
  }
  return false;
}

function tryReclaimStaleLock(lockPath, staleInfo, payloadStr, { token, owner, now, isAlive }) {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = JSON.stringify({
    pid: process.pid,
    token,
    owner: `${owner}:reclaim`,
    startedAt: now().toISOString(),
  });

  if (!tryCreateExclusiveFile(reclaimPath, reclaimPayload)) {
    // 另一个进程正在执行接管；若接管锁本身已死则安全清理后交由外层重试
    try {
      const guard = readLockWithRetry(reclaimPath, { retries: 2, retryDelayMs: 5 });
      if (!guard.missing) {
        const guardStale = guard.payload
          ? !isAlive(guard.payload.pid)
          : (() => {
            try { return (Date.now() - statSync(reclaimPath).mtimeMs) >= 2000; } catch { return false; }
          })();
        if (guardStale) {
          try { unlinkSync(reclaimPath); } catch { /* ignore */ }
        }
      }
    } catch {
      // ignore
    }
    return { acquired: false, contested: true };
  }

  try {
    // 持接管锁后再次复核目标锁文件，防止竞态误删刚被存活进程新建的锁。
    const latest = readLockWithRetry(lockPath, { retries: 2, retryDelayMs: 5 });
    if (!latest.missing) {
      if (!latest.payload) {
        throw new Error(
          `检测到异常锁文件 ${lockPath}（无法解析有效 PID）。请确认相关进程已停止后手动检查并清理该锁文件`
        );
      }
      if (isAlive(latest.payload.pid)) {
        return { acquired: false, contested: true };
      }
      if (latest.payload.pid !== staleInfo.pid || (staleInfo.token && latest.payload.token !== staleInfo.token)) {
        return { acquired: false, contested: true };
      }
      try {
        unlinkSync(lockPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }

    if (tryCreateExclusiveFile(lockPath, payloadStr)) {
      return { acquired: true, staleLockCleared: !latest.missing, staleLockPid: latest.payload?.pid ?? staleInfo.pid };
    }
    return { acquired: false, contested: true };
  } finally {
    releaseOwnedLockFile(reclaimPath, process.pid, token);
  }
}

export function acquireExclusiveLock(lockPath, {
  owner = 'process',
  meta = {},
  now = () => new Date(),
  isAlive = isProcessAlive,
  timeoutMs = 0,
  retryIntervalMs = 20,
  onConflictMessage,
} = {}) {
  if (typeof lockPath !== 'string' || lockPath.trim() === '') {
    throw new Error('锁文件路径无效');
  }
  const absLockPath = resolve(lockPath);
  mkdirSync(dirname(absLockPath), { recursive: true });

  const token = randomBytes(12).toString('hex');
  const startTime = Date.now();
  const deadline = startTime + Math.max(0, timeoutMs);
  const maxStaleRetries = 12;
  let staleRetries = 0;

  const makeHandle = ({ staleLockCleared = false, staleLockPid = null } = {}) => {
    let released = false;
    return {
      lockPath: absLockPath,
      pid: process.pid,
      token,
      owner,
      staleLockCleared,
      staleLockPid,
      release() {
        if (released) return false;
        released = true;
        return releaseOwnedLockFile(absLockPath, process.pid, token);
      },
    };
  };

  while (true) {
    const payloadStr = JSON.stringify({
      pid: process.pid,
      token,
      owner,
      startedAt: now().toISOString(),
      ...meta,
    }, null, 2);

    if (tryCreateExclusiveFile(absLockPath, payloadStr)) {
      return makeHandle();
    }

    const existing = inspectLockFile(absLockPath, { isAlive });
    if (!existing.exists) {
      continue;
    }

    if (existing.alive) {
      const remaining = deadline - Date.now();
      if (timeoutMs > 0 && remaining > 0) {
        const jitter = randomBytes(1)[0] % 15;
        sleepSync(Math.min(remaining, retryIntervalMs + jitter));
        continue;
      }
      const timedOut = timeoutMs > 0;
      if (typeof onConflictMessage === 'function') {
        throw new Error(onConflictMessage(existing, { timedOut, timeoutMs }));
      }
      if (timedOut) {
        throw new Error(
          `获取锁超时（${timeoutMs}ms）：锁文件 ${absLockPath} 正被存活进程占用（PID=${existing.pid}${existing.owner ? `，owner=${existing.owner}` : ''}）`
        );
      }
      throw new Error(
        `锁文件 ${absLockPath} 已被存活进程占用（PID=${existing.pid}${existing.owner ? `，owner=${existing.owner}` : ''}）`
      );
    }

    // 锁残留且 PID 不存在 -> 原子接管
    staleRetries++;
    if (staleRetries > maxStaleRetries) {
      throw new Error(`接管残留锁文件失败（并发竞争超过上限）: ${absLockPath}`);
    }
    const reclaim = tryReclaimStaleLock(absLockPath, existing, payloadStr, { token, owner, now, isAlive });
    if (reclaim.acquired) {
      return makeHandle({
        staleLockCleared: reclaim.staleLockCleared,
        staleLockPid: reclaim.staleLockPid,
      });
    }
    sleepSync(10 + (randomBytes(1)[0] % 15));
  }
}
