import { TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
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
import {
  bizDate,
  createOrder,
  payOrder,
  refundOrder,
  seedState,
  settle,
} from '../server/model.mjs';
import {
  placeSupplyOrder,
  supplyApproval,
  supplyDispatch,
  supplyPayment,
  supplyReceipt,
  supplyResolveDiscrepancy,
} from '../server/supply.mjs';
import {
  acceptProcurementStock,
  consumeRetail,
  reserveRetail,
  restoreRetail,
} from '../server/inventory.mjs';
import { createDemoServer } from '../server/index.mjs';
import { computeSha256, deriveBackupLockPath, extractEmbeddedSha256, runBackup } from '../scripts/backup.mjs';
import { runRestore, verifyBackupIntegrity } from '../scripts/restore.mjs';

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
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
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

function writeSignedBackup(dir, namePrefix, payloadObj) {
  const raw = JSON.stringify(payloadObj, null, 2);
  const sha = computeSha256(raw);
  const filePath = join(dir, `${namePrefix}-sha256-${sha}.json`);
  writeFileSync(filePath, raw, 'utf8');
  return { filePath, raw, sha };
}

function spawnProcess(args, env) {
  return new Promise((resolveDone, rejectErr) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectErr);
    child.on('close', (code, signal) => resolveDone({ code, signal, stdout, stderr }));
  });
}

