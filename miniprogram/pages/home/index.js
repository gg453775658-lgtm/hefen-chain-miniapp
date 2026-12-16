const BASE='http://127.0.0.1:8787'
const stores=['longxu','wanxiu']
function request(path,method='GET',data) {return new Promise((resolve,reject)=>wx.request({url:BASE+path,method,data,timeout:5000,success:r=>r.statusCode>=200&&r.statusCode<300?resolve(r.data):reject(Object.assign(new Error((r.data||{}).error||'请求失败'),{code:(r.data||{}).code})),fail:reject}))}
const shops=['梧州龙圩店','梧州万秀店']
const catalog=[
{id:'classic',name:'招牌牛肉河粉',desc:'鲜牛肉 · 清汤 · 手切河粉',price:1800,icon:'🍜'},
{id:'chicken',name:'鲜鸡汤河粉',desc:'鸡肉 · 清鲜鸡汤 · 青菜',price:1600,icon:'🥣'},
{id:'stir',name:'干炒牛河',desc:'牛肉 · 豆芽 · 猛火快炒',price:2200,icon:'🥢'}]
const sizes=[{name:'标准份',price:0},{name:'加大份',price:300}]
const extras=[{name:'加牛肉',price:600},{name:'加卤蛋',price:200},{name:'加青菜',price:300}]
const yuan=n=>(n/100).toFixed(2)
const banner={title:'今天，吃碗好河粉',subtitle:'梧州风味 · 现点现做'}
Page({
 data:{shops,online:false,loading:true,busy:false,stockBlocked:false,stockError:'',menuStale:false,catalog:catalog.map(x=>({...x,display:yuan(x.price)})),sizes,extras,banner,shop:0,cart:[],orders:[],total:'0.00',count:0,tab:'menu',config:null},
 onLoad(){const orders=wx.getStorageSync('hefen-demo-orders-v1'); this.localOrders=Array.isArray(orders)?orders:[]; this.setData({orders:this.localOrders}); this.client=wx.getStorageSync('hefen-client-v1')||('wx-'+Date.now()+'-'+Math.random().toString(36).slice(2));wx.setStorageSync('hefen-client-v1',this.client);this.loadCatalog()},
 onShow(){if(this.client&&!this.data.loading&&!this.data.busy)this.loadCatalog()},
 async loadCatalog(){
  const shop=this.data.shop, token=(this.catalogToken||0)+1;this.catalogToken=token;
  this.setData({loading:true,config:null});
  try {
   const r=await request('/api/catalog?storeId='+stores[shop]);if(token!==this.catalogToken)return false;
   this.products=r.products.map(p=>({...p,soldOut:p.available===false||(Array.isArray(p.sizes)&&p.sizes.every(s=>s.available===false)),price:p.priceFen,desc:p.description,icon:'🍜',display:yuan(p.priceFen)}));
   this.setData({online:true,menuStale:false,loading:false,catalog:this.products,banner:r.banner});
   this.editCart(this.data.cart);this.refreshOrders();return true;
  } catch(e) {
   if(token!==this.catalogToken)return false;
   if(this.data.online){this.setData({loading:false,menuStale:true});return false;}
   this.products=null;this.setData({online:false,menuStale:false,loading:false,catalog:catalog.map(p=>({...p,display:yuan(p.price)})),banner});return false;
  }
 },
 async refreshOrders(){try{const r=await request('/api/orders?clientId='+encodeURIComponent(this.client));this.setData({orders:[...r.orders.map(o=>({id:o.number||o.id,time:new Date(o.createdAt).toLocaleString(),status:o.status,shop:shops[stores.indexOf(o.storeId)],total:yuan(o.totalFen),lines:o.items.map((i,n)=>({key:n,name:i.name||i.productName||i.productId,qty:i.qty,options:[i.sizeName,...(i.toppingNames||[])].filter(Boolean).join(' · ')}))})),...this.localOrders]})}catch(e){}},
 setShop(shop){this.products=null;this.setData({shop,config:null,cart:[],count:0,total:'0.00',online:false,menuStale:false,stockBlocked:false,stockError:'',loading:true,catalog:[]});this.loadCatalog()},
 tab(e){if(this.data.busy)return;const tab=e.currentTarget.dataset.tab;this.setData({tab,config:null});if(tab==='menu'&&!this.data.loading)this.loadCatalog()},
 chooseShop(e){if(this.data.busy)return;const shop=Number(e.detail.value); if(shop===this.data.shop)return
  if(!this.data.cart.length)return this.setShop(shop)
  wx.showModal({title:'切换门店？',content:'购物袋会清空。',success:r=>{if(r.confirm)this.setShop(shop)}})},
 open(e){if(this.data.loading||this.data.menuStale)return;const item=(this.products||catalog).find(x=>x.id===e.currentTarget.dataset.id);if(item&&!item.soldOut){const sizeList=item.sizes?item.sizes.map(x=>({...x,price:x.priceFen})):sizes;const extraList=item.toppings?item.toppings.map(x=>({...x,price:x.priceFen})):extras;this.setData({sizes:sizeList,extras:extraList});this.formatConfig({item,size:sizeList.findIndex(s=>s.available!==false),extra:[],display:yuan(item.price)})}},
 close(){this.setData({config:null})},
 formatConfig(c){c.display=yuan(c.item.price+this.data.sizes[c.size].price+c.extra.reduce((s,i)=>s+this.data.extras[i].price,0));this.setData({config:c})},
 size(e){const c=this.data.config;const i=Number(e.currentTarget.dataset.i);if(c&&this.data.sizes[i]&&this.data.sizes[i].available!==false)this.formatConfig({...c,size:i})},
 extra(e){const c=this.data.config;if(c)this.formatConfig({...c,extra:e.detail.value.map(Number)})},
 editCart(cart){cart=cart.map(x=>{if(!this.products)return x;const p=this.products.find(y=>y.id===x.id);return {...x,unavailable:!p||p.soldOut||!p.sizes.some(s=>s.id===x.sizeId&&s.available!==false)}});this.setData({cart,stockBlocked:cart.some(x=>x.unavailable),count:cart.reduce((s,x)=>s+x.qty,0),total:yuan(cart.reduce((s,x)=>s+x.unit*x.qty,0))})},
 add(){const c=this.data.config;if(!c||this.data.menuStale||this.data.loading||this.data.sizes[c.size].available===false)return;this.setData({stockError:''});const sorted=[...c.extra].sort();const key=[c.item.id,c.size,...sorted].join(':');const unit=c.item.price+this.data.sizes[c.size].price+sorted.reduce((s,i)=>s+this.data.extras[i].price,0);const existing=this.data.cart.find(x=>x.key===key);if(existing&&existing.qty>=20)return wx.showToast({title:'每规格最多20份',icon:'none'})
 const cart=existing?this.data.cart.map(x=>x.key===key?{...x,qty:x.qty+1,subtotal:yuan(x.unit*(x.qty+1))}:x):[...this.data.cart,{key,id:c.item.id,name:c.item.name,options:[this.data.sizes[c.size].name,...sorted.map(i=>this.data.extras[i].name)].join(' · '),size:c.size,extra:sorted,sizeId:this.data.sizes[c.size].id,toppingIds:sorted.map(i=>this.data.extras[i].id),unit,qty:1,subtotal:yuan(unit)}];this.editCart(cart);this.close();wx.showToast({title:'已加入购物袋',icon:'none'})},
 quantity(e){if(this.data.busy)return;const {key,by}=e.currentTarget.dataset;this.setData({stockError:''});const cart=this.data.cart.map(x=>{if(key!==x.key||(x.unavailable&&Number(by)>0))return x;const qty=Math.min(20,x.qty+Number(by));return {...x,qty,subtotal:yuan(qty*x.unit)}}).filter(x=>x.qty>0);this.editCart(cart)},
 order(){if(!this.data.cart.length||this.data.busy||this.data.loading||this.data.menuStale||this.data.stockBlocked||this.data.stockError)return
  wx.showModal({title:'确认模拟下单',content:this.data.online?'写入演示后台，不会真实扣款。':'仅本设备留存，不会同步收银流水。',success:async r=>{if(!r.confirm||!this.data.cart.length||this.data.busy||this.data.loading||this.data.menuStale||this.data.stockBlocked||this.data.stockError)return;
  if(this.data.online){this.setData({busy:true});try{const body={storeId:stores[this.data.shop],clientId:this.client,items:this.data.cart.map(i=>({productId:i.id,sizeId:i.sizeId,toppingIds:i.toppingIds,qty:i.qty}))};const key=JSON.stringify(body);if(!this.pending||this.pending.key!==key)this.pending={key,requestId:'wx-order-'+Date.now()+'-'+Math.random().toString(36).slice(2)};const order=await request('/api/orders','POST',{...body,requestId:this.pending.requestId});await request('/api/orders/'+encodeURIComponent(order.id)+'/pay','POST',{clientId:this.client});this.pending=null;this.editCart([]);this.setData({tab:'orders',stockError:''});await this.loadCatalog();wx.showToast({title:'模拟订单已生成',icon:'none'})}catch(e){if(/库存|售罄|余量|insufficient.*stock|sold.out/i.test(e.message||'')||e.code==='INSUFFICIENT_STOCK'){this.setData({stockError:'门店余量有变，请调整购物袋数量后再试。'});await this.loadCatalog();wx.showModal({title:'库存不足',content:e.message==='请求失败'?this.data.stockError:e.message,showCancel:false})}else wx.showToast({title:'未完成，请重试',icon:'none'})}finally{this.setData({busy:false})}return}
  const d=new Date();const orders=[{id:'D'+d.getTime(),time:d.toLocaleString(),shop:shops[this.data.shop],total:this.data.total,lines:this.data.cart},...this.localOrders].slice(0,100)
  try{wx.setStorageSync('hefen-demo-orders-v1',orders)}catch(e){return wx.showToast({title:'订单未保存，请重试',icon:'none'})}
  this.localOrders=orders;this.editCart([]);this.setData({orders,tab:'orders'});wx.showToast({title:'模拟订单已生成',icon:'none'})}})}
})
