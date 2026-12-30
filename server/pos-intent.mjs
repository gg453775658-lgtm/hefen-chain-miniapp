// Narrow receipt projection shared by the JSON demo and SQLite. Never serialize source rows.
import { pendingExpired } from './inventory.mjs';
import { bizDate } from './model.mjs';

const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const strings = x => Array.isArray(x) && x.every(nonempty);
const instant = x => nonempty(x) && Number.isFinite(Date.parse(x));
const positive = x => Number.isSafeInteger(x) && x > 0;
const paid = ['paid', 'preparing', 'ready', 'completed', 'refunded'];

export function posReceipt(o, {storeId, clientId, requestId, userId}, clock) {
  const unknown = {status:'unconfirmed'};
  if (!o || o.storeId !== storeId || o.clientId !== clientId || o.requestId !== requestId ||
      o.channel !== 'pos' || o.createdByUserId !== userId || o.customerUserId != null ||
      o.demoAnonymous || !nonempty(o.id) || !nonempty(o.number) || !instant(o.createdAt) ||
      o.businessDate !== bizDate(new Date(o.createdAt)) || !nonempty(o.pickupNo) || !positive(o.totalFen) ||
      !['pending_payment','cancelled','expired',...paid].includes(o.status) ||
      (paid.includes(o.status) ? !instant(o.paidAt) : o.paidAt != null) ||
      (o.status === 'refunded' ? !instant(o.refundedAt) : o.refundedAt != null) ||
      !['pickup','dine_in'].includes(o.diningType) ||
      (o.diningType === 'pickup' ? o.tableNo != null : !nonempty(o.tableNo)) ||
      typeof o.note !== 'string' || !Array.isArray(o.items) || !o.items.length) return unknown;

  let total = 0n;
  const items = [];
  for (const i of o.items) {
    if (!i || ![i.productId,i.name,i.sizeId,i.sizeName].every(nonempty) ||
        !strings(i.toppingIds) || !strings(i.toppingNames) ||
        i.toppingIds.length !== i.toppingNames.length || !positive(i.qty) ||
        !Number.isSafeInteger(i.unitFen) || i.unitFen < 0 || !Number.isSafeInteger(i.totalFen) ||
        BigInt(i.unitFen)*BigInt(i.qty) !== BigInt(i.totalFen)) return unknown;
    total += BigInt(i.totalFen);
    items.push({productId:i.productId,name:i.name,sizeId:i.sizeId,sizeName:i.sizeName,
      toppingIds:i.toppingIds,toppingNames:i.toppingNames,qty:i.qty,unitFen:i.unitFen,totalFen:i.totalFen});
  }
  if (total !== BigInt(o.totalFen)) return unknown;
  const order = { id:o.id,number:o.number,storeId,clientId,requestId,channel:'pos',createdByUserId:userId,
    simulated:true,status:pendingExpired(o,clock) ? 'expired' : o.status,totalFen:o.totalFen,items,
    createdAt:o.createdAt,businessDate:o.businessDate,pickupNo:o.pickupNo,diningType:o.diningType,
    tableNo:o.tableNo ?? null,note:o.note };
  for (const key of ['paidAt','refundedAt','updatedAt','completedAt','cancelledAt']) {
    if (o[key] != null) {
      if (!instant(o[key])) return unknown;
      order[key]=o[key];
    }
  }
  return {status:'found',order};
}

export function readJsonPosIntent(state, scope, clock) {
  const own = state.orders.filter(o => o.createdByUserId === scope.userId && o.storeId === scope.storeId &&
    (o.organizationId == null || o.organizationId === scope.organizationId) &&
    o.clientId === scope.clientId && o.requestId === scope.requestId && o.channel === 'pos');
  if (!own.length) return {status:'absent'};
  if (own.length !== 1 || state.orders.filter(o => o.id === own[0].id).length !== 1) return {status:'unconfirmed'};
  const row=own[0];
  const entries=state.ledger.filter(l=>l.orderId===row.id);
  for (const [type,expected,amount] of [['sale',paid.includes(row.status),row.totalFen],
    ['refund',row.status==='refunded',-row.totalFen]]) {
    const relevant=entries.filter(l=>l.type===type);
    if (relevant.length !== (expected?1:0) ||
        relevant.some(l=>l.storeId!==scope.storeId || l.amountFen!==amount)) return {status:'unconfirmed'};
  }
  return posReceipt(row, scope, clock);
}
