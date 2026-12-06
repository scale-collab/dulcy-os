// Alex 2026-12-06: "atlas should know that when we update accounts": inboxes on cancelled domains come off campaigns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offCampaignPlan, CLEAN_STATUSES } from '../src/stages/offCampaigns.js';
import { syncCancelledInboxes, DOMAINS, DM, ACCOUNTS, EA } from '../src/stages/accountHealth.js';

const bison = (camps: { id: number; name: string; status: string; senders: string[] }[]) => ({
  listCampaigns: async () => camps.map(({ senders: _s, ...c }) => c),
  campaignSenders: async (id: number) => camps.find((c) => c.id === id)!.senders.map((e, k) => ({ id: String(id * 100 + k), status: 'connected', email: e })),
});

test('offCampaignPlan: keeps live inboxes, drops cancelled-domain ones; skips completed; never empties a campaign', async () => {
  const b = bison([
    { id: 1, name: 'Live', status: 'active', senders: ['a@gone.info', 'b@live.com', 'c@GONE.info'] },
    { id: 2, name: 'Clean', status: 'queued', senders: ['d@live.com'] },
    { id: 3, name: 'Done', status: 'completed', senders: ['e@gone.info', 'f@live.com'] },
    { id: 4, name: 'Only cancelled', status: 'launching', senders: ['g@gone.info'] },
    { id: 5, name: 'Paused, only cancelled', status: 'paused', senders: ['h@gone.info'] },
  ]);
  const p = await offCampaignPlan(b, new Set(['gone.info']));
  assert.equal(p.targets.length, 1);
  assert.deepEqual(p.targets[0].senderEmailIds, ['101']);
  assert.deepEqual(p.targets[0].removing, ['a@gone.info', 'c@GONE.info']);
  assert.deepEqual(p.allCancelled, [{ campaignId: 4, name: 'Only cancelled', inboxes: 1 }], 'a paused campaign with only cancelled inboxes is not named');
  assert.ok(!CLEAN_STATUSES.includes('completed'));
  assert.deepEqual(await offCampaignPlan(b, new Set()), { targets: [], allCancelled: [] }, 'no cancelled domains: nothing read');
});

test('syncCancelledInboxes returns the workspaces of the inboxes it marked', async () => {
  const accounts = [
    { id: 'recA1', fields: { [EA.email]: 'a@gone.info', [EA.status]: 'Healthy', [EA.workspaceId]: 2 } },
    { id: 'recA2', fields: { [EA.email]: 'b@gone.info', [EA.status]: 'Healthy', [EA.workspaceId]: 41 } },
    { id: 'recA3', fields: { [EA.email]: 'c@live.com', [EA.status]: 'Healthy', [EA.workspaceId]: 7 } },
  ];
  const at: any = { list: async (t: string) => t === DOMAINS ? [{ id: 'recD', fields: { [DM.name]: 'gone.info', [DM.purchaseStatus]: 'Cancelled' } }] : t === ACCOUNTS ? accounts : [], update: async () => undefined };
  assert.deepEqual((await syncCancelledInboxes(at)).workspaces, [2, 41]);
});
