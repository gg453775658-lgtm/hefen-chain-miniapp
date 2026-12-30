import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';

import { beijingIso, createAuditLogger, maskIdentifier, sanitizeDetail, trustedSystemAuditReference } from '../server/audit.mjs';
import { hashPassword } from '../server/auth.mjs';
import { emptyState, createOrder, payOrder, settle } from '../server/model.mjs';
import { reserveRetail, consumeRetail } from '../server/inventory.mjs';
import { importJsonToSqlite } from '../server/db/import-json.mjs';
import { createAuditRepository } from '../server/db/repositories/audit.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hefen-audit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startAuditedServer(t, { auditLogPath, initial = '2026-12-28T02:00:00Z', env = { ...TEST_DEMO_ENV, DEMO_MODE: '1' }, storageBackend = 'json', sqlitePath, seed = true }) {
  let time = new Date(initial);
  const server = createDemoServer({
    db: null,
    now: () => time,
    env,
    auditLogPath, storageBackend, sqlitePath, seed,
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
  return { origin, setTime, call, server };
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

// Synthetic UUIDv4 generated by the real business path under deterministic
// test-only randomness. Its hyphen-separated numeric portion resembles the
// existing free-text phone rule; all values are local [示例], not real data.
const fixtureResourceId = n => `${(n%65536).toString(16).padStart(4,'0')}a139-1234-4567-8abc-${n.toString(16).padStart(12,'0')}`;
const resourcePhoneFragment = '139-1234-4567';
function assertSyntheticResourceId(id) {
  assert.match(id,/^[0-9a-f]{4}a139-1234-4567-8abc-[0-9a-f]{12}$/);
  assert.ok(id.includes(resourcePhoneFragment));
}

test('审计资源保全仅接受真实服务端标记与动作/目标/白名单字段精确一致，普通自由文本及伪造结构不豁免',t=>{
  const dir=makeTempDir(t),file=join(dir,'typed-audit.log');
  const logger=createAuditLogger({filePath:file}),id=fixtureResourceId(1),other=fixtureResourceId(2);
  const resourceReference=trustedSystemAuditReference('purchase_order',id);
  const detail={orderId:id,orderNumber:id,storeId:'longxu',reason:'[示例] 自由备注',
    password:'fixture-audit-sensitive',extraFreeText:id};
  logger.log({action:'supply.approval.approve',target:'supply_order:'+id,detail,resourceReference,
    actor:'[示例] '+id});
  // All these records are ordinary unverified input even when a string looks
  // exactly like a system UUID or an allowed action.
  for(const entry of [
    {action:'supply.approval.approve',target:'supply_order:'+id,detail},
    {action:'supply.approval.approve',target:'supply_order:'+id,detail,resourceReference:{type:'purchase_order',id}},
    {action:'order.refund',target:'order:'+id,detail,resourceReference},
    {action:'supply.approval.approve',target:'supply_order:'+other,detail,resourceReference},
    {action:'supply.approval.approve',target:'supply_order:'+id,detail:{...detail,orderId:other},resourceReference},
    {action:'custom.text',target:'path:'+id,detail,resourceReference},
    {action:'supply.approval.self_blocked',target:'supply_order:'+id,detail,resourceReference},
  ])logger.log(entry);
  const rows=readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].target,'supply_order:'+id);
  assert.equal(rows[0].detail.orderId,id);
  assert.ok(!rows[0].actor.includes(resourcePhoneFragment));assert.match(rows[0].actor,/REDACTED_PHONE/);
  assert.ok(!rows[0].detail.orderNumber.includes(resourcePhoneFragment));assert.match(rows[0].detail.orderNumber,/REDACTED_PHONE/);
  assert.equal(rows[0].detail.reason,undefined);assert.equal(rows[0].detail.password,undefined);assert.equal(rows[0].detail.extraFreeText,undefined);
  for(const row of rows.slice(1)){
    assert.doesNotMatch(row.target,/139-1234-4567/);
    assert.doesNotMatch(JSON.stringify(row.detail),/139-1234-4567|fixture-audit-sensitive/);
  }
  assert.equal(trustedSystemAuditReference('order','  '+id),null);
  assert.equal(trustedSystemAuditReference('order',id.replace('-4567-','-3567-')),null);
  assert.equal(trustedSystemAuditReference('user',id),null);
  assert.doesNotMatch(JSON.stringify(sanitizeDetail({orderId:id},'supply.approval.approve')),/139-1234-4567/);
});

