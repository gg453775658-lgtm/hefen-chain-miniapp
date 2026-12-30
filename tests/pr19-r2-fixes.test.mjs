import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import {
  COMPAT_SESSION_STATES,
  hashPassword,
  sha256Hex,
} from '../server/auth.mjs';
import {
  FINANCE_CONTROLLED_ROLES,
  PRIVILEGED_ROLES,
  requiredPermissionForRoleGovernance,
  requiredPermissionForTargetUserGovernance,
} from '../server/rbac.mjs';
import {
  runSqliteBackup,
  runSqliteRestore,
} from '../server/db/backup.mjs';
import {
  deriveStorageStatePath,
  readStorageManifest,
} from '../server/db/index.mjs';

function makeTempDir(t, prefix = 'xunwei-pr19-r2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startTestServer(t, {
  initial = '2026-12-30T03:00:00.000Z',
  env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  storageBackend = 'json',
  sqlitePath = undefined,
  db = null,
  auditLogPath = undefined,
  compensationLogPath = undefined,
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
    wechatFetch,
    allowWechatMockForTest,
    now: () => clock,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    if (server.listening) server.close(() => resolve());
    else resolve();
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
  const close = () => new Promise(resolve => {
    if (server.listening) server.close(() => resolve());
    else resolve();
  });
  return { server, origin, setTime, advanceMs, call, close };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

// ============================================================================
// 1. P1-03-R2: 兼容会话永久撤销（演示关闭、配送停用、兼容认证禁用；JSON + SQLite + 重启）
// ============================================================================
test('PR19-R2 P1-03-R2 兼容会话永久撤销：演示关闭、配送停用、兼容配置禁用后恢复配置及 SQLite 重启旧会话均永不复活', async t => {
  assert.equal(COMPAT_SESSION_STATES.PERMANENT_REVOKE, 'permanent_revoke');
  assert.equal(COMPAT_SESSION_STATES.TEMPORARY_UNAVAILABLE, 'temporary_unavailable');

  const scenarios = [
    {
      name: 'demo_mode_disabled',
      initialEnv: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      disabledEnv: { DEMO_MODE: '0' },
      restoredEnv: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      loginPath: '/api/auth/hq/login',
      loginBody: { username: DEMO_CREDENTIALS.hq.user, password: DEMO_CREDENTIALS.hq.pass },
      expectedRevokeReason: 'compat_demo_disabled',
    },
    {
      name: 'logistics_disabled',
      initialEnv: { ...TEST_DEMO_ENV, DEMO_MODE: '1', DISABLE_LOGISTICS_LOGIN: '0' },
      disabledEnv: { ...TEST_DEMO_ENV, DEMO_MODE: '1', DISABLE_LOGISTICS_LOGIN: '1' },
      restoredEnv: { ...TEST_DEMO_ENV, DEMO_MODE: '1', DISABLE_LOGISTICS_LOGIN: '0' },
      loginPath: '/api/auth/logistics/login',
      loginBody: { username: DEMO_CREDENTIALS.logistics.user, password: DEMO_CREDENTIALS.logistics.pass },
      expectedRevokeReason: 'compat_logistics_disabled',
    },
    {
      name: 'compat_hq_account_disabled',
      initialEnv: { DEMO_MODE: '0', HQ_USER: 'compat-hq-r2', HQ_PASS: 'CompatHqR2#2026' },
      disabledEnv: { DEMO_MODE: '0' },
      restoredEnv: { DEMO_MODE: '0', HQ_USER: 'compat-hq-r2', HQ_PASS: 'CompatHqR2#2026' },
      loginPath: '/api/auth/hq/login',
      loginBody: { username: 'compat-hq-r2', password: 'CompatHqR2#2026' },
      expectedRevokeReason: 'compat_account_disabled',
    },
  ];

  // A) SQLite 后端：登录 -> 关闭配置重启 -> 旧会话永久撤销 -> 恢复配置重启 -> 旧会话仍无效 -> 再次重启仍无效 -> 重新登录得新会话
  for (const sc of scenarios) {
    const dir = makeTempDir(t, `xunwei-p1-03-r2-sql-${sc.name}-`);
    const sqlitePath = join(dir, 'compat.sqlite');
    const auditLogPath = join(dir, 'audit.log');

    const srv1 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: sc.initialEnv,
    });
    const login1 = await srv1.call(sc.loginPath, sc.loginBody);
    assert.equal(login1.status, 200, `${sc.name}: 初始登录应成功`);
    const oldToken = login1.data.token;
    assert.equal((await srv1.call('/api/auth/me', undefined, bearer(oldToken))).status, 200);
    await srv1.close();

    // 关闭对应兼容配置
    const srv2 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: sc.disabledEnv,
    });
    assert.equal((await srv2.call('/api/auth/me', undefined, bearer(oldToken))).status, 401, `${sc.name}: 关闭配置后旧会话应立即失效`);
    const rowDisabled = srv2.server.sqliteService.db.get(
      'SELECT status, revoke_reason, revoked_at FROM sessions WHERE token_digest = ?',
      [sha256Hex(oldToken)]
    );
    assert.equal(rowDisabled.status, 'revoked', `${sc.name}: SQLite 会话必须持久化置为 revoked`);
    assert.equal(rowDisabled.revoke_reason, sc.expectedRevokeReason);
    assert.ok(rowDisabled.revoked_at);
    await srv2.close();

    // 恢复对应兼容配置 -> 旧会话仍必须无效（永不复活）
    const srv3 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: sc.restoredEnv,
    });
    assert.equal((await srv3.call('/api/auth/me', undefined, bearer(oldToken))).status, 401, `${sc.name}: 恢复配置后旧会话仍必须无效`);
    await srv3.close();

    // 再次重启 SQLite 实例 -> 撤销结论保持不变；重新登录签发全新会话且可用
    const srv4 = await startTestServer(t, {
      storageBackend: 'sqlite',
      sqlitePath,
      auditLogPath,
      env: sc.restoredEnv,
    });
    assert.equal((await srv4.call('/api/auth/me', undefined, bearer(oldToken))).status, 401, `${sc.name}: SQLite 重启后旧会话仍必须无效`);
    const login2 = await srv4.call(sc.loginPath, sc.loginBody);
    assert.equal(login2.status, 200, `${sc.name}: 恢复配置后重新登录应成功`);
    assert.notEqual(login2.data.token, oldToken, `${sc.name}: 重新认证必须签发新令牌`);
    assert.equal((await srv4.call('/api/auth/me', undefined, bearer(login2.data.token))).status, 200);
    const totalRows = srv4.server.sqliteService.db.get('SELECT COUNT(*) AS cnt FROM sessions').cnt;
    assert.equal(totalRows, 2, `${sc.name}: 应保留旧撤销会话与新签发会话两条独立记录`);
    await srv4.close();
  }

  // B) JSON 后端：登录 -> 关闭配置 -> 旧会话永久撤销 -> 恢复配置 -> 旧会话仍无效 -> 重新登录得新会话
  for (const sc of scenarios) {
    const srv = await startTestServer(t, {
      storageBackend: 'json',
      env: { ...sc.initialEnv },
    });
    const login1 = await srv.call(sc.loginPath, sc.loginBody);
    assert.equal(login1.status, 200, `json/${sc.name}: 初始登录应成功`);
    const oldToken = login1.data.token;
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(oldToken))).status, 200);

    // 关闭配置
    const reloadOff = srv.server.auth.reloadCompatConfig({ ...sc.disabledEnv });
    assert.ok(reloadOff.revokedCompatSessions >= 1, `json/${sc.name}: 关闭配置应立即永久撤销活跃兼容会话`);
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(oldToken))).status, 401);

    // 恢复配置 -> 旧会话仍必须无效
    srv.server.auth.reloadCompatConfig({ ...sc.restoredEnv });
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(oldToken))).status, 401, `json/${sc.name}: 恢复配置后旧会话仍必须无效`);

    // 重新登录得到新会话且可用
    const login2 = await srv.call(sc.loginPath, sc.loginBody);
    assert.equal(login2.status, 200, `json/${sc.name}: 恢复配置后重新登录应成功`);
    assert.notEqual(login2.data.token, oldToken);
    assert.equal((await srv.call('/api/auth/me', undefined, bearer(login2.data.token))).status, 200);
    await srv.close();
  }
});

