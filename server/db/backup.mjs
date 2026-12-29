import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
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
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireExclusiveLock,
  deriveBackupLockPath,
  deriveServerLockPath,
  isProcessAlive,
} from '../locks.mjs';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_SQLITE_DB_PATH,
  openDatabase,
  openReadOnlyDatabase,
  resolveDatabasePath,
} from './connection.mjs';
import {
  deriveStorageStatePath,
  readStorageManifest,
  writeStorageManifest,
} from './dual-read.mjs';
import { DEFAULT_ORG_ID, createCatalogRepository } from './repositories/catalog.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_SQLITE_BACKUP_DIR = resolve(root, 'backups');
export const DEFAULT_SQLITE_BACKUP_KEEP = 30;
export const DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS = 5000;

const EMBEDDED_SQLITE_SHA256_RE = /-sha256-([0-9a-f]{64})\.sqlite$/i;

function computeSha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function extractSqliteBackupSha256(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const match = basename(filePath).match(EMBEDDED_SQLITE_SHA256_RE);
  return match ? match[1].toLowerCase() : null;
}

function formatBeijingTimestamp(date = new Date()) {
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

function sanitizePrefix(prefix) {
  const clean = String(prefix || 'sqlite')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'sqlite';
}

function derivePrefixFromDbPath(dbPath) {
  const base = basename(dbPath, extname(dbPath));
  return sanitizePrefix(base || 'sqlite');
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeManagedSqliteBackupRegex(prefix) {
  return new RegExp(
    `^${escapeRegex(prefix)}-\\d{8}-\\d{6}-\\d{3}-(?:\\d{2}|[0-9a-f]{6})-sha256-[0-9a-f]{64}\\.sqlite$`,
    'i'
  );
}

function tryChmod(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // ignore on non-POSIX filesystems
  }
}

function tryFsyncFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    fsyncSync(fd);
  } catch {
    // ignore if unsupported
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function tryFsyncDirectory(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // ignore
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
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

function parseKeepCount(value, fallback = DEFAULT_SQLITE_BACKUP_KEEP) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`保留份数 keep 必须是大于等于 1 的整数，收到: ${value}`);
  }
  return n;
}

function parseLockTimeoutMs(value, fallback = DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 10 || n > 600_000) {
    throw new Error(`备份锁等待超时 lockTimeoutMs 必须是 10..600000 之间的整数毫秒，收到: ${value}`);
  }
  return n;
}

function removeSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try { unlinkSync(p); } catch { /* ignore */ }
    }
  }
}

/**
 * 以只读方式校验 SQLite 快照文件：
 * 1) 可选核对文件名内嵌 SHA-256；
 * 2) 以只读连接打开，执行 PRAGMA integrity_check 与 PRAGMA foreign_key_check；
 * 3) 读取 schema_migrations 版本与 organizations 元数据。
 * 绝不修改快照文件字节或生成 -wal/-shm 文件。
 */