for(const backend of ['json','sqlite'])test(`实际${backend}审批/自审拒绝/退款/结算${backend==='sqlite'?'/冲正':''}审计双端系统ID精确保全，非系统自由隐私内容仍掩码`,async t=>{
  const dir=makeTempDir(t),file=join(dir,'typed-flow.log');
  const roles={store:[{role:'store_manager',storeId:'longxu'}],supply:[{role:'hq_supply'}],
    finance:[{role:'hq_finance'}],customer:[{role:'customer'}],
    dual:[{role:'store_manager',storeId:'longxu'},{role:'hq_supply'}]};
  const people=Object.fromEntries(Object.entries(roles).map(([name,roleScopes])=>{
    const password=crypto.randomBytes(24).toString('hex'),username='fixture-audit-id-'+name;
    return [name,{password,registration:{id:'usr-audit-id-'+name,username,displayName:'[示例] '+name,passwordHash:hashPassword(password),roleScopes}}];
  }));
  const {call,setTime,server}=await startAuditedServer(t,{auditLogPath:file,storageBackend:backend,sqlitePath:backend==='sqlite'?join(dir,'typed-flow.sqlite'):undefined,
    seed:false,env:{DEMO_MODE:'1',AUTH_USERS_JSON:JSON.stringify(Object.values(people).map(p=>p.registration))}});
  const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
  const login=async name=>{
    const p=people[name],s=ok(await call('/api/auth/login',{username:p.registration.username,password:p.password}));
    assert.equal(s.userId,p.registration.id);
    return {authorization:'Bearer '+s.token};
  };
  const store=await login('store'),supply=await login('supply'),dual=await login('dual'),customer=await login('customer');
  const requestId=label=>'audit-typed-'+backend+'-'+label;
  const po=async (label,actor)=>ok(await call('/api/procurement',{storeId:'longxu',requestId:requestId(label),items:[{productId:'rice-pho',qty:1}]},actor));
  const order=async label=>ok(await call('/api/orders',{storeId:'longxu',clientId:'audit-typed-client',
    requestId:requestId(label),channel:'mini',diningType:'pickup',items:[{productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:1}]},customer));
  const privateNote='[示例] 联系13812345678 token=fixture-audit-note 证件110101199001011234';
  // Temporary deterministic built-in export applies only to this isolated
  // test process while it executes its own authorized sample operations.
  // Every generated ID is unique; no production injection or override exists.
  const originalUuid=crypto.randomUUID;
  let n=100;
  crypto.randomUUID=()=>fixtureResourceId(++n);syncBuiltinESMExports();
  let approve,reject,own,refunded,settled,rev;
  try {
    approve=await po('approve',store);
    ok(await call('/api/supply/orders/'+approve.id+'/approval',{action:'approve',reason:privateNote},supply));
    reject=await po('reject',store);
    ok(await call('/api/supply/orders/'+reject.id+'/approval',{action:'reject',reason:privateNote},supply));
    own=await po('self',dual);
    assert.equal((await call('/api/supply/orders/'+own.id+'/approval',{action:'approve',reason:privateNote},dual)).status,403);
    refunded=await order('refund');
    ok(await call('/api/orders/'+refunded.id+'/pay',{},customer));
    ok(await call('/api/orders/'+refunded.id+'/refund',{reason:privateNote},store));
    const paid=await order('settle');
    ok(await call('/api/orders/'+paid.id+'/pay',{},customer));
    const unverified=fixtureResourceId(90000);
    assert.equal((await call('/api/supply/orders/'+unverified+'/approval',{action:'approve',reason:privateNote},supply)).status,404);
    setTime('2026-12-29T02:00:00Z');
    const finance=await login('finance');
    settled=ok(await call('/api/hq/settle',{date:'2026-12-29'},finance));
    assert.ok(settled.batches.length>0);
    if(backend==='sqlite'){
      rev=ok(await call('/api/hq/settlements/'+settled.batches[0].id+'/reverse',{reasonCode:'RECONCILIATION_ERROR'},
        {...finance,'idempotency-key':'audit-typed-reverse'})).reversal;
    }
  }finally{crypto.randomUUID=originalUuid;syncBuiltinESMExports();}
  for(const obj of [approve,reject,own,refunded,...settled.batches,...(rev?[rev]:[])])assertSyntheticResourceId(obj.id);
  const raw=readFileSync(file,'utf8');
  const records=raw.trim().split('\n').map(JSON.parse);
  const cases=[['supply.approval.approve','purchase_order','supply_order',approve.id],
    ['supply.approval.reject','purchase_order','supply_order',reject.id],
    ['supply.approval.self_blocked','purchase_order','supply_order',own.id],
    ['order.refund','order','order',refunded.id]];
  for(const [action,type,prefix,id] of cases){
    const rec=records.find(r=>r.action===action);
    assert.ok(rec,action);assert.equal(rec.target,prefix+':'+id);assert.equal(rec.detail.orderId,id);
    if(backend==='sqlite'){
      const dbRec=server.sqliteService.db.get('SELECT * FROM audit_logs WHERE action=? AND target_id=?',[action,id]);
      assert.ok(dbRec,action);assert.equal(dbRec.target_type,type);assert.equal(JSON.parse(dbRec.detail_json).orderId,id);
    }
  }
  const batchIds=settled.batches.map(b=>b.id);
  const settleLog=records.find(r=>r.action==='hq.settle');
  assert.equal(settleLog.target,'settlement:2026-12-29');assert.deepEqual(settleLog.detail.batchIds,batchIds);
  assert.doesNotMatch(raw,/13812345678|fixture-audit-note|110101199001011234/);
  assert.ok(!records.some(r=>r.action==='supply.approval.approve'&&r.detail.orderId===fixtureResourceId(90000)));
  if(backend==='sqlite'){
    const db=server.sqliteService.db;
    const dbSettle=db.get("SELECT * FROM audit_logs WHERE action='hq.settle'");
    assert.deepEqual(JSON.parse(dbSettle.detail_json).batchIds,batchIds);
    const r=records.find(r=>r.action==='hq.settlement.reverse');
    assert.equal(r.target,'settlement-reversal:'+rev.id);assert.equal(r.detail.originalBatchId,rev.originalBatchId);
    const dr=db.get("SELECT * FROM audit_logs WHERE action='hq.settlement.reverse' AND target_id=?",[rev.id]);
    assert.ok(dr);assert.deepEqual([JSON.parse(dr.detail_json).originalBatchId,JSON.parse(dr.detail_json).reversalId],[rev.originalBatchId,rev.id]);
    // Separate local repository negative control: no branded reference means
    // a raw syntactically valid resource string remains ordinary sensitive text.
    const synthetic=fixtureResourceId(90001);
    const auditId=createAuditRepository(db).appendAuditLog({
      organizationId:'org-xunwei',action:'order.refund',targetType:'order',targetId:synthetic,
      actorLabel:privateNote,outcome:'success',detail:{orderId:synthetic,orderNumber:privateNote,phone:'13812345678'},
    });
    const untrusted=db.get('SELECT * FROM audit_logs WHERE id=?',[auditId]);
    assert.doesNotMatch(untrusted.target_id,/139-1234-4567/);
    assert.doesNotMatch(untrusted.detail_json,/139-1234-4567|13812345678|fixture-audit-note|110101199001011234/);
    assert.doesNotMatch(untrusted.actor_label,/13812345678|fixture-audit-note|110101199001011234/);
  }
});