// ============================================================================
// 2. P1-06-R2: 限速容量清理保护有效锁定 + 容量耗尽安全拒绝（JSON + SQLite）
// ============================================================================
test('PR19-R2 P1-06-R2 限速容量清理保护有效锁定记录且容量耗尽安全拒绝（JSON 与 SQLite 双后端）', async t => {
  for (const backend of ['json', 'sqlite']) {
    // 场景 A：混合容量清理（含有效锁定记录 + 大量未锁定随机账号冲击）-> 有效锁定不被提前删除，直至正常到期
    {
      const dir = makeTempDir(t, `xunwei-p1-06-r2-mix-${backend}-`);
      const sqlitePath = backend === 'sqlite' ? join(dir, 'rl-mix.sqlite') : undefined;
      const { call, advanceMs, server } = await startTestServer(t, {
        storageBackend: backend,
        sqlitePath,
        env: {
          ...TEST_DEMO_ENV, DEMO_MODE: '1',
          AUTH_LOGIN_MAX_ATTEMPTS: '2',
          AUTH_LOGIN_WINDOW_SECONDS: '300',
          AUTH_LOGIN_LOCK_SECONDS: '180',
          AUTH_SOURCE_MAX_ATTEMPTS: '500',
          AUTH_ENTRY_MAX_ATTEMPTS: '500',
          AUTH_GLOBAL_MAX_ATTEMPTS: '500',
          AUTH_RATE_LIMIT_MAX_RECORDS: '10',
        },
      });

      // 1) 让目标账号进入有效锁定期（2 次失败即锁定 180 秒）
      assert.equal((await call('/api/auth/hq/login', { username: 'victim-locked-acct', password: 'bad' })).status, 401);
      const lockedRes = await call('/api/auth/hq/login', { username: 'victim-locked-acct', password: 'bad' });
      assert.equal(lockedRes.status, 429, `${backend}: 目标账号应触发锁定`);
      assert.equal(lockedRes.data.dimension, 'account');

      // 2) 用 25 个不同随机用户名单次失败持续填满并冲击容量上限（AUTH_RATE_LIMIT_MAX_RECORDS=10）
      for (let i = 0; i < 25; i++) {
        advanceMs(1000);
        const r = await call('/api/auth/hq/login', { username: `flood-unlocked-${i}`, password: 'bad' });
        assert.equal(r.status, 401, `${backend}: 存在可驱逐的未锁定记录时，新失败尝试应正常记账而非驱逐锁定`);
      }

      // 3) 容量仍严格受控（<= 10），且目标账号的有效锁定仍存在并继续拒绝
      assert.ok(server.auth.inspectRateLimitCount() <= 10, `${backend}: 限速记录数必须受容量上限保护`);
      const stillLocked = await call('/api/auth/hq/login', { username: 'victim-locked-acct', password: 'bad' });
      assert.equal(stillLocked.status, 429, `${backend}: 容量清理后有效锁定记录必须仍生效`);
      assert.equal(stillLocked.data.code, 'LOGIN_RATE_LIMITED');
      assert.equal(stillLocked.data.dimension, 'account');

      // 4) 时间推进至锁定期正常到期后，锁定解除（不再返回 429，重新进入密码校验 401）
      advanceMs(200 * 1000);
      const afterExpire = await call('/api/auth/hq/login', { username: 'victim-locked-acct', password: 'bad' });
      assert.equal(afterExpire.status, 401, `${backend}: 有效锁定应持续至正常到期后再解除`);
    }

    // 场景 B：有效锁定占满全部可用容量 -> 触发后备清理分支仍不删除任何有效锁定，新尝试安全拒绝 429（dimension='capacity'）
    {
      const dir = makeTempDir(t, `xunwei-p1-06-r2-full-${backend}-`);
      const sqlitePath = backend === 'sqlite' ? join(dir, 'rl-full.sqlite') : undefined;
      const { call, advanceMs, server } = await startTestServer(t, {
        storageBackend: backend,
        sqlitePath,
        env: {
          ...TEST_DEMO_ENV, DEMO_MODE: '1',
          AUTH_LOGIN_MAX_ATTEMPTS: '2',
          AUTH_LOGIN_WINDOW_SECONDS: '300',
          AUTH_LOGIN_LOCK_SECONDS: '180',
          AUTH_SOURCE_MAX_ATTEMPTS: '500',
          AUTH_ENTRY_MAX_ATTEMPTS: '500',
          AUTH_GLOBAL_MAX_ATTEMPTS: '500',
          AUTH_RATE_LIMIT_MAX_RECORDS: '10',
        },
      });

      // 3 条保护维度桶（global + src + entry）+ 7 个有效锁定单账号 = 10 条（占满容量）
      const lockedUsers = [];
      for (let i = 1; i <= 7; i++) {
        const uname = `hard-locked-${i}`;
        lockedUsers.push(uname);
        assert.equal((await call('/api/auth/hq/login', { username: uname, password: 'bad' })).status, 401);
        const lockResp = await call('/api/auth/hq/login', { username: uname, password: 'bad' });
        assert.equal(lockResp.status, 429);
        assert.equal(lockResp.data.dimension, 'account');
      }
      assert.equal(server.auth.inspectRateLimitCount(), 10, `${backend}: 应已填满容量上限 10`);

      // 容量耗尽时，第 8 个全新用户名尝试登录 -> 安全拒绝 429（dimension='capacity'），不得删除任何有效锁定换容量
      const capRejected = await call('/api/auth/hq/login', { username: 'overflow-new-user', password: 'bad' });
      assert.equal(capRejected.status, 429, `${backend}: 容量耗尽必须安全拒绝而非驱逐有效锁定`);
      assert.equal(capRejected.data.code, 'LOGIN_RATE_LIMITED');
      assert.equal(capRejected.data.dimension, 'capacity');
      assert.equal(server.auth.inspectRateLimitCount(), 10);

      // 核验全部 7 个最早/后续有效锁定账号依然全部处于锁定态
      for (const uname of lockedUsers) {
        const check = await call('/api/auth/hq/login', { username: uname, password: 'bad' });
        assert.equal(check.status, 429, `${backend}: 有效锁定账号 ${uname} 严禁被容量清理删除`);
        assert.equal(check.data.dimension, 'account');
      }

      // 推进时间至锁定期正常到期后，锁定自然过期，系统恢复可用
      advanceMs(185 * 1000);
      const recovered = await call('/api/auth/hq/login', {
        username: DEMO_CREDENTIALS.hq.user,
        password: DEMO_CREDENTIALS.hq.pass,
      });
      assert.equal(recovered.status, 200, `${backend}: 锁定期满后容量释放，正常登录应恢复`);
    }
  }
});

