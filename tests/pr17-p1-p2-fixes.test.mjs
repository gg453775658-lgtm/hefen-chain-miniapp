import { DEMO_CREDENTIALS, TEST_DEMO_ENV } from './demo-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILTIN_CATALOG } from '../server/catalog.mjs';

import { createDemoServer } from '../server/index.mjs';
import {
  emptyState,
  createOrder as jsonCreateOrder,
  payOrder as jsonPayOrder,
  refundOrder as jsonRefundOrder,
  settle as jsonSettle,
} from '../server/model.mjs';
import {
  reserveRetail as jsonReserveRetail,
  consumeRetail as jsonConsumeRetail,
  restoreRetail as jsonRestoreRetail,
  acceptProcurementStock as jsonAcceptProcurementStock,
  inventoryView as jsonInventoryView,
} from '../server/inventory.mjs';
import {
  placeSupplyOrder as jsonPlaceSupplyOrder,
  supplyApproval as jsonSupplyApproval,
  supplyPayment as jsonSupplyPayment,
  supplyDispatch as jsonSupplyDispatch,
  supplyReceipt as jsonSupplyReceipt,
} from '../server/supply.mjs';
import {
  openDatabase,
  runMigrations,
  createSqliteStoreService,
  compareJsonAndSqlite,
  deriveStorageStatePath,
  readStorageManifest,
  writeStorageManifest,
  RollbackGateError,
  StorageConfigError,
} from '../server/db/index.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverIndexUrl = pathToFileURL(resolve(root, 'server/index.mjs')).href;
const dbIndexUrl = pathToFileURL(resolve(root, 'server/db/index.mjs')).href;

function makeTempDir(t, prefix = 'xunwei-pr17-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

async function startServerHttp(t, opts = {}) {
  const server = createDemoServer(opts);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => {
    if (server.listening) server.close(resolveClose);
    else resolveClose();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, body, headers = {}) => {
    const res = await fetch(
      origin + path,
      body === undefined
        ? { headers }
        : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    );
    return { status: res.status, data: await res.json() };
  };
  const login = async (role, storeId) => {
    const creds = role === 'store' ? DEMO_CREDENTIALS.stores[storeId] : DEMO_CREDENTIALS[role];
    const { status, data } = await call('/api/auth/login', {
      role,
      ...(storeId ? { storeId } : {}),
      username: creds.user,
      password: creds.pass,
    });
    assert.equal(status, 200);
    return { authorization: 'Bearer ' + data.token };
  };
  return { server, origin, call, login };
}

function spawnIpcWorker(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, ...TEST_DEMO_ENV, ...env },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  return {
    child,
    getStderr: () => stderr,
    waitMessage(predicate, timeoutMs = 15000) {
      return new Promise((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => {
          cleanup();
          rejectMsg(new Error(`等待子进程 IPC 消息超时 (${timeoutMs}ms)，stderr=${stderr}`));
        }, timeoutMs);
        const onMsg = msg => {
          if (!predicate || predicate(msg)) {
            cleanup();
            resolveMsg(msg);
          }
        };
        const onExit = (code, signal) => {
          cleanup();
          rejectMsg(new Error(`子进程提前退出 code=${code} signal=${signal} stderr=${stderr}`));
        };
        const cleanup = () => {
          clearTimeout(timer);
          child.off('message', onMsg);
          child.off('exit', onExit);
        };
        child.on('message', onMsg);
        child.on('exit', onExit);
      });
    },
    waitExit(timeoutMs = 15000) {
      if (child.exitCode !== null) return Promise.resolve(child.exitCode);
      return new Promise((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          rejectExit(new Error(`等待子进程退出超时 (${timeoutMs}ms)，stderr=${stderr}`));
        }, timeoutMs);
        child.once('exit', code => {
          clearTimeout(timer);
          resolveExit(code);
        });
      });
    },
  };
}

// ============================================================================
// P1-01：回滚闸门绑定（持久化存储身份、异路径拒启、配置不一致默认拒绝、并发启动互斥）
// ============================================================================