test('历史非UUID原批真实导入并授权模拟冲正：新冲正号精确保留，文件与SQLite对旧批号维持脱敏', async t => {
  const dir = makeTempDir(t);
  const source = join(dir, 'legacy.json'), sqlitePath = join(dir, 'import.sqlite');
  const file = join(dir, 'audit.jsonl');
  const purchasedAt = new Date('2026-12-27T05:00:00Z');
  const clock = new Date('2026-12-28T05:00:00Z');
  const state = emptyState();
  const order = createOrder(state, {
    storeId: 'longxu', channel: 'mini', diningType: 'pickup', clientId: 'example-legacy',
    requestId: 'example-legacy-purchase', items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  }, purchasedAt);
  reserveRetail(state, order, purchasedAt); consumeRetail(state, order, purchasedAt); payOrder(state, order, purchasedAt);
  const [batch] = settle(state, '2026-12-28', clock);
  assert.ok(batch.entries.length > 0);
  const oldId = 'legacy-source-139-1234-4567', importedId = batch.id;
  batch.id = oldId;
  for (const entry of state.ledger) if (entry.allocatedBatchId === importedId) entry.allocatedBatchId = oldId;
  writeFileSync(source, JSON.stringify(state));
  const imported = importJsonToSqlite({ source, dbPath: sqlitePath, now: clock });
  assert.equal(imported.ok, true); assert.equal(imported.imported, true);

  const password = crypto.randomBytes(24).toString('hex');
  const username = 'example-legacy-finance';
  const { call, server } = await startAuditedServer(t, {
    auditLogPath: file, storageBackend: 'sqlite', sqlitePath, seed: false,
    initial: clock.toISOString(),
    env: { DEMO_MODE: '1', AUTH_USERS_JSON: JSON.stringify([{ id: 'usr-legacy-audit-finance', username,
      displayName: '[示例] 历史冲正核对', passwordHash: hashPassword(password), roleScopes: [{role:'hq_finance'}] }]) },
  });
  const db = server.sqliteService.db;
  assert.equal(db.get('SELECT id FROM settlement_batches WHERE id=?', [oldId]).id, oldId);
  const login = await call('/api/auth/login', {username, password});
  assert.equal(login.status, 200); assert.ok(login.data.token);
  const original = crypto.randomUUID;
  let sequence = 301;
  crypto.randomUUID = () => fixtureResourceId(++sequence); syncBuiltinESMExports();
  let rev;
  try {
    const response = await call('/api/hq/settlements/' + encodeURIComponent(oldId) + '/reverse',
      { reasonCode: 'RECONCILIATION_ERROR' },
      { authorization: 'Bearer ' + login.data.token, 'idempotency-key': 'example-legacy-reversal' });
    assert.equal(response.status, 200, JSON.stringify(response.data)); rev = response.data.reversal;
  } finally { crypto.randomUUID = original; syncBuiltinESMExports(); }
  assertSyntheticResourceId(rev.id); assert.equal(rev.originalBatchId, oldId);
  const log = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
    .find(row => row.action === 'hq.settlement.reverse');
  const sql = db.get("SELECT target_id, detail_json FROM audit_logs WHERE action='hq.settlement.reverse' AND target_id=?", [rev.id]);
  assert.ok(log); assert.ok(sql);
  const details = JSON.parse(sql.detail_json);
  assert.equal(log.target, 'settlement-reversal:' + rev.id);
  assert.deepEqual([sql.target_id, details.reversalId], [rev.id, rev.id]);
  for (const safeId of [log.detail.originalBatchId, details.originalBatchId]) {
    assert.equal(safeId, 'legacy-source-[REDACTED_PHONE]');
  }
  const trusted = trustedSystemAuditReference('settlement_reversal', rev.id, { originalBatchId: oldId });
  const repository = createAuditRepository(db);
  const sample = { organizationId:'org-xunwei', action:'hq.settlement.reverse', targetType:'settlement_reversal',
    targetId:rev.id, outcome:'success', detail:{originalBatchId:oldId,reversalId:rev.id},
    resourceReference:trusted };
  // An authoritative primary key is not a blanket exemption for mismatched
  // resources or associations; the entire record falls back on mismatch.
  for (const invalid of [
    { ...sample, detail:{ originalBatchId:oldId+' ',reversalId:rev.id } },
    { ...sample, detail:{ reversalId:rev.id } },
    { ...sample, targetId:fixtureResourceId(999) },
    { ...sample, action:'legacy.wrong' },
    { ...sample, resourceReference:{type:'settlement_reversal', id:rev.id, originalBatchId:oldId} },
  ]) {
    const id = repository.appendAuditLog(invalid);
    const row = db.get('SELECT target_id, detail_json FROM audit_logs WHERE id=?', [id]);
    assert.ok(row.target_id.includes('[REDACTED_PHONE]'));
    assert.ok(!row.detail_json.includes(resourcePhoneFragment));
  }
  assert.equal(trustedSystemAuditReference('settlement_reversal', rev.id, {originalBatchId:'  '}), null);
  assert.equal(trustedSystemAuditReference('settlement_reversal', rev.id, {originalBatchId:'x'.repeat(201)}), null);
});