// ============================================================================
// 3. P1-08-R2: 主动登出纳入恢复保护指纹（正常路径 + 重复登出不推进 + 历史副本禁复活 + 审计故障补偿路径）
// ============================================================================
test('PR19-R2 P1-08-R2 主动登出纳入恢复保护指纹：推进计数与清单、重复登出不重复推进、拒绝过时副本、审计故障下仍登记指纹', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-08-r2-');
  const sqlitePath = join(dir, 'p1-08-r2.sqlite');
  const auditLogPath = join(dir, 'p1-08-r2-audit.log');
  const backupDir = join(dir, 'backups');
  const manifestPath = deriveStorageStatePath(sqlitePath);
  const personalUsers = [
    { id: 'usr-lo-s1', username: 'lo-staff-1', passwordHash: hashPassword('LoStaff1#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-lo-s2', username: 'lo-staff-2', passwordHash: hashPassword('LoStaff2#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  const readOrgMeta = srv => JSON.parse(
    srv.server.sqliteService.db.get("SELECT metadata_json FROM organizations WHERE id = 'org-xunwei'").metadata_json
  );

  // 1) 登录两个会话后拍取 T1 快照（登出前副本）
  const srv1 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  const s1 = (await srv1.call('/api/auth/login', { username: 'lo-staff-1', password: 'LoStaff1#2026' })).data;
  const s2 = (await srv1.call('/api/auth/login', { username: 'lo-staff-2', password: 'LoStaff2#2026' })).data;
  assert.ok(s1.token && s2.token);
  const metaBeforeLogout = readOrgMeta(srv1);
  const countBefore = metaBeforeLogout.businessWriteCount || 0;
  await srv1.close();

  const snapBeforeLogout = runSqliteBackup({ source: sqlitePath, backupDir, now: new Date('2026-12-30T03:05:00.000Z') });
  assert.equal(snapBeforeLogout.ok, true);

  // 2) 重启后主动登出 s1 -> 验证同事务推进 businessWriteCount/lastBusinessWriteId 并同步 storage-state.json
  const srv2 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  const lo1 = await srv2.call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(lo1.status, 200);
  assert.equal(lo1.data.ok, true);
  assert.equal(lo1.data.revoked, true);
  assert.equal(lo1.data.auditRecorded, true);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(s1.token))).status, 401);

  const metaAfterLogout = readOrgMeta(srv2);
  assert.equal(metaAfterLogout.businessWriteCount, countBefore + 1, '真实主动登出必须推进安全变更计数');
  assert.equal(metaAfterLogout.lastBusinessWriteAction, 'auth.logout');
  assert.ok(metaAfterLogout.lastBusinessWriteId);
  const manifestAfterLogout = readStorageManifest(manifestPath);
  assert.equal(manifestAfterLogout.businessWriteCount, metaAfterLogout.businessWriteCount);
  assert.equal(manifestAfterLogout.lastBusinessWriteId, metaAfterLogout.lastBusinessWriteId);

  // 3) 重复登出同一已撤销 token + 无 token 登出 -> 不得重复登记或推进指纹
  const loRepeat = await srv2.call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(loRepeat.status, 200);
  assert.equal(loRepeat.data.revoked, false);
  const loEmpty = await srv2.call('/api/auth/logout', {});
  assert.equal(loEmpty.status, 200);
  assert.equal(loEmpty.data.revoked, false);
  const metaAfterRepeat = readOrgMeta(srv2);
  assert.equal(metaAfterRepeat.businessWriteCount, metaAfterLogout.businessWriteCount, '重复登出不得推进计数');
  assert.equal(metaAfterRepeat.lastBusinessWriteId, metaAfterLogout.lastBusinessWriteId, '重复登出不得变更指纹');

  // 4) 审计故障注入下主动登出 s2 -> 仍推进恢复保护指纹、同步切流清单、并落持久化补偿；故障下重复登出不再推进
  srv2.server.sqliteService.db.exec(`
    CREATE TRIGGER trg_r2_logout_audit_fault
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'simulated_r2_logout_audit_fault');
    END;
  `);
  const loFault = await srv2.call('/api/auth/logout', {}, bearer(s2.token));
  assert.equal(loFault.status, 200);
  assert.equal(loFault.data.revoked, true);
  assert.equal(loFault.data.auditRecorded, false);
  assert.ok(loFault.data.auditCompensationId);
  assert.equal(loFault.data.auditCompensationPersisted, true);
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(s2.token))).status, 401);

  const metaAfterFaultLogout = readOrgMeta(srv2);
  assert.equal(metaAfterFaultLogout.businessWriteCount, metaAfterLogout.businessWriteCount + 1, '审计故障下登出仍必须推进恢复保护计数');
  const manifestAfterFaultLogout = readStorageManifest(manifestPath);
  assert.equal(manifestAfterFaultLogout.businessWriteCount, metaAfterFaultLogout.businessWriteCount);
  assert.equal(manifestAfterFaultLogout.lastBusinessWriteId, metaAfterFaultLogout.lastBusinessWriteId);
  assert.ok(srv2.server.auth.getPendingAuditCompensations().some(c => c.compensationId === loFault.data.auditCompensationId));

  // 审计故障下重复登出 s2 -> 不再推进指纹
  const loFaultRepeat = await srv2.call('/api/auth/logout', {}, bearer(s2.token));
  assert.equal(loFaultRepeat.status, 200);
  assert.equal(loFaultRepeat.data.revoked, false);
  assert.equal(readOrgMeta(srv2).businessWriteCount, metaAfterFaultLogout.businessWriteCount);
  srv2.server.sqliteService.db.exec('DROP TRIGGER trg_r2_logout_audit_fault;');
  await srv2.close();

  // 5) 用登出前的历史副本替换 DB -> 启动被恢复保护指纹闸门拒绝 ERR_SQLITE_STATE_REGRESSION，不得复活已登出会话
  const liveBackupPath = join(dir, 'live-after-logout.sqlite');
  copyFileSync(sqlitePath, liveBackupPath);
  copyFileSync(snapBeforeLogout.backupPath, sqlitePath);
  assert.throws(
    () => createDemoServer({ storageBackend: 'sqlite', sqlitePath, auditLogPath, env }),
    err => err.code === 'ERR_SQLITE_STATE_REGRESSION',
    '主动登出后用历史副本静默替换必须触发 ERR_SQLITE_STATE_REGRESSION'
  );
  copyFileSync(liveBackupPath, sqlitePath);

  // 6) 即使走授权 --sync-manifest 正式历史恢复回登出前副本，恢复也会强制吊销历史会话，旧登出会话绝不复活
  const syncedRestore = runSqliteRestore({
    from: snapBeforeLogout.backupPath,
    target: sqlitePath,
    backupDir,
    syncManifest: true,
    now: new Date('2026-12-30T03:15:00.000Z'),
  });
  assert.equal(syncedRestore.ok, true);
  assert.ok(syncedRestore.securityInvalidation.invalidatedSessionsCount >= 2);
  const srv3 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  assert.equal((await srv3.call('/api/auth/me', undefined, bearer(s1.token))).status, 401);
  assert.equal((await srv3.call('/api/auth/me', undefined, bearer(s2.token))).status, 401);
  await srv3.close();
});

