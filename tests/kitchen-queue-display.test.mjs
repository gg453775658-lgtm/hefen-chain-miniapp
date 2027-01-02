import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../web/common.js', import.meta.url),'utf8'),context);
const {orderCards} = context.HF;
const sample = (status, suffix) => ({
  id:'demo-' + suffix,number:'[示例] ' + suffix, pickupNo:'示例-' + suffix,
  status, storeId:'demo', diningType:'dine_in', tableNo:'示例桌',
  items:[{name:'示例河粉',sizeName:'示例大碗',toppingNames:['示例配菜'],qty:2}],
  note:'[示例] <不要香菜>',totalFen:1000,createdAt:'2026-01-01T00:00:00Z'
});
const rows = [sample('ready','R'),sample('paid','P1'),sample('completed','C'),sample('paid','P2'),sample('preparing','M'),sample('pending_payment','U')];
const kitchen = html => html.slice(0,html.indexOf('<div class="grid">'));
const stage = (html,status) => html.match(new RegExp('data-stage="' + status + '"[\\s\\S]*?</details>'))?.[0];

test('existing snapshot renders only active stages and exact counts; original cards remain', () => {
  const before=JSON.stringify(rows);
  const html=orderCards(rows,'store',()=> '[示例] 门店',()=>true);
  const snapshot=kitchen(html);
  const paid=stage(snapshot,'paid'), making=stage(snapshot,'preparing'), ready=stage(snapshot,'ready');
  assert.ok(paid && making && ready);
  assert.match(paid, /2 单/);
  assert.ok(paid.indexOf('示例-P1') < paid.indexOf('示例-P2'));
  assert.match(making,/1 单/); assert.match(making,/示例-M/);
  assert.match(ready,/1 单/); assert.match(ready,/示例-R/);
  assert.doesNotMatch(snapshot,/示例-[CU]/);
  assert.match(paid,/示例河粉 × 2（示例大碗 \/ 示例配菜）/);
  assert.match(paid,/&lt;不要香菜&gt;/);
  assert.doesNotMatch(snapshot,/<不要香菜>|<button|data-status=|data-refund=|class="price"/);
  assert.match(html, /后厨制作纸单预览（未打印）/);
  assert.match(html, /data-status="preparing"/);
  assert.match(html, /示例-C/); assert.match(html,/示例-U/);
  assert.equal(JSON.stringify(rows),before);
});

test('empty stages explicit; other role and customer rendering has no stage queue', () => {
  const html=orderCards([],'store',()=> '[示例] 门店');
  for (const key of ['paid','preparing','ready']) assert.match(stage(html,key),/本阶段暂无订单/);
  assert.doesNotMatch(orderCards(rows,null,()=> '[示例] 门店'),/class="kds-queue"/);
  assert.doesNotMatch(orderCards(rows,'hq',()=> '[示例] 门店'),/class="kds-queue"/);
});
