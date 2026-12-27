import {randomUUID} from 'node:crypto';
import {catalog as defaultCatalog} from './catalog.mjs';
import {createProcurement,bizDate,offsetDate,storeById,requireThat,shortText,safeAdd,safeSub,safeMul,safeSum} from './model.mjs';

const cfg={longxu:['龙圩分拨站','龙圩门店'],wanxiu:['万秀分拨站','万秀门店']};
const access=(s)=> s.supply ??= {wallets:{},paymentEvents:[]};
const wallet=(s,id)=> access(s).wallets[id] ??= {balanceFen:50000,entries:[]};
const eid=()=>randomUUID();
function supplyRoute(id,catalog=defaultCatalog){
  const store=storeById(id,catalog);
  const [hub,shop]=cfg[id] || [store.name+'分拨站',store.name];
  return [{id:'factory',name:'河粉工厂分拣仓'},{id:id+'-hub',name:hub},{id:id+'-store',name:shop}];
}
export function supplyQuote(storeId,now=new Date(),catalog=defaultCatalog){
  const hour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23'}).format(now));
  const deliveryDate=offsetDate(bizDate(now),hour<16?1:2);
  return {deliveryDate,plannedStart:deliveryDate+'T09:00:00+08:00',plannedEnd:deliveryDate+'T12:00:00+08:00',cutoff:'16:00',timezone:'Asia/Shanghai',nodes:supplyRoute(storeId,catalog)};
}
function hydrate(o,now,catalog=defaultCatalog){
  if(!o.deliveryStatus) Object.assign(o,supplyQuote(o.storeId,new Date(o.createdAt||now),catalog),{
    deliveryAddress:storeById(o.storeId,catalog).address,
    deliveryStatus:'await_pay',paymentStatus:'unpaid',paymentMethod:null,paymentIntentId:null,events:[],receivedAt:null,deliveredAt:null,receipt:null,issue:null,issueResolution:null
  });
  return o;
}
function order(s,id,store,now,catalog=defaultCatalog){
  const row=s.procurement.find(x=>x.id===id && (store==null||x.storeId===store));
  requireThat(row,'采购单不存在',404);
  return hydrate(row,now,catalog);
}
function event(o,type,now,nodeId=null,note=''){
  o.events.push({type,at:now.toISOString(),nodeId,note});
}
function walletTxn(s,o,kind,amountFen,now){
  const w=wallet(s,o.storeId);
  const nextBalance=safeAdd(w.balanceFen,amountFen,'采购余额运算');
  requireThat(nextBalance>=0,'采购余额不足，请使用模拟扫码',409);
  w.balanceFen=nextBalance;
  w.entries.push({id:eid(),orderId:o.id,kind,amountFen,at:now.toISOString()});
}
function paymentEvent(s,o,kind,now,amountFen=o.totalFen){
  const id=eid();
  access(s).paymentEvents.push({id,orderId:o.id,storeId:o.storeId,kind,method:o.paymentMethod,amountFen:kind==='refunded'?-amountFen:amountFen,at:now.toISOString()});
  return id;
}
function viewOrder(o,now,catalog=defaultCatalog){
  hydrate(o,now,catalog);
  const deadline=Date.parse(o.plannedEnd), actual=Date.parse(o.deliveredAt);
  const isFinal=Number.isFinite(actual), reference=isFinal?actual:now.getTime();
  const status=o.deliveryStatus==='cancelled'?'cancelled':o.paymentStatus==='unpaid'?'await_payment':isFinal?(actual>deadline?'late':'on_time'):(reference>deadline?'overdue':'scheduled');
  const transitMinutes=isFinal&&o.dispatchedAt?Math.max(0,Math.round((actual-Date.parse(o.dispatchedAt))/60000)):null;
  const lateMinutes=['late','overdue'].includes(status)?Math.max(1,Math.ceil((reference-deadline)/60000)):0;
  return {...o,sla:{status,transitMinutes,lateMinutes}};
}
export function supplyView(s,storeId=null,now=new Date(),catalog=defaultCatalog){
  const orders=s.procurement.filter(o=>storeId==null||o.storeId===storeId).map(o=>viewOrder(o,now,catalog)).reverse();
  return {orders,products:catalog.supplies,stores:catalog.stores,quote:storeId==null?null:supplyQuote(storeId,now,catalog),wallet:storeId==null?null:wallet(s,storeId)};
}
export function placeSupplyOrder(s,storeId,input,now=new Date(),catalog=defaultCatalog){
  const o=hydrate(createProcurement(s,storeId,input,now,catalog),now,catalog);
  if(!o.events.length) event(o,'placed',now);
  return o;
}
export function supplyPayment(s,storeId,orderId,input,now=new Date(),catalog=defaultCatalog){
  const o=order(s,orderId,storeId,now,catalog), {action,intentId}=input;
  requireThat(['wallet','qr_intent','qr_confirm'].includes(action),'付款方式不支持');
  const method=action==='wallet'?'wallet':'qr';
  if(o.paymentStatus==='paid'){
    requireThat(o.paymentMethod===method && (action!=='qr_confirm'||o.paymentIntentId===intentId),'该采购单已使用其他付款记录',409);
    return o;
  }
  requireThat(o.deliveryStatus==='await_pay'&&o.paymentStatus==='unpaid','当前不能支付',409);
  if(action==='qr_intent'){
    if(!o.paymentIntentId){o.paymentIntentId=eid();event(o,'qr_intent',now);}
    return o;
  }
  if(action==='qr_confirm')requireThat(typeof intentId==='string' && o.paymentIntentId===intentId,'模拟扫码凭证不匹配',409);
  const currentQuote=supplyQuote(o.storeId,now,catalog);
  if(currentQuote.deliveryDate!==o.deliveryDate){
    o.previousDeliveryDate=o.deliveryDate;
    Object.assign(o,currentQuote);
    event(o,'schedule_updated',now,null,'以付款完成时点重算预计到店窗口');
  }
  if(action==='wallet')walletTxn(s,o,'debit',-o.totalFen,now);
  o.paymentStatus='paid';o.paymentMethod=method;o.paidAt=now.toISOString();o.deliveryStatus='await_dispatch';o.purchasePaymentId=paymentEvent(s,o,'paid',now);
  event(o,'paid',now);
  return o;
}
export function supplyCancel(s,storeId,orderId,input={},now=new Date(),catalog=defaultCatalog){
  const o=order(s,orderId,storeId,now,catalog), note=shortText(input.note??'',120);
  if(o.deliveryStatus==='cancelled')return o;
  requireThat(['await_pay','await_dispatch'].includes(o.deliveryStatus),'开始备货后请联系工厂处理，不能在门店直接取消',409);
  if(o.paymentStatus==='paid'){
    if(o.paymentMethod==='wallet')walletTxn(s,o,'refund',o.totalFen,now);
    o.refundId=paymentEvent(s,o,'refunded',now);
    o.refundAmountFen=o.totalFen;
    o.paymentStatus='refunded';
  }
  o.deliveryStatus='cancelled';event(o,'cancelled',now,null,note);
  return o;
}
export function supplyDispatch(s,orderId,input,now=new Date(),catalog=defaultCatalog){
  const o=order(s,orderId,null,now,catalog), {action,nodeId}=input;
  const note=shortText(input.note??'',120);
  if(action==='resolve_issue'){
    requireThat(o.issue && note,'需要有异常记录并填写处理说明',409);
    if(o.issueResolution)return o;
    const settleShortage=input.refundShortage===true;
    let refundFen=0;
    if(settleShortage){
      requireThat(o.issue.type==='shortage'&&o.receipt&&o.paymentStatus==='paid','只有已验收的采购短少可按差额冲销',409);
      refundFen=safeSum(
        o.items.map(line=>{
          const missing=safeSub(line.qty,o.receipt.find(x=>x.productId===line.productId).acceptedQty,'短少数量');
          return safeMul(missing,line.unitFen,'短少冲销金额');
        }),
        '短少冲销汇总'
      );
      requireThat(refundFen>0&&refundFen<=o.totalFen,'没有可冲销的短少金额',409);
      if(o.paymentMethod==='wallet')walletTxn(s,o,'refund',refundFen,now);
      o.refundId=paymentEvent(s,o,'refunded',now,refundFen);
      o.refundAmountFen=refundFen;
      o.paymentStatus=refundFen===o.totalFen?'refunded':'partially_refunded';
    }
    o.issueResolution={note,at:now.toISOString(),refundFen};
    event(o,action,now,null,note);return o;
  }
  if(action==='exception'){
    requireThat(['packed','in_transit','delivered'].includes(o.deliveryStatus)&&note,'须在有效配送阶段填写异常原因',409);
    if(o.issue?.type==='logistics'&&o.issue.note===note&&!o.issueResolution)return o;
    o.issue={type:'logistics',note,at:now.toISOString()};o.issueResolution=null;event(o,action,now,null,note);return o;
  }
  requireThat(o.paymentStatus==='paid','未完成采购付款',409);
  const replay={pack:'packed',dispatch:'dispatched',deliver:'delivered',arrive:'arrived'}[action];
  if(replay && o.events.some(x=>x.type===replay&&(action!=='arrive'||x.nodeId===nodeId)))return o;
  if(action==='pack'){
    requireThat(o.deliveryStatus==='await_dispatch','当前不可备货',409);
    o.deliveryStatus='packed';event(o,'packed',now,o.nodes[0].id,note);
  } else if(action==='dispatch'){
    requireThat(o.deliveryStatus==='packed','尚未备货',409);
    o.deliveryStatus='in_transit';o.dispatchedAt=now.toISOString();event(o,'dispatched',now,o.nodes[0].id,note);
  } else if(action==='arrive'){
    requireThat(o.deliveryStatus==='in_transit' && o.nodes[1].id===nodeId,'请按配送顺序到达分拨节点',409);
    event(o,'arrived',now,nodeId,note);
  } else if(action==='deliver'){
    requireThat(o.deliveryStatus==='in_transit'&&o.events.some(x=>x.type==='arrived'&&x.nodeId===o.nodes[1].id),'尚未通过分拨节点',409);
    o.deliveryStatus='delivered';o.deliveredAt=now.toISOString();event(o,'delivered',now,o.nodes[2].id,note);
  } else requireThat(false,'未知物流操作',400);
  return o;
}
export function supplyReceipt(s,storeId,orderId,input,now=new Date(),catalog=defaultCatalog){
  const o=order(s,orderId,storeId,now,catalog), note=shortText(input.note??'',120);
  requireThat(Array.isArray(input.items)&&input.items.length===o.items.length,'请填写每种商品实收数量');
  const rows=o.items.map(line=>{
    const found=input.items.filter(x=>x?.productId===line.productId);
    const acceptedQty=found[0]?.acceptedQty;
    requireThat(found.length===1&&Number.isInteger(acceptedQty)&&acceptedQty>=0&&acceptedQty<=line.qty,'实收数量无效');
    return {productId:line.productId,acceptedQty};
  });
  if(o.receipt){
    requireThat(JSON.stringify(o.receipt)===JSON.stringify(rows)&&note===o.receiptNote,'收货内容已确认，不能再次修改',409);
    return {order:o,applied:false,accepted:[]};
  }
  requireThat(o.deliveryStatus==='delivered','到店后才能验收',409);
  const shortage=rows.some((r,i)=>r.acceptedQty<o.items[i].qty);
  o.receipt=rows;o.receiptNote=note;o.receivedAt=now.toISOString();o.deliveryStatus=shortage?'received_with_issue':'received';
  if(shortage){o.issue={type:'shortage',note:note||'门店实收少于采购数量',at:now.toISOString()};o.issueResolution=null;}
  event(o,o.deliveryStatus,now,o.nodes[2].id,note);
  return {order:o,applied:true,accepted:rows};
}
