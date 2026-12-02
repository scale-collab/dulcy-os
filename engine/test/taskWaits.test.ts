// "Waiting on you" means a real card; every agent's task gets a worker (Alex 2026-11-30). hq/taskWaits.ts.
// Fake Airtable (in memory) and a fake routine API: nothing here reaches a real service. The token is a made-up test value.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertAgentTask, listAgentTasks } from '../src/hq/agentTasks.js';
import { fixItKey } from '../src/hq/fixIt.js';
import { progressView, etaView } from '../src/hq/taskProgress.js';
import { applyTaskLink, checkTaskUpdate } from '../src/hq/taskLink.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { fireRuntime, resetFireWarnings, settleFires } from '../src/agents/fire.js';
import { ensureWonSync, _resetWonSyncTable, WON_TASK_PREFIX } from '../src/hq/wonSync.js';
import {
  syncTaskWaits, waitStep, decidedStep, wonStep, deployedSince, decisionIn, genericBrief, taskWaitReport, tasksForDecision, _resetTaskWaits,
  NO_WORKER, type WaitTask, type DecisionState,
} from '../src/hq/taskWaits.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const TOKEN = 'test-fire-token-not-a-secret-9Zp';
const RILEY_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_riley_test/fire';
const C1 = 'a'.repeat(40), C2 = 'b'.repeat(40);

let db: Db;
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let creates: Record<string, unknown>[] = [];
const at = {
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recCARD${String(creates.length).padStart(10, '0')}`; (tables[table] ??= {})[id] = { ...fields }; creates.push(fields); return id; },
};
let calls: { text: string }[] = [];
const realRuntime = { ...fireRuntime };
let clock = Date.parse('2026-11-30T15:00:00Z');

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', RILEY_FIRE_URL: RILEY_URL, RILEY_FIRE_TOKEN: TOKEN, ENGINE_PUBLIC_URL: 'https://engine.example' } as NodeJS.ProcessEnv),
    engineCommit: C1, hqSessionSecret: 's'.repeat(40), ...over };
}
const noRoutines = () => cfg({ agentFire: {} });

before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { Object.assign(fireRuntime, realRuntime); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {}; creates = []; calls = []; clock = Date.parse('2026-11-30T15:00:00Z'); _resetTaskWaits(); resetFireWarnings();
  fireRuntime.now = () => new Date(clock);
  fireRuntime.sleep = async () => undefined;
  fireRuntime.log = () => undefined;
  fireRuntime.fetch = (async (_u: any, init: any) => { calls.push(JSON.parse(String(init?.body ?? '{}'))); return new Response(JSON.stringify({ claude_code_session_id: `s${calls.length}`, claude_code_session_url: `https://claude.ai/code/s${calls.length}` }), { status: 200 }); }) as typeof fetch;
  if (!skip) {
    await db.query('TRUNCATE hq_agent_tasks, agent_fire_pending, agent_fires, agent_fire_state, hq_task_cards, engine_commits, hq_asks RESTART IDENTITY CASCADE');
    _resetWonSyncTable(); await ensureWonSync(db); await db.query('DELETE FROM hq_won_sync');
  }
});

const T = (over: Partial<WaitTask> = {}): WaitTask => ({
  id: 1, key: 'fixit:Riley:abc', agent: 'Riley', title: 'Fix X', status: 'waiting_alex', note: '', notes: '', link: null, client: '', decision: null,
  waitingOn: null, waitingLabel: null, waitSince: null, updated: '2026-11-29T12:00:00Z', created: '2026-11-29T10:00:00Z', jobKind: null, ...over,
});
const D = (status: string, action = 'None', over: Partial<DecisionState> = {}): DecisionState => ({ id: 'recDECAAAAAAAAAAA', status, action, result: '', decidedBy: 'Alex', ...over });
/** A Fix-it task as HQ makes it, then the agent's own waiting_alex note (its update link). */
async function riley(title: string, note: string, agent = 'Riley') {
  const key = fixItKey(agent, title, '');
  await upsertAgentTask(db, { agent, key, title, status: 'open', note: 'Asked in HQ by Alex: fix it' });
  await upsertAgentTask(db, { agent, key, title, status: 'waiting_alex', note });
  await db.query(`UPDATE hq_agent_tasks SET created_at = now() - interval '27 hours', updated_at = $2 WHERE source_key=$1`, [key, new Date(clock - 27 * 3_600_000)]);
  return Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0].id);
}
const task = async (id: number) => (await db.query(`SELECT * FROM hq_agent_tasks WHERE id=$1`, [id])).rows[0];
const pending = async () => (await db.query(`SELECT agent, reason, details, dedupe_key, task_id FROM agent_fire_pending ORDER BY id`)).rows;