function startServerChild(dbPath) {
  return new Promise((resolveReady, rejectErr) => {
    const child = spawn(process.execPath, [resolve(root, 'server/index.mjs')], {
      env: { ...process.env, DEMO_DB_PATH: dbPath, PORT: '0', ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectErr(new Error(`启动子进程服务超时: stdout=${stdout} stderr=${stderr}`));
    }, 5000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (!settled && stdout.includes('河粉工厂｜本地模拟已启动')) {
        settled = true;
        clearTimeout(timer);
        resolveReady({ child, stdout, stderr });
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectErr(err);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectErr(new Error(`子进程服务提前退出 code=${code} signal=${signal} stderr=${stderr}`));
    });
  });
}

test('P1-01 二轮深层结构校验：orders=[null] 且 SHA 正确拒绝、金额/缺 id/非法状态/非法 storeId 拒绝且服务端启动复用校验', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, '.data', 'demo.json');
  const lockPath = join(dir, '.data', 'server.lock');
  const backupDir = join(dir, 'backups');

  const valid = seedState(new Date('2026-12-28T09:00:00+08:00'));
  valid.banner.title = '深层校验原数据';
  const originalRaw = JSON.stringify(valid, null, 2);
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, originalRaw, 'utf8');

  // 1) orders=[null] 且 SHA-256 完全匹配 -> backup 与 restore 均拒绝，原文件不变且不生成恢复前快照
  const nullOrdersState = structuredClone(valid);
  nullOrdersState.orders = [null];
  const nullOrdersFile = writeSignedBackup(dir, 'demo-20261228-110000-000-00', nullOrdersState);
  assert.throws(
    () => runBackup({ source: nullOrdersFile.filePath, backupDir }),
    /orders\[0\].*非空对象/
  );
  assert.throws(
    () => runRestore({ from: nullOrdersFile.filePath, target: dbPath, backupDir }),
    /orders\[0\].*非空对象/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 2) 金额字段损坏：字符串 / 浮点 / 负数（业务不允许处）
  const badAmountCases = [
    {
      label: 'orders.totalFen 字符串',
      mutate: s => { s.orders[0].totalFen = '2000'; },
      pattern: /orders\[0\]\.totalFen/,
    },
    {
      label: 'orders.totalFen 浮点',
      mutate: s => { s.orders[0].totalFen = 19.5; },
      pattern: /orders\[0\]\.totalFen/,
    },
    {
      label: 'orders.totalFen 负数',
      mutate: s => { s.orders[0].totalFen = -100; },
      pattern: /orders\[0\]\.totalFen/,
    },
    {
      label: 'procurement.totalFen 负数',
      mutate: s => { s.procurement[0].totalFen = -4800; },
      pattern: /procurement\[0\]\.totalFen/,
    },
    {
      label: 'procurement.items[0].unitFen 浮点',
      mutate: s => { s.procurement[0].items[0].unitFen = 48.2; },
      pattern: /procurement\[0\]\.items\[0\]\.unitFen/,
    },
    {
      label: 'ledger sale 负数金额',
      mutate: s => { s.ledger[0].type = 'sale'; s.ledger[0].amountFen = -100; },
      pattern: /ledger\[0\]\.amountFen/,
    },
    {
      label: 'ledger refund 正数金额',
      mutate: s => { s.ledger[0].type = 'refund'; s.ledger[0].amountFen = 100; },
      pattern: /ledger\[0\]\.amountFen/,
    },
  ];

  for (let i = 0; i < badAmountCases.length; i++) {
    const c = badAmountCases[i];
    const corrupted = structuredClone(valid);
    c.mutate(corrupted);
    const f = writeSignedBackup(dir, `demo-20261228-11010${i}-000-00`, corrupted);
    assert.throws(
      () => runBackup({ source: f.filePath, backupDir }),
      c.pattern,
      `backup 应拒绝: ${c.label}`
    );
    assert.throws(
      () => runRestore({ from: f.filePath, target: dbPath, backupDir }),
      c.pattern,
      `restore 应拒绝: ${c.label}`
    );
    assert.equal(readFileSync(dbPath, 'utf8'), originalRaw, `restore 失败后原文件不得改动: ${c.label}`);
  }

  // 3) 缺 id、非法状态枚举、非法 storeId 关联
  const badFieldCases = [
    {
      label: 'orders 缺 id',
      mutate: s => { delete s.orders[0].id; },
      pattern: /orders\[0\]\.id/,
    },
    {
      label: 'procurement 缺 id',
      mutate: s => { s.procurement[0].id = '   '; },
      pattern: /procurement\[0\]\.id/,
    },
    {
      label: 'orders 非法状态枚举',
      mutate: s => { s.orders[0].status = 'unknown_status'; },
      pattern: /orders\[0\]\.status/,
    },
    {
      label: 'orders 非法 storeId 关联',
      mutate: s => { s.orders[0].storeId = 'ghost-store'; },
      pattern: /orders\[0\]\.storeId.*门店不存在/,
    },
    {
      label: 'procurement 非法 deliveryStatus',
      mutate: s => { s.procurement[0].deliveryStatus = 'teleported'; },
      pattern: /procurement\[0\]\.deliveryStatus/,
    },
    {
      label: 'procurement=[null]',
      mutate: s => { s.procurement = [null]; },
      pattern: /procurement\[0\].*非空对象/,
    },
  ];

  for (let i = 0; i < badFieldCases.length; i++) {
    const c = badFieldCases[i];
    const corrupted = structuredClone(valid);
    c.mutate(corrupted);
    const f = writeSignedBackup(dir, `demo-20261228-11020${i}-000-00`, corrupted);
    assert.throws(
      () => runBackup({ source: f.filePath, backupDir }),
      c.pattern,
      `backup 应拒绝: ${c.label}`
    );
    assert.throws(
      () => runRestore({ from: f.filePath, target: dbPath, backupDir }),
      c.pattern,
      `restore 应拒绝: ${c.label}`
    );
  }
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 4) 服务端启动加载复用同一校验：损坏数据在启动阶段直接报错，且不残留 server.lock
  writeFileSync(dbPath, nullOrdersFile.raw, 'utf8');
  assert.throws(
    () => createDemoServer({ db: dbPath, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, auditLogPath: null }),
    /orders\[0\].*非空对象/
  );
  assert.equal(existsSync(lockPath), false, '启动因数据损坏失败时应立即释放锁不残留');
});

