// Request changes updates the SAME card, text AND what approving runs, for every card action (Alex 2026-12-07: "why
// does it block? I asked for changes, why can't it just update the card" … "make sure the card change is universal").
// Real case: "MJJ (ws 80): warmup daily limit 20 → 30" ran on 86 inboxes; Alex: "it can be all 100 because we're only
// changing the warm up". Fake Airtable over HTTP, a fake Claude and a fake inbox list (injected): nothing real is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { ACTIONS } from '../src/decisions/loop.js';
import { decide, pendingDecisions } from '../src/hq/decisions.js';
import { requestChanges } from '../src/hq/decisionFeedback.js';
import { CARD_SYSTEM, revisionTick, withRevisions, type ReviseAsk } from '../src/hq/cardRevise.js';
import { ACTION_REVISE, BOUNCE_SYSTEM, CHANGE_SYSTEM, expandInboxRefs, genericInputProblem, idProblem, inboxIds, reviseWayFor, stepsDelta, type InboxLite } from '../src/hq/cardReplan.js';
import { changeCardFields, type ReadyStep } from '../src/agents/runChange.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const ALEX = { id: 1, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
const WARM = '/api/warmup/sender-emails/update-daily-warmup-limits';
// MJJ, workspace 80: 100 inboxes, 86 sending and 14 resting (the old card ran on the 86).
const INBOXES: InboxLite[] = Array.from({ length: 100 }, (_, k) => ({ id: 1001 + k, email: `box${k + 1}@mjj.com`, stage: k < 86 ? '' : 'Resting 7 Days', cold: k < 86 ? 15 : 0, warmup: 20 }));
const SENDING = INBOXES.slice(0, 86).map((i) => i.id);
const OLD_STEP: ReadyStep = { system: 'emailbison', teamId: 80, client: 'MJJ', method: 'PATCH', path: WARM, body: { sender_email_ids: SENDING, daily_limit: 30 } };

// ---------- the guard: every card action can change what approving runs ----------
test('every card action has a revise path that can change its input (a new action without one fails here)', () => {
  const all = [...Object.keys(ACTIONS), 'Approve Reply', 'None'];
  const missing = all.filter((a) => !ACTION_REVISE[a]);
  assert.deepEqual(missing, [], `card actions without a Request changes path: ${missing.join(', ')}`);
  const ways = new Set(['change', 'bounce', 'ladder', 'purchase', 'onboard', 'list', 'contract', 'generic', 'plan', 'copy', 'email', 'settings', 'routine', 'reply']);
  for (const a of all) assert.ok(ways.has(ACTION_REVISE[a].way), `${a}: ${ACTION_REVISE[a].way}`);
  // The engine revisers update the same card; the rest re-plan through their owner (pipeline / routine / the reply edit).
  for (const [a, r] of Object.entries(ACTION_REVISE)) if (['change', 'bounce', 'ladder', 'purchase', 'onboard', 'list', 'contract', 'generic'].includes(r.way)) assert.equal(r.inPlace, true, a);
  assert.equal(reviseWayFor('Run Change'), 'change');
  assert.equal(reviseWayFor('Some Brand New Action'), 'generic', 'an unknown action still re-plans its input (generic)');
  // No prompt or card wording says approving "cannot change" or runs "the same input".
  for (const t of [CARD_SYSTEM, CHANGE_SYSTEM, BOUNCE_SYSTEM]) assert.doesNotMatch(t, /cannot change|same input|same action with/i);
  const src = ['hq/cardRevise.ts', 'hq/decisionFeedback.ts'].map((f) => readFileSync(path.join(SRC, f), 'utf8')).join('\n');
  assert.doesNotMatch(src, /\(cannot change\)|with the same input as (now|the card)|Approving it still runs/);
});

