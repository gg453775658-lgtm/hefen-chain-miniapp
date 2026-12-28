/**
 * SQLite 短事务助手（PostgreSQL 兼容语义）。
 *
 * 事务铁律（XW-501 / GPT 架构审查约束）：
 * 1. 最外层事务固定使用 `BEGIN IMMEDIATE`，提前获取写锁，避免并发读写升级死锁。
 * 2. 事务回调必须严格同步执行，严禁在事务内进行网络 I/O、HTTP 调用、定时器等待或返回 Promise；
 *    若检测到异步回调将立即回滚并抛出 ERR_ASYNC_TRANSACTION_FORBIDDEN。
 * 3. 支持安全嵌套调用：嵌套层级自动降级为 `SAVEPOINT` / `RELEASE SAVEPOINT` /
 *    `ROLLBACK TO SAVEPOINT`，内层失败仅回滚至保存点，未捕获则继续触发外层全量回滚。
 * 4. 任何步骤抛错均确保原子回滚并向上抛出原始异常，绝不静默吞错。
 */

const txStateByDb = new WeakMap();

function getTxState(db) {
  let state = txStateByDb.get(db);
  if (!state) {
    state = { depth: 0, seq: 0 };
    txStateByDb.set(db, state);
  }
  return state;
}

export class AsyncTransactionError extends Error {
  constructor() {
    super('事务回调严禁返回 Promise 或执行异步/网络等待，已自动回滚事务');
    this.name = 'AsyncTransactionError';
    this.code = 'ERR_ASYNC_TRANSACTION_FORBIDDEN';
  }
}

export function isInTransaction(db) {
  const state = txStateByDb.get(db);
  return Boolean(state && state.depth > 0);
}

export function getTransactionDepth(db) {
  const state = txStateByDb.get(db);
  return state ? state.depth : 0;
}

export function withTransaction(db, fn) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('withTransaction 需要有效的数据库连接对象');
  }
  if (typeof fn !== 'function') {
    throw new TypeError('withTransaction 需要同步回调函数');
  }

  const state = getTxState(db);
  const isNested = state.depth > 0;
  const savepointName = isNested ? `xw_sp_${++state.seq}` : null;

  if (isNested) {
    db.exec(`SAVEPOINT ${savepointName};`);
  } else {
    db.exec('BEGIN IMMEDIATE;');
  }
  state.depth += 1;

  let result;
  try {
    result = fn(db);
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
      // 防止未处理的 rejection 导致进程异常，同时立即回滚并拒绝对异步事务的支持
      Promise.resolve(result).catch(() => {});
      throw new AsyncTransactionError();
    }
  } catch (err) {
    try {
      if (isNested) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      } else {
        db.exec('ROLLBACK;');
      }
    } finally {
      state.depth = Math.max(0, state.depth - 1);
    }
    throw err;
  }

  try {
    if (isNested) {
      db.exec(`RELEASE SAVEPOINT ${savepointName};`);
    } else {
      db.exec('COMMIT;');
    }
  } catch (commitErr) {
    try {
      if (isNested) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      } else {
        db.exec('ROLLBACK;');
      }
    } catch {
      // ignore rollback error after failed commit
    }
    throw commitErr;
  } finally {
    state.depth = Math.max(0, state.depth - 1);
  }

  return result;
}