test('P1-02 服务锁完整互斥：双实例同库拒绝、B 启停不破坏 A 锁、restore 持锁拒启动、禁止自定义锁路径绕过', async t => {
  const dir = makeTempWorkspace(t);
  const dataDir = join(dir, '.data');
  const dbPath = join(dataDir, 'demo.json');
  const lockPath = join(dataDir, 'server.lock');
  const backupDir = join(dir, 'backups');

  const initial = seedState(new Date('2026-12-28T09:00:00+08:00'));
  initial.banner.title = '完整互斥测试-原版';
  const initialRaw = JSON.stringify(initial, null, 2);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(dbPath, initialRaw, 'utf8');

  const backupRes = runBackup({
    source: dbPath,
    backupDir,
    now: new Date('2026-12-28T12:00:00.000+08:00'),
  });

  // 1) 同进程双实例同库：A 创建即先持锁，第二实例 B 直接启动失败且不影响 A 锁与 restore 拒绝
  const serverA = createDemoServer({
    db: dbPath,
    now: () => new Date('2026-12-28T04:00:00Z'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    auditLogPath: null,
  });
  assert.equal(existsSync(lockPath), true, 'createDemoServer 应在加载数据与监听前就已独占获取 server.lock');
  const lockBeforeB = readFileSync(lockPath, 'utf8');

  assert.throws(
    () => createDemoServer({
      db: dbPath,
      now: () => new Date('2026-12-28T04:00:01Z'),
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      auditLogPath: null,
    }),
    /已有存活服务实例在运行/
  );
  assert.equal(readFileSync(lockPath, 'utf8'), lockBeforeB, 'B 启动失败后不得修改或删除 A 持有的锁');

  // 禁止空锁路径或自定义锁路径绕过（JS API、环境变量与 CLI 全部拒绝）
  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir, lockPath: '' }),
    /禁止自定义服务锁路径/
  );
  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir, lockPath: join(dir, 'fake.lock') }),
    /禁止自定义服务锁路径/
  );
  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir, env: { SERVER_LOCK_PATH: '' } }),
    /SERVER_LOCK_PATH/
  );
  assert.throws(
    () => createDemoServer({ db: dbPath, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, auditLogPath: null, lockPath: '' }),
    /禁止自定义服务锁路径/
  );
  const cliBypass = await spawnProcess(
    [resolve(root, 'scripts/restore.mjs'), '--from', backupRes.backupPath, '--target', dbPath, '--backup-dir', backupDir, '--lock', ''],
    { ...process.env }
  );
  assert.notEqual(cliBypass.code, 0);
  assert.match(cliBypass.stderr, /禁止通过 --lock/);

  serverA.listen(0, '127.0.0.1');
  await once(serverA, 'listening');
  await new Promise(resolveClose => serverA.close(resolveClose));
  assert.equal(existsSync(lockPath), false, 'A 关闭后应释放自己的锁');

  // 2) 真多进程双实例：A 运行中，B 尝试启动报错退出后 A 锁仍在、restore 仍被拒；A 停止后锁清、restore 成功
  const { child: childA } = await startServerChild(dbPath);
  t.after(() => {
    if (childA.exitCode === null) childA.kill('SIGKILL');
  });
  assert.equal(existsSync(lockPath), true);
  const childALockPayload = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(childALockPayload.pid, childA.pid);

  const childBResult = await spawnProcess(
    [resolve(root, 'server/index.mjs')],
    { ...process.env, DEMO_DB_PATH: dbPath, PORT: '0', ...TEST_DEMO_ENV, DEMO_MODE: '1' }
  );
  assert.notEqual(childBResult.code, 0, '同库第二子进程实例 B 必须启动失败并非零退出');
  assert.match(childBResult.stderr, /已有存活服务实例在运行/);

  // B 启停（退出）后 A 的锁依然完整存在且 token 未变，restore 依然被拒
  assert.equal(existsSync(lockPath), true);
  const lockAfterB = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(lockAfterB.pid, childA.pid);
  assert.equal(lockAfterB.token, childALockPayload.token);

  assert.throws(
    () => runRestore({ from: backupRes.backupPath, target: dbPath, backupDir }),
    /必须先停止服务后再执行恢复/
  );

  const childAExit = once(childA, 'exit');
  childA.kill('SIGTERM');
  await childAExit;
  assert.equal(existsSync(lockPath), false, 'A 正常停止后应删除自身持有的锁');

  // 3) restore 持锁期间，同库服务启动（同进程 + 真子进程）均必须失败；恢复完成后锁释放、服务可正常启动
  let restoreLockObserved = false;
  const restoreRes = runRestore({
    from: backupRes.backupPath,
    target: dbPath,
    backupDir,
    now: new Date('2026-12-28T12:05:00.000+08:00'),
    onLockAcquired: ({ lockPath: activeLockPath, pid, token }) => {
      restoreLockObserved = true;
      assert.equal(activeLockPath, resolve(lockPath));
      assert.equal(existsSync(lockPath), true);
      const locked = JSON.parse(readFileSync(lockPath, 'utf8'));
      assert.equal(locked.owner, 'restore');
      assert.equal(locked.pid, pid);
      assert.equal(locked.token, token);

      // 同进程服务启动必须被拒绝
      assert.throws(
        () => createDemoServer({ db: dbPath, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, auditLogPath: null }),
        /数据恢复任务正在执行/
      );
      // 跨进程真实服务启动也必须失败退出
      assert.throws(
        () => execFileSync(process.execPath, [resolve(root, 'server/index.mjs')], {
          env: { ...process.env, DEMO_DB_PATH: dbPath, PORT: '0', ...TEST_DEMO_ENV, DEMO_MODE: '1' },
          encoding: 'utf8',
          stdio: 'pipe',
        }),
        err => {
          assert.match(String(err.stderr || err.message), /数据恢复任务正在执行/);
          return true;
        }
      );
      // 失败的服务启动不得破坏 restore 持有的锁
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, token);
    },
  });
  assert.equal(restoreLockObserved, true);
  assert.equal(restoreRes.targetPath, resolve(dbPath));
  assert.equal(existsSync(lockPath), false, 'restore 完成后必须释放 server.lock');

  // 4) 残留死锁可被服务原子接管，恢复后服务也可正常启动
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, dbPath, owner: 'server', token: 'dead-token' }), 'utf8');
  const serverAfterRestore = createDemoServer({
    db: dbPath,
    now: () => new Date('2026-12-28T04:10:00Z'),
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    auditLogPath: null,
  });
  const takenOver = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(takenOver.pid, process.pid);
  assert.notEqual(takenOver.token, 'dead-token');
  serverAfterRestore.listen(0, '127.0.0.1');
  await once(serverAfterRestore, 'listening');
  await new Promise(resolveClose => serverAfterRestore.close(resolveClose));
  assert.equal(existsSync(lockPath), false);
});

