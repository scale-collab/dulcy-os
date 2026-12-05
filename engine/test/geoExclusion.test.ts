import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excludedStates, withGeoExclusions } from '../src/leadlist/geoExclusion.js';

test('"outside Florida and Georgia" excludes FL and GA', () => {
  assert.deepEqual(excludedStates('US jewelry brands headquartered outside Florida and Georgia, 1-100 employees').sort(), ['FL', 'GA']);
  assert.deepEqual(excludedStates('Retailers excl. FL/GA').sort(), ['FL', 'GA']);
  assert.deepEqual(excludedStates('Agencies not based in New York or New Jersey').sort(), ['NJ', 'NY']);
  assert.deepEqual(excludedStates('Brands except for Oregon, Texas and North Carolina').sort(), ['NC', 'OR', 'TX']);
});

test('a plain include sentence excludes nothing', () => {
  assert.deepEqual(excludedStates('Jewelry brands in Florida and Georgia'), []);
  assert.deepEqual(excludedStates('Brands outside the box thinking in Texas'), []);
});

test('MJJ excl. FL/GA: state [FL, GA] moves to negate_state', () => {
  const r = withGeoExclusions({ country: ['US'], state: ['FL', 'GA'], employee_range: '1,100' }, 'US jewelry brands headquartered outside Florida and Georgia');
  assert.equal(r.filters.state, undefined);
  assert.deepEqual([...(r.filters.negate_state as string[])].sort(), ['FL', 'GA']);
  assert.deepEqual(r.filters.country, ['US']);
  assert.equal(r.changed.length, 1);
});

test('included states the sentence does not exclude stay', () => {
  const r = withGeoExclusions({ state: ['TX', 'FL'] }, 'Southern brands in Texas, outside Florida');
  assert.deepEqual(r.filters.state, ['TX']);
  assert.deepEqual(r.filters.negate_state, ['FL']);
});

test('no exclusion in the sentence leaves the filters untouched', () => {
  const f = { state: ['FL', 'GA'] };
  assert.equal(withGeoExclusions(f, 'Jewelry brands in Florida and Georgia').filters, f);
});
