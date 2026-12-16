'use strict';
const screen=document.querySelector('#screen'),message=document.querySelector('#message'),clientId=localStorage.hfClient||(localStorage.hfClient=crypto.randomUUID());
let mode='consumer',storeId='longxu',cart=[],proc={},date='',busy=false,posOpen=false,catalog,orders=[];
const fmt=n=>'¥'+(Number(n||0)/100).toFixed(2);
const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const O=(o,key)=>E(o?.[key]);
const cn={pending_payment:'待付款',paid:'已付款',preparing:'制作中',ready:'待取餐',completed:'已完成',refunded:'已退款',settled:'已模拟结算',simulated:'已模拟结算',shipped:'已发货',submitted:'已提交',placed:'已提交'};
const state=s=>E(cn[s]||s);
const names=id=>catalog?.stores?.find(x=>x.id===id)?.name||id;
const uuid=()=>crypto.randomUUID();
const cDate=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
async function api(url,body,role){
 const headers={}; if(body) headers['Content-Type']='application/json';
 if(role){headers['X-Demo-Role']=role; if(role==='store')headers['X-Demo-Store']=storeId}
 const res=await fetch('/api'+url,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
 const result=await res.json(); if(!res.ok)throw Error(result.error||'请求失败'); return result;
}
const storeSelect=()=>'<select id="store" aria-label="选择门店">'+catalog.stores.map(x=>'<option value="'+O(x,'id')+'" '+(storeId===x.id?'selected':'')+'>'+O(x,'name')+'</option>').join('')+'</select>';
const section=(title,content)=>'<section class="pad"><h2>'+title+'</h2>'+content+'</section>';
const blank=msg=>'<p class="card soft">'+msg+'</p>';
const bowl='<svg viewBox="0 0 260 220" aria-hidden="true"><circle cx="132" cy="110" r="103" fill="#2e5542"/><path d="M30 112h200c-8 62-46 91-100 91S40 174 30 112Z" fill="#f6c980"/><ellipse cx="130" cy="111" rx="100" ry="32" fill="#e99451"/><ellipse cx="130" cy="108" rx="83" ry="23" fill="#874020"/><path d="M73 113q28-39 53-15t62 5m-100 17q28-24 56-5t49-5m-82-63q-14-11-3-24m34 28q-14-11-3-24" fill="none" stroke="#fff2cb" stroke-width="6" stroke-linecap="round"/><path d="m143 91 78-76m-60 76 80-64" stroke="#efbc76" stroke-width="6" stroke-linecap="round"/></svg>';
function hero(b){return b?.active?'<div class="hero"><div><strong>'+O(b,'kicker')+'</strong><h1>'+O(b,'title')+'</h1><p>'+O(b,'subtitle')+'</p><a style="color:#f5c57e" href="#menu">'+O(b,'cta')+'</a></div>'+bowl+'</div>':''}
function menu(){
 return '<h2 id="menu">今日菜单</h2><div class="grid">'+catalog.products.map(p=>'<form class="card add" data-id="'+O(p,'id')+'"><p class="pill" style="width:max-content">'+E(p.badge||p.category||'门店菜单')+'</p><h3>'+O(p,'name')+'</h3><p class="soft">'+O(p,'description')+'</p><label>规格 <select name="size">'+p.sizes.map(s=>'<option value="'+O(s,'id')+'">'+O(s,'name')+' · '+fmt(p.priceFen+s.priceFen)+'</option>').join('')+'</select></label>'+p.toppings.map(t=>'<label class="soft"><input type="checkbox" name="topping" value="'+O(t,'id')+'"> '+O(t,'name')+' +'+fmt(t.priceFen)+'</label>').join('')+'<button class="primary">加入购物车</button></form>').join('')+'</div>'
}
function cartView(){
 return section('购物车',cart.length?'<div class="stack">'+cart.map((l,i)=>'<div class="card row"><b>'+E(l.name)+'</b><span class="soft">'+E(l.spec)+' × '+l.qty+'</span><span class="price push">'+fmt(l.unit*l.qty)+'</span><button type="button" data-minus="'+i+'">减一份</button></div>').join('')+'<form id="checkout" class="card"><label>订单备注 <input name="note" maxlength="120" placeholder="如：少辣，不要葱"></label><button class="primary">'+(mode==='store'?'模拟收银':'提交订单并模拟付款')+' · '+fmt(cart.reduce((a,x)=>a+x.unit*x.qty,0))+'</button></form></div>':blank('还没选餐。选好规格和配菜后加入购物车。'))
}
function orderCards(xs,role){
 const next={paid:['preparing','开始制作'],preparing:['ready','通知取餐'],ready:['completed','完成订单']};
 return xs?.length?'<div class="stack">'+xs.map(o=>'<article class="card"><div class="row"><b>'+E(o.number||o.id)+'</b><span class="pill">'+state(o.status)+'</span><span class="soft">'+E(names(o.storeId))+' · '+(o.channel==='pos'?'线下收银':'顾客点单')+'</span><span class="price push">'+fmt(o.totalFen)+'</span></div><p class="soft">'+(o.items||[]).map(i=>E(i.name||i.productName||i.productId)+' × '+E(i.qty)+([i.sizeName,...(i.toppingNames||[])].filter(Boolean).length?'（'+E([i.sizeName,...(i.toppingNames||[])].filter(Boolean).join(' / '))+'）':'')).join('、')+'</p>'+(o.note?'<p class="soft">备注：'+O(o,'note')+'</p>':'')+'<div class="row">'+(role==='store'&&next[o.status]?'<button data-status="'+next[o.status][0]+'" data-id="'+O(o,'id')+'">'+next[o.status][1]+'</button>':'')+(role&&['paid','preparing','ready','completed'].includes(o.status)?'<button data-refund="'+O(o,'id')+'">模拟退款</button>':'')+(!role&&o.status==='pending_payment'?'<button data-pay="'+O(o,'id')+'">继续模拟付款</button>':'')+'</div></article>').join('')+'</div>':blank('暂无订单。')
}
function procurement(p){
 return '<form id="purchase" class="stack"><div class="grid">'+p.products.map(x=>'<div class="card"><h3>'+O(x,'name')+'</h3><p class="soft">'+O(x,'description')+'</p><p class="price">'+fmt(x.priceFen)+' / '+O(x,'unit')+'</p><label>订购量 <input class="count" type="number" min="0" max="99" step="1" inputmode="numeric" data-proc="'+O(x,'id')+'" value="'+(proc[x.id]||0)+'"></label><small>起订 '+O(x,'minimum')+' '+O(x,'unit')+'</small></div>').join('')+'</div><button class="primary">提交门店采购单</button></form><h3 class="pad">本店采购记录</h3>'+purchaseRows(p.orders)
}
function purchaseRows(xs){
 return xs?.length?'<div class="stack">'+xs.map(o=>'<div class="card row"><b>'+E(o.number||o.id)+'</b><span class="soft">'+E(names(o.storeId))+'</span><span class="pill">'+state(o.status)+'</span><span class="price push">'+fmt(o.totalFen)+'</span></div>').join('')+'</div>':blank('暂无采购单。')
}
function hqView(h){
 const b=h.banner||{};
 const ledger=Array.isArray(h.ledger)?h.ledger:[];
 const batches=Array.isArray(h.batches)?h.batches:[];
 const total=h.orders?.filter(x=>['paid','preparing','ready','completed'].includes(x.status)).reduce((a,x)=>a+x.totalFen,0)||0;
 return '<div class="row"><h1>总部运营</h1><label class="push">对账日期 <input type="date" id="date" value="'+E(h.date||date)+'"></label></div><div class="grid"><div class="card"><small>当日有效收银金额</small><h2 class="price">'+fmt(h.summary?.netSalesFen??total)+'</h2></div><div class="card"><small>当日订单</small><h2>'+E(h.orders?.length||0)+'</h2></div><div class="card"><small>预计次日结算日（模拟）</small><h2>'+O(h,'nextDate')+'</h2></div></div>'+section('各门店收银流水',ledger.length?'<div class="stack">'+ledger.map(x=>'<div class="card row"><b>'+E(names(x.storeId))+'</b><span>'+O(x,'orderNumber')+'</span><span class="pill">'+(x.type==='refund'?'退款':'收款')+'</span><span class="soft">'+O(x,'businessDate')+'</span><span class="price push">'+fmt(x.amountFen)+'</span></div>').join('')+'</div>':blank('所选账期没有流水。'))+section('订单明细',orderCards(h.orders,'hq'))+section('T+1 结算演示','<p class="soft">以账期筛选前序营业日的交易。总部门店流水可见不代表总部账户实收。</p><button class="primary" id="settle">运行今日模拟结算</button><div class="stack pad">'+(batches.length?batches.map(x=>'<div class="card row"><b>'+E(names(x.storeId))+'</b><span>'+E(x.date||x.settleDate||x.settlementDate||'')+'</span><span class="pill">'+state(x.status)+'</span><span class="price push">'+fmt(x.netFen??x.amountFen??x.totalFen)+'</span></div>').join(''):blank('暂无模拟结算批次。'))+'</div>')+section('工厂采购单',purchaseRows(h.procurement?.orders||h.procurement))+section('首页宣传管理','<form class="card banner-editor" id="banner">'+[['kicker','眉题'],['title','主标题'],['subtitle','副标题'],['cta','按钮文字']].map(([k,t])=>'<label>'+t+'<input required name="'+k+'" maxlength="80" value="'+O(b,k)+'"></label>').join('')+'<label><input type="checkbox" name="active" '+(b.active?'checked':'')+'> 展示宣传横幅</label><button class="primary">保存宣传</button></form>')
}
async function render(){
 document.querySelectorAll('[data-mode]').forEach(b=>b.classList.toggle('on',b.dataset.mode===mode));
 catalog=await api('/catalog?storeId='+encodeURIComponent(storeId));
 if(mode==='hq'){screen.innerHTML=hqView(await api('/hq?date='+encodeURIComponent(date||cDate()),null,'hq'));return}
 if(mode==='consumer'){
  orders=(await api('/orders?clientId='+encodeURIComponent(clientId))).orders;
  screen.innerHTML=hero(catalog.banner)+'<div class="row"><h2>选择门店</h2>'+storeSelect()+'<span class="soft">'+O(catalog.store,'address')+'</span></div>'+section('',menu())+cartView()+section('我的订单',orderCards(orders));
 }else{
  const [k,p]=await Promise.all([api('/orders?storeId='+encodeURIComponent(storeId),null,'store'),api('/procurement',null,'store')]);
  screen.innerHTML='<div class="row"><h1>门店工作台</h1>'+storeSelect()+'</div>'+section('厨房接单',orderCards(k.orders,'store'))+section('工厂采购商城',procurement(p))+'<details id="pos" class="pad" '+(posOpen?'open':'')+'><summary>线下柜台开单 · 模拟收银</summary>'+menu()+cartView()+'</details>';
 }
}
async function run(f){if(busy)return;busy=true;message.textContent='';try{const msg=await f();await render();message.textContent=msg||''}catch(e){message.textContent=e.message}finally{busy=false}}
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
 if(f.id==='purchase')return run(async()=>{const items=Object.entries(proc).filter(([,qty])=>qty>0).map(([productId,qty])=>({productId,qty}));if(!items.length)throw Error('请先填写采购数量。');await api('/procurement',{items,requestId:uuid()},'store');proc={};return '本店采购单已提交。'});
 if(f.id==='banner')return run(async()=>{await api('/hq/banner',Object.fromEntries([...fd.entries()].filter(([k])=>k!=='active').concat([['active',fd.has('active')]])),'hq');return '首页宣传已保存。'});
});
run(()=>{});