test('P1-03 真正多进程并发备份轮转（keep=1）：独占目录锁串行化、无 ENOENT、残留死锁可接管、超时明确报错', async t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, '.data', 'demo.json');
  const backupDir = join(dir, 'backups');

  const data = seedState(new Date('2026-12-28T09:00:00+08:00'));
  data.banner.title = '并发备份轮转校验';
  const raw = JSON.stringify(data, null, 2);
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, raw, 'utf8');

  // 1) 真正 spawn 6 个子进程同时跑备份 keep=1
  const workerCount = 6;
  const results = await Promise.all(
    Array.from({ length: workerCount }, () => spawnProcess(
      [
        resolve(root, 'scripts/backup.mjs'),
        '--source', dbPath,
        '--dir', backupDir,
        '--keep', '1',
        '--lock-timeout', '15000',
      ],
      { ...process.env }
    ))
  );

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    assert.doesNotMatch(r.stderr, /ENOENT/i, `子进程 #${i} 不得出现 ENOENT 误报: ${r.stderr}`);
    assert.equal(r.code, 0, `子进程 #${i} 应成功完成，stderr=${r.stderr}`);
    assert.match(r.stdout, /备份成功:/);
  }

  // 结束后目录中无残留锁文件，且最终保留份数严格为 1，并可通过完整 SHA-256 + 深层结构校验
  const entries = readdirSync(backupDir);
  assert.equal(entries.includes('.backup.lock'), false, '并发备份结束后不得残留 .backup.lock');
  assert.equal(entries.some(name => name.endsWith('.reclaim')), false, '并发备份结束后不得残留 .reclaim');

  const managed = entries.filter(name => /^demo-.*\.json$/i.test(name));
  assert.equal(managed.length, 1, `keep=1 并发结束后应仅保留 1 份备份，实际: ${JSON.stringify(managed)}`);

  const finalBackupPath = join(backupDir, managed[0]);
  const finalBuf = readFileSync(finalBackupPath);
  const verified = verifyBackupIntegrity(finalBackupPath, finalBuf);
  assert.equal(verified.parsed.schema, 1);
  assert.equal(verified.parsed.banner.title, '并发备份轮转校验');
  assert.equal(finalBuf.toString('utf8'), raw);

  // 2) 备份目录锁被存活进程占用时，等待有界超时后必须明确报错退出（不得静默）
  const backupLockPath = deriveBackupLockPath(backupDir);
  writeFileSync(
    backupLockPath,
    JSON.stringify({ pid: process.pid, owner: 'backup', token: 'held-live-lock', startedAt: new Date().toISOString() }),
    'utf8'
  );
  const t0 = Date.now();
  assert.throws(
    () => runBackup({ source: dbPath, backupDir, keep: 1, lockTimeoutMs: 120 }),
    /获取备份目录独占锁超时/
  );
  assert.ok(Date.now() - t0 >= 90, '应等待有界超时后再报错');
  // CLI 方式同样有界超时报错退出，且不破坏已有备份
  const timeoutCli = await spawnProcess(
    [resolve(root, 'scripts/backup.mjs'), '--source', dbPath, '--dir', backupDir, '--keep', '1', '--lock-timeout', '120'],
    { ...process.env }
  );
  assert.notEqual(timeoutCli.code, 0);
  assert.match(timeoutCli.stderr, /获取备份目录独占锁超时/);
  assert.equal(existsSync(finalBackupPath), true, '锁超时失败不得删除既有备份');

  // 3) 备份目录锁残留且 PID 不存在时，自动原子接管并正常完成备份与清理锁
  writeFileSync(
    backupLockPath,
    JSON.stringify({ pid: 999999, owner: 'backup', token: 'dead-backup-lock', startedAt: new Date().toISOString() }),
    'utf8'
  );
  const reclaimedRes = runBackup({
    source: dbPath,
    backupDir,
    keep: 1,
    isAlive: () => false,
    now: new Date('2026-12-28T13:30:00.000+08:00'),
  });
  assert.equal(reclaimedRes.staleLockCleared, true);
  assert.equal(reclaimedRes.staleLockPid, 999999);
  assert.equal(existsSync(backupLockPath), false, '接管并完成备份后应清理 .backup.lock');
  assert.equal(existsSync(reclaimedRes.backupPath), true);
  assert.equal(readdirSync(backupDir).filter(name => /^demo-.*\.json$/i.test(name)).length, 1);
});

