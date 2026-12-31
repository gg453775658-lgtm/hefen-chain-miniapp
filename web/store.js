'use strict';
(function initStore(root) {
  const {
    fmt, E, O, rowsOf, uuid, cnTime, createApi, diagnoseAuthError, hasPermission, portalIdentity, scopedPortalApi, supplyActionAllowed, safeStorage, section,
    menuGrid, cartSection, addCartItem, syncProductCardPrice,
    orderCards, formatStockQty, inventoryView, supplyOrders
  } = root.HF;

  const screen = document.querySelector('#screen');
  const message = document.querySelector('#message');
  const sessionBar = document.querySelector('#session-bar');
  const storage = safeStorage('sessionStorage');
  const local = safeStorage('localStorage');
  const SESSION_KEY = 'hfStoreSession';

  let clientId = local.getItem('hfStoreClient');
  if (!clientId) {
    clientId = 'pos-' + uuid();
    local.setItem('hfStoreClient', clientId);
  }

  let session = null;
  try {
    const raw = storage.getItem(SESSION_KEY);
    if (raw) session = JSON.parse(raw);
  } catch { session = null; }

  let verified = false;
  let generation = 0;
  const can = permission => verified && hasPermission(session, permission);
  const demand = (...permissions) => {
    if (!permissions.every(can)) throw Object.assign(Error('当前操作权限不足'), { status: 403 });
  };

  let stores = [];
  let catalog = null;
  let cart = [];
  let diningType = 'pickup';
  let tableNo = '';
  let proc = {};
  let procProducts = [];
  let busy = false;
  let posOpen = false;
  const intents = Object.create(null);

  const names = id => (catalog?.stores || stores).find(x => x.id === id)?.name || id;

  // A journal belongs to a verified store-portal login, never to a browser token.
  const kinds = ['pos', 'purchase', 'supplyPay'];
  const kindName = {pos:'柜台收银',purchase:'采购申请',supplyPay:'采购模拟付款'};
  const needs = {pos:['orders:create','orders:read','orders:pay'],purchase:['procurement:create','procurement:read'],supplyPay:['procurement:read','procurement:pay']};
  const { validIntentId, durableIntentJournal, resultUnknown, intentStorageError } = root.HF;
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const nonempty = x => typeof x === 'string' && x.trim().length>0;
  const instant = x => nonempty(x) && Number.isFinite(Date.parse(x));
  const ints = x => Number.isSafeInteger(x) && x>=0;
  const labels = {pending_payment:'原单待模拟付款',paid:'已模拟付款',preparing:'制作中',ready:'待取餐',completed:'已完成',refunded:'已模拟退款',cancelled:'已取消',expired:'已过期'};
  let displayedPO = [];
  const localDraft={pos:null,purchase:null};
  function owner(me) {
    if (!me || me.authenticated!==true || me.role!=='store' || me.sessionType!=='staff' ||
        !nonempty(me.userId) || !nonempty(me.storeId) || !Array.isArray(me.roleScopes)) return null;
    const scopes=me.roleScopes;
    if (!scopes.length || !scopes.every(x=>x.scopeLevel==='store' && x.storeId===me.storeId &&
        nonempty(x.organizationId) && x.organizationId===scopes[0].organizationId)) return null;
    return ['store',scopes[0].organizationId,me.storeId,me.userId];
  }
  const reads={pos:['orders:read','orders:create'],purchase:['procurement:read'],supplyPay:['procurement:read']};
  async function live(api, kind, readOnly=false) {
    const required=readOnly?reads[kind]:needs[kind];
    demand(...required);
    const me=await api('/auth/me',undefined,v=>v.authenticated===true);
    const current=owner(me);
    if (!session?.fromStoreLogin || !current || !same(current,owner(session)) ||
        !required.every(p=>hasPermission(me,p))) throw Object.assign(Error('请用当前门店入口重新登录并核验权限。'),{status:403});
    return current;
  }
  function journal(scope,kind) {
    return durableIntentJournal('hf:store:intent:v1:'+encodeURIComponent(JSON.stringify([...scope,kind])));
  }
  function validItems(rows,pos) {
    return Array.isArray(rows) && rows.length>0 && (!pos || rows.length<=25) &&
      rows.every(x=>x && nonempty(x.productId) && Number.isSafeInteger(x.qty) && x.qty>0 && x.qty<=(pos?20:99) &&
        (!pos || (nonempty(x.sizeId) && Array.isArray(x.toppingIds) && x.toppingIds.every(nonempty) && new Set(x.toppingIds).size===x.toppingIds.length)));
  }
  function active(scope,kind) {
    const rows=journal(scope,kind).read();
    for (const r of rows) {
      if (!same(r.owner,scope)||r.kind!==kind||!['pending','closed'].includes(r.phase)) throw intentStorageError();
      if (r.phase==='closed') continue;
      const p=r.payload;
      if (!p || p.storeId!==scope[2] || !validIntentId(p.requestId) || !validItems(p.items,kind==='pos') ||
          !Array.isArray(r.units) || r.units.length!==p.items.length || !r.units.every(ints) ||
          r.units.reduce((sum,u,k)=>sum+u*p.items[k].qty,0)!==r.totalFen || !ints(r.totalFen) || !r.totalFen || (r.orderId!==null&&!validIntentId(r.orderId)) ||
          (kind!=='supplyPay' && p.requestId!==r.id) ||
          (kind==='pos' && (p.channel!=='pos'||!validIntentId(p.clientId)||typeof p.note!=='string'||
            !['pickup','dine_in'].includes(p.diningType)||(p.diningType==='dine_in'&&!nonempty(p.tableNo)))) ||
          (kind==='supplyPay' && (!validIntentId(r.orderId)||!['wallet','qr_intent','qr_confirm'].includes(r.method)||
            !nonempty(r.creator)||(r.method==='qr_confirm'&&!validIntentId(r.qr))))) throw intentStorageError();
    }
    return rows.filter(r=>r.phase==='pending');
  }
  // This page keeps its original snapshot until *it* detaches or a confirmed outcome arrives.
  // Cross-tab tombstones convey a verified result, never permission to repeat a stale form.
  function syncBound(check,scope,kind) {
    check();const own=localDraft[kind];if(!own)return 'free';
    if(!same(scope,own.owner))return 'unknown';
    const rec=journal(scope,kind).read().find(x=>x.id===own.id);
    if(!rec || !same(rec.owner,scope) || rec.kind!==kind)return 'unknown';
    if(rec.phase==='closed' && rec.outcome==='confirmed')return releaseDraft({check},own)?'confirmed':'mixed';
    if(rec.phase==='closed' && rec.outcome==='rejected'){localDraft[kind]=null;return 'rejected';}
    return rec.phase==='pending'?'pending':'unknown';
  }
  function locked(kind) {
    const scope=owner(session);
    if (!scope || !session.fromStoreLogin) return false;
    if(localDraft[kind])return true;
    try { return active(scope,kind).some(x=>x.detached!==true); } catch { return true; }
  }
  async function begin(check,scope,kind,payload,totalFen,extra={}) {
    // Serialize allocation in supporting browsers; the operation's own key remains
    // the stable server idempotency identity on reload and explicit retry.
    const make=async()=>{
    check(); // the lock may have waited across logout and re-login as the very same user
    if (!verified || !same(scope,owner(session))) throw resultUnknown();
    if (!validItems(payload.items,kind==='pos') || !Array.isArray(extra.units) ||
        !extra.units.every(ints) || !ints(totalFen) || totalFen===0 || totalFen>1_000_000_000 ||
        !validIntentId(payload.requestId) || (kind==='pos'&&!validIntentId(payload.clientId))) throw intentStorageError();
    if(localDraft[kind]) {
      const state=syncBound(check,scope,kind);
      throw Error(state==='mixed'?'原单已确认，但本页编辑与原草稿不一致，请明确另开空白草稿。':state==='confirmed'?'另一标签已确认原单，本次没有重提。':state==='rejected'?'原请求明确拒绝，请复核原草稿后再提交。':'本页仍绑定待核原请求，不能重复提交。');
    }
    if (active(scope,kind).some(x=>kind==='supplyPay'?x.orderId===extra.orderId:!x.detached)) throw Error('已有同类原请求待核，本次未提交。请从待核对区处理。');
    const r={v:1,id:kind==='supplyPay'?uuid():payload.requestId,kind,owner:scope,payload,totalFen,orderId:null,phase:'pending',...extra};
    check();
    journal(scope,kind).save(r);
    current(r);
    if(kind!=='supplyPay')localDraft[kind]=r;
    return r;
    };
    return root.navigator?.locks?.request ? root.navigator.locks.request(
      'hf-store-intent:'+JSON.stringify([...scope,kind]),make) : make();
  }
  function current(r) {
    if (!same(owner(session),r.owner) || !verified) throw resultUnknown();
    const v=active(r.owner,r.kind).find(x=>x.id===r.id);
    if (!same(v,r)) throw Error('原意图已变化，请刷新核对。');
    return v;
  }
  function save(api,r,changes) {
    api.check();
    current(r);
    return journal(r.owner,r.kind).save({...r,...changes},r);
  }
  function close(api,r,outcome) {
    api.check();
    current(r);
    journal(r.owner,r.kind).save({v:1,id:r.id,kind:r.kind,owner:r.owner,phase:'closed',outcome},r);
  }
  function itemSig(i,pos) { return pos?[i.productId,i.sizeId,i.toppingIds,i.qty]:[i.productId,i.qty]; }
  function matching(o,r,read=false) {
    const p=r.payload, pos=r.kind==='pos';
    if (!o || !validIntentId(o.id) || !nonempty(o.number) || !instant(o.createdAt) ||
        o.storeId!==r.owner[2] || o.requestId!==p.requestId || (r.orderId && o.id!==r.orderId) ||
        o.totalFen!==r.totalFen || !validItems(o.items,pos) ||
        !same(o.items.map(i=>itemSig(i,pos)),p.items.map(i=>itemSig(i,pos))) ||
        !o.items.every((i,k)=>ints(i.unitFen) && ints(i.totalFen) && i.unitFen*i.qty===i.totalFen &&
          i.unitFen===r.units[k]) || o.items.reduce((s,i)=>s+i.totalFen,0)!==o.totalFen) return false;
    if (!pos) return o.createdByUserId===(r.kind==='purchase'?r.owner[3]:r.creator);
    return (read ? o.simulated===true && o.createdByUserId===r.owner[3] :
      (!o.createdByUserId || o.createdByUserId===r.owner[3])) &&
      !o.customerUserId && !o.demoAnonymous && o.clientId===p.clientId && o.channel==='pos' &&
      o.diningType===p.diningType && (o.tableNo??null)===(p.tableNo??null) && o.note===p.note &&
      Object.hasOwn(labels,o.status) && nonempty(o.pickupNo) &&
      (['paid','preparing','ready','completed','refunded'].includes(o.status)?instant(o.paidAt):o.paidAt==null) &&
      (o.status==='refunded'?instant(o.refundedAt):o.refundedAt==null);
  }
  const purchaseView=api=>api('/procurement',undefined,v=>Array.isArray(v.orders));
  async function probe(api,r) {
    await live(api,r.kind,true); current(r);
    if (r.kind==='pos') {
      const p=r.payload;
      const q=['storeId','clientId','requestId'].map(k=>k+'='+encodeURIComponent(p[k])).join('&');
      const v=await api('/store/pos-intent?'+q,undefined,x=>x && (['absent','unconfirmed'].includes(x.status)?Object.keys(x).length===1:x.status==='found' && !!x.order));
      if (v.status==='found' && matching(v.order,r,true)) return {state:v.order.status==='pending_payment'?'pay':'done',order:v.order,label:labels[v.order.status]};
      return {state:v.status==='absent'&&!r.orderId?'absent':'unknown'};
    }
    const snapshot=await purchaseView(api),all=snapshot.orders;
    const list=all.filter(x=>x.storeId===r.owner[2] && x.requestId===r.payload.requestId);
    if (!list.length && !r.orderId) return {state:'absent'};
    if(list.length!==1 || !matching(list[0],r) || all.filter(x=>x.id===list[0].id).length!==1) return {state:'unknown'};
    const o=list[0];
    if (r.kind==='purchase') {
      if (!['pending','approved','rejected'].includes(o.approvalStatus)) return {state:'unknown'};
      return {state:'done',order:o,label:'采购单已存在'};
    }
    return supplyEvidence(snapshot,o,r);
  }
  function supplyEvidence(snapshot,o,r) {
    const w=snapshot.wallet;
    if(!w || !ints(w.balanceFen) || !Array.isArray(w.entries) || w.truncated===true || w.complete===false ||
       !w.entries.every(e=>e && nonempty(e.id) && nonempty(e.orderId) && instant(e.at) && Number.isSafeInteger(e.amountFen) &&
         ((e.kind==='debit'&&e.amountFen<0)||(e.kind==='refund'&&e.amountFen>0))) ||
       new Set(w.entries.map(e=>e.id)).size!==w.entries.length || o.approvalStatus!=='approved') return {state:'unknown'};
    const moves=w.entries.filter(e=>e.orderId===o.id);
    if(o.paymentStatus==='paid' && instant(o.paidAt) && validIntentId(o.purchasePaymentId) &&
       ['qr','wallet'].includes(o.paymentMethod) && (o.paymentMethod!=='qr'||validIntentId(o.paymentIntentId))) {
      if(o.paymentMethod==='wallet' ? !(moves.length===1 && moves[0].kind==='debit' && moves[0].amountFen===-r.totalFen && Date.parse(moves[0].at)===Date.parse(o.paidAt)) : moves.length!==0)
        return {state:'unknown'};
      return {state:'done',order:o,label:'原采购单已模拟付款（以单据为准，不认定付款操作人）'};
    }
    // A debit or refund beside an "unpaid" PO is a contradiction, not authority to pay again.
    if(o.paymentStatus!=='unpaid'||o.deliveryStatus!=='await_pay'||o.paidAt||o.purchasePaymentId||o.paymentMethod||moves.length ||
       (o.paymentIntentId!=null&&!validIntentId(o.paymentIntentId)))return {state:'unknown'};
    if(r.method==='qr_intent' && validIntentId(o.paymentIntentId))return {state:'done',order:o,label:'原单已有扫码凭证，尚未付款'};
    if(r.method==='qr_confirm' && o.paymentIntentId!==r.qr)return {state:'unknown'};
    return {state:'supply',order:o,balanceFen:w.balanceFen};
  }
  async function safeSend(api,r,url,body,validate) {
    await live(api,r.kind);
    current(r); // after fresh authority; also detects a different tab's acknowledgement
    return api(url,body,validate);
  }
  // Durable journals are shared across tabs; a tab's live shopping bag is not.
  // Only the creator page can clear its own unchanged draft, never another tab
  // or a fresh login (including a later login by exactly the same employee).
  function releaseDraft(api,r,explicitEmpty=false) {
    api.check();
    if(r.kind==='supplyPay' || localDraft[r.kind]?.id!==r.id) return false;
    const own=localDraft[r.kind];
    const pos=r.kind==='pos';
    const items=pos?cart:Object.entries(proc).filter(([,qty])=>qty>0).map(([productId,qty])=>({productId,qty}));
    if(!explicitEmpty && (own.requiresEmpty || !same(items.map(i=>itemSig(i,pos)),r.payload.items.map(i=>itemSig(i,pos))))) {
      // Keep the original binding even when a known working copy is unexpectedly
      // different. A future render must not silently reinterpret the mixed draft as new.
      localDraft[r.kind]={...own,requiresEmpty:true};return false;
    }
    localDraft[r.kind]=null;
    if(pos){cart=[];tableNo='';}else proc={};
    return true;
  }
  function finish(api,r,label) {
    api.check();
    close(api,r,'confirmed');
    releaseDraft(api,r);
    return label;
  }
  async function sendCreate(api,r,retry=false) {
    const pos=r.kind==='pos';
    let o;
    try {
      o=await safeSend(api,r,pos?'/orders':'/procurement',r.payload,v=>matching(v,r));
    } catch(e) {
      // Only the original, non-replayed, definitively rejected creation is editable.
      if(!retry && e.status===409 && ['STORE_CLOSED','PRODUCT_SOLD_OUT','INSUFFICIENT_STOCK'].includes(e.code)) close(api,r,'rejected');
      throw e;
    }
    r=save(api,r,{orderId:o.id});
    const found=await probe(api,r);
    if (found.state==='done') return finish(api,r,'已核对原单 '+found.order.number+'：'+found.label+'。');
    if (pos && found.state==='pay' && !retry) return sendPosPay(api,r);
    if (pos && found.state==='pay') return '原收银单已创建，尚未模拟付款。请明确确认原单付款。';
    throw resultUnknown();
  }
  async function sendPosPay(api,r) {
    await safeSend(api,r,'/orders/'+encodeURIComponent(r.orderId)+'/pay',{},v=>matching(v,r)&&['paid','preparing','ready','completed'].includes(v.status));
    const proof=await probe(api,r);
    if (proof.state!=='done' || !['paid','preparing','ready','completed'].includes(proof.order.status)) throw resultUnknown();
    return finish(api,r,'线下模拟收银已完成（非真实收款），取餐号 '+proof.order.pickupNo+'，订单号 '+proof.order.number+'。');
  }
  async function sendSupplyPay(api,r,first=false) {
    const before=await probe(api,r);
    if(before.state==='done')return finish(api,r,before.label+'；未发起新采购操作。');
    if(before.state!=='supply')throw resultUnknown();
    if(r.method==='wallet' && before.balanceFen<r.totalFen) {
      if(first)close(api,r,'rejected');
      throw Error(first?'已核实原单未付且余额不足，未发起采购模拟扣款。可明确选择模拟扫码。':'余额不足，原先提交结果仍待核；未重试扣款。');
    }
    const body={action:r.method,...(r.method==='qr_confirm'?{intentId:r.qr}:{})};
    try {
      await safeSend(api,r,'/supply/orders/'+encodeURIComponent(r.orderId)+'/pay',body,v=>
      matching(v,r) && (r.method==='qr_intent'? validIntentId(v.paymentIntentId)&&v.paymentStatus==='unpaid' :
        v.paymentStatus==='paid' && instant(v.paidAt) && validIntentId(v.purchasePaymentId) &&
        v.paymentMethod===(r.method==='wallet'?'wallet':'qr') && (r.method!=='qr_confirm'||v.paymentIntentId===r.qr)));
    } catch(e) {
      // The two existing engines use this precise 409 for a rejected wallet debit.
      // Duplicate/unknown responses must never authorize a different tender.
      if(first && r.method==='wallet' && e.status===409 && e.message==='采购余额不足，请使用模拟扫码') {
        const proof=await probe(api,r);
        if(proof.state==='supply' && ints(proof.balanceFen) && proof.balanceFen<r.totalFen) {
          close(api,r,'rejected');throw Error('原采购单未付款，余额不足。可由本人明确选择模拟扫码。');
        }
      }
      throw e;
    }
    const proof=await probe(api,r);
    if (proof.state!=='done') throw resultUnknown();
    return finish(api,r,proof.label+'（非真实收款）。');
  }
  async function recover(api,r,action) {
    if(action==='separate' && r.kind!=='supplyPay' && (!r.detached || localDraft[r.kind]?.id===r.id)) {
      if (!confirm('另开一笔是新业务，不是重试；本页绑定的原草稿将清空，原请求保留待核。继续？')) return '未另开。';
      if(!r.detached)save(api,r,{detached:true});
      releaseDraft(api,r,true);
      return '原请求保留待核，当前草稿可独立编辑；未提交、未模拟付款。';
    }
    const proof=await probe(api,r);current(r);
    if (proof.state==='done') return finish(api,r,proof.label+' · '+proof.order.number+'；未自动重试或付款。');
    if (proof.state==='pay' && !r.orderId) r=save(api,r,{orderId:proof.order.id});
    if (action==='check') return '已只读核对；'+(proof.state==='pay'?'原单待模拟付款。':proof.state==='absent'?'当前未查到原单，不代表之前提交失败。':'尚未确认完成。');
    if(action==='retry' && proof.state==='absent' && r.kind!=='supplyPay') return sendCreate(api,r,true);
    if(action==='pay' && proof.state==='pay') return sendPosPay(api,r);
    if(action==='retry' && proof.state==='supply') return sendSupplyPay(api,r);
    throw Error('当前证据不足或原单状态已变化。本次没有提交。');
  }
  async function recoveryView(api) {
    const scope=owner(session); if(!scope||!session.fromStoreLogin)return '';
    const html=[];
    for(const kind of kinds.filter(k=>reads[k].every(can))) {
      let records;
      try { records=active(scope,kind); } catch { html.push('<p>本机原意图记录无法读取，此类提交已暂停。</p>');continue; }
      if(localDraft[kind] && !records.some(r=>r.id===localDraft[kind].id)) {
        const own=localDraft[kind];
        if(own.requiresEmpty)html.push('<article class="card stack"><p>原单已确认，但本页草稿不一致，已锁定，不会重复提交。</p><small>原编号 '+E(own.id)+'</small>'+
          '<button type="button" class="ghost" data-fresh-draft="'+E(own.id)+'" data-kind="'+kind+'">明确另开空白草稿</button></article>');
        else html.push('<p>本页原请求缺少可核验终态，已锁定草稿，请按原编号人工核对：'+E(own.id)+'</p>');
      }
      for(let r of records) {
        let evidence={state:'unknown'};
        try { evidence=await probe(api,r); } catch(e) { if(e.code==='PORTAL_SCOPE_CHANGED'||e.status===401||e.status===403)throw e; }
        const btn=(action,label)=>'<button type="button" class="ghost" data-recover="'+action+'" data-kind="'+kind+'" data-record="'+E(r.id)+'">'+label+'</button>';
        html.push('<article class="card stack"><b>'+kindName[kind]+' · 原请求</b><p>'+E(r.payload.items.map((i,k)=>(nonempty(r.display?.[k])?r.display[k]:i.productId+(i.sizeId?' / '+i.sizeId:''))+' × '+i.qty+'（单价 '+fmt(r.units[k])+'）').join('、'))+' · '+fmt(r.totalFen)+'</p>'+(kind==='pos'?'<p>'+E((r.payload.diningType==='pickup'?'自提':'堂食 '+r.payload.tableNo)+(r.payload.note?' · '+r.payload.note:''))+'</p>':'')+'<small>请求编号 '+E(r.id)+'</small><p>'+
          E(evidence.label || ({absent:'当前未查到，不代表失败',pay:'原单待模拟付款',supply:'原单未付款，需人工决定',unknown:'结果待核，请勿重下'}[evidence.state]))+'</p>'+
          btn('check',evidence.state==='done'?'确认原结果并结束本次':'只读核对原单')+
          (needs[kind].every(can)&&evidence.state==='absent'?btn('retry','以原编号重试提交（不自动付款）'):'')+
          (needs[kind].every(can)&&evidence.state==='pay'?btn('pay','确认原单模拟收银'):'')+
          (needs[kind].every(can)&&evidence.state==='supply'?btn('retry','确认重试原采购操作'):'')+
          (needs[kind].every(can)&&kind!=='supplyPay'&&(!r.detached||localDraft[kind]?.id===r.id)?btn('separate','另开一笔（保留原请求）'):'')+'</article>');
      }
    }
    return html.length?section('待核对的本店操作',html.join('')):'';
  }


  function saveSession(next) {
    session = next;
    if (next) storage.setItem(SESSION_KEY, JSON.stringify(next));
    else storage.removeItem(SESSION_KEY);
  }

  function clearSensitiveData() {
    saveSession(null);
    verified = false;
    resetWorkspace();
  }

  function resetWorkspace() {
    localDraft.pos=null;localDraft.purchase=null;
    catalog = null;
    cart = [];
    diningType = 'pickup';
    tableNo = '';
    proc = {};
    procProducts = [];
    displayedPO = [];
    posOpen = false;
    for (const k of Object.keys(intents)) delete intents[k];
    if (screen) screen.innerHTML = '';
    renderSessionBar();
  }

  function renderSessionBar() {
    if (!sessionBar) return;
    if (!session) {
      sessionBar.innerHTML = '<span class="small">请先登录门店账号</span>';
      return;
    }
    if (!verified) {
      sessionBar.innerHTML = '<span class="small" role="status">正在核验权限</span>'
        + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
      return;
    }
    sessionBar.innerHTML = '<span class="pill">' + E(session.storeName || names(session.storeId)) + '</span>'
      + '<span class="small">操作员：' + E(session.username) + '</span>'
      + '<button type="button" class="ghost" id="logout-btn">退出登录</button>';
  }

  function showVerification() {
    if (session?.token && !verified) {
      renderSessionBar();
      screen.innerHTML = '<div class="auth-wrap"><div class="card auth-card stack" role="status">正在核验权限，请稍候。</div></div>';
    }
  }

  function loginView() {
    return '<div class="auth-wrap">'
      + '<form id="store-login" class="card auth-card stack field-full">'
      + '<div>'
      + '<h1>门店工作台登录</h1>'
      + '<p class="soft">登录会话与所选门店绑定，仅可查看和操作本店订单、后厨与采购。</p>'
      + '</div>'
      + '<label>所属门店'
      + '<select name="storeId" required>'
      + stores.map(s => '<option value="' + O(s, 'id') + '">' + O(s, 'name') + ' · ' + O(s, 'address') + '</option>').join('')
      + '</select>'
      + '</label>'
      + '<label>门店账号<input name="username" required autocomplete="username" placeholder="请输入门店账号"></label>'
      + '<label>登录密码<input name="password" type="password" required autocomplete="current-password" placeholder="请输入登录密码"></label>'
      + '<div class="info-box small">每家门店须使用独立账号凭证（如 <code>STORE_LONGXU_USER</code> / <code>STORE_LONGXU_PASS</code>、<code>STORE_WANXIU_USER</code> / <code>STORE_WANXIU_PASS</code> 或 <code>STORE_ACCOUNTS</code>）；<code>DEMO_MODE=1</code> 仅开启模拟业务；演示登录仍需显式配置 <code>DEMO_STORE_&lt;门店ID&gt;_USER / DEMO_STORE_&lt;门店ID&gt;_PASS</code>，缺少凭证不启用登录。详见项目 README。</div>'
      + '<button type="submit" class="primary">登录门店工作台</button>'
      + '</form>'
      + '</div>';
  }

  function walletView(w) {
    const amount = typeof w === 'number' ? w : (w?.balanceFen ?? w?.availableFen);
    if (amount == null) return '';
    return '<div class="wallet-card">'
      + '<div class="row-between">'
      + '<span class="sim-tag">模拟/演示</span>'
      + '<span class="pill">人民币 RMB</span>'
      + '</div>'
      + '<div class="small" style="margin-top:8px;color:var(--ink)">门店采购模拟余额（人民币 RMB）</div>'
      + '<div class="wallet-amount">' + fmt(amount) + '</div>'
      + '<p class="small" style="color:var(--ink)">支持模拟余额/模拟扫码付款（非真实收款），与顾客收银及 T+1 演示流水独立。</p>'
      + (w?.entries?.length
        ? '<details class="order-detail"><summary>最近模拟余额变动（人民币 RMB · ' + w.entries.length + ' 条）</summary>'
          + w.entries.slice(-5).reverse().map(x => '<p class="small">'
            + E(cnTime(x.at)) + ' · ' + E(x.kind === 'refund' ? '采购模拟退款' : '采购模拟扣款') + ' · ' + fmt(x.amountFen) + '</p>').join('')
          + '</details>'
        : '')
      + '</div>';
  }

  function quoteView(q) {
    if (!q) return '';
    return '<div class="card">'
      + '<span class="pill">工厂直配排班</span>'
      + '<h3 style="margin-top:8px">预计到店：' + E(q.deliveryDate || '—') + '</h3>'
      + '<p class="soft">'
      + (q.plannedStart && q.plannedEnd ? E(cnTime(q.plannedStart) + ' 至 ' + cnTime(q.plannedEnd)) : '按付款时间锁定窗口')
      + '</p>'
      + '<p class="small">北京时间 · ' + E(q.cutoff || '16:00') + ' 截单</p>'
      + '<p class="small" style="margin-top:6px">配送路线：' + rowsOf(q.nodes).map(n => O(n, 'name')).join(' → ') + '</p>'
      + '</div>';
  }

  function calcProcTotals() {
    let count = 0;
    let totalFen = 0;
    for (const x of procProducts) {
      const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
      count += qty;
      totalFen += qty * x.priceFen;
    }
    return { count, totalFen };
  }

  function storePayablesCard(ap) {
    if (!ap) return '';
    return '<div class="card stack" data-store-ap="1">'
      + '<div class="row-between"><b>本店采购应付概览（人民币 RMB）</b><span class="sim-tag">模拟/演示 · 仅限本店</span></div>'
      + '<div class="grid-4">'
      + '<div><span class="small">已批准采购总额</span><div class="kpi-value price">' + fmt(ap.totalPurchaseFen || 0) + '</div></div>'
      + '<div><span class="small">已付（净）</span><div class="kpi-value">' + fmt(ap.paidFen || 0) + '</div></div>'
      + '<div><span class="small">待付</span><div class="kpi-value price">' + fmt(ap.unpaidFen || 0) + '</div></div>'
      + '<div><span class="small">签收差异金额</span><div class="kpi-value">' + fmt(ap.discrepancyFen || 0) + '</div></div>'
      + '</div>'
      + '<p class="small">仅计入总部已批准且未取消的采购单；待总部审批 ' + E(ap.pendingApprovalCount || 0) + ' 单（' + fmt(ap.pendingApprovalFen || 0) + '）暂不计入应付。</p>'
      + '</div>';
  }

  function procurement(p) {
    procProducts = rowsOf(p.products);
    const { count, totalFen } = calcProcTotals();
    return '<div class="stack">'
      + '<div class="grid">' + walletView(p.wallet) + quoteView(p.quote) + '</div>'
      + storePayablesCard(p.accountsPayable)
      + inventoryView(p.inventory, names)
      + (can('procurement:create') && !locked('purchase') ? '<form id="purchase" class="stack">'
      + '<div class="grid">'
      + procProducts.map(x => {
        const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
        return '<div class="card stack">'
          + '<div>'
          + '<h3>' + O(x, 'name') + '</h3>'
          + '<p class="soft">' + O(x, 'description') + '</p>'
          + '<p class="price">' + fmt(x.priceFen) + ' <span class="small">/ ' + O(x, 'unit') + '</span></p>'
          + '</div>'
          + '<div class="row-between">'
          + '<div class="qty-box">'
          + '<button type="button" class="step-btn ghost" data-proc-step="-1" data-proc-id="' + O(x, 'id') + '" aria-label="减少采购数量">−</button>'
          + '<input class="count" type="number" min="0" max="99" step="1" inputmode="numeric" aria-label="' + O(x, 'name') + ' 采购数量" data-proc="' + O(x, 'id') + '" value="' + qty + '">'
          + '<button type="button" class="step-btn ghost" data-proc-step="1" data-proc-id="' + O(x, 'id') + '" aria-label="增加采购数量">+</button>'
          + '</div>'
          + '<span class="small">小计 <b class="num" data-proc-sub="' + O(x, 'id') + '">' + fmt(qty * x.priceFen) + '</b></span>'
          + '</div>'
          + '<small class="small">起订 ' + O(x, 'minimum') + ' ' + O(x, 'unit') + ' · 默认数量 0</small>'
          + '</div>';
      }).join('')
      + '</div>'
      + '<div class="proc-summary">'
      + '<div>'
      + '<div>已选采购数量：<b class="num" data-proc-count>' + count + '</b> 件 · 本次采购合计（人民币 RMB）：<b class="price" data-proc-total>' + fmt(totalFen) + '</b></div>'
      + '<div class="small" style="margin-top:4px">提交后须经总部审批通过，方可进行模拟余额或模拟扫码付款（非真实收款）。</div>'
      + '</div>'
      + '<button type="submit" class="primary" data-proc-submit>提交门店采购单 · ' + fmt(totalFen) + '</button>'
      + '</div>'
      + '</form>' : '')
      + '<div class="section-head pad"><h3>本店采购记录</h3><span class="soft">实时展示总部审批状态、驳回原因、差异处理进度与配送 5 节点 · 人民币 RMB</span></div>'
      + supplyOrders(p.orders, 'store', names, intents, can)
      + '</div>';
  }

  function syncEditorState() {
    const freeze=busy||locked('purchase');
    document.querySelectorAll('#purchase input[data-proc],#purchase button[data-proc-step],#purchase button[data-proc-submit]').forEach(el=>{
      if(freeze && !el.disabled){el.disabled=true;el.dataset.intentFrozen='1';}
      else if(!freeze && el.dataset.intentFrozen==='1'){el.disabled=false;delete el.dataset.intentFrozen;}
      if(freeze && el.dataset.proc)el.value=String(proc[el.dataset.proc]||0);
    });
  }
  function refuseProcEdit(input) {
    if(!busy && !locked('purchase'))return false;
    if(input?.dataset?.proc)input.value=String(proc[input.dataset.proc]||0);
    syncEditorState();return true;
  }
  function syncProcurementSummary() {
    const { count, totalFen } = calcProcTotals();
    document.querySelectorAll('[data-proc-count]').forEach(el => { el.textContent = String(count); });
    document.querySelectorAll('[data-proc-total]').forEach(el => { el.textContent = fmt(totalFen); });
    document.querySelectorAll('[data-proc-submit]').forEach(el => { el.textContent = '提交门店采购单 · ' + fmt(totalFen); });
    for (const x of procProducts) {
      const qty = Math.max(0, Math.min(99, Math.floor(Number(proc[x.id] || 0))));
      document.querySelectorAll('[data-proc-sub="' + x.id + '"]').forEach(el => { el.textContent = fmt(qty * x.priceFen); });
    }
  }

  function batchPanel(inv) {
    const batches = rowsOf(inv?.batches);
    const alerts = Array.isArray(inv?.expiringBatches)
      ? inv.expiringBatches
      : batches.filter(b => b.expiringSoon || b.expired);
    if (!batches.length && !alerts.length) {
      return '<div class="card"><span class="soft">暂无入库批次记录（模拟）。采购签收后自动生成批次号、生产日期与保质期（仅记录入库批次，暂不追踪批次消耗剩余量）。</span></div>';
    }
    const renderBatchRow = b => '<div class="card row-between"><div><b>' + E(b.name) + '</b> <span class="small">批次 ' + E(b.batchNo)
      + ' · 入库记录 ' + E(b.receivedQty ?? b.qty) + ' ' + E(b.unit || '')
      + ' · 生产 ' + E(b.productionDate) + ' · 保质期 ' + E(b.shelfLifeDays) + '天 · 到期 ' + E(b.expiryDate) + '（模拟）</span></div>'
      + '<span class="pill ' + (b.expired ? 'pill-accent' : b.expiringSoon ? 'pill-warn' : 'pill-open') + '">'
      + (b.expired ? '已过期' : b.expiringSoon ? '临期 ' + E(b.daysLeft) + '天' : '距到期 ' + E(b.daysLeft) + '天')
      + '</span></div>';
    return '<div class="stack" data-store-batches="1">'
      + '<div class="info-box small">以下为本店采购签收的<b>入库批次记录</b>（模拟，按北京时间计算）。预警基于全部有效入库批次统计，不受最近 50 条列表截断影响；所列数量为历史入库量，不代表批次实际剩余库存。</div>'
      + (alerts.length
        ? '<div class="low-stock-alert stack" data-store-expiring-alerts="1" role="alert">'
          + '<div class="row-between"><strong>临期/过期入库批次记录提醒 ' + E(alerts.length) + ' 批</strong><span class="pill pill-accent">基于全部入库批次</span></div>'
          + alerts.map(renderBatchRow).join('')
          + '</div>'
        : '')
      + (batches.length
        ? '<div class="small">最近入库批次记录（最多展示最近 50 条）</div>' + batches.map(renderBatchRow).join('')
        : '')
      + '</div>';
  }
  function lowStockPanel(inv) {
    const items = rowsOf(inv?.lowStockItems);
    if (!items.length) {
      return '<div class="card" data-store-low-stock="0">'
        + '<span class="pill pill-open">库存正常</span> '
        + '<span class="soft">本店鲜切河粉与配菜原料库存均高于安全阈值，暂无低库存提醒。</span>'
        + '</div>';
    }
    return '<div class="low-stock-alert stack" data-store-low-stock="1" role="alert">'
      + '<div class="row-between">'
      + '<strong>本店共有 ' + E(items.length) + ' 项低库存预警（已低于或等于安全库存阈值）</strong>'
      + '<span class="pill pill-accent">配菜不足时自动售罄联动</span>'
      + '</div>'
      + '<div class="grid">'
      + items.map(item => '<div class="card card-low-stock row-between">'
        + '<div>'
        + '<b>' + E(item.name) + '</b>'
        + '<div class="small" style="margin-top:4px">当前可用：<b>' + formatStockQty(item.availableQty, item.unit, item.itemType) + '</b>'
        + (item.heldQty > 0 ? ' · 待付款占用 ' + formatStockQty(item.heldQty, item.unit, item.itemType) : '')
        + ' · 安全阈值 ' + formatStockQty(item.lowStockThreshold, item.unit, item.itemType) + '</div>'
        + '</div>'
        + '<span class="pill ' + (item.soldOut ? 'pill-accent' : 'pill-warn') + '">' + (item.soldOut ? '已售罄' : '低库存提醒') + '</span>'
        + '</div>').join('')
      + '</div>'
      + '</div>';
  }

  function storeOpsPanel(cat) {
    const isOpen = cat?.isOpen !== false;
    const items = rowsOf(cat?.products);
    return '<div class="stack">'
      + '<div class="card row-between ops-bar">'
      + '<div class="stack" style="gap:4px">'
      + '<div class="row">'
      + '<strong>门店营业状态</strong>'
      + (isOpen ? '<span class="pill pill-open">营业中</span>' : '<span class="pill pill-accent">已打烊</span>')
      + '</div>'
      + '<span class="small">打烊后顾客端显示已打烊并由服务端强制拦截下单；仅当前已登录本店账号可切换。</span>'
      + '</div>'
      + (can('store:status') ? '<button type="button" class="' + (isOpen ? 'danger' : 'primary') + '" data-store-open="' + (isOpen ? 'false' : 'true') + '">'
      + (isOpen ? '暂停营业（打烊）' : '恢复营业')
      + '</button>' : '')
      + '</div>'
      + '<div class="grid">'
      + items.map(p => {
        const manual = Boolean(p.manualSoldOut);
        const stockEmpty = !manual && p.available === false;
        const soldOutToppings = rowsOf(p.toppings).filter(t => t.available === false).map(t => t.name);
        return '<div class="card row-between ops-product-row">'
          + '<div>'
          + '<b>' + O(p, 'name') + '</b>'
          + '<div class="row" style="margin-top:4px">'
          + '<span class="small">' + fmt(p.priceFen) + '</span>'
          + (manual
            ? '<span class="pill pill-accent">手动售罄</span>'
            : (p.ingredientSoldOut
              ? '<span class="pill pill-accent">配菜/原料不足</span>'
              : (stockEmpty ? '<span class="pill">原料不足</span>' : '<span class="pill pill-open">在售</span>')))
          + (soldOutToppings.length ? '<span class="small">售罄配菜：' + E(soldOutToppings.join('、')) + '</span>' : '')
          + '</div>'
          + '</div>'
          + (can('store:soldout') ? '<button type="button" class="' + (manual ? 'primary' : 'danger') + '" data-soldout-product="' + O(p, 'id') + '" data-soldout-next="' + (manual ? 'false' : 'true') + '">'
          + (manual ? '恢复售卖' : '标记售罄')
          + '</button>' : '')
          + '</div>';
      }).join('')
      + '</div>'
      + '</div>';
  }

  function temporarilyHidden() {
    verified=false;renderSessionBar();
    screen.innerHTML='<div class="card" role="status">网络未能核验身份或门店业务，未发起新提交，原意图保留。<button id="verify-retry" type="button">重新核验</button></div>';
  }
  async function render(api, check) {
    if (session && !session.token) clearSensitiveData();
    showVerification();
    if (!stores.length) {
      let s;
      try{s=await api('/stores',undefined,v=>Array.isArray(v.stores));}catch(e){check();temporarilyHidden();return;}
      stores = rowsOf(s.stores);
    }
    if (session?.token) {
      try {
        const me = await api('/auth/me',undefined,v=>typeof v.authenticated==='boolean');
        check();
        if (me.authenticated !== true || me.role !== 'store' || !me.storeId || !Array.isArray(me.permissions)) {
          clearSensitiveData();
        } else {
          if (portalIdentity(session) !== portalIdentity(me)) resetWorkspace();
          session = { ...me, token: session.token, fromStoreLogin: session.fromStoreLogin===true };
          verified = true;
          storage.setItem(SESSION_KEY, JSON.stringify(session));
        }
      } catch(e) {
        check();
        if(e.status!==401 && e.status!==403) {
          temporarilyHidden();
          return;
        }
        clearSensitiveData();
      }
    }
    renderSessionBar();
    if (!session) {
      screen.innerHTML = loginView();
      return;
    }

    const storeId = session.storeId;
    let cat,k,p;
    try {
      [cat,k,p]=await Promise.all([
        api('/catalog?storeId=' + encodeURIComponent(storeId),undefined,v=>v.store && Array.isArray(v.products)),
        can('orders:read') ? api('/orders?storeId=' + encodeURIComponent(storeId),undefined,v=>Array.isArray(v.orders)) : null,
        can('procurement:read') ? purchaseView(api) : null
      ]);
    } catch(e) {
      check();if(e.status===401||e.status===403)throw e;
      temporarilyHidden();return;
    }
    check();
    catalog = cat;
    if (!catalog || catalog.store?.id !== storeId) {
      clearSensitiveData();
      screen.innerHTML = loginView();
      throw Error('门店信息已变化，请重新登录。');
    }
    for(const kind of ['pos','purchase']) {
      try { syncBound(check,owner(session),kind); } catch(e){check();/* corrupt storage leaves the bound draft locked */}
    }
    const recovery=await recoveryView(api);
    check();
    displayedPO=rowsOf(p?.orders);
    const storeClosed = catalog.isOpen === false;
    screen.innerHTML = '<div class="card store-bar">'
      + '<div class="store-bar-left">'
      + '<h1>' + O(catalog.store, 'name') + ' · 工作台</h1>'
      + '<span class="pill">' + O(catalog.store, 'kind') + '</span>'
      + (storeClosed ? '<span class="pill pill-accent">已打烊</span>' : '<span class="pill pill-open">营业中</span>')
      + '<span class="soft">' + O(catalog.store, 'address') + '</span>'
      + '</div>'
      + '<div class="row">'
      + '<span class="pill">已锁定本店会话</span>'
      + '<span class="sim-tag">模拟/演示 · 人民币 RMB</span>'
      + '</div>'
      + '</div>'
      + (!session.fromStoreLogin?'<div class="notice" role="status">请从门店入口重新登录一次，之后才可提交或恢复本店操作。</div>':'')
      + recovery
      + (p ? section('本店低库存提醒', lowStockPanel(p.inventory), '<span class="pill">仅限本店 · 安全阈值联动</span>')
        + section('入库批次记录与保质期预警（模拟）', batchPanel(p.inventory), '<span class="pill">全量批次临期3天提醒 · 入库记录</span>') : '')
      + (can('store:ops_read') ? section('营业状态与菜品售罄（仅本店操作）', storeOpsPanel(catalog), '<span class="pill">服务端强制拦截</span>') : '')
      + (k ? section('后厨订单 · 本店接单', orderCards(k.orders, 'store', names, can), '<span class="pill">含取餐号与堂食桌号/自提 · 人民币 RMB</span>') : '')
      + (p ? section('工厂采购商城', procurement(p), '<span class="sim-tag">模拟余额/模拟扫码付款（非真实收款） · 人民币 RMB</span>') : '')
      + (can('orders:create') && can('orders:pay') ? '<details id="pos" class="pad" ' + (posOpen ? 'open' : '') + '>'
      + '<summary>线下柜台开单 · 模拟收银（非真实收款 · 人民币 RMB）</summary>'
      + '<div class="pad">' + (locked('pos')?'原收银草稿已锁定，请从待核对区处理。':menuGrid(catalog) + cartSection(cart, { inSidebar: false, submitLabel: '线下模拟收银（非真实收款）', diningType, tableNo, storeClosed, catalog })) + '</div>'
      + '</details>' : '');
  }

  async function run(f) {
    if (busy) return;
    busy = true;syncEditorState();
    const id = ++generation;
    const isCurrent = () => id === generation;
    const guarded=scopedPortalApi(() => session?.token || null, isCurrent),check=guarded.check;
    // A rejection can arrive after re-login just as a successful response can.
    const api=async(...args)=>{try{return await guarded.api(...args);}finally{check();}};
    api.check=check;
    message.textContent = '';
    try {
      const msg = await f(api, check);
      check();
      const verifying = Boolean(session && !verified);
      await render(api, check);
      check();
      message.textContent = session?.token && !verified ? '当前未能核验，请重试；不自动重复提交。' : verifying && !verified ? '权限核验失败，请重新登录。' : msg || '';
    } catch (e) {
      if (!isCurrent()) return;
      if (e.status === 401 || e.status === 403) {
        const hasSession=Boolean(session?.token);
        if(hasSession){verified=false;showVerification();}
        const diagnosticApi=(url,...args)=>url==='/auth/me' ?
          api(url,undefined,v=>v.authenticated===false || (v.authenticated===true && nonempty(v.role) &&
            Array.isArray(v.permissions) && (v.role!=='store'||!!owner(v)))) : api(url,...args);
        const diag=await diagnoseAuthError(diagnosticApi,e,{hasSession,expectedRole:'store'});
        if (!isCurrent()) return;
        if (diag.kind === 'expired') {
          clearSensitiveData();
          try { await render(api, check); } catch {}
        } else if (diag.kind === 'forbidden') {
          // A live session may have had its permissions narrowed; replace the view
          // from the current server authority rather than retaining stale controls.
          try { await render(api, check); } catch {if(isCurrent())temporarilyHidden();}
        } else if (diag.kind === 'unknown') {
          // A denied action followed by an unverified /me must not leave private
          // controls and data of a possibly revoked account on screen.
          temporarilyHidden();
        }
        if (isCurrent()) message.textContent = diag.kind==='unknown'?'当前无法核验权限，业务已隐藏，请重新核验。':diag.message;
      } else if (['INSUFFICIENT_STOCK', 'STORE_CLOSED', 'PRODUCT_SOLD_OUT'].includes(e.code)) {
        // Refresh current catalog and cart availability after a business rejection.
        // This must not revive the departed store/identity or its old error message.
        const identity = portalIdentity(session);
        try { await render(api, check); } catch {}
        if (isCurrent() && verified && portalIdentity(session) === identity) {
          message.textContent = e.message;
        }
      } else {
        // Refresh the recovery panel even when the ack is lost. GET only.
        if (session?.token && verified && e.code !== 'PORTAL_SCOPE_CHANGED') {
          try { await render(api,check); } catch {}
        }
        if (isCurrent()) message.textContent = e.message;
      }
    } finally {
      if (isCurrent()) {busy=false;syncEditorState();}
    }
  }

  async function logout() {
    // Logout is never queued behind slow reads or an already submitted mutation.
    // Revoke exactly the old token and clear the local screen immediately.
    const oldToken = session?.token;
    const id = ++generation;
    busy = false;
    clearSensitiveData();
    screen.innerHTML = loginView();
    let logoutErr = null;
    try {
      if (oldToken) await createApi(() => oldToken)('/auth/logout', {});
    } catch (err) { logoutErr = err; }
    if (id !== generation) return;
    // On a cached-token startup the public store list may still have been in
    // flight. Refill the logout page without letting that old run write it.
    if (!stores.length) {
      try {
        const list = await createApi(() => null)('/stores');
        if (id !== generation) return;
        stores = rowsOf(list.stores);
        screen.innerHTML = loginView();
      } catch {}
    }
    if (id !== generation) return;
    message.textContent = logoutErr
      ? '服务端退出未确认（' + (logoutErr.message || '网络异常') + '），已清除本机登录凭证与敏感数据；请在网络恢复后核查或重新登录再退出。'
      : '已退出门店登录。';
  }


  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || (b.type === 'submit' && b.form && !b.dataset.minus && !b.dataset.plus && !b.dataset.procStep)) return;
    if (b.id === 'logout-btn') return logout();
    if (b.id === 'verify-retry') return run(()=>{});
    const d = b.dataset || {};
    if (!verified) return;
    if(d.freshDraft && ['purchase','pos'].includes(d.kind))return run(async(api,check)=>{
      const scope=await live(api,d.kind),own=localDraft[d.kind];
      if(!own || own.id!==d.freshDraft || !same(own.owner,scope) || syncBound(check,scope,d.kind)!=='mixed')throw resultUnknown();
      if(!confirm('原单已确认。本页含原单商品的混合草稿将清空；仅另开空白草稿，不提交。确认？'))return '保留现有草稿，未提交。';
      releaseDraft(api,own,true);return '已另开空白草稿，未提交任何新业务。';
    });
    if (d.recover && kinds.includes(d.kind)) return run(async api=>{
      const scope=await live(api,d.kind,d.recover==='check');
      const r=active(scope,d.kind).find(x=>x.id===d.record);
      if(!r)throw Error('原意图已结束或已变化，请刷新。');
      return recover(api,r,d.recover);
    });
    if (can('orders:create') && can('orders:pay') && d.minus !== undefined) return run(() => {
      if(locked('pos'))return;
      const n = Number(d.minus);
      if (cart[n] && --cart[n].qty <= 0) cart.splice(n, 1);
    });
    if (can('orders:create') && can('orders:pay') && d.plus !== undefined) return run(() => {
      if(locked('pos'))return;
      const n = Number(d.plus);
      if (cart[n] && cart[n].qty < 20) cart[n].qty++;
    });
    if (can('procurement:create') && d.procStep !== undefined && d.procId) {
      if(refuseProcEdit())return;
      const id = d.procId;
      const nextQty = Math.max(0, Math.min(99, Math.floor(Number(proc[id] || 0)) + Number(d.procStep)));
      proc[id] = nextQty;
      document.querySelectorAll('[data-proc="' + id + '"]').forEach(el => { el.value = String(nextQty); });
      syncProcurementSummary();
      return;
    }
    if (d.storeOpen !== undefined) return run(async (api, check) => {
      demand('store:status');
      const isOpen = d.storeOpen === 'true';
      await api('/store/status', { storeId: session.storeId, isOpen });
      return isOpen ? '已恢复本店营业，顾客端可正常下单。' : '本店已设为打烊，顾客端已拦截下单。';
    });
    if (d.soldoutProduct) return run(async (api, check) => {
      demand('store:soldout');
      const soldOut = d.soldoutNext === 'true';
      await api('/store/sold-out', { storeId: session.storeId, productId: d.soldoutProduct, soldOut });
      return soldOut ? '已将该菜品标记为手动售罄，顾客端已拦截下单。' : '已恢复该菜品售卖。';
    });
    if (d.status) return run(async (api, check) => {
      demand('orders:status');
      await api('/orders/' + encodeURIComponent(d.id) + '/status', { status: d.status });
      return '订单状态已更新。';
    });
    if (d.refund && confirm('确认执行模拟退款？本操作不产生真实资金变动。')) return run(async (api, check) => {
      demand('orders:refund');
      const refunded = await api('/orders/' + encodeURIComponent(d.refund) + '/refund', {});
      return refunded.inventoryRestored
        ? '已完成模拟退款（未制作订单，原料库存已自动回补）。'
        : '已完成模拟退款（已制作/已完成订单仅记财务退款，原料库存不自动回补）。';
    });
  });

  document.addEventListener('click', e => {
    if (!verified) return;
    const b = e.target.closest('[data-supply]');
    if (!b) return;
    const [action] = b.dataset.supply.split(':');
    const id = b.dataset.id;
    if (!['wallet', 'qr_intent', 'qr_confirm', 'cancel'].includes(action)) return;
    if (action === 'cancel' && !confirm('确认取消该采购单？')) return;
    const rootPath = '/supply/orders/' + encodeURIComponent(id);
    return run(async (api, check) => {
      if (!supplyActionAllowed(can, action)) throw Object.assign(Error('当前操作权限不足'), { status: 403 });
      if(action==='cancel'){
        await api(rootPath+'/cancel',{});
        return '采购单已取消。';
      }
      const scope=await live(api,'supplyPay');
      const shown=displayedPO.find(x=>x.id===id);
      const snapshot=await purchaseView(api),all=snapshot.orders;
      const matches=all.filter(x=>x.id===id && x.storeId===scope[2]);
      const o=matches[0];
      if (!shown || matches.length!==1 || !nonempty(o.createdByUserId) || !validIntentId(o.requestId) ||
          !validItems(o.items,false) || !ints(o.totalFen)||!o.totalFen||
          !o.items.every(i=>ints(i.unitFen)&&ints(i.totalFen)&&i.unitFen*i.qty===i.totalFen) ||
          o.items.reduce((sum,i)=>sum+i.totalFen,0)!==o.totalFen ||
          !same([shown.totalFen,shown.requestId,shown.items,shown.createdByUserId],[o.totalFen,o.requestId,o.items,o.createdByUserId]) ||
          o.paymentStatus!=='unpaid'||o.approvalStatus!=='approved'||o.deliveryStatus!=='await_pay'||
          (action==='qr_confirm'&&(!validIntentId(shown.paymentIntentId)||shown.paymentIntentId!==o.paymentIntentId))) throw resultUnknown();
      const r=await begin(check,scope,'supplyPay',{storeId:o.storeId,requestId:o.requestId,items:o.items.map(({productId,qty})=>({productId,qty}))},o.totalFen,
        {units:o.items.map(i=>i.unitFen),display:o.items.map(i=>i.name||i.productId),method:action,orderId:o.id,creator:o.createdByUserId,qr:action==='qr_confirm'?o.paymentIntentId:null});
      // The displayed and freshly read identity/price fields above are not themselves proof of money state.
      // A contradictory preflight is retained even if a later read recovers: no automatic follow-up write.
      if(supplyEvidence(snapshot,o,r).state==='unknown')throw resultUnknown();
      return sendSupplyPay(api,r,true);
    });
  }, true);

  document.addEventListener('toggle', e => {
    if (e.target.id === 'pos' && e.target.isConnected) posOpen = e.target.open;
  }, true);

  document.addEventListener('input', e => {
    if (!verified) return;
    const t = e.target;
    if (t?.name === 'tableNo') {
      if(busy||locked('pos')){t.value=tableNo;return;}
      tableNo = String(t.value || '').slice(0, 20);
      return;
    }
    if (t?.dataset?.proc) {
      if(refuseProcEdit(t))return;
      const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
      proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
      syncProcurementSummary();
    }
  });

  document.addEventListener('change', e => {
    if (!verified) return;
    const t = e.target;
    if (!t) return;
    if (can('orders:create') && can('orders:pay') && t.name === 'diningType' && (t.value === 'dine_in' || t.value === 'pickup')) {
      return run(() => { diningType = t.value; });
    }
    if (can('procurement:create') && t.dataset?.proc) {
      if(refuseProcEdit(t))return;
      const val = Math.max(0, Math.min(99, Math.floor(Number(t.value || 0))));
      proc[t.dataset.proc] = Number.isFinite(val) ? val : 0;
      t.value = String(proc[t.dataset.proc]);
      syncProcurementSummary();
      return;
    }
    const addForm = t.closest?.('form.add');
    if (addForm) syncProductCardPrice(addForm, catalog);
  });

  document.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target;
    const fd = new FormData(f);
    if (f.id === 'store-login') {
      return run(async (api, check) => {
        const res = await api('/auth/store/login', {
          storeId: String(fd.get('storeId') || ''),
          username: String(fd.get('username') || ''),
          password: String(fd.get('password') || '')
        });
        verified = false;
        resetWorkspace();
        saveSession({ ...res, fromStoreLogin:true });
        showVerification();
        return '已登录门店工作台：' + (res.storeName || res.storeId);
      });
    }
    if (!verified) return;
    if (f.matches('.add')) {
      return run(() => { demand('orders:create', 'orders:pay'); if(locked('pos'))throw Error('原草稿已锁定。'); return addCartItem(cart, catalog, f, fd); });
    }
    if (f.id === 'checkout') {
      return run(async (api, check) => {
        demand('orders:create', 'orders:pay');
        const chosenDiningType = String(fd.get('diningType') || diningType || 'pickup');
        const chosenTableNo = chosenDiningType === 'dine_in'
          ? String(fd.get('tableNo') ?? tableNo ?? '').trim()
          : '';
        if (chosenDiningType === 'dine_in' && !chosenTableNo) {
          throw Error('堂食请填写桌号。');
        }
        const payload = {
          storeId: session.storeId,
          clientId,
          requestId: uuid(),
          channel: 'pos',
          diningType: chosenDiningType,
          ...(chosenDiningType === 'dine_in' ? { tableNo: chosenTableNo } : {}),
          items: cart.map(({ productId, sizeId, toppingIds, qty }) => ({ productId, sizeId, toppingIds, qty })),
          note: String(fd.get('note') ?? '').trim()
        };
        if (!validItems(payload.items,true)||payload.note.length>120) throw Error('请核实购物袋、规格与备注。');
        const units=cart.map(i=>i.unit);
        const total=cart.reduce((n,i)=>n+i.qty*i.unit,0);
        const scope=await live(api,'pos');
        const r=await begin(check,scope,'pos',payload,total,{units,display:cart.map(i=>[i.name,i.spec].filter(Boolean).join(' / '))});
        return sendCreate(api,r);
      });
    }
    if (f.id === 'purchase') {
      return run(async (api, check) => {
        demand('procurement:create');
        const items = Object.entries(proc).filter(([, qty]) => qty > 0).map(([productId, qty]) => ({ productId, qty }));
        if (!items.length) throw Error('请先填写采购数量。');
        const units=items.map(i=>procProducts.find(p=>p.id===i.productId)?.priceFen);
        if(!units.every(ints)||items.some(i=>i.qty<(procProducts.find(p=>p.id===i.productId)?.minimum||1)))
          throw Error('采购数量未达起订量或价格不可核对。');
        const scope=await live(api,'purchase');
        const r=await begin(check,scope,'purchase',{requestId:uuid(),storeId:scope[2],items},items.reduce((sum,i,k)=>sum+units[k]*i.qty,0),{units,display:items.map(i=>procProducts.find(p=>p.id===i.productId)?.name||i.productId)});
        return sendCreate(api,r);
      });
    }
    if (f.matches('.receipt')) {
      const isReship = f.dataset?.reship === '1';
      const note = String(fd.get('note') || '');
      const issueType = String(fd.get('issueType') || '').trim();
      const items = [...fd.entries()]
        .filter(([k]) => k !== 'note' && k !== 'issueType')
        .map(([productId, n]) => ({ productId, acceptedQty: Number(n) }));
      return run(async (api, check) => {
        demand('procurement:receipt');
        const payload = isReship
          ? { items, note, receiptStage: 'reship' }
          : { items, note, receiptStage: 'initial', ...(issueType ? { issueType } : {}) };
        await api('/supply/orders/' + encodeURIComponent(f.dataset.id) + '/receipt', payload);
        return isReship ? '补发商品已签收入库，差异单已闭环。' : '门店签收已登记，实收数量已入库。';
      });
    }
  });

  run(() => {});
})(globalThis);
