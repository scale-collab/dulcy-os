// Alex 2026-12-10: "if I say the best example is Juiced Digital, why would it not search that?" and "it should be able
// to search all records". EmailBison look-ups search EVERY workspace (Inactive past clients too, read-only), the named
// client's workspaces first; one client can have two workspaces (Twenty West: old one Inactive, Internal one in use).
// Fake data only; no live calls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { bisonFind, matchWorkspaces, searchOrder, workspaceArg, _setChatBisonFetch } from '../src/hq/chatBison.js';

const WS = { name: 'fld48x6Yg3v6RP30W', id: 'fldO0DrfcpgxtpBw5', status: 'fldSr8KQs90Uk2d26' };
// 20 Active workspaces first (the old cap was 15), then the Inactive ones.
const LIST = [
  ...Array.from({ length: 20 }, (_, i) => ({ teamId: 100 + i, client: `Active Client ${i}`, active: true })),
  { teamId: 66, client: 'Twenty West Media (Internal)', active: true },
  { teamId: 64, client: 'Juiced Digital Agency Inc.', active: false },
  { teamId: 65, client: 'Twenty West Media', active: false },
];
const fakeAt = { list: async () => LIST.map((w, i) => ({ id: `rec${String(i).padStart(14, '0')}`, fields: { [WS.name]: w.client, [WS.id]: w.teamId, [WS.status]: w.active ? 'Active' : 'Inactive' } })) } as any;

const keys: Record<string, string> = { dulcy: 'eb-key' };
for (const w of LIST) keys[`ws${w.teamId}`] = `eb-own-${w.teamId}`;
const cfg = { emailBisonKeys: keys, emailBisonBaseUrl: 'https://bison.test', bounceCheckKey: 'dulcy' };
const CAMPS: Record<number, any[]> = {
  64: [{ id: 900, name: 'Prev Interested Leads - Juiced (Direct Offer)', status: 'completed', emails_sent: 50 }],
  65: [{ id: 300, name: 'Old External Campaign', status: 'completed', emails_sent: 10 }],
  66: [{ id: 607, name: 'Beauty Brands - Generic', status: 'active', emails_sent: 10 }],
};
let calls: string[] = [];
before(() => _setChatBisonFetch((async (url: string, init: any) => {
  const u = new URL(url); const method = init?.method ?? 'GET';
  const team = Number(String(init?.headers?.authorization ?? '').replace('Bearer eb-own-', '')) || 0;
  calls.push(`${method} ${team} ${u.pathname}`);
  if (method !== 'GET') throw new Error('write call');
  if (u.pathname === '/api/campaigns') return new Response(JSON.stringify({ data: CAMPS[team] ?? [], meta: { last_page: 1 } }), { status: 200 });
  return new Response('{}', { status: 404 });
}) as unknown as typeof fetch));
after(() => _setChatBisonFetch(undefined));

test('pure: a named client → all its workspaces, the Active one first; ids exact', () => {
  assert.deepEqual(matchWorkspaces(LIST, 'Twenty West').map((w) => w.teamId), [66, 65]);
  assert.deepEqual(matchWorkspaces(LIST, 'Twenty West Media').map((w) => w.teamId), [66, 65], 'the one in use first, even though 65 is the exact name');
  assert.deepEqual(matchWorkspaces(LIST, 'juiced digital').map((w) => w.teamId), [64]);
  assert.deepEqual(matchWorkspaces(LIST, '65').map((w) => w.teamId), [65]);
  assert.deepEqual(matchWorkspaces(LIST, 'nobody').map((w) => w.teamId), []);
});

test('pure: no workspace named → every workspace, those named in the search first, none left out', () => {
  const order = searchOrder(LIST, ['juiced', 'prev', 'interested']);
  assert.equal(order[0].teamId, 64);
  assert.equal(order.length, LIST.length);
});

test('Juiced (Inactive, past the old 15-workspace cap) is found by words, by client name, and with the client given', async () => {
  calls = [];
  const a = await bisonFind(fakeAt, cfg, { search: 'prev interested' });
  assert.ok(a.data.campaigns.some((c: any) => c.campaign_id === 900), JSON.stringify(a.data));
  assert.equal(a.data.workspaces_searched, LIST.length, 'all workspaces');
  const b = await bisonFind(fakeAt, cfg, { search: 'Juiced Digital prev interested' });
  assert.deepEqual(b.data.campaigns.map((c: any) => c.campaign_id), [900], 'client words match the client, not the campaign name');
  const c = await bisonFind(fakeAt, cfg, { search: 'prev', workspace: 'Juiced Digital' });
  assert.deepEqual(c.data.campaigns.map((x: any) => x.campaign_id), [900]);
  assert.equal(c.data.workspaces_searched, 1);
  assert.ok(calls.every((x) => x.startsWith('GET ')));
});

test('Twenty West: both workspaces (66 in use, 65 old) are searched; "Twenty West Media" resolves to 66', async () => {
  const r = await bisonFind(fakeAt, cfg, { search: 'campaign', workspace: 'Twenty West' });
  assert.equal(r.data.workspaces_searched, 2);
  assert.deepEqual(r.data.campaigns.map((c: any) => c.campaign_id), [300]);
  assert.equal((await workspaceArg(fakeAt, 'Twenty West Media')).teamId, 66);
});
