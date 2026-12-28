import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedState } from '../server/model.mjs';
import { createDemoServer } from '../server/index.mjs';
import { computeSha256, extractEmbeddedSha256, runBackup } from '../scripts/backup.mjs';
import { runRestore } from '../scripts/restore.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hefen-backup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('XW-504 备份与恢复全流程：备份→改数据→恢复→数据一致，且恢复前自动保留当前快照与 SHA-256 校验', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, '.data', 'demo.json');
  const backupDir = join(dir, 'backups');

  const original = seedState(new Date('2026-12-28T09:00:00+08:00'));
  original.banner.title = '原始标题-恢复校验';
  const initialRaw = JSON.stringify(original, null, 2);

  // 先写入源数据文件
  mkdirSync(join(dir, '.data'), { recursive: true });
  writeFileSync(dbPath, initialRaw, 'utf8');

  // 1) 执行备份
  const backupRes = runBackup({
    source: dbPath,
    backupDir,
    keep: 30,
    now: new Date('2026-12-28T10:00:00.123+08:00'),
  });
  assert.equal(existsSync(backupRes.backupPath), true);
  assert.ok(backupRes.sizeBytes > 0);
  assert.equal(backupRes.schema, 1);
  assert.equal(backupRes.sha256, computeSha256(initialRaw));
  assert.equal(extractEmbeddedSha256(backupRes.backupPath), backupRes.sha256);
  assert.equal(readFileSync(backupRes.backupPath, 'utf8'), initialRaw);

  // 2) 修改原数据
  const mutated = structuredClone(original);
  mutated.banner.title = '被误改的标题';
  mutated.orders.push({ id: 'mutated-order-1', totalFen: 9900 });
  const mutatedRaw = JSON.stringify(mutated, null, 2);
  writeFileSync(dbPath, mutatedRaw, 'utf8');
  assert.notEqual(readFileSync(dbPath, 'utf8'), initialRaw);

  // 3) 从备份恢复
  const restoreRes = runRestore({
    from: backupRes.backupPath,
    target: dbPath,
    backupDir,
    now: new Date('2026-12-28T10:05:00.456+08:00'),
  });
  assert.equal(restoreRes.targetPath, resolve(dbPath));
  assert.equal(restoreRes.schema, 1);
  assert.equal(restoreRes.sha256, backupRes.sha256);
  assert.ok(restoreRes.sizeBytes > 0);

  // 4) 恢复后与原备份数据完全一致
  assert.equal(readFileSync(dbPath, 'utf8'), initialRaw);
  assert.deepEqual(JSON.parse(readFileSync(dbPath, 'utf8')), original);

  // 5) 恢复前自动备份了被改后的当前文件（亦带 SHA-256 校验）
  assert.ok(restoreRes.preRestoreBackupPath);
  assert.equal(existsSync(restoreRes.preRestoreBackupPath), true);
  assert.equal(extractEmbeddedSha256(restoreRes.preRestoreBackupPath), computeSha256(mutatedRaw));
  assert.equal(readFileSync(restoreRes.preRestoreBackupPath, 'utf8'), mutatedRaw);
});

test('XW-504 损坏备份拒绝恢复且原文件不动；损坏源文件也拒绝备份', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, 'demo.json');
  const backupDir = join(dir, 'backups');

  const valid = seedState(new Date('2026-12-28T09:00:00+08:00'));
  const originalRaw = JSON.stringify(valid, null, 2);
  writeFileSync(dbPath, originalRaw, 'utf8');

  // 情况 A：JSON 语法损坏
  const brokenJsonPath = join(dir, 'corrupt-syntax.json');
  writeFileSync(brokenJsonPath, '{"schema": 1, "orders": [', 'utf8');
  assert.throws(
    () => runRestore({ from: brokenJsonPath, target: dbPath, backupDir }),
    /JSON 解析失败/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false, '校验失败时不得创建多余的恢复前备份');

  // 情况 B：JSON 合法但缺少 schema 字段
  const noSchemaPath = join(dir, 'missing-schema.json');
  writeFileSync(noSchemaPath, JSON.stringify({ orders: [], ledger: [] }), 'utf8');
  assert.throws(
    () => runRestore({ from: noSchemaPath, target: dbPath, backupDir }),
    /schema/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 情况 C：源文件损坏时拒绝备份
  assert.throws(
    () => runBackup({ source: noSchemaPath, backupDir }),
    /schema/
  );
});

