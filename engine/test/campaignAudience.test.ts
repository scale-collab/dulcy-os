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
