// Alex's portal walkthrough round 1 (2026-11-30): speed (per-client reads, a page waits only for its tables, the
// warmer), campaign groups (Inactive never shown), the contact line, and the period picker (portalPeriods.ts).
// No database, no real services: a fake Airtable that records what it is asked.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WORKSPACES, XF } from '../src/hq/inbox.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import {
  _resetPortalCache, campaignGroups, campaignState, clientKeys, hiddenCampaign, invalidatePortalCache, partQuery, portalRoute, portalSeen, warmPortalOnce, opaque,
} from '../src/hq/portal.js';
import { _resetPeriodCache, periodPair, portalPeriod } from '../src/hq/portalPeriods.js';
import { oneAtATime } from '../src/hq/clientProfit.js';
import { ONB_CLIENT, T } from '../src/hq/portalFields.js';

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A = rec('Twenty'), AI = rec('TwentyInt'), B = rec('Bolt'), ONB = rec('OnbA');
const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
let tables: Record<string, Record<string, Record<string, unknown>>>;
let asked: { table: string; formula: string }[];
const at = {
  async list(table: string, formula: string) { asked.push({ table, formula }); return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
  async get(table: string, id: string) { asked.push({ table, formula: `RECORD_ID()='${id}'` }); const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
};
const user = (clientRec: string) => ({ id: 1, email: 'pat@x.com', name: 'Pat Doe', role: 'client' as const, clientRec });

beforeEach(() => {
  _resetPortalCache(); _resetPeriodCache(); asked = [];
  tables = {
    [WORKSPACES]: {
      [A]: { Name: 'Twenty West Media', Status: 'Active', ID: '11', 'Cold Email': true, Onboarding: [ONB] },
      [AI]: { Name: 'Twenty West Media (Internal)', Status: 'Active', ID: '12', Client: [A] },
      [B]: { Name: 'Bolt Legal', Status: 'Active', ID: '21', 'Cold Email': true },
    },
    [CAMPAIGNS_T]: {
      [rec('CRev')]: { [KF.name]: 'TW Dentists', [KF.status]: 'Draft', [KF.stage]: 'Client Review', [KF.client]: [A] },
      [rec('CLive')]: { [KF.name]: 'TW Clinics', [KF.status]: 'Active', [KF.client]: [A], [KF.sent]: 900 },
      [rec('CPrep')]: { [KF.name]: 'TW Gyms', [KF.status]: 'Spintax Generated', [KF.stage]: 'Spintax in Progress', [KF.client]: [A] },
      [rec('CDone')]: { [KF.name]: 'TW Old', [KF.status]: 'Completed', [KF.client]: [A], [KF.sent]: 3000 },
      [rec('CInact')]: { [KF.name]: 'ENGINE TEST (Engine) draft', [KF.status]: 'Inactive', [KF.stage]: 'Client Review', [KF.client]: [A] },
      [rec('CBolt')]: { [KF.name]: 'Bolt Law', [KF.status]: 'Active', [KF.client]: [B] },
    },
    [EMAILS]: {
      [rec('EAnn')]: { [EF.leadName]: 'Ann', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(3), [XF.meetingBookedAt]: ago(2) },
      [rec('EOld')]: { [EF.leadName]: 'Olaf', [EF.workspace]: '12', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(40), [XF.meetingBookedAt]: ago(40) },
      [rec('EBea')]: { [EF.leadName]: 'Bea', [EF.workspace]: '21', [EF.leadStatus]: 'Interested', [EF.latestReplyAt]: ago(3), [XF.meetingBookedAt]: ago(3) },
    },
    [T.onboarding]: { [ONB]: { [ONB_CLIENT]: [A], fldVkfXhGnNgKwDYN: 'Twenty West Media' } },
  };
});

test('campaign states and groups: Inactive is never shown; the mapping is the documented one', async () => {
  const f = (status: string, stage = '') => ({ [KF.status]: status, [KF.stage]: stage });
  assert.equal(campaignState(f('Active', 'Client Review')), 'live');
  assert.equal(campaignState(f('Completed')), 'finished');
  assert.equal(campaignState(f('Paused')), 'paused');
  assert.equal(campaignState(f('Draft', 'Client Review')), 'review');
  assert.equal(campaignState(f('Waiting for Approval')), 'building');
  assert.equal(campaignState(f('Draft', 'Changes Requested')), 'changes');
  assert.ok(hiddenCampaign(f('Inactive', 'Client Review')));
  const r = await portalRoute(at, user(A), '/campaigns');
  const body = r.body as any;
  assert.deepEqual(body.groups.map((g: any) => [g.key, g.label, g.collapsed, g.campaigns.map((c: any) => c.name)]), [
    ['approval', 'Waiting for your approval', false, ['TW Dentists']], ['live', 'Live', false, ['TW Clinics']], ['preparing', 'Being prepared', false, ['TW Gyms']], ['done', 'Paused / Completed', true, ['TW Old']],
  ]);
  assert.ok(!JSON.stringify(r.body).includes('ENGINE TEST'), 'an Inactive campaign is in no answer');
  // Its review page is gone too (an old review link to it says "not in your portal").
  assert.equal((await portalRoute(at, user(A), `/campaign/${opaque(rec('CInact'))}`)).status, 404);
  const home = (await portalRoute(at, user(A), '/home')).body as any;
  assert.deepEqual(home.needs.review.map((x: any) => x.name), ['TW Dentists']);
  assert.deepEqual(home.campaigns.map((x: any) => x.name).sort(), ['TW Clinics', 'TW Dentists', 'TW Gyms']);
  assert.equal(home.finishedCampaigns, 1);
  assert.deepEqual(campaignGroups([]).map((g) => g.key), ['approval', 'live', 'preparing', 'done']);
});

test('reads are per client (formulas name the client) and a page waits only for its tables', async () => {
  const k = clientKeys([{ id: A, fields: { Name: 'Twenty West Media', ID: '11' } }, { id: AI, fields: { Name: 'Twenty West Media (Internal)', ID: '12' } }]);
  assert.deepEqual(k, { recs: [A, AI], names: ['Twenty West Media', 'Twenty West Media (Internal)'], bison: ['11', '12'] });
  const em = partQuery('emails', k).formula;
  for (const x of [`{Workspace ID (Bison)}='11'`, `{Workspace ID (Bison)}='12'`, `{Dulcy Reply Agent Workspace Record ID}='${A}'`, `FIND("Twenty West Media",ARRAYJOIN({Clients Table}))`]) assert.ok(em.includes(x), x);
  assert.ok(partQuery('tasks', k).formula.includes(`FIND("Twenty West Media (Internal)",ARRAYJOIN({Client}))`));
  assert.ok(partQuery('documents', k).formula.includes('ARRAYJOIN({Workspace IDs})'));
  assert.ok(partQuery('linkedinCampaigns', k).formula.includes(`FIND('${AI}'`));
  // A name a formula cannot hold safely: no narrowing by name at all (everyone's rows; slice() cuts as before).
  const odd = clientKeys([{ id: A, fields: { Name: 'Say "hi"', ID: '11' } }]);
  assert.deepEqual(odd.names, []);
  assert.equal(partQuery('tasks', odd).formula, `{Client}!=''`);
  assert.equal(partQuery('emails', odd).formula.includes('OR({Workspace ID'), false);

  // Onboarding: Workspace IDs + the one record, nothing else.
  let r = await portalRoute(at, user(A), '/onboarding');
  assert.equal(r.status, 200);
  assert.deepEqual(asked.map((a) => a.table), [WORKSPACES, T.onboarding]);
  // Again: from the cache (no read at all).
  asked = [];
  r = await portalRoute(at, user(A), '/onboarding');
  assert.equal((r.body as any).fields.find((f: any) => f.key === 'company').value, 'Twenty West Media');
  assert.equal(asked.length, 0);
  // Documents: only the Documents table, narrowed to this client.
  await portalRoute(at, user(A), '/documents');
  assert.deepEqual(asked.map((a) => a.table), [T.documents]);
  assert.ok(asked[0].formula.includes('"Twenty West Media"') && !asked[0].formula.includes('Bolt'));
  // Access & logins: never cached (read every time).
  asked = []; await portalRoute(at, user(A), '/access'); await portalRoute(at, user(A), '/access');
  assert.equal(asked.filter((a) => a.table === WORKSPACES).length, 4, 'two records, twice');
  // A client's write drops the copies: the next look reads fresh.
  invalidatePortalCache(); asked = [];
  await portalRoute(at, user(A), '/onboarding');
  assert.ok(asked.some((a) => a.table === T.onboarding), 'the record is read again');
});

test('isolation holds with per-client reads: a wider answer from Airtable is still cut to the client', async () => {
  // The fake ignores formulas (everyone's rows come back): Bolt's rows never reach Twenty West.
  const s = JSON.stringify((await portalRoute(at, user(A), '/home')).body);
  assert.ok(!s.includes('Bolt') && !s.includes('Bea'));
  const b = JSON.stringify((await portalRoute(at, user(B), '/home')).body);
  assert.ok(!b.includes('TW ') && !b.includes('Ann'));
});

test('the warmer reads again only for clients seen in the last 30 minutes, one client after another', async () => {
  await portalRoute(at, user(A), '/session');
  assert.equal(await warmPortalOnce(at), 0, 'nobody seen yet');
  portalSeen(A);
  asked = [];
  assert.equal(await warmPortalOnce(at), 1);
  assert.ok(asked.some((a) => a.table === T.onboarding) && asked.some((a) => a.table === EMAILS));
  assert.ok(asked.filter((a) => a.table !== WORKSPACES).every((a) => !a.formula.includes('Bolt')), 'only that client');
  assert.equal(await warmPortalOnce(at, Date.now() + 31 * 60_000), 0, 'not after 30 minutes');
});

test('session: the contact email (default scale@dulcy.io)', async () => {
  const s = (await portalRoute(at, user(A), '/session')).body as any;
  assert.equal(s.go.contact, 'scale@dulcy.io');
  const t = (await portalRoute(at, user(A), '/session', { meeting: '', esp: '', partnership: '', contact: 'team@dulcy.io' })).body as any;
  assert.equal(t.go.contact, 'team@dulcy.io');
});

test('period pairs: every preset, labels and edges', () => {
  const T0 = '2026-11-30';
  const pp = (q: Record<string, string>) => periodPair(q, T0) as any;
  assert.deepEqual(pp({ p: 'last7' }), { cur: { from: '2026-11-24', to: '2026-12-01', label: 'Last 7 days' }, prev: { from: '2026-11-17', to: '2026-11-24', label: 'The 7 days before' } });
  assert.deepEqual(pp({}).cur, { from: '2026-11-01', to: '2026-12-01', label: 'Last 30 days' });
  assert.equal(pp({ p: 'last90' }).prev.from, '2026-06-04');
  assert.deepEqual(pp({ p: 'this-month' }), { cur: { from: '2026-11-01', to: '2026-12-01', label: 'Nov so far' }, prev: { from: '2026-10-01', to: '2026-11-01', label: 'Oct' } });
  assert.deepEqual((periodPair({ p: 'this-month' }, '2026-01-10') as any).prev, { from: '2025-12-01', to: '2026-01-01', label: 'Dec 2025' });
  assert.deepEqual(pp({ p: 'this-quarter' }), { cur: { from: '2026-10-01', to: '2026-12-01', label: 'Q4 2026 so far' }, prev: { from: '2026-07-01', to: '2026-10-01', label: 'Q3 2026' } });
  assert.deepEqual(pp({ p: 'quarter', y: '2026', q: '1', y2: '2025', q2: '1' }), { cur: { from: '2026-01-01', to: '2026-04-01', label: 'Q1 2026' }, prev: { from: '2025-01-01', to: '2025-04-01', label: 'Q1 2025' } });
  assert.deepEqual(pp({ p: 'quarter', y: '2026', q: '1' }).prev.label, 'Q4 2025', 'default: the quarter before');
  assert.ok('error' in pp({ p: 'quarter', y: '2027', q: '1' }));
  assert.ok('error' in pp({ p: 'quarter', y: '2026', q: '5' }));
  assert.deepEqual(pp({ p: 'half', y: '2026' }), { cur: { from: '2026-07-01', to: '2026-12-01', label: 'Jul to Dec 2026 so far' }, prev: { from: '2026-01-01', to: '2026-07-01', label: 'Jan to Jun 2026' } });
  assert.deepEqual(pp({ p: 'half', y: '2025' }).cur, { from: '2025-07-01', to: '2026-01-01', label: 'Jul to Dec 2025' });
  assert.deepEqual(pp({ p: 'this-year' }), { cur: { from: '2026-01-01', to: '2026-12-01', label: '2026 so far' }, prev: { from: '2025-01-01', to: '2025-12-01', label: '2025, same days' } });
  assert.deepEqual(pp({ p: 'custom', from: '2026-11-01', to: '2026-11-10' }), { cur: { from: '2026-11-01', to: '2026-11-11', label: '11/1 to 11/10' }, prev: { from: '2026-10-22', to: '2026-11-01', label: 'The 10 days before' } });
  assert.deepEqual(pp({ p: 'custom', from: '2026-11-01', to: '2026-11-10', from2: '2025-11-01', to2: '2025-11-10' }).prev, { from: '2025-11-01', to: '2025-11-11', label: '11/1/2025 to 11/10/2025' });
  for (const bad of [{ p: 'custom', from: '2026-11-10', to: '2026-11-01' }, { p: 'custom', from: '2026-12-05', to: '2026-12-06' }, { p: 'custom', from: '2026-02-30', to: '2026-03-01' }, { p: 'custom', from: '2015-01-01', to: '2015-02-01' }, { p: 'nope' }])
    assert.ok('error' in pp(bad as Record<string, string>), JSON.stringify(bad));
});

test('period answers: the client\'s own EmailBison workspaces, booked from its own rows; LinkedIn and AI caller say why not', async () => {
  const calls: [number, string, string][] = [];
  const stats = async (team: number, from: string, to: string) => { calls.push([team, from, to]); return { sent: team === 11 ? 100 : 10, contacted: 0, replies: 5, interested: 2, bounced: 0 }; };
  const r = await portalPeriod(at, stats, user(A), { ch: 'email', p: 'custom', from: '2026-11-01', to: '2026-11-10' }, Date.parse('2026-11-30T15:00:00Z'));
  assert.equal(r.status, 200);
  const b = r.body as any;
  assert.deepEqual(calls.map((c) => c[0]).sort(), [11, 11, 12, 12], 'Twenty West\'s two workspaces only, two ranges');
  assert.ok(calls.some((c) => c[1] === '2026-11-01' && c[2] === '2026-11-10'), 'the end day is included');
  assert.equal(b.now.sent, 110); assert.equal(b.now.replies, 10); assert.equal(b.now.interested, 4);
  assert.equal(typeof b.now.booked, 'number');
  // Cached: the same range again asks EmailBison nothing.
  calls.length = 0;
  await portalPeriod(at, stats, user(A), { ch: 'email', p: 'custom', from: '2026-11-01', to: '2026-11-10' }, Date.parse('2026-11-30T15:00:00Z'));
  assert.equal(calls.length, 0);
  // EmailBison down: UNKNOWN, never zero.
  const down = await portalPeriod(at, async () => { throw new Error('boom'); }, user(A), { ch: 'email', p: 'last7' });
  assert.equal((down.body as any).now.sent, null);
  assert.ok((down.body as any).notes[0].includes('UNKNOWN'));
  const li = (await portalPeriod(at, stats, user(A), { ch: 'linkedin', p: 'last7' })).body as any;
  assert.equal(li.available, false); assert.ok(li.notes[0].includes('LinkedIn'));
  assert.equal(((await portalPeriod(at, stats, user(A), { ch: 'ai', p: 'last7' })).body as any).available, false);
  assert.equal((await portalPeriod(at, stats, user(A), { ch: 'email', p: 'custom', from: 'x' })).status, 400);
  assert.equal((await portalPeriod(at, stats, { ...user(A), role: 'owner' as const }, { ch: 'email' })).status, 403);
});

test('shared-key EmailBison calls run one at a time', async () => {
  let running = 0, most = 0;
  const job = () => oneAtATime(async () => { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running--; });
  await Promise.all([job(), job(), oneAtATime(async () => { throw new Error('x'); }).catch(() => undefined), job()]);
  assert.equal(most, 1);
});
