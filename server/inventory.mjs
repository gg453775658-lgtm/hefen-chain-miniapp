import {requireThat,Fault,stores,supplies} from './model.mjs';

const HOLD_MS=15*60*1000;
const RICE_PER_CASE_GRAMS=10000;
const BASE_STOCK={longxu:1500, wanxiu:1000};
const gramsPerBowl=size=>size==='large'?300:200;

function row(state,storeId){
  requireThat(stores.some(store=>store.id===storeId),'库存门店不存在',404);
  state.inventory??={};
  return state.inventory[storeId]??={riceGrams:BASE_STOCK[storeId]??0,holds:{},receipts:{},supplies:{},movements:[]};
}
function prune(r,now){
  for(const [id,hold] of Object.entries(r.holds))if(hold.expiresAt<=now.getTime())delete r.holds[id];
}
const heldGrams=(r,now)=>Object.values(r.holds).filter(h=>h.expiresAt>now.getTime()).reduce((n,h)=>n+h.grams,0);
const availableGrams=(r,now)=>r.riceGrams-heldGrams(r,now);
const consumeGrams=order=>order.items.reduce((sum,line)=>sum+gramsPerBowl(line.sizeId)*line.qty,0);
function stockError(message){
  const error=new Fault(message,409);
  error.code='INSUFFICIENT_STOCK';
  throw error;
}
export function pendingExpired(order,now){
  return order.status==='pending_payment'&&Date.parse(order.createdAt)+HOLD_MS<=now.getTime();
}
export function reserveRetail(state,order,now){
  if(order.status!=='pending_payment')return;
  requireThat(!pendingExpired(order,now),'订单已过库存保留时间，请重新下单',409);
  const inventory=row(state,order.storeId);
  prune(inventory,now);
  if(inventory.holds[order.id])return;
  const grams=consumeGrams(order);
  if(grams>availableGrams(inventory,now))stockError('门店河粉库存不足或规格已售罄，请刷新菜单后修改数量');
  inventory.holds[order.id]={grams,expiresAt:Date.parse(order.createdAt)+HOLD_MS};
}
export function consumeRetail(state,order,now){
  if(order.status!=='pending_payment')return;
  reserveRetail(state,order,now);
  const inventory=row(state,order.storeId), hold=inventory.holds[order.id];
  if(!hold || inventory.riceGrams<hold.grams)stockError('门店库存状态发生变化，请重新下单');
  inventory.riceGrams-=hold.grams;
  delete inventory.holds[order.id];
  inventory.movements.push({kind:'retail_debit',orderId:order.id,number:order.number,grams:-hold.grams,at:now.toISOString()});
}
export function acceptProcurementStock(state,order,items,now){
  const inventory=row(state,order.storeId);
  prune(inventory,now);
  if(inventory.receipts[order.id])return false;
  inventory.receipts[order.id]=true;
  for(const line of items){
    if(line.acceptedQty<=0)continue;
    let grams=0;
    if(line.productId==='rice-pho'){
      grams=line.acceptedQty*RICE_PER_CASE_GRAMS;
      inventory.riceGrams+=grams;
    }else{
      inventory.supplies[line.productId]=(inventory.supplies[line.productId]||0)+line.acceptedQty;
    }
    inventory.movements.push({kind:'supply_receipt',orderId:order.id,number:order.number,productId:line.productId,qty:line.acceptedQty,grams,at:now.toISOString()});
  }
  return true;
}
export function inventoryView(state,storeId,now){
  const r=row(state,storeId);
  return {storeId,riceGrams:r.riceGrams,heldRiceGrams:heldGrams(r,now),availableRiceGrams:availableGrams(r,now),supplies:supplies.filter(x=>x.id!=='rice-pho').map(x=>({productId:x.id,name:x.name,qty:r.supplies[x.id]||0,unit:x.unit})),movements:r.movements.slice(-30).reverse()};
}
export function visibleCatalog(state,storeId,products,now){
  const stockGrams=inventoryView(state,storeId,now).availableRiceGrams;
  const menu=products.map(product=>{
    const sizes=product.sizes.map(size=>({...size,available:stockGrams>=gramsPerBowl(size.id)}));
    return {...product,sizes,available:sizes.some(s=>s.available)};
  });
  return {products:menu,stockGrams};
}