// ---------- pure ----------
test('inbox selectors, the id guard, the steps delta and the generic input check (pure)', () => {
  assert.equal(inboxIds({ inboxes: 'all' }, INBOXES, 80).length, 100);
  assert.deepEqual(inboxIds({ inboxes: 'sending' }, INBOXES, 80), SENDING);
  assert.equal(inboxIds('resting', INBOXES, 80).length, 14);
  assert.deepEqual(inboxIds(['BOX2@mjj.com', 1003], INBOXES, 80), [1002, 1003]);
  assert.throws(() => inboxIds(['nobody@mjj.com'], INBOXES, 80), /nobody@mjj\.com is not an inbox of workspace 80/);
  assert.throws(() => inboxIds({ inboxes: 'all' }, null, 80), /could not be read/);
  assert.deepEqual(expandInboxRefs({ sender_email_ids: { inboxes: 'resting' }, daily_limit: 30 }, INBOXES, 80), { sender_email_ids: INBOXES.slice(86).map((i) => i.id), daily_limit: 30 });

  // Run Change stores the body as JSON text (the live MJJ card): expanded inside the text, still text.
  const txt = expandInboxRefs(JSON.stringify({ sender_email_ids: { inboxes: 'all' }, daily_limit: 30 }), INBOXES, 80);
  assert.equal(typeof txt, 'string');
  assert.deepEqual(JSON.parse(String(txt)), { sender_email_ids: INBOXES.map((i) => i.id), daily_limit: 30 });
  assert.equal(expandInboxRefs('{"daily_limit":30}', INBOXES, 80), '{"daily_limit":30}');
  const lists = new Map([[80, INBOXES]]);
  const all = { ...OLD_STEP, body: { sender_email_ids: INBOXES.map((i) => i.id), daily_limit: 30 } } as ReadyStep;
  assert.equal(idProblem([all], [OLD_STEP], lists, 'all 100'), null);
  assert.match(String(idProblem([{ ...OLD_STEP, body: { sender_email_ids: [...SENDING, 5555], daily_limit: 30 } } as ReadyStep], [OLD_STEP], lists, '')), /step 1: inbox id 5555 is not one of the client's inboxes/);
  const txtOld = { ...OLD_STEP, body: JSON.stringify(OLD_STEP.body) } as ReadyStep;
  assert.match(String(idProblem([{ ...OLD_STEP, body: JSON.stringify({ sender_email_ids: [...SENDING, 5555], daily_limit: 30 }) } as ReadyStep], [txtOld], lists, '')), /inbox id 5555 is not one of the client's inboxes/, 'text bodies are checked too');
  assert.deepEqual(stepsDelta([txtOld], [{ ...OLD_STEP, body: String(txt) } as ReadyStep]), ['step 1: 86 → 100 inboxes']);
  assert.match(String(idProblem([{ ...OLD_STEP, teamId: 81 } as ReadyStep], [OLD_STEP], lists, '')), /workspace 81 is not the card's workspace/);
  assert.match(String(idProblem([{ ...OLD_STEP, path: '/api/campaigns/612/pause' } as ReadyStep], [OLD_STEP], lists, '')), /612 in \/api\/campaigns\/612\/pause is not on the card or in your notes/);
  assert.equal(idProblem([{ ...OLD_STEP, path: '/api/campaigns/612/pause' } as ReadyStep], [OLD_STEP], lists, 'also pause 612'), null, 'an id Alex wrote is not invented');
  assert.match(String(idProblem([{ system: 'airtable', op: 'update', table: 'Campaigns', tableId: 'tblX', record_id: 'recAAAAAAAAAAAAAA', fields: {} }], [OLD_STEP], lists, '')), /record recAAAAAAAAAAAAAA is not on the card/);
  assert.deepEqual(stepsDelta([OLD_STEP], [all]), ['step 1: 86 → 100 inboxes']);
  assert.deepEqual(stepsDelta([OLD_STEP], [OLD_STEP]), []);

  const old = { salesRec: 'recS0000000000001', email: 'sam@acme.com', name: 'Sam', callDate: '2026-12-04', leadId: 'lead_1', contactId: 'cont_1' };
  const src = 'use sam.k@acme.com instead, call was 2026-12-05';
  assert.equal(genericInputProblem(old, { ...old, email: 'sam.k@acme.com', callDate: '2026-12-05' }, src), null);
  assert.match(String(genericInputProblem(old, { ...old, email: 'made.up@acme.com' }, src)), /made\.up@acme\.com is not on the card or in your notes/);
  assert.match(String(genericInputProblem(old, { ...old, leadId: 'lead_2' }, src)), /leadId is an id and stays/);
  assert.match(String(genericInputProblem(old, { ...old, extra: 1 }, src)), /input keys changed/);
  assert.match(String(genericInputProblem(old, { ...old, callDate: '2026-12-09' }, src)), /9 is not on the card/);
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
        if (parts[5]) { const r = rows[parts[5]]; res.statusCode = r ? 200 : 404; return res.end(JSON.stringify(r ? { id: parts[5], fields: r, createdTime: '2026-12-07T12:00:00.000Z' } : { error: 'NOT_FOUND' })); }
        const f = u.searchParams.get('filterByFormula') ?? '';
        const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
        const status = /^\{Status\}='(\w+)'$/.exec(f)?.[1];
        const list = Object.entries(rows).filter(([rid, r]) => (!ids.length || ids.includes(rid)) && (!status || table !== DECISIONS || r[DF.status] === status));
        return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields, createdTime: '2026-12-07T12:00:00.000Z' })) }));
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
after(async () => { server.close(); if (!skip) { await db.query('TRUNCATE hq_card_revisions, hq_decision_feedback'); await db.end(); } });
beforeEach(async () => {
  tables = {};
  if (!skip) await db.query('TRUNCATE hq_card_revisions, hq_decision_feedback, hq_card_links, hq_agent_tasks, campaign_plans, agent_fire_pending, agent_fires, agent_fire_state RESTART IDENTITY CASCADE');
});
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [], knowledgeDir: REPO, atlasCampaignsOn: true, rileyOn: false, slackDecisionsOn: false, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, agentFire: {}, ...over };
}
const at = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });
function fakeAsk(answers: unknown[]): { ask: ReviseAsk; calls: { system: string; user: string }[] } {
  const calls: { system: string; user: string }[] = [];
  return { calls, ask: (async (_s: unknown, system: string, user: string) => { calls.push({ system, user }); const a = answers.shift(); if (a instanceof Error) throw a; return a; }) as ReviseAsk };
}
const dec = (id: string) => tables[DECISIONS][id];
/** The mocked data: the inbox list (Email Accounts) and the workspace lookup checkSteps uses. */
const inboxLoads: number[] = [];
const world = (c: Config, ask: ReviseAsk) => ({
  db, cfg: c, at: at(), ask,
  inboxes: async (teamId: number) => { inboxLoads.push(teamId); if (teamId !== 80) throw new Error('no such workspace'); return INBOXES; },
  checkDeps: { workspace: async (w: string) => { if (String(w) === '80' || /mjj/i.test(String(w))) return { teamId: 80, client: 'MJJ' }; throw new Error(`no EmailBison workspace "${w}"`); }, jobKinds: [] },
});
const REC = 'recR0000000000001';
function mjjCard(): string {
  const f = changeCardFields({ agent: 'Atlas', client: 'MJJ', title: 'MJJ (ws 80): warmup daily limit 20 → 30', why: 'Warm-up at 20/day is slow for the new domains.', checked: '86 sending inboxes in ws 80', steps: [OLD_STEP], by: 'Alex' });
  tables[DECISIONS] = { [REC]: { ...f, [DF.status]: 'Waiting' } };
  return String(f[DF.actionInput]);
}
const stepsJson = (ids: unknown) => JSON.stringify([{ system: 'emailbison', workspace: 80, method: 'PATCH', path: WARM, body: { sender_email_ids: ids, daily_limit: 30 } }]);

