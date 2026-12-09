import test from 'node:test';
import assert from 'node:assert/strict';
import { planAddBack, type LiveCampaign } from '../src/stages/recoverAddBack.js';

const GMG = 'recWGMG0000000001', ACME = 'recWACME000000001';
const camp = (id: string, name: string, client: string, accountIds: string[], progress = 0.2): LiveCampaign =>
  ({ id, name, clientIds: [client], accountIds, status: 'Active', stage: 'Live', progress });

test('recovered inboxes: back on their GMG sender\'s sending campaign; still-on or nothing-fits stay put; others to the smallest', () => {
  const camps = [
    camp('recCBEAUTYD000001', '[GLOBALMEDIAGROUP LTD] Beauty Lookalikes - Direct Emails', GMG, ['a1', 'a2', 'a3']),
    camp('recCBEAUTYG000001', '[GLOBALMEDIAGROUP LTD] Beauty Lookalikes - Generic Emails', GMG, ['a4']),
    camp('recCBEAUTY0000001', '[GLOBALMEDIAGROUP LTD] Beauty Lookalikes', GMG, ['a1', 'a2', 'a3', 'a4']), // split parent: never
    camp('recCSPORTS0000001', '[GLOBALMEDIAGROUP LTD] Sports Lookalikes', GMG, ['d1']),
    camp('recCOLDHOME000001', '[GLOBALMEDIAGROUP LTD] Home Old', GMG, [], 0.95), // releasing, not sending
    camp('recCACME1000000001', '[Acme] Roofers', ACME, ['x1', 'x2']),
    camp('recCACME2000000001', '[Acme] Dentists', ACME, ['x3']),
  ];
  const adds = planAddBack([
    { accountId: 'm1', email: 'may.rowland@scroll.co', clientIds: [GMG], campaignIds: ['recCOLDBEAUTY0001'] },
    { accountId: 'm2', email: 'may@scroll.co', clientIds: [GMG], campaignIds: [] },
    { accountId: 'h1', email: 'harriet@scroll.co', clientIds: [GMG], campaignIds: [] }, // Home lookalike not sending: waits
    { accountId: 'd1', email: 'dan@scroll.co', clientIds: [GMG], campaignIds: ['recCSPORTS0000001'] }, // still on it
    { accountId: 'x9', email: 'bob@acme.co', clientIds: [ACME], campaignIds: [] },
  ], camps);
  assert.deepEqual(Object.fromEntries(adds), { recCBEAUTYG000001: ['m1', 'm2'], recCACME2000000001: ['x9'] });
});

test('GMG guard: a wrong-sender inbox stops Launch / Update Senders / Build with a plain reason; right senders and other clients pass', async () => {
  const { gmgSenderGuard, CampaignInputError } = await import('../src/airtable/campaignActions.js');
  const { wrongGmgSenders } = await import('../src/campaign/senderState.js');
  const beauty = '[GLOBALMEDIAGROUP LTD] Beauty & Personal Care Brands (Interested Lookalikes) - Direct Emails';
  assert.deepEqual(wrongGmgSenders(beauty, ['may@scroll.co', 'dan.parker@scroll.co']), ['dan.parker@scroll.co']);
  assert.doesNotThrow(() => gmgSenderGuard(beauty, [{ name: beauty, emails: ['may@scroll.co', 'may.rowland@scroll.co'] }]));
  assert.doesNotThrow(() => gmgSenderGuard('[Acme] Beauty salons', [{ name: '[Acme] Beauty salons', emails: ['dan@acme.co'] }]));
  assert.throws(() => gmgSenderGuard(beauty, [{ name: beauty, emails: ['may@scroll.co', 'dan@scroll.co'] }]),
    (e: Error) => e instanceof CampaignInputError && /only from May \(Beauty\)'s inboxes; 1 selected inbox is not \(dan@scroll\.co\)/.test(e.message));
});
