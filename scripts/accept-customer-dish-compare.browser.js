// Final acceptance: paste in the isolated local demo customer page DevTools console.
// Reads labels, changes comparison selectors and restores them; never submits a form.
(() => {
  'use strict';
  const assert = (condition, note) => { if (!condition) throw new Error(note); };
  const details = document.querySelector('#screen [data-dish-compare]');
  const cards = [...document.querySelectorAll('#screen form.product-card')];
  assert(details, 'Open the local demo customer menu first');
  if (cards.length < 2) {
    assert(details.hidden, 'Comparison must be hidden with fewer than two dishes');
    return { case: 'sparse menu', dishes: cards.length };
  }
  assert(!details.hidden, 'Comparison should be available');
  const [left, right] = details.querySelectorAll('select');
  const original = [left.value, right.value];
  const chosen = () => cards.map(c => [...c.elements].map(e => [e.name,e.value,e.checked,e.disabled]));
  const before = JSON.stringify(chosen());
  const set = (el, value) => { el.value = value; el.dispatchEvent(new Event('change',{bubbles:true})); };
  const field = key => [...details.querySelectorAll('[data-compare-field="' + key + '"]')].map(n => n.textContent);
  const verify = () => {
    assert(left.value !== right.value, 'Two columns cannot show one product');
    for (const [side, el] of [left,right].entries()) {
      const card = cards.find(c => c.dataset.id === el.value);
      assert(card && field('name')[side] === el.selectedOptions[0].textContent, 'Incorrect product heading');
      assert(field('state')[side] === (card.classList.contains('is-sold-out') ? '菜品已售罄' : '见本店点单卡'), 'Incorrect menu status');
      assert(field('sizes')[side] && field('toppings')[side], 'Empty comparison field');
    }
  };
  try {
    verify();
    set(left, original[1]); verify();
    assert(right.value === original[0], 'Choosing peer must swap both dishes');
    for (const opt of [...right.options]) { set(right, opt.value); verify(); }
    assert(JSON.stringify(chosen()) === before, 'Comparison changed a product form');
  } finally {
    set(left, original[0]); set(right, original[1]);
  }
  return { case: 'two-column comparison, swap, form preservation', dishes: cards.length };
})();
