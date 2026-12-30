import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import {
  hashPassword,
  sha256Hex,
} from '../server/auth.mjs';
import { withTransaction } from '../server/db/transaction.mjs';
import { runSqliteBackup } from '../server/db/backup.mjs';
import {
  deriveStorageStatePath,
  readStorageManifest,
} from '../server/db/index.mjs';

function makeTempDir(t, prefix = 'xunwei-pr19-r3-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t, {
  initial = '2026-12-30T04:00:00.000Z',
  env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  storageBackend = 'sqlite',
  sqlitePath = undefined,
  db = null,
  auditLogPath = undefined,
  compensationLogPath = undefined,
  compensationFsOps = undefined,
  wechatFetch = undefined,
  allowWechatMockForTest = false,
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
    wechatFetch,
    allowWechatMockForTest,
    now: () => clock,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => {
    if (server.listening) server.close(() => resolveClose());
    else resolveClose();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const setTime = iso => { clock = new Date(iso); };
  const advanceMs = ms => { clock = new Date(clock.getTime() + ms); };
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
  return { server, origin, setTime, advanceMs, call, close };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function readOrgMeta(srv) {
  const row = srv.server.sqliteService.db.get("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'");
  return JSON.parse(row.metadata_json);
}

// ============================================================================
// 1. P1-03-R3(A): 外层事务失败注入（wechat-auth bind-staff 实链路 + 通用外层事务回滚/提交/嵌套保存点回滚）
// ============================================================================
test('PR19-R3 P1-03-R3 外层事务失败注入：wechat bind-staff 与通用事务回滚下永久撤销不丢失、安全指纹一致、历史会话永不恢复', async t => {
  // 场景 A：真实 HTTP 链路 /api/auth/wechat/bind-staff 异步 code2Session 期间关闭 DEMO_MODE，
  // 事务内 auth.verifyActiveSession(..., tx) 触发永久撤销，随后 assertLiveStaffState 抛出 401 回滚外层事务
  {
    const dir = makeTempDir(t, 'xunwei-p1-03-r3-wechat-tx-');
    const sqlitePath = join(dir, 'wechat-tx.sqlite');
    const auditLogPath = join(dir, 'wechat-tx-audit.log');
    const backupDir = join(dir, 'backups');
    const manifestPath = deriveStorageStatePath(sqlitePath);

    const mutableEnv = {
      ...TEST_DEMO_ENV, DEMO_MODE: '1',
      WECHAT_APPID: 'wx_r3_test_app',
      WECHAT_APPSECRET: 'wx_r3_test_secret_never_leak',
    };

    let flipDemoOffDuringUpstream = false;
    const wechatFetch = async () => {
      if (flipDemoOffDuringUpstream) {
        mutableEnv.DEMO_MODE = '0';
      }
      return {
        ok: true,
        async json() {
          return { openid: 'wx_r3_staff_openid_001', session_key: 'sk_r3_secret_001' };
        },
      };
    };

    const srv1 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: mutableEnv,
      wechatFetch,
    });

    const loginRes = await srv1.call('/api/auth/hq/login', {
      username: DEMO_CREDENTIALS.hq.user,
      password: DEMO_CREDENTIALS.hq.pass,
    });
    assert.equal(loginRes.status, 200);
    const oldToken = loginRes.data.token;
    const oldDigest = sha256Hex(oldToken);

    const invRes = await srv1.call('/api/hq/wechat/invites', {
      targetUserId: loginRes.data.userId,
      expiresInSeconds: 300,
    }, bearer(oldToken));
    assert.equal(invRes.status, 201);
    const inviteToken = invRes.data.inviteToken;

    const metaBefore = readOrgMeta(srv1);
    const countBefore = metaBefore.businessWriteCount || 0;

    // 拍取撤销前备份，用于后续验证安全状态指纹防回退闸门
    await srv1.close();
    const snapBeforeRevoke = runSqliteBackup({
      source: sqlitePath,
      backupDir,
      now: new Date('2026-12-30T04:05:00.000Z'),
    });
    assert.equal(snapBeforeRevoke.ok, true);

    const srv2 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: mutableEnv,
      wechatFetch,
    });

    // 注入：在 bind-staff 上游 code2Session 等待期间关闭 DEMO_MODE，使事务内 verifyActiveSession 命中永久撤销并引发外层回滚
    flipDemoOffDuringUpstream = true;
    const bindRes = await srv2.call('/api/auth/wechat/bind-staff', {
      inviteToken,
      code: 'wx_code_r3_tx_rollback',
    }, bearer(oldToken));
    assert.equal(bindRes.status, 401, '会话永久撤销后 bind-staff 必须返回 401 SESSION_REVOKED');
    assert.equal(bindRes.data.code, 'SESSION_REVOKED');

    // 验证外层业务事务确实已回滚：邀请未被错误消耗、未写入外部微信身份
    const inviteRow = srv2.server.sqliteService.db.get(
      'SELECT status FROM user_invites WHERE token_digest = ?',
      [sha256Hex(inviteToken)]
    );
    assert.equal(inviteRow.status, 'active', '外层 bind-staff 事务回滚后邀请必须仍为 active');
    const identCount = srv2.server.sqliteService.db.get('SELECT COUNT(*) AS cnt FROM user_identities').cnt;
    assert.equal(identCount, 0, '外层 bind-staff 事务回滚后不得残留外部身份绑定');

    // 核心验证：永久撤销已通过独立事务持久化，且安全状态指纹与 storage-state.json 完全一致
    const sessRow = srv2.server.sqliteService.db.get(
      'SELECT status, revoke_reason, revoked_at FROM sessions WHERE token_digest = ?',
      [oldDigest]
    );
    assert.equal(sessRow.status, 'revoked', '外层事务回滚后历史兼容会话仍必须持久化为 revoked');
    assert.equal(sessRow.revoke_reason, 'compat_demo_disabled');
    assert.ok(sessRow.revoked_at);

    const metaAfter = readOrgMeta(srv2);
    assert.equal(metaAfter.businessWriteCount, countBefore + 1, '独立持久化撤销必须推进安全状态计数');
    assert.equal(metaAfter.lastBusinessWriteAction, 'auth.session.compat_revoke');
    assert.ok(metaAfter.lastBusinessWriteId);
    const manifestAfter = readStorageManifest(manifestPath);
    assert.equal(manifestAfter.businessWriteCount, metaAfter.businessWriteCount, 'storage-state.json 计数必须与数据库一致');
    assert.equal(manifestAfter.lastBusinessWriteId, metaAfter.lastBusinessWriteId, 'storage-state.json 指纹必须与数据库一致');

    const healthAfter = await srv2.call('/api/health');
    assert.equal(healthAfter.data.healthy, true);
    assert.equal(healthAfter.data.security.healthy, true);
    assert.equal(healthAfter.data.security.compatRevocation.pendingCount, 0);
    await srv2.close();

    // 静默用撤销前旧副本覆盖 DB -> 必须被恢复保护指纹闸门拦截
    const liveCopy = join(dir, 'live-after-compat-revoke.sqlite');
    copyFileSync(sqlitePath, liveCopy);
    copyFileSync(snapBeforeRevoke.backupPath, sqlitePath);
    assert.throws(
      () => createDemoServer({ storageBackend: 'sqlite', sqlitePath, auditLogPath, env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' } }),
      err => err.code === 'ERR_SQLITE_STATE_REGRESSION',
      '兼容会话独立撤销登记指纹后，旧副本静默替换必须被 ERR_SQLITE_STATE_REGRESSION 拦截'
    );
    copyFileSync(liveCopy, sqlitePath);

    // 恢复 DEMO_MODE=1 并重启全新实例 -> 历史会话永不恢复
    const srv3 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    assert.equal((await srv3.call('/api/auth/me', undefined, bearer(oldToken))).status, 401, '恢复 DEMO_MODE 并重启后旧会话不得复活');
    await srv3.close();
  }

  // 场景 B：通用外层事务抛错回滚 + 嵌套保存点回滚而外层提交 + 外层正常提交（三种事务路径全覆盖）
  {
    const dir = makeTempDir(t, 'xunwei-p1-03-r3-generic-tx-');
    const sqlitePath = join(dir, 'generic-tx.sqlite');
    const auditLogPath = join(dir, 'generic-tx-audit.log');
    const manifestPath = deriveStorageStatePath(sqlitePath);
    const mutableEnv = {
      DEMO_MODE: '0',
      HQ_USER: 'compat-hq-r3',
      HQ_PASS: 'CompatHqR3#2026',
    };

    const srv = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: mutableEnv,
    });
    const db = srv.server.sqliteService.db;

    const tokRollback = (await srv.call('/api/auth/hq/login', { username: 'compat-hq-r3', password: 'CompatHqR3#2026' })).data.token;
    const tokInnerSpRollback = (await srv.call('/api/auth/hq/login', { username: 'compat-hq-r3', password: 'CompatHqR3#2026' })).data.token;
    const tokCommit = (await srv.call('/api/auth/hq/login', { username: 'compat-hq-r3', password: 'CompatHqR3#2026' })).data.token;

    // 禁用兼容 HQ 配置
    mutableEnv.HQ_USER = '';
    mutableEnv.HQ_PASS = '';

    // B1) 外层业务事务写入业务数据后调用 verifyActiveSession(..., tx)，随后外层抛错全量回滚
    const countBeforeB1 = readOrgMeta(srv).businessWriteCount || 0;
    assert.throws(() => {
      withTransaction(db, tx => {
        tx.run(
          "UPDATE organizations SET name = 'SHOULD_ROLLBACK_ORG' WHERE id = 'org-xunwei'"
        );
        const live = srv.server.auth.verifyActiveSession(tokRollback, new Date('2026-12-30T04:10:00.000Z'), tx);
        assert.equal(live, null);
        throw new Error('injected_outer_business_tx_failure');
      });
    }, /injected_outer_business_tx_failure/);

    // 业务写入已回滚，但会话撤销与安全状态指纹已独立持久化
    assert.notEqual(db.get("SELECT name FROM organizations WHERE id = 'org-xunwei'").name, 'SHOULD_ROLLBACK_ORG');
    assert.equal(
      db.get('SELECT status, revoke_reason FROM sessions WHERE token_digest = ?', [sha256Hex(tokRollback)]).status,
      'revoked'
    );
    const metaAfterB1 = readOrgMeta(srv);
    assert.equal(metaAfterB1.businessWriteCount, countBeforeB1 + 1);
    assert.equal(readStorageManifest(manifestPath).lastBusinessWriteId, metaAfterB1.lastBusinessWriteId);

    // B2) 嵌套保存点内触发撤销并回滚保存点，但外层事务捕获后正常提交 -> 结算后仍自动独立持久化撤销与指纹
    const countBeforeB2 = metaAfterB1.businessWriteCount;
    withTransaction(db, outerTx => {
      try {
        withTransaction(outerTx, spTx => {
          const live = srv.server.auth.verifyActiveSession(tokInnerSpRollback, new Date('2026-12-30T04:11:00.000Z'), spTx);
          assert.equal(live, null);
          throw new Error('injected_inner_savepoint_rollback');
        });
      } catch (innerErr) {
        assert.match(innerErr.message, /injected_inner_savepoint_rollback/);
      }
    });
    assert.equal(
      db.get('SELECT status, revoke_reason FROM sessions WHERE token_digest = ?', [sha256Hex(tokInnerSpRollback)]).status,
      'revoked'
    );
    const metaAfterB2 = readOrgMeta(srv);
    assert.equal(metaAfterB2.businessWriteCount, countBeforeB2 + 1);
    assert.equal(readStorageManifest(manifestPath).lastBusinessWriteId, metaAfterB2.lastBusinessWriteId);

    // B3) 外层事务正常提交 -> 撤销与安全状态指纹一并提交，且仅递增一次、同步清单一致
    const countBeforeB3 = metaAfterB2.businessWriteCount;
    withTransaction(db, tx => {
      const live = srv.server.auth.verifyActiveSession(tokCommit, new Date('2026-12-30T04:12:00.000Z'), tx);
      assert.equal(live, null);
    });
    assert.equal(
      db.get('SELECT status, revoke_reason FROM sessions WHERE token_digest = ?', [sha256Hex(tokCommit)]).status,
      'revoked'
    );
    const metaAfterB3 = readOrgMeta(srv);
    assert.equal(metaAfterB3.businessWriteCount, countBeforeB3 + 1, '正常提交路径不得重复推进安全指纹计数');
    assert.equal(readStorageManifest(manifestPath).lastBusinessWriteId, metaAfterB3.lastBusinessWriteId);
    await srv.close();

    // 恢复兼容配置并重启 -> 全部三条历史会话均永久失效
    const srvRestart = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: { DEMO_MODE: '0', HQ_USER: 'compat-hq-r3', HQ_PASS: 'CompatHqR3#2026' },
    });
    for (const tok of [tokRollback, tokInnerSpRollback, tokCommit]) {
      assert.equal((await srvRestart.call('/api/auth/me', undefined, bearer(tok))).status, 401);
    }
    await srvRestart.close();
  }
});

