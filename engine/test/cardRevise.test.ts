// Every card works the same on Request changes (Alex, 2026-12-02) and sizes in final verified leads (Alex, 2026-12-02).
// Sending notes locks the card (Approve / Reject refused, auto-approve skips it), the reviser for its kind makes the
// revised card, the old one closes and links to the new one; an agent's routine that never answers unlocks after 30 min.
// Fake Airtable over HTTP and a fake Claude (injected): nothing real is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { CP } from '../src/agents/campaignPlan.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { START_LIST_ACTION, runStartList } from '../src/hq/chatPlan.js';
import { decide, decideRefusal, pendingDecisions, toCard } from '../src/hq/decisions.js';
import { requestChanges, changesDetail } from '../src/hq/decisionFeedback.js';
import { approveCard, autoApproveTick, setAutoApprove } from '../src/hq/autoApprove.js';
import { chatCardView } from '../src/hq/cardChat.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { upsertUser } from '../src/hq/auth.js';
import { fireRuntime, settleFires } from '../src/agents/fire.js';
import { DEFAULT_MS, NO_REVISION, WAIT_MS, changedInPlace, estimateFrom, matchRevisedCard, revisionNote, revisionTick, withRevisions, type ReviseAsk } from '../src/hq/cardRevise.js';
import { lockedText } from '../src/hq/cardLock.js';
import { DEFAULT_LEADS_PER_COMPANY, companiesForLeads, leadsFromCompanies, leadsGoal, listSize, listSizeFrom } from '../src/hq/listSize.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const WS = 'tblcjRBGJEWh5KgOt';
const DULCY = 'recJx0WwHsdsvcVIN', ACME = 'recW0000000000001';
const ALEX = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };

// ---------- pure ----------
test('verified leads → companies (pure): 100 leads at the default 0.22 → 682 companies; capped at 1,000 with the leads to expect', () => {
  assert.equal(DEFAULT_LEADS_PER_COMPANY, 0.22);
  assert.equal(companiesForLeads(100, 0.22), 682, 'ceil(100 ÷ 0.22 × 1.5)');
  assert.equal(companiesForLeads(3000, 0.9), 5000, 'float noise ignored');
  assert.equal(companiesForLeads(100, 0.5), 300);
  assert.equal(leadsGoal(undefined), 100); assert.equal(leadsGoal('1,000'), 1000); assert.equal(leadsGoal(0), null); assert.equal(leadsGoal('lots'), null);
  const s = listSizeFrom(100, { yield: 0.22, source: 'the default' });
  assert.deepEqual([s.leads, s.companies, s.capped, s.expected], [100, 682, false, 100]);
  assert.equal(s.goal, 'Goal: 100 verified leads ≈ 682 companies (based on the default).');
  const big = listSizeFrom(1000, { yield: 0.22, source: 'the default' });
  assert.deepEqual([big.companies, big.needed, big.capped, big.expected], [1000, 6819, true, 146]);
  assert.match(big.goal, /^Goal: 1,000 verified leads ≈ 6,819 companies, capped at 1,000 companies \(the most one list-only pull takes\) ≈ 146 verified leads expected \(based on the default\)\. Ask for a second list for the rest\.$/);
  assert.equal(leadsFromCompanies(500, 0.22), 73, 'floor(500 x 0.22 ÷ 1.5)');
});

