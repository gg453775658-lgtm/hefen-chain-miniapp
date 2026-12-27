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
function hydrateDiscrepancy(o,now){
  if(o.discrepancy)return;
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
      const resStatus=o.issueResolution?.status
        || (o.issueResolution?.refundFen>0 ? 'offset_confirmed' : 'pending');
      o.discrepancy={
        id:eid(),
        orderId:o.id,
        orderNumber:o.number,
        storeId:o.storeId,
        type:o.issue.type,
        status:resStatus,
        amountFen,
        items:diffItems,
        note:o.issue.note,
        createdAt:o.issue.at||o.receivedAt||now.toISOString(),
        resolvedAt:resStatus==='pending'?null:(o.issueResolution?.at||null),
        resolvedBy:resStatus==='pending'?null:(o.issueResolution?.by||null),
        resolutionNote:resStatus==='pending'?null:(o.issueResolution?.note||null),
        refundFen:o.issueResolution?.refundFen||0,
        reshippedAt:resStatus==='reshipped'?(o.issueResolution?.at||null):null,
      };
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
    const offsetConfirmedFen=safeSum(effectiveOrders.map(o=>o.refundAmountFen||0),'门店已确认冲销金额');
    const paidFen=safeSub(grossPaidFen,offsetConfirmedFen,'门店净已付金额');
    const unpaidFen=safeSum(effectiveOrders.filter(o=>o.paymentStatus==='unpaid').map(o=>o.totalFen),'门店待付金额');
    const discrepancyOrders=effectiveOrders.filter(o=>Boolean(o.discrepancy));
    const discrepancyFen=safeSum(discrepancyOrders.map(o=>o.discrepancy.amountFen),'门店差异总额');
    const pendingDiscrepancyOrders=discrepancyOrders.filter(o=>o.discrepancy.status==='pending');
    const pendingDiscrepancyFen=safeSum(pendingDiscrepancyOrders.map(o=>o.discrepancy.amountFen),'门店待处理差异金额');
    const reshippedDiscrepancyFen=safeSum(
      discrepancyOrders.filter(o=>o.discrepancy.status==='reshipped').map(o=>o.discrepancy.amountFen),
      '门店已补发差异金额'
    );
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
      discrepancyFen,
      pendingDiscrepancyFen,
      offsetConfirmedFen,
      reshippedDiscrepancyFen,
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
    discrepancyFen:safeSum(rows.map(r=>r.discrepancyFen),'全门店差异总额'),
    pendingDiscrepancyFen:safeSum(rows.map(r=>r.pendingDiscrepancyFen),'全门店待处理差异'),
    offsetConfirmedFen:safeSum(rows.map(r=>r.offsetConfirmedFen),'全门店已确认冲销'),
    reshippedDiscrepancyFen:safeSum(rows.map(r=>r.reshippedDiscrepancyFen),'全门店已补发差异'),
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
export function placeSupplyOrder(s,storeId,input,now=new Date(),catalog=defaultCatalog){
  const o=hydrate(createProcurement(s,storeId,input,now,catalog),now,catalog);
  if(!o.events.length) event(o,'placed',now);
  return o;
}
export function supplyApproval(s,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,null,now,catalog);
  const action=input?.action;
  requireThat(action==='approve'||action==='reject','审批操作仅支持批准（approve）或驳回（reject）',400);
  requireThat(o.deliveryStatus!=='cancelled','已取消的采购单不能审批',409);
  if(action==='approve'){
    if(o.approvalStatus==='approved')return o;
    requireThat(o.approvalStatus==='pending','已驳回的采购单不能再批准，请门店重新提交采购单',409);
    const note=shortText(input.reason??input.note??'',120);
    o.approvalStatus='approved';
    o.approvalReason=note||null;
    o.approvedAt=now.toISOString();
    o.approvedBy=operator||'hq';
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
  o.rejectedBy=operator||'hq';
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
  const action=input?.action;
  requireThat(action==='offset_confirmed'||action==='reshipped','差异处理状态仅支持已确认冲销（offset_confirmed）或已补发（reshipped）',400);
  const rawNote=input?.note??'';
  requireThat(typeof rawNote==='string'&&rawNote.trim().length>0&&rawNote.trim().length<=120,'请填写差异处理说明（1–120 字）',400);
  const note=rawNote.trim();
  if(o.discrepancy.status!=='pending'){
    if(o.discrepancy.status===action && o.discrepancy.resolutionNote===note)return o;
    requireThat(false,'该差异单已处理闭环，不能重复处理或修改状态',409);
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
      status:'offset_confirmed',
      resolvedAt:at,
      resolvedBy:by,
      resolutionNote:note,
      refundFen,
    };
    o.issueResolution={status:'offset_confirmed',note,at,by,refundFen};
    event(o,'discrepancy_offset',now,null,note);
    return o;
  }
  o.discrepancy={
    ...o.discrepancy,
    status:'reshipped',
    resolvedAt:at,
    resolvedBy:by,
    resolutionNote:note,
    refundFen:0,
    reshippedAt:at,
  };
  o.issueResolution={status:'reshipped',note,at,by,refundFen:0};
  event(o,'discrepancy_reshipped',now,null,note);
  return o;
}
export function supplyDispatch(s,orderId,input,now=new Date(),catalog=defaultCatalog,operator=null){
  const o=order(s,orderId,null,now,catalog), {action,nodeId}=input;
  const note=shortText(input.note??'',120);
  if(action==='resolve_issue'){
    requireThat(o.issue && note,'需要有异常记录并填写处理说明',409);
    if(o.discrepancy){
      if(input.refundShortage===true || input.resolution==='offset_confirmed'){
        return supplyResolveDiscrepancy(s,orderId,{action:'offset_confirmed',note},now,catalog,operator);
      }
      if(input.resolution==='reshipped'){
        return supplyResolveDiscrepancy(s,orderId,{action:'reshipped',note},now,catalog,operator);
      }
    }
    if(o.issueResolution)return o;
    const settleShortage=input.refundShortage===true;
    let refundFen=0;
    if(settleShortage){
      requireThat((o.issue.type==='shortage'||o.issue.type==='damaged')&&o.receipt&&o.paymentStatus==='paid','只有已验收的采购短少或破损可按差额冲销',409);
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
    o.issueResolution={note,at:now.toISOString(),by:operator||'hq',refundFen};
    event(o,action,now,null,note);return o;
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
export function supplyReceipt(s,storeId,orderId,input,now=new Date(),catalog=defaultCatalog){
  const o=order(s,orderId,storeId,now,catalog), note=shortText(input.note??'',120);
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
    return {order:o,applied:false,accepted:[]};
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
      status:'pending',
      amountFen,
      items:diffItems,
      note:finalNote,
      createdAt:at,
      resolvedAt:null,
      resolvedBy:null,
      resolutionNote:null,
      refundFen:0,
      reshippedAt:null,
    };
    o.issue={type:issueType,note:finalNote,at};
    o.issueResolution=null;
  }
  event(o,o.deliveryStatus,now,o.nodes[2].id,note);
  return {order:o,applied:true,accepted:rows};
}