export function verifySqliteBackup(
  backupPath,
  { requireEmbeddedSha256 = true, orgId = DEFAULT_ORG_ID, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = {}
) {
  const absPath = resolve(backupPath);
  if (!existsSync(absPath)) {
    throw new Error(`SQLite 备份文件不存在: ${absPath}`);
  }
  const stat = statSync(absPath);
  if (stat.size === 0) {
    throw new Error(`SQLite 备份文件为空（0 字节）: ${absPath}`);
  }

  const rawBuf = readFileSync(absPath);
  const actualSha256 = computeSha256(rawBuf);
  const embeddedSha256 = extractSqliteBackupSha256(absPath);

  if (embeddedSha256 && embeddedSha256 !== actualSha256) {
    throw new Error(
      `SQLite 备份文件 SHA-256 校验失败（文件可能已被篡改或损坏）：期望 ${embeddedSha256}，实际 ${actualSha256}`
    );
  }
  if (requireEmbeddedSha256 && !embeddedSha256) {
    throw new Error(
      'SQLite 备份文件缺少内嵌 SHA-256 校验值（拒绝无校验值的备份文件），请使用带 -sha256-<64位摘要>.sqlite 的规范快照'
    );
  }

  let roDb = null;
  try {
    roDb = openReadOnlyDatabase({ path: absPath, busyTimeoutMs });
    const integrityRows = roDb.all('PRAGMA integrity_check');
    const integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    if (!integrityOk) {
      throw new Error(`SQLite 备份文件 integrity_check 失败: ${JSON.stringify(integrityRows)}`);
    }

    const fkViolations = roDb.all('PRAGMA foreign_key_check');
    if (fkViolations.length > 0) {
      throw new Error(`SQLite 备份文件存在 ${fkViolations.length} 条外键完整性违规`);
    }

    const hasMigrations = roDb.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    ).length > 0;
    const schemaVersion = hasMigrations
      ? Number(roDb.get('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')?.v ?? 0)
      : 0;

    const hasOrgTable = roDb.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'organizations'"
    ).length > 0;
    let orgMeta = {};
    if (hasOrgTable) {
      const catRepo = createCatalogRepository(roDb);
      orgMeta = catRepo.getOrganizationMetadata(orgId);
    }

    return {
      ok: true,
      backupPath: absPath,
      sizeBytes: stat.size,
      sha256: actualSha256,
      embeddedSha256,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
      schemaVersion,
      journalMode: roDb.pragmas.journalMode,
      storageId: typeof orgMeta.storageId === 'string' ? orgMeta.storageId : null,
      businessWriteCount: Number.isSafeInteger(orgMeta.businessWriteCount) ? orgMeta.businessWriteCount : 0,
      lastBusinessWriteAt: typeof orgMeta.lastBusinessWriteAt === 'string' ? orgMeta.lastBusinessWriteAt : null,
      lastBusinessWriteAction: typeof orgMeta.lastBusinessWriteAction === 'string' ? orgMeta.lastBusinessWriteAction : null,
      lastBusinessWriteId: typeof orgMeta.lastBusinessWriteId === 'string' ? orgMeta.lastBusinessWriteId : null,
      seededDemoData: Boolean(orgMeta.seededDemoData),
    };
  } finally {
    if (roDb) {
      roDb.close();
    }
  }
}