function buildRichValidState() {
  const day1 = new Date('2026-12-27T04:00:00Z'); // 2026-12-27 12:00 Asia/Shanghai
  const day2 = new Date('2026-12-28T02:00:00Z'); // 2026-12-28 10:00 Asia/Shanghai
  const state = seedState(day2);

  // 1) 结算昨日 seed 账本，生成龙圩与万秀两条结算批次
  settle(state, bizDate(day2), day2);

  // 2) 今日龙圩创建三笔零售单：一笔待付款占用、一笔已付款扣减、一笔未制作退款回补
  const lxPending = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cross-check-lx-pending',
    requestId: 'cross-req-lx-pending',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, day2);
  reserveRetail(state, lxPending, day2);

  const lxPaid = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cross-check-lx-paid',
    requestId: 'cross-req-lx-paid',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  }, day2);
  reserveRetail(state, lxPaid, day2);
  consumeRetail(state, lxPaid, day2);
  payOrder(state, lxPaid, day2);

  const lxRefunded = createOrder(state, {
    storeId: 'longxu',
    clientId: 'cross-check-lx-refund',
    requestId: 'cross-req-lx-refund',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, day2);
  reserveRetail(state, lxRefunded, day2);
  consumeRetail(state, lxRefunded, day2);
  payOrder(state, lxRefunded, day2);
  refundOrder(state, lxRefunded, day2);
  restoreRetail(state, lxRefunded, day2);

  // 3) 龙圩创建并完成一笔采购单：审批 -> 钱包付款 -> 备货/发车/分拨/送达 -> 短少签收入库 -> 冲销退款
  const po = placeSupplyOrder(state, 'longxu', {
    requestId: 'cross-po-lx-001',
    items: [{ productId: 'rice-pho', qty: 4 }],
  }, day1);
  supplyApproval(state, po.id, { action: 'approve', note: '批准测试采购单' }, day1, undefined, 'hq-admin');
  supplyPayment(state, 'longxu', po.id, { action: 'wallet' }, day1);
  supplyDispatch(state, po.id, { action: 'pack' }, day1);
  supplyDispatch(state, po.id, { action: 'dispatch' }, day1);
  supplyDispatch(state, po.id, { action: 'arrive', nodeId: 'longxu-hub' }, day1);
  supplyDispatch(state, po.id, { action: 'deliver' }, day2);
  const rec = supplyReceipt(state, 'longxu', po.id, {
    receiptStage: 'initial',
    issueType: 'shortage',
    note: '实收短少 1 件',
    items: [{ productId: 'rice-pho', acceptedQty: 3 }],
  }, day2);
  acceptProcurementStock(state, rec.order, rec.accepted, day2, undefined, {
    receiptKey: rec.receiptKey,
    receiptStage: 'initial',
    movementKind: 'supply_receipt',
  });
  supplyResolveDiscrepancy(state, po.id, { action: 'offset_confirmed', note: '确认按短少 1 件冲销' }, day2, undefined, 'hq-admin');

  // 4) 万秀也准备一笔采购单用于跨店串单测试
  const wxPo = placeSupplyOrder(state, 'wanxiu', {
    requestId: 'cross-po-wx-001',
    items: [{ productId: 'rice-pho', qty: 2 }],
  }, day1);

  return { state, lxPending, lxPaid, lxRefunded, po, wxPo };
}