test('Run Change: "it can be all 100" widens the step from 86 to the 100 inboxes in the data, on the SAME card (input, title, issue, fix, revised block); approving runs the 100', { skip }, async () => {
  const c = cfg();
  const before = mjjCard();
  assert.equal(JSON.parse(before).steps[0].body.sender_email_ids.length, 86);
  const r = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, REC, { text: 'it can be all 100 because we\'re only changing the warm up' });
  assert.deepEqual([r.status, r.routed, r.locked, r.closed], [200, 'revise', true, false]);
  assert.match(String(r.note), /updates the card and the steps approving runs from your notes, on this same card/);
  assert.equal((await db.query(`SELECT kind FROM hq_card_revisions WHERE decision_rec=$1`, [REC])).rows[0].kind, 'change');
  assert.equal((await decide(at(), REC, 'approve', 'Alex', { canSeeMoney: true, db })).status, 409, 'locked while it is revised');

  const { ask, calls } = fakeAsk([{ title: 'MJJ (ws 80): warmup daily limit 20 → 30 on all 100 inboxes', issue: 'Warm-up only, so the 14 resting inboxes can warm too.', checked: '100 inboxes in ws 80 (86 sending, 14 resting)', steps: stepsJson({ inboxes: 'all' }), changed: 'all 100 inboxes, not only the 86 sending', cant: '' }]);
  assert.deepEqual(await revisionTick(world(c, ask)), { done: 1, ended: 0, waiting: 0 });
  assert.match(calls[0].user, /100 in all: 86 sending, 14 resting, 0 waiting for a replacement/);
  assert.match(calls[0].user, /1100 · box100@mjj\.com · Resting 7 Days/);
  assert.match(calls[0].user, /"sender_email_ids":\[1001,/);
  assert.match(calls[0].system, /\{"inboxes":"all"\}/);
  assert.doesNotMatch(calls[0].system + calls[0].user, /cannot change|same input/i);

  // The same record, updated: what approving runs and the text.
  assert.deepEqual(Object.keys(tables[DECISIONS]), [REC], 'no new card');
  const n = dec(REC);
  const input = JSON.parse(String(n[DF.actionInput]));
  assert.deepEqual(input.steps[0].body.sender_email_ids, INBOXES.map((i) => i.id), 'the 100 ids from the inbox data');
  assert.equal(input.steps[0].body.daily_limit, 30); assert.equal(input.steps[0].teamId, 80); assert.equal(input.steps[0].path, WARM); assert.equal(input.by, 'Alex');
  assert.equal(n[DF.title], 'MJJ (ws 80): warmup daily limit 20 → 30 on all 100 inboxes');
  assert.equal(n[DF.action], 'Run Change'); assert.equal(n[DF.status], 'New');
  assert.match(String(n[DF.issue]), /^Changed: all 100 inboxes, not only the 86 sending; step 1: 86 → 100 inboxes\nWarm-up only, so the 14 resting inboxes can warm too\.$/);
  assert.match(String(n[DF.fix]), /^On ✅ the engine runs exactly these 1 step, in order[\s\S]*1\. EmailBison \(MJJ\): PATCH \/api\/warmup\/sender-emails\/update-daily-warmup-limits with \{"sender_email_ids":\[1001,/);
  assert.equal(n[DF.details], 'Revised with your notes: it can be all 100 because we\'re only changing the warm up');
  assert.equal(n[DF.checked], '100 inboxes in ws 80 (86 sending, 14 resting)');

  // Decisions: the same card, unlocked, with the "Revised with your notes" block and what changed.
  const rev = (await db.query(`SELECT state, revised_to FROM hq_card_revisions WHERE decision_rec=$1`, [REC])).rows[0];
  assert.deepEqual([rev.state, rev.revised_to], ['done', REC]);
  const cards = await withRevisions(db, await pendingDecisions(at()));
  assert.deepEqual(cards.map((x) => x.id), [REC]);
  assert.equal(cards[0].revision, undefined);
  assert.deepEqual(cards[0].revisedFrom, { id: REC, notes: 'it can be all 100 because we\'re only changing the warm up', changes: 'Changed: all 100 inboxes, not only the 86 sending; step 1: 86 → 100 inboxes' });
  assert.equal((await decide(at(), REC, 'approve', 'Alex', { canSeeMoney: true, db })).status, 200, 'approving now runs the 100');
  assert.equal(JSON.parse(String(dec(REC)[DF.actionInput])).steps[0].body.sender_email_ids.length, 100);
});

test('Run Change: new steps the checks refuse (an invented inbox id, a bad path) keep the old input byte for byte and say exactly why in "Can\'t do"', { skip }, async () => {
  const c = cfg();
  const before = mjjCard();
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, REC, { text: 'add inbox 5555 too' });
  const { ask } = fakeAsk([{ title: 'MJJ: warm-up 30 on 87 inboxes', issue: 'x', checked: 'y', steps: stepsJson([...SENDING, 5555]), changed: '+ inbox 5555', cant: '' }]);
  await revisionTick(world(c, ask));
  const n = dec(REC);
  assert.equal(n[DF.actionInput], before, 'what approving runs is unchanged, byte for byte');
  assert.equal(n[DF.title], 'MJJ (ws 80): warmup daily limit 20 → 30', 'the title still matches what approving runs');
  assert.equal(String(n[DF.issue]).split('\n').slice(0, 2).join('\n'), 'Changed: nothing: approving runs the same steps as before\nCan\'t do: the new steps were refused (step 1: inbox id 5555 is not one of the client\'s inboxes)');
  assert.equal((await db.query(`SELECT state, revised_to FROM hq_card_revisions WHERE decision_rec=$1`, [REC])).rows[0].state, 'done', 'unlocked: approve, reject or ask again');

  // checkSteps (the same check as propose_change) refuses a path outside /api/.
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, REC, { text: 'use the v2 endpoint' });
  await revisionTick(world(c, fakeAsk([{ title: 't', issue: 'i', checked: 'c', steps: JSON.stringify([{ system: 'emailbison', workspace: 80, method: 'PATCH', path: '/v2/warmup', body: {} }]), changed: 'v2', cant: '' }]).ask));
  assert.equal(dec(REC)[DF.actionInput], before);
  assert.match(String(dec(REC)[DF.issue]), /^Changed: nothing: approving runs the same steps as before\nCan't do: the new steps were refused \(step 1: path must be an \/api\/ path; workspace switching, users and API tokens are never changed\)\n/);
  assert.equal((String(dec(REC)[DF.issue]).match(/^Changed:/gm) ?? []).length, 1, 'an earlier revision\'s lines are replaced, not stacked');
});

test('Run Change: a text-only note updates the text on the same card and keeps the steps byte for byte', { skip }, async () => {
  const c = cfg();
  const before = mjjCard();
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, REC, { text: 'say in the title it is warm-up only' });
  const { ask } = fakeAsk([{ title: 'MJJ (ws 80): warm-up only, daily limit 20 → 30', issue: 'Warm-up at 20/day is slow for the new domains.', checked: '86 sending inboxes in ws 80', steps: '', changed: 'title says warm-up only', cant: '' }]);
  await revisionTick(world(c, ask));
  const n = dec(REC);
  assert.equal(n[DF.actionInput], before);
  assert.equal(n[DF.title], 'MJJ (ws 80): warm-up only, daily limit 20 → 30');
  assert.match(String(n[DF.issue]), /^Changed: title says warm-up only\n/);
  assert.doesNotMatch(String(n[DF.issue]), /Can't do/);
});

test('Run Change: an inbox selector already on the card is filled in even when the notes change no step (MJJ, 2026-12-07)', { skip }, async () => {
  const c = cfg();
  const f = changeCardFields({ agent: 'Atlas', client: 'MJJ', title: 'MJJ (ws 80): warmup daily limit 20 → 30 on all 100 inboxes', why: 'w', checked: 'c',
    steps: [{ ...OLD_STEP, body: JSON.stringify({ sender_email_ids: { inboxes: 'all' }, daily_limit: 30 }) } as ReadyStep], by: 'Alex' });
  tables[DECISIONS] = { [REC]: { ...f, [DF.status]: 'Waiting' } };
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, REC, { text: 'all 100 inboxes' });
  const { ask } = fakeAsk([{ title: 'MJJ (ws 80): warmup daily limit 20 → 30 on all 100 inboxes', issue: 'i', checked: 'c', steps: '', changed: 'No change needed: the step already targets all 100 inboxes', cant: '' }]);
  await revisionTick(world(c, ask));
  const step = JSON.parse(String(dec(REC)[DF.actionInput])).steps[0];
  assert.equal(typeof step.body, 'string');
  assert.deepEqual(JSON.parse(step.body), { sender_email_ids: INBOXES.map((i) => i.id), daily_limit: 30 });
});

