import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';

import { beijingIso, createAuditLogger, maskIdentifier, sanitizeDetail } from '../server/audit.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hefen-audit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startAuditedServer(t, { auditLogPath, initial = '2026-12-28T02:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' } }) {
  let time = new Date(initial);
  const server = createDemoServer({
    db: null,
    now: () => time,
    env,
    auditLogPath,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const setTime = iso => { time = new Date(iso); };
  const call = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, body === undefined
      ? { headers }
      : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { origin, setTime, call };
}

test('XW-505 审计日志单元：目录自动创建与 0700/0600 权限、北京时间 ISO、脱敏剥离密码/token/请求体', t => {
  const dir = makeTempDir(t);
  const nestedLog = join(dir, 'nested', 'sub', 'audit.log');
  assert.equal(existsSync(join(dir, 'nested')), false);

  const fixed = new Date('2026-12-28T09:30:45.678Z'); // 17:30:45.678 +08:00
  assert.equal(beijingIso(fixed), '2026-12-28T17:30:45.678+08:00');

  const logger = createAuditLogger({ filePath: nestedLog, now: () => fixed });
  const ok1 = logger.log({
    session: { role: 'hq', username: 'fixture-hq-actor' },
    action: 'test.sensitive',
    target: 'order:123',
    detail: {
      note: 'ok',
      password: 'super-secret-password',
      token: 'abcdef0123456789',
      authorization: 'Bearer xyz',
      rawBody: '{"secret":true}',
      session_key: 'wx-session-key-val',
      AppSecret: 'wx-app-secret-val',
      nested: { pwd: 'hidden', safe: 42 },
    },
  });
  const ok2 = logger.log({
    session: null,
    action: 'test.anon',
    target: 'session',
    detail: { attempt: 1 },
  });

  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(existsSync(nestedLog), true);

  if (process.platform !== 'win32') {
    assert.equal(statSync(dirname(nestedLog)).mode & 0o777, 0o700, '审计目录权限应为 0700');
    assert.equal(statSync(nestedLog).mode & 0o777, 0o600, '审计日志文件权限应为 0600');
  }

  const raw = readFileSync(nestedLog, 'utf8');
  assert.doesNotMatch(raw, /super-secret-password/);
  assert.doesNotMatch(raw, /abcdef0123456789/);
  assert.doesNotMatch(raw, /Bearer xyz/);
  assert.doesNotMatch(raw, /hidden/);
  assert.doesNotMatch(raw, /wx-session-key-val/);
  assert.doesNotMatch(raw, /wx-app-secret-val/);

  const lines = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ts, '2026-12-28T17:30:45.678+08:00');
  assert.equal(lines[0].actor, 'hq/fixture-hq-actor');
  assert.equal(lines[0].action, 'test.sensitive');
  assert.deepEqual(lines[0].detail, { note: 'ok', nested: { safe: 42 } });
  assert.equal(lines[1].actor, 'anonymous');

  const cleaned = sanitizeDetail({ password: 'x', userToken: 'y', amountFen: 1800 });
  assert.deepEqual(cleaned, { amountFen: 1800 });

  const health = logger.getHealth();
  assert.equal(health.enabled, true);
  assert.equal(health.healthy, true);
  assert.equal(health.writeCount, 2);
  assert.equal(health.failCount, 0);
});