test('revision helpers (pure): the estimate learns from history (median), the notes, matching the agent\'s revised card', () => {
  assert.equal(estimateFrom([], 'plan'), DEFAULT_MS.plan); assert.equal(DEFAULT_MS.plan, 120_000); assert.equal(DEFAULT_MS.copy, 180_000); assert.equal(DEFAULT_MS.generic, 60_000);
  assert.equal(estimateFrom([30_000, 90_000, 60_000], 'generic'), 60_000);
  assert.equal(estimateFrom([1_000], 'list'), 10_000, 'at least 10 s');
  assert.equal(revisionNote({ state: 'working', agent: 'Atlas', error: null, kind: 'list' }), 'Atlas is making the changes…');
  assert.equal(revisionNote({ state: 'timeout', agent: 'Riley', error: null, kind: 'routine' }), NO_REVISION);
  assert.match(revisionNote({ state: 'failed', agent: 'Ada', error: 'no key', kind: 'generic' }), /^The revision failed \(no key\) — approve, reject or ask again\.$/);
  const snap = { title: 'Riley: n8n reply webhook drops long messages', agent: 'Riley', client: 'Dulcy', pile: 'Fixes' as const, issue: 'i', checked: 'c', fix: 'f', details: '', action: 'Apply Riley Fix', created: '' };
  const row = { decision_rec: 'recOLD0000000000A', agent: 'Riley', card: snap, started_at: new Date('2026-12-02T10:00:00Z') };
  const card = (over: Partial<ReturnType<typeof toCard>>) => ({ ...toCard({ id: 'recX', fields: {}, createdTime: '2026-12-02T10:10:00Z' } as any), agent: 'Riley', client: 'Dulcy', ...over });
  assert.equal(matchRevisedCard(row, [card({ id: 'recNEW000000000A', title: 'Something else', details: 'Revises: recOLD0000000000A' })])?.id, 'recNEW000000000A', 'the Revises line wins');
  assert.equal(matchRevisedCard(row, [card({ id: 'recNEW000000000B', title: 'Revised: Riley: n8n reply webhook drops long messages' })])?.id, 'recNEW000000000B', 'same agent, client and title');
  assert.equal(matchRevisedCard(row, [card({ id: 'recNEW000000000C', title: 'Riley: n8n reply webhook drops long messages', created: '2026-12-02T09:00:00Z' })]), null, 'older than the notes');
  assert.equal(matchRevisedCard(row, [card({ id: 'recNEW000000000D', title: 'Riley: n8n reply webhook drops long messages', agent: 'Atlas' })]), null, 'another agent');
  assert.equal(changedInPlace(snap, { issue: 'i', checked: 'c', fix: 'f', details: '' }), false);
  assert.equal(changedInPlace(snap, { issue: 'i', checked: 'c', fix: 'split long replies', details: '' }), true);
  assert.match(changesDetail({ id: 'recOLD0000000000A', title: 't', issue: '', checked: '', fix: '' }, 'notes'), /"Revises: recOLD0000000000A" in its Details\. Do not change or close the old card/);
  assert.match(lockedText('Riley'), /^Riley is making the changes you asked for: this card is locked/);
});

// ---------- Fake world ----------
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let db: Db, server: http.Server, base = '';
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      const parts = u.pathname.split('/'); const table = parts[4]; const rows = (tables[table] ??= {});
      if (req.method === 'GET') {
        if (parts[5]) { const r = rows[parts[5]]; res.statusCode = r ? 200 : 404; return res.end(JSON.stringify(r ? { id: parts[5], fields: r, createdTime: String(r._created ?? '2026-12-02T12:00:00.000Z') } : { error: 'NOT_FOUND' })); }
        const f = u.searchParams.get('filterByFormula') ?? '';
        const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
        const status = /^\{Status\}='(\w+)'$/.exec(f)?.[1];
        const list = Object.entries(rows).filter(([rid, r]) => (!ids.length || ids.includes(rid)) && (!status || table !== DECISIONS || r[DF.status] === status));
        return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields, createdTime: String(fields._created ?? '2026-12-02T12:00:00.000Z') })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
        if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
        const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
      }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); if (!skip) { await db.query('TRUNCATE hq_card_revisions'); await db.end(); } });
beforeEach(async () => {
  tables = {
    [WS]: { [DULCY]: { Name: 'Dulcy', fld48x6Yg3v6RP30W: 'Dulcy', ID: 1, Status: 'Active', 'Client Type': 'Paying Client' }, [ACME]: { Name: 'Acme', ID: 7, Status: 'Active', 'Client Type': 'Paying Client' } },
    [CAMPAIGNS]: { recC0000000000001: { [CP.name]: 'Dulcy v1', [CP.client]: [DULCY], [CP.sent]: 1000, [CP.status]: 'Active' } },
  };
  _resetCampaignsCache();
  if (!skip) await db.query('TRUNCATE hq_card_revisions, hq_decision_feedback, hq_card_links, hq_chat_threads, hq_agent_tasks, hq_users, list_actuals, campaign_plans, hq_agent_autoapprove, hq_agent_autoapprove_log, hq_autoapproved, agent_fire_pending, agent_fires, agent_fire_state RESTART IDENTITY CASCADE');
});
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [], knowledgeDir: REPO, atlasCampaignsOn: true, rileyOn: false, slackDecisionsOn: false, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, agentFire: {}, ...over };
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
/** A fake Claude: the answers in order; every call is kept (system + user). */
function fakeAsk(answers: unknown[]): { ask: ReviseAsk; calls: { system: string; user: string }[] } {
  const calls: { system: string; user: string }[] = [];
  return { calls, ask: (async (_s: unknown, system: string, user: string) => { calls.push({ system, user }); const a = answers.shift(); if (a instanceof Error) throw a; return a; }) as ReviseAsk };
}
const dec = (id: string) => tables[DECISIONS][id];