test('P1-01 回滚闸门绑定：异路径配置下 SQLite 写入后 JSON 服务拒绝启动，且配置不一致默认拒绝', async t => {
  const baseDir = makeTempDir(t, 'xunwei-p101-crosspath-');
  const jsonDir = join(baseDir, 'json-dir');
  const sqliteDir = join(baseDir, 'sqlite-dir');
  const otherDir = join(baseDir, 'other-dir');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqliteDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  const jsonFile = join(jsonDir, 'demo.json');
  const sqliteFile = join(sqliteDir, 'xunwei.sqlite');
  const decoySqlite = join(otherDir, 'empty.sqlite');
  const otherJsonFile = join(otherDir, 'other.json');
  const fixedNow = new Date('2026-12-16T04:00:00Z');
  writeFileSync(jsonFile, JSON.stringify(emptyState(), null, 2));
  writeFileSync(otherJsonFile, JSON.stringify(emptyState(), null, 2));

  // 1) 在异路径配置（jsonDir/demo.json + sqliteDir/xunwei.sqlite）下启动 SQLite 并写入一笔真实订单
  const ctx = await startServerHttp(t, {
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const storageId = ctx.server.storageId;
  assert.ok(typeof storageId === 'string' && storageId.length > 0);

  const ordRes = await ctx.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'p101-client-01',
    requestId: 'p101-req-0001',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(ordRes.status, 200);

  // 两个目录的持久化存储状态清单均记录相同 storageId 且已锁定切流
  const jsonManifest = readStorageManifest(deriveStorageStatePath(jsonFile));
  const sqliteManifest = readStorageManifest(deriveStorageStatePath(sqliteFile));
  assert.equal(jsonManifest.storageId, storageId);
  assert.equal(sqliteManifest.storageId, storageId);
  assert.equal(jsonManifest.sqlitePath, resolve(sqliteFile));
  assert.equal(jsonManifest.cutoverLocked, true);
  assert.ok(jsonManifest.businessWriteCount >= 1);

  await new Promise(resolveClose => ctx.server.close(resolveClose));
  assert.equal(existsSync(join(jsonDir, 'server.lock')), false);
  assert.equal(existsSync(join(sqliteDir, 'server.lock')), false);

  // 2) 异路径启动拒绝 A：仅指定 db=jsonFile（不传 XUNWEI_DB_PATH/sqlitePath）启动 JSON 服务 -> 仍通过持久化绑定拒绝！
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );
  assert.equal(existsSync(join(jsonDir, 'server.lock')), false, '拒绝启动后不得残留 JSON 目录锁');
  assert.equal(existsSync(join(sqliteDir, 'server.lock')), false, '拒绝启动后不得残留 SQLite 目录锁');

  // 3) 异路径启动拒绝 B：企图传入另一个空 sqlitePath（decoySqlite）绕过回滚闸门 -> 配置不一致默认拒绝！
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: decoySqlite,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_STORAGE_CONFIG_MISMATCH'
  );

  // 4) 异路径启动拒绝 C：用另一个 JSON 路径（otherJsonFile）挂接已写入的 sqliteFile -> 配置不一致默认拒绝！
  assert.throws(
    () => createDemoServer({
      db: otherJsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_STORAGE_CONFIG_MISMATCH'
  );

  // 5) 配置不一致拒绝 D：SQLite 模式漏传 XUNWEI_DB_PATH（退回默认同目录 xunwei.sqlite）-> 拒绝新建孤立空库！
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_STORAGE_CONFIG_MISMATCH'
  );

  // 6) 持久化清单损坏时默认拒绝（fail-closed）
  const corruptDir = makeTempDir(t, 'xunwei-p101-corrupt-');
  const corruptJson = join(corruptDir, 'demo.json');
  writeFileSync(corruptJson, JSON.stringify(emptyState(), null, 2));
  writeFileSync(deriveStorageStatePath(corruptJson), '{ broken-manifest', 'utf8');
  assert.throws(
    () => createDemoServer({
      db: corruptJson,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => fixedNow,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_STORAGE_STATE_CORRUPT'
  );
  assert.equal(existsSync(join(corruptDir, 'server.lock')), false);
});

test('P1-01 多进程并发启动：异路径 JSON 与 SQLite 同时竞争启动，严格只有一个实例成功', async t => {
  const baseDir = makeTempDir(t, 'xunwei-p101-race-');
  const jsonDir = join(baseDir, 'json-dir');
  const sqliteDir = join(baseDir, 'sqlite-dir');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqliteDir, { recursive: true });

  const jsonFile = join(jsonDir, 'demo.json');
  const sqliteFile = join(sqliteDir, 'xunwei.sqlite');
  writeFileSync(jsonFile, JSON.stringify(emptyState(), null, 2));

  const workerCode = `
    import { once } from 'node:events';
    import { createDemoServer } from ${JSON.stringify(serverIndexUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const backend = process.env.TARGET_BACKEND;
    const dbFile = process.env.TARGET_JSON;
    const sqliteFile = process.env.TARGET_SQLITE || undefined;

    process.send({ type: 'ready', workerId });
    process.once('message', async msg => {
      if (msg?.type !== 'go') return;
      try {
        const srv = createDemoServer({
          db: dbFile,
          sqlitePath: sqliteFile,
          storageBackend: backend,
          auditLogPath: null,
          seed: false,
          now: () => new Date('2026-12-16T04:00:00Z'),
          env: { ...process.env, DEMO_MODE: '1' },
        });
        srv.listen(0, '127.0.0.1');
        await once(srv, 'listening');
        process.send({ type: 'result', workerId, backend, ok: true, pid: process.pid });
        process.once('message', stopMsg => {
          if (stopMsg?.type === 'stop') {
            srv.close(() => process.exit(0));
          }
        });
      } catch (err) {
        process.send({ type: 'result', workerId, backend, ok: false, code: err.code || null, error: err.message }, () => process.exit(0));
      }
    });
  `;

  // 4 个独立进程同时竞争：2 个 SQLite（异路径）+ 2 个 JSON（共享同一业务目录）
  const specs = [
    { workerId: 0, backend: 'sqlite', sqlite: sqliteFile },
    { workerId: 1, backend: 'json', sqlite: '' },
    { workerId: 2, backend: 'sqlite', sqlite: sqliteFile },
    { workerId: 3, backend: 'json', sqlite: sqliteFile },
  ];

  const workers = specs.map(spec => spawnIpcWorker(workerCode, {
    WORKER_ID: String(spec.workerId),
    TARGET_BACKEND: spec.backend,
    TARGET_JSON: jsonFile,
    TARGET_SQLITE: spec.sqlite,
  }));
  t.after(() => {
    for (const w of workers) {
      if (w.child.exitCode === null) {
        try { w.child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  });

  await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
  for (const w of workers) w.child.send({ type: 'go' });

  const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
  const winners = results.filter(r => r.ok);
  const losers = results.filter(r => !r.ok);

  assert.equal(winners.length, 1, `多进程并发启动必须且仅允许 1 个成功，实际成功 ${winners.length} 个: ${JSON.stringify(results)}`);
  assert.equal(losers.length, specs.length - 1);

  const winnerWorker = workers[winners[0].workerId];
  winnerWorker.child.send({ type: 'stop' });
  await Promise.all(workers.map(w => w.waitExit()));
  assert.equal(existsSync(join(jsonDir, 'server.lock')), false, '胜出进程退出后应清理 JSON 目录锁');
  assert.equal(existsSync(join(sqliteDir, 'server.lock')), false, '胜出进程退出后应清理 SQLite 目录锁');
});

// ============================================================================
// P1-02：双读明细校验（汇总 + 明细双层：逐单/流水/门店/营业日期/结算归属）
// ============================================================================

test('P1-02 双读明细校验：金额汇总完全一致但营业日期/门店/结算归属存在差异时 matched=false', t => {
  const day1 = new Date('2026-12-16T04:00:00Z');
  const day2 = new Date('2026-12-17T04:00:00Z');
  const db = openDatabase({ path: ':memory:' });
  t.after(() => db.close());

  let clock = day1;
  const service = createSqliteStoreService({ db, seed: false, now: () => clock });
  const hqWho = { role: 'hq', username: 'fixture-hq-actor' };
  const custWho = { role: 'customer' };

  const orderInput1 = {
    storeId: 'longxu',
    clientId: 'p102-client-01',
    requestId: 'p102-req-0001',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  };
  const orderInput2 = {
    storeId: 'wanxiu',
    clientId: 'p102-client-02',
    requestId: 'p102-req-0002',
    items: [{ productId: 'beef-pho', sizeId: 'large', toppingIds: ['egg'], qty: 1 }],
  };

  // 在 SQLite 与 JSON 同步执行完全一致的 2 笔订单付款 + 次日结算
  const sqO1 = service.createOrder(custWho, orderInput1, day1);
  service.payOrder(custWho, sqO1.id, { clientId: 'p102-client-01' }, day1);
  const sqO2 = service.createOrder(custWho, orderInput2, day1);
  service.payOrder(custWho, sqO2.id, { clientId: 'p102-client-02' }, day1);
  clock = day2;
  service.settleDay(hqWho, { date: '2026-12-17' }, day2);

  const jsonState = emptyState();
  const jo1 = jsonCreateOrder(jsonState, orderInput1, day1);
  jsonReserveRetail(jsonState, jo1, day1);
  jsonConsumeRetail(jsonState, jo1, day1);
  jsonPayOrder(jsonState, jo1, day1);
  const jo2 = jsonCreateOrder(jsonState, orderInput2, day1);
  jsonReserveRetail(jsonState, jo2, day1);
  jsonConsumeRetail(jsonState, jo2, day1);
  jsonPayOrder(jsonState, jo2, day1);
  jsonSettle(jsonState, '2026-12-17', day2);

  // 基线：汇总层与明细层全过 -> matched=true
  const exact = compareJsonAndSqlite(jsonState, service, { now: day2 });
  assert.equal(exact.matched, true);
  assert.equal(exact.summaryMatched, true);
  assert.equal(exact.detailsMatched, true);
  assert.equal(exact.diffCount, 0);

  // 场景 1：仅篡改订单与流水营业日期（金额、笔数、状态、门店汇总完全不变）-> summaryMatched=true 但 detailsMatched=false, matched=false
  const dateDrift = structuredClone(jsonState);
  dateDrift.orders[0].businessDate = '2026-12-15';
  dateDrift.orders[0].paidBusinessDate = '2026-12-15';
  dateDrift.ledger[0].businessDate = '2026-12-15';
  const dateCmp = compareJsonAndSqlite(dateDrift, service, { now: day2 });
  assert.equal(dateCmp.summaryMatched, true, '金额与笔数汇总不变时汇总层一致');
  assert.equal(dateCmp.detailsMatched, false, '营业日期漂移必须被明细层拦截');
  assert.equal(dateCmp.matched, false);
  assert.ok(dateCmp.diffs.some(d => d.path.includes('details.orders') && d.path.endsWith('.businessDate')));
  assert.ok(dateCmp.diffs.some(d => d.path.includes('details.ledger') && d.path.endsWith('.businessDate')));

  // 场景 2：仅篡改结算批次归属日期（批次数、总净额、已归集流水数完全不变）-> matched=false
  const settleDrift = structuredClone(jsonState);
  settleDrift.batches[0].date = '2026-12-18';
  const settleCmp = compareJsonAndSqlite(settleDrift, service, { now: day2 });
  assert.equal(settleCmp.summaryMatched, true);
  assert.equal(settleCmp.detailsMatched, false);
  assert.equal(settleCmp.matched, false);
  assert.ok(settleCmp.diffs.some(d => d.path.includes('details.ledger') && d.path.endsWith('.settlementRef')));
  assert.ok(settleCmp.diffs.some(d => d.path.includes('details.batches') && d.path.endsWith('.date')));

  // 场景 3：交换两条流水的门店归属（总金额、总笔数、订单汇总均不变，且按门店金额也不变）-> matched=false
  const storeSwap = structuredClone(jsonState);
  storeSwap.ledger[0].storeId = 'wanxiu';
  storeSwap.ledger[1].storeId = 'longxu';
  const storeCmp = compareJsonAndSqlite(storeSwap, service, { now: day2 });
  assert.equal(storeCmp.detailsMatched, false);
  assert.equal(storeCmp.matched, false);
  assert.ok(storeCmp.diffs.some(d => d.path.includes('details.ledger') && d.path.endsWith('.storeId')));
});

// ============================================================================
// P1-03：旧请求重放返回最新状态（未传显式幂等键）
// ============================================================================

test('P1-03 旧客户端无显式幂等键重放下单与采购创建：返回当前最新状态且不重复写入', async t => {
  const fixedNow = new Date('2026-12-16T04:00:00Z');
  const { server, call, login } = await startServerHttp(t, {
    db: null,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const db = server.sqliteService.db;
  const hq = await login('hq');
  const lx = await login('store', 'longxu');

  // 1) 零售下单（未传 Idempotency-Key）-> 付款 -> 再次重放旧下单请求
  const orderPayload = {
    storeId: 'longxu',
    clientId: 'legacy-client-01',
    requestId: 'legacy-order-req-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  };
  const created = await call('/api/orders', orderPayload);
  assert.equal(created.status, 200);
  assert.equal(created.data.status, 'pending_payment');

  const paid = await call(`/api/orders/${created.data.id}/pay`, { clientId: 'legacy-client-01' });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.status, 'paid');

  // 重放旧下单请求（仍不传显式幂等键）-> 必须返回 paid 最新状态，且订单数、库存预占、账本均不重复写入
  const replayedOrder = await call('/api/orders', orderPayload);
  assert.equal(replayedOrder.status, 200);
  assert.equal(replayedOrder.data.id, created.data.id);
  assert.equal(replayedOrder.data.status, 'paid');
  assert.equal(replayedOrder.data.paidAt, paid.data.paidAt);
  assert.equal(replayedOrder.data.paidBusinessDate, paid.data.paidBusinessDate);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 1);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    0
  );

  // 同 (clientId, requestId) 但不同参数重放仍严格返回 409
  const conflictOrder = await call('/api/orders', {
    ...orderPayload,
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(conflictOrder.status, 409);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 1);

  // 2) 采购单创建（未传 Idempotency-Key）-> 审批通过 -> 余额付款 -> 重放旧采购创建请求
  const poPayload = {
    requestId: 'legacy-po-req-01',
    items: [{ productId: 'rice-pho', qty: 1 }],
  };
  const poCreated = await call('/api/procurement', poPayload, lx);
  assert.equal(poCreated.status, 200);
  assert.equal(poCreated.data.approvalStatus, 'pending');
  assert.equal(poCreated.data.paymentStatus, 'unpaid');

  assert.equal((await call(`/api/supply/orders/${poCreated.data.id}/approval`, { action: 'approve' }, hq)).status, 200);
  const poPaid = await call(`/api/supply/orders/${poCreated.data.id}/pay`, { action: 'wallet' }, lx);
  assert.equal(poPaid.status, 200);
  assert.equal(poPaid.data.paymentStatus, 'paid');
  assert.equal(poPaid.data.deliveryStatus, 'await_dispatch');

  // 重放旧采购创建请求 -> 必须返回已批准+已付款+待发车最新状态，且采购单数不变
  const replayedPo = await call('/api/procurement', poPayload, lx);
  assert.equal(replayedPo.status, 200);
  assert.equal(replayedPo.data.id, poCreated.data.id);
  assert.equal(replayedPo.data.approvalStatus, 'approved');
  assert.equal(replayedPo.data.paymentStatus, 'paid');
  assert.equal(replayedPo.data.deliveryStatus, 'await_dispatch');
  assert.equal(replayedPo.data.paidAt, poPaid.data.paidAt);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM purchase_orders').cnt, 1);

  // 同 requestId 异参数重放仍严格拒 409
  const conflictPo = await call('/api/procurement', {
    requestId: 'legacy-po-req-01',
    items: [{ productId: 'broth-base', qty: 1 }],
  }, lx);
  assert.equal(conflictPo.status, 409);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM purchase_orders').cnt, 1);
});

// ============================================================================
// P1-04：零金额订单与零金额采购统一限制，规范业务报错且无半成品数据
// ============================================================================

test('P1-04 零金额限制：SQLite 与 JSON 模式下零元订单/采购创建均被规范拒绝（400）且无半成品数据', async t => {
  const zeroCatalog = structuredClone(BUILTIN_CATALOG);
  zeroCatalog.products[0].priceFen = 0; // beef-pho + regular(0) + no toppings => totalFen = 0
  zeroCatalog.supplies[0].priceFen = 0; // rice-pho => totalFen = 0
  const fixedNow = new Date('2026-12-16T04:00:00Z');

  // 1) SQLite 模式
  const sq = await startServerHttp(t, {
    db: null,
    storageBackend: 'sqlite',
    catalog: zeroCatalog,
    auditLogPath: null,
    seed: false,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const db = sq.server.sqliteService.db;
  const sqStore = await sq.login('store', 'longxu');

  const zeroOrderRes = await sq.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'zero-client-01',
    requestId: 'zero-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(zeroOrderRes.status, 400);
  assert.equal(zeroOrderRes.data.code, 'ZERO_AMOUNT_NOT_ALLOWED');
  assert.match(zeroOrderRes.data.error, /零金额/);

  // 确认无任何半成品数据落库
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM order_items').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM inventory_reservations').cnt, 0);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    0
  );
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM idempotency_keys').cnt, 0);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'order.create'").cnt, 0);
  assert.equal(sq.server.sqliteService.getRollbackGateStatus().businessWriteCount, 0);

  const zeroPoRes = await sq.call('/api/procurement', {
    requestId: 'zero-po-01',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, sqStore);
  assert.equal(zeroPoRes.status, 400);
  assert.equal(zeroPoRes.data.code, 'ZERO_AMOUNT_NOT_ALLOWED');
  assert.match(zeroPoRes.data.error, /零金额/);

  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM purchase_orders').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM purchase_items').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM shipments').cnt, 0);
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM idempotency_keys').cnt, 0);
  assert.equal(db.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'supply.order.create'").cnt, 0);
  assert.equal(sq.server.sqliteService.getRollbackGateStatus().businessWriteCount, 0);

  // 同商品加配菜使总金额 > 0 时仍可正常创建并完成支付与退款闭环
  const positiveOrderRes = await sq.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'zero-client-01',
    requestId: 'pos-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
  });
  assert.equal(positiveOrderRes.status, 200);
  assert.equal(positiveOrderRes.data.totalFen, 200);
  assert.equal((await sq.call(`/api/orders/${positiveOrderRes.data.id}/pay`, { clientId: 'zero-client-01' })).status, 200);
  assert.equal((await sq.call(`/api/orders/${positiveOrderRes.data.id}/refund`, {}, sqStore)).status, 200);

  // 2) JSON 模式一致拒绝零金额订单与采购且不留半成品数据
  const js = await startServerHttp(t, {
    db: null,
    storageBackend: 'json',
    catalog: zeroCatalog,
    auditLogPath: null,
    now: () => fixedNow,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const jsStore = await js.login('store', 'longxu');
  const ordersBefore = (await js.call('/api/orders?storeId=longxu', undefined, jsStore)).data.orders.length;
  const poBefore = (await js.call('/api/procurement', undefined, jsStore)).data.orders.length;
  const heldBefore = (await js.call('/api/procurement', undefined, jsStore)).data.inventory.heldRiceGrams;

  const jsZeroOrder = await js.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'zero-json-client-01',
    requestId: 'zero-json-order-01',
    items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(jsZeroOrder.status, 400);
  assert.equal(jsZeroOrder.data.code, 'ZERO_AMOUNT_NOT_ALLOWED');

  const jsZeroPo = await js.call('/api/procurement', {
    requestId: 'zero-json-po-01',
    items: [{ productId: 'rice-pho', qty: 1 }],
  }, jsStore);
  assert.equal(jsZeroPo.status, 400);
  assert.equal(jsZeroPo.data.code, 'ZERO_AMOUNT_NOT_ALLOWED');

  assert.equal((await js.call('/api/orders?storeId=longxu', undefined, jsStore)).data.orders.length, ordersBefore);
  assert.equal((await js.call('/api/procurement', undefined, jsStore)).data.orders.length, poBefore);
  assert.equal((await js.call('/api/procurement', undefined, jsStore)).data.inventory.heldRiceGrams, heldBefore);
});

// ============================================================================
// P2：真正多进程并发测试（库存预占、并发付款退款、并发签收、同日结算、忙锁超时回滚）
// ============================================================================

test('P2 多进程并发：库存预占（8 进程同抢 1500g 河粉，精准成交 5 单零超卖）', async t => {
  const dir = makeTempDir(t, 'xunwei-p2-reserve-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedIso = '2026-12-16T04:00:00Z';

  // 预先初始化数据库（longxu 河粉 1500g = 5 份大碗 300g）
  const initDb = openDatabase({ path: sqliteFile });
  createSqliteStoreService({ db: initDb, seed: false, now: () => new Date(fixedIso) });
  initDb.close();

  const workerCode = `
    import { openDatabase, createSqliteStoreService } from ${JSON.stringify(dbIndexUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 10000 });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(${JSON.stringify(fixedIso)}) });

    process.send({ type: 'ready', workerId });
    process.once('message', msg => {
      if (msg?.type !== 'go') return;
      try {
        const order = svc.createOrder(
          { role: 'customer' },
          {
            storeId: 'longxu',
            clientId: 'mp-client-' + workerId,
            requestId: 'mp-reserve-' + workerId,
            items: [{ productId: 'tomato-pho', sizeId: 'large', toppingIds: [], qty: 1 }],
          },
          new Date(${JSON.stringify(fixedIso)})
        );
        db.close();
        process.send({ type: 'result', workerId, ok: true, orderId: order.id }, () => process.exit(0));
      } catch (err) {
        db.close();
        process.send({ type: 'result', workerId, ok: false, status: err.status || 500, error: err.message }, () => process.exit(0));
      }
    });
  `;

  const workers = Array.from({ length: 8 }, (_, i) => spawnIpcWorker(workerCode, {
    WORKER_ID: String(i),
    TARGET_SQLITE: sqliteFile,
  }));
  await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
  for (const w of workers) w.child.send({ type: 'go' });
  const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
  await Promise.all(workers.map(w => w.waitExit()));

  const succeeded = results.filter(r => r.ok);
  const failed = results.filter(r => !r.ok);
  assert.equal(succeeded.length, 5, `1500g 河粉必须精准成交 5 单，实际=${succeeded.length}: ${JSON.stringify(results)}`);
  assert.equal(failed.length, 3);
  assert.ok(failed.every(r => r.status === 409), `超卖拦截应返回 409: ${JSON.stringify(failed)}`);

  const verifyDb = openDatabase({ path: sqliteFile });
  t.after(() => verifyDb.close());
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 5);
  const bal = verifyDb.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(bal.on_hand_qty, 1500);
  assert.equal(bal.reserved_qty, 1500);
  assert.equal(bal.available_qty, 0);
  assert.equal(
    verifyDb.get("SELECT SUM(qty) AS total FROM inventory_reservations WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho' AND status = 'active'").total,
    1500
  );
});

test('P2 多进程并发：并发付款与并发退款（含付款/退款并发竞争），严格单次记账与单次回补', async t => {
  const dir = makeTempDir(t, 'xunwei-p2-payref-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedIso = '2026-12-16T04:00:00Z';

  // 预先创建 3 笔订单：oPay（多进程并发付款）、oRef（已付，多进程并发退款）、oRace（付款与退款同时竞争）
  let oPayId;
  let oRefId;
  let oRaceId;
  {
    const db = openDatabase({ path: sqliteFile });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(fixedIso) });
    const cust = { role: 'customer' };
    oPayId = svc.createOrder(cust, {
      storeId: 'longxu',
      clientId: 'mp-pay-client',
      requestId: 'mp-pay-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, new Date(fixedIso)).id;

    oRefId = svc.createOrder(cust, {
      storeId: 'longxu',
      clientId: 'mp-ref-client',
      requestId: 'mp-ref-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, new Date(fixedIso)).id;
    svc.payOrder(cust, oRefId, { clientId: 'mp-ref-client' }, new Date(fixedIso));

    oRaceId = svc.createOrder(cust, {
      storeId: 'longxu',
      clientId: 'mp-race-client',
      requestId: 'mp-race-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, new Date(fixedIso)).id;
    db.close();
  }

  const workerCode = `
    import { openDatabase, createSqliteStoreService } from ${JSON.stringify(dbIndexUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const mode = process.env.MODE;
    const orderId = process.env.ORDER_ID;
    const clientId = process.env.CLIENT_ID;
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 10000 });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(${JSON.stringify(fixedIso)}) });

    process.send({ type: 'ready', workerId });
    process.once('message', msg => {
      if (msg?.type !== 'go') return;
      try {
        if (mode === 'pay') {
          const out = svc.payOrder({ role: 'customer' }, orderId, { clientId }, new Date(${JSON.stringify(fixedIso)}));
          db.close();
          process.send({ type: 'result', workerId, mode, ok: true, status: out.status }, () => process.exit(0));
        } else {
          const out = svc.refundOrder({ role: 'store', storeId: 'longxu', username: 'fixture-longxu-actor' }, orderId, {}, new Date(${JSON.stringify(fixedIso)}));
          db.close();
          process.send({ type: 'result', workerId, mode, ok: true, status: out.order.status, alreadyRefunded: out.auditDetail.alreadyRefunded }, () => process.exit(0));
        }
      } catch (err) {
        db.close();
        process.send({ type: 'result', workerId, mode, ok: false, httpStatus: err.status || 500, error: err.message }, () => process.exit(0));
      }
    });
  `;

  // A) 5 进程同时并发付款 oPayId
  {
    const workers = Array.from({ length: 5 }, (_, i) => spawnIpcWorker(workerCode, {
      WORKER_ID: String(i),
      MODE: 'pay',
      ORDER_ID: oPayId,
      CLIENT_ID: 'mp-pay-client',
      TARGET_SQLITE: sqliteFile,
    }));
    await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
    for (const w of workers) w.child.send({ type: 'go' });
    const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
    await Promise.all(workers.map(w => w.waitExit()));
    assert.ok(results.every(r => r.ok && r.status === 'paid'), JSON.stringify(results));
  }

  // B) 5 进程同时并发退款 oRefId
  {
    const workers = Array.from({ length: 5 }, (_, i) => spawnIpcWorker(workerCode, {
      WORKER_ID: String(i),
      MODE: 'refund',
      ORDER_ID: oRefId,
      CLIENT_ID: 'mp-ref-client',
      TARGET_SQLITE: sqliteFile,
    }));
    await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
    for (const w of workers) w.child.send({ type: 'go' });
    const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
    await Promise.all(workers.map(w => w.waitExit()));
    assert.ok(results.every(r => r.ok && r.status === 'refunded'), JSON.stringify(results));
    assert.equal(results.filter(r => r.alreadyRefunded === false).length, 1, '并发退款仅允许 1 次真实执行');
  }

  // C) 4 进程同时对 oRaceId 竞争付款（2 进程）与退款（2 进程）
  {
    const modes = ['pay', 'refund', 'pay', 'refund'];
    const workers = modes.map((mode, i) => spawnIpcWorker(workerCode, {
      WORKER_ID: String(i),
      MODE: mode,
      ORDER_ID: oRaceId,
      CLIENT_ID: 'mp-race-client',
      TARGET_SQLITE: sqliteFile,
    }));
    await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
    for (const w of workers) w.child.send({ type: 'go' });
    const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
    await Promise.all(workers.map(w => w.waitExit()));
    // 不允许出现 500 内部异常；每个结果要么成功，要么状态机明确拒 409
    assert.ok(results.every(r => r.ok || r.httpStatus === 409), JSON.stringify(results));
  }

  // 校验最终账本、退款、库存完全一致无重复记账/双回补
  const verifyDb = openDatabase({ path: sqliteFile });
  t.after(() => verifyDb.close());
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE source_type = 'order' AND source_id = ?", [oPayId]).cnt, 1);
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM refunds WHERE order_id = ?", [oRefId]).cnt, 1);
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE account_type = 'retail_refund' AND json_extract(snapshot_json, '$.orderId') = ?", [oRefId]).cnt, 1);

  const raceOrder = verifyDb.get('SELECT status, paid_fen, refunded_fen FROM orders WHERE id = ?', [oRaceId]);
  assert.ok(['paid', 'refunded'].includes(raceOrder.status));
  const raceSales = verifyDb.get("SELECT COUNT(*) AS cnt FROM ledger_entries WHERE source_type = 'order' AND source_id = ?", [oRaceId]).cnt;
  const raceRefunds = verifyDb.get('SELECT COUNT(*) AS cnt FROM refunds WHERE order_id = ?', [oRaceId]).cnt;
  assert.equal(raceSales, 1);
  assert.equal(raceRefunds, raceOrder.status === 'refunded' ? 1 : 0);

  // 库存精确勾稽：初始 1500g；oPay 扣 200g；oRef 扣 200g 又回补 200g；oRace 若 paid 扣 200g，若 refunded 净扣 0g
  const expectedRice = raceOrder.status === 'refunded' ? 1300 : 1100;
  const bal = verifyDb.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(bal.on_hand_qty, expectedRice);
  assert.equal(bal.reserved_qty, 0);
  assert.equal(bal.available_qty, expectedRice);
});

test('P2 多进程并发：并发签收（6 进程同签同一采购单，严格仅入库一次、无重复签收单与批次）', async t => {
  const dir = makeTempDir(t, 'xunwei-p2-receipt-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedIso = '2026-12-16T04:00:00Z';

  let poId;
  {
    const db = openDatabase({ path: sqliteFile });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(fixedIso) });
    const hq = { role: 'hq', username: 'fixture-hq-actor' };
    const lx = { role: 'store', storeId: 'longxu', username: 'fixture-longxu-actor' };
    const courier = { role: 'logistics', username: 'fixture-logistics-actor' };
    const now = new Date(fixedIso);

    const po = svc.placeSupplyOrder(lx, { requestId: 'mp-po-receipt-01', items: [{ productId: 'rice-pho', qty: 1 }] }, now);
    poId = po.id;
    svc.approveSupplyOrder(hq, poId, { action: 'approve' }, now);
    svc.paySupplyOrder(lx, poId, { action: 'wallet' }, now);
    svc.dispatchSupplyOrder(hq, poId, { action: 'pack' }, now);
    svc.dispatchSupplyOrder(hq, poId, { action: 'dispatch' }, now);
    svc.dispatchSupplyOrder(courier, poId, { action: 'arrive', nodeId: 'longxu-hub' }, now);
    svc.dispatchSupplyOrder(courier, poId, { action: 'deliver' }, now);
    db.close();
  }

  const workerCode = `
    import { openDatabase, createSqliteStoreService } from ${JSON.stringify(dbIndexUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const poId = process.env.PO_ID;
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 10000 });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(${JSON.stringify(fixedIso)}) });

    process.send({ type: 'ready', workerId });
    process.once('message', msg => {
      if (msg?.type !== 'go') return;
      try {
        const res = svc.receiptSupplyOrder(
          { role: 'store', storeId: 'longxu', username: 'fixture-longxu-actor' },
          poId,
          { items: [{ productId: 'rice-pho', acceptedQty: 1 }], note: '并发签收' },
          new Date(${JSON.stringify(fixedIso)})
        );
        db.close();
        process.send({ type: 'result', workerId, ok: true, applied: res.applied, deliveryStatus: res.order.deliveryStatus }, () => process.exit(0));
      } catch (err) {
        db.close();
        process.send({ type: 'result', workerId, ok: false, status: err.status || 500, error: err.message }, () => process.exit(0));
      }
    });
  `;

  const workers = Array.from({ length: 6 }, (_, i) => spawnIpcWorker(workerCode, {
    WORKER_ID: String(i),
    PO_ID: poId,
    TARGET_SQLITE: sqliteFile,
  }));
  await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
  for (const w of workers) w.child.send({ type: 'go' });
  const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
  await Promise.all(workers.map(w => w.waitExit()));

  assert.ok(results.every(r => r.ok && r.deliveryStatus === 'received'), JSON.stringify(results));
  assert.equal(results.filter(r => r.applied === true).length, 1, `仅允许 1 个进程真正入库: ${JSON.stringify(results)}`);
  assert.equal(results.filter(r => r.applied === false).length, 5);

  const verifyDb = openDatabase({ path: sqliteFile });
  t.after(() => verifyDb.close());
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM purchase_receipts WHERE purchase_order_id = ?', [poId]).cnt, 1);
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM inventory_batches WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").cnt, 1);
  // 初始 1500g + 1 件 10000g = 11500g（绝不重复入库）
  assert.equal(
    verifyDb.get("SELECT on_hand_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").on_hand_qty,
    11500
  );
});

test('P2 多进程并发：同日结算（6 进程同时发起 T+1 结算，每店严格 1 批次且流水零重复归集）', async t => {
  const dir = makeTempDir(t, 'xunwei-p2-settle-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const day1Iso = '2026-12-16T04:00:00Z';
  const day2Iso = '2026-12-17T04:00:00Z';

  {
    const db = openDatabase({ path: sqliteFile });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(day1Iso) });
    const cust = { role: 'customer' };
    const o1 = svc.createOrder(cust, {
      storeId: 'longxu',
      clientId: 'mp-stl-c1',
      requestId: 'mp-stl-r1',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 2 }],
    }, new Date(day1Iso));
    svc.payOrder(cust, o1.id, { clientId: 'mp-stl-c1' }, new Date(day1Iso));

    const o2 = svc.createOrder(cust, {
      storeId: 'wanxiu',
      clientId: 'mp-stl-c2',
      requestId: 'mp-stl-r2',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    }, new Date(day1Iso));
    svc.payOrder(cust, o2.id, { clientId: 'mp-stl-c2' }, new Date(day1Iso));
    db.close();
  }

  const workerCode = `
    import { openDatabase, createSqliteStoreService } from ${JSON.stringify(dbIndexUrl)};
    const workerId = Number(process.env.WORKER_ID);
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 10000 });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(${JSON.stringify(day2Iso)}) });

    process.send({ type: 'ready', workerId });
    process.once('message', msg => {
      if (msg?.type !== 'go') return;
      try {
        const out = svc.settleDay(
          { role: 'hq', username: 'fixture-hq-actor' },
          { date: '2026-12-17' },
          new Date(${JSON.stringify(day2Iso)})
        );
        db.close();
        process.send({
          type: 'result',
          workerId,
          ok: true,
          batchIds: out.result.batches.map(b => b.id).sort(),
          netTotal: out.result.batches.reduce((s, b) => s + b.netFen, 0),
        }, () => process.exit(0));
      } catch (err) {
        db.close();
        process.send({ type: 'result', workerId, ok: false, status: err.status || 500, error: err.message }, () => process.exit(0));
      }
    });
  `;

  const workers = Array.from({ length: 6 }, (_, i) => spawnIpcWorker(workerCode, {
    WORKER_ID: String(i),
    TARGET_SQLITE: sqliteFile,
  }));
  await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'ready')));
  for (const w of workers) w.child.send({ type: 'go' });
  const results = await Promise.all(workers.map(w => w.waitMessage(m => m?.type === 'result')));
  await Promise.all(workers.map(w => w.waitExit()));

  assert.ok(results.every(r => r.ok), JSON.stringify(results));
  const canonicalIds = results[0].batchIds;
  assert.equal(canonicalIds.length, 2);
  assert.ok(results.every(r => JSON.stringify(r.batchIds) === JSON.stringify(canonicalIds) && r.netTotal === 5200));

  const verifyDb = openDatabase({ path: sqliteFile });
  t.after(() => verifyDb.close());
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM settlement_batches WHERE settlement_date = '2026-12-17'").cnt, 2);
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM settlement_items').cnt, 2);
  const batches = verifyDb.all("SELECT id, net_fen FROM settlement_batches WHERE settlement_date = '2026-12-17'");
  for (const b of batches) {
    const sumRow = verifyDb.get('SELECT SUM(amount_fen) AS total FROM settlement_items WHERE settlement_batch_id = ?', [b.id]);
    assert.equal(sumRow.total, b.net_fen);
  }
});

test('P2 多进程并发：忙锁超时回滚（写锁持有期间另一进程 SQLITE_BUSY 超时并完全回滚无半写入）', async t => {
  const dir = makeTempDir(t, 'xunwei-p2-busylock-');
  const sqliteFile = join(dir, 'xunwei.sqlite');
  const fixedIso = '2026-12-16T04:00:00Z';

  {
    const db = openDatabase({ path: sqliteFile });
    createSqliteStoreService({ db, seed: false, now: () => new Date(fixedIso) });
    db.close();
  }

  // 进程 A：独占持有 BEGIN IMMEDIATE 写锁直到收到 release 信号
  const holderScript = `
    import { openDatabase } from ${JSON.stringify(dbIndexUrl)};
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 5000 });
    db.exec('BEGIN IMMEDIATE;');
    db.run("UPDATE organizations SET updated_at = ? WHERE id = 'org-xunwei'", ['2026-12-16T04:00:01.000Z']);
    process.send({ type: 'locked' });
    process.once('message', msg => {
      if (msg?.type === 'release') {
        db.exec('COMMIT;');
        db.close();
        process.send({ type: 'released' }, () => process.exit(0));
      }
    });
  `;

  // 进程 B：在短 busyTimeoutMs(150ms) 下尝试执行下单事务 -> 预期命中 SQLITE_BUSY 超时并干净回滚
  const contenderScript = `
    import { openDatabase, createSqliteStoreService } from ${JSON.stringify(dbIndexUrl)};
    const db = openDatabase({ path: process.env.TARGET_SQLITE, busyTimeoutMs: 150 });
    const svc = createSqliteStoreService({ db, seed: false, now: () => new Date(${JSON.stringify(fixedIso)}) });
    process.send({ type: 'ready' });
    process.once('message', msg => {
      if (msg?.type !== 'go') return;
      const t0 = Date.now();
      try {
        svc.createOrder(
          { role: 'customer' },
          {
            storeId: 'longxu',
            clientId: 'busy-client-01',
            requestId: 'busy-req-0001',
            items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
          },
          new Date(${JSON.stringify(fixedIso)})
        );
        db.close();
        process.send({ type: 'result', ok: true, elapsedMs: Date.now() - t0 }, () => process.exit(0));
      } catch (err) {
        const inTx = db.isTransaction;
        db.close();
        process.send({
          type: 'result',
          ok: false,
          elapsedMs: Date.now() - t0,
          code: err.errcode || err.code || null,
          error: err.message,
          inTransactionAfter: inTx,
        }, () => process.exit(0));
      }
    });
  `;

  // 先启动进程 B 完成初始化并就绪，再由进程 A 持写锁，确保测试的是业务事务的忙锁超时而非初始化阶段
  const contender = spawnIpcWorker(contenderScript, { TARGET_SQLITE: sqliteFile });
  t.after(() => {
    if (contender.child.exitCode === null) {
      try { contender.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  });
  await contender.waitMessage(m => m?.type === 'ready');

  const holder = spawnIpcWorker(holderScript, { TARGET_SQLITE: sqliteFile });
  t.after(() => {
    if (holder.child.exitCode === null) {
      try { holder.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  });
  await holder.waitMessage(m => m?.type === 'locked');

  // 持锁期间触发进程 B 业务写事务
  contender.child.send({ type: 'go' });
  const contenderRes = await contender.waitMessage(m => m?.type === 'result');
  await contender.waitExit();

  // 释放进程 A 写锁
  holder.child.send({ type: 'release' });
  await holder.waitMessage(m => m?.type === 'released');
  await holder.waitExit();

  assert.equal(contenderRes.ok, false, '写锁被占期间短超时写入必须失败');
  assert.match(contenderRes.error, /locked|busy/i, `应返回 SQLite 忙锁错误，实际: ${contenderRes.error}`);
  assert.ok(contenderRes.elapsedMs >= 100, `应尊重 busy_timeout 等待（>=100ms），实际=${contenderRes.elapsedMs}ms`);
  assert.equal(contenderRes.inTransactionAfter, false, '忙锁超时失败后连接不得残留在未结束事务中');

  // 核验数据库零半写入，且锁释放后正常写入完全可用
  const verifyDb = openDatabase({ path: sqliteFile });
  t.after(() => verifyDb.close());
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 0);
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM order_items').cnt, 0);
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM inventory_reservations').cnt, 0);
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM idempotency_keys').cnt, 0);
  assert.equal(verifyDb.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'order.create'").cnt, 0);
  const bal = verifyDb.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(bal.on_hand_qty, 1500);
  assert.equal(bal.reserved_qty, 0);
  assert.equal(bal.available_qty, 1500);

  // 锁释放后，同一下单请求可干净成功执行
  const verifySvc = createSqliteStoreService({ db: verifyDb, seed: false, now: () => new Date(fixedIso) });
  const afterOrder = verifySvc.createOrder(
    { role: 'customer' },
    {
      storeId: 'longxu',
      clientId: 'busy-client-01',
      requestId: 'busy-req-0001',
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: ['egg'], qty: 1 }],
    },
    new Date(fixedIso)
  );
  assert.equal(afterOrder.status, 'pending_payment');
  assert.equal(verifyDb.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 1);
});

// ============================================================================
// PR17 二轮 P1-01：已切流数据库文件缺失 / 空库替换 / 旧版本恢复拒绝启动且计数不归零
// ============================================================================

test('PR17 二轮 P1-01 已切流 SQLite 数据库缺失、空库替换与旧版本恢复：均拒绝启动、禁止自动初始化空库且业务写入计数不归零', async t => {
  const baseDir = makeTempDir(t, 'xunwei-pr17r2-p101-');
  const jsonDir = join(baseDir, 'json-dir');
  const sqliteDir = join(baseDir, 'sqlite-dir');
  const backupDir = join(baseDir, 'backups');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqliteDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const jsonFile = join(jsonDir, 'demo.json');
  const sqliteFile = join(sqliteDir, 'xunwei.sqlite');
  const backupV1 = join(backupDir, 'v1-count1.sqlite');
  const backupLatest = join(backupDir, 'v2-count2.sqlite');
  const forkedV2 = join(backupDir, 'forked-count2.sqlite');
  const t1 = new Date('2026-12-16T04:00:00Z');
  const t2 = new Date('2026-12-16T04:05:00Z');
  const tFork = new Date('2026-12-16T04:06:00Z');
  writeFileSync(jsonFile, JSON.stringify(emptyState(), null, 2));

  const jsonManifestPath = deriveStorageStatePath(jsonFile);
  const sqliteManifestPath = deriveStorageStatePath(sqliteFile);

  const removeSqliteSidecars = target => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { rmSync(target + suffix, { force: true }); } catch { /* ignore */ }
    }
  };

  // 1) 启动 SQLite 写入第 1 笔业务（count=1）并关闭落盘，备份为旧版本 v1
  let orderId;
  {
    const ctx1 = await startServerHttp(t, {
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t1,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const ord = await ctx1.call('/api/orders', {
      storeId: 'longxu',
      clientId: 'r2-p101-client',
      requestId: 'r2-p101-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    assert.equal(ord.status, 200);
    orderId = ord.data.id;
    await new Promise(resolveClose => ctx1.server.close(resolveClose));
    copyFileSync(sqliteFile, backupV1);
  }

  // 2) 重启 SQLite 写入第 2 笔业务（付款，count=2），关闭并备份为最新版本 v2
  {
    const ctx2 = await startServerHttp(t, {
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const pay = await ctx2.call(`/api/orders/${orderId}/pay`, { clientId: 'r2-p101-client' });
    assert.equal(pay.status, 200);
    await new Promise(resolveClose => ctx2.server.close(resolveClose));
    copyFileSync(sqliteFile, backupLatest);
  }

  const manifestBefore = readStorageManifest(jsonManifestPath);
  const sqliteManifestBefore = readStorageManifest(sqliteManifestPath);
  assert.equal(manifestBefore.cutoverLocked, true);
  assert.equal(manifestBefore.businessWriteCount, 2);
  assert.equal(sqliteManifestBefore.businessWriteCount, 2);
  assert.ok(typeof manifestBefore.lastBusinessWriteId === 'string' && manifestBefore.lastBusinessWriteId.length > 0);
  assert.ok(Number.isSafeInteger(manifestBefore.schemaVersion) && manifestBefore.schemaVersion >= 8);

  const assertManifestPreserved = label => {
    const jm = readStorageManifest(jsonManifestPath);
    const sm = readStorageManifest(sqliteManifestPath);
    assert.equal(jm.cutoverLocked, true, `${label}: JSON 清单 cutoverLocked 不得被清零`);
    assert.equal(jm.businessWriteCount, 2, `${label}: JSON 清单业务写入计数不得归零或回退`);
    assert.equal(jm.storageId, manifestBefore.storageId, `${label}: storageId 必须保持不变`);
    assert.equal(sm.cutoverLocked, true, `${label}: SQLite 清单 cutoverLocked 不得被清零`);
    assert.equal(sm.businessWriteCount, 2, `${label}: SQLite 清单业务写入计数不得归零或回退`);
    assert.equal(existsSync(join(jsonDir, 'server.lock')), false, `${label}: 拒启后不得残留 JSON 目录锁`);
    assert.equal(existsSync(join(sqliteDir, 'server.lock')), false, `${label}: 拒启后不得残留 SQLite 目录锁`);
  };

  // 3) 场景 A：删库后启动拒绝、不自动重建空库、计数不归零
  removeSqliteSidecars(sqliteFile);
  assert.equal(existsSync(sqliteFile), false);
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_DB_MISSING'
  );
  assert.equal(existsSync(sqliteFile), false, '删库拒启后严禁自动初始化创建新的空数据库文件');
  assertManifestPreserved('删库后 SQLite 启动');

  // 删库后企图回退 JSON 同样被拒绝且计数不归零
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'json',
      auditLogPath: null,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof RollbackGateError && err.code === 'ERR_JSON_ROLLBACK_FORBIDDEN'
  );
  assertManifestPreserved('删库后 JSON 启动');

  // 4) 场景 B1：替换为 0 字节空文件 -> 拒绝启动、不改写空文件、计数不归零
  writeFileSync(sqliteFile, '');
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_DB_EMPTY_REPLACEMENT'
  );
  assert.equal(statSync(sqliteFile).size, 0, '0 字节替换文件不得被自动初始化为 SQLite WAL 库');
  assertManifestPreserved('0 字节空文件替换');

  // 5) 场景 B2：替换为未建表的空 SQLite 库 -> 拒绝启动、不自动建表迁移、计数不归零
  removeSqliteSidecars(sqliteFile);
  {
    const blankDb = openDatabase({ path: sqliteFile });
    blankDb.close();
  }
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_DB_EMPTY_REPLACEMENT'
  );
  {
    const checkDb = openDatabase({ path: sqliteFile });
    assert.equal(checkDb.all("SELECT name FROM sqlite_master WHERE type='table' AND name='organizations'").length, 0);
    checkDb.close();
  }
  assertManifestPreserved('未建表空 SQLite 替换');

  // 6) 场景 B3：替换为仅跑完迁移（db:init）但无业务主数据的空库 -> 拒绝启动、计数不归零
  removeSqliteSidecars(sqliteFile);
  {
    const migratedEmpty = openDatabase({ path: sqliteFile });
    runMigrations(migratedEmpty, { now: () => t2 });
    migratedEmpty.close();
  }
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_DB_EMPTY_REPLACEMENT'
  );
  assertManifestPreserved('仅迁移空库替换');

  // 7) 场景 B4：替换为无 storageId 且写入计数为 0 的新建库 -> 拒绝启动、计数不归零
  removeSqliteSidecars(sqliteFile);
  {
    const freshDb = openDatabase({ path: sqliteFile });
    createSqliteStoreService({ db: freshDb, seed: false, now: () => t2 });
    freshDb.close();
  }
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_STORAGE_CONFIG_MISMATCH'
  );
  assertManifestPreserved('新建空业务库替换');

  // 8) 场景 C1：恢复旧版本备份（同 storageId 但 businessWriteCount=1 < 2）-> 拒绝启动、计数不回退
  removeSqliteSidecars(sqliteFile);
  copyFileSync(backupV1, sqliteFile);
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => t2,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_STATE_REGRESSION'
  );
  assertManifestPreserved('旧版本低计数备份恢复');

  // 9) 场景 C2：恢复同计数但写入分叉的旧分支备份（count 同样为 2 但 lastBusinessWriteId 不同）-> 拒绝启动
  copyFileSync(backupV1, forkedV2);
  {
    const fDb = openDatabase({ path: forkedV2 });
    const fSvc = createSqliteStoreService({ db: fDb, seed: false, now: () => tFork });
    fSvc.createOrder(
      { role: 'customer' },
      {
        storeId: 'longxu',
        clientId: 'r2-p101-fork',
        requestId: 'r2-p101-fork-req',
        items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      },
      tFork
    );
    fDb.close();
  }
  removeSqliteSidecars(sqliteFile);
  copyFileSync(forkedV2, sqliteFile);
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => tFork,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_STATE_REGRESSION'
  );
  assertManifestPreserved('同计数分叉版本恢复');

  // 10) 场景 D：恢复完整最新备份 -> 正常启动且数据完好
  removeSqliteSidecars(sqliteFile);
  copyFileSync(backupLatest, sqliteFile);
  const recovered = await startServerHttp(t, {
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => t2,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const ordList = await recovered.call('/api/orders?clientId=r2-p101-client');
  assert.equal(ordList.status, 200);
  assert.equal(ordList.data.orders.length, 1);
  assert.equal(ordList.data.orders[0].status, 'paid');
  assert.equal(recovered.server.sqliteService.getRollbackGateStatus().businessWriteCount, 2);
  await new Promise(resolveClose => recovered.server.close(resolveClose));

  // 11) 场景 E：正常崩溃恢复（SQLite 已提交 count=2，但清单滞后停留在 count=1）-> 允许启动并自动追平清单计数
  writeStorageManifest(jsonManifestPath, { ...manifestBefore, businessWriteCount: 1 });
  writeStorageManifest(sqliteManifestPath, { ...sqliteManifestBefore, businessWriteCount: 1 });
  const crashRecovered = await startServerHttp(t, {
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => t2,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 2);
  assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 2);
  await new Promise(resolveClose => crashRecovered.server.close(resolveClose));
});

// ============================================================================
// PR17 二轮 P1-02：双读库存批次全量比对（不复用最近 50 条展示视图）
// ============================================================================

test('PR17 二轮 P1-02 双读库存批次全量核对：51 条批次下修改最早一条的数量/生产日期/到期/归属均返回 matched=false', t => {
  const baseMs = Date.parse('2026-12-16T02:00:00Z');
  const db = openDatabase({ path: ':memory:' });
  t.after(() => db.close());

  let clock = new Date(baseMs);
  const service = createSqliteStoreService({ db, seed: false, now: () => clock });
  const jsonState = emptyState();

  const hqWho = { role: 'hq', username: 'fixture-hq-actor' };
  const storeWho = { role: 'store', storeId: 'longxu', username: 'fixture-longxu-actor' };
  const logisticsWho = { role: 'logistics', username: 'fixture-logistics-actor' };

  // 在 SQLite 与 JSON 同步完成 51 笔采购签收入库，生成 51 条入库批次（使用 broth-base，效期 30 天）
  for (let i = 1; i <= 51; i++) {
    clock = new Date(baseMs + i * 60 * 1000);
    const reqId = `batch51-po-${String(i).padStart(3, '0')}`;
    const poBody = { requestId: reqId, items: [{ productId: 'broth-base', qty: 1 }] };

    // SQLite 侧
    const sqPo = service.placeSupplyOrder(storeWho, poBody, clock);
    service.approveSupplyOrder(hqWho, sqPo.id, { action: 'approve' }, clock);
    const sqIntent = service.paySupplyOrder(storeWho, sqPo.id, { action: 'qr_intent' }, clock);
    service.paySupplyOrder(storeWho, sqPo.id, { action: 'qr_confirm', intentId: sqIntent.paymentIntentId }, clock);
    service.dispatchSupplyOrder(hqWho, sqPo.id, { action: 'pack' }, clock);
    service.dispatchSupplyOrder(hqWho, sqPo.id, { action: 'dispatch' }, clock);
    service.dispatchSupplyOrder(logisticsWho, sqPo.id, { action: 'arrive', nodeId: sqPo.nodes[1].id }, clock);
    service.dispatchSupplyOrder(logisticsWho, sqPo.id, { action: 'deliver' }, clock);
    service.receiptSupplyOrder(storeWho, sqPo.id, { items: [{ productId: 'broth-base', acceptedQty: 1 }] }, clock);

    // JSON 侧
    const jPo = jsonPlaceSupplyOrder(jsonState, 'longxu', poBody, clock);
    jsonSupplyApproval(jsonState, jPo.id, { action: 'approve' }, clock, undefined, 'fixture-hq-actor');
    const jIntent = jsonSupplyPayment(jsonState, 'longxu', jPo.id, { action: 'qr_intent' }, clock);
    jsonSupplyPayment(jsonState, 'longxu', jPo.id, { action: 'qr_confirm', intentId: jIntent.paymentIntentId }, clock);
    jsonSupplyDispatch(jsonState, jPo.id, { action: 'pack' }, clock, undefined, 'fixture-hq-actor');
    jsonSupplyDispatch(jsonState, jPo.id, { action: 'dispatch' }, clock, undefined, 'fixture-hq-actor');
    jsonSupplyDispatch(jsonState, jPo.id, { action: 'arrive', nodeId: jPo.nodes[1].id }, clock, undefined, 'fixture-logistics-actor');
    jsonSupplyDispatch(jsonState, jPo.id, { action: 'deliver' }, clock, undefined, 'fixture-logistics-actor');
    const jRec = jsonSupplyReceipt(jsonState, 'longxu', jPo.id, { items: [{ productId: 'broth-base', acceptedQty: 1 }] }, clock, undefined, 'fixture-longxu-actor');
    jsonAcceptProcurementStock(jsonState, jRec.order, jRec.accepted, clock, undefined, {
      receiptKey: jRec.receiptKey,
      receiptStage: 'initial',
      movementKind: 'supply_receipt',
    });
  }

  // 验证展示视图确实仅截断展示最近 50 条（最早第 1 条不在展示视图内），但双读明细包含全部 51 条
  const view50 = jsonInventoryView(jsonState, 'longxu', clock);
  assert.equal(view50.totalBatchCount, 51);
  assert.equal(view50.batches.length, 50);
  const earliestBatchNo = jsonState.inventory.longxu.batches[0].batchNo;
  assert.equal(
    view50.batches.some(b => b.batchNo === earliestBatchNo),
    false,
    '前置确认：最早第 1 条批次已被展示视图的最近 50 条截断排除'
  );

  // 基线：51 条全一致 -> matched=true
  const baseline = compareJsonAndSqlite(jsonState, service, { now: clock });
  assert.equal(baseline.matched, true);
  assert.equal(baseline.summaryMatched, true);
  assert.equal(baseline.detailsMatched, true);
  assert.equal(baseline.details.json.inventoryBatches.longxu.length, 51);
  assert.equal(baseline.details.sqlite.inventoryBatches.longxu.length, 51);

  // 1) 篡改最早第 1 条批次数量（qty / receivedQty）-> matched=false
  const qtyDrift = structuredClone(jsonState);
  qtyDrift.inventory.longxu.batches[0].qty = 9;
  qtyDrift.inventory.longxu.batches[0].receivedQty = 9;
  const qtyCmp = compareJsonAndSqlite(qtyDrift, service, { now: clock });
  assert.equal(qtyCmp.matched, false);
  assert.equal(qtyCmp.detailsMatched, false);
  assert.ok(qtyCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu') && d.path.endsWith('.qty')));

  // 2) 篡改最早第 1 条批次生产日期 -> matched=false
  const prodDrift = structuredClone(jsonState);
  prodDrift.inventory.longxu.batches[0].productionDate = '2026-12-10';
  const prodCmp = compareJsonAndSqlite(prodDrift, service, { now: clock });
  assert.equal(prodCmp.matched, false);
  assert.equal(prodCmp.detailsMatched, false);
  assert.ok(prodCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu') && d.path.endsWith('.productionDate')));

  // 3) 篡改最早第 1 条批次到期日期（仍在效期内，汇总层 expiringCount 不变）-> summaryMatched=true 但 matched=false
  const expDrift = structuredClone(jsonState);
  expDrift.inventory.longxu.batches[0].expiryDate = '2027-01-20';
  const expCmp = compareJsonAndSqlite(expDrift, service, { now: clock });
  assert.equal(expCmp.summaryMatched, true);
  assert.equal(expCmp.detailsMatched, false);
  assert.equal(expCmp.matched, false);
  assert.ok(expCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu') && d.path.endsWith('.expiryDate')));

  // 4) 篡改最早第 1 条批次归属（采购单归属 orderId 错指向第 2 单）-> summaryMatched=true 但 matched=false
  const orderAttrDrift = structuredClone(jsonState);
  orderAttrDrift.inventory.longxu.batches[0].orderId = orderAttrDrift.procurement[1].id;
  const orderAttrCmp = compareJsonAndSqlite(orderAttrDrift, service, { now: clock });
  assert.equal(orderAttrCmp.summaryMatched, true);
  assert.equal(orderAttrCmp.detailsMatched, false);
  assert.equal(orderAttrCmp.matched, false);
  assert.ok(orderAttrCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu') && d.path.endsWith('.orderRef')));

  // 5) 篡改最早第 1 条批次商品归属（productId）与阶段归属（receiptStage）-> matched=false
  const prodIdDrift = structuredClone(jsonState);
  prodIdDrift.inventory.longxu.batches[0].productId = 'rice-pho';
  prodIdDrift.inventory.longxu.batches[0].receiptStage = 'reship';
  const prodIdCmp = compareJsonAndSqlite(prodIdDrift, service, { now: clock });
  assert.equal(prodIdCmp.matched, false);
  assert.equal(prodIdCmp.detailsMatched, false);
  assert.ok(prodIdCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu') && d.path.endsWith('.productId')));

  // 6) 篡改最早第 1 条批次门店归属（从 longxu 挪到 wanxiu）-> matched=false
  const storeAttrDrift = structuredClone(jsonState);
  const [movedBatch] = storeAttrDrift.inventory.longxu.batches.splice(0, 1);
  storeAttrDrift.inventory.wanxiu ??= { riceGrams: 1000, ingredients: {}, holds: {}, debits: {}, refunds: {}, receipts: {}, supplies: {}, batches: [], movements: [] };
  storeAttrDrift.inventory.wanxiu.batches.push(movedBatch);
  const storeAttrCmp = compareJsonAndSqlite(storeAttrDrift, service, { now: clock });
  assert.equal(storeAttrCmp.matched, false);
  assert.equal(storeAttrCmp.detailsMatched, false);
  assert.ok(storeAttrCmp.diffs.some(d => d.path.includes('details.inventoryBatches.longxu')));
  assert.ok(storeAttrCmp.diffs.some(d => d.path.includes('details.inventoryBatches.wanxiu')));
});

// ============================================================================
// PR17 二轮 P1-03：超时订单重放（重放前统一超时处理，返回 expired，不建新单不占库存）
// ============================================================================

test('PR17 二轮 P1-03 超时订单重放：超 15 分钟重放（无键/同键/换键及 JSON 模式）统一先过期并返回 expired，不建新单不占库存', async t => {
  // 1) SQLite 模式
  let currentTime = new Date('2026-12-16T04:00:00Z');
  const sq = await startServerHttp(t, {
    db: null,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => currentTime,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const db = sq.server.sqliteService.db;

  const legacyPayload = {
    storeId: 'longxu',
    clientId: 'r2-p103-legacy-client',
    requestId: 'r2-p103-legacy-req',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  };
  const explicitPayload = {
    storeId: 'longxu',
    clientId: 'r2-p103-idem-client',
    requestId: 'r2-p103-idem-req',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  };

  // T0 创建两笔待付款订单：一笔无显式幂等键、一笔带显式 Idempotency-Key
  const oLegacy = await sq.call('/api/orders', legacyPayload);
  assert.equal(oLegacy.status, 200);
  assert.equal(oLegacy.data.status, 'pending_payment');

  const oExplicit = await sq.call('/api/orders', explicitPayload, { 'idempotency-key': 'r2-p103-key-01' });
  assert.equal(oExplicit.status, 200);
  assert.equal(oExplicit.data.status, 'pending_payment');

  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 2);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    400
  );

  // T0 + 14 分钟（未超时）重放仍返回 pending_payment 且不重复占库存
  currentTime = new Date('2026-12-16T04:14:00Z');
  const beforeTimeoutReplay = await sq.call('/api/orders', legacyPayload);
  assert.equal(beforeTimeoutReplay.status, 200);
  assert.equal(beforeTimeoutReplay.data.status, 'pending_payment');
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 2);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    400
  );

  // T0 + 16 分钟（超过 15 分钟库存保留期，此前未触发过其他清理）
  currentTime = new Date('2026-12-16T04:16:00Z');
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [oLegacy.data.id]).status, 'pending_payment');

  // A) 旧客户端无显式幂等键重放 -> 重放前统一超时落库，返回 expired（严禁返回 pending_payment），不建新单不占库存
  const replayLegacy = await sq.call('/api/orders', legacyPayload);
  assert.equal(replayLegacy.status, 200);
  assert.equal(replayLegacy.data.id, oLegacy.data.id);
  assert.equal(replayLegacy.data.status, 'expired');
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 2);
  assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [oLegacy.data.id]).status, 'expired');
  const balAfter = db.get("SELECT on_hand_qty, reserved_qty, available_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'");
  assert.equal(balAfter.reserved_qty, 0);
  assert.equal(balAfter.available_qty, balAfter.on_hand_qty);
  assert.equal(
    db.get('SELECT status FROM inventory_reservations WHERE order_id = ? LIMIT 1', [oLegacy.data.id]).status,
    'expired'
  );

  // B) 携带原显式 Idempotency-Key 重放 -> 同样返回 expired（不返回陈旧缓存的 pending_payment），不建新单不占库存
  const replayExplicit = await sq.call('/api/orders', explicitPayload, { 'idempotency-key': 'r2-p103-key-01' });
  assert.equal(replayExplicit.status, 200);
  assert.equal(replayExplicit.data.id, oExplicit.data.id);
  assert.equal(replayExplicit.data.status, 'expired');
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 2);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    0
  );

  // C) 换新 Idempotency-Key 但同 (clientId, requestId) 重放 -> 返回 expired，不建新单不占库存
  const replayDiffKey = await sq.call('/api/orders', legacyPayload, { 'idempotency-key': 'r2-p103-key-02' });
  assert.equal(replayDiffKey.status, 200);
  assert.equal(replayDiffKey.data.id, oLegacy.data.id);
  assert.equal(replayDiffKey.data.status, 'expired');
  assert.equal(db.get('SELECT COUNT(*) AS cnt FROM orders').cnt, 2);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    0
  );

  // D) 超时后异参数重放仍严格拒 409；对已过期订单付款同样拒 409
  assert.equal(
    (await sq.call('/api/orders', {
      ...legacyPayload,
      items: [{ productId: 'beef-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    })).status,
    409
  );
  assert.equal((await sq.call(`/api/orders/${oLegacy.data.id}/pay`, { clientId: 'r2-p103-legacy-client' })).status, 409);
  assert.equal((await sq.call(`/api/orders/${oExplicit.data.id}/pay`, { clientId: 'r2-p103-idem-client' })).status, 409);

  // 2) JSON 模式同等行为：超 15 分钟重放返回 expired，不建新单不占库存，付款拒 409
  let jsonTime = new Date('2026-12-16T04:00:00Z');
  const js = await startServerHttp(t, {
    db: null,
    storageBackend: 'json',
    auditLogPath: null,
    now: () => jsonTime,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const jsStore = await js.login('store', 'longxu');
  const jsPayload = {
    storeId: 'longxu',
    clientId: 'r2-p103-json-client',
    requestId: 'r2-p103-json-req',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  };
  const jCreated = await js.call('/api/orders', jsPayload);
  assert.equal(jCreated.status, 200);
  assert.equal(jCreated.data.status, 'pending_payment');
  const orderCountAfterCreate = (await js.call('/api/orders?storeId=longxu', undefined, jsStore)).data.orders.length;

  jsonTime = new Date('2026-12-16T04:16:00Z');
  const jReplay = await js.call('/api/orders', jsPayload);
  assert.equal(jReplay.status, 200);
  assert.equal(jReplay.data.id, jCreated.data.id);
  assert.equal(jReplay.data.status, 'expired');
  assert.equal((await js.call('/api/orders?storeId=longxu', undefined, jsStore)).data.orders.length, orderCountAfterCreate);
  assert.equal((await js.call('/api/procurement', undefined, jsStore)).data.inventory.heldRiceGrams, 0);
  assert.equal((await js.call(`/api/orders/${jCreated.data.id}/pay`, { clientId: 'r2-p103-json-client' })).status, 409);
});

// ============================================================================
// PR17 三轮 P1：订单超时变更须同事务登记业务写入并更新恢复保护指纹（manifest 同步）
// ============================================================================

test('PR17 三轮 P1 独立超时入口（expireTimedOutOrders）：单批次真实落库登记业务写入、同步 manifest，且恢复超时前旧库拒启', async t => {
  const baseDir = makeTempDir(t, 'xunwei-r3-p1-standalone-');
  const jsonDir = join(baseDir, 'json-store');
  const sqliteDir = join(baseDir, 'sqlite-store');
  const backupDir = join(baseDir, 'backups');
  mkdirSync(jsonDir, { recursive: true });
  mkdirSync(sqliteDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });

  const jsonFile = join(jsonDir, 'demo.json');
  const sqliteFile = join(sqliteDir, 'xunwei.sqlite');
  const backupBeforeTimeout = join(backupDir, 'before-timeout.sqlite');
  const backupAfterTimeout = join(backupDir, 'after-timeout.sqlite');
  const jsonManifestPath = deriveStorageStatePath(jsonFile);
  const sqliteManifestPath = deriveStorageStatePath(sqliteFile);

  const t0 = new Date('2026-12-16T05:00:00Z');
  const tBeforeExpire = new Date('2026-12-16T05:10:00Z');
  const tExpire = new Date('2026-12-16T05:16:00Z');

  const removeSqliteSidecars = target => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { rmSync(target + suffix, { force: true }); } catch { /* ignore */ }
    }
  };

  // 1) 创建两笔待付款订单（count=2），确认未超时前调用清理不变更计数/指纹，并备份超时前旧库
  let o1Id;
  let o2Id;
  let beforeGate;
  {
    let clock = t0;
    const ctx1 = await startServerHttp(t, {
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => clock,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const r1 = await ctx1.call('/api/orders', {
      storeId: 'longxu',
      clientId: 'r3-p1-client-01',
      requestId: 'r3-p1-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    const r2 = await ctx1.call('/api/orders', {
      storeId: 'longxu',
      clientId: 'r3-p1-client-02',
      requestId: 'r3-p1-req-02',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    o1Id = r1.data.id;
    o2Id = r2.data.id;

    beforeGate = ctx1.server.sqliteService.getRollbackGateStatus();
    assert.equal(beforeGate.businessWriteCount, 2);
    assert.equal(beforeGate.lastBusinessWriteAction, 'order.create');
    assert.ok(beforeGate.lastBusinessWriteId);

    // 未到 15 分钟时清理：无变更，计数与指纹不变
    clock = tBeforeExpire;
    const noOp = ctx1.server.sqliteService.expireTimedOutOrders(tBeforeExpire);
    assert.deepEqual(noOp, []);
    const stillGate = ctx1.server.sqliteService.getRollbackGateStatus();
    assert.equal(stillGate.businessWriteCount, 2);
    assert.equal(stillGate.lastBusinessWriteId, beforeGate.lastBusinessWriteId);
    assert.equal(stillGate.lastBusinessWriteAt, beforeGate.lastBusinessWriteAt);

    await new Promise(resolveClose => ctx1.server.close(resolveClose));
    copyFileSync(sqliteFile, backupBeforeTimeout);
  }

  // 2) 重启后在超时时刻调用独立入口 expireTimedOutOrders()：同批次 2 单过期只计 +1，指纹更新且双清单同步
  let afterGate;
  {
    const ctx2 = await startServerHttp(t, {
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => tExpire,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const expired = ctx2.server.sqliteService.expireTimedOutOrders(tExpire);
    assert.equal(expired.length, 2);

    const db = ctx2.server.sqliteService.db;
    assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [o1Id]).status, 'expired');
    assert.equal(db.get('SELECT status FROM orders WHERE id = ?', [o2Id]).status, 'expired');
    assert.equal(
      db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
      0
    );
    assert.equal(db.get("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'order.expire'").cnt, 2);

    afterGate = ctx2.server.sqliteService.getRollbackGateStatus();
    assert.equal(afterGate.businessWriteCount, 3, '单批次过期 2 笔订单应登记为 +1 次业务写入');
    assert.equal(afterGate.lastBusinessWriteAction, 'order.expire');
    assert.equal(afterGate.lastBusinessWriteAt, tExpire.toISOString());
    assert.ok(afterGate.lastBusinessWriteId && afterGate.lastBusinessWriteId !== beforeGate.lastBusinessWriteId);

    const jm = readStorageManifest(jsonManifestPath);
    const sm = readStorageManifest(sqliteManifestPath);
    for (const [label, m] of [['JSON 清单', jm], ['SQLite 清单', sm]]) {
      assert.equal(m.cutoverLocked, true, `${label} 应保持 cutoverLocked`);
      assert.equal(m.businessWriteCount, 3, `${label} 计数应同步为 3`);
      assert.equal(m.lastBusinessWriteId, afterGate.lastBusinessWriteId, `${label} lastBusinessWriteId 应与库内一致`);
      assert.equal(m.lastBusinessWriteAt, tExpire.toISOString(), `${label} lastBusinessWriteAt 应与库内一致`);
      assert.equal(m.lastBusinessWriteAction, 'order.expire', `${label} lastBusinessWriteAction 应为 order.expire`);
    }

    await new Promise(resolveClose => ctx2.server.close(resolveClose));
    copyFileSync(sqliteFile, backupAfterTimeout);
  }

  // 3) 用超时前旧库替换当前库 -> 启动防护必须因计数/指纹回退拒绝启动，且清单不被回退
  removeSqliteSidecars(sqliteFile);
  copyFileSync(backupBeforeTimeout, sqliteFile);
  assert.throws(
    () => createDemoServer({
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => tExpire,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    }),
    err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_STATE_REGRESSION'
  );
  assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 3);
  assert.equal(readStorageManifest(jsonManifestPath).lastBusinessWriteId, afterGate.lastBusinessWriteId);
  assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 3);
  assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterGate.lastBusinessWriteId);
  assert.equal(existsSync(join(jsonDir, 'server.lock')), false);
  assert.equal(existsSync(join(sqliteDir, 'server.lock')), false);

  // 4) 恢复超时后的最新库 -> 正常启动且数据与计数一致
  removeSqliteSidecars(sqliteFile);
  copyFileSync(backupAfterTimeout, sqliteFile);
  const recovered = await startServerHttp(t, {
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => tExpire,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  assert.equal(recovered.server.sqliteService.getRollbackGateStatus().businessWriteCount, 3);
  assert.equal(recovered.server.sqliteService.getRollbackGateStatus().lastBusinessWriteId, afterGate.lastBusinessWriteId);
  await new Promise(resolveClose => recovered.server.close(resolveClose));
});

test('PR17 三轮 P1 支付前与重放前超时入口同步 manifest、旧库拒启及事务回滚不污染清单', async t => {
  const removeSqliteSidecars = target => {
    for (const suffix of ['', '-wal', '-shm']) {
      try { rmSync(target + suffix, { force: true }); } catch { /* ignore */ }
    }
  };

  // ===== 场景 A：支付前超时清理（POST /api/orders/:id/pay 返回 409）同步清单 + 恢复超时前旧库拒启 =====
  {
    const dir = makeTempDir(t, 'xunwei-r3-p1-pay-');
    const jsonFile = join(dir, 'json', 'demo.json');
    const sqliteFile = join(dir, 'sqlite', 'xunwei.sqlite');
    const backupBefore = join(dir, 'before-pay-timeout.sqlite');
    mkdirSync(dirname(jsonFile), { recursive: true });
    mkdirSync(dirname(sqliteFile), { recursive: true });
    const jsonManifestPath = deriveStorageStatePath(jsonFile);
    const sqliteManifestPath = deriveStorageStatePath(sqliteFile);

    const t0 = new Date('2026-12-16T06:00:00Z');
    const tExpire = new Date('2026-12-16T06:16:00Z');
    const tAfter = new Date('2026-12-16T06:18:00Z');

    let orderId;
    let beforeId;
    {
      const ctx1 = await startServerHttp(t, {
        db: jsonFile,
        sqlitePath: sqliteFile,
        storageBackend: 'sqlite',
        auditLogPath: null,
        seed: false,
        now: () => t0,
        env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      });
      const created = await ctx1.call('/api/orders', {
        storeId: 'longxu',
        clientId: 'r3-pay-client',
        requestId: 'r3-pay-req-01',
        items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
      });
      assert.equal(created.status, 200);
      orderId = created.data.id;
      beforeId = ctx1.server.sqliteService.getRollbackGateStatus().lastBusinessWriteId;
      assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 1);
      await new Promise(resolveClose => ctx1.server.close(resolveClose));
      copyFileSync(sqliteFile, backupBefore);
    }

    let afterExpireId;
    {
      let clock = tExpire;
      const ctx2 = await startServerHttp(t, {
        db: jsonFile,
        sqlitePath: sqliteFile,
        storageBackend: 'sqlite',
        auditLogPath: null,
        seed: false,
        now: () => clock,
        env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      });

      const latePay = await ctx2.call(`/api/orders/${orderId}/pay`, { clientId: 'r3-pay-client' });
      assert.equal(latePay.status, 409);

      const gate = ctx2.server.sqliteService.getRollbackGateStatus();
      assert.equal(gate.businessWriteCount, 2);
      assert.equal(gate.lastBusinessWriteAction, 'order.expire');
      assert.equal(gate.lastBusinessWriteAt, tExpire.toISOString());
      assert.ok(gate.lastBusinessWriteId && gate.lastBusinessWriteId !== beforeId);
      afterExpireId = gate.lastBusinessWriteId;

      const jm = readStorageManifest(jsonManifestPath);
      const sm = readStorageManifest(sqliteManifestPath);
      assert.equal(jm.businessWriteCount, 2);
      assert.equal(jm.lastBusinessWriteId, afterExpireId);
      assert.equal(jm.lastBusinessWriteAt, tExpire.toISOString());
      assert.equal(jm.lastBusinessWriteAction, 'order.expire');
      assert.equal(sm.businessWriteCount, 2);
      assert.equal(sm.lastBusinessWriteId, afterExpireId);
      assert.equal(sm.lastBusinessWriteAt, tExpire.toISOString());
      assert.equal(sm.lastBusinessWriteAction, 'order.expire');

      // 对已 expired 订单重复支付：仍返回 409，计数与指纹不变
      clock = tAfter;
      const repeatPay = await ctx2.call(`/api/orders/${orderId}/pay`, { clientId: 'r3-pay-client' });
      assert.equal(repeatPay.status, 409);
      assert.equal(ctx2.server.sqliteService.getRollbackGateStatus().businessWriteCount, 2);
      assert.equal(ctx2.server.sqliteService.getRollbackGateStatus().lastBusinessWriteId, afterExpireId);
      assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 2);
      assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterExpireId);

      await new Promise(resolveClose => ctx2.server.close(resolveClose));
    }

    // 恢复支付超时清理前的旧库 -> 拒绝启动
    removeSqliteSidecars(sqliteFile);
    copyFileSync(backupBefore, sqliteFile);
    assert.throws(
      () => createDemoServer({
        db: jsonFile,
        sqlitePath: sqliteFile,
        storageBackend: 'sqlite',
        auditLogPath: null,
        seed: false,
        now: () => tAfter,
        env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
      }),
      err => err instanceof StorageConfigError && err.code === 'ERR_SQLITE_STATE_REGRESSION'
    );
    assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 2);
    assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterExpireId);
  }

  // ===== 场景 B：下单重放前超时清理同步 manifest + 事务失败回滚不得更新 manifest =====
  {
    const dir = makeTempDir(t, 'xunwei-r3-p1-replay-');
    const jsonFile = join(dir, 'json', 'demo.json');
    const sqliteFile = join(dir, 'sqlite', 'xunwei.sqlite');
    mkdirSync(dirname(jsonFile), { recursive: true });
    mkdirSync(dirname(sqliteFile), { recursive: true });
    const jsonManifestPath = deriveStorageStatePath(jsonFile);
    const sqliteManifestPath = deriveStorageStatePath(sqliteFile);

    const t0 = new Date('2026-12-16T07:00:00Z');
    const tExpire = new Date('2026-12-16T07:16:00Z');
    const tAfter = new Date('2026-12-16T07:18:00Z');
    let clock = t0;

    const ctx = await startServerHttp(t, {
      db: jsonFile,
      sqlitePath: sqliteFile,
      storageBackend: 'sqlite',
      auditLogPath: null,
      seed: false,
      now: () => clock,
      env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
    });
    const storeHeaders = await ctx.login('store', 'longxu');

    const payload = {
      storeId: 'longxu',
      clientId: 'r3-replay-client',
      requestId: 'r3-replay-req-01',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    };
    const created = await ctx.call('/api/orders', payload, { 'idempotency-key': 'r3-replay-idem-01' });
    assert.equal(created.status, 200);
    assert.equal(created.data.status, 'pending_payment');

    // 先打烊（count=2）
    const closed = await ctx.call('/api/store/status', { isOpen: false }, storeHeaders);
    assert.equal(closed.status, 200);
    const beforeFailGate = ctx.server.sqliteService.getRollbackGateStatus();
    assert.equal(beforeFailGate.businessWriteCount, 2);

    // 推进至超时后，发起新下单命中 STORE_CLOSED 导致事务整体回滚 -> 库内与清单计数/指纹均不得变更
    clock = tExpire;
    const failedNew = await ctx.call('/api/orders', {
      storeId: 'longxu',
      clientId: 'r3-replay-other',
      requestId: 'r3-replay-other-req',
      items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
    });
    assert.equal(failedNew.status, 409);
    assert.equal(failedNew.data.code, 'STORE_CLOSED');
    assert.equal(
      ctx.server.sqliteService.db.get('SELECT status FROM orders WHERE id = ?', [created.data.id]).status,
      'pending_payment',
      '事务失败回滚后原订单不得落库 expired'
    );
    assert.equal(ctx.server.sqliteService.getRollbackGateStatus().businessWriteCount, 2);
    assert.equal(ctx.server.sqliteService.getRollbackGateStatus().lastBusinessWriteId, beforeFailGate.lastBusinessWriteId);
    assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 2);
    assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, beforeFailGate.lastBusinessWriteId);

    // 携带原幂等键重放 -> 事务提交超时过期落库并返回 expired，计数 +1 且双清单同步一致
    const replayed = await ctx.call('/api/orders', payload, { 'idempotency-key': 'r3-replay-idem-01' });
    assert.equal(replayed.status, 200);
    assert.equal(replayed.data.status, 'expired');

    const afterReplayGate = ctx.server.sqliteService.getRollbackGateStatus();
    assert.equal(afterReplayGate.businessWriteCount, 3);
    assert.equal(afterReplayGate.lastBusinessWriteAction, 'order.expire');
    assert.equal(afterReplayGate.lastBusinessWriteAt, tExpire.toISOString());
    assert.ok(afterReplayGate.lastBusinessWriteId && afterReplayGate.lastBusinessWriteId !== beforeFailGate.lastBusinessWriteId);

    assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 3);
    assert.equal(readStorageManifest(jsonManifestPath).lastBusinessWriteId, afterReplayGate.lastBusinessWriteId);
    assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 3);
    assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterReplayGate.lastBusinessWriteId);

    // 再次重放已 expired 订单 -> 不重复计数、指纹不变
    clock = tAfter;
    const replayedAgain = await ctx.call('/api/orders', payload, { 'idempotency-key': 'r3-replay-idem-01' });
    assert.equal(replayedAgain.status, 200);
    assert.equal(replayedAgain.data.status, 'expired');
    assert.equal(ctx.server.sqliteService.getRollbackGateStatus().businessWriteCount, 3);
    assert.equal(ctx.server.sqliteService.getRollbackGateStatus().lastBusinessWriteId, afterReplayGate.lastBusinessWriteId);
    assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 3);
    assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterReplayGate.lastBusinessWriteId);
  }
});

