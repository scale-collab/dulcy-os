import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noDashes, noDashesDeep } from '../src/noDashes.js';

test('no dashes: long and short dashes, ranges, bullets; hyphens in words stay', () => {
  assert.equal(noDashes('Share it here—I’ll reply.'), 'Share it here, I’ll reply.');
  assert.equal(noDashes('Most problems start pre-launch — in the list.'), 'Most problems start pre-launch, in the list.');
  assert.equal(noDashes('We send 10–15 emails per inbox'), 'We send 10 to 15 emails per inbox');
  assert.equal(noDashes('Mon–Thu only'), 'Mon to Thu only');
  assert.equal(noDashes('- Verify every email\n- Spam check'), '• Verify every email\n• Spam check');
  assert.equal(noDashes('Cold email - done right'), 'Cold email, done right');
  assert.equal(noDashes('A follow-up and a 1-page guide'), 'A follow-up and a 1-page guide');
  assert.equal(noDashes('It works—.'), 'It works.');
  assert.deepEqual(noDashesDeep({ a: ['x—y'], n: 3, b: { c: '1–2' } }), { a: ['x, y'], n: 3, b: { c: '1 to 2' } });
});

test('no dashes, light (agents\' structured answers): long and short dashes go, names with " - " stay', () => {
  assert.equal(noDashes('Dental - Direct Emails', { light: true }), 'Dental - Direct Emails');
  assert.equal(noDashes('Thanks\u2014talk soon', { light: true }), 'Thanks, talk soon');
  assert.equal(noDashes('Mon\u2013Fri, 9\u20135', { light: true }), 'Mon to Fri, 9 to 5');
  assert.deepEqual(noDashesDeep({ name: 'A - Generic Emails', why: 'Big\u2014enough' }, { light: true }), { name: 'A - Generic Emails', why: 'Big, enough' });
});