test('XW-505 敏感操作全链路审计：登录成功/失败、登出、结算、采购审批通过/驳回、退款、营业开关', async t => {
  const dir = makeTempDir(t);
  // 故意使用尚未创建的深层目录，验证服务自动创建审计目录
  const auditPath = join(dir, 'missing-audit-dir', 'audit.log');
  assert.equal(existsSync(join(dir, 'missing-audit-dir')), false);

  const { call, setTime } = await startAuditedServer(t, {
    auditLogPath: auditPath,
    initial: '2026-12-28T02:00:00Z', // 北京时间 2026-12-28 10:00:00
  });

  const badPassword = 'wrong-secret-pass-9988';

  // 1) 登录失败（无 session -> anonymous）
  const badLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: badPassword,
  });
  assert.equal(badLogin.status, 401);

  // 2) 登录成功（门店 + 总部）
  const storeLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(storeLogin.status, 200);
  const storeAuth = { authorization: 'Bearer ' + storeLogin.data.token };

  const hqLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(hqLogin.status, 200);
  const hqAuth = { authorization: 'Bearer ' + hqLogin.data.token };

  // 3) 门店营业开关变更（关店 -> 重新开店）
  const closeRes = await call('/api/store/status', { isOpen: false }, storeAuth);
  assert.equal(closeRes.status, 200);
  const reopenRes = await call('/api/store/status', { isOpen: true }, storeAuth);
  assert.equal(reopenRes.status, 200);

  // 4) 采购审批通过 + 驳回
  const po1 = await call('/api/procurement', {
    requestId: 'audit-po-approve-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, storeAuth);
  assert.equal(po1.status, 200);
  const approveRes = await call(`/api/supply/orders/${po1.data.id}/approval`, {
    action: 'approve',
    reason: '同意采购',
  }, hqAuth);
  assert.equal(approveRes.status, 200);

  const po2 = await call('/api/procurement', {
    requestId: 'audit-po-reject-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, storeAuth);
  assert.equal(po2.status, 200);
  const rejectReasonText = '库存尚足暂缓';
  const rejectRes = await call(`/api/supply/orders/${po2.data.id}/approval`, {
    action: 'reject',
    reason: rejectReasonText,
  }, hqAuth);
  assert.equal(rejectRes.status, 200);

  // 5) 退款
  const orderRes = await call('/api/orders', {
    storeId: 'longxu',
    clientId: 'audit-client-001',
    requestId: 'audit-order-001',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(orderRes.status, 200);
  const payRes = await call(`/api/orders/${orderRes.data.id}/pay`, { clientId: 'audit-client-001' });
  assert.equal(payRes.status, 200);
  const refundRes = await call(`/api/orders/${orderRes.data.id}/refund`, {}, storeAuth);
  assert.equal(refundRes.status, 200);

  // 6) 总部结算批次生成（seedState 有昨日已完成单，今日可直接结算；跨越 1h 超过 30min 闲置超时后重新登录）
  setTime('2026-12-28T03:00:00Z');
  const hqRelogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  assert.equal(hqRelogin.status, 200);
  const hqAuth2 = { authorization: 'Bearer ' + hqRelogin.data.token };
  const storeRelogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(storeRelogin.status, 200);
  const storeAuth2 = { authorization: 'Bearer ' + storeRelogin.data.token };
  const settleRes = await call('/api/hq/settle', { date: '2026-12-28' }, hqAuth2);
  assert.equal(settleRes.status, 200);
  assert.ok(settleRes.data.batches.length >= 1);

  // 7) 登出（带会话 + 无会话匿名）
  const logoutStore = await call('/api/auth/logout', {}, storeAuth2);
  assert.equal(logoutStore.status, 200);
  const logoutAnon = await call('/api/auth/logout', {});
  assert.equal(logoutAnon.status, 200);

  // 校验审计日志文件自动创建且记录完整
  assert.equal(existsSync(auditPath), true);
  const rawLog = readFileSync(auditPath, 'utf8');

  // 绝不包含密码原文、会话 token、审批备注自由文本原文或 password/token 字段
  assert.doesNotMatch(rawLog, new RegExp(badPassword));
  assert.doesNotMatch(rawLog, new RegExp(DEMO_CREDENTIALS.hq.pass));
  assert.doesNotMatch(rawLog, new RegExp(DEMO_CREDENTIALS.stores.longxu.pass));
  assert.doesNotMatch(rawLog, new RegExp(storeLogin.data.token));
  assert.doesNotMatch(rawLog, new RegExp(hqLogin.data.token));
  assert.doesNotMatch(rawLog, /库存尚足暂缓/);
  assert.doesNotMatch(rawLog, /同意采购/);
  assert.doesNotMatch(rawLog, /"password"\s*:/i);
  assert.doesNotMatch(rawLog, /"token"\s*:/i);

  const records = rawLog.trim().split('\n').map(line => JSON.parse(line));
  for (const rec of records) {
    assert.match(rec.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00$/);
    assert.equal(typeof rec.actor, 'string');
    assert.equal(typeof rec.action, 'string');
    assert.equal(typeof rec.target, 'string');
    assert.equal(typeof rec.detail, 'object');
  }

  const findAction = (action, pred = () => true) => records.find(r => r.action === action && pred(r));

  const rFail = findAction('auth.login.failure');
  assert.ok(rFail);
  assert.equal(rFail.actor, 'anonymous');
  assert.equal(rFail.detail.status, 401);
  assert.equal(rFail.detail.username, undefined, '登录失败不得记录用户名原文');
  assert.equal(rFail.detail.usernameDigest, maskIdentifier(DEMO_CREDENTIALS.hq.user));

  const rStoreOk = findAction('auth.login.success', r => r.actor === `store/${DEMO_CREDENTIALS.stores.longxu.user}`);
  assert.ok(rStoreOk);
  assert.equal(rStoreOk.target, 'store:longxu');

  const rHqOk = findAction('auth.login.success', r => r.actor === `hq/${DEMO_CREDENTIALS.hq.user}`);
  assert.ok(rHqOk);
  assert.equal(rHqOk.target, 'role:hq');

  const rClose = findAction('store.status.change', r => r.detail.isOpen === false);
  assert.ok(rClose);
  assert.equal(rClose.actor, `store/${DEMO_CREDENTIALS.stores.longxu.user}`);
  assert.equal(rClose.target, 'store:longxu');
  assert.equal(rClose.detail.previousIsOpen, true);

  const rApprove = findAction('supply.approval.approve');
  assert.ok(rApprove);
  assert.equal(rApprove.actor, `hq/${DEMO_CREDENTIALS.hq.user}`);
  assert.equal(rApprove.target, `supply_order:${po1.data.id}`);
  assert.equal(rApprove.detail.orderId, po1.data.id);
  assert.equal(rApprove.detail.approvalStatus, 'approved');
  assert.equal(rApprove.detail.reason, undefined);
  assert.equal(rApprove.detail.hasReason, true);
  assert.equal(rApprove.detail.reasonLength, '同意采购'.length);

  const rReject = findAction('supply.approval.reject');
  assert.ok(rReject);
  assert.equal(rReject.actor, `hq/${DEMO_CREDENTIALS.hq.user}`);
  assert.equal(rReject.target, `supply_order:${po2.data.id}`);
  assert.equal(rReject.detail.orderId, po2.data.id);
  assert.equal(rReject.detail.approvalStatus, 'rejected');
  assert.equal(rReject.detail.reason, undefined, '审批驳回备注原文不得入审计日志');
  assert.equal(rReject.detail.hasReason, true);
  assert.equal(rReject.detail.reasonLength, rejectReasonText.length);

  const rRefund = findAction('order.refund');
  assert.ok(rRefund);
  assert.equal(rRefund.actor, `store/${DEMO_CREDENTIALS.stores.longxu.user}`);
  assert.equal(rRefund.target, `order:${orderRes.data.id}`);
  assert.equal(rRefund.detail.orderId, orderRes.data.id);
  assert.equal(rRefund.detail.totalFen, orderRes.data.totalFen);

  const rSettle = findAction('hq.settle');
  assert.ok(rSettle);
  assert.equal(rSettle.actor, `hq/${DEMO_CREDENTIALS.hq.user}`);
  assert.equal(rSettle.target, 'settlement:2026-12-28');
  assert.equal(rSettle.detail.simulated, true);
  assert.ok(rSettle.detail.batchCount >= 1);

  const rLogoutStore = findAction('auth.logout', r => r.actor === `store/${DEMO_CREDENTIALS.stores.longxu.user}`);
  assert.ok(rLogoutStore);
  assert.equal(rLogoutStore.detail.hadSession, true);

  const rLogoutAnon = findAction('auth.logout', r => r.actor === 'anonymous');
  assert.ok(rLogoutAnon);
  assert.equal(rLogoutAnon.detail.hadSession, false);

  // 健康检查接口保持向后兼容并暴露 audit 状态
  const healthRes = await call('/api/health');
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.mode, 'simulation');
  assert.equal(healthRes.data.businessDate, '2026-12-28');
  assert.equal(healthRes.data.audit.enabled, true);
  assert.equal(healthRes.data.audit.healthy, true);
  assert.equal(healthRes.data.audit.failCount, 0);
  assert.ok(healthRes.data.audit.writeCount >= 10);
});

test('P1-04 审计白名单与深度脱敏：敏感串放在用户名、审批备注与嵌套对象均不原样落盘', async t => {
  const dir = makeTempDir(t);
  const auditPath = join(dir, 'sensitive-audit', 'audit.log');

  const { call } = await startAuditedServer(t, {
    auditLogPath: auditPath,
    initial: '2026-12-28T02:00:00Z',
  });

  const sensitiveSamples = [
    'session_key=wx_sess_secret_9911',
    'AppSecret=wx_app_sec_7788',
    'token=live_token_5566',
    'password=plain_pwd_3344',
    '110101199001011234',
    '13812345678',
  ];

  // 1) 敏感串放进登录失败用户名和未知 storeId
  for (const sample of sensitiveSamples) {
    const res = await call('/api/auth/store/login', {
      storeId: `bad-${sample}`,
      username: sample,
      password: 'wrong-password',
    });
    assert.equal(res.status, 401);
  }

  // 2) 敏感串放进采购审批备注
  const storeLogin = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  const hqLogin = await call('/api/auth/hq/login', {
    username: DEMO_CREDENTIALS.hq.user,
    password: DEMO_CREDENTIALS.hq.pass,
  });
  const po = await call('/api/procurement', {
    requestId: 'audit-sensitive-po-001',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, { authorization: 'Bearer ' + storeLogin.data.token });
  assert.equal(po.status, 200);

  const sensitiveReason = '联系13812345678 身份证110101199001011234 AppSecret=wx_app_sec_7788 session_key=wx_sess_secret_9911';
  const rejectRes = await call(`/api/supply/orders/${po.data.id}/approval`, {
    action: 'reject',
    reason: sensitiveReason,
  }, { authorization: 'Bearer ' + hqLogin.data.token });
  assert.equal(rejectRes.status, 200);

  // 3) 敏感串放进嵌套对象/数组，直接调用 logger 验证正则兜底 + 敏感键剔除 + 白名单截断
  const nestedLogPath = join(dir, 'nested-audit', 'audit.log');
  const logger = createAuditLogger({ filePath: nestedLogPath });
  logger.log({
    action: 'custom.nested',
    target: 'user:13812345678',
    detail: {
      session_key: 'wx_sess_key_direct',
      AppSecret: 'wx_app_secret_direct',
      nested: {
        deepNote: '联系人手机 13912345678 证件 45040319881225123X token=abc998877 password=mySecret99 session_key=sk_12345 AppSecret=as_67890',
        arr: ['Bearer topSecretToken123', '138-1234-5678', 'ok-value'],
        phone: '13600001111',
        idCard: '310101199202021234',
      },
    },
  });
  // 已注册事件额外字段必须被白名单丢弃
  logger.log({
    action: 'supply.approval.reject',
    target: 'supply_order:fake-id',
    detail: {
      orderId: 'fake-id',
      orderNumber: 'CG261228-0099',
      storeId: 'longxu',
      decision: 'reject',
      approvalStatus: 'rejected',
      hasReason: true,
      reasonLength: 10,
      totalFen: 5000,
      reason: '不应出现的自由文本备注',
      extraFreeText: '也不应出现',
    },
  });

  const serverRaw = readFileSync(auditPath, 'utf8');
  for (const needle of [
    'wx_sess_secret_9911',
    'wx_app_sec_7788',
    'live_token_5566',
    'plain_pwd_3344',
    '110101199001011234',
    '13812345678',
  ]) {
    assert.doesNotMatch(serverRaw, new RegExp(needle), `服务端审计日志不得原样落盘敏感串: ${needle}`);
  }

  const nestedRaw = readFileSync(nestedLogPath, 'utf8');
  for (const needle of [
    'wx_sess_key_direct',
    'wx_app_secret_direct',
    '13812345678',
    '13912345678',
    '45040319881225123X',
    'abc998877',
    'mySecret99',
    'sk_12345',
    'as_67890',
    'topSecretToken123',
    '138-1234-5678',
    '13600001111',
    '310101199202021234',
    '不应出现的自由文本备注',
    '也不应出现',
  ]) {
    assert.doesNotMatch(nestedRaw, new RegExp(needle), `嵌套审计日志不得原样落盘敏感串: ${needle}`);
  }
  const nestedLines = nestedRaw.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(nestedLines[0].detail.nested.arr[2], 'ok-value');
  assert.equal(nestedLines[1].detail.reason, undefined);
  assert.equal(nestedLines[1].detail.extraFreeText, undefined);
  assert.equal(nestedLines[1].detail.orderId, 'fake-id');
});

test('XW-505 / P1-04 审计写入失败不得阻断业务：捕获异常、console.error 并递增失败计数与健康状态', async t => {
  const dir = makeTempDir(t);
  // 制造非法路径：把父路径建成普通文件，导致 mkdir/append 失败
  const blockingFile = join(dir, 'not-a-directory');
  writeFileSync(blockingFile, 'blocker', 'utf8');
  const impossibleAuditPath = join(blockingFile, 'audit.log');

  const errors = [];
  const origConsoleError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  t.after(() => { console.error = origConsoleError; });

  const { call } = await startAuditedServer(t, {
    auditLogPath: impossibleAuditPath,
  });

  // 初始健康状态：尚未发生失败
  const health0 = await call('/api/health');
  assert.equal(health0.status, 200);
  assert.equal(health0.data.mode, 'simulation');
  assert.equal(health0.data.audit.failCount, 0);
  assert.equal(health0.data.audit.healthy, true);

  // 尽管审计日志写入必然失败，登录与门店开关变更仍必须正常完成
  const loginRes = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(loginRes.status, 200);
  assert.ok(loginRes.data.token);

  const health1 = await call('/api/health');
  assert.equal(health1.data.audit.failCount, 1);
  assert.equal(health1.data.audit.consecutiveFailures, 1);
  assert.equal(health1.data.audit.healthy, false);
  assert.ok(health1.data.audit.lastError);
  assert.ok(health1.data.audit.lastFailureAt);

  const statusRes = await call(
    '/api/store/status',
    { isOpen: false },
    { authorization: 'Bearer ' + loginRes.data.token }
  );
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.isOpen, false);

  const health2 = await call('/api/health');
  assert.equal(health2.data.audit.failCount, 2, '每次审计写入失败后 failCount 应准确递增');
  assert.equal(health2.data.audit.consecutiveFailures, 2);
  assert.equal(health2.data.audit.healthy, false);

  assert.ok(errors.length >= 2, '审计写入失败应调用 console.error 记录错误');
  assert.match(errors[0], /\[audit\]/);
});