// ---------- pure rules ----------
test('A linked card decides the task: open = Waiting on you; ❌ = done; failed = back; real action = running then done; "go do it" = back to the agent', () => {
  assert.equal(decidedStep(T(), D('Waiting')), null);
  assert.equal(decidedStep(T(), D('New')), null);
  assert.deepEqual(decidedStep(T(), D('Rejected'))?.do, 'done');
  assert.match((decidedStep(T(), D('Rejected')) as any).note, /Alex said no on the card \(Decision recDECAAAAAAAAAAA\)/);
  assert.deepEqual(decidedStep(T(), D('Failed', 'Apply Riley Fix', { result: 'HTTP 500' }))?.do, 'to_agent');
  assert.deepEqual(decidedStep(T(), D('Approved', 'Apply Riley Fix'))?.do, 'running');
  assert.deepEqual(decidedStep(T(), D('Done', 'Apply Riley Fix', { result: 'Added 3 rows' })), { do: 'done', note: 'Done by the approved card (Decision recDECAAAAAAAAAAA): Added 3 rows.' });
  assert.deepEqual(decidedStep(T(), D('Done', 'None'))?.do, 'to_agent');
  assert.deepEqual(decidedStep(T(), D('Approved', ''))?.do, 'to_agent');
  assert.deepEqual(waitStep(T(), { decision: D('Waiting') }), { do: 'keep', why: 'card recDECAAAAAAAAAAA is open', linkDecision: 'recDECAAAAAAAAAAA' });
});

test('No card: deploy → Waiting on deploy; "your choice" → a card; someone else → Waiting on them; "Riley will…" or anything else → back to the agent; an HQ To-do keeps it', () => {
  assert.equal(waitStep(T({ note: 'Needs the engine deploy of fix recmkk8mAAAAAAAAAA. No n8n step for you.' }), {}).do, 'deploy');
  assert.equal(waitStep(T({ note: '60% alert sent, but the step after it failed. Same: needs that deploy.' }), {}).do, 'deploy');
  assert.equal(waitStep(T({ note: 'Reddit blocks the Make RSS relay. Switch to the API? Your choice ✅/❌' }), {}).do, 'card');
  assert.deepEqual(waitStep(T({ note: 'Ticket open, waiting on EmailBison support' }), {}), { do: 'other', label: 'Waiting on EmailBison support', note: 'Ticket open, waiting on EmailBison support' });
  const will = waitStep(T({ note: 'Old Make webhook holds 164 unrouted items. Riley will post the delete.' }), {});
  assert.equal(will.do, 'to_agent'); assert.match((will as any).note, /back to Riley/);
  assert.equal(waitStep(T({ note: 'Please look' }), {}).do, 'to_agent');
  assert.equal(waitStep(T({ note: 'Your choice ✅/❌' }), { askOpen: true }).do, 'keep');
  // "waiting for your OK" is not a third party; a Decision id in the note is read as its card.
  assert.notEqual(waitStep(T({ note: 'waiting for your OK' }), {}).do, 'other');
  assert.equal(decisionIn('Waiting on Decision receSVV2c2EwelouH (add the 3 rows)'), 'receSVV2c2EwelouH');
  // Engine tasks (plans, bounce, ramp) keep their own flow when no card is linked.
  assert.equal(waitStep(T({ key: 'plan:4', note: 'Plan + sample waiting for your OK (approval 1)' }), {}).do, 'keep');
});

