'use strict';
const screen=document.querySelector('#screen'),message=document.querySelector('#message'),clientId=localStorage.hfClient||(localStorage.hfClient=crypto.randomUUID());
let mode='consumer',storeId='longxu',cart=[],proc={},date='',busy=false,posOpen=false,catalog,orders=[];
const fmt=n=>'¥'+(Number(n||0)/100).toFixed(2);
const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const O=(o,key)=>E(o?.[key]);
const cn={expired:'已超时',pending_payment:'待付款',paid:'已付款',preparing:'制作中',ready:'待取餐',completed:'已完成',refunded:'已退款',settled:'已模拟结算',simulated:'已模拟结算',shipped:'已发货',submitted:'已提交',placed:'已提交'};
const state=s=>E(cn[s]||s);
const names=id=>catalog?.stores?.find(x=>x.id===id)?.name||id;
const uuid=()=>crypto.randomUUID();
const cDate=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
async function api(url,body,role){
 const headers={}; if(body) headers['Content-Type']='application/json';
 if(role){headers['X-Demo-Role']=role; if(role==='store')headers['X-Demo-Store']=storeId}
 const res=await fetch('/api'+url,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
 const result=await res.json(); if(!res.ok){const error=Error(result.error||'请求失败');error.code=result.code;throw error} return result;
}
const storeSelect=()=>'<select id="store" aria-label="选择门店">'+catalog.stores.map(x=>'<option value="'+O(x,'id')+'" '+(storeId===x.id?'selected':'')+'>'+O(x,'name')+'</option>').join('')+'</select>';
const section=(title,content)=>'<section class="pad"><h2>'+title+'</h2>'+content+'</section>';
const blank=msg=>'<p class="card soft">'+msg+'</p>';
const bowl='<svg viewBox="0 0 260 220" aria-hidden="true"><circle cx="132" cy="110" r="103" fill="#2e5542"/><path d="M30 112h200c-8 62-46 91-100 91S40 174 30 112Z" fill="#f6c980"/><ellipse cx="130" cy="111" rx="100" ry="32" fill="#e99451"/><ellipse cx="130" cy="108" rx="83" ry="23" fill="#874020"/><path d="M73 113q28-39 53-15t62 5m-100 17q28-24 56-5t49-5m-82-63q-14-11-3-24m34 28q-14-11-3-24" fill="none" stroke="#fff2cb" stroke-width="6" stroke-linecap="round"/><path d="m143 91 78-76m-60 76 80-64" stroke="#efbc76" stroke-width="6" stroke-linecap="round"/></svg>';
function hero(b){return b?.active?'<div class="hero"><div><strong>'+O(b,'kicker')+'</strong><h1>'+O(b,'title')+'</h1><p>'+O(b,'subtitle')+'</p><a style="color:#f5c57e" href="#menu">'+O(b,'cta')+'</a></div>'+bowl+'</div>':''}
function menu(){
 return '<h2 id="menu">今日菜单</h2><div class="grid">'+catalog.products.map(p=>'<form class="card add" data-id="'+O(p,'id')+'"><p class="pill" style="width:max-content">'+E(p.badge||p.category||'门店菜单')+'</p><h3>'+O(p,'name')+'</h3><p class="soft">'+O(p,'description')+'</p><label>规格 <select name="size">'+p.sizes.map(s=>'<option value="'+O(s,'id')+'" '+(s.available===false?'disabled':'')+'>'+O(s,'name')+' · '+fmt(p.priceFen+s.priceFen)+(s.available===false?' · 已售罄':'')+'</option>').join('')+'</select></label>'+p.toppings.map(t=>'<label class="soft"><input type="checkbox" name="topping" value="'+O(t,'id')+'"> '+O(t,'name')+' +'+fmt(t.priceFen)+'</label>').join('')+'<button class="primary" '+(p.available===false||p.sizes.every(s=>s.available===false)?'disabled':'')+'>'+(p.available===false||p.sizes.every(s=>s.available===false)?'本店售罄':'加入购物车')+'</button></form>').join('')+'</div>'
}
function cartView(){
 return section('购物车',cart.length?'<div class="stack">'+cart.map((l,i)=>'<div class="card row"><b>'+E(l.name)+'</b><span class="soft">'+E(l.spec)+' × '+l.qty+'</span><span class="price push">'+fmt(l.unit*l.qty)+'</span><button type="button" data-minus="'+i+'">减一份</button></div>').join('')+'<form id="checkout" class="card"><label>订单备注 <input name="note" maxlength="120" placeholder="如：少辣，不要葱"></label><button class="primary">'+(mode==='store'?'模拟收银':'提交订单并模拟付款')+' · '+fmt(cart.reduce((a,x)=>a+x.unit*x.qty,0))+'</button></form></div>':blank('还没选餐。选好规格和配菜后加入购物车。'))
}
function orderCards(xs,role){
 const next={paid:['preparing','开始制作'],preparing:['ready','通知取餐'],ready:['completed','完成订单']};
 return xs?.length?'<div class="stack">'+xs.map(o=>'<article class="card"><div class="row"><b>'+E(o.number||o.id)+'</b><span class="pill">'+state(o.status)+'</span><span class="soft">'+E(names(o.storeId))+' · '+(o.channel==='pos'?'线下收银':'顾客点单')+'</span><span class="price push">'+fmt(o.totalFen)+'</span></div><p class="soft">'+(o.items||[]).map(i=>E(i.name||i.productName||i.productId)+' × '+E(i.qty)+([i.sizeName,...(i.toppingNames||[])].filter(Boolean).length?'（'+E([i.sizeName,...(i.toppingNames||[])].filter(Boolean).join(' / '))+'）':'')).join('、')+'</p>'+(o.note?'<p class="soft">备注：'+O(o,'note')+'</p>':'')+'<div class="row">'+(role==='store'&&next[o.status]?'<button data-status="'+next[o.status][0]+'" data-id="'+O(o,'id')+'">'+next[o.status][1]+'</button>':'')+(role&&['paid','preparing','ready','completed'].includes(o.status)?'<button data-refund="'+O(o,'id')+'">模拟退款</button>':'')+(!role&&o.status==='pending_payment'?'<button data-pay="'+O(o,'id')+'">继续模拟付款</button>':'')+'</div></article>').join('')+'</div>':blank('暂无订单。')
}
function procurement(p){
 return quoteView(p.quote)+walletView(p.wallet)+inventoryView(p.inventory)+'<form id="purchase" class="stack"><div class="grid">'+p.products.map(x=>'<div class="card"><h3>'+O(x,'name')+'</h3><p class="soft">'+O(x,'description')+'</p><p class="price">'+fmt(x.priceFen)+' / '+O(x,'unit')+'</p><label>订购量 <input class="count" type="number" min="0" max="99" step="1" inputmode="numeric" data-proc="'+O(x,'id')+'" value="'+(proc[x.id]||0)+'"></label><small>起订 '+O(x,'minimum')+' '+O(x,'unit')+'</small></div>').join('')+'</div><button class="primary">提交门店采购单</button></form><h3 class="pad">本店采购记录</h3>'+supplyOrders(p.orders,'store')
}
function purchaseRows(xs){
 return xs?.length?'<div class="stack">'+xs.map(o=>'<div class="card row"><b>'+E(o.number||o.id)+'</b><span class="soft">'+E(names(o.storeId))+'</span><span class="pill">'+state(o.status)+'</span><span class="price push">'+fmt(o.totalFen)+'</span></div>').join('')+'</div>':blank('暂无采购单。')
}
function hqView(h,supply){
 const b=h.banner||{};
 const ledger=Array.isArray(h.ledger)?h.ledger:[];
 const batches=Array.isArray(h.batches)?h.batches:[];
 const total=h.orders?.filter(x=>['paid','preparing','ready','completed'].includes(x.status)).reduce((a,x)=>a+x.totalFen,0)||0;
 return '<div class="row"><h1>总部运营</h1><label class="push">对账日期 <input type="date" id="date" value="'+E(h.date||date)+'"></label></div><div class="grid"><div class="card"><small>当日有效收银金额</small><h2 class="price">'+fmt(h.summary?.netSalesFen??total)+'</h2></div><div class="card"><small>当日订单</small><h2>'+E(h.orders?.length||0)+'</h2></div><div class="card"><small>预计次日结算日（模拟）</small><h2>'+O(h,'nextDate')+'</h2></div></div>'+section('各门店收银流水',ledger.length?'<div class="stack">'+ledger.map(x=>'<div class="card row"><b>'+E(names(x.storeId))+'</b><span>'+O(x,'orderNumber')+'</span><span class="pill">'+(x.type==='refund'?'退款':'收款')+'</span><span class="soft">'+O(x,'businessDate')+'</span><span class="price push">'+fmt(x.amountFen)+'</span></div>').join('')+'</div>':blank('所选账期没有流水。'))+section('订单明细',orderCards(h.orders,'hq'))+section('T+1 结算演示','<p class="soft">以账期处理前序营业日的交易。总部门店流水可见不代表总部账户实收。</p><button class="primary" id="settle">运行今日模拟结算</button><div class="stack pad">'+(batches.length?batches.map(x=>'<div class="card row"><b>'+E(names(x.storeId))+'</b><span>'+E(x.date||x.settleDate||x.settlementDate||'')+'</span><span class="pill">'+state(x.status)+'</span><span class="price push">'+fmt(x.netFen??x.amountFen??x.totalFen)+'</span></div>').join(''):blank('暂无模拟结算批次。'))+'</div>')+section('工厂供货与配送','<p class="notice">原材料 B2B 采购与顾客收银对账独立。计划时间为模拟时效，完成情况以签收为准。</p>'+inventoryView(supply?.inventory)+supplyOrders(supply?.orders,'hq'))+section('首页宣传管理','<form class="card banner-editor" id="banner">'+[['kicker','眉题'],['title','主标题'],['subtitle','副标题'],['cta','按钮文字']].map(([k,t])=>'<label>'+t+'<input required name="'+k+'" maxlength="80" value="'+O(b,k)+'"></label>').join('')+'<label><input type="checkbox" name="active" '+(b.active?'checked':'')+'> 展示宣传横幅</label><button class="primary">保存宣传</button></form>')
}
async function render(){
 document.querySelectorAll('[data-mode]').forEach(b=>b.classList.toggle('on',b.dataset.mode===mode));
 catalog=await api('/catalog?storeId='+encodeURIComponent(storeId));
 if(mode==='hq'){const [h,s]=await Promise.all([api('/hq?date='+encodeURIComponent(date||cDate()),null,'hq'),api('/supply/overview',null,'hq')]);screen.innerHTML=hqView(h,s);return}
 if(mode==='consumer'){
  orders=(await api('/orders?clientId='+encodeURIComponent(clientId))).orders;
  screen.innerHTML=hero(catalog.banner)+'<div class="row"><h2>选择门店</h2>'+storeSelect()+'<span class="soft">'+O(catalog.store,'address')+'</span></div>'+section('',menu())+cartView()+section('我的订单',orderCards(orders));
 }else{
  const [k,p]=await Promise.all([api('/orders?storeId='+encodeURIComponent(storeId),null,'store'),api('/procurement',null,'store')]);
  screen.innerHTML='<div class="row"><h1>门店工作台</h1>'+storeSelect()+'</div>'+section('厨房接单',orderCards(k.orders,'store'))+section('工厂采购商城',procurement(p))+'<details id="pos" class="pad" '+(posOpen?'open':'')+'><summary>线下柜台开单 · 模拟收银</summary>'+menu()+cartView()+'</details>';
 }
}
async function run(f){if(busy)return;busy=true;message.textContent='';try{const msg=await f();await render();message.textContent=msg||''}catch(e){if(e.code==='INSUFFICIENT_STOCK'){try{await render()}catch{}}message.textContent=e.message}finally{busy=false}}
document.addEventListener('click',e=>{
 const b=e.target.closest('button'); if(!b||b.type==='submit'&&b.form&&!b.dataset.minus)return;
 const d=b.dataset;
 if(d.mode)return run(()=>{if(d.mode!==mode){mode=d.mode;cart=[]} });
 if(d.minus!==undefined)return run(()=>{const n=Number(d.minus); if(--cart[n].qty===0)cart.splice(n,1)});
 if(d.status)return run(async()=>{await api('/orders/'+encodeURIComponent(d.id)+'/status',{status:d.status},'store');return '订单状态已更新。'});
 if(d.refund&&confirm('确认模拟退款？不会产生真实资金变动。'))return run(async()=>{await api('/orders/'+encodeURIComponent(d.refund)+'/refund',{},mode);return '已模拟退款。'});
 if(d.pay)return run(async()=>{await api('/orders/'+encodeURIComponent(d.pay)+'/pay',{clientId});return '模拟付款成功。'});
 if(b.id==='settle')return run(async()=>{const r=await api('/hq/settle',{date:cDate()},'hq');return '模拟结算完成，返回 '+(r.batches?.length||0)+' 条批次。'});
});
document.addEventListener('toggle',e=>{if(e.target.id==='pos'&&e.target.isConnected)posOpen=e.target.open},true);
document.addEventListener('change',e=>{
 const t=e.target;
 if(t.id==='store')run(()=>{storeId=t.value;cart=[];proc={}});
 if(t.id==='date'&&t.value)run(()=>{date=t.value});
 if(t.dataset.proc)proc[t.dataset.proc]=Number(t.value);
});
document.addEventListener('submit',e=>{
 e.preventDefault();const f=e.target, fd=new FormData(f);
 if(f.matches('.add'))return run(()=>{
  const p=catalog.products.find(x=>x.id===f.dataset.id),s=p.sizes.find(x=>x.id===fd.get('size')),tops=p.toppings.filter(x=>fd.getAll('topping').includes(x.id));
  const key=[p.id,s.id,...tops.map(x=>x.id)].join('|'),existing=cart.find(x=>x.key===key);
  if(existing)existing.qty++;else cart.push({key,productId:p.id,sizeId:s.id,toppingIds:tops.map(x=>x.id),qty:1,name:p.name,spec:[s.name,...tops.map(x=>x.name)].join(' / '),unit:p.priceFen+s.priceFen+tops.reduce((a,x)=>a+x.priceFen,0)});
  return '已加入购物车：'+p.name;
 });
 if(f.id==='checkout')return run(async()=>{
  const role=mode==='store'?'store':undefined;
  const payload={storeId,clientId,requestId:uuid(),items:cart.map(({productId,sizeId,toppingIds,qty})=>({productId,sizeId,toppingIds,qty})),note:fd.get('note')}; if(role)payload.channel='pos';
  const o=await api('/orders',payload,role);cart=[];
  if(o.status==='pending_payment')try{await api('/orders/'+encodeURIComponent(o.id)+'/pay',{clientId},role)}catch(err){return '订单已创建，模拟付款失败：'+err.message}
  return '模拟收款已完成，订单号 '+(o.number||o.id)+'。';
 });
 if(f.id==='purchase')return run(async()=>{const items=Object.entries(proc).filter(([,qty])=>qty>0).map(([productId,qty])=>({productId,qty}));if(!items.length)throw Error('请先填写采购数量。');await api('/procurement',{items,requestId:uuid()},'store');proc={};return '本店采购单已提交，请选择余额或扫码模拟付款。'});
 if(f.id==='banner')return run(async()=>{await api('/hq/banner',Object.fromEntries([...fd.entries()].filter(([k])=>k!=='active').concat([['active',fd.has('active')]])),'hq');return '首页宣传已保存。'});
});

const intents=Object.create(null);
const cnTime=s=>s&&Number.isFinite(Date.parse(s))?new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Shanghai'}).format(new Date(s)):(s||'');
const eventState=s=>({schedule_updated:'付款后配送窗口已更新',placed:'采购单创建',qr_intent:'创建演示付款单',cancelled:'采购单取消',received_with_issue:'差异签收',packed:'备货完成',dispatched:'已发车',arrived:'抵达节点',delivered:'已送达',received:'门店签收',exception:'异常登记',resolve_issue:'异常解除',resolved:'异常解除',paid:'已付款',created:'采购单创建'})[s]||s;
const supplyLabels={await_pay:'待付款',await_dispatch:'待备货',received_with_issue:'部分签收',unpaid:'待付款',paid:'已付款',refunded:'已冲销',partially_refunded:'部分冲销',pending:'待备货',packed:'已备货',dispatched:'已发车',in_transit:'运输中',delivered:'已送达',received:'已签收',completed:'已完成',exception:'异常处理中',cancelled:'已取消',partial:'部分签收'};
const supplyState=s=>E(supplyLabels[s]||s||'—');
const rowsOf=s=>Array.isArray(s)?s:[];
function supplyButton(action,id,label){return '<button type="button" data-supply="'+E(action)+'" data-id="'+E(id)+'">'+E(label)+'</button>'}
function inventoryView(data){
 const stock=data?.inventory??data;
 const rows=Array.isArray(stock)?stock:stock?.supplies;
 if(Array.isArray(rows))return (Array.isArray(stock)?'':'<p class="card">河粉库存 '+E((Number(stock.riceGrams||0)/1000).toFixed(2))+' kg · 待付款占用 '+E((Number(stock.heldRiceGrams||0)/1000).toFixed(2))+' kg · 可销售 '+E((Number(stock.availableRiceGrams||0)/1000).toFixed(2))+' kg</p>')+'<div class="grid">'+rows.map(x=>'<div class="card"><b>'+E(x.name||names(x.storeId)||x.productId)+'</b><p class="soft">'+E(x.availableRiceGrams!=null?(x.availableRiceGrams/1000).toFixed(2)+' kg 可用':((x.qty??x.quantity??'—')+' '+(x.unit||'')))+'</p></div>').join('')+'</div>';
 return stock&&Number.isFinite(stock.stockGrams)?'<p class="card">河粉可用原料：'+E((stock.stockGrams/1000).toFixed(2))+' kg</p>':'';
}
function supplyOrders(xs,actor){
 if(!xs?.length)return blank('暂无原料采购单。');
 return '<div class="stack">'+xs.map(o=>{
 if(o.paymentIntentId)intents[o.id]=o.paymentIntentId; const pay=o.paymentStatus||o.payment?.status,ds=o.deliveryStatus||o.delivery?.status, delivery=o.delivery||{}, route=rowsOf(delivery.nodes||o.nodes||o.route?.nodes||delivery.route?.nodes||o.route), events=rowsOf(delivery.timeline||o.timeline||o.events||delivery.events);
 const terminal=['received','completed','cancelled','canceled','partial','partially_received','received_with_issue'].includes(ds)||['cancelled','canceled'].includes(o.status);
 let actions='';
 if(actor==='store'){
  if(pay==='unpaid'&&!terminal)actions=supplyButton('wallet',o.id,'余额模拟付款')+supplyButton('qr_intent',o.id,'生成扫码付款单')+((intents[o.id]||o.paymentIntentId)?supplyButton('qr_confirm',o.id,'确认模拟扫码已付款'):'')+supplyButton('cancel',o.id,'取消采购');
  if(ds==='delivered')actions+='<form class="receipt pad" data-id="'+O(o,'id')+'"><b>实收数量</b>'+rowsOf(o.items).map(i=>'<label>'+E(i.name||i.productId)+' <input class="count" type="number" min="0" max="'+E(i.qty)+'" value="'+E(i.qty)+'" required name="'+O(i,'productId')+'"></label>').join('')+'<label>短少或损坏备注 <input name="note" placeholder="如：外箱破损，少收 1 件" maxlength="100"></label><button class="primary">确认签收并入库</button></form>';
 }else if(pay==='paid'&&!terminal){
  if(ds==='await_dispatch'||ds==='pending')actions+=supplyButton('pack',o.id,'确认备货');
  if(ds==='packed')actions+=supplyButton('dispatch',o.id,'发车配送');
  if(ds==='in_transit'){const node=route[1], passed=node&&events.some(ev=>ev.type==='arrived'&&ev.nodeId===node.id); if(passed)actions+=supplyButton('deliver',o.id,'标记送达');else if(node)actions+=supplyButton('arrive:'+node.id,o.id,'抵达 '+node.name);}
  if(['packed','in_transit','delivered'].includes(ds)&&(!o.issue||o.issueResolution))actions+=supplyButton('exception',o.id,'登记配送异常');
 }
 if(actor==='hq'&&o.issue&&!o.issueResolution){
  actions+=supplyButton('resolve_issue',o.id,'记录异常结论');
  if(o.issue.type==='shortage'&&pay==='paid')actions+=supplyButton('refund_shortage',o.id,'核销短少并模拟退款');
 }
 if(actor==='store'&&pay==='paid'&&ds==='await_dispatch')actions+=supplyButton('cancel',o.id,'取消并模拟退款');
 return '<article class="card"><div class="row"><b>'+E(o.number||o.id)+'</b><span class="soft">'+E(names(o.storeId))+'</span><span class="pill">'+supplyState(pay)+'</span><span class="pill">'+supplyState(ds)+'</span><span class="price push">'+fmt(o.totalFen)+'</span></div><p class="soft">'+rowsOf(o.items).map(x=>E(x.name||x.productId)+' × '+E(x.qty)).join('、')+'</p><p class="soft">'+[o.deliveryDate?'配送日期 '+o.deliveryDate:'',o.deliveryAddress?'送至 '+o.deliveryAddress:'',o.plannedStart&&o.plannedEnd?'预计 '+cnTime(o.plannedStart)+' 至 '+cnTime(o.plannedEnd):'',o.receivedAt?'已签收 '+cnTime(o.receivedAt):'',o.deliveredAt?'实际送达 '+cnTime(o.deliveredAt):''].filter(x=>typeof x==='string').map(E).join(' · ')+'</p>'+(o.sla?'<p class="soft">时效：'+E({scheduled:'待按计划配送',await_payment:'待付款，预计窗口未锁定',overdue:'配送超时 '+o.sla.lateMinutes+' 分钟',late:'实际到店晚 '+o.sla.lateMinutes+' 分钟',on_time:'按时到店',cancelled:'已取消'}[o.sla.status]||'待更新')+(o.sla.transitMinutes!=null?' · 实际运输 '+E(o.sla.transitMinutes)+' 分钟':'')+'</p>':'')+(o.refundAmountFen?'<p class="soft">模拟已退：'+fmt(o.refundAmountFen)+'</p>':'')+(o.receipt?.length?'<p class="soft">实收：'+o.receipt.map(r=>E(o.items?.find(i=>i.productId===r.productId)?.name||r.productId)+' × '+E(r.acceptedQty)).join('、')+'</p>':'')+(route.length?'<p class="soft">配送路线：'+route.map(n=>E(n.name||n.label||n)).join(' → ')+'</p>':'')+(events.length?'<details><summary>配送记录 · '+events.length+' 条</summary>'+events.map(ev=>'<p class="soft">'+[cnTime(ev.at||ev.createdAt),eventState(ev.type||ev.action||ev.status),route.find(n=>n.id===ev.nodeId)?.name,ev.note].filter(Boolean).map(E).join(' · ')+'</p>').join('')+'</details>':'')+(intents[o.id]&&pay==='unpaid'&&!terminal?'<p class="notice pad">模拟扫码付款单：'+E(intents[o.id]||o.paymentIntentId)+'。开发验证用，无真实二维码及收款。</p>':'')+(o.issue?'<p class="notice">异常：'+O(o.issue,'note')+(o.issueResolution?' · 处理：'+O(o.issueResolution,'note'):' · 待处理')+'</p>':'')+'<div class="row">'+actions+'</div></article>';
 }).join('')+'</div>';
}
function walletView(w){
 const amount=typeof w==='number'?w:w?.balanceFen??w?.availableFen;
 return amount==null?'':'<div class="notice">门店采购模拟余额：<b>'+fmt(amount)+'</b> · 仅供采购演示，与顾客收银及 T+1 无关。'+(w.entries?.length?'<details class="pad"><summary>最近余额变动</summary>'+w.entries.slice(-5).reverse().map(x=>'<p class="soft">'+E(cnTime(x.at))+' · '+E(x.kind==='refund'?'采购退款':'采购扣款')+' · '+fmt(x.amountFen)+'</p>').join('')+'</details>':'')+'</div>';
}
document.addEventListener('click',e=>{
 const b=e.target.closest('[data-supply]');if(!b)return;
 const [action,nodeId]=b.dataset.supply.split(':'), id=b.dataset.id, root='/supply/orders/'+encodeURIComponent(id);
 if(['wallet','qr_intent','qr_confirm','cancel'].includes(action)){
  if(action==='cancel'&&!confirm('确认取消该采购单？'))return;
  return run(async()=>{
   const r=await api(root+(action==='cancel'?'/cancel':'/pay'),action==='cancel'?{}:{action,...(action==='qr_confirm'?{intentId:intents[id]}:{})},'store');
   if(action==='qr_intent'){intents[id]=r.intentId||r.intent?.id||r.intent?.intentId||r.paymentIntent?.id||r.paymentIntentId||r.order?.paymentIntentId;return '扫码付款单已生成，请再确认模拟支付。'}
   delete intents[id];return action==='cancel'?'采购单已取消。':'模拟采购付款完成。';
  });
 }
 let note; if(['exception','resolve_issue','refund_shortage'].includes(action)){note=prompt(action==='exception'?'填写配送异常说明':action==='refund_shortage'?'填写短少冲销原因（模拟，不实际退款）':'填写异常处理结果');if(!note)return}
 if(action==='refund_shortage'&&!confirm('确认按实收差额模拟退款？'))return;
 return run(async()=>{await api(root+'/dispatch',{action:action==='refund_shortage'?'resolve_issue':action,nodeId,note,...(action==='refund_shortage'?{refundShortage:true}:{})},'hq');return '配送进度已更新。'});
},true);
document.addEventListener('submit',e=>{
 const f=e.target;if(!f.matches('.receipt'))return;
 e.preventDefault();const fd=new FormData(f),note=String(fd.get('note')||'');const items=[...fd.entries()].filter(([k])=>k!=='note').map(([productId,n])=>({productId,acceptedQty:Number(n)}));
 return run(async()=>{await api('/supply/orders/'+encodeURIComponent(f.dataset.id)+'/receipt',{items,note},'store');return '签收已登记，实际收货量已入库。'});
});

function quoteView(q){
 if(!q)return '';
 return '<div class="notice"><b>预计到店</b> '+[q.deliveryDate,q.plannedStart&&q.plannedEnd?cnTime(q.plannedStart)+' 至 '+cnTime(q.plannedEnd):''].filter(Boolean).map(E).join(' · ')+'<br><span class="soft">北京时间 · '+E(q.cutoff||'16:00')+' 截单 · '+rowsOf(q.nodes).map(n=>O(n,'name')).join(' → ')+'</span></div>';
}

run(()=>{});

