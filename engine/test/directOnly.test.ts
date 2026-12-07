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

test('names never say Direct Only / Generic (Alex 2026-12-07): the split adds " - Direct Emails" / " - Generic Emails"; the signal stays on the plan', async () => {
  const { cleanCampaignName, cleanPlanName } = await import('../src/agents/campaignPlan.js');
  assert.equal(cleanCampaignName('[MJJ Brilliant] US Fine Jewelry Brands excl. FL/GA, 14K/18K Gold + Precious Stones, Direct Only - DiscoLike Lookalikes (January Production, No MOQ)'),
    '[MJJ Brilliant] US Fine Jewelry Brands excl. FL/GA, 14K/18K Gold + Precious Stones - DiscoLike Lookalikes (January Production, No MOQ)');
  assert.equal(cleanCampaignName('[Cartel] Hair Salons, Direct Emails Only, 1-50 Empl - DiscoLike'), '[Cartel] Hair Salons, 1-50 Empl - DiscoLike');
  assert.equal(cleanCampaignName('[Lead Flo] US Landscaping Cos, 11-200 Empl - DiscoLike (Missed Calls)'), '[Lead Flo] US Landscaping Cos, 11-200 Empl - DiscoLike (Missed Calls)');
  const p = cleanPlanName({ campaign_name: '[X] Roofers, Direct Only - DiscoLike', targeting: 'US roofers' } as any);
  assert.equal(p.campaign_name, '[X] Roofers - DiscoLike');
  assert.equal(directOnly(p), true, 'Generic stays off on the list');
});