test('Deploy: over only when the engine runs a commit first seen after the wait began', () => {
  assert.equal(deployedSince('2026-11-29T12:00:00Z', { sha: C2, firstSeen: '2026-11-30T09:00:00Z' }), true);
  assert.equal(deployedSince('2026-11-30T12:00:00Z', { sha: C2, firstSeen: '2026-11-30T09:00:00Z' }), false);
  assert.equal(deployedSince('2026-11-29T12:00:00Z', null), false);
});

test("Cole's won-deal task: Won now = closed; stale result = re-check first; still missing = card; already on a card = left", () => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  const t = { created: '2026-11-29T10:00:00Z', decision: null, waitingOn: null };
  const fresh = '2026-11-30T14:50:00Z';
  assert.equal(wonStep(t, { status: 'already', rowLabel: 'Jordan Tew', note: '', updated: fresh }, now, true).do, 'close');
  assert.equal(wonStep(t, { status: 'marked', rowLabel: 'MJJ', note: '', updated: '2026-11-01T00:00:00Z' }, now, true).do, 'close');
  assert.equal(wonStep(t, { status: 'no_match', rowLabel: '', note: 'No row', updated: '2026-11-30T10:00:00Z' }, now, true).do, 'recheck');
  assert.equal(wonStep(t, null, now, true).do, 'recheck');
  assert.deepEqual(wonStep(t, { status: 'no_match', rowLabel: '', note: 'No Sales Data row has x@y.com.', updated: fresh }, now, true), { do: 'card', why: 'No Sales Data row has x@y.com.' });
  assert.match((wonStep(t, { status: 'planned', rowLabel: 'Zach', note: '', updated: fresh }, now, true) as any).why, /dry run/);
  assert.equal(wonStep(t, null, now, false).do, 'card');
  assert.equal(wonStep({ ...t, decision: 'recX' }, { status: 'no_match', rowLabel: '', note: '', updated: fresh }, now, true).do, 'leave');
});

test('The generic worker works a task AS that agent, with its skill file and the same approval rules', () => {
  const b = genericBrief('Cole');
  assert.match(b, /work it AS Cole \(read skills\/cole-sales-closing\/SKILL\.md first\)/);
  assert.match(b, /ONE Decision card for Alex/);
  assert.match(genericBrief('Ledger'), /skills\/ledger-finance\/SKILL\.md/);
});

// ---------- the sync on a database ----------
test('a routine task (not Fix-it) waiting on you follows the card in its note: Done → done, Failed → back to the agent', { skip }, async () => {
  tables[DECISIONS] = {
    recDONEAAAAAAAAAA: { [DF.status]: 'Done', [DF.action]: 'Apply Riley Fix', [DF.result]: 'Approved: built' },
    recFAILAAAAAAAAAA: { [DF.status]: 'Failed', [DF.action]: 'Apply Riley Fix', [DF.result]: 'Failed: n8n fix not applied' },
  };
  const mk = async (key: string, title: string, note: string) => {
    await upsertAgentTask(db, { agent: 'Riley', key, title, status: 'waiting_alex', note });
    return Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0].id);
  };
  const done = await mk('routine:restart-contacts', 'Repair contact sample restart', 'Built Restart Contacts, tests 39/39. Decision recDONEAAAAAAAAAA');
  const failed = await mk('routine:mjj-sync', 'Repair mailbox sync/counts', '1-line patch ready. Decision recFAILAAAAAAAAAA');
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  await settleFires();
  assert.equal((await task(done)).status, 'done');
  assert.deepEqual([(await task(failed)).status, (await task(failed)).waiting_label], ['open', 'Waiting on Riley']);
});

