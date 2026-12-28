import { test } from 'node:test';
import assert from 'node:assert/strict';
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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedState } from '../server/model.mjs';
import { runBackup } from '../scripts/backup.mjs';
import { runRestore } from '../scripts/restore.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hefen-backup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('XW-504 备份与恢复全流程：备份→改数据→恢复→数据一致，且恢复前自动保留当前快照', t => {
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
  assert.ok(restoreRes.sizeBytes > 0);

  // 4) 恢复后与原备份数据完全一致
  assert.equal(readFileSync(dbPath, 'utf8'), initialRaw);
  assert.deepEqual(JSON.parse(readFileSync(dbPath, 'utf8')), original);

  // 5) 恢复前自动备份了被改后的当前文件
  assert.ok(restoreRes.preRestoreBackupPath);
  assert.equal(existsSync(restoreRes.preRestoreBackupPath), true);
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