test('P1-01 严格校验：拒绝 schema=2、缺必要字段的 schema=1、篡改内容与无校验值旧备份且原文件不动', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, 'demo.json');
  const backupDir = join(dir, 'backups');

  const valid = seedState(new Date('2026-12-28T09:00:00+08:00'));
  valid.banner.title = '受保护的原数据';
  const originalRaw = JSON.stringify(valid, null, 2);
  writeFileSync(dbPath, originalRaw, 'utf8');

  // 1) {"schema": 2}（即使带有效校验值与字段也必须拒绝）
  const schema2Raw = JSON.stringify({ ...valid, schema: 2 }, null, 2);
  const schema2Path = join(dir, `demo-20261228-100000-000-00-sha256-${computeSha256(schema2Raw)}.json`);
  writeFileSync(schema2Path, schema2Raw, 'utf8');
  assert.throws(
    () => runBackup({ source: schema2Path, backupDir }),
    /schema=1/
  );
  assert.throws(
    () => runRestore({ from: schema2Path, target: dbPath, backupDir }),
    /schema=1/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 2) {"schema": 1} 缺少必要业务字段
  const minimalSchema1Raw = JSON.stringify({ schema: 1 });
  const minimalSchema1Path = join(dir, `demo-20261228-100001-000-00-sha256-${computeSha256(minimalSchema1Raw)}.json`);
  writeFileSync(minimalSchema1Path, minimalSchema1Raw, 'utf8');
  assert.throws(
    () => runBackup({ source: minimalSchema1Path, backupDir }),
    /缺少必要数组字段/
  );
  assert.throws(
    () => runRestore({ from: minimalSchema1Path, target: dbPath, backupDir }),
    /缺少必要数组字段/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 缺少必要对象字段（如 storeOps）同样拒绝
  const missingStoreOps = structuredClone(valid);
  delete missingStoreOps.storeOps;
  const missingObjRaw = JSON.stringify(missingStoreOps);
  const missingObjPath = join(dir, `demo-20261228-100002-000-00-sha256-${computeSha256(missingObjRaw)}.json`);
  writeFileSync(missingObjPath, missingObjRaw, 'utf8');
  assert.throws(
    () => runRestore({ from: missingObjPath, target: dbPath, backupDir }),
    /storeOps/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);

  // 3) 无 SHA-256 校验值的旧备份明确拒绝
  const legacyPath = join(dir, 'demo-20261228-090000-000-00.json');
  writeFileSync(legacyPath, originalRaw, 'utf8');
  assert.throws(
    () => runRestore({ from: legacyPath, target: dbPath, backupDir }),
    /缺少 SHA-256 校验值/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 4) 篡改带 SHA-256 校验的备份内容后，恢复校验失败且原文件不变
  const backupRes = runBackup({
    source: dbPath,
    backupDir,
    now: new Date('2026-12-28T10:10:00.000+08:00'),
  });
  const tampered = structuredClone(valid);
  tampered.banner.title = '被篡改的标题';
  writeFileSync(backupRes.backupPath, JSON.stringify(tampered, null, 2), 'utf8');

  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir }),
    /SHA-256 校验失败/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(readdirSync(backupDir).filter(f => f.startsWith('pre-restore-')).length, 0);
});