test("Alex's Riley list: nothing says Waiting on you without a card; dry run changes nothing; apply moves each the right way, one card, deduped", { skip }, async () => {
  tables[DECISIONS] = {
    receSVV2c2EwelouH: { [DF.status]: 'Done', [DF.action]: 'None', [DF.decidedBy]: 'Alex' },
    recOPENAAAAAAAAAA: { [DF.status]: 'Waiting', [DF.action]: 'None' },
  };
  const make = await riley('Old Make "untracked reply" webhook holds 164 unrouted EmailBison items', 'Delete them? Riley will post the delete.');
  const n8n = await riley("n8n workflow y1_4M2 can't write a Status to Airtable", 'Needs the engine deploy of fix recmkk8mAAAAAAAAAA. No n8n step for you.');
  const alert = await riley('60% alert for campaign 639 sent, but the step after it failed', 'Same: needs that deploy.');
  const reddit = await riley('Reddit blocks the Make RSS relay', 'Switch the relay to the Reddit API? Your choice ✅/❌');
  const sales = await riley('Sales data: Agreements with no Sales Data row', 'Waiting on Decision receSVV2c2EwelouH (add the 3 missing rows).');
  const real = await riley('Rest inbox', 'Card waiting (Decision recOPENAAAAAAAAAA)');

  const dry = await syncTaskWaits({ db, cfg: cfg(), at, apply: false, now: new Date(clock) });
  assert.equal(dry.lines.length, 6, taskWaitReport(dry)); // 5 moved + the real card linked
  assert.equal(dry.cards, 1);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_agent_tasks WHERE status='waiting_alex'`)).rows[0].n, 6, 'dry run changes nothing');
  assert.equal(creates.length, 0); assert.equal((await pending()).length, 0);
  assert.match(taskWaitReport(dry), /^Would change 6 tasks, would make 1 card\./);

  const r = await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  await settleFires();
  const st = async (id: number) => { const x = await task(id); return [x.status, x.waiting_label]; };
  assert.deepEqual(await st(make), ['open', 'Waiting on Riley']);
  // The deploy is live (a commit first seen after the note): straight back to Riley to check.
  assert.deepEqual(await st(n8n), ['open', 'Waiting on Riley']);
  assert.deepEqual(await st(alert), ['open', 'Waiting on Riley']);
  assert.deepEqual(await st(reddit), ['waiting_alex', null]);
  assert.deepEqual(await st(sales), ['open', 'Waiting on Riley']);
  assert.deepEqual(await st(real), ['waiting_alex', null]);
  assert.equal((await task(real)).decision_rec, 'recOPENAAAAAAAAAA', 'the open card is linked');
  // One card for the choice, Action None, linked to the task.
  assert.equal(creates.length, 1);
  assert.equal(creates[0][DF.action], 'None'); assert.equal(creates[0][DF.agent], 'Riley'); assert.equal(creates[0][DF.status], 'New');
  assert.equal((await task(reddit)).decision_rec, 'recCARD0000000000');
  assert.equal(r.cards, 1);
  // Each one moved back is sent to Riley's routine, with its task id (and so its update link).
  const p = await pending();
  assert.deepEqual(p.map((x) => Number(x.task_id)).sort((a, b) => a - b), [make, n8n, alert, sales].sort((a, b) => a - b));
  assert.ok(p.every((x) => x.agent === 'Riley'));
  assert.equal(calls.length, 1, 'one start (the 2-minute window merges them)');
  assert.match(calls[0].text, /HQ task update link: https:\/\/engine\.example\/agent-task\/\d+\?a=Riley/);
  // Again: nothing more (no second card, no second start).
  const again = await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock + 60_000) });
  assert.equal(creates.length, 1); assert.equal(again.cards, 0);
  assert.equal((await pending()).length, 4);
  // Alex ❌ on the choice card: the task closes.
  tables[DECISIONS].recCARD0000000000[DF.status] = 'Rejected';
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock + 120_000) });
  assert.equal((await task(reddit)).status, 'done');
  // Needs you would now count only the real card.
  const list = await listAgentTasks(db, { agent: 'Riley' });
  assert.deepEqual(list.filter((t) => t.status === 'waiting_alex').map((t) => t.id), [real]);
  assert.equal(list.find((t) => t.id === make)?.waitingLabel, 'Waiting on Riley');
});

test('Deploy wait: "Waiting on deploy" until a newer commit runs, then back to the agent once', { skip }, async () => {
  await db.query(`INSERT INTO engine_commits (commit_sha, first_seen_at) VALUES ($1, $2)`, [C1, new Date(clock - 40 * 3_600_000)]);
  const id = await riley('n8n workflow cannot write Status', 'Needs the engine deploy of the fix.');
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  let x = await task(id);
  assert.deepEqual([x.status, x.waiting_on, x.waiting_label], ['in_progress', 'deploy', 'Waiting on deploy']);
  assert.equal((await pending()).length, 0);
  // Same commit an hour later (a restart): still waiting.
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock + 3_600_000) });
  assert.equal((await task(id)).waiting_on, 'deploy');
  // The deploy: a new commit.
  await syncTaskWaits({ db, cfg: cfg({ engineCommit: C2 }), at, apply: true, now: new Date(clock + 7_200_000) });
  await settleFires();
  x = await task(id);
  assert.deepEqual([x.status, x.waiting_label], ['open', 'Waiting on Riley']);
  const p = await pending();
  assert.equal(p.length, 1); assert.equal(p[0].dedupe_key, `taskwait:${id}:deploy:${C2}`);
  assert.match(p[0].reason, /^Deployed: check your fix and finish/);
});

test("Cole's won tasks: the Won row there now = closed; still missing = ONE card (Riley does it on ✅); approved = Riley works them as Cole", { skip }, async () => {
  const fresh = new Date(clock - 5 * 60_000);
  const mk = async (lead: string) => {
    const title = `${WON_TASK_PREFIX}${lead}`;
    const key = fixItKey('Cole', title, '');
    await upsertAgentTask(db, { agent: 'Cole', key, title, status: 'open', note: 'Asked in HQ by Alex: fix it', details: 'Close opportunity x' });
    await db.query(`UPDATE hq_agent_tasks SET created_at = $2, updated_at = $2 WHERE source_key=$1`, [key, new Date(clock - 27 * 3_600_000)]);
    return Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0].id);
  };
  const jordan = await mk('Jordan Tew'), peter = await mk('Peter Michaud'), zach = await mk('Zach Keahey');
  const won = (opp: string, lead: string, status: string, note = '') => db.query(`INSERT INTO hq_won_sync (opp_id, lead_name, status, row_label, note, updated_at) VALUES ($1,$2,$3,$4,$5,$6)`, [opp, lead, status, status === 'already' ? lead : '', note, fresh]);
  await won('oppo_1', 'Jordan Tew', 'already');
  await won('oppo_2', 'Peter Michaud', 'no_match', 'No Sales Data row has peter@x.com or the company "Peter Michaud".');
  await won('oppo_3', 'Zach Keahey', 'ambiguous', '2 Sales Data rows are for "Zach Keahey". Not guessed.');
  const c = cfg({ closeApiKey: 'k', airtableApiKey: 'a', wonSyncEveryMin: 15 });
  await syncTaskWaits({ db, cfg: c, at, apply: true, now: new Date(clock) });
  assert.equal((await task(jordan)).status, 'done');
  assert.match((await task(jordan)).done_note, /Sales Data has it as Won now \("Jordan Tew"\)/);
  assert.equal(creates.length, 1, 'one card for all of them');
  assert.equal(creates[0][DF.agent], 'Riley'); assert.equal(creates[0][DF.action], 'None');
  assert.match(String(creates[0][DF.title]), /^Sales Data: 2 deals won in Close, not marked Won/);
  assert.match(String(creates[0][DF.checked]), /Peter Michaud: No Sales Data row/);
  assert.match(String(creates[0][DF.checked]), /Zach Keahey: 2 Sales Data rows/);
  for (const id of [peter, zach]) { const x = await task(id); assert.deepEqual([x.status, x.decision_rec], ['waiting_alex', 'recCARD0000000000']); }
  assert.deepEqual((await tasksForDecision(db, 'recCARD0000000000')).sort(), [peter, zach].sort());
  // No second card on the next run.
  await syncTaskWaits({ db, cfg: c, at, apply: true, now: new Date(clock + 60_000) });
  assert.equal(creates.length, 1);
  // ✅ (the decisions loop marks it Done; Action None): both go to Riley's routine, worked as Cole, Cole's own update links.
  tables[DECISIONS].recCARD0000000000[DF.status] = 'Done';
  await syncTaskWaits({ db, cfg: c, at, apply: true, now: new Date(clock + 120_000) });
  await settleFires();
  for (const id of [peter, zach]) { const x = await task(id); assert.deepEqual([x.status, x.waiting_label], ['open', 'Waiting on Riley (for Cole)']); }
  const p = await pending();
  assert.equal(p.length, 2); assert.ok(p.every((x) => x.agent === 'Riley' && x.dedupe_key.startsWith('generic:')));
  assert.match(p[0].reason, /^For Cole \(no routine of its own\): Card decided/);
  assert.match(p[0].details, /work it AS Cole \(read skills\/cole-sales-closing\/SKILL\.md first\)/);
  assert.match(calls[0].text, /agent-task\/\d+\?a=Cole/);
  // Later the Won sync finds them Won: closed.
  await db.query(`UPDATE hq_won_sync SET status='marked', updated_at=$1`, [new Date(clock + 600_000)]);
  await syncTaskWaits({ db, cfg: c, at, apply: true, now: new Date(clock + 700_000) });
  for (const id of [peter, zach]) assert.equal((await task(id)).status, 'done');
});

test('A stale Won result is checked again first (a Won sync run is queued), not carded', { skip }, async () => {
  const title = `${WON_TASK_PREFIX}Wilbur Hilton`;
  await upsertAgentTask(db, { agent: 'Cole', key: fixItKey('Cole', title, ''), title, status: 'open', note: 'Asked in HQ by Alex: fix it' });
  await db.query(`INSERT INTO hq_won_sync (opp_id, lead_name, status, note, updated_at) VALUES ('oppo_w','Wilbur Hilton','no_match','none', now() - interval '3 days')`);
  await db.query(`DELETE FROM jobs WHERE kind='sales.won_sync'`);
  const r = await syncTaskWaits({ db, cfg: cfg({ closeApiKey: 'k', airtableApiKey: 'a', wonSyncEveryMin: 15 }), at, apply: true });
  assert.equal(creates.length, 0);
  assert.equal(r.lines[0].to, 'Waiting on the Won sync');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='sales.won_sync'`)).rows[0].n, 1);
  await db.query(`DELETE FROM jobs WHERE kind='sales.won_sync'`);
});

