import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directOnly } from '../src/agents/campaignPlan.js';

test('Direct Only in the name, brief or targeting turns generic inboxes off (Alex 2026-12-04)', () => {
  assert.equal(directOnly({ campaign_name: '[MJJ Brilliant] FL & GA Fine Jewelry Brands, Direct Only - DiscoLike', targeting: '' }), true);
  assert.equal(directOnly({ campaign_name: 'X', targeting: 'US rehab' }, 'Direct contacts only, no generic inboxes'), true);
  assert.equal(directOnly({ campaign_name: 'X', targeting: 'no generic emails' }), true);
  assert.equal(directOnly({ campaign_name: '[Dulcy] US B2B Manufacturers - DiscoLike (Direct Offer)', targeting: 'manufacturers' }), false);
  assert.equal(directOnly({ campaign_name: 'Repair Overflow (Direct Offer) - Direct Emails', targeting: '' }), false);
});
