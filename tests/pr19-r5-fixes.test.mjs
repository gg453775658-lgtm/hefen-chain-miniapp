import { TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import { hashPassword, sha256Hex } from '../server/auth.mjs';

function makeTempDir(t, prefix = 'xunwei-pr19-r5-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t, {
  initial = '2026-12-30T06:00:00.000Z',
  env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  storageBackend = 'sqlite',
  sqlitePath = undefined,
  db = null,
  auditLogPath = undefined,
  compensationLogPath = undefined,
  compensationFsOps = undefined,
} = {}) {
  let clock = new Date(initial);
  const server = createDemoServer({
    db,
    storageBackend,
    sqlitePath,
    env,
    auditLogPath,
    compensationLogPath,
    compensationFsOps,
    now: () => clock,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => {
    if (server.listening) server.close(() => resolveClose());
    else resolveClose();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data, headers: res.headers };
  };
  const close = () => new Promise(resolveClose => {
    if (server.listening) server.close(() => resolveClose());
    else resolveClose();
  });
  return { server, origin, call, close };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  }
  return `{${parts.join(',')}}`;
}

function verifyFramedEnvelope(record) {
  assert.equal(record._fmt, 'xunwei-comp-v2');
  assert.ok(Number.isSafeInteger(record._len) && record._len > 0);
  assert.equal(typeof record._crc, 'string');
  assert.match(record._crc, /^[0-9a-f]{64}$/);
  const clean = {};
  for (const key of Object.keys(record)) {
    if (key === '_fmt' || key === '_len' || key === '_crc') continue;
    if (record[key] !== undefined) clean[key] = record[key];
  }
  const canonical = canonicalJson(clean);
  assert.equal(record._len, Buffer.byteLength(canonical, 'utf8'));
  assert.equal(record._crc, sha256Hex(canonical));
}

function disableAuditLogs(srv, triggerName = 'trg_r5_audit_down') {
  srv.server.sqliteService.db.exec(`
    CREATE TRIGGER ${triggerName}
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'simulated_r5_audit_db_down_password=NoLeak#R5');
    END;
  `);
}

function enableAuditLogs(srv, triggerName = 'trg_r5_audit_down') {
  srv.server.sqliteService.db.exec(`DROP TRIGGER ${triggerName};`);
}