test("Every agent's open task gets a worker: Riley's routine works it as that agent; an engine job's task is left to the engine; no routine at all = \"No worker for this agent yet\"", { skip }, async () => {
  const mk = async (agent: string, key: string, title: string, extra: Record<string, unknown> = {}) => {
    await upsertAgentTask(db, { agent, key, title, status: 'open', note: 'Asked in HQ', ...extra });
    await db.query(`UPDATE hq_agent_tasks SET created_at = $2, updated_at = $2, started_at = $2 WHERE source_key=$1`, [key, new Date(clock - 3_600_000)]);
    return Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0].id);
  };
  const atlas = await mk('Atlas', fixItKey('Atlas', 'Check GMG copy', ''), 'Check GMG copy');
  const ledger = await mk('Ledger', 'renewal:x', 'Reconcile November');
  const engine = await mk('Atlas', 'plan:9', 'New campaign for X', { job: { kind: 'campaign.pipeline', recordId: 'campaign-pipeline' } });
  const own = await mk('Riley', fixItKey('Riley', 'Own task', ''), 'Own task');
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  await settleFires();
  assert.equal((await task(atlas)).waiting_label, 'Waiting on Riley (for Atlas)');
  assert.equal((await task(ledger)).waiting_label, 'Waiting on Riley (for Ledger)');
  assert.equal((await task(engine)).waiting_on, null, 'the engine job moves it');
  assert.equal((await task(own)).waiting_on, null, "Riley's own task goes by Riley's own sweep (fire.ts)");
  const p = await pending();
  assert.deepEqual(p.map((x) => Number(x.task_id)).sort(), [atlas, ledger].sort());
  assert.match(p.find((x) => Number(x.task_id) === ledger)!.details, /skills\/ledger-finance\/SKILL\.md/);
  // Once only.
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock + 60_000) });
  assert.equal((await pending()).length, 2);

  // No routine anywhere: said honestly, not "Not started".
  await db.query('TRUNCATE agent_fire_pending');
  const echo = await mk('Echo', fixItKey('Echo', 'Draft reply', ''), 'Draft reply');
  await syncTaskWaits({ db, cfg: noRoutines(), at, apply: true, now: new Date(clock) });
  const x = await task(echo);
  assert.deepEqual([x.status, x.waiting_on, x.waiting_label], ['open', 'no_worker', NO_WORKER]);
  assert.equal((await pending()).length, 0);
});

