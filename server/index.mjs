import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from './catalog.mjs';
import { validateDemoData } from './state-validate.mjs';
import { acquireExclusiveLock, deriveServerLockPath } from './locks.mjs';
import {
  Fault, requireThat, bizDate, storeById, seedState,
  createOrder, payOrder, refundOrder, changeStatus, settle,
  hqView, updateBanner,
  getStoreOps, setStoreBusinessStatus, setProductSoldOut,
} from './model.mjs';
import {
  supplyView, supplyPayables, placeSupplyOrder, supplyApproval,
  supplyPayment, supplyDispatch, supplyReceipt, supplyResolveDiscrepancy, supplyCancel,
} from './supply.mjs';
import {
  visibleCatalog, inventoryView, hqLowStockSummary,
  reserveRetail, consumeRetail, restoreRetail, canRestoreRetailOnRefund,
  migrateLegacyHolds, pendingExpired, acceptProcurementStock,
} from './inventory.mjs';
import { buildReportsView, exportReportCsv } from './reports.mjs';
import { createAuth } from './auth.mjs';
import { createAuditLogger, maskIdentifier } from './audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultDb = resolve(root, '.data/demo.json');
const staticRoutes = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['web/index.html', 'text/html; charset=utf-8']],
  ['/store', ['web/store.html', 'text/html; charset=utf-8']],
  ['/store/', ['web/store.html', 'text/html; charset=utf-8']],
  ['/store.html', ['web/store.html', 'text/html; charset=utf-8']],
  ['/hq', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/hq/', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/hq.html', ['web/hq.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['web/styles.css', 'text/css; charset=utf-8']],
  ['/common.js', ['web/common.js', 'application/javascript; charset=utf-8']],
  ['/app.js', ['web/app.js', 'application/javascript; charset=utf-8']],
  ['/store.js', ['web/store.js', 'application/javascript; charset=utf-8']],
  ['/hq.js', ['web/hq.js', 'application/javascript; charset=utf-8']],
  ['/art/banner-bowl.png', ['miniprogram/art/banner-bowl.png', 'image/png']],
]);
const isLoopbackIP = x => x === '127.0.0.1' || x === '::1' || x === '::ffff:127.0.0.1';
const statusText = { 500: '演示服务发生错误' };

