// Re-running Verify must keep enrichment values and say which leads lost them (Riley, 2026-12-08).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryEnrichment, gapLine } from '../src/stages/verify.js';

const header = ['Email', 'Domain', 'Email Type'];
test('values carry by email from both tabs, by domain when one value; new companies are counted as gaps', () => {
  const old = {
    'Final Direct': [['Email', 'Domain', 'Email Type', 'HERO_PRODUCT'], ['a@x.com', 'x.com', 'Direct', 'linen shirts']],
    // Before the fix, Final Generic values were never read once Final Direct had the same column.
    'Final Generic': [['Email', 'Domain', 'Email Type', 'HERO_PRODUCT'], ['info@y.com', 'y.com', 'Generic', 'throw blankets']],
  };
  const r = carryEnrichment(old, header, [
    ['Final Direct', [['a@x.com', 'x.com', 'Direct'], ['b@x.com', 'x.com', 'Direct']]],
    ['Final Generic', [['info@y.com', 'y.com', 'Generic'], ['hello@z.com', 'z.com', 'Generic']]],
  ]);
  assert.deepEqual(r.extra, ['HERO_PRODUCT']);
  assert.deepEqual(r.tabs[0][1].map((row) => row[3]), ['HERO_PRODUCT', 'linen shirts', 'linen shirts']);
  assert.deepEqual(r.tabs[1][1].map((row) => row[3]), ['HERO_PRODUCT', 'throw blankets', '']);
  assert.deepEqual(r.gaps, { HERO_PRODUCT: 1 });
  assert.match(gapLine(r.gaps), /\{HERO_PRODUCT\} empty for 1 lead \(new since Enrichment\): run Enrichment again/);
  assert.equal(gapLine({}), '');
  assert.equal(gapLine(undefined), '');
});