// ---------- leads → companies with history ----------
test('list size: real yield first (this client\'s lists, then the audience), else the default 0.22', { skip }, async () => {
  const c = cfg();
  const none = await listSize(db, c, { wsRecs: [DULCY], client: 'Dulcy', text: 'US plumbers, owners', leads: 100 });
  assert.deepEqual([none.companies, none.yield], [682, 0.22]);
  assert.match(none.source, /^the default 0\.22 verified leads per company: 100 companies ≈ 20-25 verified; no list history yet for Dulcy/);
  // The agency audience has a measured row in the yield table (0.9 on the Dulcy agency list).
  const agency = await listSize(db, c, { wsRecs: [DULCY], client: 'Dulcy', text: 'US marketing agencies, owners', leads: 100 });
  assert.deepEqual([agency.companies, agency.yield], [167, 0.9]);
  // Another client's plumbing lists (same audience: other B2B): 600 usable → 180 verified = 0.3.
  await db.query(`INSERT INTO list_actuals (plan_id, ws_rec, client, audience, usable, leads) VALUES (91,$1,'Acme','other_b2b',600,180)`, [ACME]);
  const same = await listSize(db, c, { wsRecs: [DULCY], client: 'Dulcy', text: 'US plumbers, owners', leads: 100 });
  assert.deepEqual([same.companies, same.yield], [500, 0.3]);
  assert.match(same.goal, /^Goal: 100 verified leads ≈ 500 companies \(based on 0\.3 verified leads per company measured on 1 earlier list in other B2B/);
  // This client's own lists win: 400 usable → 200 verified = 0.5.
  await db.query(`INSERT INTO list_actuals (plan_id, ws_rec, client, audience, usable, leads) VALUES (92,$1,'Dulcy','agency_tech',400,200)`, [DULCY]);
  const own = await listSize(db, c, { wsRecs: [DULCY], client: 'Dulcy', text: 'US plumbers, owners', leads: 100 });
  assert.deepEqual([own.companies, own.yield], [300, 0.5]);
  assert.match(own.source, /^0\.5 verified leads per company measured on 1 earlier list for Dulcy$/);
});

// ---------- the lock ----------
test('a locked card refuses Approve and Reject (HQ, chat, Campaign Center path), a second Request changes and auto-approve; the deck shows it with its progress', { skip }, async () => {
  const c = cfg();
  tables[DECISIONS] = { recD0000000000010: { [DF.title]: 'Cole: no-show follow-up for Sam', [DF.agent]: 'Cole', [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.issue]: 'Sam missed the call.', [DF.fix]: 'Send the 3-touch no-show sequence.', [DF.action]: 'Start No Show Sequence', [DF.actionInput]: '{"lead":"Sam"}' } };
  const r = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000010', { text: 'Only two touches, and offer Thursday.' });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.routed, r.closed, r.locked, r.revision?.state, r.revision?.agent, r.revision?.expectedMs], ['revise', false, true, 'working', 'Cole', 60_000]);
  assert.equal(r.revision?.note, 'Cole is making the changes…');
  assert.equal(dec('recD0000000000010')[DF.status], 'Waiting', 'the card stays open, locked');

  const refused = { status: 409, error: lockedText('Cole') };
  assert.deepEqual(await decide(at(), 'recD0000000000010', 'approve', 'Alex', { canSeeMoney: true, db }), refused);
  assert.deepEqual(await decide(at(), 'recD0000000000010', 'reject', 'Alex', { canSeeMoney: true, db }), refused);
  assert.deepEqual(await decideRefusal(at(), 'recD0000000000010', true, db), refused);
  const viaRoute = await approveCard({ db, cfg: c, at: at() }, 'recD0000000000010', 'approve', ALEX, { canSeeMoney: true });
  assert.equal(viaRoute.status, 409, 'the HQ / chat route (approveCard) refuses it');
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000010', { text: 'and shorter' })).status, 409, 'no second notes while locked');
  await setAutoApprove(db, 'Cole', { on: true }, 'Alex');
  assert.deepEqual(await autoApproveTick(db, c, at()), { approved: 0, held: 1 }, 'auto-approve never approves a locked card');
  assert.equal(dec('recD0000000000010')[DF.status], 'Waiting');

  const [shown] = await withRevisions(db, await pendingDecisions(at()));
  assert.equal(shown.revision?.state, 'working'); assert.equal(shown.revision?.notes, 'Only two touches, and offer Thursday.');
});

// ---------- the list card ----------
test('Request changes on a "Start List Only" card: Atlas revises it ("make it 500 leads"), a new card replaces it, the old one closes and links to it; the chat card follows', { skip }, async () => {
  const c = cfg();
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const thread = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES (1,'Atlas','user','x') RETURNING id`)).rows[0].id);
  const out = await runStartList({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Atlas', threadId: thread }, { name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', leads: 100 });
  const old = out.card!;
  assert.equal(JSON.parse(String(dec(old)[DF.actionInput])).companies, 682);

  const member = await requestChanges({ at: at(), db, cfg: c, user: { ...ALEX, role: 'member' }, owner: false }, old, { text: 'make it 500 leads' });
  assert.equal(member.status, 403);
  const r = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, old, { text: 'make it 500 leads' });
  assert.deepEqual([r.status, r.routed, r.locked, r.closed], [200, 'revise', true, false]);
  assert.equal((await decide(at(), old, 'approve', 'Alex', { canSeeMoney: true, db })).status, 409, 'Approve would have pulled the old size: refused');

  const { ask, calls } = fakeAsk([{ client: 'Dulcy', name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', leads: 500, changed: 'leads 100 → 500' }]);
  const t = await revisionTick({ db, cfg: c, at: at(), ask });
  assert.deepEqual(t, { done: 1, ended: 0, waiting: 0 });
  assert.match(calls[0].user, /Leads \(final verified\): 100[\s\S]*Alex's notes:\nmake it 500 leads/);
  assert.match(calls[0].system, /sizes are FINAL VERIFIED leads/);

  const rev = (await db.query(`SELECT state, revised_to, finished_at FROM hq_card_revisions WHERE decision_rec=$1`, [old])).rows[0];
  assert.equal(rev.state, 'done'); assert.ok(rev.finished_at);
  const neu = rev.revised_to as string;
  assert.notEqual(neu, old);
  const ni = JSON.parse(String(dec(neu)[DF.actionInput]));
  assert.deepEqual([ni.leads, ni.companies, ni.name, ni.clientName, ni.threadId], [500, 1000, '[XLR8] US Plumbers - DiscoLike', 'Dulcy', thread], 'the notes applied, capped at the max');
  assert.equal(dec(neu)[DF.action], START_LIST_ACTION); assert.equal(dec(neu)[DF.status], 'New'); assert.equal(dec(neu)[DF.agent], 'Atlas');
  assert.match(String(dec(neu)[DF.checked]), /Goal: 500 verified leads ≈ 3,410 companies, capped at 1,000 companies[\s\S]*Revised with your notes: make it 500 leads/);
  assert.match(String(dec(neu)[DF.details]), new RegExp(`Revises: ${old}`));
  // The old card: closed like a plan card ("Changes requested: …"), linked to the new one.
  assert.equal(dec(old)[DF.status], 'Rejected'); assert.equal(dec(old)[DF.decidedBy], 'Alex');
  assert.equal(dec(old)[DF.result], `Changes requested by Alex: make it 500 leads (revised card: ${neu})`);
  // Decisions shows the new card (marked revised), not the old one; the chat card follows old → new.
  const cards = await withRevisions(db, await pendingDecisions(at()));
  assert.deepEqual(cards.map((x) => x.id), [neu]);
  assert.deepEqual(cards[0].revisedFrom, { id: old, notes: 'make it 500 leads', changes: 'Changed: leads 100 → 500' }); // shown under the notes (Alex 2026-12-04)
  const view = await chatCardView(db, at(), old);
  assert.equal((view.body as any).card.id, neu); assert.equal((view.body as any).revisedFrom, old); assert.equal((view.body as any).card.pending, true);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_card_links WHERE decision_rec=$1 AND thread_id=$2`, [neu, thread])).rows[0].n, 1, 'the chat is linked to the new card');
  // The new card approves normally.
  assert.equal((await decide(at(), neu, 'approve', 'Alex', { canSeeMoney: true, db })).status, 200);
});

