import { randomUUID } from 'node:crypto';
import { stores, products, supplies, defaultBanner } from './catalog.mjs';
export {stores,products,supplies};
const tz = 'Asia/Shanghai';
const clone = structuredClone;
export const bizDate = date => new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
export const offsetDate = (date,n) => new Date(Date.parse(date+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const sum = list => list.reduce((a,b)=>a+b,0);
const id = () => randomUUID();
export class Fault extends Error { constructor(message,status=400){super(message);this.status=status;} }
export function requireThat(ok,message,status){if(!ok)throw new Fault(message,status);}
const validId = x => typeof x==='string' && /^[\w-]{8,90}$/.test(x);
export const shortText = (x,n,empty=true) => {
  requireThat(typeof x==='string' && x.trim().length<=n && (empty || x.trim().length>0),'文字为空或超出长度');
  return x.trim();
};
export function storeById(id){
  const store=stores.find(x=>x.id===id);requireThat(store,'门店不存在',404);return store;
}
export function checkDate(date){
  requireThat(typeof date==='string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date+'T00:00:00Z')) && offsetDate(date,0)===date,'日期格式应为 YYYY-MM-DD');
  return date;
}
export const emptyState = () => ({schema:1,banner:clone(defaultBanner),orders:[],ledger:[],batches:[],procurement:[]});
const itemQty = (qty,max) => {requireThat(Number.isInteger(qty) && qty>=1 && qty<=max,'数量不在允许范围内');return qty;};
function orderItems(items) {
  requireThat(Array.isArray(items) && items.length>=1 && items.length<=25,'请选择 1–25 个商品规格');
  return items.map(row=>{
    requireThat(row && typeof row==='object','请选择商品');
    const {productId,sizeId,toppingIds=[],qty}=row;
    const p=products.find(p=>p.id===productId);
    requireThat(p,'商品不存在或已下架');
    const s=p.sizes.find(s=>s.id===sizeId);
    requireThat(s,'请选择正确的份量');
    requireThat(Array.isArray(toppingIds) && toppingIds.length<=p.toppings.length && new Set(toppingIds).size===toppingIds.length,'配菜不合法或重复');
    const toppings=toppingIds.map(t=>p.toppings.find(opt=>opt.id===t));
    requireThat(toppings.every(Boolean),'有配菜不可选');
    const quantity=itemQty(qty,20), unitFen=p.priceFen+s.priceFen+sum(toppings.map(t=>t.priceFen));
    return {productId,name:p.name,sizeId,sizeName:s.name,toppingIds,toppingNames:toppings.map(t=>t.name),qty:quantity,unitFen,totalFen:unitFen*quantity};
  });
}
function orderNumber(prefix,date,n) {return prefix+date.slice(2).replaceAll('-','')+'-'+String(n).padStart(4,'0');}
function stamp(now){return {createdAt:now.toISOString(),businessDate:bizDate(now)};}
function addLedger(state,order,type,now){
  const row={id:id(),orderId:order.id,orderNumber:order.number,storeId:order.storeId,type,amountFen:type==='sale'?order.totalFen:-order.totalFen,allocatedBatchId:null,...stamp(now)};
  state.ledger.push(row);
  return row;
}
export function createOrder(state,body,now=new Date()){
  const {storeId,clientId,requestId,channel='mini',note=''}=body;
  storeById(storeId);
  requireThat(validId(clientId) && validId(requestId),'客户端或请求编号无效');
  requireThat(channel==='mini' || channel==='pos','订单渠道不支持');
  const items=orderItems(body.items), noteText=shortText(note,120);
  const existing=state.orders.find(o=>o.clientId===clientId && o.requestId===requestId);
  if(existing) {
    requireThat(existing.storeId===storeId && existing.channel===channel && existing.note===noteText && JSON.stringify(existing.items)===JSON.stringify(items),'请求编号已使用，请刷新重试',409);
    return existing;
  }
  const order={id:id(),number:orderNumber('HF',bizDate(now),state.orders.length+1),storeId,clientId,requestId,status:'pending_payment',channel,totalFen:sum(items.map(i=>i.totalFen)),items,note:noteText,...stamp(now)};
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
export function createProcurement(state,storeId,body,now=new Date()){
  storeById(storeId);
  requireThat(validId(body.requestId),'请求编号无效');
  requireThat(Array.isArray(body.items) && body.items.length>=1 && body.items.length<=supplies.length,'请选择采购商品');
  requireThat(body.items.every(x=>x && typeof x==='object') && new Set(body.items.map(x=>x.productId)).size===body.items.length,'采购商品重复或无效');
  const items=body.items.map(({productId,qty})=>{
    const p=supplies.find(x=>x.id===productId);
    requireThat(p,'采购商品不存在');
    const quantity=itemQty(qty,99);
    requireThat(quantity>=p.minimum,'未达最低采购量');
    return {productId,name:p.name,unit:p.unit,qty:quantity,unitFen:p.priceFen,totalFen:p.priceFen*quantity};
  });
  const existing=state.procurement.find(o=>o.storeId===storeId && o.requestId===body.requestId);
  if(existing) {
    requireThat(JSON.stringify(existing.items)===JSON.stringify(items),'请求编号已使用，请刷新重试',409);
    return existing;
  }
  const order={id:id(),number:orderNumber('CG',bizDate(now),state.procurement.length+1),storeId,requestId:body.requestId,items,totalFen:sum(items.map(i=>i.totalFen)),status:'submitted',...stamp(now)};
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
export function settle(state,date,now=new Date()){
  checkDate(date);
  requireThat(date===bizDate(now),'模拟结算只允许执行北京时间今日，历史日期仅供查看',409);
  const batches=[];
  for(const store of stores) {
    const prior=state.batches.find(b=>b.storeId===store.id && b.date===date);
    if(prior){batches.push(prior);continue;}
    const entries=state.ledger.filter(r=>r.storeId===store.id && isEligible(state,r,date));
    if(!entries.length)continue;
    const salesFen=sum(entries.filter(x=>x.type==='sale').map(x=>x.amountFen));
    const refundsFen=-sum(entries.filter(x=>x.type==='refund').map(x=>x.amountFen)) || 0;
    const netFen=salesFen-refundsFen;
    if(netFen<0)continue;
    const firstDate=entries.map(x=>x.businessDate).sort()[0];
    const batch={id:id(),storeId:store.id,date,businessDate:firstDate,salesFen,refundsFen,feeFen:0,netFen,status:'simulated',entries:entries.map(e=>e.id),createdAt:now.toISOString()};
    state.batches.push(batch);
    for(const e of entries)e.allocatedBatchId=batch.id;
    batches.push(batch);
  }
  return batches;
}
export function updateBanner(state,input){
  requireThat(typeof input.active==='boolean','请选择是否启用宣传图');
  const banner={kicker:shortText(input.kicker,24),title:shortText(input.title,32,false),subtitle:shortText(input.subtitle,70),cta:shortText(input.cta,16,false),active:input.active};
  state.banner=banner; return banner;
}
export function hqView(state,date){
  checkDate(date);
  const ledger=state.ledger.filter(x=>x.businessDate===date), batches=state.batches.filter(x=>x.date===date);
  const salesFen=sum(ledger.filter(x=>x.type==='sale').map(x=>x.amountFen));
  const refundsFen=-sum(ledger.filter(x=>x.type==='refund').map(x=>x.amountFen)) || 0;
  const pending=state.ledger.filter(row=>isEligible(state,row,date));
  const netByStore=stores.map(store=>sum(pending.filter(x=>x.storeId===store.id).map(x=>x.amountFen)));
  return {date,nextDate:offsetDate(date,1),stores,banner:state.banner,orders:state.orders.filter(x=>x.businessDate===date || x.paidBusinessDate===date),ledger,batches,procurement:state.procurement.filter(x=>x.businessDate===date),summary:{salesFen,refundsFen,netSalesFen:salesFen-refundsFen,pendingFen:sum(netByStore.map(v=>Math.max(0,v))),carryFen:sum(netByStore.map(v=>Math.max(0,-v))),settledFen:sum(batches.map(b=>b.netFen))}};
}
export function seedState(now=new Date()){
  const state=emptyState();
  const yesterday=offsetDate(bizDate(now),-1);
  const seedAt=new Date(yesterday+'T04:00:00Z');
  for(const [i,store] of stores.entries()){
    const order=createOrder(state,{storeId:store.id,clientId:'demo-seed-'+store.id,requestId:'demo-seed-order-'+store.id,items:[{productId:i?'tomato-pho':'beef-pho',sizeId:'regular',toppingIds:['egg'],qty:i?3:2}]},seedAt);
    payOrder(state,order,seedAt); order.status='completed';
    if(i===0)createProcurement(state,store.id,{requestId:'demo-seed-procurement',items:[{productId:'rice-pho',qty:2}]},seedAt);
  }
  return state;
}