test('PR17 三轮 P1 无效重复清理不虚增计数与孤立超时预占释放边界校验', async t => {
  const dir = makeTempDir(t, 'xunwei-r3-p1-noop-');
  const jsonFile = join(dir, 'json', 'demo.json');
  const sqliteFile = join(dir, 'sqlite', 'xunwei.sqlite');
  mkdirSync(dirname(jsonFile), { recursive: true });
  mkdirSync(dirname(sqliteFile), { recursive: true });
  const jsonManifestPath = deriveStorageStatePath(jsonFile);
  const sqliteManifestPath = deriveStorageStatePath(sqliteFile);

  const t0 = new Date('2026-12-16T08:00:00Z');
  const t1 = new Date('2026-12-16T08:16:00Z');
  const t2 = new Date('2026-12-16T08:20:00Z');
  const t3 = new Date('2026-12-16T08:25:00Z');
  let clock = t0;

  const ctx = await startServerHttp(t, {
    db: jsonFile,
    sqlitePath: sqliteFile,
    storageBackend: 'sqlite',
    auditLogPath: null,
    seed: false,
    now: () => clock,
    env: { ...TEST_DEMO_ENV, DEMO_MODE: '1' },
  });
  const svc = ctx.server.sqliteService;

  // 1) 无任何订单时多次调用超时清理：计数保持 0，cutoverLocked=false，指纹保持 null
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(svc.expireTimedOutOrders(t0), []);
    const g = svc.getRollbackGateStatus();
    assert.equal(g.businessWriteCount, 0);
    assert.equal(g.lastBusinessWriteId, null);
    assert.equal(g.lastBusinessWriteAt, null);
    assert.equal(g.lastBusinessWriteAction, null);
    assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 0);
    assert.equal(readStorageManifest(jsonManifestPath).cutoverLocked, false);
    assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 0);
    assert.equal(readStorageManifest(sqliteManifestPath).cutoverLocked, false);
  }

  // 2) 创建待付款订单并超时清理 1 次 -> count=2；后续反复清理已 expired 订单 -> 计数与指纹恒定
  const created = await ctx.call('/api/orders', {
    storeId: 'longxu',
    clientId: 'r3-noop-client',
    requestId: 'r3-noop-req-01',
    items: [{ productId: 'tomato-pho', sizeId: 'regular', toppingIds: [], qty: 1 }],
  });
  assert.equal(created.status, 200);
  assert.equal(svc.getRollbackGateStatus().businessWriteCount, 1);

  clock = t1;
  assert.equal(svc.expireTimedOutOrders(t1).length, 1);
  const afterFirst = svc.getRollbackGateStatus();
  assert.equal(afterFirst.businessWriteCount, 2);
  assert.equal(afterFirst.lastBusinessWriteAction, 'order.expire');
  assert.equal(afterFirst.lastBusinessWriteAt, t1.toISOString());

  clock = t2;
  assert.deepEqual(svc.expireTimedOutOrders(t2), []);
  assert.deepEqual(svc.expireTimedOutOrders(t2, { storeId: 'longxu' }), []);
  assert.deepEqual(svc.expireTimedOutOrders(t2, { storeId: 'wanxiu' }), []);
  const afterRepeats = svc.getRollbackGateStatus();
  assert.equal(afterRepeats.businessWriteCount, 2);
  assert.equal(afterRepeats.lastBusinessWriteId, afterFirst.lastBusinessWriteId);
  assert.equal(afterRepeats.lastBusinessWriteAt, afterFirst.lastBusinessWriteAt);
  assert.equal(readStorageManifest(jsonManifestPath).businessWriteCount, 2);
  assert.equal(readStorageManifest(jsonManifestPath).lastBusinessWriteId, afterFirst.lastBusinessWriteId);
  assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 2);
  assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterFirst.lastBusinessWriteId);

  // 3) 边界场景：订单已为 expired 但存在残留超时 active 预占 -> 释放预占真实落库后仍登记业务写入并同步清单
  const db = svc.db;
  db.run(
    `UPDATE inventory_reservations
        SET status = 'active', released_at = NULL, expires_at = ?
      WHERE order_id = ? AND ingredient_id = 'rice-pho'`,
    [t2.toISOString(), created.data.id]
  );
  db.run(
    `UPDATE inventory_balances
        SET reserved_qty = reserved_qty + 200,
            available_qty = available_qty - 200
      WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'`
  );

  clock = t3;
  assert.deepEqual(svc.expireTimedOutOrders(t3, { storeId: 'longxu' }), []);
  const afterOrphanRelease = svc.getRollbackGateStatus();
  assert.equal(afterOrphanRelease.businessWriteCount, 3);
  assert.equal(afterOrphanRelease.lastBusinessWriteAction, 'order.expire');
  assert.equal(afterOrphanRelease.lastBusinessWriteAt, t3.toISOString());
  assert.notEqual(afterOrphanRelease.lastBusinessWriteId, afterFirst.lastBusinessWriteId);
  assert.equal(readStorageManifest(sqliteManifestPath).businessWriteCount, 3);
  assert.equal(readStorageManifest(sqliteManifestPath).lastBusinessWriteId, afterOrphanRelease.lastBusinessWriteId);
  assert.equal(
    db.get("SELECT reserved_qty FROM inventory_balances WHERE store_id = 'longxu' AND ingredient_id = 'rice-pho'").reserved_qty,
    0
  );

  // 释放完孤立预占后再次重复清理 -> 计数与指纹不再变化
  assert.deepEqual(svc.expireTimedOutOrders(t3, { storeId: 'longxu' }), []);
  assert.equal(svc.getRollbackGateStatus().businessWriteCount, 3);
  assert.equal(svc.getRollbackGateStatus().lastBusinessWriteId, afterOrphanRelease.lastBusinessWriteId);
});
