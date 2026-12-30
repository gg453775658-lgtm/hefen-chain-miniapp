import {randomUUID} from 'node:crypto';
import {catalog as defaultCatalog} from './catalog.mjs';
import {Fault,createProcurement,bizDate,offsetDate,storeById,requireThat,shortText,safeAdd,safeSub,safeMul,safeSum} from './model.mjs';
import {isSelfApproval} from './rbac.mjs';

export const DISCREPANCY_STATUSES=Object.freeze({
  PENDING:'pending',
  OFFSET_CONFIRMED:'offset_confirmed',
  RESHIP_PENDING:'reship_pending',
  RESHIP_RECEIVED:'reship_received',
  CLOSED_NO_OFFSET:'closed_no_offset',
});
const VALID_DISCREPANCY_STATUSES=new Set(Object.values(DISCREPANCY_STATUSES));
const CLOSED_DISCREPANCY_STATUSES=new Set([
  DISCREPANCY_STATUSES.OFFSET_CONFIRMED,
  DISCREPANCY_STATUSES.RESHIP_RECEIVED,
  DISCREPANCY_STATUSES.CLOSED_NO_OFFSET,
]);
const isDiscrepancyClosed=(status)=>CLOSED_DISCREPANCY_STATUSES.has(status);
const reshipItemsFromDiscrepancy=(d)=>(d?.items||[])
  .filter(x=>x.diffQty>0)
  .map(x=>({productId:x.productId,name:x.name,unit:x.unit,qty:x.diffQty}));

