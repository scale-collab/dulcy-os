import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientWhy, despin, industriesOf, subjectText } from '../src/hq/campaignAudience.js';

test('clientWhy: an engine plan shows only its market opportunity, never other clients or proof notes', () => {
  const plan = "What we learned: \nLearned from: [Lead FLO Marketing] Varied (1 per 234)\nMarket opportunity: Cash treatments, so one consult is real money.\nOffer: Free month.\nProof: NONE FOUND ... off-limits per Alex's brief.\n";
  assert.equal(clientWhy(plan), 'Cash treatments, so one consult is real money.');
  assert.equal(clientWhy('Learned from: x\nOffer: y'), '');
  assert.equal(clientWhy('We want more bakery orders before Christmas.'), 'We want more bakery orders before Christmas.');
});

test('despin, subjectText, industriesOf', () => {
  assert.equal(despin('{Hi|Hey} {FIRST_NAME}, {quick|short} {idea|thought|note}'), 'Hi {FIRST_NAME}, quick idea');
  assert.equal(subjectText('Variant 1: our consults Variant 2: our consults'), 'our consults');
  assert.equal(subjectText('Variant 1: a Variant 2: b'), 'a / b');
  assert.deepEqual(industriesOf(JSON.stringify({ sub_industry: ['HEALTHCARE/MEDSPA_AND_DERMATOLOGY'], category: ['HEALTHCARE'], negate_sub_industry: ['HEALTHCARE/HOSPITAL'] })), { included: 'Medspa And Dermatology', excluded: 'Hospital' });
});

test('portal lead list rows: the old Softr rows, Keep titles only, no left-out lists', async () => {
  const { keepTitles, listRows } = await import('../src/hq/portal.js');
  assert.equal(keepTitles('Keep:\n- owner, founder\n- practice manager\n- VP of sales (they can refer us)\n\nCut:\n- nurses\n\nDirect emails only.'), 'owner, founder, practice manager, VP of sales');
  const ll = { fldC2hZQ3gSqLmi1y: JSON.stringify({ sub_industry: ['HEALTHCARE/MEDSPA_AND_DERMATOLOGY'], negate_sub_industry: ['HEALTHCARE/HOSPITAL'], country: ['US'] }) };
  assert.deepEqual(listRows(ll, 'Keep:\n- owner\n- CEO\nCut:\n- nurses'), { industries: 'Medspa And Dermatology', geo: 'United States', size: 'No size limit', titles: 'owner, CEO' });
  // MJJ 2026-12-04: one-sentence Keep/Cut, a lookalike list (no industry filter), DiscoLike employee_range, a state filter.
  assert.equal(keepTitles("Keep: Founder, Co-Founder, Owner, Head / VP / Director of Product. Cut: marketing, interns. Direct emails only."), 'Founder, Co-Founder, Owner, Head / VP / Director of Product');
  const mjj = { fldC2hZQ3gSqLmi1y: JSON.stringify({ country: ['US'], state: ['FL', 'GA'], employee_range: '1,500', phrase_match: ['fine jewelry brand', '"18K gold jewelry"', '("watch repair" OR "ring sizing")'] }) };
  assert.deepEqual(listRows(mjj, ''), { industries: 'Fine jewelry brand, 18K gold jewelry, Watch repair, Ring sizing', geo: 'United States (FL, GA only)', size: '1 to 500 employees', titles: '' });
});
