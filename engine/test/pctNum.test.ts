// Bug 2026-11-28: the contact sample's usable rate came from an Airtable percent field as a fraction
// ("0.886" = 88.6%) and was read as 0.886%, so an 89%-usable sample asked Alex for approval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pctNum } from '../src/agents/campaignPlan.js';

test('pctNum: Airtable fractions become percents; percent text stays as is', () => {
  assert.equal(pctNum('0.886'), 88.6);
  assert.equal(pctNum('1'), 100);
  assert.equal(pctNum('0'), 0);
  assert.equal(pctNum('89%'), 89);
  assert.equal(pctNum('0.5%'), 0.5);
  assert.equal(pctNum('72.5'), 72.5);
  assert.equal(pctNum(''), undefined);
});