function syncIssueResolutionFromDiscrepancy(o){
  const d=o.discrepancy;
  if(!d)return;
  if(d.status===DISCREPANCY_STATUSES.PENDING){
    o.issueResolution=null;
    return;
  }
  const closed=isDiscrepancyClosed(d.status);
  o.issueResolution={
    status:d.status,
    note:d.resolutionNote||'',
    at:d.status===DISCREPANCY_STATUSES.RESHIP_PENDING?(d.reshippedAt||null):(d.resolvedAt||d.reshippedAt||null),
    by:d.status===DISCREPANCY_STATUSES.RESHIP_PENDING?(d.reshippedBy||'hq'):(d.resolvedBy||d.reshippedBy||'hq'),
    refundFen:d.refundFen||0,
    closed,
    ...(d.reshippedAt?{reshippedAt:d.reshippedAt}:{}),
    ...(d.reshippedBy?{reshippedBy:d.reshippedBy}:{}),
    ...(d.reshipReceivedAt?{reshipReceivedAt:d.reshipReceivedAt}:{}),
    ...(d.reshipReceivedBy?{reshipReceivedBy:d.reshipReceivedBy}:{}),
    ...(d.reshipReceiptNote!==undefined&&d.reshipReceiptNote!==null?{reshipReceiptNote:d.reshipReceiptNote}:{}),
  };
}
function inferStatusFromLegacyResolution(res){
  if(!res)return DISCREPANCY_STATUSES.PENDING;
  if(res.status===DISCREPANCY_STATUSES.OFFSET_CONFIRMED||res.refundFen>0)return DISCREPANCY_STATUSES.OFFSET_CONFIRMED;
  if(res.status===DISCREPANCY_STATUSES.RESHIP_RECEIVED||res.reshipReceivedAt)return DISCREPANCY_STATUSES.RESHIP_RECEIVED;
  if(res.status==='reshipped'||res.status===DISCREPANCY_STATUSES.RESHIP_PENDING)return DISCREPANCY_STATUSES.RESHIP_PENDING;
  return DISCREPANCY_STATUSES.CLOSED_NO_OFFSET;
}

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
function hydrateDiscrepancy(o,now){
  if(o.discrepancy){
    const d=o.discrepancy;
    // 兼容升级：旧版「reshipped」直接闭环的数据迁移为待门店补发签收状态，确保可继续完成补发签收入库。
    if(d.status==='reshipped'){
      if(d.reshipReceivedAt){
        d.status=DISCREPANCY_STATUSES.RESHIP_RECEIVED;
      } else {
        d.status=DISCREPANCY_STATUSES.RESHIP_PENDING;
        d.reshippedBy=d.reshippedBy||d.resolvedBy||'hq';
        d.resolvedAt=null;
        d.resolvedBy=null;
        if(o.deliveryStatus==='received_with_issue')o.deliveryStatus='reship_pending';
      }
    }
    // 防御性规范化：确保所有历史/异常状态值均归入五类标准差异状态之一。
    if(!VALID_DISCREPANCY_STATUSES.has(d.status)){
      d.status=inferStatusFromLegacyResolution({
        status:d.status,
        refundFen:d.refundFen||0,
        reshipReceivedAt:d.reshipReceivedAt||o.reshipReceivedAt||null,
      });
    }
    // 兼容修复：旧版 resolve_issue 曾仅写 issueResolution 而将 discrepancy.status 留在 pending，加载时自动统一。
    if(d.status===DISCREPANCY_STATUSES.PENDING && o.issueResolution){
      const inferred=inferStatusFromLegacyResolution(o.issueResolution);
      d.status=inferred;
      d.resolutionNote=o.issueResolution.note??d.resolutionNote??null;
      d.refundFen=o.issueResolution.refundFen||0;
      if(inferred===DISCREPANCY_STATUSES.RESHIP_PENDING){
        d.reshippedAt=o.issueResolution.reshippedAt||o.issueResolution.at||null;
        d.reshippedBy=o.issueResolution.reshippedBy||o.issueResolution.by||'hq';
        d.resolvedAt=null;
        d.resolvedBy=null;
        if(o.deliveryStatus==='received_with_issue')o.deliveryStatus='reship_pending';
      } else {
        d.resolvedAt=o.issueResolution.at||null;
        d.resolvedBy=o.issueResolution.by||'hq';
        if(inferred===DISCREPANCY_STATUSES.RESHIP_RECEIVED){
          d.reshipReceivedAt=o.issueResolution.reshipReceivedAt||o.issueResolution.at||null;
          d.reshipReceivedBy=o.issueResolution.reshipReceivedBy||o.issueResolution.by||o.storeId;
          o.deliveryStatus='received';
        }
      }
    }
    d.closed=isDiscrepancyClosed(d.status);
    if(d.reshippedAt===undefined)d.reshippedAt=null;
    if(d.reshippedBy===undefined)d.reshippedBy=null;
    if(!Array.isArray(d.reshipItems)){
      d.reshipItems=(d.status===DISCREPANCY_STATUSES.RESHIP_PENDING||d.status===DISCREPANCY_STATUSES.RESHIP_RECEIVED)
        ?reshipItemsFromDiscrepancy(d):[];
    }
    if(d.reshipReceivedAt===undefined)d.reshipReceivedAt=o.reshipReceivedAt??null;
    if(d.reshipReceivedBy===undefined)d.reshipReceivedBy=null;
    if(d.reshipReceipt===undefined)d.reshipReceipt=o.reshipReceipt??null;
    if(d.reshipReceiptNote===undefined)d.reshipReceiptNote=o.reshipReceiptNote??null;
    syncIssueResolutionFromDiscrepancy(o);
    return;
  }
  if(o.receipt && o.issue && (o.issue.type==='shortage'||o.issue.type==='damaged')){
    const diffItems=[];
    for(const line of o.items){
      const rec=o.receipt.find(x=>x.productId===line.productId);
      const acceptedQty=rec?rec.acceptedQty:line.qty;
      const diffQty=safeSub(line.qty,acceptedQty,'签收差异数量');
      if(diffQty>0){
        diffItems.push({
          productId:line.productId,
          name:line.name,
          unit:line.unit,
          orderedQty:line.qty,
          acceptedQty,
          diffQty,
          unitFen:line.unitFen,
          diffFen:safeMul(diffQty,line.unitFen,'签收差异金额'),
        });
      }
    }
    if(diffItems.length){
      const amountFen=safeSum(diffItems.map(x=>x.diffFen),'签收差异总金额');
      const resStatus=inferStatusFromLegacyResolution(o.issueResolution);
      const closed=isDiscrepancyClosed(resStatus);
      const isReship=resStatus===DISCREPANCY_STATUSES.RESHIP_PENDING||resStatus===DISCREPANCY_STATUSES.RESHIP_RECEIVED;
      o.discrepancy={
        id:eid(),
        orderId:o.id,
        orderNumber:o.number,
        storeId:o.storeId,
        type:o.issue.type,
        status:resStatus,
        closed,
        amountFen,
        items:diffItems,
        note:o.issue.note,
        createdAt:o.issue.at||o.receivedAt||now.toISOString(),
        resolvedAt:closed?(o.issueResolution?.at||null):null,
        resolvedBy:closed?(o.issueResolution?.by||null):null,
        resolutionNote:resStatus===DISCREPANCY_STATUSES.PENDING?null:(o.issueResolution?.note||null),
        refundFen:o.issueResolution?.refundFen||0,
        reshippedAt:isReship?(o.issueResolution?.reshippedAt||o.issueResolution?.at||null):null,
        reshippedBy:isReship?(o.issueResolution?.reshippedBy||o.issueResolution?.by||'hq'):null,
        reshipItems:isReship?diffItems.map(x=>({productId:x.productId,name:x.name,unit:x.unit,qty:x.diffQty})):[],
        reshipReceivedAt:resStatus===DISCREPANCY_STATUSES.RESHIP_RECEIVED?(o.issueResolution?.reshipReceivedAt||o.issueResolution?.at||null):null,
        reshipReceivedBy:resStatus===DISCREPANCY_STATUSES.RESHIP_RECEIVED?(o.issueResolution?.reshipReceivedBy||o.storeId):null,
        reshipReceipt:o.reshipReceipt??null,
        reshipReceiptNote:o.reshipReceiptNote??null,
      };
      if(resStatus===DISCREPANCY_STATUSES.RESHIP_PENDING&&o.deliveryStatus==='received_with_issue'){
        o.deliveryStatus='reship_pending';
      } else if(resStatus===DISCREPANCY_STATUSES.RESHIP_RECEIVED){
        o.deliveryStatus='received';
      }
      syncIssueResolutionFromDiscrepancy(o);
    }
  }
}
function hydrate(o,now,catalog=defaultCatalog){
  if(!o.deliveryStatus) Object.assign(o,supplyQuote(o.storeId,new Date(o.createdAt||now),catalog),{
    deliveryAddress:storeById(o.storeId,catalog).address,
    deliveryStatus:'await_pay',paymentStatus:'unpaid',paymentMethod:null,paymentIntentId:null,events:[],receivedAt:null,deliveredAt:null,receipt:null,issue:null,issueResolution:null
  });
  if(!o.approvalStatus){
    o.approvalStatus=['paid','partially_refunded','refunded'].includes(o.paymentStatus)?'approved':'pending';
  }
  if(o.approvalReason===undefined)o.approvalReason=null;
  if(o.approvedAt===undefined)o.approvedAt=null;
  if(o.approvedBy===undefined)o.approvedBy=null;
  if(o.rejectedAt===undefined)o.rejectedAt=null;
  if(o.rejectedBy===undefined)o.rejectedBy=null;
  if(o.discrepancy===undefined)o.discrepancy=null;
  if(o.reshipReceipt===undefined)o.reshipReceipt=null;
  if(o.reshipReceivedAt===undefined)o.reshipReceivedAt=null;
  if(o.reshipReceiptNote===undefined)o.reshipReceiptNote=null;
  hydrateDiscrepancy(o,now);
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
  const status=o.deliveryStatus==='cancelled'
    ?'cancelled'
    :o.approvalStatus==='rejected'
      ?'rejected'
      :o.approvalStatus!=='approved'
        ?'await_approval'
        :o.paymentStatus==='unpaid'
          ?'await_payment'
          :isFinal
            ?(actual>deadline?'late':'on_time')
            :(reference>deadline?'overdue':'scheduled');
  const transitMinutes=isFinal&&o.dispatchedAt?Math.max(0,Math.round((actual-Date.parse(o.dispatchedAt))/60000)):null;
  const lateMinutes=['late','overdue'].includes(status)?Math.max(1,Math.ceil((reference-deadline)/60000)):0;
  return {...o,sla:{status,transitMinutes,lateMinutes}};
}
export function supplyPayables(s,storeId=null,now=new Date(),catalog=defaultCatalog){
  const targetStores=storeId==null?catalog.stores:[storeById(storeId,catalog)];
  const rows=targetStores.map(store=>{
    const storeOrders=s.procurement.filter(o=>o.storeId===store.id).map(o=>hydrate(o,now,catalog));
    const pendingApprovalOrders=storeOrders.filter(o=>o.approvalStatus==='pending'&&o.deliveryStatus!=='cancelled');
    const rejectedOrders=storeOrders.filter(o=>o.approvalStatus==='rejected');
    const effectiveOrders=storeOrders.filter(o=>o.approvalStatus==='approved'&&o.deliveryStatus!=='cancelled');
    const totalPurchaseFen=safeSum(effectiveOrders.map(o=>o.totalFen),'门店采购总额');
    const paidOrders=effectiveOrders.filter(o=>Boolean(o.paidAt)||['paid','partially_refunded','refunded'].includes(o.paymentStatus));
    const grossPaidFen=safeSum(paidOrders.map(o=>o.totalFen),'门店累计实付金额');
    const unpaidFen=safeSum(effectiveOrders.filter(o=>o.paymentStatus==='unpaid').map(o=>o.totalFen),'门店待付金额');
    const discrepancyOrders=effectiveOrders.filter(o=>Boolean(o.discrepancy));
    const discrepancyFen=safeSum(discrepancyOrders.map(o=>o.discrepancy.amountFen),'门店差异总额');
    const pendingDiscrepancyOrders=discrepancyOrders.filter(o=>o.discrepancy.status===DISCREPANCY_STATUSES.PENDING);
    const pendingDiscrepancyFen=safeSum(pendingDiscrepancyOrders.map(o=>o.discrepancy.amountFen),'门店待处理差异金额');
    const offsetConfirmedOrders=discrepancyOrders.filter(o=>o.discrepancy.status===DISCREPANCY_STATUSES.OFFSET_CONFIRMED);
    const offsetConfirmedFen=safeSum(offsetConfirmedOrders.map(o=>o.discrepancy.amountFen),'门店已确认冲销金额');
    const paidFen=safeSub(grossPaidFen,offsetConfirmedFen,'门店净已付金额');
    const reshipPendingOrders=discrepancyOrders.filter(o=>o.discrepancy.status===DISCREPANCY_STATUSES.RESHIP_PENDING);
    const reshipPendingCount=reshipPendingOrders.length;
    const reshipPendingFen=safeSum(reshipPendingOrders.map(o=>o.discrepancy.amountFen),'门店已补发待签收差异金额');
    const reshipReceivedOrders=discrepancyOrders.filter(o=>o.discrepancy.status===DISCREPANCY_STATUSES.RESHIP_RECEIVED);
    const reshipReceivedFen=safeSum(reshipReceivedOrders.map(o=>o.discrepancy.amountFen),'门店补发已签收差异金额');
    const reshippedDiscrepancyFen=safeAdd(reshipPendingFen,reshipReceivedFen,'门店已补发差异金额');
    const closedNoOffsetOrders=discrepancyOrders.filter(o=>o.discrepancy.status===DISCREPANCY_STATUSES.CLOSED_NO_OFFSET);
    const closedNoOffsetDiscrepancyFen=safeSum(closedNoOffsetOrders.map(o=>o.discrepancy.amountFen),'门店核实闭环（不冲销）差异金额');
    const netPayableFen=safeSub(totalPurchaseFen,offsetConfirmedFen,'门店净应付总额');
    return {
      storeId:store.id,
      storeName:store.name,
      storeKind:store.kind||'',
      approvedOrderCount:effectiveOrders.length,
      pendingApprovalCount:pendingApprovalOrders.length,
      pendingApprovalFen:safeSum(pendingApprovalOrders.map(o=>o.totalFen),'门店待审批总额'),
      rejectedOrderCount:rejectedOrders.length,
      totalPurchaseFen,
      grossPaidFen,
      paidFen,
      unpaidFen,
      discrepancyCount:discrepancyOrders.length,
      pendingDiscrepancyCount:pendingDiscrepancyOrders.length,
      reshipPendingCount,
      discrepancyFen,
      pendingDiscrepancyFen,
      reshipPendingFen,
      reshipReceivedFen,
      offsetConfirmedFen,
      reshippedDiscrepancyFen,
      closedNoOffsetDiscrepancyFen,
      netPayableFen,
    };
  });
  const totals={
    approvedOrderCount:safeSum(rows.map(r=>r.approvedOrderCount),'有效采购单总数'),
    pendingApprovalCount:safeSum(rows.map(r=>r.pendingApprovalCount),'待审批采购单总数'),
    pendingApprovalFen:safeSum(rows.map(r=>r.pendingApprovalFen),'待审批总额合计'),
    rejectedOrderCount:safeSum(rows.map(r=>r.rejectedOrderCount),'已驳回采购单总数'),
    totalPurchaseFen:safeSum(rows.map(r=>r.totalPurchaseFen),'全门店采购总额'),
    grossPaidFen:safeSum(rows.map(r=>r.grossPaidFen),'全门店累计实付'),
    paidFen:safeSum(rows.map(r=>r.paidFen),'全门店净已付'),
    unpaidFen:safeSum(rows.map(r=>r.unpaidFen),'全门店待付'),
    discrepancyCount:safeSum(rows.map(r=>r.discrepancyCount),'签收差异单总数'),
    pendingDiscrepancyCount:safeSum(rows.map(r=>r.pendingDiscrepancyCount),'待处理差异单总数'),
    reshipPendingCount:safeSum(rows.map(r=>r.reshipPendingCount),'已补发待签收差异单总数'),
    discrepancyFen:safeSum(rows.map(r=>r.discrepancyFen),'全门店差异总额'),
    pendingDiscrepancyFen:safeSum(rows.map(r=>r.pendingDiscrepancyFen),'全门店待处理差异'),
    reshipPendingFen:safeSum(rows.map(r=>r.reshipPendingFen),'全门店已补发待签收差异'),
    reshipReceivedFen:safeSum(rows.map(r=>r.reshipReceivedFen),'全门店补发已签收差异'),
    offsetConfirmedFen:safeSum(rows.map(r=>r.offsetConfirmedFen),'全门店已确认冲销'),
    reshippedDiscrepancyFen:safeSum(rows.map(r=>r.reshippedDiscrepancyFen),'全门店已补发差异'),
    closedNoOffsetDiscrepancyFen:safeSum(rows.map(r=>r.closedNoOffsetDiscrepancyFen),'全门店核实无冲销差异'),
    netPayableFen:safeSum(rows.map(r=>r.netPayableFen),'全门店净应付'),
  };
  return {currency:'CNY',stores:rows,totals};
}
export function supplyDiscrepancies(s,storeId=null,now=new Date(),catalog=defaultCatalog){
  return s.procurement
    .filter(o=>storeId==null||o.storeId===storeId)
    .map(o=>hydrate(o,now,catalog))
    .filter(o=>Boolean(o.discrepancy))
    .map(o=>({
      ...o.discrepancy,
      storeName:storeById(o.storeId,catalog).name,
      orderTotalFen:o.totalFen,
      paymentStatus:o.paymentStatus,
      paymentMethod:o.paymentMethod,
      deliveryStatus:o.deliveryStatus,
    }))
    .reverse();
}
export function supplyView(s,storeId=null,now=new Date(),catalog=defaultCatalog){
  const orders=s.procurement.filter(o=>storeId==null||o.storeId===storeId).map(o=>viewOrder(o,now,catalog)).reverse();
  const payables=supplyPayables(s,storeId,now,catalog);
  const discrepancies=supplyDiscrepancies(s,storeId,now,catalog);
  return {
    orders,
    products:catalog.supplies,
    stores:catalog.stores,
    quote:storeId==null?null:supplyQuote(storeId,now,catalog),
    wallet:storeId==null?null:wallet(s,storeId),
    accountsPayable:storeId==null?payables:payables.stores[0],
    discrepancies,
  };
}
export function placeSupplyOrder(s,storeId,input,now=new Date(),catalog=defaultCatalog,applicant=null){
  const o=hydrate(createProcurement(s,storeId,input,now,catalog,applicant),now,catalog);
  if(!o.events.length) event(o,'placed',now);
  return o;
}
export function supplyApproval(s,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,null,now,catalog);
  const action=input?.action;
  requireThat(action==='approve'||action==='reject','审批操作仅支持批准（approve）或驳回（reject）',400);
  requireThat(o.deliveryStatus!=='cancelled','已取消的采购单不能审批',409);
  const approver=typeof operator==='object' && operator!==null
    ? {userId:operator.userId??null,username:operator.username??null}
    : {userId:null,username:typeof operator==='string'?operator:null};
  if(isSelfApproval({userId:o.createdByUserId??null,username:o.createdByUsername??null},approver)){
    const err=new Fault('采购申请人不得审批本人提交的采购单',403);
    err.code='SELF_APPROVAL_FORBIDDEN';
    err.orderId=o.id;
    err.orderNumber=o.number;
    err.storeId=o.storeId;
    err.applicantUserId=o.createdByUserId??null;
    throw err;
  }
  const approverLabel=approver.username||'hq';
  if(action==='approve'){
    if(o.approvalStatus==='approved')return o;
    requireThat(o.approvalStatus==='pending','已驳回的采购单不能再批准，请门店重新提交采购单',409);
    const note=shortText(input.reason??input.note??'',120);
    o.approvalStatus='approved';
    o.approvalReason=note||null;
    o.approvedAt=now.toISOString();
    o.approvedBy=approverLabel;
    event(o,'approved',now,null,note);
    return o;
  }
  const rawReason=input?.reason??input?.note??'';
  requireThat(typeof rawReason==='string'&&rawReason.trim().length>0&&rawReason.trim().length<=120,'驳回采购单必须填写驳回原因（1–120 字）',400);
  const reason=rawReason.trim();
  if(o.approvalStatus==='rejected'){
    requireThat(o.approvalReason===reason,'该采购单已驳回，不能修改驳回原因',409);
    return o;
  }
  requireThat(o.approvalStatus==='pending','已批准的采购单不能驳回',409);
  o.approvalStatus='rejected';
  o.approvalReason=reason;
  o.rejectedAt=now.toISOString();
  o.rejectedBy=approverLabel;
  event(o,'rejected',now,null,reason);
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
  requireThat(o.approvalStatus!=='rejected','采购单已被总部驳回，不得付款',409,'APPROVAL_REJECTED');
  requireThat(o.approvalStatus==='approved','采购单尚未经总部批准，不得付款',409,'APPROVAL_REQUIRED');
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
  requireThat(o.approvalStatus!=='rejected','采购单已被总部驳回，无需取消',409);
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
export function supplyResolveDiscrepancy(s,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,null,now,catalog);
  requireThat(o.discrepancy,'该采购单没有签收差异单',409);
  const rawAction=input?.action;
  const action=rawAction===DISCREPANCY_STATUSES.RESHIP_PENDING?'reshipped':rawAction;
  requireThat(
    action==='offset_confirmed'||action==='reshipped'||action==='closed_no_offset',
    '差异处理状态仅支持已确认冲销（offset_confirmed）、已补发（reshipped）或核实闭环（closed_no_offset）',
    400
  );
  const rawNote=input?.note??'';
  requireThat(typeof rawNote==='string'&&rawNote.trim().length>0&&rawNote.trim().length<=120,'请填写差异处理说明（1–120 字）',400);
  const note=rawNote.trim();
  const targetStatus=action==='reshipped'?DISCREPANCY_STATUSES.RESHIP_PENDING:action;
  if(o.discrepancy.status!==DISCREPANCY_STATUSES.PENDING){
    if(o.discrepancy.status===targetStatus && o.discrepancy.resolutionNote===note)return o;
    requireThat(
      false,
      o.discrepancy.status===DISCREPANCY_STATUSES.RESHIP_PENDING
        ?'该差异单已标记补发，正等待门店签收入库，不能修改处理结论'
        :'该差异单已处理闭环，不能重复处理或修改状态',
      409
    );
  }
  const at=now.toISOString();
  const by=operator||'hq';
  if(action==='offset_confirmed'){
    requireThat(o.receipt&&o.paymentStatus==='paid','只有已付款且已验收的签收差异单可执行确认冲销',409);
    const refundFen=safeSum(
      o.items.map(line=>{
        const missing=safeSub(line.qty,o.receipt.find(x=>x.productId===line.productId).acceptedQty,'差异数量');
        return safeMul(missing,line.unitFen,'差异冲销金额');
      }),
      '差异冲销汇总'
    );
    requireThat(refundFen>0&&refundFen<=o.totalFen&&refundFen===o.discrepancy.amountFen,'差异冲销金额异常',409);
    if(o.paymentMethod==='wallet')walletTxn(s,o,'refund',refundFen,now);
    o.refundId=paymentEvent(s,o,'refunded',now,refundFen);
    o.refundAmountFen=refundFen;
    o.paymentStatus=refundFen===o.totalFen?'refunded':'partially_refunded';
    o.discrepancy={
      ...o.discrepancy,
      status:DISCREPANCY_STATUSES.OFFSET_CONFIRMED,
      closed:true,
      resolvedAt:at,
      resolvedBy:by,
      resolutionNote:note,
      refundFen,
    };
    syncIssueResolutionFromDiscrepancy(o);
    event(o,'discrepancy_offset',now,null,note);
    return o;
  }
  if(action==='closed_no_offset'){
    o.discrepancy={
      ...o.discrepancy,
      status:DISCREPANCY_STATUSES.CLOSED_NO_OFFSET,
      closed:true,
      resolvedAt:at,
      resolvedBy:by,
      resolutionNote:note,
      refundFen:0,
    };
    syncIssueResolutionFromDiscrepancy(o);
    event(o,'discrepancy_closed_no_offset',now,null,note);
    return o;
  }
  o.discrepancy={
    ...o.discrepancy,
    status:DISCREPANCY_STATUSES.RESHIP_PENDING,
    closed:false,
    resolvedAt:null,
    resolvedBy:null,
    resolutionNote:note,
    refundFen:0,
    reshippedAt:at,
    reshippedBy:by,
    reshipItems:reshipItemsFromDiscrepancy(o.discrepancy),
    reshipReceivedAt:null,
    reshipReceivedBy:null,
    reshipReceipt:null,
    reshipReceiptNote:null,
  };
  o.deliveryStatus='reship_pending';
  syncIssueResolutionFromDiscrepancy(o);
  event(o,'discrepancy_reshipped',now,null,note);
  return o;
}
export function supplyDispatch(s,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,null,now,catalog), {action,nodeId}=input;
  const note=shortText(input.note??'',120);
  if(action==='resolve_issue'){
    requireThat(o.issue && note,'需要有异常记录并填写处理说明',409);
    if(input.refundShortage!==undefined){
      requireThat(typeof input.refundShortage==='boolean','refundShortage 必须为布尔值',400);
    }
    const rawRes=input.resolution;
    const hasRes=rawRes!==undefined&&rawRes!==null&&rawRes!=='';
    if(hasRes){
      requireThat(
        ['offset_confirmed','reshipped','reship_pending','closed_no_offset'].includes(rawRes),
        '异常处理结论仅支持 offset_confirmed、reshipped 或 closed_no_offset',
        400
      );
    }
    if(input.refundShortage===true && hasRes && rawRes!=='offset_confirmed'){
      requireThat(false,'按短少冲销与所选异常处理结论冲突',400);
    }
    if(input.refundShortage===false && rawRes==='offset_confirmed'){
      requireThat(false,'按短少冲销与所选异常处理结论冲突',400);
    }
    if(o.discrepancy){
      const mappedAction=(input.refundShortage===true || rawRes==='offset_confirmed')
        ?'offset_confirmed'
        :(rawRes==='reshipped'||rawRes==='reship_pending')
          ?'reshipped'
          :'closed_no_offset';
      return supplyResolveDiscrepancy(s,orderId,{action:mappedAction,note},now,catalog,operator);
    }
    requireThat(
      input.refundShortage!==true && (!hasRes || rawRes==='closed_no_offset'),
      '仅签收差异单可执行冲销或补发处理',
      409
    );
    if(o.issueResolution){
      requireThat(o.issueResolution.note===note,'该配送异常已处理闭环，不能修改处理结论',409);
      return o;
    }
    o.issueResolution={status:'resolved',note,at:now.toISOString(),by:operator||'hq',refundFen:0,closed:true};
    event(o,action,now,null,note);
    return o;
  }
  if(action==='exception'){
    requireThat(['packed','in_transit','delivered'].includes(o.deliveryStatus)&&note,'须在有效配送阶段填写异常原因',409);
    if(o.issue?.type==='logistics'&&o.issue.note===note&&!o.issueResolution)return o;
    o.issue={type:'logistics',note,at:now.toISOString()};o.issueResolution=null;event(o,action,now,null,note);return o;
  }
  requireThat(o.approvalStatus==='approved','采购单未经总部批准，不得备货或配送',409,'APPROVAL_REQUIRED');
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
function parseReshipRows(o,input){
  const disc=o.discrepancy;
  requireThat(disc && Array.isArray(disc.items) && disc.items.length>0,'该采购单没有待补发签收的差异明细',409);
  const rawIssueType=input?.issueType;
  if(rawIssueType!==undefined && rawIssueType!==null && rawIssueType!==''){
    requireThat(false,'补发签收仅用于验收补发合格数量，不能再附带差异类型',400);
  }
  requireThat(Array.isArray(input?.items)&&input.items.length>0,'请填写补发商品实收数量',400);
  const orderMap=new Map(o.items.map(line=>[line.productId,line]));
  const diffMap=new Map(disc.items.map(item=>[item.productId,item]));
  const seen=new Set();
  const submitted=new Map();
  for(const entry of input.items){
    const pid=entry?.productId;
    const qty=entry?.acceptedQty;
    requireThat(typeof pid==='string'&&orderMap.has(pid)&&!seen.has(pid),'补发签收商品无效或重复',400);
    requireThat(Number.isInteger(qty)&&qty>=0,'补发实收数量无效',400);
    seen.add(pid);
    submitted.set(pid,qty);
    if(!diffMap.has(pid)){
      requireThat(qty===0,'非差异商品无待补发数量，不能超额入库',400);
    }
  }
  const rows=[];
  for(const line of o.items){
    const diff=diffMap.get(line.productId);
    if(!diff)continue;
    requireThat(submitted.has(line.productId),'请填写全部待补发商品的实收数量',400);
    const acceptedQty=submitted.get(line.productId);
    const initialAccepted=o.receipt?.find(x=>x.productId===line.productId)?.acceptedQty??0;
    requireThat(acceptedQty>0&&acceptedQty<=diff.diffQty,'补发实收数量须大于 0 且不超过待补发差异数量',400);
    requireThat(safeAdd(initialAccepted,acceptedQty,'累计实收数量')<=line.qty,'累计实收数量不能超过原采购数量',400);
    requireThat(acceptedQty===diff.diffQty,'补发实收数量须与待补发差异数量一致，才能完成补发签收闭环',400);
    rows.push({productId:line.productId,acceptedQty});
  }
  return rows;
}
function resolveReceiptStage(input){
  const rawStage=input?.receiptStage;
  const hasStage=rawStage!==undefined && rawStage!==null && rawStage!=='';
  if(hasStage){
    requireThat(rawStage==='initial'||rawStage==='reship','签收阶段仅支持初次签收（initial）或补发签收（reship）',400);
  }
  const rawPhase=input?.phase;
  const hasPhase=rawPhase!==undefined && rawPhase!==null && rawPhase!=='';
  if(hasPhase){
    requireThat(rawPhase==='initial'||rawPhase==='reship','签收阶段仅支持初次签收（initial）或补发签收（reship）',400);
  }
  if(hasStage && hasPhase){
    requireThat(rawStage===rawPhase,'签收阶段参数冲突',400);
  }
  if(input?.reship!==undefined){
    requireThat(typeof input.reship==='boolean','reship 参数必须为布尔值',400);
  }
  const explicitStage=hasStage?rawStage:(hasPhase?rawPhase:null);
  if(input?.reship===true && explicitStage==='initial'){
    requireThat(false,'签收阶段参数冲突',400);
  }
  if(input?.reship===false && explicitStage==='reship'){
    requireThat(false,'签收阶段参数冲突',400);
  }
  if(explicitStage==='reship'||input?.reship===true)return 'reship';
  // 未显式声明阶段（含旧客户端请求）一律按初次签收处理，绝不凭订单状态推断为补发签收。
  return 'initial';
}
export function supplyReshipReceipt(s,storeId,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,storeId,now,catalog);
  const note=shortText(input?.note??'',120);
  requireThat(o.discrepancy,'该采购单没有签收差异单',409);
  if(o.discrepancy.status===DISCREPANCY_STATUSES.RESHIP_RECEIVED){
    const rows=parseReshipRows(o,input);
    requireThat(
      JSON.stringify(o.reshipReceipt)===JSON.stringify(rows)&&note===(o.reshipReceiptNote??''),
      '补发已签收闭环，不能重复签收或修改',
      409
    );
    return {order:o,applied:false,accepted:[],phase:'reship',receiptStage:'reship',receiptKey:o.id+':reship'};
  }
  requireThat(
    o.discrepancy.status===DISCREPANCY_STATUSES.RESHIP_PENDING && o.deliveryStatus==='reship_pending',
    '当前采购单不处于已补发待签收状态，不能执行补发签收',
    409
  );
  const rows=parseReshipRows(o,input);
  const at=now.toISOString();
  const by=operator||o.storeId;
  o.reshipReceipt=rows;
  o.reshipReceivedAt=at;
  o.reshipReceiptNote=note;
  o.deliveryStatus='received';
  o.discrepancy={
    ...o.discrepancy,
    status:DISCREPANCY_STATUSES.RESHIP_RECEIVED,
    closed:true,
    resolvedAt:at,
    resolvedBy:by,
    reshipReceivedAt:at,
    reshipReceivedBy:by,
    reshipReceipt:rows,
    reshipReceiptNote:note,
  };
  syncIssueResolutionFromDiscrepancy(o);
  event(o,'discrepancy_reship_received',now,o.nodes[2].id,note);
  return {order:o,applied:true,accepted:rows,phase:'reship',receiptStage:'reship',receiptKey:o.id+':reship'};
}
export function supplyReceipt(s,storeId,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,storeId,now,catalog);
  const stage=resolveReceiptStage(input);
  if(stage==='reship'){
    return supplyReshipReceipt(s,storeId,orderId,input,now,catalog,operator);
  }
  const note=shortText(input.note??'',120);
  const rawIssueType=input.issueType;
  if(rawIssueType!==undefined && rawIssueType!==null && rawIssueType!==''){
    requireThat(rawIssueType==='shortage'||rawIssueType==='damaged','差异类型仅支持短少（shortage）或破损（damaged）',400);
  }
  requireThat(Array.isArray(input.items)&&input.items.length===o.items.length,'请填写每种商品实收数量');
  const rows=o.items.map(line=>{
    const found=input.items.filter(x=>x?.productId===line.productId);
    const acceptedQty=found[0]?.acceptedQty;
    requireThat(found.length===1&&Number.isInteger(acceptedQty)&&acceptedQty>=0&&acceptedQty<=line.qty,'实收数量无效');
    return {productId:line.productId,acceptedQty};
  });
  const diffItems=[];
  for(let i=0;i<o.items.length;i++){
    const line=o.items[i];
    const acceptedQty=rows[i].acceptedQty;
    const diffQty=safeSub(line.qty,acceptedQty,'签收差异数量');
    if(diffQty>0){
      diffItems.push({
        productId:line.productId,
        name:line.name,
        unit:line.unit,
        orderedQty:line.qty,
        acceptedQty,
        diffQty,
        unitFen:line.unitFen,
        diffFen:safeMul(diffQty,line.unitFen,'签收差异金额'),
      });
    }
  }
  const hasDiff=diffItems.length>0;
  const issueType=hasDiff?(rawIssueType||'shortage'):null;
  if(!hasDiff && (rawIssueType==='shortage'||rawIssueType==='damaged')){
    requireThat(false,'申报短少或破损差异时，实收合格数量须少于采购数量',400);
  }
  if(o.receipt){
    const sameIssueType=(o.discrepancy?.type||null)===issueType;
    requireThat(JSON.stringify(o.receipt)===JSON.stringify(rows)&&note===o.receiptNote&&sameIssueType,'收货内容已确认，不能再次修改',409);
    return {order:o,applied:false,accepted:[],phase:'initial',receiptStage:'initial',receiptKey:o.id};
  }
  requireThat(o.deliveryStatus==='delivered','到店后才能验收',409);
  const at=now.toISOString();
  o.receipt=rows;o.receiptNote=note;o.receivedAt=at;o.deliveryStatus=hasDiff?'received_with_issue':'received';
  if(hasDiff){
    const amountFen=safeSum(diffItems.map(x=>x.diffFen),'签收差异总金额');
    const finalNote=note||(issueType==='damaged'?'门店签收发现破损':'门店实收少于采购数量');
    o.discrepancy={
      id:eid(),
      orderId:o.id,
      orderNumber:o.number,
      storeId:o.storeId,
      type:issueType,
      status:DISCREPANCY_STATUSES.PENDING,
      closed:false,
      amountFen,
      items:diffItems,
      note:finalNote,
      createdAt:at,
      resolvedAt:null,
      resolvedBy:null,
      resolutionNote:null,
      refundFen:0,
      reshippedAt:null,
      reshippedBy:null,
      reshipItems:[],
      reshipReceivedAt:null,
      reshipReceivedBy:null,
      reshipReceipt:null,
      reshipReceiptNote:null,
    };
    o.issue={type:issueType,note:finalNote,at};
    syncIssueResolutionFromDiscrepancy(o);
  }
  event(o,o.deliveryStatus,now,o.nodes[2].id,note);
  return {order:o,applied:true,accepted:rows,phase:'initial',receiptStage:'initial',receiptKey:o.id};
}