test('every engine-revised action is routed to its re-plan (same card); the routines and plan pipelines keep theirs', { skip }, async () => {
  const c = cfg();
  const want: Record<string, string> = {
    'Run Change': 'change', 'Resume Campaign': 'bounce', 'Remove Inboxes and Resume': 'bounce', 'Approve List Size': 'ladder', 'Approve Purchase': 'purchase',
    'Approve Onboarding Purchase': 'onboard', 'Start List Only': 'list', 'Resend Contract': 'contract', 'Void Contract': 'contract', 'Change and Resend Contract': 'contract',
    'Start No Show Sequence': 'generic', 'None': 'generic', 'Some Brand New Action': 'generic', 'Apply Riley Fix': 'routine', 'Switch Off n8n Workflows': 'routine', 'Send PPC Invoice': 'routine', 'Mark PPC Invoice Paid': 'routine',
  };
  let k = 0;
  for (const [action, kind] of Object.entries(want)) {
    const id = `recK${String(++k).padStart(13, '0')}`;
    tables[DECISIONS] = { ...(tables[DECISIONS] ?? {}), [id]: { [DF.title]: `card ${action}`, [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.action]: action, [DF.actionInput]: '{"x":1}' } };
    const r = await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, id, { text: 'please change it' });
    assert.equal(r.status, 200, `${action}: ${r.error}`);
    assert.equal((await db.query(`SELECT kind FROM hq_card_revisions WHERE decision_rec=$1`, [id])).rows[0]?.kind, kind, action);
  }
  tables[DECISIONS].recK9999999999999 = { [DF.title]: 'reply', [DF.agent]: 'Echo', [DF.status]: 'Waiting', [DF.action]: 'Send Reply' };
  assert.equal((await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recK9999999999999', { text: 'shorter please' })).status, 400, 'a reply is edited on the card itself');
});

test('generic (No-show): the Action Input is re-planned from the notes on the same card; an invented email is refused with the reason', { skip }, async () => {
  const c = cfg();
  const input = JSON.stringify({ salesRec: 'recS0000000000001', email: 'sam@acme.com', name: 'Sam', callDate: '2026-12-04', leadId: 'lead_1', contactId: 'cont_1' });
  tables[DECISIONS] = { recN0000000000001: { [DF.title]: 'No-show: Sam (Acme), 12/4', [DF.agent]: 'Cole', [DF.status]: 'Waiting', [DF.fix]: '✅ = start the No Show sequence for sam@acme.com', [DF.action]: 'Start No Show Sequence', [DF.actionInput]: input } };
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recN0000000000001', { text: 'enroll sam.k@acme.com instead, that is his real email' });
  const neuInput = { ...JSON.parse(input), email: 'sam.k@acme.com' };
  const { ask, calls } = fakeAsk([{ title: 'No-show: Sam (Acme), 12/4', issue: 'Missed the call.', checked: '', fix: '✅ = start the No Show sequence for sam.k@acme.com', details: '', input: JSON.stringify(neuInput), changed: 'email → sam.k@acme.com', cant: '' }]);
  await revisionTick({ db, cfg: c, at: at(), ask });
  assert.match(calls[0].user, /runs "Start No Show Sequence" with this Action Input: \{"salesRec"/);
  assert.deepEqual(JSON.parse(String(dec('recN0000000000001')[DF.actionInput])), neuInput);
  assert.equal(dec('recN0000000000001')[DF.fix], '✅ = start the No Show sequence for sam.k@acme.com');
  assert.deepEqual(Object.keys(tables[DECISIONS]), ['recN0000000000001']);

  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recN0000000000001', { text: 'use his other email' });
  const before = String(dec('recN0000000000001')[DF.actionInput]);
  await revisionTick({ db, cfg: c, at: at(), ask: fakeAsk([{ title: 't', issue: 'i', checked: '', fix: 'f', details: '', input: JSON.stringify({ ...neuInput, email: 'guess@acme.com' }), changed: 'email', cant: '' }]).ask });
  assert.equal(dec('recN0000000000001')[DF.actionInput], before);
  assert.match(String(dec('recN0000000000001')[DF.issue]), /Can't do: the new input was refused \(email: guess@acme\.com is not on the card or in your notes\); approving runs the input as before/);
});

test('bounce card: "keep box3, only remove box1" changes the inboxes removed (from the inbox data) on the same card', { skip }, async () => {
  const c = cfg();
  tables[DECISIONS] = { recB0000000000001: { [DF.title]: 'Bounce 5% on MJJ v2, PAUSED: Spam problem: 2 email accounts', [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.issue]: 'Bounce 5%', [DF.fix]: 'Remove box1, box3, then resume.', [DF.action]: 'Remove Inboxes and Resume', [DF.actionInput]: JSON.stringify({ teamId: 80, campaignId: 604, removeSenderIds: ['1001', '1003'], name: 'MJJ v2' }) } };
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recB0000000000001', { text: 'keep box3, only remove box1' });
  const { ask, calls } = fakeAsk([{ title: 'Bounce 5% on MJJ v2: remove box1', issue: 'Bounce 5%', checked: '', remove: JSON.stringify(['box1@mjj.com']), changed: 'box3 stays', cant: '' }]);
  await revisionTick(world(c, ask));
  assert.match(calls[0].user, /Removed on approve now: box1@mjj\.com, box3@mjj\.com/);
  const n = dec('recB0000000000001');
  assert.deepEqual(JSON.parse(String(n[DF.actionInput])), { teamId: 80, campaignId: 604, removeSenderIds: ['1001'], name: 'MJJ v2' });
  assert.equal(n[DF.fix], 'On ✅: remove 1 inbox (box1@mjj.com) from campaign 604, then resume it.');
  assert.equal(n[DF.action], 'Remove Inboxes and Resume');
  // "just resume" → no inbox removed, the action follows.
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recB0000000000001', { text: 'just resume it' });
  await revisionTick(world(c, fakeAsk([{ title: 'Resume MJJ v2', issue: 'i', checked: '', remove: '[]', changed: 'resume only', cant: '' }]).ask));
  assert.equal(dec('recB0000000000001')[DF.action], 'Resume Campaign');
  assert.deepEqual(JSON.parse(String(dec('recB0000000000001')[DF.actionInput])).removeSenderIds, []);
});

test('list size card: the companies asked change on the plan and the same card; past the cap it is refused with the reason', { skip }, async () => {
  const c = cfg();
  const lad = { type: 'test', goalLeads: 2000, capacity: null, tam: 20_000, label: 'Test', target: 2_000, rungs: [{ companies: 2_000, usable: 1_800, leads: 900, yield: 0.5 }], approvedTo: 4_000, asked: 4_000 };
  const plan = Number((await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, decision_rec, ladder) VALUES ('new:l','recW0000000000001','Acme','approval_ladder','recL0000000000001','recC0000000000001','{}','recL0000000000009',$1) RETURNING id`, [JSON.stringify(lad)])).rows[0].id);
  tables[DECISIONS] = { recL0000000000009: { [DF.title]: 'Expand to 4,000 companies (test)? Acme v1', [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.issue]: 'The list is short.', [DF.fix]: '✅ = expand to 4,000 companies, then contacts and verify for the new ones.', [DF.action]: 'Approve List Size', [DF.actionInput]: JSON.stringify({ planId: plan }) } };
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recL0000000000009', { text: 'go to 6000' });
  await revisionTick({ db, cfg: c, at: at(), ask: fakeAsk([{ companies: 6000, changed: 'companies 4,000 → 6,000', cant: '' }]).ask });
  assert.equal((await db.query(`SELECT ladder->>'asked' AS a FROM campaign_plans WHERE id=$1`, [plan])).rows[0].a, '6000');
  assert.equal(dec('recL0000000000009')[DF.title], 'Expand to 6,000 companies (test)? Acme v1');
  assert.match(String(dec('recL0000000000009')[DF.fix]), /^✅ = expand to 6,000 companies/);
  await requestChanges({ at: at(), db, cfg: c, user: ALEX, owner: true }, 'recL0000000000009', { text: 'go to 50000' });
  await revisionTick({ db, cfg: c, at: at(), ask: fakeAsk([{ companies: 50_000, changed: '50,000', cant: '' }]).ask });
  assert.equal((await db.query(`SELECT ladder->>'asked' AS a FROM campaign_plans WHERE id=$1`, [plan])).rows[0].a, '6000');
  assert.match(String(dec('recL0000000000009')[DF.issue]), /Can't do: the new size was refused \(50000 companies is past the cap \(20000\)\)/);
});
