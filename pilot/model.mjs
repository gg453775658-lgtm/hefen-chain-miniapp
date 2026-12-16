import { createHmac, timingSafeEqual } from 'node:crypto';
const routes={franchise:['FRANCHISE-MOCK','FRANCHISE-BANK-MOCK'],hq:['HQ-MOCK','HQ-BANK-MOCK'],procurement:['FACTORY-MOCK','FACTORY-BANK-MOCK']};
const requireThat=(x,m)=>{if(!x)throw Error(m);};
const day=d=>{const v=new Date(d+'T00:00:00Z'); requireThat(/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(+v)&&v.toISOString().slice(0,10)===d,'日期无效');return v;};
export function createPilot({holidays=[],workingWeekend=[],key='public-test-fixture-only'}={}){
 const orders=new Map(), transactions=new Map(), batches=new Map(), credits=new Set(), adjusted=[];
 const events=[];
 const log=(type,v)=>events.push({type,...v});
 const get=id=>{const o=orders.get(id); requireThat(o,'订单不存在');return o;};
 const sign=value=>createHmac('sha256',key).update(JSON.stringify(value)).digest('hex');
 function nextWork(d){
  const dt=day(d);
  for(let i=0;i<366;i++){
   dt.setUTCDate(dt.getUTCDate()+1);
   const date=dt.toISOString().slice(0,10);
   if(!holidays.includes(date)&&(workingWeekend.includes(date)||![0,6].includes(dt.getUTCDay())))return date;
  }
  throw Error('未配置可用结算日');
 }
 function open({id,scene,channel,amountFen}){
  requireThat(typeof id==='string'&&id.length&&Object.hasOwn(routes,scene)&&['mini','counter','b2b'].includes(channel)&&(scene==='procurement')===(channel==='b2b')&&Number.isSafeInteger(amountFen)&&amountFen>0,'订单字段无效');
  const prior=orders.get(id);
  if(prior){requireThat(prior.scene===scene&&prior.channel===channel&&prior.amountFen===amountFen,'原订单号已使用');return structuredClone(prior);}
  const [merchant,bank]=routes[scene];
  const o={id,scene,channel,amountFen,merchant,bank,stage:'待支付',refundedFen:0,refunds:{}};
  orders.set(id,o);return structuredClone(o);
 }
 function pay(e,signature){
  requireThat(/^[0-9a-f]{64}$/.test(signature??'')&&timingSafeEqual(Buffer.from(sign(e),'hex'),Buffer.from(signature,'hex')),'模拟签名不符');
  const o=get(e.orderId);
  requireThat(e.merchant===o.merchant&&e.amountFen===o.amountFen&&e.currency==='CNY'&&typeof e.txId==='string'&&e.txId.length,'商户、金额或币种不匹配');
  const date=nextWork(e.tradeDate);
  if(o.txId){requireThat(JSON.stringify(o.confirmation)===JSON.stringify(e),'非同一支付回执');return structuredClone(o);}
  requireThat(!transactions.has(e.txId),'支付流水号已占用');
  transactions.set(e.txId,o.id);
  Object.assign(o,{txId:e.txId,confirmation:structuredClone(e),eligibleDate:date,stage:'渠道确认收款'});
  log('收款', {id:o.id,scene:o.scene,merchant:o.merchant,amountFen:o.amountFen});
  return structuredClone(o);
 }
 function refund({id,orderId,amountFen,date}){
  day(date); const o=get(orderId);
  requireThat(o.txId&&date>=o.confirmation.tradeDate&&typeof id==='string'&&id.length&&Number.isSafeInteger(amountFen)&&amountFen>0,'退款参数无效');
  if(Object.hasOwn(o.refunds,id)){const r=o.refunds[id];requireThat(r.amountFen===amountFen&&r.date===date,'退款号冲突');return structuredClone(r);}
  requireThat(o.refundedFen+amountFen<=o.amountFen,'超过可退金额');
  const r={id,orderId,amountFen,date,scene:o.scene,merchant:o.merchant,batchId:o.batchId??null};
  o.refundedFen+=amountFen;if(!o.batchId&&o.refundedFen===o.amountFen)o.stage='退款冲销无需出款';Object.defineProperty(o.refunds,id,{value:r,enumerable:true});
  if(o.batchId)adjusted.push({...r,eligibleDate:nextWork(date),applied:false});
  log('退款',r);
  return structuredClone(r);
 }
 function advance(date){
  day(date);
  for(const o of orders.values())if(o.stage==='渠道确认收款'&&o.eligibleDate<=date)o.stage=o.refundedFen===o.amountFen?'退款冲销无需出款':'等待出款';
 }
 function payout({id,scene,date}){
  day(date);requireThat(Object.hasOwn(routes,scene),'结算主体不合法');
  if(batches.has(id)){const b=batches.get(id);requireThat(b.scene===scene&&b.date===date,'批次号冲突');return structuredClone(b);}
  const [,bank]=routes[scene];
  const eligible=[...orders.values()].filter(o=>o.scene===scene&&o.stage==='等待出款'&&o.eligibleDate<=date);
  const offsets=adjusted.filter(a=>a.scene===scene&&!a.applied&&a.eligibleDate<=date);
  const gross=eligible.reduce((n,o)=>n+o.amountFen-o.refundedFen,0);
  const offset=offsets.reduce((n,a)=>n+a.amountFen,0);
  requireThat(gross>=offset&&gross>0,'无可出款正额；差额保留至同主体后续批次');
  const b={id,scene,date,bank,amountFen:gross-offset,orders:eligible.map(o=>o.id),stage:gross===offset?'退款冲销无需出款':'渠道已划拨待银行确认'};
  batches.set(id,b);
  for(const o of eligible)Object.assign(o,{batchId:id,stage:b.stage});
  for(const a of offsets)a.applied=true;
  log('批次',b);return structuredClone(b);
 }
 function bankCredit({batchId,bank,amountFen,proofId}){
  const b=batches.get(batchId);
  if(b?.proofId===proofId&&proofId&&b.bank===bank&&b.amountFen===amountFen)return structuredClone(b);
  if(!b||b.stage!=='渠道已划拨待银行确认'||b.bank!==bank||b.amountFen!==amountFen||typeof proofId!=='string'||!proofId||credits.has(proofId)){
   log('对账差异',{batchId,bank,amountFen,proofId});return null;
  }
  credits.add(proofId);b.stage='模拟银行已确认';b.proofId=proofId;
  for(const id of b.orders)get(id).stage=b.stage;
  log('银行回单',b);return structuredClone(b);
 }
 return {open,pay,sign,nextWork,refund,advance,payout,bankCredit,orders:()=>structuredClone([...orders.values()]),audit:()=>structuredClone(events)};
}