// ============================================================================
// 4. P1-09-R2: 审计补偿持久化闭环（重启恢复、幂等去重、脱敏落盘、写入失败可见告警）
// ============================================================================
test('PR19-R2 P1-09-R2 审计补偿持久化闭环：重启加载未完成补偿、flush 幂等去重恰好补录一次、写入失败经 health 明确告警', async t => {
  const dir = makeTempDir(t, 'xunwei-p1-09-r2-');
  const sqlitePath = join(dir, 'p1-09-r2.sqlite');
  const auditLogPath = join(dir, 'p1-09-r2-audit.log');
  const compPath = `${auditLogPath}.compensation.jsonl`;
  const personalUsers = [
    { id: 'usr-c-admin', username: 'comp-admin', passwordHash: hashPassword('CompAdmin#2026'), roles: ['hq_admin'] },
    { id: 'usr-c-s1', username: 'comp-staff-1', passwordHash: hashPassword('CompStaff1#2026'), roleScopes: [{ role: 'store_manager', storeId: 'longxu' }] },
    { id: 'usr-c-s2', username: 'comp-staff-2', passwordHash: hashPassword('CompStaff2#2026'), roleScopes: [{ role: 'store_cashier', storeId: 'longxu' }] },
  ];
  const env = { ...TEST_DEMO_ENV, DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) };

  // 1) 故障注入 -> 产生登出与管理员撤销补偿并落盘，同时验证补偿文件脱敏且已撤销会话立刻失效
  const srv1 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  const admin = (await srv1.call('/api/auth/login', { username: 'comp-admin', password: 'CompAdmin#2026' })).data;
  const s1 = (await srv1.call('/api/auth/login', { username: 'comp-staff-1', password: 'CompStaff1#2026' })).data;
  const s2 = (await srv1.call('/api/auth/login', { username: 'comp-staff-2', password: 'CompStaff2#2026' })).data;

  srv1.server.sqliteService.db.exec(`
    CREATE TRIGGER trg_r2_comp_fault
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'fault with password=SuperSecret#999 and token=tok_leak_123456');
    END;
  `);

  const loRes = await srv1.call('/api/auth/logout', {}, bearer(s1.token));
  assert.equal(loRes.status, 200);
  assert.equal(loRes.data.auditRecorded, false);
  assert.equal(loRes.data.auditCompensationPersisted, true);
  const loCompId = loRes.data.auditCompensationId;

  const revRes = await srv1.call('/api/hq/sessions/revoke', {
    userId: 'usr-c-s2',
    reason: 'urgent_revoke_password=DoNotLeak#888',
  }, bearer(admin.token));
  assert.equal(revRes.status, 200);
  assert.equal(revRes.data.auditRecorded, false);
  assert.equal(revRes.data.auditCompensationPersisted, true);
  const revCompId = revRes.data.auditCompensationId;

  // 校验补偿文件已落盘且遵循脱敏规范（不含明文密码/令牌）
  assert.equal(existsSync(compPath), true);
  const rawCompText = readFileSync(compPath, 'utf8');
  assert.doesNotMatch(rawCompText, /SuperSecret#999/);
  assert.doesNotMatch(rawCompText, /tok_leak_123456/);
  assert.doesNotMatch(rawCompText, /DoNotLeak#888/);
  assert.match(rawCompText, /\[REDACTED\]/);
  await srv1.close();

  // 2) 模拟进程重启（全新服务实例重读持久化补偿文件）-> 已撤销会话仍失效，未完成补偿自动进入待处理队列
  const srv2 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(s1.token))).status, 401, '重启后已登出会话不得复活');
  assert.equal((await srv2.call('/api/auth/me', undefined, bearer(s2.token))).status, 401, '重启后已撤销会话不得复活');

  const loadedPending = srv2.server.auth.getPendingAuditCompensations();
  assert.equal(loadedPending.length, 2, '重启必须从持久化补偿文件恢复 2 条未完成补偿');
  assert.ok(loadedPending.some(c => c.compensationId === loCompId && c.action === 'auth.logout'));
  assert.ok(loadedPending.some(c => c.compensationId === revCompId && c.action === 'auth.session.revoke'));

  const healthLoaded = await srv2.call('/api/health');
  assert.equal(healthLoaded.status, 200);
  assert.equal(healthLoaded.data.audit.compensation.loadedFromDiskCount, 2);
  assert.equal(healthLoaded.data.audit.compensation.pendingCount, 2);

  // 3) 审计存储恢复 -> 首次 flush 补录恰好一次，处理状态持久化落盘
  srv2.server.sqliteService.db.exec('DROP TRIGGER trg_r2_comp_fault;');
  const flush1 = srv2.server.auth.flushAuditCompensations();
  assert.equal(flush1.flushed, 2);
  assert.equal(flush1.remaining, 0);
  assert.equal(flush1.persistFailed, 0);

  const countCompRows = srv => srv.server.sqliteService.db.get(
    "SELECT COUNT(*) AS cnt FROM audit_logs WHERE id IN (?, ?)",
    [`comp:${loCompId}`, `comp:${revCompId}`]
  ).cnt;
  assert.equal(countCompRows(srv2), 2, '每条补偿应恰好补录一条 audit_logs 记录');

  const compEntriesAfterFlush = readFileSync(compPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(compEntriesAfterFlush.some(e => e.compensationId === loCompId && e.status === 'flushed'));
  assert.ok(compEntriesAfterFlush.some(e => e.compensationId === revCompId && e.status === 'flushed'));

  // 4) 同实例再次 flush -> 幂等去重，不产生重复审计
  const flush2 = srv2.server.auth.flushAuditCompensations();
  assert.equal(flush2.flushed, 0);
  assert.equal(flush2.remaining, 0);
  assert.equal(countCompRows(srv2), 2);
  await srv2.close();

  // 5) 再次重启新实例 -> 已处理项不再进入待处理队列，再次 flush 也不重复补录
  const srv3 = await startTestServer(t, { storageBackend: 'sqlite', sqlitePath, auditLogPath, env });
  assert.equal(srv3.server.auth.getPendingAuditCompensations().length, 0, '已处理补偿重启后不得再次进入待处理队列');
  const flush3 = srv3.server.auth.flushAuditCompensations();
  assert.equal(flush3.flushed, 0);
  assert.equal(flush3.remaining, 0);
  assert.equal(countCompRows(srv3), 2, '重启后再 flush 不得产生重复审计');
  await srv3.close();

  // 6) 补偿持久化写入失败（注入不可写路径：将普通文件作为父目录触发 ENOTDIR）-> 告警状态经 /api/health 与接口返回清晰可见
  const failDir = makeTempDir(t, 'xunwei-p1-09-r2-ro-');
  const failSqlitePath = join(failDir, 'fail-comp.sqlite');
  const failAuditPath = join(failDir, 'audit.log');
  const blockingFile = join(failDir, 'not-a-directory');
  writeFileSync(blockingFile, 'occupied', 'utf8');
  const impossibleCompPath = join(blockingFile, 'compensation.jsonl');

  const srvFail = await startTestServer(t, {
    storageBackend: 'sqlite',
    sqlitePath: failSqlitePath,
    auditLogPath: failAuditPath,
    compensationLogPath: impossibleCompPath,
    env,
  });
  const sFail = (await srvFail.call('/api/auth/login', { username: 'comp-staff-1', password: 'CompStaff1#2026' })).data;
  srvFail.server.sqliteService.db.exec(`
    CREATE TRIGGER trg_r2_comp_write_fail
    BEFORE INSERT ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'audit_db_down');
    END;
  `);

  const loFailPersist = await srvFail.call('/api/auth/logout', {}, bearer(sFail.token));
  assert.equal(loFailPersist.status, 200);
  assert.equal(loFailPersist.data.revoked, true, '即使审计与补偿落盘双故障，会话撤销仍必须生效');
  assert.equal(loFailPersist.data.auditRecorded, false);
  assert.equal(loFailPersist.data.auditCompensationPersisted, false, '补偿落盘失败必须如实返回 persisted=false');
  assert.equal((await srvFail.call('/api/auth/me', undefined, bearer(sFail.token))).status, 401);

  const healthAlert = await srvFail.call('/api/health');
  assert.equal(healthAlert.status, 200);
  assert.equal(healthAlert.data.audit.healthy, false, '补偿持久化失败必须令整体审计健康状态告警');
  assert.equal(healthAlert.data.audit.compensation.healthy, false);
  assert.ok(healthAlert.data.audit.compensation.writeFailCount >= 1);
  assert.ok(healthAlert.data.audit.compensation.consecutiveWriteFailures >= 1);
  assert.ok(healthAlert.data.audit.compensation.lastWriteError);
  assert.ok(healthAlert.data.audit.compensation.lastWriteFailureAt);
  await srvFail.close();
});