test('P1-01 三轮跨集合关联校验：账本串店（SHA 正确）与不存在 orderId 拒绝恢复且原文件不动', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, '.data', 'demo.json');
  const lockPath = join(dir, '.data', 'server.lock');
  const backupDir = join(dir, 'backups');

  const valid = seedState(new Date('2026-12-28T09:00:00+08:00'));
  valid.banner.title = '跨集合校验-受保护原数据';
  const originalRaw = JSON.stringify(valid, null, 2);
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, originalRaw, 'utf8');

  // 1) GPT 复现场景：龙圩订单对应账本 storeId 篡改为万秀（SHA-256 完全合法）-> backup/restore/server 启动全部拒绝且原文件不动
  const crossStoreLedger = structuredClone(valid);
  const lxLedgerIdx = crossStoreLedger.ledger.findIndex(r => r.storeId === 'longxu');
  assert.ok(lxLedgerIdx >= 0);
  crossStoreLedger.ledger[lxLedgerIdx].storeId = 'wanxiu';
  const crossStoreFile = writeSignedBackup(dir, 'demo-20261228-140000-000-00', crossStoreLedger);

  assert.throws(
    () => runBackup({ source: crossStoreFile.filePath, backupDir }),
    /账本流水.*storeId.*与关联订单.*所属门店.*不一致/
  );
  assert.throws(
    () => runRestore({ from: crossStoreFile.filePath, target: dbPath, backupDir }),
    /账本流水.*storeId.*与关联订单.*所属门店.*不一致/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw, '账本串店拒绝恢复后原文件必须保持不变');
  assert.equal(existsSync(backupDir), false, '校验失败时不得创建恢复前快照');

  // 2) ledger.orderId 指向不存在订单（SHA 正确）-> backup 与 restore 均拒绝且原文件不动
  const orphanLedger = structuredClone(valid);
  orphanLedger.ledger[0].orderId = 'nonexistent-order-id-999';
  const orphanLedgerFile = writeSignedBackup(dir, 'demo-20261228-140001-000-00', orphanLedger);

  assert.throws(
    () => runBackup({ source: orphanLedgerFile.filePath, backupDir }),
    /账本流水.*orderId.*关联的订单不存在/
  );
  assert.throws(
    () => runRestore({ from: orphanLedgerFile.filePath, target: dbPath, backupDir }),
    /账本流水.*orderId.*关联的订单不存在/
  );
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  assert.equal(existsSync(backupDir), false);

  // 3) 服务端启动加载同样复用共享校验，拒绝串店账本且不残留 server.lock
  writeFileSync(dbPath, crossStoreFile.raw, 'utf8');
  assert.throws(
    () => createDemoServer({ db: dbPath, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, auditLogPath: null }),
    /账本流水.*storeId.*与关联订单.*所属门店.*不一致/
  );
  assert.equal(existsSync(lockPath), false, '启动因跨集合校验失败退出时不得残留 server.lock');
});

