import { createPilot } from './model.mjs';
const p=createPilot({holidays:['2026-12-21']});
for(const [id,scene,channel,amountFen] of [['HF-001','franchise','mini',2800],['HF-002','franchise','counter',1900],['HF-003','hq','counter',2200],['CG-001','procurement','b2b',9500]]){
 const o=p.open({id,scene,channel,amountFen});
 const e={orderId:id,merchant:o.merchant,amountFen,currency:'CNY',txId:'MOCK-'+id,tradeDate:'2026-12-18'};
 p.pay(e,p.sign(e));p.pay(e,p.sign(e));
}
p.refund({id:'RET-1',orderId:'HF-001',amountFen:800,date:'2026-12-18'});
p.advance('2026-12-22');
for(const scene of ['franchise','hq','procurement']){
 const b=p.payout({id:scene+'-01',scene,date:'2026-12-22'});
 if(scene==='franchise')p.bankCredit({batchId:b.id,bank:b.bank,amountFen:b.amountFen-1,proofId:'MOCK-DIFF'});
 p.bankCredit({batchId:b.id,bank:b.bank,amountFen:b.amountFen,proofId:'MOCK-BANK-'+scene});
}
console.log('仅本地模拟；无真实渠道、账户、付款码、转账或回单。\n12月18日交易，演示配置周末及21日不结算，22日才可出款。');
const labels={franchise:'独立加盟门店',hq:'总部直营门店',procurement:'工厂采购'};
for(const e of p.audit()){
 if(e.type==='收款')console.log('总部看账',e.id,labels[e.scene],e.merchant,(e.amountFen/100).toFixed(2)+'元');
 if(e.type==='退款')console.log('退款',e.orderId,(e.amountFen/100).toFixed(2)+'元');
 if(e.type==='批次')console.log('模拟支付机构发起',labels[e.scene],e.bank,(e.amountFen/100).toFixed(2)+'元');
 if(e.type==='对账差异')console.log('错误金额回单进入差异队列，未标到账');
 if(e.type==='银行回单')console.log('模拟银行确认',labels[e.scene],e.proofId,(e.amountFen/100).toFixed(2)+'元');
}