test('P1-02 在线恢复锁保护：运行中服务/存活 PID 锁拒绝恢复，残留死锁自动清理，服务停止后正常恢复', async t => {
  const dir = makeTempWorkspace(t);
  const dataDir = join(dir, '.data');
  const dbPath = join(dataDir, 'demo.json');
  const lockPath = join(dataDir, 'server.lock');
  const backupDir = join(dir, 'backups');

  const initial = seedState(new Date('2026-12-28T09:00:00+08:00'));
  initial.banner.title = '锁保护测试-原始版';
  const initialRaw = JSON.stringify(initial, null, 2);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(dbPath, initialRaw, 'utf8');

  const backupRes = runBackup({
    source: dbPath,
    backupDir,
    now: new Date('2026-12-28T10:00:00.000+08:00'),
  });

  const mutated = structuredClone(initial);
  mutated.banner.title = '锁保护测试-修改版';
  const mutatedRaw = JSON.stringify(mutated, null, 2);
  writeFileSync(dbPath, mutatedRaw, 'utf8');

  // 1) 模拟锁存在且 PID 存活（使用当前进程 PID）-> 拒绝恢复且原文件不动
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, dbPath }), 'utf8');
  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir }),
    /必须先停止服务后再执行恢复/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), mutatedRaw);
  assert.equal(existsSync(lockPath), true);

  // 2) 残留锁但进程已退出 -> 允许恢复并自动清理锁文件
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, dbPath }), 'utf8');
  const staleRes = runRestore({
    from: backupRes.backupPath,
    target: dbPath,
    backupDir,
    isAlive: () => false,
    now: new Date('2026-12-28T10:01:00.000+08:00'),
  });
  assert.equal(staleRes.staleLockCleared, true);
  assert.equal(staleRes.staleLockPid, 999999);
  assert.equal(existsSync(lockPath), false, '残留死锁应自动清理');
  assert.equal(readFileSync(dbPath, 'utf8'), initialRaw);

  // 3) 真实启动 createDemoServer(dbPath) 时自动写入 server.lock 并阻止恢复；关闭服务后自动删锁并允许恢复
  writeFileSync(dbPath, mutatedRaw, 'utf8');
  const server = createDemoServer({
    db: dbPath,
    now: () => new Date('2026-12-28T02:00:00Z'),
    env: { DEMO_MODE: '1' },
    auditLogPath: null,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  assert.equal(existsSync(lockPath), true, '服务启动监听后应创建 server.lock');

  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir }),
    /必须先停止服务后再执行恢复/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), mutatedRaw);

  await new Promise(resolveClose => server.close(resolveClose));
  assert.equal(existsSync(lockPath), false, '服务正常关闭后应删除 server.lock');

  // 无锁时正常恢复
  const okRes = runRestore({
    from: backupRes.backupPath,
    target: dbPath,
    backupDir,
    now: new Date('2026-12-28T10:02:00.000+08:00'),
  });
  assert.equal(okRes.staleLockCleared, false);
  assert.equal(readFileSync(dbPath, 'utf8'), initialRaw);
});

