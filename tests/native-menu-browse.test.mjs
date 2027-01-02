import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const dir = new URL('../miniprogram/pages/home/', import.meta.url);
const js = readFileSync(new URL('index.js', dir), 'utf8');
const markup = readFileSync(new URL('index.wxml', dir), 'utf8');
const wxs = readFileSync(new URL('menu-browse.wxs', dir), 'utf8');
function view() {
  let page;
  // Native Page config and WXS functions execute in an isolated JS VM.
  // No network or storage object is installed; these controls are presentation only.
  vm.runInNewContext(js, {Page: p => { page = p; }});
  const module = {exports:{}};
  vm.runInNewContext(wxs, {module});
  const data = structuredClone(page.data);
  const model = {data, setData: update => Object.assign(data, structuredClone(update))};
  return {model, page, browse: module.exports};
}
const ids = xs => Array.from(xs, x => x.id);
const input = value => ({detail:{value}});
const category = value => ({currentTarget:{dataset:{category:value}}});

test('actual native menu fallback: categories, search by dish or topping, intersection and clear are view-only', () => {
  const {model, page, browse} = view();
  const d = model.data;
  const before = structuredClone(d);
  const list = () => browse.items(d.catalog,d.menuBrowse);
  assert.deepEqual(Array.from(browse.categories(d.catalog)), ['招牌汤粉','梧州干捞']);
  assert.equal(list().length,4);
  page.browseCategory.call(model,category('梧州干捞'));
  assert.deepEqual(ids(list()),['sour-pho']);
  page.browseInput.call(model,input('  番茄  '));
  assert.equal(list().length,0);
  page.browseCategory.call(model,category(''));
  assert.deepEqual(ids(list()),['tomato-pho']);
  page.browseInput.call(model,input('加牛肉'));
  assert.deepEqual(ids(list()),['beef-pho','tomato-pho','sour-pho']);
  page.clearBrowse.call(model);
  assert.equal(list().length,4);
  assert.deepEqual(d,before);
});

test('derived catalog renders the live subset and preserves exact current references/availability', () => {
  const {model, page, browse} = view();
  const d = model.data;
  page.browseInput.call(model,input('菌菇'));
  const item = {...d.catalog[3],soldOut:true,manualSoldOut:true};
  d.catalog = [item];
  const result = browse.items(d.catalog,d.menuBrowse);
  assert.equal(result[0],item);
  assert.equal(result[0].soldOut,true);
  assert.equal(result[0].manualSoldOut,true);
  assert.equal(browse.items([],d.menuBrowse).length,0);
  assert.deepEqual(Array.from(browse.categories([])),[]);
  assert.match(markup,/wx:for="{{browse\.items\(catalog, menuBrowse\)}}" wx:key="id"/);
  assert.match(markup,/disabled="{{loading \|\| menuStale \|\| !storeOpen \|\| item\.soldOut}}"/);
  assert.match(markup,/data-id="{{item\.id}}"\s+bindtap="open"/);
  assert.match(js,/catalog: \[\],\s+menuBrowse: \{ query: '', term: '', category: '' \}/);
});

test('native dish comparison swaps columns and preserves all non-comparison data', () => {
  const {model, page, browse} = view();
  const d = model.data;
  d.loading = false;
  const before = structuredClone(d);
  page.toggleDishCompare.call(model);
  assert.equal(d.compareDishes.open, true);
  const choose = (side, value) => page.chooseCompareDish.call(model, {currentTarget:{dataset:{side}},detail:{value}});
  choose(0, '1');
  assert.deepEqual(d.compareDishes.indices,[1,0]);
  choose(1, '2');
  assert.deepEqual(d.compareDishes.indices,[1,2]);
  const current = structuredClone(d.compareDishes);
  choose(0, '99'); choose(3, '0'); choose(0, '0.3');
  assert.deepEqual(d.compareDishes,current);
  assert.equal(browse.optionNames([{name:'卤蛋',available:false},{name:'牛肉',available:true}],'未列可选配菜'),'卤蛋（已售罄）、牛肉');
  assert.equal(browse.optionNames([],'未列可选配菜'),'未列可选配菜');
  page.toggleDishCompare.call(model);
  const after = structuredClone(d);
  delete before.compareDishes;
  delete after.compareDishes;
  assert.deepEqual(after,before);
  assert.match(markup,/catalog.length >= 2 &amp;&amp; !loading/);
  assert.match(markup,/range="{{catalog}}" range-key="name"/);
  assert.match(js,/catalog: this.products,\s+compareDishes: \{ open: false, indices: \[0, 1\] \}/);
  assert.match(js,/catalog: \[\],\s+menuBrowse: \{ query: '', term: '', category: '' \},\s+compareDishes: \{ open: false, indices: \[0, 1\] \}/);
});

test('native empty catalogue notice only appears for a synced, open store with no dishes', () => {
  const line = markup.split('\n').find(line => line.includes('本店暂未展示菜品'));
  assert.ok(line, 'empty catalogue must not present a blank menu');
  assert.match(line, /切换门店/);
  const guard = line.match(/wx:if="{{([^}]+)}}"/)[1].replaceAll('&amp;', '&');
  const visible = override => vm.runInNewContext(guard, {
    online: true, loading: false, menuStale: false, storeOpen: true, catalog: [], ...override
  });
  assert.equal(visible({}), true);
  for (const state of [{loading:true}, {online:false}, {menuStale:true}, {storeOpen:false},
    {catalog:[{id:'existing'}], menuBrowse:{query:'no match'}}]) {
    assert.equal(visible(state), false);
  }
});
