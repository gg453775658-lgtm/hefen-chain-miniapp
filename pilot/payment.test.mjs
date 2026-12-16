import test from 'node:test';
import assert from 'node:assert/strict';
import { createPilot } from './model.mjs';
const friday='2026-12-18',tuesday='2026-12-22';
const setup=()=>createPilot({holidays:['2026-12-21']});
function book(p,id='f',scene='franchise',channel='mini',amountFen=4000){
 const o=p.open({id,scene,channel,amountFen});
 const e={orderId:id,merchant:o.merchant,amountFen,currency:'CNY',txId:'T-'+id,tradeDate:friday};
 return [e,o];
}
function paid(p,...args){const [e]=book(p,...args);p.pay(e,p.sign(e));return e;}
test('工作日、节假日和补班日支持独立配置',()=>{
 assert.equal(setup().nextWork(friday),tuesday);
 assert.equal(createPilot({workingWeekend:['2026-12-19']}).nextWork(friday),'2026-12-19');
});
test('错签名、错商户和错金额均拒绝；回执重放仅记一次',()=>{
 const p=setup(),[e]=book(p);
 assert.throws(()=>p.pay(e,'0'.repeat(64)),/签名/);
 for(const patch of [{merchant:'HQ-MOCK'},{amountFen:2}]){
  const bad={...e,...patch}; assert.throws(()=>p.pay(bad,p.sign(bad)),/不匹配/);
 }
 p.pay(e,p.sign(e));p.pay(e,p.sign(e));
 assert.equal(p.audit().length,1);
});
test('加盟、直营和B2B走各自账户；退款前置抵减；划拨不等于到账',()=>{
 const p=setup();
 paid(p,'f');paid(p,'p','franchise','counter',2000);paid(p,'h','hq','counter',3000);paid(p,'c','procurement','b2b',10000);
 p.refund({id:'a',orderId:'f',amountFen:1000,date:friday});
 p.advance('2026-12-21');
 assert.throws(()=>p.payout({id:'B',scene:'franchise',date:'2026-12-21'}));
 p.advance(tuesday);
 const f=p.payout({id:'F',scene:'franchise',date:tuesday});
 assert.equal(f.amountFen,5000);assert.equal(f.bank,'FRANCHISE-BANK-MOCK');
 assert.equal(p.payout({id:'H',scene:'hq',date:tuesday}).amountFen,3000);
 assert.equal(p.payout({id:'C',scene:'procurement',date:tuesday}).amountFen,10000);
 assert.equal(f.stage,'渠道已划拨待银行确认');
 assert.equal(p.bankCredit({batchId:'F',bank:'HQ-BANK-MOCK',amountFen:5000,proofId:'A'}),null);
 assert.equal(p.bankCredit({batchId:'F',bank:f.bank,amountFen:4900,proofId:'A'}),null);
 assert.equal(p.bankCredit({batchId:'F',bank:f.bank,amountFen:5000,proofId:'A'}).stage,'模拟银行已确认');
 p.bankCredit({batchId:'F',bank:f.bank,amountFen:5000,proofId:'A'});
 assert.equal(p.audit().filter(e=>e.type==='银行回单').length,1);
});
test('结算后退款只抵同主体下一可结批次，不更改旧回单',()=>{
 const p=setup();paid(p,'old');p.advance(tuesday);
 const old=p.payout({id:'O',scene:'franchise',date:tuesday});
 p.bankCredit({batchId:'O',bank:old.bank,amountFen:4000,proofId:'O-PROOF'});
 p.refund({id:'r',orderId:'old',amountFen:1500,date:tuesday});
 paid(p,'new','franchise','mini',2200);
 p.advance('2026-12-23');
 const next=p.payout({id:'NEXT',scene:'franchise',date:'2026-12-23'});
 assert.equal(next.amountFen,700);
 assert.equal(p.payout({id:'O',scene:'franchise',date:tuesday}).amountFen,4000);
});
test('划拨前全额退款不留下待出款订单',()=>{
 const p=setup();paid(p);p.advance(tuesday);
 p.refund({id:'FULL',orderId:'f',amountFen:4000,date:tuesday});
 assert.equal(p.orders()[0].stage,'退款冲销无需出款');
 assert.throws(()=>p.payout({id:'ZERO',scene:'franchise',date:tuesday}));
});
