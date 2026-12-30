import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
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
import {
  hashPassword,
  sha256Hex,
} from '../server/auth.mjs';
import {
  deriveStorageStatePath,
  readStorageManifest,
} from '../server/db/index.mjs';

function makeTempDir(t, prefix = 'xunwei-pr19-r4-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t, {
  initial = '2026-12-30T05:00:00.000Z',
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

function readOrgMeta(srv) {
  const row = srv.server.sqliteService.db.get("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'");
  return JSON.parse(row.metadata_json);
}

// ============================================================================
// 1. P1-03-R4: 批量配置撤销纳入统一永久撤销守卫与异常保障
// ============================================================================
test('PR19-R4 P1-03-R4 批量配置变更存储异常注入：历史会话持续失效、配置恢复不复活、异常解除后撤销落库且健康恢复', async t => {
  // 场景 A：批量配置变更写入事务故障（真实 SQLite BEFORE UPDATE ON sessions 触发器异常）
  {
    const dir = makeTempDir(t, 'xunwei-p1-03-r4-batch-tx-');
    const sqlitePath = join(dir, 'batch-tx.sqlite');
    const auditLogPath = join(dir, 'batch-tx-audit.log');
    const manifestPath = deriveStorageStatePath(sqlitePath);

    const srv = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const db = srv.server.sqliteService.db;

    // 签发两条不同兼容演示会话（总部演示 + 门店演示）
    const hqLogin = await srv.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(hqLogin.status, 200);
    const storeLogin = await srv.call('/api/auth/store/login', {
      storeId: 'longxu',
      username: DEMO_CREDENTIALS.stores.longxu.user,
      password: DEMO_CREDENTIALS.stores.longxu.pass,
    });
    assert.equal(storeLogin.status, 200);

    const tokHq = hqLogin.data.token;
    const tokStore = storeLogin.data.token;
    const digHq = sha256Hex(tokHq);
    const digStore = sha256Hex(tokStore);
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokHq))).status, 200);
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokStore))).status, 200);
    const countBefore = readOrgMeta(srv).businessWriteCount || 0;

    // 真实存储异常注入：阻断 sessions 表批量撤销事务更新
    db.exec(`
      CREATE TRIGGER trg_r4_batch_compat_revoke_fault
      BEFORE UPDATE ON sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated_r4_batch_revoke_storage_fault_password=BatchLeak#404');
      END;
    `);

    const errorLogs = [];
    const origConsoleError = console.error;
    console.error = (...args) => {
      errorLogs.push(args.map(String).join(' '));
    };

    try {
      // 1) 触发批量配置变更（关闭 DEMO_MODE）-> 走统一待撤销守卫，事务失败不丢守卫、不静默
      const reloadOff = srv.server.auth.reloadCompatConfig({ DEMO_MODE: '0' });
      assert.equal(reloadOff.demoMode, false);
      assert.equal(reloadOff.revokedCompatSessions, 0, '存储事务失败时不得误报撤销已落库');
      assert.equal(reloadOff.pendingCompatRevocations, 2, '两条兼容会话必须全部进入统一待撤销守卫');
      assert.equal(reloadOff.failedCompatRevocations, 2);
      assert.equal(reloadOff.healthy, false);

      // 确认故障真落地：DB 中两条会话尚未置为 revoked
      assert.equal(db.get('SELECT status FROM sessions WHERE token_digest = ?', [digHq]).status, 'active');
      assert.equal(db.get('SELECT status FROM sessions WHERE token_digest = ?', [digStore]).status, 'active');

      // 两条历史会话持续失效（401）
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokHq))).status, 401, '批量撤销事务故障后历史总部演示会话必须持续失效');
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokStore))).status, 401, '批量撤销事务故障后历史门店演示会话必须持续失效');

      // 健康告警、审计告警、错误日志全部可观测且脱敏
      const healthFault = await srv.call('/api/health');
      assert.equal(healthFault.data.healthy, false);
      assert.equal(healthFault.data.security.healthy, false);
      assert.equal(healthFault.data.security.compatRevocation.healthy, false);
      assert.equal(healthFault.data.security.compatRevocation.pendingCount, 2);
      assert.ok(healthFault.data.security.compatRevocation.failCount >= 2);
      assert.ok(healthFault.data.security.compatRevocation.consecutiveFailures >= 2);
      assert.doesNotMatch(String(healthFault.data.security.compatRevocation.lastError || ''), /BatchLeak#404/);

      assert.ok(errorLogs.some(line => line.includes('兼容会话永久撤销持久化失败')));
      const auditEntries = readFileSync(auditLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const batchFailAudits = auditEntries.filter(e => e.action === 'auth.session.compat_revoke.failed' && e.detail?.scope === 'batch_sweep');
      assert.ok(batchFailAudits.length >= 2, '批量撤销持久化故障必须记录 batch_sweep 审计告警');
      assert.doesNotMatch(JSON.stringify(batchFailAudits), /BatchLeak#404/);
      assert.doesNotMatch(JSON.stringify(batchFailAudits), new RegExp(tokHq));
      assert.doesNotMatch(JSON.stringify(batchFailAudits), new RegExp(tokStore));

      // 2) 存储异常仍未解除时恢复配置（DEMO_MODE=1）-> 历史会话绝不复活，健康告警继续保留
      const reloadRestoreWhileFault = srv.server.auth.reloadCompatConfig({ ...TEST_DEMO_ENV, DEMO_MODE: '1' });
      assert.equal(reloadRestoreWhileFault.demoMode, true);
      assert.equal(reloadRestoreWhileFault.pendingCompatRevocations, 2);
      assert.equal(reloadRestoreWhileFault.healthy, false);

      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokHq))).status, 401, '配置恢复后被判定必须撤销的历史总部会话不得复活');
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokStore))).status, 401, '配置恢复后被判定必须撤销的历史门店会话不得复活');
      assert.equal((await srv.call('/api/health')).data.security.healthy, false, '持久化成功前不得解除健康告警');

      // 3) 解除存储异常 -> 重新执行配置重载/刷新后，两条撤销成功落库、指纹一致、健康恢复
      db.exec('DROP TRIGGER trg_r4_batch_compat_revoke_fault;');
      const reloadAfterHeal = srv.server.auth.reloadCompatConfig({ ...TEST_DEMO_ENV, DEMO_MODE: '1' });
      assert.equal(reloadAfterHeal.revokedCompatSessions, 2, '存储异常解除后两条待撤销会话应全部落库');
      assert.equal(reloadAfterHeal.pendingCompatRevocations, 0);
      assert.equal(reloadAfterHeal.failedCompatRevocations, 0);
      assert.equal(reloadAfterHeal.healthy, true);

      for (const digest of [digHq, digStore]) {
        const row = db.get('SELECT status, revoke_reason, revoked_at FROM sessions WHERE token_digest = ?', [digest]);
        assert.equal(row.status, 'revoked');
        assert.equal(row.revoke_reason, 'compat_demo_disabled');
        assert.ok(row.revoked_at);
      }

      const metaAfter = readOrgMeta(srv);
      assert.equal(metaAfter.businessWriteCount, countBefore + 2);
      assert.equal(metaAfter.lastBusinessWriteAction, 'auth.session.compat_revoke');
      assert.equal(readStorageManifest(manifestPath).businessWriteCount, metaAfter.businessWriteCount);
      assert.equal(readStorageManifest(manifestPath).lastBusinessWriteId, metaAfter.lastBusinessWriteId);

      const healthRecovered = await srv.call('/api/health');
      assert.equal(healthRecovered.data.healthy, true);
      assert.equal(healthRecovered.data.security.healthy, true);
      assert.equal(healthRecovered.data.security.compatRevocation.healthy, true);
      assert.equal(healthRecovered.data.security.compatRevocation.pendingCount, 0);
      assert.equal(healthRecovered.data.security.compatRevocation.pendingSweepCount, 0);
      assert.equal(healthRecovered.data.security.compatRevocation.consecutiveFailures, 0);
      assert.ok(healthRecovered.data.security.compatRevocation.lastSuccessAt);

      // 两条历史会话依然 401
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokHq))).status, 401);
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(tokStore))).status, 401);
    } finally {
      console.error = origConsoleError;
    }
    await srv.close();

    // 4) 重启全新 SQLite 实例（DEMO_MODE=1）-> 旧会话永久失效，重新登录可签发新会话
    const srvRestart = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    assert.equal((await srvRestart.call('/api/auth/me', undefined, bearer(tokHq))).status, 401);
    assert.equal((await srvRestart.call('/api/auth/me', undefined, bearer(tokStore))).status, 401);
    const relogin = await srvRestart.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(relogin.status, 200);
    assert.notEqual(relogin.data.token, tokHq);
    assert.equal((await srvRestart.call('/api/auth/me', undefined, bearer(relogin.data.token))).status, 200);
    await srvRestart.close();
  }

  // 场景 B：批量配置清扫读库阶段异常（注入 sessions 扫描 SQLITE_BUSY）-> 待补扫策略快照守卫防复活 -> 恢复后落库且健康恢复
  {
    const dir = makeTempDir(t, 'xunwei-p1-03-r4-batch-scan-');
    const sqlitePath = join(dir, 'batch-scan.sqlite');
    const auditLogPath = join(dir, 'batch-scan-audit.log');

    const srv = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const db = srv.server.sqliteService.db;
    const hqLogin = await srv.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(hqLogin.status, 200);
    const oldToken = hqLogin.data.token;
    const oldDigest = sha256Hex(oldToken);

    // 真实拦截底层 db.all 模拟批量清扫扫描 sessions 表时遭遇 SQLITE_BUSY
    let failSessionScan = true;
    const origAll = db.all.bind(db);
    db.all = (sql, params) => {
      if (failSessionScan && String(sql).includes('FROM sessions')) {
        const err = new Error('SQLITE_BUSY: database is locked during batch compat sweep');
        err.code = 'SQLITE_BUSY';
        throw err;
      }
      return origAll(sql, params);
    };

    try {
      const offRes = srv.server.auth.reloadCompatConfig({ DEMO_MODE: '0' });
      assert.equal(offRes.pendingCompatSweeps, 1, '扫描读库失败必须保留待补扫策略快照');
      assert.equal(offRes.healthy, false);

      const healthScanFault = await srv.call('/api/health');
      assert.equal(healthScanFault.data.healthy, false);
      assert.equal(healthScanFault.data.security.compatRevocation.pendingSweepCount, 1);

      // 在扫描故障仍存在时恢复配置（DEMO_MODE=1）-> 待补扫策略快照拦截历史会话，禁止复活！
      srv.server.auth.reloadCompatConfig({ ...TEST_DEMO_ENV, DEMO_MODE: '1' });
      const meDuringScanFault = await srv.call('/api/auth/me', undefined, bearer(oldToken));
      assert.equal(meDuringScanFault.status, 401, '待补扫快照生效期间即使恢复配置也不得令历史会话复活');
      assert.equal((await srv.call('/api/health')).data.security.healthy, false);

      // 解除扫描故障 -> 刷新后待补扫完成、历史会话落库撤销、健康恢复
      failSessionScan = false;
      const flushed = srv.server.auth.flushPendingCompatRevocations();
      assert.equal(flushed.pendingSweeps, 0);
      assert.equal(flushed.remaining, 0);
      assert.equal(
        db.get('SELECT status, revoke_reason FROM sessions WHERE token_digest = ?', [oldDigest]).status,
        'revoked'
      );
      assert.equal((await srv.call('/api/health')).data.security.healthy, true);
      assert.equal((await srv.call('/api/auth/me', undefined, bearer(oldToken))).status, 401);
    } finally {
      db.all = origAll;
    }
    await srv.close();
  }
});