test('P1-03 轮转保护：keep=1 且源文件在备份目录不被删；时间倒退时新备份保留且路径存在；同时间戳并发不覆盖', t => {
  const dir = makeTempWorkspace(t);
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });

  const data = seedState(new Date('2026-12-28T09:00:00+08:00'));
  const raw = JSON.stringify(data, null, 2);

  // 1) 源文件恰好在备份目录内且命名匹配受管备份格式，keep=1 时源文件和本次新备份均不得被删
  const sourceInBackupDir = join(backupDir, 'demo-20261228-080000-000-00.json');
  writeFileSync(sourceInBackupDir, raw, 'utf8');
  // 额外放一个更旧的普通受管备份，验证只删其它旧备份
  const olderManaged = join(backupDir, 'demo-20261228-070000-000-00.json');
  writeFileSync(olderManaged, raw, 'utf8');

  const keep1Res = runBackup({
    source: sourceInBackupDir,
    backupDir,
    keep: 1,
    now: new Date('2026-12-28T10:00:00.000+08:00'),
  });
  assert.equal(existsSync(sourceInBackupDir), true, '源文件位于备份目录内也绝不可被轮转删除');
  assert.equal(existsSync(keep1Res.backupPath), true, '本次新生成的备份必须保留');
  assert.equal(existsSync(olderManaged), false, '其余超额旧备份应被清理');

  // 2) 系统时间倒退（新备份时间戳早于目录中已有旧备份）：新备份不得被立即删且返回路径真实存在
  const dir2 = makeTempWorkspace(t);
  const dbPath2 = join(dir2, 'demo.json');
  const backupDir2 = join(dir2, 'backups');
  writeFileSync(dbPath2, raw, 'utf8');

  const future1 = runBackup({
    source: dbPath2,
    backupDir: backupDir2,
    keep: 2,
    now: new Date('2026-12-28T12:00:00.000+08:00'),
  });
  const future2 = runBackup({
    source: dbPath2,
    backupDir: backupDir2,
    keep: 2,
    now: new Date('2026-12-28T12:01:00.000+08:00'),
  });

  // 模拟系统时钟倒退到 08:00（早于 12:00 和 12:01）
  const backInTime = runBackup({
    source: dbPath2,
    backupDir: backupDir2,
    keep: 2,
    now: new Date('2026-12-28T08:00:00.000+08:00'),
  });
  assert.equal(existsSync(backInTime.backupPath), true, '时间倒退时新备份必须保留且路径真实存在');
  assert.equal(existsSync(future1.backupPath), false, '应优先清理最旧的历史备份而非本次新备份');
  assert.equal(existsSync(future2.backupPath), true);

  // 3) 同一毫秒内多次备份（wx 独占创建自动换名重试，绝不覆盖已有备份）
  const sameTime = new Date('2026-12-28T13:00:00.555+08:00');
  const c1 = runBackup({ source: dbPath2, backupDir: backupDir2, keep: 10, now: sameTime });
  const c2 = runBackup({ source: dbPath2, backupDir: backupDir2, keep: 10, now: sameTime });
  assert.notEqual(basename(c1.backupPath), basename(c2.backupPath));
  assert.equal(existsSync(c1.backupPath), true);
  assert.equal(existsSync(c2.backupPath), true);
});

test('XW-504 备份保留策略：超出 N 份时自动删除最旧备份，并支持 CLI 参数与环境变量', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, 'demo.json');
  const backupDir = join(dir, 'backups');

  const data = seedState(new Date('2026-12-28T09:00:00+08:00'));
  writeFileSync(dbPath, JSON.stringify(data, null, 2), 'utf8');

  const created = [];
  for (let i = 0; i < 5; i++) {
    const res = runBackup({
      source: dbPath,
      backupDir,
      keep: 3,
      now: new Date(Date.parse('2026-12-28T10:00:00+08:00') + i * 1000),
    });
    created.push(res.backupPath);
  }

  const remaining = readdirSync(backupDir).sort();
  assert.equal(remaining.length, 3);
  assert.equal(existsSync(created[0]), false, '最旧备份 1 应已删除');
  assert.equal(existsSync(created[1]), false, '最旧备份 2 应已删除');
  assert.equal(existsSync(created[2]), true);
  assert.equal(existsSync(created[3]), true);
  assert.equal(existsSync(created[4]), true);

  // 通过 CLI 子进程验证 backup 与 restore 参数和环境变量
  const backupStdout = execFileSync(
    process.execPath,
    [resolve(root, 'scripts/backup.mjs'), '--keep', '3'],
    {
      env: { ...process.env, DEMO_DB_PATH: dbPath, BACKUP_DIR: backupDir },
      encoding: 'utf8',
    }
  );
  assert.match(backupStdout, /备份成功:/);
  assert.match(backupStdout, /文件大小:\s*\d+\s*bytes/);
  assert.match(backupStdout, /sha256=[0-9a-f]{64}/);
  assert.equal(readdirSync(backupDir).filter(f => f.startsWith('demo-')).length, 3);

  const latestBackup = join(backupDir, readdirSync(backupDir).filter(f => f.startsWith('demo-')).sort().at(-1));
  const restoreStdout = execFileSync(
    process.execPath,
    [resolve(root, 'scripts/restore.mjs'), '--from', latestBackup, '--target', dbPath, '--backup-dir', backupDir],
    { encoding: 'utf8' }
  );
  assert.match(restoreStdout, /恢复成功:/);
  assert.match(restoreStdout, /恢复前已自动备份当前文件至:/);
});
