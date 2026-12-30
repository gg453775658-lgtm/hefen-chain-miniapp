import { randomUUID } from 'node:crypto';
import {
  catalog as defaultCatalog, stores, products, supplies, defaultBanner, catalogVersion,
  MAX_PRICE_FEN, MAX_ORDER_TOTAL_FEN, MAX_SUPPLY_MIN_QTY,
} from './catalog.mjs';
export { stores, products, supplies, defaultBanner, catalogVersion };
const tz = 'Asia/Shanghai';
const clone = structuredClone;
export const bizDate = date => new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
export const offsetDate = (date,n) => new Date(Date.parse(date+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const id = () => randomUUID();
export class Fault extends Error {
  constructor(message,status=400,code=undefined){
    super(message);
    this.status=status;
    if(code)this.code=code;
  }
}
export function requireThat(ok,message,status,code){if(!ok)throw new Fault(message,status,code);}
export function safeAdd(a,b,label='数值运算'){
  requireThat(Number.isSafeInteger(a) && Number.isSafeInteger(b),label+'必须为安全整数',400);
  const out=a+b;
  requireThat(Number.isSafeInteger(out),label+'超出安全整数范围',400);
  return out;
}
export function safeSub(a,b,label='数值运算'){
  requireThat(Number.isSafeInteger(a) && Number.isSafeInteger(b),label+'必须为安全整数',400);
  const out=a-b;
  requireThat(Number.isSafeInteger(out),label+'超出安全整数范围',400);
  return out;
}
export function safeMul(a,b,label='数值运算'){
  requireThat(Number.isSafeInteger(a) && Number.isSafeInteger(b),label+'必须为安全整数',400);
  const out=a*b;
  requireThat(Number.isSafeInteger(out),label+'超出安全整数范围',400);
  return out;
}
export function safeSum(list,label='汇总运算'){
  let acc=0;
  for(const value of list) acc=safeAdd(acc,value,label);
  return acc;
}
function requirePriceFen(value,label='单价'){
  requireThat(Number.isSafeInteger(value) && value>=0 && value<=MAX_PRICE_FEN,label+'超出允许的安全金额范围',400);
  return value;
}
const validId = x => typeof x==='string' && /^[\w-]{8,90}$/.test(x);
export const shortText = (x,n,empty=true) => {
  requireThat(typeof x==='string' && x.trim().length<=n && (empty || x.trim().length>0),'文字为空或超出长度');
  return x.trim();
};
export function storeById(id, catalog = defaultCatalog){
  const store=catalog.stores.find(x=>x.id===id);requireThat(store,'门店不存在',404);return store;
}
export function checkDate(date){
  requireThat(typeof date==='string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date+'T00:00:00Z')) && offsetDate(date,0)===date,'日期格式应为 YYYY-MM-DD');
  return date;
}
export const emptyState = (catalog = defaultCatalog) => ({schema:1,banner:clone(catalog.defaultBanner),orders:[],ledger:[],batches:[],procurement:[],storeOps:{},pickupCounters:{}});
export function getStoreOps(state,storeId,catalog=defaultCatalog){
  storeById(storeId,catalog);
  state.storeOps??={};
  const raw=state.storeOps[storeId];
  if(!raw || typeof raw!=='object'){
    return {storeId,isOpen:true,soldOutProductIds:[],updatedAt:null,updatedBy:null};
  }
  const validIds=new Set(catalog.products.map(p=>p.id));
  const soldOutProductIds=Array.isArray(raw.soldOutProductIds)
    ? [...new Set(raw.soldOutProductIds.filter(pid=>validIds.has(pid)))]
    : [];
  return {
    storeId,
    isOpen:raw.isOpen!==false,
    soldOutProductIds,
    updatedAt:raw.updatedAt || null,
    updatedBy:raw.updatedBy || null,
  };
}
export function setStoreBusinessStatus(state,storeId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  storeById(storeId,catalog);
  requireThat(input && typeof input.isOpen==='boolean','请选择有效的营业状态（营业中或已打烊）',400);
  const current=getStoreOps(state,storeId,catalog);
  const nextOps={
    isOpen:input.isOpen,
    soldOutProductIds:current.soldOutProductIds,
    updatedAt:now.toISOString(),
    updatedBy:operator || current.updatedBy || null,
  };
  state.storeOps??={};
  state.storeOps[storeId]=nextOps;
  return {storeId,...nextOps};
}
export function setProductSoldOut(state,storeId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  storeById(storeId,catalog);
  requireThat(input && typeof input.productId==='string' && input.productId.trim().length>0,'请选择商品',400);
  requireThat(typeof input.soldOut==='boolean','请指定售罄状态',400);
  const product=catalog.products.find(p=>p.id===input.productId);
  requireThat(product,'商品不存在或已下架',404);
  const current=getStoreOps(state,storeId,catalog);
  const set=new Set(current.soldOutProductIds);
  if(input.soldOut)set.add(product.id);
  else set.delete(product.id);
  const nextOps={
    isOpen:current.isOpen,
    soldOutProductIds:[...set],
    updatedAt:now.toISOString(),
    updatedBy:operator || current.updatedBy || null,
  };
  state.storeOps??={};
  state.storeOps[storeId]=nextOps;
  return {storeId,productId:product.id,soldOut:input.soldOut,...nextOps};
}
function nextPickupNo(state,storeId,day){
  state.pickupCounters??={};
  const key=storeId+':'+day;
  if(!Number.isInteger(state.pickupCounters[key]) || state.pickupCounters[key]<0){
    let maxSeq=0;
    for(const o of state.orders){
      if(o.storeId===storeId && o.businessDate===day && typeof o.pickupNo==='string'){
        const m=o.pickupNo.match(/^A(\d+)$/);
        if(m)maxSeq=Math.max(maxSeq,Number(m[1]));
      }
    }
    state.pickupCounters[key]=maxSeq;
  }
  state.pickupCounters[key]+=1;
  return 'A'+String(state.pickupCounters[key]).padStart(3,'0');
}
const itemQty = (qty,max) => {requireThat(Number.isSafeInteger(qty) && qty>=1 && qty<=max,'数量不在允许范围内');return qty;};
function orderItems(items, catalog = defaultCatalog) {
  requireThat(Array.isArray(items) && items.length>=1 && items.length<=25,'请选择 1–25 个商品规格');
  return items.map(row=>{
    requireThat(row && typeof row==='object','请选择商品');
    const {productId,sizeId,toppingIds=[],qty}=row;
    const p=catalog.products.find(p=>p.id===productId);
    requireThat(p,'商品不存在或已下架');
    const s=p.sizes.find(s=>s.id===sizeId);
    requireThat(s,'请选择正确的份量');
    requireThat(Array.isArray(toppingIds) && toppingIds.length<=p.toppings.length && new Set(toppingIds).size===toppingIds.length,'配菜不合法或重复');
    const toppings=toppingIds.map(t=>p.toppings.find(opt=>opt.id===t));
    requireThat(toppings.every(Boolean),'有配菜不可选');
    const quantity=itemQty(qty,20);
    const baseFen=requirePriceFen(p.priceFen,'商品单价');
    const sizeFen=requirePriceFen(s.priceFen,'规格加价');
    const toppingsFen=safeSum(toppings.map(t=>requirePriceFen(t.priceFen,'配菜加价')),'配菜金额');
    const unitFen=safeAdd(safeAdd(baseFen,sizeFen,'商品金额'),toppingsFen,'单碗金额');
    const totalFen=safeMul(unitFen,quantity,'订单行金额');
    requireThat(totalFen<=MAX_ORDER_TOTAL_FEN,'订单行金额超出安全上限',400);
    return {productId,name:p.name,sizeId,sizeName:s.name,toppingIds,toppingNames:toppings.map(t=>t.name),qty:quantity,unitFen,totalFen};
  });
}
function orderNumber(prefix,date,n) {return prefix+date.slice(2).replaceAll('-','')+'-'+String(n).padStart(4,'0');}
function stamp(now){return {createdAt:now.toISOString(),businessDate:bizDate(now)};}
function addLedger(state,order,type,now){
  requireThat(Number.isSafeInteger(order.totalFen) && order.totalFen>=0,'账本金额必须为安全非负整数',400);
  const amountFen=type==='sale'?order.totalFen:safeSub(0,order.totalFen,'退款账本金额');
  const row={id:id(),orderId:order.id,orderNumber:order.number,storeId:order.storeId,type,amountFen,allocatedBatchId:null,...stamp(now)};
  state.ledger.push(row);
  return row;
}
export function createOrder(state,body,now=new Date(),catalog=defaultCatalog,options={}){
  const {storeId,clientId,requestId,channel='mini',note='',diningType='pickup',tableNo}=body;
  const customerUserId=typeof options?.customerUserId==='string' && options.customerUserId.trim()?options.customerUserId.trim():null;
  const actorUserId=typeof options?.actorUserId==='string' && options.actorUserId.trim()?options.actorUserId.trim():null;
  const demoAnonymous=Boolean(options?.demoAnonymous);
  const explicitIdemKey=typeof options?.idempotencyKey==='string' && options.idempotencyKey.trim()?options.idempotencyKey.trim():null;
  storeById(storeId,catalog);
  requireThat(validId(clientId) && validId(requestId),'客户端或请求编号无效');
  requireThat(channel==='mini' || channel==='pos','订单渠道不支持');
  requireThat(diningType==='dine_in' || diningType==='pickup','就餐方式仅支持堂食或自提');
  let normalizedTableNo=null;
  if(diningType==='dine_in'){
    requireThat(typeof tableNo==='string' && tableNo.trim().length>=1 && tableNo.trim().length<=20,'堂食请填写桌号（1–20 字）');
    normalizedTableNo=tableNo.trim();
  }else if(tableNo!==undefined && tableNo!==null && tableNo!==''){
    requireThat(typeof tableNo==='string' && tableNo.trim().length<=20,'桌号格式无效');
    normalizedTableNo=null;
  }
  const items=orderItems(body.items,catalog), noteText=shortText(note,120);
  const totalFen=safeSum(items.map(i=>i.totalFen),'订单总金额');
  requireThat(totalFen>0,'本阶段不支持零金额订单，订单总金额必须大于 0 分',400,'ZERO_AMOUNT_NOT_ALLOWED');
  requireThat(totalFen<=MAX_ORDER_TOTAL_FEN,'订单总金额超出安全上限',400);

  // P1-04：统一按内部 User ID 隔离显式与隐式幂等重放；历史匿名兼容严禁命中已绑定内部用户的订单
  const ownerMatches=o=>{
    if(customerUserId){
      return o.customerUserId===customerUserId;
    }
    if(actorUserId){
      return !o.customerUserId && (o.createdByUserId ?? null)===actorUserId;
    }
    return !o.customerUserId && !o.createdByUserId;
  };
  const assertSamePayload=(existing,conflictMsg,conflictCode)=>{
    requireThat(
      existing.storeId===storeId
      && existing.channel===channel
      && (existing.diningType || 'pickup')===diningType
      && (existing.tableNo ?? null)===normalizedTableNo
      && existing.note===noteText
      && JSON.stringify(existing.items)===JSON.stringify(items),
      conflictMsg,
      409,
      conflictCode
    );
  };
  if(explicitIdemKey){
    const existingByIdem=state.orders.find(o=>ownerMatches(o) && o.idempotencyKey===explicitIdemKey && o.storeId===storeId);
    if(existingByIdem){
      requireThat(ownerMatches(existingByIdem),'无权访问他人订单',403,'ORDER_OWNERSHIP_DENIED');
      assertSamePayload(existingByIdem,'幂等键已被不同请求参数占用','ERR_IDEMPOTENCY_CONFLICT');
      return existingByIdem;
    }
  }
  const existing=state.orders.find(o=>ownerMatches(o) && o.clientId===clientId && o.requestId===requestId);
  if(existing) {
    requireThat(ownerMatches(existing),'无权访问他人订单',403,'ORDER_OWNERSHIP_DENIED');
    assertSamePayload(existing,'请求编号已使用，请刷新重试');
    return existing;
  }
  const ops=getStoreOps(state,storeId,catalog);
  requireThat(ops.isOpen,'当前门店已打烊，暂不接单',409,'STORE_CLOSED');
  const soldOutSet=new Set(ops.soldOutProductIds);
  const blockedItem=items.find(i=>soldOutSet.has(i.productId));
  requireThat(!blockedItem,blockedItem?('商品「'+blockedItem.name+'」已售罄，暂不可下单'):'商品已售罄',409,'PRODUCT_SOLD_OUT');
  const day=bizDate(now);
  const pickupNo=nextPickupNo(state,storeId,day);
  const order={
    id:id(),number:orderNumber('HF',day,state.orders.length+1),storeId,clientId,requestId,
    ...(customerUserId?{customerUserId}:{}),
    ...(actorUserId && !customerUserId?{createdByUserId:actorUserId}:{}),
    ...(demoAnonymous?{demoAnonymous:true}:{}),
    ...(explicitIdemKey?{idempotencyKey:explicitIdemKey}:{}),
    status:'pending_payment',channel,diningType,tableNo:normalizedTableNo,pickupNo,totalFen,items,note:noteText,...stamp(now)
  };
  state.orders.push(order);
  return order;
}
export function payOrder(state,order,now=new Date()){
  if(['paid','preparing','ready','completed'].includes(order.status))return order;
  requireThat(order.status==='pending_payment','该订单不能支付',409);
  order.status='paid'; order.paidAt=now.toISOString(); order.paidBusinessDate=bizDate(now);
  addLedger(state,order,'sale',now);
  return order;
}
export function refundOrder(state,order,now=new Date()){
  if(order.status==='refunded')return order;
  requireThat(['paid','preparing','ready','completed'].includes(order.status),'只有已支付订单可退款',409);
  order.refundedFromStatus=order.status;
  order.status='refunded'; order.refundedAt=now.toISOString(); order.refundedBusinessDate=bizDate(now);
  addLedger(state,order,'refund',now);
  return order;
}
export function changeStatus(order,status,now=new Date()){
  if(order.status===status)return order;
  requireThat(({paid:'preparing',preparing:'ready',ready:'completed'})[order.status]===status && typeof status==='string','不能跳过订单状态',409);
  order.status=status;order.updatedAt=now.toISOString();
  return order;
}
export function createProcurement(state,storeId,body,now=new Date(),catalog=defaultCatalog,applicant=null){
  storeById(storeId,catalog);
  requireThat(validId(body.requestId),'请求编号无效');
  requireThat(Array.isArray(body.items) && body.items.length>=1 && body.items.length<=catalog.supplies.length,'请选择采购商品');
  requireThat(body.items.every(x=>x && typeof x==='object') && new Set(body.items.map(x=>x.productId)).size===body.items.length,'采购商品重复或无效');
  const items=body.items.map(({productId,qty})=>{
    const p=catalog.supplies.find(x=>x.id===productId);
    requireThat(p,'采购商品不存在');
    const unitFen=requirePriceFen(p.priceFen,'采购商品单价');
    requireThat(Number.isSafeInteger(p.minimum) && p.minimum>=1 && p.minimum<=MAX_SUPPLY_MIN_QTY,'采购最低起订量配置无效',400);
    const quantity=itemQty(qty,99);
    requireThat(quantity>=p.minimum,'未达最低采购量');
    const totalFen=safeMul(unitFen,quantity,'采购行金额');
    requireThat(totalFen<=MAX_ORDER_TOTAL_FEN,'采购行金额超出安全上限',400);
    return {productId,name:p.name,unit:p.unit,qty:quantity,unitFen,totalFen};
  });
  const totalFen=safeSum(items.map(i=>i.totalFen),'采购单总金额');
  requireThat(totalFen>0,'本阶段不支持零金额采购单，采购单总金额必须大于 0 分',400,'ZERO_AMOUNT_NOT_ALLOWED');
  requireThat(totalFen<=MAX_ORDER_TOTAL_FEN,'采购单总金额超出安全上限',400);
  const existing=state.procurement.find(o=>o.storeId===storeId && o.requestId===body.requestId);
  if(existing) {
    requireThat(JSON.stringify(existing.items)===JSON.stringify(items),'请求编号已使用，请刷新重试',409);
    return existing;
  }
  const createdByUserId=typeof applicant?.userId==='string' && applicant.userId.trim()?applicant.userId.trim():null;
  const createdByUsername=typeof applicant?.username==='string' && applicant.username.trim()?applicant.username.trim():null;
  const order={
    id:id(),number:orderNumber('CG',bizDate(now),state.procurement.length+1),storeId,requestId:body.requestId,
    ...(createdByUserId?{createdByUserId}:{}),
    ...(createdByUsername?{createdByUsername}:{}),
    items,totalFen,status:'submitted',...stamp(now)
  };
  state.procurement.push(order);
  return order;
}
function originalSale(state,row){return state.ledger.find(x=>x.orderId===row.orderId && x.type==='sale');}
function isEligible(state,row,date){
  if(row.allocatedBatchId || row.businessDate>date)return false;
  if(row.type==='sale')return row.businessDate<date;
  const sale=originalSale(state,row);
  if(!sale) return false;
  // Before original disbursement include reversal together if observed by run date.
  if(!sale.allocatedBatchId) return sale.businessDate<date;
  // A later refund enters the following eligible batch, never edits settled history.
  return row.businessDate<date;
}
function storeSettlementScope(state,storeId,date){
  const prior=state.batches.find(b=>b.storeId===storeId && b.date===date) || null;
  if(prior){
    requireThat(Number.isSafeInteger(prior.netFen),'已结算批次金额无效',400);
    return {prior,entries:[],salesFen:0,refundsFen:0,netFen:0,pendingFen:0,carryFen:0,settledFen:prior.netFen};
  }
  const entries=state.ledger.filter(r=>r.storeId===storeId && isEligible(state,r,date));
  const salesFen=safeSum(entries.filter(x=>x.type==='sale').map(x=>x.amountFen),'待结算收款汇总');
  const refundsFen=safeSum(entries.filter(x=>x.type==='refund').map(x=>safeSub(0,x.amountFen,'待结算退款金额')),'待结算退款汇总');
  const netFen=safeSub(salesFen,refundsFen,'待结算净额');
  return {prior:null,entries,salesFen,refundsFen,netFen,pendingFen:Math.max(0,netFen),carryFen:Math.max(0,safeSub(0,netFen,'待下期抵扣金额')),settledFen:0};
}
export function settle(state,date,now=new Date(),catalog=defaultCatalog){
  checkDate(date);
  requireThat(date===bizDate(now),'模拟结算只允许执行北京时间今日，历史日期仅供查看',409);
  const batches=[];
  for(const store of catalog.stores) {
    const scope=storeSettlementScope(state,store.id,date);
    if(scope.prior){batches.push(scope.prior);continue;}
    if(!scope.entries.length || scope.netFen<0)continue;
    const firstDate=scope.entries.map(x=>x.businessDate).sort()[0];
    const batch={id:id(),storeId:store.id,date,businessDate:firstDate,salesFen:scope.salesFen,refundsFen:scope.refundsFen,feeFen:0,netFen:scope.netFen,status:'simulated',entries:scope.entries.map(e=>e.id),createdAt:now.toISOString()};
    state.batches.push(batch);
    for(const e of scope.entries)e.allocatedBatchId=batch.id;
    batches.push(batch);
  }
  return batches;
}
export function updateBanner(state,input){
  requireThat(typeof input.active==='boolean','请选择是否启用宣传图');
  const banner={kicker:shortText(input.kicker,24),title:shortText(input.title,32,false),subtitle:shortText(input.subtitle,70),cta:shortText(input.cta,16,false),active:input.active};
  state.banner=banner; return banner;
}
export function decorateSettlementBatch(batch,reversals=[]){
  const reversal=reversals.find(r=>r.originalBatchId===batch.id)||null;
  return {...batch,reversalStatus:reversal?'reversed':'not_reversed',reversal};
}
export function hqView(state,date,catalog=defaultCatalog){
  checkDate(date);
  const orders=state.orders.filter(x=>x.businessDate===date || x.paidBusinessDate===date);
  const ledger=state.ledger.filter(x=>x.businessDate===date);
  const reversalHistory=state.reversals||[];
  const reversals=reversalHistory.filter(x=>x.businessDate===date);
  const batches=state.batches.filter(x=>x.date===date).map(b=>decorateSettlementBatch(b,reversalHistory));
  // 财务事实的归属由服务端投影确定，不由当前运营目录的门店卡片确定。
  // 历史停营/移出目录门店的正式原批、当日逆向和累计待勾稽仍纳入总部汇总。
  const originalSettledFen=safeSum(batches.map(b=>b.netFen),'当日原批净额汇总');
  const totalReversalFen=safeSum(reversals.map(r=>r.deltaFen),'当日冲正净额汇总');
  const totalReversalReviewFen=safeSum(reversalHistory.filter(r=>r.businessDate<=date).map(r=>r.deltaFen),'累计待人工勾稽冲正净额汇总');
  const salesFen=safeSum(ledger.filter(x=>x.type==='sale').map(x=>x.amountFen),'当日收款汇总');
  const refundsFen=safeSum(ledger.filter(x=>x.type==='refund').map(x=>safeSub(0,x.amountFen,'当日退款金额')),'当日退款汇总');
  const paidOrderCount=orders.filter(x=>x.paidBusinessDate===date).length;
  const storeSummaries=catalog.stores.map(store=>{
    const storeOrders=orders.filter(x=>x.storeId===store.id);
    const storeLedger=ledger.filter(x=>x.storeId===store.id);
    const storeSalesFen=safeSum(storeLedger.filter(x=>x.type==='sale').map(x=>x.amountFen),'门店收款汇总');
    const storeRefundsFen=safeSum(storeLedger.filter(x=>x.type==='refund').map(x=>safeSub(0,x.amountFen,'门店退款金额')),'门店退款汇总');
    const scope=storeSettlementScope(state,store.id,date);
    const reversalFen=safeSum(reversals.filter(r=>r.storeId===store.id).map(r=>r.deltaFen),'门店当日冲正净额');
    const reversalReviewFen=safeSum(reversalHistory.filter(r=>r.storeId===store.id&&r.businessDate<=date).map(r=>r.deltaFen),'门店累计待人工勾稽冲正净额');
    return {
      storeId:store.id,
      paidOrderCount:storeOrders.filter(x=>x.paidBusinessDate===date).length,
      orderCount:storeOrders.length,
      salesFen:storeSalesFen,
      refundsFen:storeRefundsFen,
      netSalesFen:safeSub(storeSalesFen,storeRefundsFen,'门店有效收银'),
      pendingFen:scope.pendingFen,
      carryFen:scope.carryFen,
      // 保留旧字段含义；新字段明确区分原批、当天逆向及净额。逆向不进入自动待结算。
      settledFen:scope.settledFen,
      originalSettledFen:scope.settledFen,
      reversalFen,
      effectiveSettledFen:safeAdd(scope.settledFen,reversalFen,'门店当日有效结算金额'),
      reversalReviewFen,
      eligibleEntryCount:scope.entries.length,
    };
  });
  return {
    date,
    nextDate:offsetDate(date,1),
    configVersion:catalog.version,
    stores:catalog.stores,
    banner:state.banner,
    orders,
    ledger,
    batches,
    reversals,
    procurement:state.procurement.filter(x=>x.businessDate===date),
    storeSummaries,
    summary:{
      paidOrderCount,
      salesFen,
      refundsFen,
      netSalesFen:safeSub(salesFen,refundsFen,'总部有效收银'),
      pendingFen:safeSum(storeSummaries.map(x=>x.pendingFen),'待结算汇总'),
      carryFen:safeSum(storeSummaries.map(x=>x.carryFen),'待抵扣汇总'),
      settledFen:originalSettledFen,
      originalSettledFen,
      reversalFen:totalReversalFen,
      effectiveSettledFen:safeAdd(originalSettledFen,totalReversalFen,'当日有效结算金额汇总'),
      reversalReviewFen:totalReversalReviewFen,
    },
  };
}
export function seedState(now=new Date(),catalog=defaultCatalog){
  const state=emptyState(catalog);
  const yesterday=offsetDate(bizDate(now),-1);
  const seedAt=new Date(yesterday+'T04:00:00Z');
  for(const [i,store] of catalog.stores.entries()){
    const preferredProductId=i?'tomato-pho':'beef-pho';
    const positiveProduct=p=>p.priceFen>0 || (p.sizes||[]).some(s=>s.priceFen>0);
    const product=catalog.products.find(p=>p.id===preferredProductId && positiveProduct(p)) || catalog.products.find(positiveProduct) || null;
    if(product){
      const size=product.sizes.find(s=>s.id==='regular' && (product.priceFen+s.priceFen)>0) || product.sizes.find(s=>(product.priceFen+s.priceFen)>0) || product.sizes[0];
      const toppingIds=product.toppings.some(t=>t.id==='egg')?['egg']:[];
      const order=createOrder(state,{storeId:store.id,clientId:'demo-seed-'+store.id,requestId:'demo-seed-order-'+store.id,items:[{productId:product.id,sizeId:size.id,toppingIds,qty:i?3:2}]},seedAt,catalog);
      payOrder(state,order,seedAt); order.status='completed';
    }
    if(i===0){
      const supply=catalog.supplies.find(s=>s.id==='rice-pho' && s.priceFen>0) || catalog.supplies.find(s=>s.priceFen>0) || null;
      if(supply){
        createProcurement(state,store.id,{requestId:'demo-seed-procurement',items:[{productId:supply.id,qty:Math.max(2,supply.minimum)}]},seedAt,catalog);
      }
    }
  }
  return state;
}