// ============================================================================
// 2. P1-03-R3(B): 撤销存储异常注入（明确告警可见 + 维持安全拒绝 + 异常解除后最终生效）
// ============================================================================
test('PR19-R3 P1-03-R3 撤销存储异常注入：日志/审计/健康状态明确告警、配置恢复期间仍拒绝、异常解除后撤销最终落库生效', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-03-r3-storage-fault-');
  const sqlitePath = join(dir, 'revoke-fault.sqlite');
  const auditLogPath = join(dir, 'revoke-fault-audit.log');
  const manifestPath = deriveStorageStatePath(sqlitePath);
  const mutableEnv = { ...TEST_DEMO_ENV, DEMO_MODE: '1' };

  const srv = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    env: mutableEnv,
  });
  const db = srv.server.sqliteService.db;

  const loginRes = await srv.call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(loginRes.status, 200);
  const oldToken = loginRes.data.token;
  const oldDigest = sha256Hex(oldToken);
  const countBefore = readOrgMeta(srv).businessWriteCount || 0;

  // 注入撤销存储异常（sessions UPDATE 触发器故障）+ 关闭 DEMO_MODE
  db.exec(`
    CREATE TRIGGER trg_r3_compat_revoke_storage_fault
    BEFORE UPDATE ON sessions
    BEGIN
      SELECT RAISE(ABORT, 'simulated_compat_revoke_storage_fault_with_secret=TopSecret#123');
    END;
  `);
  mutableEnv.DEMO_MODE = '0';

  const errorLogs = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    errorLogs.push(args.map(String).join(' '));
  };

  try {
    // 1) 独立撤销路径触发持久化异常 -> 不得静默忽略，且维持安全拒绝（401）
    const meDuringFault = await srv.call('/api/auth/me', undefined, bearer(oldToken));
    assert.equal(meDuringFault.status, 401, '撤销持久化异常时仍必须维持安全拒绝');

    // 验证告警三处可观测：日志 + 审计文件 + /api/health
    assert.ok(
      errorLogs.some(line => line.includes('兼容会话永久撤销持久化失败')),
      '撤销持久化异常必须通过 console.error 输出明确告警日志'
    );
    assert.equal(existsSync(auditLogPath), true);
    const auditLines = readFileSync(auditLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const failAudit = auditLines.find(e => e.action === 'auth.session.compat_revoke.failed');
    assert.ok(failAudit, '撤销持久化异常必须写入 auth.session.compat_revoke.failed 审计告警');
    assert.equal(failAudit.detail.reason, 'compat_demo_disabled');
    assert.equal(failAudit.detail.outcome, 'failure');
    assert.doesNotMatch(JSON.stringify(failAudit), /TopSecret#123/, '审计告警必须脱敏');
    assert.doesNotMatch(JSON.stringify(failAudit), new RegExp(oldToken), '审计告警绝不可泄露令牌原文');

    const healthFault = await srv.call('/api/health');
    assert.equal(healthFault.status, 200);
    assert.equal(healthFault.data.healthy, false, '撤销持久化失败期间整体健康状态必须告警');
    assert.equal(healthFault.data.security.healthy, false);
    assert.equal(healthFault.data.security.compatRevocation.healthy, false);
    assert.equal(healthFault.data.security.compatRevocation.pendingCount, 1);
    assert.ok(healthFault.data.security.compatRevocation.failCount >= 1);
    assert.ok(healthFault.data.security.compatRevocation.consecutiveFailures >= 1);
    assert.ok(healthFault.data.security.compatRevocation.lastError);
    assert.ok(healthFault.data.security.compatRevocation.lastFailureAt);

    // 此时 DB 中会话行因存储故障尚未写为 revoked
    assert.equal(
      db.get('SELECT status FROM sessions WHERE token_digest = ?', [oldDigest]).status,
      'active'
    );

    // 2) 即使故障期间恢复 DEMO_MODE=1，该历史会话依然被 fail-closed 守卫拒绝，绝不恢复可用
    mutableEnv.DEMO_MODE = '1';
    const meRestoredWhileFault = await srv.call('/api/auth/me', undefined, bearer(oldToken));
    assert.equal(meRestoredWhileFault.status, 401, '存储异常未解除前，即使恢复配置该历史会话也不得恢复可用');
    const healthStillFault = await srv.call('/api/health');
    assert.equal(healthStillFault.data.security.healthy, false);
    assert.equal(healthStillFault.data.security.compatRevocation.pendingCount, 1);

    // 3) 解除存储异常（DROP TRIGGER）-> 再次访问（保持 DEMO_MODE=1）时仍拒绝 401，且撤销最终持久化落库 + 指纹一致 + 健康恢复
    db.exec('DROP TRIGGER trg_r3_compat_revoke_storage_fault;');
    const meAfterHeal = await srv.call('/api/auth/me', undefined, bearer(oldToken));
    assert.equal(meAfterHeal.status, 401, '存储异常解除后旧会话仍必须被拒绝');

    const rowHealed = db.get(
      'SELECT status, revoke_reason, revoked_at FROM sessions WHERE token_digest = ?',
      [oldDigest]
    );
    assert.equal(rowHealed.status, 'revoked', '存储异常解除后永久撤销必须最终落库生效');
    assert.equal(rowHealed.revoke_reason, 'compat_demo_disabled');
    assert.ok(rowHealed.revoked_at);

    const metaHealed = readOrgMeta(srv);
    assert.equal(metaHealed.businessWriteCount, countBefore + 1);
    assert.equal(metaHealed.lastBusinessWriteAction, 'auth.session.compat_revoke');
    assert.equal(readStorageManifest(manifestPath).businessWriteCount, metaHealed.businessWriteCount);
    assert.equal(readStorageManifest(manifestPath).lastBusinessWriteId, metaHealed.lastBusinessWriteId);

    const healthHealed = await srv.call('/api/health');
    assert.equal(healthHealed.data.healthy, true);
    assert.equal(healthHealed.data.security.healthy, true);
    assert.equal(healthHealed.data.security.compatRevocation.healthy, true);
    assert.equal(healthHealed.data.security.compatRevocation.pendingCount, 0);
    assert.equal(healthHealed.data.security.compatRevocation.consecutiveFailures, 0);
    assert.ok(healthHealed.data.security.compatRevocation.lastSuccessAt);
  } finally {
    console.error = origConsoleError;
  }
  await srv.close();

  // 4) 重启全新实例（DEMO_MODE=1）-> 旧会话永久不可恢复
  const srvRestart = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  assert.equal((await srvRestart.call('/api/auth/me', undefined, bearer(oldToken))).status, 401);
  await srvRestart.close();
});