function finalizeExclusiveFile(stagingPath, targetDir, prefix, stamp, sha256) {
  const candidates = [];
  for (let seq = 0; seq < 100; seq++) {
    candidates.push(join(targetDir, `${prefix}-${stamp}-${String(seq).padStart(2, '0')}-sha256-${sha256}.sqlite`));
  }
  for (let retry = 0; retry < 16; retry++) {
    candidates.push(join(targetDir, `${prefix}-${stamp}-${randomBytes(3).toString('hex')}-sha256-${sha256}.sqlite`));
  }

  for (const candidate of candidates) {
    try {
      linkSync(stagingPath, candidate);
      try { unlinkSync(stagingPath); } catch { /* ignore */ }
      tryChmod(candidate, 0o600);
      tryFsyncFile(candidate);
      tryFsyncDirectory(targetDir);
      return candidate;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      // Fallback for filesystems without hard links (EXDEV/EPERM/ENOTSUP)
      if (err && ['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(err.code)) {
        const buf = readFileSync(stagingPath);
        let fd;
        try {
          fd = openSync(candidate, 'wx', 0o600);
        } catch (openErr) {
          if (openErr && openErr.code === 'EEXIST') continue;
          throw openErr;
        }
        try {
          writeFileSync(fd, buf);
          fsyncSync(fd);
        } catch (wErr) {
          try { closeSync(fd); } catch { /* ignore */ }
          try { unlinkSync(candidate); } catch { /* ignore */ }
          throw wErr;
        }
        closeSync(fd);
        try { unlinkSync(stagingPath); } catch { /* ignore */ }
        tryFsyncDirectory(targetDir);
        return candidate;
      }
      throw err;
    }
  }
  throw new Error('并发 SQLite 备份文件名冲突，多次独占创建重试失败');
}

/**
 * WAL 模式一致热备：
 * 使用 SQLite 原生 `VACUUM INTO ?` 生成独立一致快照（彻底避免仅拷贝主库文件漏掉 WAL 页），
 * 严禁直接复制主库文件；完成后只读核验 integrity_check / foreign_key_check，计算 SHA-256 并嵌入文件名，
 * 独占落盘 + 回读校验 + 受管轮转。
 */
export function runSqliteBackup({
  source,
  backupDir,
  prefix,
  keep,
  rotate = true,
  lockTimeoutMs,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  orgId = DEFAULT_ORG_ID,
  isAlive = isProcessAlive,
  now = new Date(),
  env = process.env,
} = {}) {
  const sourcePath = resolveDatabasePath(source, env);
  if (sourcePath === ':memory:') {
    throw new Error('内存数据库 :memory: 不支持文件热备，请指定 SQLite 文件路径');
  }
  if (!existsSync(sourcePath)) {
    throw new Error(`源 SQLite 数据库不存在: ${sourcePath}`);
  }
  const sourceStat = statSync(sourcePath);
  if (sourceStat.size === 0) {
    throw new Error(`源 SQLite 数据库为空文件（0 字节），拒绝备份: ${sourcePath}`);
  }

  const targetDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
  const keepCount = parseKeepCount(keep ?? env.BACKUP_KEEP, DEFAULT_SQLITE_BACKUP_KEEP);
  const timeoutMs = parseLockTimeoutMs(lockTimeoutMs ?? env.BACKUP_LOCK_TIMEOUT_MS, DEFAULT_SQLITE_BACKUP_LOCK_TIMEOUT_MS);
  const resolvedPrefix = sanitizePrefix(prefix || derivePrefixFromDbPath(sourcePath));
  const clock = now instanceof Date ? now : new Date(now);

  mkdirSync(targetDir, { recursive: true });
  const backupLockPath = deriveBackupLockPath(targetDir);
  const lockHandle = acquireExclusiveLock(backupLockPath, {
    owner: 'sqlite-backup',
    meta: { backupDir: targetDir, sourcePath, method: 'VACUUM_INTO' },
    now: () => clock,
    isAlive,
    timeoutMs,
    onConflictMessage: (existing, { timedOut }) => (
      timedOut
        ? `获取备份目录独占锁超时（${timeoutMs}ms）：${backupLockPath} 正被存活进程 PID=${existing.pid} 占用`
        : `备份目录独占锁被占用：${backupLockPath}（PID=${existing.pid}）`
    ),
  });

  const stagingPath = join(
    targetDir,
    `.tmp-vacuum-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`
  );

  try {
    let sourceWalMode = null;
    let sourceSqliteVersion = null;
    const srcDb = openDatabase({ path: sourcePath, busyTimeoutMs, env });
    try {
      const info = srcDb.getInfo();
      sourceWalMode = info.pragmas.journalMode;
      sourceSqliteVersion = info.sqliteVersion;
      if (existsSync(stagingPath)) {
        unlinkSync(stagingPath);
      }
      // 关键：VACUUM INTO 在单读事务快照内输出完整、一致、自包含的 SQLite 单文件，包含全部已提交的 WAL 帧。
      srcDb.run('VACUUM INTO ?', [stagingPath]);
    } finally {
      srcDb.close();
    }

    tryChmod(stagingPath, 0o600);
    tryFsyncFile(stagingPath);
    // 确保快照没有附带任何 sidecar 文件
    removeSidecars(stagingPath);

    // 1) 在计算 SHA-256 之前以只读方式校验快照内部完整性与外键一致性
    const preCheck = verifySqliteBackup(stagingPath, {
      requireEmbeddedSha256: false,
      orgId,
      busyTimeoutMs,
    });
    const sha256 = preCheck.sha256;
    const stamp = formatBeijingTimestamp(clock);

    // 2) 以内嵌 SHA-256 + 北京时间时间戳独占落盘
    const backupPath = finalizeExclusiveFile(stagingPath, targetDir, resolvedPrefix, stamp, sha256);

    // 3) 回读校验最终备份文件的 SHA-256 与完整性
    let postCheck;
    try {
      postCheck = verifySqliteBackup(backupPath, {
        requireEmbeddedSha256: true,
        orgId,
        busyTimeoutMs,
      });
      if (postCheck.sha256 !== sha256) {
        throw new Error(`新 SQLite 备份回读 SHA-256 不一致: 期望 ${sha256}，实际 ${postCheck.sha256}`);
      }
    } catch (verifyErr) {
      try { unlinkSync(backupPath); } catch { /* ignore */ }
      throw verifyErr;
    }

    // 4) 仅对常规受管前缀执行旧备份轮转；pre-restore-* / pre-import-* 与源文件、本次新备份强制保护
    const removedFiles = [];
    const isProtectedPrefix = resolvedPrefix.startsWith('pre-restore') || resolvedPrefix.startsWith('pre-import');
    let keptCount = 1;
    if (rotate && !isProtectedPrefix) {
      const managedRe = makeManagedSqliteBackupRegex(resolvedPrefix);
      const sourceId = getFileIdentity(sourcePath);
      const newBackupId = getFileIdentity(backupPath);
      const otherManaged = readdirSync(targetDir)
        .filter(name => managedRe.test(name))
        .map(name => ({ name, fullPath: join(targetDir, name), id: getFileIdentity(join(targetDir, name)) }))
        .filter(entry => !isSameFileIdentity(entry.id, sourceId) && !isSameFileIdentity(entry.id, newBackupId))
        .sort((a, b) => a.name.localeCompare(b.name));

      const maxOther = keepCount - 1;
      if (otherManaged.length > maxOther) {
        const excess = otherManaged.slice(0, otherManaged.length - maxOther);
        for (const entry of excess) {
          if (isSameFileIdentity(entry.id, sourceId) || isSameFileIdentity(entry.id, newBackupId)) continue;
          unlinkSync(entry.fullPath);
          removedFiles.push(entry.fullPath);
        }
      }
      keptCount = 1 + (otherManaged.length - removedFiles.length);
    }

    return {
      ok: true,
      method: 'VACUUM_INTO',
      sourcePath,
      sourceJournalMode: sourceWalMode,
      sqliteVersion: sourceSqliteVersion,
      backupPath,
      sizeBytes: postCheck.sizeBytes,
      sha256: postCheck.sha256,
      schemaVersion: postCheck.schemaVersion,
      storageId: postCheck.storageId,
      businessWriteCount: postCheck.businessWriteCount,
      integrityCheck: postCheck.integrityCheck,
      foreignKeyViolations: postCheck.foreignKeyViolations,
      keptCount,
      removedFiles,
      lockPath: backupLockPath,
      createdAt: clock.toISOString(),
    };
  } catch (err) {
    if (existsSync(stagingPath)) {
      try { unlinkSync(stagingPath); } catch { /* ignore */ }
    }
    removeSidecars(stagingPath);
    throw err;
  } finally {
    lockHandle.release();
  }
}

/**
 * 从经 SHA-256 校验的 SQLite 热备快照恢复目标数据库：
 * 1) 拒绝自定义锁路径；
 * 2) 校验快照 SHA-256 + integrity_check + foreign_key_check；
 * 3) 独占获取目标库同目录 server.lock（运行中服务拒绝恢复，恢复期间拒绝启动服务）；
 * 4) 若目标库已存在，先用 VACUUM INTO 留存 pre-restore-* 热备；
 * 5) 原子替换主库并清理目标库陈旧 -wal/-shm；
 * 6) 以 WAL 模式重新打开复核完整性；
 * 7) 若显式传入 syncManifest=true，则同步更新同目录 storage-state.json（默认不改写以保留批次 C 回退检测语义）。
 */
export function runSqliteRestore({
  from,
  target,
  backupDir,
  lockPath,
  syncManifest = false,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  orgId = DEFAULT_ORG_ID,
  isAlive = isProcessAlive,
  onLockAcquired,
  now = new Date(),
  env = process.env,
} = {}) {
  if (lockPath !== undefined) {
    throw new Error('禁止自定义服务锁路径（lockPath），服务锁路径固定由目标数据库路径推导');
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'SERVER_LOCK_PATH') && env.SERVER_LOCK_PATH !== undefined) {
    throw new Error('禁止通过环境变量 SERVER_LOCK_PATH 自定义服务锁路径，服务锁路径固定由目标数据库路径推导');
  }

  const rawFrom = from || env.RESTORE_SQLITE_FROM;
  if (!rawFrom || String(rawFrom).trim() === '') {
    throw new Error('请通过 --from <backups/...-sha256-....sqlite> 或环境变量 RESTORE_SQLITE_FROM 指定待恢复的 SQLite 快照');
  }

  const fromPath = resolve(String(rawFrom).trim());
  const targetPath = resolveDatabasePath(target || env.RESTORE_SQLITE_TARGET, env);
  if (targetPath === ':memory:') {
    throw new Error('目标路径不支持 :memory:');
  }
  const preBackupDir = resolve(backupDir || env.BACKUP_DIR || DEFAULT_SQLITE_BACKUP_DIR);
  const resolvedLockPath = deriveServerLockPath(targetPath);
  const clock = now instanceof Date ? now : new Date(now);

  // 1) 先完整验证待恢复快照（SHA-256 + integrity_check + foreign_key_check），失败绝不触碰目标库
  const verified = verifySqliteBackup(fromPath, {
    requireEmbeddedSha256: true,
    orgId,
    busyTimeoutMs,
  });

  // 2) 独占获取与服务端同一把 server.lock
  const lockHandle = acquireExclusiveLock(resolvedLockPath, {
    owner: 'restore',
    meta: { dbPath: targetPath, fromPath, kind: 'sqlite' },
    now: () => clock,
    isAlive,
    timeoutMs: 0,
    onConflictMessage: existing => (
      existing.owner === 'restore'
        ? `检测到另一个恢复任务正在执行（锁文件 ${resolvedLockPath}，PID=${existing.pid}），拒绝并发恢复！`
        : `检测到服务正在运行（锁文件 ${resolvedLockPath}，PID=${existing.pid}）。在线替换 SQLite 文件会导致 WAL 损坏，必须先停止服务后再执行恢复！`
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

    // 3) 若目标库已存在且非空，先做一份 pre-restore-* WAL 热备
    let preRestoreBackupPath = null;
    if (existsSync(targetPath) && statSync(targetPath).size > 0) {
      const preRes = runSqliteBackup({
        source: targetPath,
        backupDir: preBackupDir,
        prefix: `pre-restore-${derivePrefixFromDbPath(targetPath)}`,
        rotate: false,
        busyTimeoutMs,
        orgId,
        isAlive,
        now: clock,
        env,
      });
      preRestoreBackupPath = preRes.backupPath;
    }

    // 4) 原子替换：先在同目录写入临时文件并 fsync，清理旧 -wal/-shm，再 rename 替换主库
    const backupBuf = readFileSync(fromPath);
    const tmpPath = `${targetPath}.restore.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let fd;
    try {
      fd = openSync(tmpPath, 'wx', 0o600);
      writeFileSync(fd, backupBuf);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;

      removeSidecars(targetPath);
      renameSync(tmpPath, targetPath);
      tryChmod(targetPath, 0o600);
      tryFsyncDirectory(dirname(targetPath));
    } catch (err) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      throw err;
    }

    // 5) 以标准 WAL + PRAGMA 打开恢复后的库，复核 integrity_check 与 foreign_key_check
    const reopened = openDatabase({ path: targetPath, busyTimeoutMs, env });
    let restoredInfo;
    try {
      const ic = reopened.all('PRAGMA integrity_check');
      if (ic.length !== 1 || ic[0]?.integrity_check !== 'ok') {
        throw new Error(`恢复后 SQLite integrity_check 异常: ${JSON.stringify(ic)}`);
      }
      const fk = reopened.all('PRAGMA foreign_key_check');
      if (fk.length > 0) {
        throw new Error(`恢复后 SQLite 存在 ${fk.length} 条外键违规`);
      }
      restoredInfo = reopened.getInfo();
    } finally {
      reopened.close();
    }

    // 6) 检查同目录 storage-state.json（仅在显式 syncManifest=true 时同步）
    const manifestPath = deriveStorageStatePath(targetPath);
    let manifestSynced = false;
    let manifestWarning = null;
    if (manifestPath && existsSync(manifestPath)) {
      const existingManifest = readStorageManifest(manifestPath);
      if (existingManifest && (!existingManifest.sqlitePath || existingManifest.sqlitePath === targetPath)) {
        if (syncManifest) {
          writeStorageManifest(manifestPath, {
            ...existingManifest,
            storageId: verified.storageId || existingManifest.storageId,
            businessWriteCount: verified.businessWriteCount,
            cutoverLocked: verified.businessWriteCount > 0,
            lastBusinessWriteAt: verified.lastBusinessWriteAt,
            lastBusinessWriteAction: verified.lastBusinessWriteAction,
            lastBusinessWriteId: verified.lastBusinessWriteId,
            schemaVersion: verified.schemaVersion || existingManifest.schemaVersion,
            updatedAt: clock.toISOString(),
          });
          manifestSynced = true;
        } else if (
          existingManifest.businessWriteCount > verified.businessWriteCount ||
          (existingManifest.lastBusinessWriteId && existingManifest.lastBusinessWriteId !== verified.lastBusinessWriteId)
        ) {
          manifestWarning =
            `同目录 storage-state.json 记录的 businessWriteCount=${existingManifest.businessWriteCount} 领先于已恢复快照（${verified.businessWriteCount}）；` +
            '未传 --sync-manifest，批次 C 启动防回退闸门仍保持开启；如确认要以该历史时间点恢复对外服务，请显式传入 --sync-manifest。';
        }
      }
    }

    return {
      ok: true,
      restoredFrom: fromPath,
      targetPath,
      sizeBytes: statSync(targetPath).size,
      sha256: verified.sha256,
      schemaVersion: verified.schemaVersion,
      storageId: verified.storageId,
      businessWriteCount: verified.businessWriteCount,
      journalMode: restoredInfo.pragmas.journalMode,
      preRestoreBackupPath,
      lockPath: resolvedLockPath,
      staleLockCleared: lockHandle.staleLockCleared,
      staleLockPid: lockHandle.staleLockPid,
      manifestSynced,
      manifestWarning,
      restoredAt: clock.toISOString(),
    };
  } finally {
    lockHandle.release();
  }
}

export { DEFAULT_SQLITE_DB_PATH };