function load(db, now, catalog) {
  if (!db) return seedState(now, catalog);
  let raw;
  try { raw = readFileSync(db, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return seedState(now, catalog); throw error; }
  const state = validateDemoData(raw, { catalog });
  // 升级兼容：将旧版未含配方字段的待付款占用迁移为完整占用，无法满足配方库存时直接失效以便重下单。
  migrateLegacyHolds(state, now, catalog);
  return state;
}
function persist(db, state) {
  if (!db) return;
  mkdirSync(dirname(db), { recursive: true });
  const tmp = db + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, db);
}
function json(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data));
}
async function requestBody(req) {
  requireThat((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json', '请求必须为 JSON', 415);
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length; requireThat(size <= 32768, '请求过大', 413); chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Fault('请求 JSON 无效', 400); }
  requireThat(data !== null && typeof data === 'object' && !Array.isArray(data), '请求必须是 JSON 对象'); return data;
}
// 总部当前明确为全门店管理员（区域分级授权留待 v0.6 RBAC）；门店严格限定归属本店。
function canOperate(who, storeId) {
  if (who.role === 'store') return who.storeId === storeId;
  if (who.role === 'hq') return true;
  return false;
}
function requireOperator(who, storeId) { requireThat(canOperate(who, storeId), '不能操作此门店的订单', 403); }
const requireHQ = who => requireThat(who.role === 'hq', '仅供已登录总部账号操作', 403);
function publicLogistics(order) {
  const { id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd, nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla } = order;
  return {
    id, number, storeId, deliveryStatus, deliveryDate, plannedStart, plannedEnd, nodes, events, dispatchedAt, deliveredAt, receivedAt, receipt, issue, issueResolution, sla,
    items: order.items.map(({ productId, name, qty, unit }) => ({ productId, name, qty, unit })),
  };
}

export function createDemoServer({ db = defaultDb, now = () => new Date(), env = process.env, storeAccounts, catalogPath, catalog, auditLogPath, lockPath } = {}) {
  if (lockPath !== undefined) {
    throw new Error('禁止自定义服务锁路径（lockPath），服务锁路径固定由数据文件路径推导');
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'SERVER_LOCK_PATH') && env.SERVER_LOCK_PATH !== undefined) {
    throw new Error('禁止通过环境变量 SERVER_LOCK_PATH 自定义服务锁路径，服务锁路径固定由数据文件路径推导');
  }
  if (db !== null && (typeof db !== 'string' || db.trim() === '')) {
    throw new Error('数据文件路径 db 无效');
  }

  const resolvedDbPath = typeof db === 'string' ? resolve(db) : null;
  const resolvedLockPath = resolvedDbPath ? deriveServerLockPath(resolvedDbPath) : null;

  // 服务启动先独占获取数据目录锁，再加载数据与监听，杜绝双实例同库或恢复期并发启动。
  let lockHandle = null;
  if (resolvedLockPath) {
    lockHandle = acquireExclusiveLock(resolvedLockPath, {
      owner: 'server',
      meta: { dbPath: resolvedDbPath },
      now,
      timeoutMs: 0,
      onConflictMessage: existing => (
        existing.owner === 'restore'
          ? `检测到数据恢复任务正在执行（锁文件 ${resolvedLockPath}，PID=${existing.pid}），拒绝启动服务，请等待恢复完成后再启动！`
          : `检测到同一数据文件已有存活服务实例在运行（锁文件 ${resolvedLockPath}，PID=${existing.pid}），拒绝重复启动！`
      ),
    });
  }

  function releaseServerLock() {
    process.off('exit', releaseServerLock);
    if (lockHandle) {
      lockHandle.release();
    }
  }
  if (lockHandle) {
    process.on('exit', releaseServerLock);
  }

  let activeCatalog;
  let stores;
  let products;
  let state;
  let auth;
  let audit;
  try {
    activeCatalog = catalog ?? loadCatalog(catalogPath ?? env?.CATALOG_CONFIG_PATH);
    ({ stores, products } = activeCatalog);
    state = load(resolvedDbPath, now(), activeCatalog);
    auth = createAuth(env, now, { storeAccounts, catalog: activeCatalog });
    const resolvedAuditPath = auditLogPath !== undefined
      ? auditLogPath
      : (env?.AUDIT_LOG_PATH ? resolve(env.AUDIT_LOG_PATH) : (resolvedDbPath ? resolve(dirname(resolvedDbPath), 'audit.log') : null));
    audit = createAuditLogger({ filePath: resolvedAuditPath, now });
  } catch (err) {
    releaseServerLock();
    throw err;
  }

  const server = createServer(async (req, res) => {
    try {
      requireThat(isLoopbackIP(req.socket.remoteAddress), '仅允许在本机使用演示服务', 403);
      requireThat(/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || ''), '仅接受本机地址', 403);
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (!pathname.startsWith('/api/')) {
        const file = staticRoutes.get(pathname);
        requireThat(file && ['GET', 'HEAD'].includes(req.method), '找不到页面', 404);
        let content;
        try { content = readFileSync(resolve(root, file[0])); } catch (error) { if (error.code === 'ENOENT') throw new Fault('找不到文件', 404); throw error; }
        res.writeHead(200, { 'content-type': file[1], 'content-length': content.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
        return res.end(req.method === 'HEAD' ? undefined : content);
      }

      const clock = now(), day = bizDate(clock), method = req.method;

      if (pathname === '/api/health' && method === 'GET') {
        return json(res, {
          mode: 'simulation',
          businessDate: day,
          audit: audit.getHealth(),
        });
      }
      if (pathname === '/api/stores' && method === 'GET') return json(res, { stores });
      if (pathname === '/api/catalog' && method === 'GET') {
        const store = storeById(searchParams.get('storeId') || stores[0].id, activeCatalog);
        return json(res, { store, stores, banner: state.banner, ...visibleCatalog(state, store.id, products, clock, activeCatalog) });
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const session = auth.resolveSession(req);
        requireThat(session, '未登录或会话已过期', 401);
        return json(res, { authenticated: true, ...session });
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const session = auth.resolveSession(req);
        const logoutResult = auth.logout(req);
        audit.log({
          session,
          action: 'auth.logout',
          target: session?.storeId ? `store:${session.storeId}` : (session ? `role:${session.role}` : 'session'),
          detail: {
            hadSession: Boolean(session),
            role: session?.role || null,
            storeId: session?.storeId || null,
          },
        });
        return json(res, logoutResult);
      }
      if (method === 'POST' && ['/api/auth/login', '/api/auth/store/login', '/api/auth/hq/login', '/api/auth/logistics/login'].includes(pathname)) {
        const existingSession = auth.resolveSession(req);
        const pathRole = pathname === '/api/auth/store/login'
          ? 'store'
          : pathname === '/api/auth/hq/login'
            ? 'hq'
            : pathname === '/api/auth/logistics/login'
              ? 'logistics'
              : null;
        let role = pathRole;
        let attemptedUsername = null;
        let attemptedStoreId = null;
        try {
          const body = await requestBody(req);
          role = pathRole ?? (typeof body.role === 'string' ? body.role.trim() : null);
          attemptedUsername = typeof body.username === 'string' && body.username.trim() ? body.username.trim() : null;
          attemptedStoreId = typeof body.storeId === 'string' && body.storeId.trim() ? body.storeId.trim() : null;
          const issued = auth.login(role, body);
          audit.log({
            session: { role: issued.role, username: issued.username, storeId: issued.storeId },
            action: 'auth.login.success',
            target: issued.storeId ? `store:${issued.storeId}` : `role:${issued.role}`,
            detail: {
              role: issued.role,
              storeId: issued.storeId || null,
              outcome: 'success',
            },
          });
          return json(res, issued);
        } catch (err) {
          const safeRole = ['store', 'hq', 'logistics'].includes(role) ? role : 'unknown';
          const safeStoreId = attemptedStoreId
            ? (stores.some(s => s.id === attemptedStoreId) ? attemptedStoreId : maskIdentifier(attemptedStoreId))
            : null;
          audit.log({
            session: existingSession,
            action: 'auth.login.failure',
            target: safeStoreId ? `store:${safeStoreId}` : `role:${safeRole}`,
            detail: {
              role: safeRole === 'unknown' ? null : safeRole,
              usernameDigest: maskIdentifier(attemptedUsername),
              storeId: safeStoreId,
              status: err instanceof Fault ? err.status : 500,
              code: err instanceof Fault && err.code ? err.code : null,
              reason: err instanceof Fault ? err.message : '登录异常',
              outcome: 'failure',
            },
          });
          throw err;
        }
      }

      const session = auth.resolveSession(req);
      const who = auth.actor(req);

      if (pathname === '/api/orders' && method === 'GET') {
        const clientId = searchParams.get('clientId');
        const channel = searchParams.get('channel');
        let storeId = searchParams.get('storeId');
        requireThat(who.role !== 'logistics', '配送角色不能查看门店点单记录', 403);
        if (storeId) {
          requireOperator(who, storeId);
          storeId = storeById(storeId, activeCatalog).id;
        } else if (who.role === 'store') {
          storeId = who.storeId;
        } else if (who.role === 'customer') {
          requireThat(channel !== 'pos', '顾客不能查询线下 POS 订单', 403);
          requireThat(typeof clientId === 'string' && /^[\w-]{8,90}$/.test(clientId), '缺少有效客户端编号', 400);
        }
        const list = state.orders.filter(x => {
          if (who.role === 'customer' && x.channel !== 'mini') return false;
          if (storeId && x.storeId !== storeId) return false;
          if (clientId && x.clientId !== clientId) return false;
          if (channel && x.channel !== channel) return false;
          return true;
        });
        return json(res, { orders: [...list].reverse().map(order => pendingExpired(order, clock) ? { ...order, status: 'expired' } : order) });
      }
      if (pathname === '/api/procurement' && method === 'GET') {
        requireThat(who.role === 'store', '采购仅供已登录门店使用', 403);
        const qStore = searchParams.get('storeId');
        if (qStore) requireThat(qStore === who.storeId, '不能查看其他门店的采购信息', 403);
        return json(res, { ...supplyView(state, who.storeId, clock, activeCatalog), inventory: inventoryView(state, who.storeId, clock, activeCatalog) });
      }
      if (pathname === '/api/store/operations' && method === 'GET') {
        requireThat(who.role === 'store', '门店营业状态与售罄设置仅供已登录本店账号操作', 403);
        const qStore = searchParams.get('storeId');
        if (qStore) requireThat(qStore === who.storeId, '不能查看其他门店的营业状态或售罄设置', 403);
        const ops = getStoreOps(state, who.storeId, activeCatalog);
        const view = visibleCatalog(state, who.storeId, products, clock, activeCatalog);
        const inv = inventoryView(state, who.storeId, clock, activeCatalog);
        return json(res, { ...ops, stockGrams: view.stockGrams, products: view.products, lowStockItems: inv.lowStockItems, lowStockCount: inv.lowStockCount, ingredients: inv.ingredients });
      }
      if (pathname === '/api/supply/payables' && method === 'GET') {
        requireHQ(who);
        return json(res, supplyPayables(state, null, clock, activeCatalog));
      }
      if (pathname === '/api/supply/overview' && method === 'GET') {
        requireThat(who.role === 'hq' || who.role === 'logistics', '采购配送仅供已登录总部或配送员查看', 403);
        const v = supplyView(state, null, clock, activeCatalog);
        if (who.role === 'logistics') return json(res, { stores, orders: v.orders.filter(x => ['in_transit', 'delivered'].includes(x.deliveryStatus)).map(publicLogistics) });
        return json(res, {
          orders: v.orders,
          products: v.products,
          stores,
          inventory: stores.map(x => inventoryView(state, x.id, clock, activeCatalog)),
          lowStockAlerts: hqLowStockSummary(state, clock, activeCatalog),
          accountsPayable: v.accountsPayable,
          discrepancies: v.discrepancies,
        });
      }
      if (pathname === '/api/hq' && method === 'GET') {
        requireHQ(who);
        return json(res, hqView(state, searchParams.get('date') || day, activeCatalog));
      }
      if (pathname === '/api/hq/reports' && method === 'GET') {
        requireHQ(who);
        const options = {
          startDate: searchParams.get('startDate') || undefined,
          endDate: searchParams.get('endDate') || undefined,
          storeId: searchParams.get('storeId') || undefined,
        };
        return json(res, buildReportsView(state, options, clock, activeCatalog));
      }
      if (pathname === '/api/hq/reports/export' && method === 'GET') {
        requireHQ(who);
        const type = searchParams.get('type') || '';
        const options = {
          startDate: searchParams.get('startDate') || undefined,
          endDate: searchParams.get('endDate') || undefined,
          storeId: searchParams.get('storeId') || undefined,
        };
        const exported = exportReportCsv(state, type, options, clock, activeCatalog);
        res.writeHead(200, {
          'content-type': exported.contentType,
          'content-disposition': 'attachment; filename="' + exported.filename + '"',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        return res.end(exported.csv);
      }

      if (method !== 'POST') throw new Fault('找不到接口', 404);
      const body = await requestBody(req);
      const next = structuredClone(state);
      let result;
      let auditEntry = null;

      if (pathname === '/api/orders') {
        requireThat(who.role !== 'logistics', '配送角色不能创建门店订单', 403);
        if (who.role === 'store') {
          requireThat(typeof body.storeId === 'string' && body.storeId === who.storeId, '已登录门店账号只能操作本店订单', 403);
        } else if (who.role === 'customer') {
          requireThat(body.channel !== 'pos', '线下开单仅供已登录门店或总部使用', 403);
          requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
        } else if (who.role !== 'hq') {
          throw new Fault('无权创建门店订单', 403);
        }
        result = createOrder(next, body, clock, activeCatalog);
        reserveRetail(next, result, clock, activeCatalog);
      } else if (pathname === '/api/procurement') {
        requireThat(who.role === 'store', '采购仅供已登录门店使用', 403);
        if (body.storeId !== undefined) requireThat(body.storeId === who.storeId, '不能跨店提交采购单', 403);
        result = placeSupplyOrder(next, who.storeId, body, clock, activeCatalog);
      } else if (pathname === '/api/store/status') {
        requireThat(who.role === 'store', '营业状态开关仅供已登录本店账号操作', 403);
        if (body.storeId !== undefined) requireThat(body.storeId === who.storeId, '不能操作其他门店的营业状态', 403);
        const previousIsOpen = getStoreOps(next, who.storeId, activeCatalog).isOpen;
        result = setStoreBusinessStatus(next, who.storeId, body, clock, activeCatalog, who.username);
        auditEntry = {
          session,
          action: 'store.status.change',
          target: `store:${result.storeId}`,
          detail: {
            storeId: result.storeId,
            previousIsOpen,
            isOpen: result.isOpen,
          },
        };
      } else if (pathname === '/api/store/sold-out') {
        requireThat(who.role === 'store', '商品手动售罄仅供已登录本店账号操作', 403);
        if (body.storeId !== undefined) requireThat(body.storeId === who.storeId, '不能操作其他门店的商品售罄状态', 403);
        result = setProductSoldOut(next, who.storeId, body, clock, activeCatalog, who.username);
      } else if (pathname.startsWith('/api/supply/orders/')) {
        const match = pathname.match(/^\/api\/supply\/orders\/([a-f0-9-]+)\/(pay|dispatch|receipt|cancel|approval|discrepancy)$/);
        requireThat(match, '找不到采购接口', 404);
        const [, orderId, action] = match;
        if (action === 'approval') {
          requireHQ(who);
          result = supplyApproval(next, orderId, body, clock, activeCatalog, who.username);
          auditEntry = {
            session,
            action: body.action === 'approve' ? 'supply.approval.approve' : 'supply.approval.reject',
            target: `supply_order:${result.id}`,
            detail: {
              orderId: result.id,
              orderNumber: result.number,
              storeId: result.storeId,
              decision: body.action,
              approvalStatus: result.approvalStatus,
              hasReason: Boolean(result.approvalReason),
              reasonLength: typeof result.approvalReason === 'string' ? result.approvalReason.length : 0,
              totalFen: result.totalFen,
            },
          };
        } else if (action === 'discrepancy') {
          requireHQ(who);
          result = supplyResolveDiscrepancy(next, orderId, body, clock, activeCatalog, who.username);
        } else if (action === 'dispatch') {
          const routeActions = ['arrive', 'deliver', 'exception'];
          requireThat(who.role === 'hq' || (who.role === 'logistics' && routeActions.includes(body.action)), '没有相应的配送操作权限', 403);
          result = supplyDispatch(next, orderId, body, clock, activeCatalog, who.username);
          if (who.role === 'logistics') result = publicLogistics(result);
        } else {
          requireThat(who.role === 'store', '仅已登录门店可支付、取消或签收自己的采购单', 403);
          if (action === 'pay') result = supplyPayment(next, who.storeId, orderId, body, clock, activeCatalog);
          else if (action === 'cancel') result = supplyCancel(next, who.storeId, orderId, body, clock, activeCatalog);
          else {
            result = supplyReceipt(next, who.storeId, orderId, body, clock, activeCatalog, who.username);
            if (result.applied) {
              const stage = result.receiptStage || result.phase || 'initial';
              acceptProcurementStock(next, result.order, result.accepted, clock, activeCatalog, {
                receiptKey: result.receiptKey,
                receiptStage: stage,
                movementKind: stage === 'reship' ? 'supply_reship_receipt' : 'supply_receipt',
              });
            }
          }
        }
      } else if (pathname === '/api/hq/settle') {
        requireHQ(who);
        const settleDate = body.date ?? day;
        result = { batches: settle(next, settleDate, clock, activeCatalog) };
        auditEntry = {
          session,
          action: 'hq.settle',
          target: `settlement:${settleDate}`,
          detail: {
            date: settleDate,
            batchCount: result.batches.length,
            batchIds: result.batches.map(b => b.id),
            totalNetFen: result.batches.reduce((sum, b) => sum + b.netFen, 0),
            simulated: true,
          },
        };
      } else if (pathname === '/api/hq/banner') {
        requireHQ(who);
        result = updateBanner(next, body);
      } else {
        const match = pathname.match(/^\/api\/orders\/([a-f0-9-]+)\/(pay|refund|status)$/);
        requireThat(match, '找不到接口', 404);
        const [, orderId, action] = match;
        if (action === 'pay') {
          requireThat(who.role !== 'logistics', '配送角色禁止执行零售订单付款', 403);
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          if (who.role === 'customer') {
            const ownMini = order.channel === 'mini' && typeof body.clientId === 'string' && body.clientId === order.clientId;
            requireThat(ownMini, '顾客仅可支付本人的点单渠道订单', 403);
          } else if (who.role === 'store') {
            requireThat(order.storeId === who.storeId, '门店账号仅可操作本店订单付款', 403);
          } else if (who.role !== 'hq') {
            throw new Fault('无权操作订单付款', 403);
          }
          // 预留规则：待付款单若已在下单时成功占用库存且未超时，即使门店后续手动售罄该商品，仍允许完成付款。
          consumeRetail(next, order, clock, activeCatalog);
          result = payOrder(next, order, clock);
        } else {
          requireThat(who.role === 'hq' || who.role === 'store', '无权操作门店订单', 403);
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          requireOperator(who, order.storeId);
          if (action === 'refund') {
            const wasAlreadyRefunded = order.status === 'refunded';
            const priorStatus = wasAlreadyRefunded ? order.refundedFromStatus : order.status;
            result = refundOrder(next, order, clock);
            const restoredNow = restoreRetail(next, result, clock, activeCatalog, { previousStatus: priorStatus });
            if (!wasAlreadyRefunded) {
              result.inventoryRestored = restoredNow;
              result.inventoryReturnReason = restoredNow
                ? 'unmade_auto_restored'
                : (canRestoreRetailOnRefund(result, priorStatus) ? 'no_inventory_debit' : 'prepared_no_auto_restore');
            }
            auditEntry = {
              session,
              action: 'order.refund',
              target: `order:${result.id}`,
              detail: {
                orderId: result.id,
                orderNumber: result.number,
                storeId: result.storeId,
                totalFen: result.totalFen,
                priorStatus,
                alreadyRefunded: wasAlreadyRefunded,
                inventoryRestored: Boolean(result.inventoryRestored),
                inventoryReturnReason: result.inventoryReturnReason || null,
              },
            };
          } else {
            result = changeStatus(order, body.status, clock);
          }
        }
      }

      persist(resolvedDbPath, next); state = next;
      if (auditEntry) audit.log(auditEntry);
      return json(res, result);
    } catch (error) {
      const status = error instanceof Fault ? error.status : 500;
      if (status === 500) console.error(error.message);
      if (!res.headersSent && !res.destroyed) {
        json(res, { error: statusText[status] || error.message, ...(error instanceof Fault && error.code ? { code: error.code } : {}) }, status);
      }
    }
  });

  server.on('error', () => {
    if (!server.listening) releaseServerLock();
  });
  server.on('close', releaseServerLock);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8787;
  const cliDb = process.env.DEMO_DB_PATH ? resolve(process.env.DEMO_DB_PATH) : defaultDb;
  let server;
  try {
    server = createDemoServer({ db: cliDb });
  } catch (err) {
    console.error(`启动失败: ${err.message}`);
    process.exit(1);
  }
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.on('error', err => {
    console.error(`服务监听失败: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const actualPort = server.address()?.port ?? port;
    console.log('河粉工厂｜本地模拟已启动：');
    console.log('  顾客点单：http://127.0.0.1:' + actualPort + '/');
    console.log('  门店工作台：http://127.0.0.1:' + actualPort + '/store');
    console.log('  总部运营：http://127.0.0.1:' + actualPort + '/hq');
  });
}
