import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoServer } from '../server/index.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';
import { beijingIso, createAuditLogger, sanitizeDetail } from '../server/audit.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hefen-audit-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startAuditedServer(t, { auditLogPath, initial = '2026-12-28T02:00:00Z', env = { DEMO_MODE: '1' } }) {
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

test('XW-505 审计日志单元：目录不存在自动创建、北京时间 ISO、脱敏剥离密码/token/请求体', t => {
  const dir = makeTempDir(t);
  const nestedLog = join(dir, 'nested', 'sub', 'audit.log');
  assert.equal(existsSync(join(dir, 'nested')), false);

  const fixed = new Date('2026-12-28T09:30:45.678Z'); // 17:30:45.678 +08:00
  assert.equal(beijingIso(fixed), '2026-12-28T17:30:45.678+08:00');

  const logger = createAuditLogger({ filePath: nestedLog, now: () => fixed });
  const ok1 = logger.log({
    session: { role: 'hq', username: 'hq-demo' },
    action: 'test.sensitive',
    target: 'order:123',
    detail: {
      note: 'ok',
      password: 'super-secret-password',
      token: 'abcdef0123456789',
      authorization: 'Bearer xyz',
      rawBody: '{"secret":true}',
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

  const raw = readFileSync(nestedLog, 'utf8');
  assert.doesNotMatch(raw, /super-secret-password/);
  assert.doesNotMatch(raw, /abcdef0123456789/);
  assert.doesNotMatch(raw, /Bearer xyz/);
  assert.doesNotMatch(raw, /hidden/);

  const lines = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ts, '2026-12-28T17:30:45.678+08:00');
  assert.equal(lines[0].actor, 'hq/hq-demo');
  assert.equal(lines[0].action, 'test.sensitive');
  assert.deepEqual(lines[0].detail, { note: 'ok', nested: { safe: 42 } });
  assert.equal(lines[1].actor, 'anonymous');

  const cleaned = sanitizeDetail({ password: 'x', userToken: 'y', amountFen: 1800 });
  assert.deepEqual(cleaned, { amountFen: 1800 });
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
  const rejectRes = await call(`/api/supply/orders/${po2.data.id}/approval`, {
    action: 'reject',
    reason: '库存尚足暂缓',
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

  // 6) 总部结算批次生成（seedState 有昨日已完成单，今日可直接结算）
  setTime('2026-12-28T03:00:00Z');
  const settleRes = await call('/api/hq/settle', { date: '2026-12-28' }, hqAuth);
  assert.equal(settleRes.status, 200);
  assert.ok(settleRes.data.batches.length >= 1);

  // 7) 登出（带会话 + 无会话匿名）
  const logoutStore = await call('/api/auth/logout', {}, storeAuth);
  assert.equal(logoutStore.status, 200);
  const logoutAnon = await call('/api/auth/logout', {});
  assert.equal(logoutAnon.status, 200);

  // 校验审计日志文件自动创建且记录完整
  assert.equal(existsSync(auditPath), true);
  const rawLog = readFileSync(auditPath, 'utf8');

  // 绝不包含密码原文、会话 token 或 password 字段
  assert.doesNotMatch(rawLog, new RegExp(badPassword));
  assert.doesNotMatch(rawLog, new RegExp(DEMO_CREDENTIALS.hq.pass));
  assert.doesNotMatch(rawLog, new RegExp(DEMO_CREDENTIALS.stores.longxu.pass));
  assert.doesNotMatch(rawLog, new RegExp(storeLogin.data.token));
  assert.doesNotMatch(rawLog, new RegExp(hqLogin.data.token));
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
  assert.equal(rApprove.detail.approvalStatus, 'approved');

  const rReject = findAction('supply.approval.reject');
  assert.ok(rReject);
  assert.equal(rReject.actor, `hq/${DEMO_CREDENTIALS.hq.user}`);
  assert.equal(rReject.target, `supply_order:${po2.data.id}`);
  assert.equal(rReject.detail.approvalStatus, 'rejected');
  assert.equal(rReject.detail.reason, '库存尚足暂缓');

  const rRefund = findAction('order.refund');
  assert.ok(rRefund);
  assert.equal(rRefund.actor, `store/${DEMO_CREDENTIALS.stores.longxu.user}`);
  assert.equal(rRefund.target, `order:${orderRes.data.id}`);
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
});

test('XW-505 审计写入失败不得阻断业务：捕获异常并记录 console.error', async t => {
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

  // 尽管审计日志写入必然失败，登录与门店开关变更仍必须正常完成
  const loginRes = await call('/api/auth/store/login', {
    storeId: 'longxu',
    username: DEMO_CREDENTIALS.stores.longxu.user,
    password: DEMO_CREDENTIALS.stores.longxu.pass,
  });
  assert.equal(loginRes.status, 200);
  assert.ok(loginRes.data.token);

  const statusRes = await call(
    '/api/store/status',
    { isOpen: false },
    { authorization: 'Bearer ' + loginRes.data.token }
  );
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.isOpen, false);

  assert.ok(errors.length >= 2, '审计写入失败应调用 console.error 记录错误');
  assert.match(errors[0], /\[audit\]/);
});