// ============================================================================
// 2. R4-N01: 补偿文件部分写入异常恢复、完整性校验、尾部隔离留证与跨重启重复 flush
// ============================================================================
test('PR19-R4 R4-N01 补偿文件部分写入异常注入：不完整尾部隔离留证、后续完整记录独立加载、不可解析记录不误报持久化、重启与重复 flush 不丢不重', async t => {
  // 场景 A：真实部分写入（writeSync 写一半字节到真实 fd 后抛 EIO）-> 后续记录自动隔离残缺尾部并独立完整落盘 -> 重启 + 重复 flush
  {
    const dir = makeTempDir(t, 'xunwei-r4-n01-partial-');
    const sqlitePath = join(dir, 'r4-n01.sqlite');
    const auditLogPath = join(dir, 'r4-n01-audit.log');
    const compPath = `${auditLogPath}.compensation.jsonl`;
    const corruptPath = `${compPath}.corrupt.jsonl`;

    const personalUsers = [
      { id: 'usr-r4-s0', username: 'r4-staff-0', passwordHash: hashPassword('R4Staff0#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
      { id: 'usr-r4-s1', username: 'r4-staff-1', passwordHash: hashPassword('R4Staff1#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
      { id: 'usr-r4-s2', username: 'r4-staff-2', passwordHash: hashPassword('R4Staff2#2026'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
    ];
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

    // 真实故障注入器：在指定写操作时先向真实 OS fd 写入一半字节（不含结尾 \n），第二段抛出 EIO
    let partialWriteArm = false;
    let partialWriteStage = 0;
    let partialBytesActuallyWritten = 0;
    const compensationFsOps = {
      mkdirSync,
      openSync,
      writeSync(fd, buf, offset, length, position) {
        if (partialWriteArm) {
          if (partialWriteStage === 0) {
            partialWriteStage = 1;
            const half = Math.max(16, Math.floor(length / 2));
            const n = writeSync(fd, buf, offset, half, position);
            partialBytesActuallyWritten = n;
            return n;
          }
          partialWriteArm = false;
          partialWriteStage = 0;
          const err = new Error('simulated EIO mid-record partial write');
          err.code = 'EIO';
          throw err;
        }
        return writeSync(fd, buf, offset, length, position);
      },
      fsyncSync,
      ftruncateSync,
      closeSync,
      chmodSync,
      readFileSync,
      existsSync,
    };

    const srv1 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      compensationFsOps,
      env,
    });
    const db1 = srv1.server.sqliteService.db;

    const s0 = (await srv1.call('/api/auth/login', { username: 'r4-staff-0', password: 'R4Staff0#2026' })).data;
    const s1 = (await srv1.call('/api/auth/login', { username: 'r4-staff-1', password: 'R4Staff1#2026' })).data;
    const s2 = (await srv1.call('/api/auth/login', { username: 'r4-staff-2', password: 'R4Staff2#2026' })).data;

    // 注入 SQLite audit_logs 写入故障，使登出走审计补偿路径
    db1.exec(`
      CREATE TRIGGER trg_r4_n01_audit_down
      BEFORE INSERT ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, '审计库写入故障_password=NeverLeak#R4');
      END;
    `);

    const errorLogs = [];
    const origConsoleError = console.error;
    console.error = (...args) => {
      errorLogs.push(args.map(String).join(' '));
    };

    let cid0;
    let cid1;
    let cid2;
    try {
      // 1) 先写入 1 条正常完整补偿记录 C0
      const lo0 = await srv1.call('/api/auth/logout', {}, bearer(s0.token));
      assert.equal(lo0.status, 200);
      assert.equal(lo0.data.revoked, true);
      assert.equal(lo0.data.auditCompensationPersisted, true);
      cid0 = lo0.data.auditCompensationId;
      const sizeAfterC0 = readFileSync(compPath).length;
      assert.ok(sizeAfterC0 > 0);

      // 2) 注入真实部分写入异常 -> C1 写一半字节到磁盘后抛出 EIO
      partialWriteArm = true;
      partialWriteStage = 0;
      const lo1 = await srv1.call('/api/auth/logout', {}, bearer(s1.token));
      assert.equal(lo1.status, 200);
      assert.equal(lo1.data.revoked, true, '部分写入异常不得阻断会话撤销');
      assert.equal(lo1.data.auditRecorded, false);
      assert.equal(lo1.data.auditCompensationPersisted, false, '部分写入失败绝不可误报持久化成功');
      cid1 = lo1.data.auditCompensationId;

      // 校验真实磁盘文件确实包含半截无换行的损坏尾部
      const rawAfterPartial = readFileSync(compPath);
      assert.equal(rawAfterPartial.length, sizeAfterC0 + partialBytesActuallyWritten, '真实部分写入字节必须落在磁盘文件尾部');
      assert.notEqual(rawAfterPartial[rawAfterPartial.length - 1], 0x0a, '半截尾部不得包含完整换行符');

      // 校验健康告警 + 审计留证 + 控制台告警
      const healthPartial = await srv1.call('/api/health');
      assert.equal(healthPartial.data.healthy, false);
      assert.equal(healthPartial.data.audit.healthy, false);
      assert.equal(healthPartial.data.audit.corruptCompensationCount, 1);
      assert.equal(healthPartial.data.audit.unpersistedCompensationCount, 1);
      assert.equal(healthPartial.data.audit.compensation.healthy, false);
      assert.equal(healthPartial.data.audit.compensation.corruptRecordCount, 1);
      assert.equal(healthPartial.data.audit.compensation.parseErrorCount, 1);
      assert.equal(healthPartial.data.audit.compensation.corruptEvidence.length, 1);
      assert.equal(healthPartial.data.audit.compensation.corruptEvidence[0].reason, 'partial_write');
      assert.equal(healthPartial.data.audit.compensation.corruptEvidence[0].byteLength, partialBytesActuallyWritten);
      assert.ok(errorLogs.some(l => l.includes('检测到审计补偿文件不完整/损坏记录')));

      // 3) I/O 恢复后写入后续完整记录 C2 -> 自动隔离修复残缺尾部并留证至 .corrupt.jsonl，C2 独立完整落盘
      const lo2 = await srv1.call('/api/auth/logout', {}, bearer(s2.token));
      assert.equal(lo2.status, 200);
      assert.equal(lo2.data.auditCompensationPersisted, true, '尾部隔离修复后后续完整记录应成功落盘');
      cid2 = lo2.data.auditCompensationId;

      // 校验隔离留证文件存在且保留损坏片段指纹与脱敏预览（未静默丢弃、未无痕覆盖）
      assert.equal(existsSync(corruptPath), true, '不完整尾部必须先写入隔离留证文件');
      const quarantinedLines = readFileSync(corruptPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(quarantinedLines.length, 1);
      assert.equal(quarantinedLines[0].recordType, 'corrupt_evidence');
      assert.equal(quarantinedLines[0].byteOffset, sizeAfterC0);
      assert.equal(quarantinedLines[0].byteLength, partialBytesActuallyWritten);
      assert.ok(quarantinedLines[0].fragmentSha256);
      assert.doesNotMatch(JSON.stringify(quarantinedLines[0]), /NeverLeak#R4/);

      // 校验审计日志同时记录检测与隔离两阶段证据
      const auditEvents = readFileSync(auditLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const corruptAudits = auditEvents.filter(e => e.action === 'auth.audit.compensation.corrupt');
      assert.ok(corruptAudits.some(e => e.detail?.stage === 'detected' && e.detail?.reason === 'partial_write'));
      assert.ok(corruptAudits.some(e => e.detail?.stage === 'isolated' && e.detail?.isolated === true));

      // 校验活跃补偿文件每行均独立可解析且携带完整性校验字段（C0 + C2 均完好）
      const activeLinesAfterC2 = readFileSync(compPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(activeLinesAfterC2.length, 2, '残缺尾部隔离后活跃文件应恰好保留完整 C0 与完整 C2');
      assert.equal(activeLinesAfterC2[0].compensationId, cid0);
      assert.equal(activeLinesAfterC2[1].compensationId, cid2);
      for (const rec of activeLinesAfterC2) {
        assert.equal(rec._fmt, 'xunwei-comp-v2');
        assert.ok(Number.isSafeInteger(rec._len) && rec._len > 0);
        assert.equal(typeof rec._crc, 'string');
        assert.equal(rec._crc.length, 64);
      }

      // 即使 C2 成功写入，损坏记录告警与 C1 未持久化欠账告警仍必须保持可见
      const healthAfterC2 = await srv1.call('/api/health');
      assert.equal(healthAfterC2.data.audit.healthy, false);
      assert.equal(healthAfterC2.data.audit.compensation.corruptRecordCount, 1);
      assert.equal(healthAfterC2.data.audit.compensation.isolatedTailCount, 1);
      assert.equal(healthAfterC2.data.audit.compensation.unpersistedPendingCount, 1);
      assert.equal(healthAfterC2.data.audit.compensation.quarantinePath, corruptPath);

      // 4) SQLite 仍故障时人工 flush 先将内存中未落盘的 C1 完整补落盘到干净尾部
      const flushPersistC1 = srv1.server.auth.flushAuditCompensations();
      assert.equal(flushPersistC1.flushed, 0);
      assert.equal(flushPersistC1.persistedPending, 1, 'C1 应通过人工 flush 安全补落盘');
      assert.equal(flushPersistC1.unpersistedCount, 0);
      assert.equal(readFileSync(compPath, 'utf8').trim().split('\n').length, 3);
    } finally {
      console.error = origConsoleError;
    }
    await srv1.close();

    // 5) 模拟进程重启（全新实例重新加载补偿文件与隔离留证文件）-> 三条有效记录全部恢复，损坏证据与告警持续保留
    const srv2 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const loadedPending = srv2.server.auth.getPendingAuditCompensations();
    assert.equal(loadedPending.length, 3, '重启后 C0、C1、C2 三条有效补偿记录必须全部完整加载');
    assert.ok(loadedPending.some(c => c.compensationId === cid0));
    assert.ok(loadedPending.some(c => c.compensationId === cid1));
    assert.ok(loadedPending.some(c => c.compensationId === cid2));

    const healthRestart = await srv2.call('/api/health');
    assert.equal(healthRestart.data.audit.healthy, false, '重启后损坏记录告警与审计证据不得静默消失');
    assert.equal(healthRestart.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(healthRestart.data.audit.compensation.isolatedTailCount, 1);
    assert.equal(healthRestart.data.audit.compensation.quarantinePath, corruptPath);

    // 恢复 SQLite audit_logs，首次 flush 恰好补录 3 条，重复 flush 幂等零重复
    srv2.server.sqliteService.db.exec('DROP TRIGGER trg_r4_n01_audit_down;');
    const flush1 = srv2.server.auth.flushAuditCompensations();
    assert.equal(flush1.flushed, 3);
    assert.equal(flush1.remaining, 0);
    assert.equal(flush1.persistFailed, 0);

    const countRows = srv => srv.server.sqliteService.db.get(
      'SELECT COUNT(*) AS cnt FROM audit_logs WHERE id IN (?, ?, ?)',
      [`comp:${cid0}`, `comp:${cid1}`, `comp:${cid2}`]
    ).cnt;
    assert.equal(countRows(srv2), 3, '三条有效补偿必须恰好各补录一条 audit_logs');

    const flushRepeat = srv2.server.auth.flushAuditCompensations();
    assert.equal(flushRepeat.flushed, 0);
    assert.equal(flushRepeat.remaining, 0);
    assert.equal(countRows(srv2), 3, '重复 flush 严禁重复补录');
    await srv2.close();

    // 再次重启全新实例 -> 不丢有效记录、不重复加载、不重复补录，且损坏记录告警与证据仍保留
    const srv3 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    assert.equal(srv3.server.auth.getPendingAuditCompensations().length, 0);
    assert.equal(srv3.server.auth.flushAuditCompensations().flushed, 0);
    assert.equal(countRows(srv3), 3);
    const healthSrv3 = await srv3.call('/api/health');
    assert.equal(healthSrv3.data.audit.compensation.corruptRecordCount, 1);
    assert.equal(healthSrv3.data.audit.compensation.corruptEvidence.length, 1);
    await srv3.close();
  }

  // 场景 B：不可解析/落盘位翻转损坏记录不得误报持久化成功 + 篡改校验和行在重启加载时被拒绝且不阻断后续完整记录
  {
    const dir = makeTempDir(t, 'xunwei-r4-n01-corrupt-verify-');
    const sqlitePath = join(dir, 'r4-n01-verify.sqlite');
    const auditLogPath = join(dir, 'r4-n01-verify-audit.log');
    const compPath = `${auditLogPath}.compensation.jsonl`;
    const personalUsers = [
      { id: 'usr-r4-v1', username: 'r4-verify-1', passwordHash: hashPassword('R4Verify1#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
      { id: 'usr-r4-v2', username: 'r4-verify-2', passwordHash: hashPassword('R4Verify2#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
    ];
    const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

    // 注入一次「落盘字节静默损坏」（返回满长度但实际写入被破坏的不可解析字节），验证回读校验拒绝误报 persisted=true
    let corruptNextWriteBytes = true;
    const compensationFsOps = {
      mkdirSync,
      openSync,
      writeSync(fd, buf, offset, length, position) {
        if (corruptNextWriteBytes) {
          corruptNextWriteBytes = false;
          const mangled = Buffer.from(buf.subarray(offset, offset + length));
          // 将中间 JSON 字节破坏为不可解析内容，但保留长度与末尾换行
          for (let i = 10; i < Math.min(40, mangled.length - 1); i += 1) {
            mangled[i] = 0x7b; // '{'
          }
          writeSync(fd, mangled, 0, mangled.length, position);
          return length;
        }
        return writeSync(fd, buf, offset, length, position);
      },
      fsyncSync,
      ftruncateSync,
      closeSync,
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
    const v1 = (await srv.call('/api/auth/login', { username: 'r4-verify-1', password: 'R4Verify1#2026' })).data;
    const v2 = (await srv.call('/api/auth/login', { username: 'r4-verify-2', password: 'R4Verify2#2026' })).data;

    srv.server.sqliteService.db.exec(`
      CREATE TRIGGER trg_r4_verify_audit_down
      BEFORE INSERT ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_db_down_verify');
      END;
    `);

    const loCorrupt = await srv.call('/api/auth/logout', {}, bearer(v1.token));
    assert.equal(loCorrupt.status, 200);
    assert.equal(loCorrupt.data.auditCompensationPersisted, false, '落盘后不可解析记录绝不得误报持久化成功');

    const loValid = await srv.call('/api/auth/logout', {}, bearer(v2.token));
    assert.equal(loValid.status, 200);
    assert.equal(loValid.data.auditCompensationPersisted, true, '隔离损坏尾部后后续完整记录应成功落盘并校验通过');
    const cidValid = loValid.data.auditCompensationId;
    await srv.close();

    // 在补偿文件中间插入一条合法 JSON 但校验和被篡改的记录，并保留完整记录在后 -> 重启后篡改行被拒且留证、有效记录照常恢复
    const existingRaw = readFileSync(compPath, 'utf8');
    const validObj = JSON.parse(existingRaw.trim().split('\n')[0]);
    const tampered = { ...validObj, compensationId: 'tampered-comp-id', action: 'auth.tampered' };
    writeFileSync(compPath, `${JSON.stringify(tampered)}\n${existingRaw}`, 'utf8');

    const srvReload = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      compensationLogPath: compPath,
      env,
    });
    const reloaded = srvReload.server.auth.getPendingAuditCompensations();
    assert.equal(reloaded.length, 1, '校验和不匹配的篡改记录必须被拒绝加载，后续完整记录应独立恢复');
    assert.equal(reloaded[0].compensationId, cidValid);
    const healthReload = await srvReload.call('/api/health');
    assert.equal(healthReload.data.audit.healthy, false);
    assert.ok(healthReload.data.audit.compensation.corruptEvidence.some(e => e.reason === 'checksum_mismatch'));
    await srvReload.close();
  }
});