test('A status change clears what the task waited on; done clears it too', { skip }, async () => {
  await upsertAgentTask(db, { agent: 'Riley', key: 'k1', title: 'T', status: 'in_progress', waitingOn: { kind: 'deploy', label: 'Waiting on deploy' } });
  let r = (await listAgentTasks(db, { agent: 'Riley' }))[0];
  assert.deepEqual([r.waitingOn, r.waitingLabel], ['deploy', 'Waiting on deploy']);
  await upsertAgentTask(db, { agent: 'Riley', key: 'k1', title: 'T', note: 'still waiting' });
  r = (await listAgentTasks(db, { agent: 'Riley' }))[0];
  assert.equal(r.waitingOn, 'deploy', 'a note alone keeps it');
  await upsertAgentTask(db, { agent: 'Riley', key: 'k1', title: 'T', status: 'waiting_alex' });
  r = (await listAgentTasks(db, { agent: 'Riley' }))[0];
  assert.equal(r.waitingOn, null);
  assert.ok('error' in await upsertAgentTask(db, { agent: 'Riley', key: 'k2', title: 'T', waitingOn: { kind: 'nope' as never, label: 'x' } }));
});

// ---------- always on: stalls, progress %, estimates, write-back ----------
test('Progress: the percentage comes from real steps only; every task has an estimate after its first minutes (stated, step pace, history, else a first estimate)', () => {
  const s = progressView({ status: 'in_progress', step: 3, total: 5, label: 'Testing the fix' });
  assert.deepEqual([s.pct, s.text], [60, 'Step 3 of 5 · 60% · Testing the fix']);
  assert.equal(progressView({ status: 'in_progress', step: null, total: null, label: null }).pct, null, 'no steps = no invented share');
  assert.equal(progressView({ status: 'done', step: null, total: null, label: null }).pct, 100);
  const now = new Date('2026-11-30T15:00:00Z');
  const base = { agent: 'Cole', key: 'fixit:Cole:x', status: 'in_progress' as const, started: '2026-11-30T14:00:00Z', done: null, waitingUntil: null };
  const none = new Map();
  assert.match(etaView({ ...base, etaAt: '2026-11-30T16:00:00Z' }, none, now).text, /^Cole's estimate · expected by /);
  const pace = etaView({ ...base, step: 1, total: 4 }, none, now);
  assert.equal(pace.basis, 'steps'); assert.match(pace.text, /^About ~3 h left at this pace · expected by /);
  const first = etaView(base, none, now);
  assert.equal(first.basis, 'default'); assert.match(first.text, /^About 2 h of work · expected by /);
  assert.equal(etaView({ ...base, status: 'open', started: '2026-11-30T14:58:00Z' }, none, now).text, 'No estimate yet', 'only in the first minutes');
  const late = etaView({ ...base, started: '2026-11-30T10:00:00Z' }, none, now);
  assert.equal(late.late, true); assert.match(late.text, /^Taking longer than expected/);
});

test('Write-back: the task link takes eta_minutes and "failed" (with why); HQ shows Failed and the estimate', { skip }, async () => {
  assert.ok('error' in checkTaskUpdate({ status: 'failed' }), 'failed needs a why');
  assert.ok('error' in checkTaskUpdate({ eta_minutes: 0 }));
  assert.deepEqual(checkTaskUpdate({ eta_minutes: 90 }), { etaMinutes: 90 });
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:w', title: 'W', status: 'open' });
  const id = Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key='fixit:Riley:w'`)).rows[0].id);
  const now = new Date();
  assert.equal((await applyTaskLink(db, id, 'Riley', { status: 'in_progress', eta_minutes: 60, step: 0, total: 3 }, now)).status, 200);
  let t = (await listAgentTasks(db, { agent: 'Riley' }, now))[0];
  assert.equal(t.eta.basis, 'stated'); assert.match(t.eta.text, /^Riley's estimate · expected by /);
  assert.equal(t.progress.text, 'Step 0 of 3 · 0%');
  assert.equal((await applyTaskLink(db, id, 'Riley', { status: 'failed', note: 'n8n API refused the key' }, now)).status, 200);
  t = (await listAgentTasks(db, { agent: 'Riley' }, now))[0];
  assert.deepEqual([t.status, t.waitingOn, t.waitingLabel, t.note], ['in_progress', 'failed', 'Failed', 'n8n API refused the key']);
  assert.equal((await applyTaskLink(db, id, 'Riley', { status: 'done', note: 'Fixed with a new key' }, now)).status, 200);
  t = (await listAgentTasks(db, { agent: 'Riley', doneDays: 1 }, now))[0];
  assert.deepEqual([t.status, t.waitingOn ?? null], ['done', null]);
});

test('Always on: a new task is picked up without a press; a stalled one is re-sent once, then flagged; moving it clears the flag', { skip }, async () => {
  // A new Fix-it task for an agent without a routine: picked up by the next sync (no button), worked by Riley as Scribe.
  const key = fixItKey('Scribe', 'Rewrite email 2', '');
  await upsertAgentTask(db, { agent: 'Scribe', key, title: 'Rewrite email 2', status: 'open', note: 'Asked in HQ by Alex: fix it' });
  await db.query(`UPDATE hq_agent_tasks SET created_at=$2, updated_at=$2, started_at=$2 WHERE source_key=$1`, [key, new Date(clock - 5 * 60_000)]);
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  await settleFires();
  const id = Number((await db.query(`SELECT id FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0].id);
  assert.equal((await pending()).length, 1); assert.equal(calls.length, 1);
  // Riley starts it, then goes quiet for 2 hours.
  const startedAt = new Date(clock + 60_000);
  await applyTaskLink(db, id, 'Scribe', { status: 'in_progress', step: 1, total: 3, label: 'Reading the thread' }, startedAt);
  await db.query(`UPDATE hq_agent_tasks SET updated_at=$2 WHERE id=$1`, [id, startedAt]);
  clock += 2 * 3_600_000;
  const r1 = await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  await settleFires();
  const p = await pending();
  assert.equal(p.length, 2); assert.match(p[1].reason, /^For Scribe \(no routine of its own\): Still on it\? No update for 1\d\d min/);
  assert.ok(p[1].dedupe_key.includes(':stall:'));
  assert.ok(r1.lines.some((l) => l.taskId === id && /re-sent to Riley/.test(l.why)));
  // Again a minute later: not re-sent twice.
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock + 60_000) });
  assert.equal((await pending()).length, 2);
  // Still nothing 90 minutes after the re-send: flagged on the card.
  clock += 95 * 60_000;
  await syncTaskWaits({ db, cfg: cfg(), at, apply: true, now: new Date(clock) });
  let t = await task(id);
  assert.equal(t.waiting_label, 'Stalled: re-sent to Riley, no update');
  assert.equal((await pending()).length, 2, 'flagged, not re-sent again');
  // The worker moves it: the flag goes.
  await applyTaskLink(db, id, 'Scribe', { step: 2, total: 3, label: 'Writing' }, new Date(clock));
  t = await task(id);
  assert.equal(t.waiting_on, null);
});