test('P1-01 三轮跨集合关联校验：采购差异/付款事件/钱包流水、结算批次与库存关联全覆盖，合法全链路数据正常通过', t => {
  const dir = makeTempWorkspace(t);
  const dbPath = join(dir, '.data', 'demo.json');
  const backupDir = join(dir, 'backups');

  const { state: richState, lxPending, lxPaid, lxRefunded, po, wxPo } = buildRichValidState();
  const originalRaw = JSON.stringify(richState, null, 2);
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, originalRaw, 'utf8');

  // 0) 合法全链路数据（含结算批次、退款、采购审批/钱包/付款事件/差异冲销、库存占用/扣减/回补/入库/批次/变动）必须正常通过备份与恢复
  const validBackup = runBackup({
    source: dbPath,
    backupDir,
    now: new Date('2026-12-28T14:10:00.000+08:00'),
  });
  const validRestore = runRestore({
    from: validBackup.backupPath,
    target: dbPath,
    backupDir,
    now: new Date('2026-12-28T14:11:00.000+08:00'),
  });
  assert.equal(validRestore.schema, 1);
  assert.equal(readFileSync(dbPath, 'utf8'), originalRaw);
  const preRestoreCountBefore = readdirSync(backupDir).filter(f => f.startsWith('pre-restore-')).length;

  const rejectCases = [
    // 采购差异单
    {
      label: '采购差异单 storeId 与所属采购单不一致',
      mutate: s => {
        const target = s.procurement.find(x => x.id === po.id);
        target.discrepancy.storeId = 'wanxiu';
      },
      pattern: /采购差异单.*storeId.*与所属采购单.*所属门店.*不一致/,
    },
    {
      label: '采购差异单 orderId 指向其他采购单或不存在',
      mutate: s => {
        const target = s.procurement.find(x => x.id === po.id);
        target.discrepancy.orderId = wxPo.id;
      },
      pattern: /采购差异单.*orderId.*与所属采购单 ID.*不一致/,
    },
    // 采购付款事件与钱包流水
    {
      label: '采购付款事件 storeId 与采购单不一致',
      mutate: s => {
        const ev = s.supply.paymentEvents.find(x => x.orderId === po.id);
        ev.storeId = 'wanxiu';
      },
      pattern: /采购付款事件.*storeId.*与关联采购单.*所属门店.*不一致/,
    },
    {
      label: '采购付款事件 orderId 指向不存在采购单',
      mutate: s => {
        s.supply.paymentEvents[0].orderId = 'nonexistent-po-id';
      },
      pattern: /采购付款事件.*orderId.*关联的采购单不存在/,
    },
    {
      label: '采购钱包流水跨店关联采购单',
      mutate: s => {
        s.supply.wallets.wanxiu = {
          balanceFen: 50000,
          entries: [{
            id: 'cross-wallet-entry-1',
            orderId: po.id,
            kind: 'debit',
            amountFen: -1000,
            at: '2026-12-28T02:00:00Z',
          }],
        };
      },
      pattern: /采购钱包流水.*归属门店.*与关联采购单.*所属门店.*不一致/,
    },
    {
      label: '采购单 purchasePaymentId 指向不存在付款事件',
      mutate: s => {
        const target = s.procurement.find(x => x.id === po.id);
        target.purchasePaymentId = 'missing-payment-event-id';
      },
      pattern: /purchasePaymentId.*关联的采购付款事件不存在/,
    },
    // 结算批次与账本流水
    {
      label: '结算批次 storeId 与所属账本门店不一致',
      mutate: s => {
        const lxBatch = s.batches.find(b => b.storeId === 'longxu');
        lxBatch.storeId = 'wanxiu';
      },
      pattern: /结算批次.*entries\[0\].*所属门店.*与批次门店.*不一致/,
    },
    {
      label: '结算批次引用不存在的账本流水',
      mutate: s => {
        s.batches[0].entries.push('nonexistent-ledger-id');
      },
      pattern: /结算批次.*entries.*关联的账本流水不存在/,
    },
    {
      label: '同一账本流水被多个结算批次重复分配',
      mutate: s => {
        const lxBatch = s.batches.find(b => b.storeId === 'longxu');
        const dupBatch = structuredClone(lxBatch);
        dupBatch.id = 'dup-batch-id-002';
        dupBatch.date = '2026-12-29';
        s.batches.push(dupBatch);
      },
      pattern: /被多个结算批次重复分配/,
    },
    {
      label: '同一结算批次 entries 重复包含同一账本流水',
      mutate: s => {
        const lxBatch = s.batches.find(b => b.storeId === 'longxu');
        lxBatch.entries.push(lxBatch.entries[0]);
      },
      pattern: /重复包含账本流水/,
    },
    {
      label: '账本 allocatedBatchId 与批次 entries 脱节（清空 allocatedBatchId）',
      mutate: s => {
        const lxBatch = s.batches.find(b => b.storeId === 'longxu');
        const row = s.ledger.find(r => r.id === lxBatch.entries[0]);
        row.allocatedBatchId = null;
      },
      pattern: /allocatedBatchId.*与所属结算批次.*不一致/,
    },
    {
      label: '账本 allocatedBatchId 指向不存在批次',
      mutate: s => {
        const unallocated = s.ledger.find(r => r.allocatedBatchId === null);
        unallocated.allocatedBatchId = 'nonexistent-batch-id';
      },
      pattern: /allocatedBatchId.*关联的结算批次不存在/,
    },
    // 库存占用、扣减、退款回补、签收入库、批次与变动
    {
      label: '库存占用 holds 跨店关联订单',
      mutate: s => {
        s.inventory.wanxiu = {
          riceGrams: 5000,
          holds: { [lxPending.id]: structuredClone(s.inventory.longxu.holds[lxPending.id]) },
        };
      },
      pattern: /库存占用.*holds.*归属门店.*与关联订单所属门店.*不一致/,
    },
    {
      label: '库存占用 holds 关联不存在订单',
      mutate: s => {
        s.inventory.longxu.holds['ghost-order-hold'] = {
          grams: 200,
          ingredients: { egg: 1 },
          expiresAt: Date.parse('2026-12-28T03:00:00Z'),
        };
      },
      pattern: /库存占用.*holds.*关联的订单不存在/,
    },
    {
      label: '库存扣减 debits 跨店关联订单',
      mutate: s => {
        s.inventory.wanxiu = {
          riceGrams: 5000,
          debits: { [lxPaid.id]: structuredClone(s.inventory.longxu.debits[lxPaid.id]) },
        };
      },
      pattern: /库存扣减记录.*debits.*归属门店.*与关联订单所属门店.*不一致/,
    },
    {
      label: '库存退款回补 refunds 跨店关联订单',
      mutate: s => {
        s.inventory.wanxiu = {
          riceGrams: 5000,
          refunds: { [lxRefunded.id]: structuredClone(s.inventory.longxu.refunds[lxRefunded.id]) },
        };
      },
      pattern: /库存退款回补记录.*refunds.*归属门店.*与关联订单所属门店.*不一致/,
    },
    {
      label: '库存采购签收 receipts 跨店关联采购单（含 :reship 后缀）',
      mutate: s => {
        s.inventory.wanxiu = {
          riceGrams: 5000,
          receipts: { [`${po.id}:reship`]: true },
        };
      },
      pattern: /采购签收入库记录.*receipts.*归属门店.*与关联采购单.*所属门店.*不一致/,
    },
    {
      label: '库存入库批次 batches 跨店关联采购单',
      mutate: s => {
        s.inventory.wanxiu = {
          riceGrams: 5000,
          batches: [structuredClone(s.inventory.longxu.batches[0])],
        };
      },
      pattern: /库存批次.*orderId.*关联的采购单.*所属门店.*与库存门店.*不一致/,
    },
    {
      label: '库存变动 movements（零售扣减）跨店关联订单',
      mutate: s => {
        const retailMove = s.inventory.longxu.movements.find(m => m.kind === 'retail_debit');
        s.inventory.wanxiu = {
          riceGrams: 5000,
          movements: [structuredClone(retailMove)],
        };
      },
      pattern: /库存变动.*movements\[0\]\.orderId.*关联的零售订单.*所属门店.*与库存门店.*不一致/,
    },
    {
      label: '库存变动 movements（采购入库）跨店关联采购单',
      mutate: s => {
        const supplyMove = s.inventory.longxu.movements.find(m => m.kind === 'supply_receipt');
        s.inventory.wanxiu = {
          riceGrams: 5000,
          movements: [structuredClone(supplyMove)],
        };
      },
      pattern: /库存变动.*movements\[0\]\.orderId.*关联的采购单.*所属门店.*与库存门店.*不一致/,
    },
    {
      label: '库存变动 movements 关联不存在的订单',
      mutate: s => {
        s.inventory.longxu.movements.push({
          kind: 'retail_refund',
          orderId: 'ghost-order-movement',
          grams: 200,
          at: '2026-12-28T02:00:00Z',
        });
      },
      pattern: /库存变动.*orderId.*关联的零售订单不存在/,
    },
  ];

  for (let i = 0; i < rejectCases.length; i++) {
    const c = rejectCases[i];
    const tampered = structuredClone(richState);
    c.mutate(tampered);
    const f = writeSignedBackup(dir, `demo-20261228-1420${String(i).padStart(2, '0')}-000-00`, tampered);
    assert.throws(
      () => runBackup({ source: f.filePath, backupDir }),
      c.pattern,
      `backup 应拒绝: ${c.label}`
    );
    assert.throws(
      () => runRestore({ from: f.filePath, target: dbPath, backupDir }),
      c.pattern,
      `restore 应拒绝: ${c.label}`
    );
    assert.equal(readFileSync(dbPath, 'utf8'), originalRaw, `restore 拒绝后原文件不得改动: ${c.label}`);
  }

  assert.equal(
    readdirSync(backupDir).filter(f => f.startsWith('pre-restore-')).length,
    preRestoreCountBefore,
    '所有被拒绝的恢复均不得产生新的恢复前快照'
  );
});