// ---------- every other card ----------
test('generic reviser: the text is rewritten from the notes, Action and Action Input are kept byte for byte; a failing reviser unlocks after 3 tries', { skip }, async () => {
  const c = cfg();
  const input = '{"lead":"Sam","steps":[1,2,3]}';
  tables[DECISIONS] = {
    recD0000000000020: { [DF.title]: 'Cole: no-show follow-up for Sam', [DF.agent]: 'Cole', [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.issue]: 'Sam missed the call.', [DF.checked]: 'Booked via Calendly.', [DF.fix]: 'Send the 3-touch no-show sequence.', [DF.action]: 'Start No Show Sequence', [DF.actionInput]: input },
    recD0000000000021: { [DF.title]: 'Ada: tidy the client list', [DF.agent]: 'Ada', [DF.status]: 'Waiting', [DF.fix]: 'Archive 3 old clients.', [DF.action]: 'None' },
  };
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000020', { text: 'Mention Thursday 2 pm as the new time.' })).routed, 'revise');
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000021', { text: 'Only archive Lead Flo.' })).routed, 'revise');
  const { ask, calls } = fakeAsk([
    { title: 'Cole: no-show follow-up for Sam (Thursday 2 pm)', issue: 'Sam missed the call.', checked: 'Booked via Calendly.', fix: 'Send the no-show sequence; it offers Thursday 2 pm.', details: 'Rebook link in touch 1.', changed: 'Thursday 2 pm' },
    new Error('model overloaded'),
  ]);
  const t1 = await revisionTick({ db, cfg: c, at: at(), ask });
  assert.deepEqual(t1, { done: 1, ended: 0, waiting: 1 });
  assert.match(calls[0].user, /On approve: runs "Start No Show Sequence" with the same input as now \(cannot change\)/);
  const neu = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec='recD0000000000020'`)).rows[0].revised_to;
  const n = dec(neu);
  assert.equal(n[DF.action], 'Start No Show Sequence'); assert.equal(n[DF.actionInput], input, 'Action Input unchanged, byte for byte');
  assert.equal(n[DF.title], 'Cole: no-show follow-up for Sam (Thursday 2 pm)'); assert.equal(n[DF.fix], 'Send the no-show sequence; it offers Thursday 2 pm.');
  assert.equal(n[DF.agent], 'Cole'); assert.equal(n[DF.client], 'Dulcy'); assert.equal(n[DF.status], 'New');
  assert.match(String(n[DF.details]), /^Rebook link in touch 1\.\nOn approve: runs "Start No Show Sequence" with the same input as the card you sent back\.\nRevises: recD0000000000020 \(your notes: Mention Thursday 2 pm as the new time\.\)$/);
  assert.equal(dec('recD0000000000020')[DF.status], 'Rejected');

  // The other card's reviser fails: retried (the claim waits 2 min), then failed after 3 tries and unlocked with the reason.
  const later = (min: number) => () => new Date(Date.now() + min * 60_000);
  const t2 = await revisionTick({ db, cfg: c, at: at(), ask: fakeAsk([new Error('model overloaded')]).ask, now: later(3) });
  assert.deepEqual(t2, { done: 0, ended: 0, waiting: 1 });
  const t3 = await revisionTick({ db, cfg: c, at: at(), ask: fakeAsk([new Error('model overloaded')]).ask, now: later(6) });
  assert.deepEqual(t3, { done: 0, ended: 1, waiting: 0 });
  const f = (await db.query(`SELECT state, error, attempts FROM hq_card_revisions WHERE decision_rec='recD0000000000021'`)).rows[0];
  assert.deepEqual([f.state, f.error, f.attempts], ['failed', 'model overloaded', 3]);
  assert.equal(dec('recD0000000000021')[DF.status], 'Waiting', 'the card is still there…');
  assert.equal((await decide(at(), 'recD0000000000021', 'approve', 'Alex', { canSeeMoney: true, db })).status, 200, '…and unlocked');
});

// ---------- an agent's own routine ----------
test('routine: Riley\'s fix card queues her routine with the notes, stays locked, links to her next card for the same issue; nothing back in 30 min = unlocked', { skip }, async () => {
  const c = cfg({ agentFire: { Riley: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_riley_test/fire', token: 'tok-test' } } });
  tables[DECISIONS] = {
    recD0000000000030: { [DF.title]: 'Riley: n8n reply webhook drops long messages', [DF.agent]: 'Riley', [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.issue]: 'Replies over 4,000 characters are cut.', [DF.fix]: 'Raise the limit to 20,000.', [DF.action]: 'Apply Riley Fix', [DF.actionInput]: '{"patch":"limit=20000"}' },
    recD0000000000031: { [DF.title]: 'Riley: Close sync stalls', [DF.agent]: 'Riley', [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.fix]: 'Restart the poller.', [DF.action]: 'Apply Riley Fix', [DF.actionInput]: '{"patch":"restart"}' },
  };
  const fired: string[] = [];
  const realFetch = fireRuntime.fetch;
  fireRuntime.fetch = (async (_u: any, init: any) => { fired.push(JSON.parse(String(init?.body ?? '{}')).text); return new Response(JSON.stringify({ claude_code_session_id: 's1', claude_code_session_url: 'https://claude.ai/code/s1' }), { status: 200, headers: { 'content-type': 'application/json' } }); }) as typeof fetch;
  try {
    const a = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000030', { text: 'Do not raise it: split long replies into two messages.' });
    const b = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000031', { text: 'Find why it stalls first.' });
    await settleFires();
    assert.deepEqual([a.routed, a.locked, a.revision?.expectedMs, b.routed, b.locked], ['task', true, 600_000, 'task', true]);
    assert.match(String(a.note), /Sent to Riley \(HQ task #\d+\)\. The card is locked until Riley posts the revised card/);
  } finally { fireRuntime.fetch = realFetch; }
  // Riley's routine starts at once with the notes (two notes inside the 2-minute window go in one start).
  assert.ok(fired.length >= 1); assert.match(fired.join('\n'), /split long replies[\s\S]*Revises: recD0000000000030/);
  assert.equal((await decide(at(), 'recD0000000000030', 'approve', 'Alex', { canSeeMoney: true, db })).status, 409, 'the old patch cannot be approved meanwhile');

  // Riley posts the new patch card for the first one.
  tables[DECISIONS].recD0000000000032 = { [DF.title]: 'Riley: n8n reply webhook drops long messages', [DF.agent]: 'Riley', [DF.status]: 'New', [DF.client]: 'Dulcy', [DF.fix]: 'Split replies over 4,000 characters into two.', [DF.details]: 'Revises: recD0000000000030', [DF.action]: 'Apply Riley Fix', [DF.actionInput]: '{"patch":"split"}' };
  const t = await revisionTick({ db, cfg: c, at: at(), ask: null });
  assert.deepEqual(t, { done: 1, ended: 0, waiting: 1 });
  assert.equal(dec('recD0000000000030')[DF.status], 'Rejected');
  assert.equal((await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec='recD0000000000030'`)).rows[0].revised_to, 'recD0000000000032');

  // Nothing came back for the second one: after 30 minutes it unlocks with the line.
  const t2 = await revisionTick({ db, cfg: c, at: at(), ask: null, now: () => new Date(Date.now() + WAIT_MS + 60_000) });
  assert.deepEqual(t2, { done: 0, ended: 1, waiting: 0 });
  const shown = (await withRevisions(db, await pendingDecisions(at()))).find((x) => x.id === 'recD0000000000031')!;
  assert.deepEqual([shown.revision?.state, shown.revision?.note], ['timeout', NO_REVISION]);
  assert.equal((await decide(at(), 'recD0000000000031', 'reject', 'Alex', { canSeeMoney: true, db })).status, 200, 'unlocked: Reject works again');
});

