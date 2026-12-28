import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILTIN_CATALOG } from '../server/catalog.mjs';
import { DEMO_CREDENTIALS } from '../server/auth.mjs';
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
} from '../server/inventory.mjs';
import {
  openDatabase,
  createSqliteStoreService,
  compareJsonAndSqlite,
  deriveStorageStatePath,
  readStorageManifest,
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
    env: { ...process.env, ...env },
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
    env: { DEMO_MODE: '1' },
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
      env: { DEMO_MODE: '1' },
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
      env: { DEMO_MODE: '1' },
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
      env: { DEMO_MODE: '1' },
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
      env: { DEMO_MODE: '1' },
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
      env: { DEMO_MODE: '1' },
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
          env: { DEMO_MODE: '1' },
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
  const hqWho = { role: 'hq', username: 'hq-demo' };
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
    env: { DEMO_MODE: '1' },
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
    env: { DEMO_MODE: '1' },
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
    env: { DEMO_MODE: '1' },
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
          const out = svc.refundOrder({ role: 'store', storeId: 'longxu', username: 'store-longxu-demo' }, orderId, {}, new Date(${JSON.stringify(fixedIso)}));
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
    const hq = { role: 'hq', username: 'hq-demo' };
    const lx = { role: 'store', storeId: 'longxu', username: 'store-longxu-demo' };
    const courier = { role: 'logistics', username: 'logistics-demo' };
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
          { role: 'store', storeId: 'longxu', username: 'store-longxu-demo' },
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
          { role: 'hq', username: 'hq-demo' },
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