// ============================================================================
// (a) 隔离写入失败注入：顺序闸门保护原始残缺文件不被截断；解除后重试完成隔离+截断
// ============================================================================
test('PR19-R5 R5-N01 (a) 隔离写入/fsync/回读失败注入：活跃文件残片原样保留不截断、维持 health 告警，解除后重试完成隔离+截断且证据完整', async t => {
  // 子场景 A1：隔离文件写入直接失败（EIO）-> 活跃文件残缺尾部原样保留不截断 -> 故障解除后重试完成隔离+截断
  {
    const dir = makeTempDir(t, 'xunwei-r5-a1-qwrite-');
    const sqlitePath = join(dir, 'r5-a1.sqlite');
    const auditLogPath = join(dir, 'r5-a1-audit.log');
    const compPath = `${auditLogPath}.compensation.jsonl`;
    const corruptPath = `${compPath}.corrupt.jsonl`;

    const users = [
      { id: 'usr-r5-a0', username: 'r5-a0', passwordHash: hashPassword('R5UserA0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
      { id: 'usr-r5-a1', username: 'r5-a1', passwordHash: hashPassword('R5UserA1#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
      { id: 'usr-r5-a2', username: 'r5-a2', passwordHash: hashPassword('R5UserA2#2026'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
    ];
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

    const fdPathMap = new Map();
    let partialActiveArm = false;
    let partialActiveStage = 0;
    let failQuarantineWrite = false;

    const compensationFsOps = {
      mkdirSync,
      openSync(path, flags, mode) {
        const fd = openSync(path, flags, mode);
        fdPathMap.set(fd, String(path));
        return fd;
      },
      writeSync(fd, buf, offset, length, position) {
        const targetPath = fdPathMap.get(fd) || '';
        if (targetPath === corruptPath && failQuarantineWrite) {
          const err = new Error('simulated EIO on quarantine writeSync');
          err.code = 'EIO';
          throw err;
        }
        if (targetPath === compPath && partialActiveArm) {
          if (partialActiveStage === 0) {
            partialActiveStage = 1;
            const half = Math.max(20, Math.floor(length / 2));
            return writeSync(fd, buf, offset, half, position);
          }
          partialActiveArm = false;
          partialActiveStage = 0;
          const err = new Error('simulated EIO active partial write');
          err.code = 'EIO';
          throw err;
        }
        return writeSync(fd, buf, offset, length, position);
      },
      fsyncSync,
      ftruncateSync,
      closeSync(fd) {
        fdPathMap.delete(fd);
        return closeSync(fd);
      },
      chmodSync,
      readFileSync,
      existsSync,
    };

    const srv = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      compensationFsOps,
      env,
    });
    const u0 = (await srv.call('/api/auth/login', { username: 'r5-a0', password: 'R5UserA0#2026' })).data;
    const u1 = (await srv.call('/api/auth/login', { username: 'r5-a1', password: 'R5UserA1#2026' })).data;
    const u2 = (await srv.call('/api/auth/login', { username: 'r5-a2', password: 'R5UserA2#2026' })).data;
    disableAuditLogs(srv, 'trg_r5_a1_down');

    // 1) 正常写 C0
    const lo0 = await srv.call('/api/auth/logout', {}, bearer(u0.token));
    assert.equal(lo0.data.auditCompensationPersisted, true);
    const cid0 = lo0.data.auditCompensationId;
    const cleanBytesAfterC0 = readFileSync(compPath);

    // 2) 构造活跃文件残缺尾部 C1
    partialActiveArm = true;
    partialActiveStage = 0;
    const lo1 = await srv.call('/api/auth/logout', {}, bearer(u1.token));
    assert.equal(lo1.data.auditCompensationPersisted, false);
    const cid1 = lo1.data.auditCompensationId;
    const rawWithCorruptTail = readFileSync(compPath);
    assert.ok(rawWithCorruptTail.length > cleanBytesAfterC0.length);
    const corruptTailBytes = rawWithCorruptTail.subarray(cleanBytesAfterC0.length);
    const expectedTailSha256 = sha256Hex(corruptTailBytes);

    // 3) 注入隔离文件写入失败，尝试写入 C2 -> 隔离失败，活跃文件残缺尾部必须原样保留不被截断
    failQuarantineWrite = true;
    const lo2 = await srv.call('/api/auth/logout', {}, bearer(u2.token));
    assert.equal(lo2.status, 200);
    assert.equal(lo2.data.revoked, true);
    assert.equal(lo2.data.auditCompensationPersisted, false, '隔离写入失败时新记录不得拼接到残缺尾部并误报落盘');
    const cid2 = lo2.data.auditCompensationId;

    const rawAfterQFail = readFileSync(compPath);
    assert.ok(rawAfterQFail.equals(rawWithCorruptTail), '隔离写入失败时活跃文件残片字节必须原样保留、严禁截断');

    const healthDuringFail = await srv.call('/api/health');
    assert.equal(healthDuringFail.data.healthy, false);
    assert.equal(healthDuringFail.data.audit.healthy, false);
    assert.equal(healthDuringFail.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(healthDuringFail.data.audit.compensation.isolatedTailCount, 0, '隔离未成功前不得误标为已隔离');
    assert.ok(healthDuringFail.data.audit.compensation.lastWriteError);

    // 4) 故障解除后重试（人工 flush 触发 syncCompensationsFromDisk + 补落盘）-> 完成隔离 + 截断 + 补落盘
    failQuarantineWrite = false;
    const retryFlush = srv.server.auth.flushAuditCompensations();
    assert.equal(retryFlush.persistedPending, 2, 'C1 与 C2 均应在残缺尾部安全隔离截断后补落盘');
    assert.equal(retryFlush.unpersistedCount, 0);

    // 验证隔离留证文件完整且为 xunwei-comp-v2 封装，fragmentSha256 精确匹配原残片
    assert.equal(existsSync(corruptPath), true);
    const qRecords = readFileSync(corruptPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(qRecords.length, 1);
    verifyFramedEnvelope(qRecords[0]);
    assert.equal(qRecords[0].recordType, 'corrupt_evidence');
    assert.equal(qRecords[0].fragmentSha256, expectedTailSha256);
    assert.equal(qRecords[0].byteOffset, cleanBytesAfterC0.length);
    assert.equal(qRecords[0].byteLength, corruptTailBytes.length);

    // 验证活跃文件已截断残片并独立保存完整 C0/C1/C2
    const activeRecords = readFileSync(compPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(activeRecords.length, 3);
    for (const rec of activeRecords) verifyFramedEnvelope(rec);
    assert.deepEqual(activeRecords.map(r => r.compensationId).sort(), [cid0, cid1, cid2].sort());

    const healthAfterRetry = await srv.call('/api/health');
    assert.equal(healthAfterRetry.data.audit.healthy, false, '损坏证据告警持续保留');
    assert.equal(healthAfterRetry.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(healthAfterRetry.data.audit.compensation.isolatedTailCount, 1);
    await srv.close();
  }

  // 子场景 A2：隔离文件 fsync 失败与写后回读校验失败（静默字节损坏 + 部分写入）均拒绝截断活跃文件；解除后可恢复
  {
    const dir = makeTempDir(t, 'xunwei-r5-a2-qfsync-verify-');
    const sqlitePath = join(dir, 'r5-a2.sqlite');
    const auditLogPath = join(dir, 'r5-a2-audit.log');
    const compPath = `${auditLogPath}.compensation.jsonl`;
    const corruptPath = `${compPath}.corrupt.jsonl`;

    const users = [
      { id: 'usr-r5-b0', username: 'r5-b0', passwordHash: hashPassword('R5UserB0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
      { id: 'usr-r5-b1', username: 'r5-b1', passwordHash: hashPassword('R5UserB1#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
    ];
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

    const fdPathMap = new Map();
    let quarantineFaultMode = 'none'; // 'fsync' | 'partial_write' | 'corrupt_bytes' | 'none'
    let partialQStage = 0;

    const compensationFsOps = {
      mkdirSync,
      openSync(path, flags, mode) {
        const fd = openSync(path, flags, mode);
        fdPathMap.set(fd, String(path));
        return fd;
      },
      writeSync(fd, buf, offset, length, position) {
        const targetPath = fdPathMap.get(fd) || '';
        if (targetPath === corruptPath && quarantineFaultMode === 'partial_write') {
          if (partialQStage === 0) {
            partialQStage = 1;
            const half = Math.max(16, Math.floor(length / 2));
            return writeSync(fd, buf, offset, half, position);
          }
          partialQStage = 0;
          const err = new Error('simulated EIO mid-record quarantine partial write');
          err.code = 'EIO';
          throw err;
        }
        if (targetPath === corruptPath && quarantineFaultMode === 'corrupt_bytes') {
          const mangled = Buffer.from(buf.subarray(offset, offset + length));
          for (let i = 8; i < Math.min(32, mangled.length - 1); i += 1) {
            mangled[i] = 0x7b;
          }
          writeSync(fd, mangled, 0, mangled.length, position);
          return length;
        }
        return writeSync(fd, buf, offset, length, position);
      },
      fsyncSync(fd) {
        const targetPath = fdPathMap.get(fd) || '';
        if (targetPath === corruptPath && quarantineFaultMode === 'fsync') {
          const err = new Error('simulated EIO on quarantine fsync');
          err.code = 'EIO';
          throw err;
        }
        return fsyncSync(fd);
      },
      ftruncateSync,
      closeSync(fd) {
        fdPathMap.delete(fd);
        return closeSync(fd);
      },
      chmodSync,
      readFileSync,
      existsSync,
    };

    // 先正常写入一条 C0，再手动在活跃文件尾部追加一个未换行残缺片段
    const srvInit = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const b0 = (await srvInit.call('/api/auth/login', { username: 'r5-b0', password: 'R5UserB0#2026' })).data;
    disableAuditLogs(srvInit, 'trg_r5_a2_down');
    const lo0 = await srvInit.call('/api/auth/logout', {}, bearer(b0.token));
    assert.equal(lo0.data.auditCompensationPersisted, true);
    const cleanBytes = readFileSync(compPath);
    await srvInit.close();

    const tailFragment = Buffer.from('{"recordType":"compensation","compensationId":"half-r5-a2","action":"auth.logout"', 'utf8');
    const expectedTailHash = sha256Hex(tailFragment);
    const rawWithTail = Buffer.concat([cleanBytes, tailFragment]);
    writeFileSync(compPath, rawWithTail);

    // 1) 注入隔离文件部分写入失败 -> 活跃文件不得被截断
    quarantineFaultMode = 'partial_write';
    partialQStage = 0;
    const srvFault = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      compensationFsOps,
      env,
    });
    assert.ok(readFileSync(compPath).equals(rawWithTail), '隔离文件部分写入失败时活跃文件不得截断');

    // 2) 改为隔离文件静默字节破坏 -> 写后回读校验捕获并拒绝截断活跃文件
    quarantineFaultMode = 'corrupt_bytes';
    srvFault.server.auth.flushAuditCompensations();
    assert.ok(readFileSync(compPath).equals(rawWithTail), '隔离文件回读校验失败时活跃文件不得截断');

    // 3) 改为隔离文件 fsync 失败 -> 即使写入页缓存也拒绝截断活跃文件（连试两次均不得绕过）
    quarantineFaultMode = 'fsync';
    srvFault.server.auth.flushAuditCompensations();
    assert.ok(readFileSync(compPath).equals(rawWithTail), '隔离文件首次 fsync 失败时活跃文件不得截断');
    srvFault.server.auth.flushAuditCompensations();
    assert.ok(readFileSync(compPath).equals(rawWithTail), '隔离文件 fsync 仍失败时再次重试也不得绕过 fsync 闸门截断活跃文件');

    // 4) 解除故障后重试 -> 完成 fsync + 回读确认 + 截断活跃文件
    quarantineFaultMode = 'none';
    srvFault.server.auth.flushAuditCompensations();
    assert.ok(readFileSync(compPath).equals(cleanBytes), '隔离故障解除后活跃文件应精确截断回干净边界');

    const healthDone = await srvFault.call('/api/health');
    assert.equal(healthDone.data.audit.healthy, false);
    assert.ok(
      healthDone.data.audit.compensation.corruptEvidence.some(e => e.fragmentSha256 === expectedTailHash && e.isolated === true),
      '原活跃文件残片证据应成功标记为已隔离'
    );
    await srvFault.close();
  }
});

// ============================================================================
// (b) 隔离追加完整性校验：新记录带 xunwei-comp-v2 封装；篡改字节后重启被检出告警不静默
// ============================================================================
test('PR19-R5 R5-N01 (b) 隔离追加完整性校验：新记录带 xunwei-comp-v2 (_fmt/_len/_crc) 校验通过；篡改隔离字节后重启被检出并告警', async t => {
  const dir = makeTempDir(t, 'xunwei-r5-b-tamper-');
  const sqlitePath = join(dir, 'r5-b.sqlite');
  const auditLogPath = join(dir, 'r5-b-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const corruptPath = `${compPath}.corrupt.jsonl`;

  const users = [
    { id: 'usr-r5-t0', username: 'r5-t0', passwordHash: hashPassword('R5Tamper0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

  const srv1 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const t0 = (await srv1.call('/api/auth/login', { username: 'r5-t0', password: 'R5Tamper0#2026' })).data;
  disableAuditLogs(srv1, 'trg_r5_b_down');
  const lo0 = await srv1.call('/api/auth/logout', {}, bearer(t0.token));
  assert.equal(lo0.data.auditCompensationPersisted, true);
  const cid0 = lo0.data.auditCompensationId;
  const cleanBytes = readFileSync(compPath);
  await srv1.close();

  // 追加残缺尾部并重启触发正常隔离
  const brokenTail = Buffer.from('{"recordType":"compensation","compensationId":"broken-tail-r5-b"', 'utf8');
  const expectedFragmentHash = sha256Hex(brokenTail);
  writeFileSync(compPath, Buffer.concat([cleanBytes, brokenTail]));

  const srv2 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  assert.equal(existsSync(corruptPath), true);
  const qLines = readFileSync(corruptPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(qLines.length, 1);
  verifyFramedEnvelope(qLines[0]);
  assert.equal(qLines[0].recordType, 'corrupt_evidence');
  assert.equal(qLines[0].fragmentSha256, expectedFragmentHash);
  assert.equal(srv2.server.auth.getPendingAuditCompensations().length, 1);
  await srv2.close();

  // 篡改隔离记录字节（修改 reason 而不更新 _len/_crc）并追加一条剥离 _fmt 的破坏封装记录，重启验证检出告警不静默
  const tamperedRecord = { ...qLines[0], reason: 'tampered_reason_value' };
  const strippedEnvelopeRecord = { ...qLines[0], fragmentSha256: sha256Hex('stripped-envelope') };
  delete strippedEnvelopeRecord._fmt;
  writeFileSync(
    corruptPath,
    `${JSON.stringify(tamperedRecord)}\n${JSON.stringify(strippedEnvelopeRecord)}\n`,
    'utf8'
  );

  const errorLogs = [];
  const origConsoleError = console.error;
  console.error = (...args) => errorLogs.push(args.map(String).join(' '));
  let srv3;
  try {
    srv3 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const healthTamper = await srv3.call('/api/health');
    assert.equal(healthTamper.data.healthy, false);
    assert.equal(healthTamper.data.audit.healthy, false);
    assert.equal(healthTamper.data.audit.compensation.healthy, false);
    assert.equal(healthTamper.data.audit.compensation.corruptRecordCount, 2);
    assert.equal(healthTamper.data.audit.compensation.parseErrorCount, 2);
    assert.ok(healthTamper.data.audit.compensation.lastCorruptError);
    assert.ok(
      healthTamper.data.audit.compensation.corruptEvidence.some(e => e.reason === 'quarantine_checksum_mismatch'),
      '篡改隔离记录校验和必须被检出为 quarantine_checksum_mismatch'
    );
    assert.ok(
      healthTamper.data.audit.compensation.corruptEvidence.some(e => e.reason === 'quarantine_invalid_integrity_envelope'),
      '破坏隔离封装字段必须被检出为 quarantine_invalid_integrity_envelope'
    );
    assert.ok(errorLogs.some(l => l.includes('隔离留证文件') && l.includes('quarantine_checksum_mismatch')));

    // 验证篡改告警未阻断正常补偿记录恢复
    const pending = srv3.server.auth.getPendingAuditCompensations();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].compensationId, cid0);
  } finally {
    console.error = origConsoleError;
    if (srv3) await srv3.close();
  }
});

// ============================================================================
// (c) 隔离文件损坏/解析异常/读取异常告警跨重启且不失真放大；完好记录仍恢复
// ============================================================================
test('PR19-R5 R5-N01 (c) 隔离文件损坏/截断/读取异常告警跨重启持续且不失真放大，完好隔离记录与正常补偿记录仍恢复', async t => {
  const dir = makeTempDir(t, 'xunwei-r5-c-corrupt-q-');
  const sqlitePath = join(dir, 'r5-c.sqlite');
  const auditLogPath = join(dir, 'r5-c-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const corruptPath = `${compPath}.corrupt.jsonl`;

  const users = [
    { id: 'usr-r5-c0', username: 'r5-c0', passwordHash: hashPassword('R5Corrupt0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

  // 先生成 1 条正常补偿记录 + 1 条完好 xunwei-comp-v2 隔离记录
  const srv1 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const c0 = (await srv1.call('/api/auth/login', { username: 'r5-c0', password: 'R5Corrupt0#2026' })).data;
  disableAuditLogs(srv1, 'trg_r5_c_down');
  const lo0 = await srv1.call('/api/auth/logout', {}, bearer(c0.token));
  assert.equal(lo0.data.auditCompensationPersisted, true);
  const cid0 = lo0.data.auditCompensationId;
  const cleanBytes = readFileSync(compPath);
  await srv1.close();

  const tailFrag = Buffer.from('{"recordType":"compensation","compensationId":"tail-r5-c"', 'utf8');
  const intactQHash = sha256Hex(tailFrag);
  writeFileSync(compPath, Buffer.concat([cleanBytes, tailFrag]));

  const srvIso = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  await srvIso.close();

  // 往 .corrupt.jsonl 追加：1 条无法解析 JSON 行 + 1 条无换行截断行
  const intactQContent = readFileSync(corruptPath, 'utf8');
  const unparseableLine = '{broken_quarantine_json_line\n';
  const truncatedNoNewline = '{"recordType":"corrupt_evidence","fragmentSha256":"cut-mid-line';
  writeFileSync(corruptPath, `${intactQContent}${unparseableLine}${truncatedNoNewline}`, 'utf8');

  // 重启 1：检出全部 3 条证据（1 条完好隔离 + 1 条无法解析 + 1 条截断），正常补偿记录仍恢复
  let hashesRestart1;
  {
    const srvR1 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const h1 = await srvR1.call('/api/health');
    assert.equal(h1.data.healthy, false);
    assert.equal(h1.data.audit.healthy, false);
    assert.equal(h1.data.audit.compensation.corruptRecordCount, 3);
    assert.equal(h1.data.audit.compensation.parseErrorCount, 3);
    assert.equal(h1.data.audit.compensation.isolatedTailCount, 1);
    assert.ok(h1.data.audit.compensation.lastCorruptError);

    const evs = h1.data.audit.compensation.corruptEvidence;
    assert.equal(evs.length, 3);
    assert.ok(evs.some(e => e.fragmentSha256 === intactQHash && e.isolated === true));
    assert.ok(evs.some(e => e.reason === 'quarantine_json_parse_error'));
    assert.ok(evs.some(e => e.reason === 'quarantine_incomplete_line_no_newline'));
    hashesRestart1 = evs.map(e => e.fragmentSha256).sort();

    // 完好正常补偿记录仍恢复
    const pending1 = srvR1.server.auth.getPendingAuditCompensations();
    assert.equal(pending1.length, 1);
    assert.equal(pending1[0].compensationId, cid0);

    // 多次人工 flush（反复触发 syncCompensationsFromDisk）不得放大计数
    srvR1.server.auth.flushAuditCompensations();
    srvR1.server.auth.flushAuditCompensations();
    const h1AfterRepeat = await srvR1.call('/api/health');
    assert.equal(h1AfterRepeat.data.audit.compensation.corruptRecordCount, 3);
    assert.equal(h1AfterRepeat.data.audit.compensation.parseErrorCount, 3);
    await srvR1.close();
  }

  // 重启 2 & 重启 3：告警仍在且计数、稳定标识完全一致，不失真放大；恢复 DB 后正常补偿恰好补录 1 次
  {
    const srvR2 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const h2 = await srvR2.call('/api/health');
    assert.equal(h2.data.audit.healthy, false);
    assert.equal(h2.data.audit.compensation.corruptRecordCount, 3);
    assert.equal(h2.data.audit.compensation.parseErrorCount, 3);
    assert.equal(h2.data.audit.compensation.isolatedTailCount, 1);
    assert.deepEqual(h2.data.audit.compensation.corruptEvidence.map(e => e.fragmentSha256).sort(), hashesRestart1);

    enableAuditLogs(srvR2, 'trg_r5_c_down');
    const flushRes = srvR2.server.auth.flushAuditCompensations();
    assert.equal(flushRes.flushed, 1);
    assert.equal(flushRes.remaining, 0);
    await srvR2.close();
  }

  {
    const srvR3 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const h3 = await srvR3.call('/api/health');
    assert.equal(h3.data.audit.healthy, false);
    assert.equal(h3.data.audit.compensation.corruptRecordCount, 3);
    assert.equal(h3.data.audit.compensation.parseErrorCount, 3);
    assert.deepEqual(h3.data.audit.compensation.corruptEvidence.map(e => e.fragmentSha256).sort(), hashesRestart1);
    assert.equal(srvR3.server.auth.getPendingAuditCompensations().length, 0);
    const cnt = srvR3.server.sqliteService.db.get('SELECT COUNT(*) AS cnt FROM audit_logs WHERE id = ?', [`comp:${cid0}`]).cnt;
    assert.equal(cnt, 1);
    await srvR3.close();
  }

  // 子场景 C2：隔离文件读取异常（EACCES）不静默跳过，健康维持告警且不放大计数，正常补偿记录照常加载
  {
    const compensationFsOps = {
      mkdirSync,
      openSync,
      writeSync,
      fsyncSync,
      ftruncateSync,
      closeSync,
      chmodSync,
      readFileSync(path, opts) {
        if (String(path) === corruptPath) {
          const err = new Error('EACCES: permission denied reading quarantine file');
          err.code = 'EACCES';
          throw err;
        }
        return readFileSync(path, opts);
      },
      existsSync,
    };

    const srvReadErr = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      compensationFsOps,
      env,
    });
    const hReadErr = await srvReadErr.call('/api/health');
    assert.equal(hReadErr.data.healthy, false);
    assert.equal(hReadErr.data.audit.healthy, false);
    assert.equal(hReadErr.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(hReadErr.data.audit.compensation.parseErrorCount, 1);
    assert.equal(hReadErr.data.audit.compensation.corruptEvidence[0].reason, 'quarantine_read_error');

    // 反复 flush 触发重载不放大计数
    srvReadErr.server.auth.flushAuditCompensations();
    srvReadErr.server.auth.flushAuditCompensations();
    const hReadErrRepeat = await srvReadErr.call('/api/health');
    assert.equal(hReadErrRepeat.data.audit.compensation.corruptRecordCount, 1);
    await srvReadErr.close();
  }
});

// ============================================================================
// (d) 正常记录恢复不受影响：无损坏场景写入、重启恢复、幂等补录行为不变
// ============================================================================
test('PR19-R5 R5-N01 (d) 正常补偿记录恢复与幂等补录不受影响：无损坏写入、重启恢复、同键重放不重复', async t => {
  const dir = makeTempDir(t, 'xunwei-r5-d-normal-');
  const sqlitePath = join(dir, 'r5-d.sqlite');
  const auditLogPath = join(dir, 'r5-d-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const corruptPath = `${compPath}.corrupt.jsonl`;

  const users = [
    { id: 'usr-r5-n0', username: 'r5-n0', passwordHash: hashPassword('R5Norm0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-r5-n1', username: 'r5-n1', passwordHash: hashPassword('R5Norm1#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

  const srv1 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const n0 = (await srv1.call('/api/auth/login', { username: 'r5-n0', password: 'R5Norm0#2026' })).data;
  const n1 = (await srv1.call('/api/auth/login', { username: 'r5-n1', password: 'R5Norm1#2026' })).data;
  disableAuditLogs(srv1, 'trg_r5_d_down');

  const lo0 = await srv1.call('/api/auth/logout', {}, bearer(n0.token));
  const lo1 = await srv1.call('/api/auth/logout', {}, bearer(n1.token));
  assert.equal(lo0.data.auditCompensationPersisted, true);
  assert.equal(lo1.data.auditCompensationPersisted, true);
  const cid0 = lo0.data.auditCompensationId;
  const cid1 = lo1.data.auditCompensationId;

  assert.equal(existsSync(corruptPath), false, '无损坏场景不应生成隔离留证文件');
  const h1 = await srv1.call('/api/health');
  assert.equal(h1.data.healthy, true);
  assert.equal(h1.data.audit.healthy, true);
  assert.equal(h1.data.audit.compensation.corruptRecordCount, 0);
  await srv1.close();

  // 重启恢复两条待补补偿，恢复 DB 后人工 flush 恰好补录 2 条，重复 flush 幂等零重复
  const srv2 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const pending = srv2.server.auth.getPendingAuditCompensations();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map(p => p.compensationId).sort(), [cid0, cid1].sort());

  enableAuditLogs(srv2, 'trg_r5_d_down');
  const flush1 = srv2.server.auth.flushAuditCompensations();
  assert.equal(flush1.flushed, 2);
  assert.equal(flush1.remaining, 0);
  assert.equal(flush1.persistFailed, 0);

  const countRows = srv => srv.server.sqliteService.db.get(
    'SELECT COUNT(*) AS cnt FROM audit_logs WHERE id IN (?, ?)',
    [`comp:${cid0}`, `comp:${cid1}`]
  ).cnt;
  assert.equal(countRows(srv2), 2);

  const flush2 = srv2.server.auth.flushAuditCompensations();
  assert.equal(flush2.flushed, 0);
  assert.equal(flush2.remaining, 0);
  assert.equal(countRows(srv2), 2);
  await srv2.close();

  // 再次重启，队列已清空、无重复补录、健康正常
  const srv3 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  assert.equal(srv3.server.auth.getPendingAuditCompensations().length, 0);
  assert.equal(srv3.server.auth.flushAuditCompensations().flushed, 0);
  assert.equal(countRows(srv3), 2);
  const h3 = await srv3.call('/api/health');
  assert.equal(h3.data.healthy, true);
  assert.equal(h3.data.audit.healthy, true);
  assert.equal(h3.data.audit.compensation.corruptRecordCount, 0);
  await srv3.close();
});

// ============================================================================
// (e) 旧格式隔离记录向后兼容：预置无 _fmt/_len/_crc 行，重启恢复证据与告警，新追加写新封装
// ============================================================================
test('PR19-R5 R5-N01 (e) 旧格式隔离记录兼容：预置无 _fmt/_len/_crc 的 corrupt_evidence 行重启恢复证据与告警，新追加写 xunwei-comp-v2', async t => {
  const dir = makeTempDir(t, 'xunwei-r5-e-legacy-');
  const sqlitePath = join(dir, 'r5-e.sqlite');
  const auditLogPath = join(dir, 'r5-e-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const corruptPath = `${compPath}.corrupt.jsonl`;

  const users = [
    { id: 'usr-r5-l0', username: 'r5-l0', passwordHash: hashPassword('R5Legacy0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(users) };

  const srvInit = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const l0 = (await srvInit.call('/api/auth/login', { username: 'r5-l0', password: 'R5Legacy0#2026' })).data;
  disableAuditLogs(srvInit, 'trg_r5_e_down');
  const lo0 = await srvInit.call('/api/auth/logout', {}, bearer(l0.token));
  assert.equal(lo0.data.auditCompensationPersisted, true);
  const cid0 = lo0.data.auditCompensationId;
  const cleanBytes = readFileSync(compPath);
  await srvInit.close();

  // 预置旧格式（无 _fmt/_len/_crc）隔离记录
  const legacyHash = sha256Hex('legacy-partial-fragment-v1');
  const legacyRecord = {
    recordType: 'corrupt_evidence',
    compensationId: 'corrupt:legacy-001',
    action: 'auth.audit.compensation.corrupt',
    ts: '2026-12-29T10:00:00.000Z',
    detectedAt: '2026-12-29T10:00:00.000Z',
    isolatedAt: '2026-12-29T10:00:01.000Z',
    reason: 'partial_write',
    byteOffset: 64,
    byteLength: 26,
    fragmentSha256: legacyHash,
    redactedPreview: '{"recordType":"compensation"',
  };
  writeFileSync(corruptPath, `${JSON.stringify(legacyRecord)}\n`, 'utf8');

  // 重启 1：旧格式记录不被判死，证据与健康告警完整恢复，正常补偿照常加载
  {
    const srvR1 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const h1 = await srvR1.call('/api/health');
    assert.equal(h1.data.healthy, false);
    assert.equal(h1.data.audit.healthy, false);
    assert.equal(h1.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(h1.data.audit.compensation.parseErrorCount, 1);
    assert.equal(h1.data.audit.compensation.isolatedTailCount, 1);
    assert.equal(h1.data.audit.compensation.corruptEvidence.length, 1);
    assert.equal(h1.data.audit.compensation.corruptEvidence[0].fragmentSha256, legacyHash);
    assert.equal(h1.data.audit.compensation.corruptEvidence[0].isolated, true);
    assert.equal(h1.data.audit.compensation.corruptEvidence[0].legacy, true);
    assert.ok(h1.data.audit.compensation.lastCorruptError);

    const pending = srvR1.server.auth.getPendingAuditCompensations();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].compensationId, cid0);
    await srvR1.close();
  }

  // 触发一次新的残缺尾部隔离 -> 新追加行一律写 xunwei-comp-v2 封装，旧行原样保留
  const newTail = Buffer.from('{"recordType":"compensation","compensationId":"new-tail-r5-e"', 'utf8');
  const newHash = sha256Hex(newTail);
  writeFileSync(compPath, Buffer.concat([cleanBytes, newTail]));

  const srvR2 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const allQLines = readFileSync(corruptPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(allQLines.length, 2);
  assert.equal(allQLines[0]._fmt, undefined, '历史旧格式行应保持原状不被破坏');
  assert.equal(allQLines[0].fragmentSha256, legacyHash);
  verifyFramedEnvelope(allQLines[1]);
  assert.equal(allQLines[1].fragmentSha256, newHash);

  const h2 = await srvR2.call('/api/health');
  assert.equal(h2.data.audit.compensation.corruptRecordCount, 2);
  assert.equal(h2.data.audit.compensation.isolatedTailCount, 2);
  assert.ok(h2.data.audit.compensation.corruptEvidence.some(e => e.fragmentSha256 === legacyHash && e.legacy === true));
  assert.ok(h2.data.audit.compensation.corruptEvidence.some(e => e.fragmentSha256 === newHash && e.legacy === false));
  await srvR2.close();

  // 再次重启：新旧两类隔离证据均稳定恢复且不重复放大
  const srvR3 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  const h3 = await srvR3.call('/api/health');
  assert.equal(h3.data.audit.compensation.corruptRecordCount, 2);
  assert.equal(h3.data.audit.compensation.isolatedTailCount, 2);
  await srvR3.close();
});