// ============================================================================
// 3. P1-09-R3(A): 补偿写入/fsync 故障 -> 后续单次写入成功不掩盖历史欠账 -> 人工 flush 完整处理后告警才恢复
// ============================================================================
test('PR19-R3 P1-09-R3 审计补偿健康状态与 fsync 闭环：未持久化欠账纳入 health、后续成功不掩盖欠账、文件与目录 fsync 确认、重启不丢不重', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-09-r3-health-');
  const sqlitePath = join(dir, 'p1-09-r3.sqlite');
  const auditLogPath = join(dir, 'p1-09-r3-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const resolvedCompPath = resolve(compPath);
  const resolvedCompDir = dirname(resolvedCompPath);

  const personalUsers = [
    { id: 'usr-r3-s1', username: 'r3-staff-1', passwordHash: hashPassword('R3Staff1#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-r3-s2', username: 'r3-staff-2', passwordHash: hashPassword('R3Staff2#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
    { id: 'usr-r3-s3', username: 'r3-staff-3', passwordHash: hashPassword('R3Staff3#2026'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  // 可控 fsync 故障注入器：同时追踪文件 fd 与目录 fd 的真实 fsyncSync 调用次数
  const fdKinds = new Map();
  const fsyncStats = { fileCalls: 0, dirCalls: 0 };
  let failNextFileFsync = false;
  let failNextDirFsync = false;

  const compensationFsOps = {
    mkdirSync,
    openSync(targetPath, flags, mode) {
      const fd = openSync(targetPath, flags, mode);
      const norm = resolve(String(targetPath));
      fdKinds.set(fd, norm === resolvedCompDir ? 'dir' : 'file');
      return fd;
    },
    writeSync,
    fsyncSync(fd) {
      const kind = fdKinds.get(fd) || 'file';
      if (kind === 'file') {
        fsyncStats.fileCalls += 1;
        if (failNextFileFsync) {
          failNextFileFsync = false;
          const err = new Error('simulated EIO on compensation file fsync');
          err.code = 'EIO';
          throw err;
        }
      } else {
        fsyncStats.dirCalls += 1;
        if (failNextDirFsync) {
          failNextDirFsync = false;
          const err = new Error('simulated ENOSPC on compensation dir fsync');
          err.code = 'ENOSPC';
          throw err;
        }
      }
      return fsyncSync(fd);
    },
    closeSync(fd) {
      fdKinds.delete(fd);
      return closeSync(fd);
    },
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

  const s1 = (await srv1.call('/api/auth/login', { username: 'r3-staff-1', password: 'R3Staff1#2026' })).data;
  const s2 = (await srv1.call('/api/auth/login', { username: 'r3-staff-2', password: 'R3Staff2#2026' })).data;
  const s3 = (await srv1.call('/api/auth/login', { username: 'r3-staff-3', password: 'R3Staff3#2026' })).data;

  // 注入 SQLite audit_logs 写入故障，使登出走审计补偿路径
  db1.exec(`
    CREATE TRIGGER trg_r3_comp_audit_fault
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'simulated_r3_audit_db_down');
    END;
  `);

  // 阶段 1：登出 s1 时注入补偿文件 fsync EIO 故障 -> 产生未持久化历史补偿 C1，health 必须告警
  failNextFileFsync = true;
  const lo1 = await srv1.call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(lo1.status, 200);
  assert.equal(lo1.data.revoked, true);
  assert.equal(lo1.data.auditRecorded, false);
  assert.equal(lo1.data.auditCompensationPersisted, false, '文件 fsync EIO 故障时不得标记补偿已持久化');
  const compId1 = lo1.data.auditCompensationId;

  const healthAfterFail1 = await srv1.call('/api/health');
  assert.equal(healthAfterFail1.data.healthy, false);
  assert.equal(healthAfterFail1.data.audit.healthy, false);
  assert.equal(healthAfterFail1.data.audit.unpersistedCompensationCount, 1);
  assert.equal(healthAfterFail1.data.audit.compensation.healthy, false);
  assert.equal(healthAfterFail1.data.audit.compensation.pendingCount, 1);
  assert.equal(healthAfterFail1.data.audit.compensation.unpersistedPendingCount, 1);
  assert.equal(healthAfterFail1.data.audit.compensation.unpersistedCount, 1);
  assert.equal(healthAfterFail1.data.audit.compensation.consecutiveWriteFailures, 1);

  // 阶段 2：文件/目录 fsync 恢复后登出 s2 -> C2 单次写入成功并清零 consecutiveWriteFailures，
  // 但历史未持久化补偿 C1 仍在欠账中，health 绝不得提前恢复正常！
  const fileCallsBeforeC2 = fsyncStats.fileCalls;
  const dirCallsBeforeC2 = fsyncStats.dirCalls;
  const lo2 = await srv1.call('/api/auth/logout', {}, bearer(s2.token));
  assert.equal(lo2.status, 200);
  assert.equal(lo2.data.auditCompensationPersisted, true);
  const compId2 = lo2.data.auditCompensationId;
  assert.ok(fsyncStats.fileCalls > fileCallsBeforeC2, '补偿写入必须执行文件 fsync');
  assert.ok(fsyncStats.dirCalls > dirCallsBeforeC2, '补偿写入必须执行目录 fsync');

  const healthAfterSubsequentOk = await srv1.call('/api/health');
  assert.equal(
    healthAfterSubsequentOk.data.audit.compensation.consecutiveWriteFailures,
    0,
    '后续一次成功写入已清零连续失败计数'
  );
  assert.equal(
    healthAfterSubsequentOk.data.audit.healthy,
    false,
    '历史未持久化补偿 C1 尚未处理完成，后续单次写入成功绝不得掩盖告警'
  );
  assert.equal(healthAfterSubsequentOk.data.healthy, false);
  assert.equal(healthAfterSubsequentOk.data.audit.unpersistedCompensationCount, 1);
  assert.equal(healthAfterSubsequentOk.data.audit.compensation.healthy, false);
  assert.equal(healthAfterSubsequentOk.data.audit.compensation.pendingCount, 2);
  assert.equal(healthAfterSubsequentOk.data.audit.compensation.unpersistedPendingCount, 1);
  assert.equal(healthAfterSubsequentOk.data.audit.compensation.unpersistedCount, 1);

  // 阶段 3：恢复 SQLite audit_logs，但在人工 flush 写处理终态（status='flushed'）时注入目录 fsync ENOSPC 故障 ->
  // 即使 SQLite 补录成功，终态落盘未完成前 health 仍必须保持告警！
  db1.exec('DROP TRIGGER trg_r3_comp_audit_fault;');
  failNextDirFsync = true;
  const flush1 = srv1.server.auth.flushAuditCompensations();
  assert.equal(flush1.flushed, 2, '两条历史补偿应成功补录至 SQLite audit_logs');
  assert.equal(flush1.remaining, 0);
  assert.equal(flush1.persistFailed, 1, '第一条处理终态目录 fsync 注入 ENOSPC 应记录终态落盘失败');
  assert.equal(flush1.unpersistedCount, 1);

  // 注意：flush1 中第二条终态写入已成功，导致 consecutiveWriteFailures 归零，
  // 但第一条处理终态仍处于 unpersistedResolutionCount=1，告警仍绝不得提前解除！
  const healthAfterResFail = await srv1.call('/api/health');
  assert.equal(healthAfterResFail.data.audit.compensation.consecutiveWriteFailures, 0);
  assert.equal(healthAfterResFail.data.audit.healthy, false, '处理终态未持久化前 health 仍必须告警');
  assert.equal(healthAfterResFail.data.healthy, false);
  assert.equal(healthAfterResFail.data.audit.unpersistedCompensationCount, 1);
  assert.equal(healthAfterResFail.data.audit.compensation.unpersistedResolutionCount, 1);
  assert.equal(healthAfterResFail.data.audit.compensation.unpersistedCount, 1);

  // 阶段 4：再产生一次正常登出 s3（不走补偿，验证不自动后台重试），health 仍维持告警，直至人工再次 flush 完成终态持久化
  const lo3 = await srv1.call('/api/auth/logout', {}, bearer(s3.token));
  assert.equal(lo3.status, 200);
  assert.equal(lo3.data.auditRecorded, true);
  assert.equal((await srv1.call('/api/health')).data.audit.healthy, false, '未人工 flush 前告警不得自动消失');

  const fileCallsBeforeFlush2 = fsyncStats.fileCalls;
  const dirCallsBeforeFlush2 = fsyncStats.dirCalls;
  const flush2 = srv1.server.auth.flushAuditCompensations();
  assert.equal(flush2.flushed, 0, '已补录记录不得重复写入 SQLite');
  assert.equal(flush2.persistedResolutions, 1, '人工 flush 应完成历史未持久化终态补写');
  assert.equal(flush2.unpersistedCount, 0);
  assert.ok(fsyncStats.fileCalls > fileCallsBeforeFlush2, '处理终态补写必须执行文件 fsync');
  assert.ok(fsyncStats.dirCalls > dirCallsBeforeFlush2, '处理终态补写必须执行目录 fsync');

  // 全部历史未持久化补偿与终态均已可靠处理 -> 此时 health 才恢复正常！
  const healthRecovered = await srv1.call('/api/health');
  assert.equal(healthRecovered.data.healthy, true);
  assert.equal(healthRecovered.data.audit.healthy, true);
  assert.equal(healthRecovered.data.audit.unpersistedCompensationCount, 0);
  assert.equal(healthRecovered.data.audit.compensation.healthy, true);
  assert.equal(healthRecovered.data.audit.compensation.pendingCount, 0);
  assert.equal(healthRecovered.data.audit.compensation.unpersistedPendingCount, 0);
  assert.equal(healthRecovered.data.audit.compensation.unpersistedResolutionCount, 0);
  assert.equal(healthRecovered.data.audit.compensation.unpersistedCount, 0);

  const countCompRows = srv => srv.server.sqliteService.db.get(
    'SELECT COUNT(*) AS cnt FROM audit_logs WHERE id IN (?, ?)',
    [`comp:${compId1}`, `comp:${compId2}`]
  ).cnt;
  assert.equal(countCompRows(srv1), 2);
  await srv1.close();

  // 阶段 5：重启全新 SQLite 服务实例 -> 审计补偿不丢失、不重复，健康状态保持正常
  const srv2 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  assert.equal(countCompRows(srv2), 2, '重启后两条补偿审计记录必须完整保留');
  assert.equal(srv2.server.auth.getPendingAuditCompensations().length, 0, '已完成终态落盘后重启不得重新加载待处理项');
  const flushAfterRestart = srv2.server.auth.flushAuditCompensations();
  assert.equal(flushAfterRestart.flushed, 0);
  assert.equal(flushAfterRestart.remaining, 0);
  assert.equal(countCompRows(srv2), 2, '重启后再次人工 flush 严禁产生重复审计');
  const healthRestart = await srv2.call('/api/health');
  assert.equal(healthRestart.data.healthy, true);
  assert.equal(healthRestart.data.audit.healthy, true);
  assert.equal(healthRestart.data.audit.unpersistedCompensationCount, 0);
  await srv2.close();
});

// ============================================================================
// 4. P1-09-R3(B): 审计库持续故障但补偿盘恢复 -> 人工 flush 先可靠落盘 fsync -> 重启后补录不丢失不重复
// ============================================================================
test('PR19-R3 P1-09-R3 审计库持续故障下补偿盘恢复：人工 flush 先补落盘 fsync，跨重启恢复后恰好补录一次', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-09-r3-restart-');
  const sqlitePath = join(dir, 'p1-09-r3-restart.sqlite');
  const auditLogPath = join(dir, 'p1-09-r3-restart-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const personalUsers = [
    { id: 'usr-r3-r1', username: 'r3-restart-1', passwordHash: hashPassword('R3Restart1#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  let failDisk = true;
  const compensationFsOps = {
    mkdirSync,
    openSync(targetPath, flags, mode) {
      if (failDisk) {
        const err = new Error('simulated EIO on compensation disk open');
        err.code = 'EIO';
        throw err;
      }
      return openSync(targetPath, flags, mode);
    },
    writeSync,
    fsyncSync,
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
  const s1 = (await srv1.call('/api/auth/login', { username: 'r3-restart-1', password: 'R3Restart1#2026' })).data;

  srv1.server.sqliteService.db.exec(`
    CREATE TRIGGER trg_r3_restart_audit_down
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'audit_db_still_down');
    END;
  `);

  const lo = await srv1.call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(lo.status, 200);
  assert.equal(lo.data.revoked, true);
  assert.equal(lo.data.auditCompensationPersisted, false);
  const cid = lo.data.auditCompensationId;

  // 故障期间未落盘 -> health 告警
  assert.equal((await srv1.call('/api/health')).data.audit.healthy, false);
  assert.equal((await srv1.call('/api/health')).data.audit.unpersistedCompensationCount, 1);

  // 仅恢复补偿盘（审计库仍故障），人工调用 flush -> 将历史未持久化补偿可靠落盘并 fsync
  failDisk = false;
  const flushWhileDbDown = srv1.server.auth.flushAuditCompensations();
  assert.equal(flushWhileDbDown.flushed, 0, '审计库未恢复，尚未补录至 SQLite');
  assert.equal(flushWhileDbDown.remaining, 1);
  assert.equal(flushWhileDbDown.persistedPending, 1, '应已将历史未持久化补偿可靠落盘并 fsync');
  assert.equal(flushWhileDbDown.unpersistedCount, 0);
  assert.equal(existsSync(compPath), true);
  await srv1.close();

  // 进程重启（审计库恢复）-> 自动从补偿文件加载该记录，人工 flush 恰好补录一次
  const srv2 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(s1.token))).status, 401);
  assert.equal(srv2.server.auth.getPendingAuditCompensations().length, 1);
  assert.equal(srv2.server.auth.getPendingAuditCompensations()[0].compensationId, cid);

  srv2.server.sqliteService.db.exec('DROP TRIGGER trg_r3_restart_audit_down;');
  const flushRecovered = srv2.server.auth.flushAuditCompensations();
  assert.equal(flushRecovered.flushed, 1);
  assert.equal(flushRecovered.remaining, 0);
  assert.equal(flushRecovered.persistFailed, 0);

  const cntRow = srv2.server.sqliteService.db.get(
    'SELECT COUNT(*) AS cnt FROM audit_logs WHERE id = ?',
    [`comp:${cid}`]
  );
  assert.equal(cntRow.cnt, 1, '重启后审计补偿必须不丢失且恰好补录一次');

  // 再次 flush 与再次重启均不重复
  assert.equal(srv2.server.auth.flushAuditCompensations().flushed, 0);
  await srv2.close();

  const srv3 = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath,
    auditLogPath,
    compensationLogPath: compPath,
    env,
  });
  assert.equal(srv3.server.auth.getPendingAuditCompensations().length, 0);
  assert.equal(srv3.server.auth.flushAuditCompensations().flushed, 0);
  assert.equal(
    srv3.server.sqliteService.db.get('SELECT COUNT(*) AS cnt FROM audit_logs WHERE id = ?', [`comp:${cid}`]).cnt,
    1
  );
  assert.equal((await srv3.call('/api/health')).data.audit.healthy, true);
  await srv3.close();
});