// ============================================================================
// 5. R2-N01: 审计员（auditor）账号凭证与状态治理（统一高权限角色目录 + JSON/SQLite 双后端）
// ============================================================================
test('PR19-R2 R2-N01 auditor 账号治理：高权限角色目录单一来源、hq_admin 禁重置/停用/建/改 auditor、hq_security 可独立治理（JSON + SQLite）', async t => {
  // 1) 静态单一真源核验：PRIVILEGED_ROLES 全部角色均归属高权/财务独立治理，无遗漏
  assert.ok(PRIVILEGED_ROLES.includes('auditor'));
  for (const role of PRIVILEGED_ROLES) {
    const expectedPerm = FINANCE_CONTROLLED_ROLES.includes(role)
      ? 'auth:manage_finance_roles'
      : 'auth:grant_privileged_roles';
    assert.equal(requiredPermissionForRoleGovernance(role), expectedPerm, `${role} 角色治理权限应与统一目录一致`);
    assert.equal(requiredPermissionForTargetUserGovernance([{ role }]), expectedPerm, `${role} 目标用户治理权限应与统一目录一致`);
  }
  assert.equal(requiredPermissionForTargetUserGovernance([], { userType: 'auditor' }), 'auth:grant_privileged_roles');

  // 2) JSON 与 SQLite 双后端端到端回归
  for (const backend of ['json', 'sqlite']) {
    const dir = makeTempDir(t, `xunwei-r2-n01-${backend}-`);
    const sqlitePath = backend === 'sqlite' ? join(dir, 'auditor-gov.sqlite') : undefined;
    const personalUsers = [
      { id: 'usr-n01-admin', username: 'n01-admin', passwordHash: hashPassword('N01Admin#2026'), roles: ['hq_admin'] },
      { id: 'usr-n01-sec', username: 'n01-sec', passwordHash: hashPassword('N01Sec#2026'), roles: ['hq_security'] },
      { id: 'usr-n01-aud', username: 'n01-auditor', passwordHash: hashPassword('N01Auditor#2026'), roles: ['auditor'] },
      { id: 'usr-n01-kit', username: 'n01-kitchen', passwordHash: hashPassword('N01Kitchen#2026'), roleScopes: [{ role: 'store_kitchen', storeId: 'longxu' }] },
    ];
    const { call } = await startTestServer(t, {
      storageBackend: backend,
      sqlitePath,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1', WECHAT_MOCK: '1', AUTH_USERS_JSON: JSON.stringify(personalUsers) },
    });

    const admin = (await call('/api/auth/login', { username: 'n01-admin', password: 'N01Admin#2026' })).data;
    const sec = (await call('/api/auth/login', { username: 'n01-sec', password: 'N01Sec#2026' })).data;
    const aud = (await call('/api/auth/login', { username: 'n01-auditor', password: 'N01Auditor#2026' })).data;
    assert.ok(admin.token && sec.token && aud.token);

    // 先给 auditor 绑定微信，验证代解绑入口也走同一高权治理口径
    const inv = await call('/api/hq/wechat/invites', { targetUserId: 'usr-n01-aud', expiresInSeconds: 300 }, bearer(admin.token));
    assert.equal(inv.status, 201);
    assert.equal((await call('/api/auth/wechat/bind-staff', { inviteToken: inv.data.inviteToken, code: 'n01-aud-wx' }, bearer(aud.token))).status, 200);

    // A) 普通 hq_admin 不得创建/授权/撤销/重置密码/停用/代解绑 auditor
    assert.equal((await call('/api/hq/users', {
      username: 'rogue-auditor',
      password: 'RogueAuditor#2026',
      roles: ['auditor'],
    }, bearer(admin.token))).status, 403, `${backend}: hq_admin 不得创建 auditor`);

    assert.equal((await call('/api/hq/users/usr-n01-aud/roles/revoke', { role: 'auditor' }, bearer(admin.token))).status, 403, `${backend}: hq_admin 不得撤销 auditor 角色`);
    assert.equal((await call('/api/hq/users/usr-n01-aud/roles/grant', { role: 'auditor' }, bearer(admin.token))).status, 403, `${backend}: hq_admin 不得授予 auditor 角色`);

    const adminResetAud = await call('/api/hq/users/usr-n01-aud/password', { password: 'AdminHijackAud#99' }, bearer(admin.token));
    assert.equal(adminResetAud.status, 403, `${backend}: hq_admin 不得独立重置 auditor 密码`);
    assert.equal(adminResetAud.data.code, 'PERMISSION_DENIED');

    const adminDisableAud = await call('/api/hq/users/usr-n01-aud/disable', { reason: 'admin_try_disable_auditor' }, bearer(admin.token));
    assert.equal(adminDisableAud.status, 403, `${backend}: hq_admin 不得独立停用 auditor 账号`);
    assert.equal(adminDisableAud.data.code, 'PERMISSION_DENIED');

    const adminUnbindAud = await call('/api/auth/wechat/unbind-staff', { userId: 'usr-n01-aud' }, bearer(admin.token));
    assert.equal(adminUnbindAud.status, 403, `${backend}: hq_admin 不得独立代解绑 auditor 微信身份`);

    // 确认 auditor 原会话与原密码完全不受影响
    assert.equal((await call('/api/auth/me', undefined, bearer(aud.token))).status, 200);
    assert.equal((await call('/api/hq/audit', undefined, bearer(aud.token))).status, 200);

    // B) 普通员工账号仍归属 auth:manage_users，hq_admin 可正常改密/停用（不误伤正常边界）
    assert.equal((await call('/api/hq/users/usr-n01-kit/password', { password: 'AdminResetKit#99' }, bearer(admin.token))).status, 200);
    assert.equal((await call('/api/hq/users/usr-n01-kit/disable', { reason: 'staff_left' }, bearer(admin.token))).status, 200);

    // C) 具独立高权治理权限的 hq_security（auth:grant_privileged_roles）可执行 auditor 密码重置、代解绑、角色变更与停用
    const secUnbindAud = await call('/api/auth/wechat/unbind-staff', { userId: 'usr-n01-aud' }, bearer(sec.token));
    assert.equal(secUnbindAud.status, 200, `${backend}: hq_security 应可代解绑 auditor 微信`);
    assert.equal(secUnbindAud.data.revokedCount, 1);

    const secResetAud = await call('/api/hq/users/usr-n01-aud/password', { password: 'SecApprovedAud#99' }, bearer(sec.token));
    assert.equal(secResetAud.status, 200, `${backend}: hq_security 应可重置 auditor 密码`);
    assert.equal((await call('/api/auth/me', undefined, bearer(aud.token))).status, 401, `${backend}: 重置密码后旧 auditor 会话应失效`);

    const audRelogin = await call('/api/auth/login', { username: 'n01-auditor', password: 'SecApprovedAud#99' });
    assert.equal(audRelogin.status, 200, `${backend}: 新密码应可登录 auditor`);

    const secDisableAud = await call('/api/hq/users/usr-n01-aud/disable', { reason: 'sec_approved_disable' }, bearer(sec.token));
    assert.equal(secDisableAud.status, 200, `${backend}: hq_security 应可停用 auditor 账号`);
    assert.equal((await call('/api/auth/me', undefined, bearer(audRelogin.data.token))).status, 401);
    const audAfterDisable = await call('/api/auth/login', { username: 'n01-auditor', password: 'SecApprovedAud#99' });
    assert.equal(audAfterDisable.status, 403);
    assert.equal(audAfterDisable.data.code, 'USER_DISABLED');
  }
});
