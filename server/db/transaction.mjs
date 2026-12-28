import { isAsyncFunction } from 'node:util/types';

/**
 * SQLite 短事务助手（PostgreSQL 兼容语义）。
 *
 * 事务铁律（XW-501 / PR16 P1-01）：
 * 1. 最外层事务固定使用 `BEGIN IMMEDIATE`，提前获取写锁，避免并发读写升级死锁。
 * 2. 执行前即拒绝 async 函数 / async generator 回调；普通函数若返回 Promise/thenable
 *    则立即失效事务句柄、回滚事务并抛出 ERR_ASYNC_TRANSACTION_FORBIDDEN。
 * 3. 事务回调接收独立作用域事务句柄 `tx`；事务提交或回滚结束后该句柄立即失效，
 *    任何延迟回调（microtask/timer）再通过 `tx` 读写将直接抛 ERR_TRANSACTION_EXPIRED 且绝不落库。
 * 4. 支持安全嵌套调用：嵌套层级自动降级为 `SAVEPOINT` / `RELEASE SAVEPOINT` /
 *    `ROLLBACK TO SAVEPOINT`，内层失败仅回滚至保存点，未捕获则继续触发外层全量回滚。
 * 5. 回滚失败绝不静默吞错，显式抛出 ERR_TRANSACTION_ROLLBACK_FAILED 报告原始错误与回滚错误。
 */

const txStateByDb = new WeakMap();
const txHandleMeta = new WeakMap();

function getTxState(rootDb) {
  let state = txStateByDb.get(rootDb);
  if (!state) {
    state = { depth: 0, seq: 0 };
    txStateByDb.set(rootDb, state);
  }
  return state;
}

export class AsyncTransactionError extends Error {
  constructor(message = '事务回调严禁使用 async 函数、返回 Promise/thenable 或执行异步/网络等待') {
    super(message);
    this.name = 'AsyncTransactionError';
    this.code = 'ERR_ASYNC_TRANSACTION_FORBIDDEN';
  }
}

export class TransactionExpiredError extends Error {
  constructor(message = '事务已结束（已提交或已回滚），事务句柄已失效，禁止在延迟回调中继续读写') {
    super(message);
    this.name = 'TransactionExpiredError';
    this.code = 'ERR_TRANSACTION_EXPIRED';
  }
}

export class TransactionRollbackError extends Error {
  constructor(message, { originalError = null, rollbackError = null } = {}) {
    super(message, originalError ? { cause: originalError } : undefined);
    this.name = 'TransactionRollbackError';
    this.code = 'ERR_TRANSACTION_ROLLBACK_FAILED';
    this.originalError = originalError;
    this.rollbackError = rollbackError;
    this.rollbackSucceeded = false;
  }
}

export function isThenable(value) {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function'
  );
}

export function assertSyncCallback(fn, label = '事务回调') {
  if (typeof fn !== 'function') {
    throw new TypeError(`${label}必须为同步函数`);
  }
  const tag = Object.prototype.toString.call(fn);
  if (isAsyncFunction(fn) || tag === '[object AsyncFunction]' || tag === '[object AsyncGeneratorFunction]') {
    throw new AsyncTransactionError(`${label}严禁传入 async 函数或异步生成器，已拒绝执行`);
  }
}

function resolveRootDb(dbOrTx) {
  if (!dbOrTx || typeof dbOrTx !== 'object') {
    throw new TypeError('withTransaction 需要有效的数据库连接对象');
  }
  const meta = txHandleMeta.get(dbOrTx);
  if (meta) {
    if (!meta.isActive()) {
      throw new TransactionExpiredError();
    }
    return meta.rootDb;
  }
  if (typeof dbOrTx.exec !== 'function') {
    throw new TypeError('withTransaction 需要有效的数据库连接对象');
  }
  return dbOrTx;
}

