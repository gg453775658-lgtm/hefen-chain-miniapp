import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Fault, requireThat, stores, products, bizDate, storeById, seedState,
  createOrder, payOrder, refundOrder, changeStatus, settle,
  hqView, updateBanner,
} from './model.mjs';
import { supplyView, placeSupplyOrder, supplyPayment, supplyDispatch, supplyReceipt, supplyCancel } from './supply.mjs';
import { visibleCatalog, inventoryView, reserveRetail, consumeRetail, pendingExpired, acceptProcurementStock } from './inventory.mjs';
import { createAuth } from './auth.mjs';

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

function load(db, now) {
  if (!db) return seedState(now);
  let raw;
  try { raw = readFileSync(db, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return seedState(now); throw error; }
  const state = JSON.parse(raw);
  if (state.schema !== 1) throw Error('Unsupported demo file schema');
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
function canOperate(who, storeId) {
  if (who.role === 'store') return who.storeId === storeId;
  if (who.role === 'hq') return Array.isArray(who.storeIds) && who.storeIds.includes(storeId);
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

export function createDemoServer({ db = defaultDb, now = () => new Date(), env = process.env, storeAccounts } = {}) {
  let state = load(db, now());
  const auth = createAuth(env, now, { storeAccounts });

  return createServer(async (req, res) => {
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

      if (pathname === '/api/health' && method === 'GET') return json(res, { mode: 'simulation', businessDate: day });
      if (pathname === '/api/stores' && method === 'GET') return json(res, { stores });
      if (pathname === '/api/catalog' && method === 'GET') {
        const store = storeById(searchParams.get('storeId') || stores[0].id);
        return json(res, { store, stores, banner: state.banner, ...visibleCatalog(state, store.id, products, clock) });
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const session = auth.resolveSession(req);
        requireThat(session, '未登录或会话已过期', 401);
        return json(res, { authenticated: true, ...session });
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        return json(res, auth.logout(req));
      }
      if (method === 'POST' && ['/api/auth/login', '/api/auth/store/login', '/api/auth/hq/login', '/api/auth/logistics/login'].includes(pathname)) {
        const body = await requestBody(req);
        const role = pathname === '/api/auth/store/login'
          ? 'store'
          : pathname === '/api/auth/hq/login'
            ? 'hq'
            : pathname === '/api/auth/logistics/login'
              ? 'logistics'
              : body.role;
        return json(res, auth.login(role, body));
      }

      const who = auth.actor(req);

      if (pathname === '/api/orders' && method === 'GET') {
        const clientId = searchParams.get('clientId');
        const channel = searchParams.get('channel');
        let storeId = searchParams.get('storeId');
        requireThat(who.role !== 'logistics', '配送角色不能查看门店点单记录', 403);
        if (storeId) {
          requireOperator(who, storeId);
          storeId = storeById(storeId).id;
        } else if (who.role === 'store') {
          storeId = who.storeId;
        } else if (who.role === 'customer') {
          requireThat(channel !== 'pos', '顾客不能查询线下 POS 订单', 403);
          requireThat(typeof clientId === 'string' && /^[\w-]{8,90}$/.test(clientId), '缺少有效客户端编号', 400);
        }
        const list = state.orders.filter(x => {
          if (who.role === 'customer' && x.channel !== 'mini') return false;
          if (who.role === 'hq' && !canOperate(who, x.storeId)) return false;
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
        return json(res, { ...supplyView(state, who.storeId, clock), inventory: inventoryView(state, who.storeId, clock) });
      }
      if (pathname === '/api/supply/overview' && method === 'GET') {
        requireThat(who.role === 'hq' || who.role === 'logistics', '采购配送仅供已登录总部或配送员查看', 403);
        const v = supplyView(state, null, clock);
        if (who.role === 'logistics') return json(res, { stores, orders: v.orders.filter(x => ['in_transit', 'delivered'].includes(x.deliveryStatus)).map(publicLogistics) });
        return json(res, { orders: v.orders, products: v.products, stores, inventory: stores.map(x => inventoryView(state, x.id, clock)) });
      }
      if (pathname === '/api/hq' && method === 'GET') {
        requireHQ(who);
        return json(res, hqView(state, searchParams.get('date') || day));
      }

      if (method !== 'POST') throw new Fault('找不到接口', 404);
      const body = await requestBody(req);
      const next = structuredClone(state);
      let result;

      if (pathname === '/api/orders') {
        requireThat(who.role !== 'logistics', '配送角色不能创建门店订单', 403);
        if (who.role === 'store') {
          requireThat(typeof body.storeId === 'string' && body.storeId === who.storeId, '已登录门店账号只能操作本店订单', 403);
        } else if (who.role === 'hq') {
          requireThat(typeof body.storeId === 'string' && canOperate(who, body.storeId), '总部账号无权在该门店下单', 403);
        } else {
          requireThat(body.channel !== 'pos', '线下开单仅供已登录门店或总部使用', 403);
          requireThat(body.channel === undefined || body.channel === 'mini', '顾客仅可创建点单渠道订单', 403);
        }
        result = createOrder(next, body, clock);
        reserveRetail(next, result, clock);
      } else if (pathname === '/api/procurement') {
        requireThat(who.role === 'store', '采购仅供已登录门店使用', 403);
        if (body.storeId !== undefined) requireThat(body.storeId === who.storeId, '不能跨店提交采购单', 403);
        result = placeSupplyOrder(next, who.storeId, body, clock);
      } else if (pathname.startsWith('/api/supply/orders/')) {
        const match = pathname.match(/^\/api\/supply\/orders\/([a-f0-9-]+)\/(pay|dispatch|receipt|cancel)$/);
        requireThat(match, '找不到采购接口', 404);
        const [, orderId, action] = match;
        if (action === 'dispatch') {
          const routeActions = ['arrive', 'deliver', 'exception'];
          requireThat(who.role === 'hq' || (who.role === 'logistics' && routeActions.includes(body.action)), '没有相应的配送操作权限', 403);
          result = supplyDispatch(next, orderId, body, clock);
          if (who.role === 'logistics') result = publicLogistics(result);
        } else {
          requireThat(who.role === 'store', '仅已登录门店可支付、取消或签收自己的采购单', 403);
          if (action === 'pay') result = supplyPayment(next, who.storeId, orderId, body, clock);
          else if (action === 'cancel') result = supplyCancel(next, who.storeId, orderId, body, clock);
          else {
            result = supplyReceipt(next, who.storeId, orderId, body, clock);
            if (result.applied) acceptProcurementStock(next, result.order, result.accepted, clock);
          }
        }
      } else if (pathname === '/api/hq/settle') {
        requireHQ(who);
        result = { batches: settle(next, body.date ?? day, clock) };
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
          } else if (who.role === 'hq') {
            requireThat(canOperate(who, order.storeId), '总部账号无权操作该门店订单付款', 403);
          } else {
            throw new Fault('无权操作订单付款', 403);
          }
          consumeRetail(next, order, clock);
          result = payOrder(next, order, clock);
        } else {
          requireThat(who.role === 'hq' || who.role === 'store', '无权操作门店订单', 403);
          const order = next.orders.find(o => o.id === orderId);
          requireThat(order, '订单不存在', 404);
          requireOperator(who, order.storeId);
          result = action === 'refund' ? refundOrder(next, order, clock) : changeStatus(order, body.status, clock);
        }
      }

      persist(db, next); state = next;
      return json(res, result);
    } catch (error) {
      const status = error instanceof Fault ? error.status : 500;
      if (status === 500) console.error(error.message);
      if (!res.headersSent && !res.destroyed) {
        json(res, { error: statusText[status] || error.message, ...(error instanceof Fault && error.code ? { code: error.code } : {}) }, status);
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8787);
  const server = createDemoServer();
  server.listen(port, '127.0.0.1', () => {
    console.log('河粉工厂｜本地模拟已启动：');
    console.log('  顾客点单：http://127.0.0.1:' + port + '/');
    console.log('  门店工作台：http://127.0.0.1:' + port + '/store');
    console.log('  总部运营：http://127.0.0.1:' + port + '/hq');
  });
}