// ---------- plan / copy: the existing path, locked + linked ----------
test('plan card: the existing re-plan path; Decisions shows the closed card as "Revising" (locked) until the plan\'s new card is there, then links old → new', { skip }, async () => {
  const c = cfg();
  tables[DECISIONS] = { recD0000000000040: { [DF.title]: 'Approve campaign plan: [Acme] Roofers', [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.client]: 'Acme', [DF.issue]: 'Move: top off', [DF.action]: 'Approve Campaign Plan', [DF.actionInput]: '{"planId":1}' } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, decision_rec, plan) VALUES ('hq:p','recW0000000000001','Acme','approval1','recD0000000000040','{}')`);
  const r = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000040', { text: 'Texas only.' });
  assert.deepEqual([r.routed, r.closed, r.locked, r.revision?.expectedMs], ['plan', true, true, 120_000]);
  assert.equal(dec('recD0000000000040')[DF.status], 'Rejected');
  let cards = await withRevisions(db, await pendingDecisions(at()));
  assert.deepEqual(cards.map((x) => [x.id, x.status, x.revision?.state, x.title]), [['recD0000000000040', 'Revising', 'working', 'Approve campaign plan: [Acme] Roofers']]);
  assert.equal((await revisionTick({ db, cfg: c, at: at(), ask: null })).waiting, 1, 'no new card yet');
  // Atlas's re-plan posts approval 1 again.
  tables[DECISIONS].recD0000000000041 = { [DF.title]: 'Approve campaign plan: [Acme] TX Roofers', [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: 'Acme', [DF.action]: 'Approve Campaign Plan' };
  await db.query(`UPDATE campaign_plans SET state='approval1', decision_rec='recD0000000000041' WHERE id=1`);
  assert.equal((await revisionTick({ db, cfg: c, at: at(), ask: null })).done, 1);
  cards = await withRevisions(db, await pendingDecisions(at()));
  assert.deepEqual(cards.map((x) => [x.id, x.revisedFrom?.id]), [['recD0000000000041', 'recD0000000000040']]);
  assert.equal(((await chatCardView(db, at(), 'recD0000000000040')).body as any).card.id, 'recD0000000000041', 'the chat card follows old → new');
  // The estimate learns: the next plan revision expects about as long as this one took.
  const ms = Number((await db.query(`SELECT EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000 AS ms FROM hq_card_revisions WHERE decision_rec='recD0000000000040'`)).rows[0].ms);
  assert.ok(ms >= 0 && ms < 60_000);
});

// ---------- revised cards say what changed (Alex 2026-12-02) ----------
test('changedLine (pure): the reviser\'s line, plus what the engine sees changed and the line does not say; never empty', async () => {
  const { changedLine } = await import('../src/hq/cardRevise.js');
  const same = { leads: [100, 100] as [number, number], name: ['n', 'n'] as [string, string], client: ['Dulcy', 'Dulcy'] as [string, string] };
  assert.equal(changedLine('', { ...same, phones: ['none', 'mobile'] }), '+ mobile numbers');
  assert.equal(changedLine('+ mobile numbers', { ...same, phones: ['none', 'mobile'] }), '+ mobile numbers', 'said already: not repeated');
  assert.equal(changedLine('', { ...same, phones: ['mobile', 'both'] }), '+ business numbers');
  assert.equal(changedLine('shorter brief', { ...same, leads: [100, 500], phones: ['both', 'none'] }), 'shorter brief; - business numbers; - mobile numbers; leads 100 → 500');
  assert.equal(changedLine('', { ...same, phones: ['none', 'none'] }), 'nothing (the card is the same)');
});

test('Request changes "also need phone numbers" on a list card: the reviser sets mobile numbers; the new card says "Changed: + mobile numbers" on top and runs them after Verify; a change it cannot make says "Can\'t do:"', { skip }, async () => {
  const c = cfg();
  await upsertUser(db, 'Alex@dulcy.io', 'owner', 'correct horse battery staple', 'Alex');
  const out = await runStartList({ db, cfg: c, at: at() as any, owner: true, asked: false, agent: 'Ada', threadId: 1 }, { name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', leads: 100 });
  const old = out.card!;
  assert.match(String(dec(old)[DF.fix]), /Emails only, no campaign, nothing sent\.$/);
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, old, { text: 'also need phone numbers' })).routed, 'revise');
  // The reviser forgot to say it in `changed`: the engine adds it.
  const { ask, calls } = fakeAsk([{ client: 'Dulcy', name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', leads: 100, phones: 'mobile', changed: '', cant: '' }]);
  assert.deepEqual(await revisionTick({ db, cfg: c, at: at(), ask }), { done: 1, ended: 0, waiting: 0 });
  assert.match(calls[0].user, /\nPhones: none\n/); assert.match(calls[0].system, /"phone numbers", "phones", "mobiles", "cell numbers" with no kind = mobile/);
  const neu = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec=$1`, [old])).rows[0].revised_to as string;
  assert.equal(dec(neu)[DF.issue], 'Changed: + mobile numbers\nUS plumbers, owners');
  assert.match(String(dec(neu)[DF.fix]), /→ MillionVerifier → mobile numbers \(LeadMagic\) \(goal: 100 verified leads\)\. No campaign, nothing sent\.$/);
  assert.equal(JSON.parse(String(dec(neu)[DF.actionInput])).phones, 'mobile');
  // HQ shows it (the chat card carries the Issue; Decisions shows the Issue).
  assert.match(String(((await chatCardView(db, at(), old)).body as any).card.issue), /^Changed: \+ mobile numbers\n/);

  // "add business numbers too, and launch it": business added (both); a campaign launch is not something this card does.
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, neu, { text: 'add the business numbers too, and launch it to them' })).routed, 'revise');
  const r2 = fakeAsk([{ client: 'Dulcy', name: '[XLR8] US Plumbers - DiscoLike', brief: 'US plumbers, owners', leads: 100, phones: 'both', changed: '+ business numbers', cant: 'launching a campaign (this card builds the list only; start a campaign from HQ)' }]);
  await revisionTick({ db, cfg: c, at: at(), ask: r2.ask });
  assert.match(r2.calls[0].user, /\nPhones: mobile\n/);
  const third = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec=$1`, [neu])).rows[0].revised_to as string;
  assert.equal(dec(third)[DF.issue], 'Changed: + business numbers\nCan\'t do: launching a campaign (this card builds the list only; start a campaign from HQ)\nUS plumbers, owners');
  assert.match(String(dec(third)[DF.fix]), /→ business numbers \(DiscoGen, from each company's website\) → mobile numbers \(LeadMagic\)/);
  assert.equal(JSON.parse(String(dec(third)[DF.actionInput])).phones, 'both');
});

test('generic reviser: the new card\'s Issue starts with "Changed: …" and, when a change cannot be made by approving, "Can\'t do: …"', { skip }, async () => {
  const c = cfg();
  tables[DECISIONS] = { recD0000000000050: { [DF.title]: 'Cole: no-show follow-up for Sam', [DF.agent]: 'Cole', [DF.status]: 'Waiting', [DF.client]: 'Dulcy', [DF.issue]: 'Sam missed the call.', [DF.fix]: 'Send the 3-touch no-show sequence.', [DF.action]: 'Start No Show Sequence', [DF.actionInput]: '{"lead":"Sam"}' } };
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000050', { text: 'Offer Thursday 2 pm, and call him instead.' });
  const { ask, calls } = fakeAsk([{ title: 'Cole: no-show follow-up for Sam (Thursday 2 pm)', issue: 'Sam missed the call.', checked: '', fix: 'Send the no-show sequence; it offers Thursday 2 pm.', details: '', changed: 'offers Thursday 2 pm', cant: 'a phone call (approving runs the email sequence only; call him yourself or ask Cole for a call card)' }]);
  await revisionTick({ db, cfg: c, at: at(), ask });
  assert.match(calls[0].system, /put it in cant \(one line: what, and why\)/);
  const neu = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec='recD0000000000050'`)).rows[0].revised_to as string;
  assert.equal(dec(neu)[DF.issue], 'Changed: offers Thursday 2 pm\nCan\'t do: a phone call (approving runs the email sequence only; call him yourself or ask Cole for a call card)\nSam missed the call.');
  assert.equal(dec(neu)[DF.actionInput], '{"lead":"Sam"}', 'what approving runs is unchanged');
});