function createScopedTxHandle(rootDb, isActive) {
  const assertActive = () => {
    if (!isActive()) {
      throw new TransactionExpiredError();
    }
  };

  const handle = {
    get dialect() {
      return rootDb.dialect;
    },
    get path() {
      return rootDb.path;
    },
    get inMemory() {
      return rootDb.inMemory;
    },
    get sqliteVersion() {
      return rootDb.sqliteVersion;
    },
    get nodeVersion() {
      return rootDb.nodeVersion;
    },
    get pragmas() {
      return rootDb.pragmas;
    },

    get(sql, params) {
      assertActive();
      return rootDb.get(sql, params);
    },

    all(sql, params) {
      assertActive();
      return rootDb.all(sql, params);
    },

    run(sql, params) {
      assertActive();
      return rootDb.run(sql, params);
    },

    exec(sql) {
      assertActive();
      return rootDb.exec(sql);
    },

    getInfo() {
      assertActive();
      return rootDb.getInfo();
    },

    isClosed() {
      if (!isActive()) return true;
      return typeof rootDb.isClosed === 'function' ? rootDb.isClosed() : false;
    },

    close() {
      assertActive();
      const err = new Error('事务进行中禁止直接关闭数据库连接');
      err.code = 'ERR_TX_CLOSE_FORBIDDEN';
      throw err;
    },
  };

  txHandleMeta.set(handle, { rootDb, isActive });
  return handle;
}

export function isInTransaction(dbOrTx) {
  if (!dbOrTx || typeof dbOrTx !== 'object') return false;
  const meta = txHandleMeta.get(dbOrTx);
  if (meta) {
    if (!meta.isActive()) return false;
    const state = txStateByDb.get(meta.rootDb);
    return Boolean(state && state.depth > 0);
  }
  const state = txStateByDb.get(dbOrTx);
  return Boolean(state && state.depth > 0);
}

export function getTransactionDepth(dbOrTx) {
  if (!dbOrTx || typeof dbOrTx !== 'object') return 0;
  const meta = txHandleMeta.get(dbOrTx);
  if (meta) {
    if (!meta.isActive()) return 0;
    const state = txStateByDb.get(meta.rootDb);
    return state ? state.depth : 0;
  }
  const state = txStateByDb.get(dbOrTx);
  return state ? state.depth : 0;
}

export function withTransaction(dbOrTx, fn) {
  const rootDb = resolveRootDb(dbOrTx);
  // 执行前即拒绝 async 回调，不开启事务、不执行任何前缀写入
  assertSyncCallback(fn, 'withTransaction 回调');

  const state = getTxState(rootDb);
  const isNested = state.depth > 0;
  const savepointName = isNested ? `xw_sp_${++state.seq}` : null;

  if (isNested) {
    rootDb.exec(`SAVEPOINT ${savepointName};`);
  } else {
    rootDb.exec('BEGIN IMMEDIATE;');
  }
  state.depth += 1;

  let active = true;
  const tx = createScopedTxHandle(rootDb, () => active);

  let result;
  try {
    result = fn(tx);
    if (isThenable(result)) {
      active = false;
      // 防止延迟微任务因事务句柄失效抛出未处理 rejection 导致进程异常，同时立即回滚
      Promise.resolve(result).catch(() => {});
      throw new AsyncTransactionError('事务回调返回了 Promise/thenable，已立即失效事务句柄并回滚事务');
    }
  } catch (err) {
    active = false;
    let rollbackErr = null;
    try {
      if (isNested) {
        rootDb.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        rootDb.exec(`RELEASE SAVEPOINT ${savepointName};`);
      } else {
        rootDb.exec('ROLLBACK;');
      }
    } catch (rbErr) {
      rollbackErr = rbErr;
    } finally {
      state.depth = Math.max(0, state.depth - 1);
    }
    if (rollbackErr) {
      throw new TransactionRollbackError(
        `事务执行失败（${err.message}）且回滚失败（${rollbackErr.message}），数据库可能处于部分提交或不一致状态`,
        { originalError: err, rollbackError: rollbackErr }
      );
    }
    throw err;
  }

  active = false;
  try {
    if (isNested) {
      rootDb.exec(`RELEASE SAVEPOINT ${savepointName};`);
    } else {
      rootDb.exec('COMMIT;');
    }
  } catch (commitErr) {
    let rollbackErr = null;
    try {
      if (isNested) {
        rootDb.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        rootDb.exec(`RELEASE SAVEPOINT ${savepointName};`);
      } else {
        rootDb.exec('ROLLBACK;');
      }
    } catch (rbErr) {
      rollbackErr = rbErr;
    }
    if (rollbackErr) {
      throw new TransactionRollbackError(
        `事务提交失败（${commitErr.message}）且回滚失败（${rollbackErr.message}），数据库状态需人工核查`,
        { originalError: commitErr, rollbackError: rollbackErr }
      );
    }
    throw commitErr;
  } finally {
    active = false;
    state.depth = Math.max(0, state.depth - 1);
  }

  return result;
}
