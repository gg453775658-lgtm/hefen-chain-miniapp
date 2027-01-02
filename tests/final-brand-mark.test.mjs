import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const file = p => new URL('../' + p, import.meta.url);
const text = p => readFileSync(file(p), 'utf8');
const url = '/art/xunwei-final.png';
test('brand mark: one canonical 275×270 owner-supplied PNG exposed at one explicit static path', () => {
  const bytes = readFileSync(file('miniprogram' + url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '6cde2d6209bd3712d4dc25244ab74ef38f0c9f6ffe093cfe8c7e6fc551e0496f');
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [275,270]);
  assert.ok(text('server/index.mjs').includes("['/art/xunwei-final.png', ['miniprogram/art/xunwei-final.png', 'image/png']]"));
});
test('all three web headers and the customer illustration seal use the canonical uncut mark', () => {
  for (const page of ['index','store','hq']) {
    const html = text('web/' + page + '.html');
    assert.ok(html.includes('<img class="brand-mark" src="' + url + '"'));
    assert.doesNotMatch(html, />浔</);
  }
  assert.match(text('web/styles.css'), /\.brand-mark\{[^}]*height:auto;[^}]*object-fit:contain;/);
  const shared = text('web/common.js');
  assert.ok(shared.includes('<image href="' + url + '"'));
  assert.ok(shared.includes('preserveAspectRatio="xMidYMid meet"'));
  assert.doesNotMatch(shared, />浔<\/text>/);
});
test('both native home mark placements preserve the complete image', () => {
  const markup = text('miniprogram/pages/home/index.wxml');
  const matches = [...markup.matchAll(/<image\s+[^>]*src="\/art\/xunwei-final\.png"[^>]*>/g)];
  assert.equal(matches.length, 2);
  for (const [tag] of matches) assert.match(tag, /mode="aspectFit"/);
  assert.doesNotMatch(markup, />浔</);
});
