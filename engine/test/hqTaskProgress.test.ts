// Task progress and estimates (Alex 2026-11-29: "estimated completion time and a progress bar that
// fills as it progresses for all agents"), and the signed task-update links agent routines use to move
// their own HQ tasks. No invented percentages: the bar fills from real steps or the status stage, and
// the estimate is the agent's own median of 3+ past tasks. Fake fetch only: nothing reaches a real API.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertAgentTask, listAgentTasks } from '../src/hq/agentTasks.js';
import { approxDuration, checkSteps, etaView, exactDuration, progressView, taskKind, whenText, type EtaStats } from '../src/hq/taskProgress.js';
import { applyTaskLink, checkTaskUpdate, taskLinkOk, taskLinkSig, taskLinkUrl, TASK_LINK } from '../src/hq/taskLink.js';
import { planStep, planTaskView, syncPlanTasks, PLAN_STEPS } from '../src/hq/generators.js';
import { fireRuntime, fireText, flushAgent, resendStaleTasks, settleFires, resetFireWarnings, FIRE_WINDOW_MS, RESEND_AFTER_MS } from '../src/agents/fire.js';
import { fixIt } from '../src/hq/fixIt.js';
import { subscribeLive, _resetLive, type LiveEvent } from '../src/instant/live.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const TOKEN = 'test-fire-token-not-a-secret-9Zp';
const RILEY_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_riley_test/fire';
const HOUR = 3_600_000, MIN = 60_000;

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_HOST: 'hq.test.local', ENGINE_HOST: 'engine.test.local', RILEY_FIRE_URL: RILEY_URL, RILEY_FIRE_TOKEN: TOKEN } as NodeJS.ProcessEnv), dryRun: false, ...over };
}
const alex = { id: 1, email: 'alex@example.com', name: 'Alex', role: 'owner' as const };

let db: Db, server: http.Server, port = 0;
let clock = Date.parse('2026-11-29T15:00:00Z');
let calls: { url: string; body: { text: string } }[] = [];
const realRuntime = { ...fireRuntime };
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(async () => { Object.assign(fireRuntime, realRuntime); _resetLive(); if (!skip) { server.close(); await db.end(); } });
beforeEach(async () => {
  calls = []; clock = Date.now();
  fireRuntime.now = () => new Date(clock);
  fireRuntime.sleep = async () => undefined;
  fireRuntime.log = () => undefined;
  fireRuntime.fetch = (async (u: any, init: any) => {
    calls.push({ url: String(u), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify({ claude_code_session_id: `s${calls.length}`, claude_code_session_url: `https://claude.ai/code/s${calls.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  resetFireWarnings();
  if (!skip) await db.query('TRUNCATE hq_agent_tasks, hq_agent_task_link_updates, agent_fire_pending, agent_fires, agent_fire_state, campaign_plans RESTART IDENTITY CASCADE');
});

function post(path: string, body: unknown, host = 'engine.test.local'): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject); req.end(data);
  });
}
const pathOf = (link: string) => { const u = new URL(link); return `${u.pathname}${u.search}`; };
const noPct = (s: string) => assert.doesNotMatch(s, /\d\s*%|percent/i, `no percentage in "${s}"`);

// ---------- pure parts ----------
test('Steps: whole numbers, 1 ≤ total ≤ 50, 0 ≤ step ≤ total; the label is one short line', () => {
  assert.deepEqual(checkSteps({ step: 3, total: 5, label: '  Verifying\n the emails ' }), { step: 3, total: 5, label: 'Verifying the emails' });
  assert.deepEqual(checkSteps({ step: 0, total: 1 }), { step: 0, total: 1, label: '' });
  assert.equal(checkSteps(null), null);
  for (const bad of [{ step: 6, total: 5 }, { step: -1, total: 5 }, { step: 1, total: 51 }, { step: 0, total: 0 }, { step: 1.5, total: 3 }, { step: '2', total: 3 }, { total: 3 }, { step: 1, total: 3, label: 7 }]) {
    assert.ok('error' in (checkSteps(bad) as object), JSON.stringify(bad));
  }
  assert.equal(checkSteps({ step: 1, total: 2, label: 'x'.repeat(200) }) && (checkSteps({ step: 1, total: 2, label: 'x'.repeat(200) }) as any).label.length, 80);
});

test('Bar: real steps when known ("Step 3 of 5 · 60% · label": a share of real steps, Alex 2026-11-30), otherwise the stage with no percentage', () => {
  const s = progressView({ status: 'in_progress', step: 3, total: 5, label: 'Verifying emails' });
  assert.deepEqual([s.mode, s.filled, s.of, s.text], ['steps', 3, 5, 'Step 3 of 5 · 60% · Verifying emails']);
  assert.deepEqual([progressView({ status: 'done', step: 2, total: 5, label: '' }).filled, progressView({ status: 'done', step: 2, total: 5, label: '' }).text], [5, 'Done'], 'done = full');
  const stages = (['open', 'in_progress', 'waiting_alex', 'done'] as const).map((st) => progressView({ status: st, step: null, total: null, label: null }));
  assert.deepEqual(stages.map((x) => [x.mode, x.filled, x.of, x.text]), [['stage', 0, 3, 'Not started'], ['stage', 1, 3, 'In progress'], ['stage', 2, 3, 'Waiting on you'], ['stage', 3, 3, 'Done']]);
  for (const x of stages) noPct(x.text); // no steps = no share shown
  assert.equal(s.pct, 60);
});

test('Kind = the task key before the first ":"; durations and New York times read simply', () => {
  assert.equal(taskKind('fixit:Riley:ab12'), 'fixit');
  assert.equal(taskKind('plan-next:recX'), 'plan-next');
  assert.equal(taskKind('plan:7'), 'plan');
  assert.deepEqual([approxDuration(25 * MIN), approxDuration(2 * HOUR), approxDuration(1.6 * HOUR), approxDuration(30 * HOUR), approxDuration(3 * 24 * HOUR)], ['~25 min', '~2 h', '~1.5 h', '~30 h', '~3 d']);
  assert.deepEqual([exactDuration(80 * MIN), exactDuration(45 * MIN), exactDuration(20_000), exactDuration(51 * HOUR)], ['1 h 20 m', '45 m', 'under a minute', '2 d 3 h']);
  const now = new Date('2026-11-29T18:00:00Z'); // 1:00 PM in New York
  assert.equal(whenText(new Date('2026-11-29T21:30:00Z'), now), '4:30 PM ET');
  assert.equal(whenText(new Date('2026-11-30T21:30:00Z'), now), '11/30, 4:30 PM ET');
  assert.equal(whenText(new Date('2026-12-09T21:30:00Z'), now), '12/9');
});

test('Estimate (pure): ≥ 3 samples of the same kind, else the agent, else a first estimate for the kind (2026-11-30); late, waits and done', () => {
  const now = new Date('2026-11-29T18:00:00Z');
  const t = (over: Partial<Parameters<typeof etaView>[0]> = {}) => ({ agent: 'Riley', key: 'fixit:Riley:1', status: 'in_progress' as const, started: new Date(now.getTime() - 30 * MIN).toISOString(), done: null, waitingUntil: null, ...over });
  const stats: EtaStats = new Map([['Riley|fixit', { n: 3, medianMs: 2 * HOUR }], ['Riley|*', { n: 5, medianMs: HOUR }]]);
  const on = etaView(t(), stats, now);
  assert.equal(on.text, 'Usually ~2 h · expected by 2:30 PM ET'); assert.equal(on.late, false); assert.equal(on.basis, 'kind');
  const late = etaView(t({ started: new Date(now.getTime() - 3 * HOUR).toISOString() }), stats, now);
  assert.deepEqual([late.text, late.tone, late.late], ['Taking longer than usual (usually ~2 h)', 'warn', true]);
  const onYou = etaView(t({ status: 'waiting_alex', started: new Date(now.getTime() - 3 * HOUR).toISOString() }), stats, now);
  assert.deepEqual([onYou.text, onYou.late], ['Waiting on you (usually ~2 h)', false], 'waiting on Alex is not the agent running late');
  assert.equal(etaView(t({ key: 'bounce:1:2' }), stats, now).basis, 'agent', 'kind under 3: all of the agent\'s tasks');
  assert.equal(etaView(t({ key: 'bounce:1:2' }), new Map([['Riley|fixit', { n: 2, medianMs: HOUR }], ['Riley|*', { n: 2, medianMs: HOUR }]]), now).text, 'About 2 h of work · expected by 2:30 PM ET');
  // 2026-11-30: a campaign is a couple of hours of work; 3 days of history measured waiting, not work.
  const camp = etaView(t({ agent: 'Atlas', key: 'plan:9' }), new Map([['Atlas|plan', { n: 6, medianMs: 3 * 24 * HOUR }]]), now);
  assert.equal(camp.text, 'About 2 h of work · expected by 2:30 PM ET');
  assert.equal(camp.basis, 'default');
  assert.equal(etaView(t({ agent: 'Riley', key: 'rest:recA' }), new Map([['Riley|rest', { n: 4, medianMs: 3 * 24 * HOUR }]]), now).basis, 'kind', 'an inbox rest really takes days');
  const wait = etaView(t({ waitingUntil: '2026-12-02T14:00:00.000Z', started: new Date(now.getTime() - 9 * HOUR).toISOString() }), stats, now);
  assert.deepEqual([wait.text, wait.late], ['Waiting until 12/2, 9:00 AM ET', false]);
  assert.deepEqual([etaView(t({ status: 'done', done: new Date(now.getTime() + 50 * MIN).toISOString() }), stats, now).text, etaView(t({ status: 'done', done: new Date(now.getTime() + 50 * MIN).toISOString() }), stats, now).tone], ['Done in 1 h 20 m', 'good']);
  for (const x of [on, late, onYou, wait]) noPct(x.text);
});

test('Campaign pipeline: every live plan state is a real step of the same fixed total', () => {
  assert.equal(PLAN_STEPS.length, 17);
  assert.deepEqual(planStep('planning'), { step: 1, total: 17, label: 'Writing the plan' });
  assert.deepEqual(planStep('verify'), { step: 9, total: 17, label: 'Verifying emails' });
  assert.equal(planStep('approval_ladder')!.step, planStep('expand')!.step, 'a new rung goes back to Expand');
  assert.equal(planStep('prospect_review')!.step, planStep('client_review')!.step);
  assert.deepEqual(planStep('launching'), { step: 17, total: 17, label: 'Launching' });
  assert.equal(planStep('stuck'), undefined, 'stuck keeps the last step');
  for (const s of ['planning', 'filters', 'tam', 'sample', 'approval1', 'expand', 'approval_ladder', 'contacts_sample', 'approval_contacts', 'contacts', 'verify', 'enrich', 'enrich_prompt', 'enrich_run', 'qa', 'approval2', 'approval2_wait', 'client_review', 'prospect_draft', 'prospect_email', 'prospect_review', 'client_approved', 'spintax', 'need_inboxes', 'building', 'launching']) assert.ok(planStep(s), s);
  const v = planTaskView({ id: 1, client: 'GMG', state: 'qa', copy_state: 'ready', plan_error: null, campaign_name: '', created_at: '2026-11-28T10:00:00Z', updated_at: '2026-11-28T10:00:00Z' });
  assert.deepEqual(v.progress, { step: 11, total: 17, label: 'Automated QA' });
});

// ---------- stored ----------
test('Steps are stored, validated, cleared with null, dropped when a done task is reopened, and move "updated"', { skip }, async () => {
  const r = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', status: 'in_progress', progress: { step: 1, total: 4, label: 'Reading the logs' } });
  assert.ok(!('error' in r));
  let [t] = await listAgentTasks(db);
  assert.deepEqual([t.step, t.total, t.label, t.progress.text, t.kind], [1, 4, 'Reading the logs', 'Step 1 of 4 · 25% · Reading the logs', 'fixit']);
  await db.query(`UPDATE hq_agent_tasks SET updated_at = now() - interval '3 days'`);
  const moved = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', progress: { step: 2, total: 4, label: 'Testing the fix' } });
  assert.ok(!('error' in moved) && moved.changed, 'a new step is a visible change');
  [t] = await listAgentTasks(db);
  assert.equal(t.stalled, false, 'a step resets "no update"');
  const same = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', progress: { step: 2, total: 4, label: 'Testing the fix' } });
  assert.ok(!('error' in same) && !same.changed);
  const kept = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', note: 'halfway' });
  assert.ok(!('error' in kept)); [t] = await listAgentTasks(db); assert.equal(t.step, 2, 'left out keeps the steps');
  assert.match(String((await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', progress: { step: 5, total: 4 } }) as any).error), /step must be 0 to total/);
  assert.match(String((await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', progress: { step: 1, total: 60 } }) as any).error), /total must be 1 to 50/);
  await assert.rejects(db.query(`UPDATE hq_agent_tasks SET progress_step=9, progress_total=4`), /progress_check/, 'the table refuses it too');
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', progress: null });
  [t] = await listAgentTasks(db); assert.deepEqual([t.step, t.progress.mode, t.progress.text], [null, 'stage', 'In progress']);
  // Done, then reopened: a new round of work (started now, no old steps).
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', status: 'done', progress: { step: 4, total: 4 } });
  await db.query(`UPDATE hq_agent_tasks SET started_at = now() - interval '5 days'`);
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:a', title: 'Fix X', status: 'open' });
  [t] = await listAgentTasks(db);
  assert.equal(t.step, null);
  assert.ok(Date.now() - Date.parse(t.started) < 60_000, 'reopened = started again');
});

async function doneTask(agent: string, key: string, minutes: number, endedHoursAgo = 24, now = Date.now()) {
  await upsertAgentTask(db, { agent, key, title: key, status: 'in_progress' });
  const done = new Date(now - endedHoursAgo * HOUR);
  await db.query(`UPDATE hq_agent_tasks SET status='done', done_at=$2, started_at=$3 WHERE source_key=$1`, [key, done, new Date(done.getTime() - minutes * MIN)]);
}

test('Estimate (stored): median of the same kind in ONE query, falls back to the agent, needs 3, ignores >90 days', { skip }, async () => {
  const now = new Date();
  for (const [k, m] of [['fixit:Riley:1', 60], ['fixit:Riley:2', 120], ['fixit:Riley:3', 300]] as const) await doneTask('Riley', k, m);
  for (const [k, m] of [['bounce:1:1', 10], ['bounce:1:2', 10]] as const) await doneTask('Riley', k, m);
  await doneTask('Riley', 'fixit:Riley:old', 9000, 24 * 100); // 100 days ago: not counted
  await doneTask('Atlas', 'plan:1', 30); await doneTask('Atlas', 'plan:2', 30);
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:now', title: 'Fix now', status: 'in_progress' });
  await upsertAgentTask(db, { agent: 'Riley', key: 'bounce:1:3', title: 'Bounce now', status: 'in_progress' });
  await upsertAgentTask(db, { agent: 'Riley', key: 'rest:recA', title: 'Rest now', status: 'open' });
  await upsertAgentTask(db, { agent: 'Atlas', key: 'plan:3', title: 'Plan now', status: 'in_progress' });
  await db.query(`UPDATE hq_agent_tasks SET started_at = now() - interval '30 minutes' WHERE status <> 'done'`);
  const seen: string[] = [];
  const spy = db.query.bind(db);
  (db as any).query = (...a: any[]) => { seen.push(String(a[0])); return (spy as any)(...a); };
  const ts = await listAgentTasks(db, {}, now);
  (db as any).query = spy;
  assert.equal(seen.filter((q) => /percentile_cont/.test(q)).length, 1, 'one grouped query for the whole list');
  const by = (key: string) => ts.find((t) => t.key === key)!;
  assert.equal(by('fixit:Riley:now').eta.medianMs, 120 * MIN, 'median of 60, 120, 300 minutes');
  assert.match(by('fixit:Riley:now').eta.text, /^Usually ~2 h · expected by /);
  assert.equal(by('fixit:Riley:now').eta.samples, 3, 'the 100-day-old task is not counted');
  assert.equal(by('bounce:1:3').eta.basis, 'agent', 'only 2 bounce tasks: all 5 of Riley\'s');
  assert.equal(by('bounce:1:3').eta.medianMs, 60 * MIN);
  assert.equal(by('rest:recA').eta.basis, 'agent');
  assert.match(by('plan:3').eta.text, /^About 2 h of work/, 'Atlas has only 2 done tasks: the work estimate for a campaign');
  // Past the usual time: flagged, in the warn tone.
  await db.query(`UPDATE hq_agent_tasks SET started_at = now() - interval '4 hours' WHERE source_key='fixit:Riley:now'`);
  const late = (await listAgentTasks(db, { agent: 'Riley' }, now)).find((t) => t.key === 'fixit:Riley:now')!;
  assert.deepEqual([late.eta.late, late.eta.tone, late.eta.text], [true, 'warn', 'Taking longer than usual (usually ~2 h)']);
  // Done tasks say how long they took.
  const done = (await listAgentTasks(db, { agent: 'Riley', doneDays: 7 }, now)).find((t) => t.key === 'fixit:Riley:2')!;
  assert.equal(done.eta.text, 'Done in 2 h');
  for (const t of ts) { noPct(t.eta.text); noPct(t.progress.text); }
});

test('Every visible task change tells the open pages: in process and through Postgres (the CLI)', { skip }, async () => {
  const events: LiveEvent[] = [];
  const off = subscribeLive((e) => events.push(e));
  const listen = new pg.Client({ connectionString: url! });
  await listen.connect(); await listen.query('LISTEN hq_agent_tasks');
  const notes: string[] = [];
  listen.on('notification', (n) => notes.push(String(n.payload)));
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:n', title: 'N', status: 'open' });
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:n', title: 'N', progress: { step: 1, total: 3 } });
  await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:n', title: 'N', progress: { step: 1, total: 3 } }); // no change
  await upsertAgentTask(db, { agent: 'Sienna', key: 'fixit:Sienna:n', title: 'S', status: 'open' });
  await new Promise((r) => setTimeout(r, 150));
  off(); await listen.end();
  assert.deepEqual(notes, ['Riley', 'Riley', 'Sienna'], 'insert + step change; nothing for an unchanged call');
  assert.equal(events.filter((e) => e.topic === 'team').length, 3);
  assert.equal(events.find((e) => e.topic === 'team' && e.ownerOnly)?.ownerOnly, true, "Sienna's task goes to owners only");
});

test('Campaign plan task: the pipeline state becomes Atlas\'s real step', { skip }, async () => {
  await db.query(`INSERT INTO campaign_plans (id, ws_rec, client, trigger_key, state, created_at, updated_at) VALUES (1, 'recW0000000000001', 'GMG', 'manual:1', 'verify', now(), now())`);
  await syncPlanTasks(db);
  const atlas = async () => (await listAgentTasks(db)).find((x: any) => x.agent === 'Atlas')!;
  let t = await atlas();
  assert.equal(t.progress.text, 'Step 9 of 17 · 53% · Verifying emails');
  await db.query(`UPDATE campaign_plans SET state='stuck', plan_error='x' WHERE id=1`);
  await syncPlanTasks(db);
  t = await atlas();
  assert.deepEqual([t.status, t.step], ['waiting_alex', 9], 'stuck keeps where it was');
});

test('Atlas manages; Scout and Scribe show their own parts of the campaign (Alex 2026-12-02)', { skip }, async () => {
  await db.query(`INSERT INTO campaign_plans (id, ws_rec, client, trigger_key, state, copy_state, created_at, updated_at) VALUES (2, 'recW0000000000002', 'Human Marketing', 'manual:2', 'contacts', 'queued', now(), now())`);
  await syncPlanTasks(db);
  const by = async (agent: string) => (await listAgentTasks(db)).find((x: any) => x.agent === agent && /Human/.test(x.title));
  const scout = await by('Scout'); const scribe = await by('Scribe');
  assert.equal(scout?.title, "Building Human Marketing's list");
  assert.match(scout!.progress.text, /Finding the decision makers/);
  assert.equal(scribe?.title, "Writing Human Marketing's copy");
  assert.equal(scribe?.status, 'in_progress');
  assert.ok(await by('Atlas'), 'Atlas still has the campaign task');
  // The copy is written and the list is done: both close.
  await db.query(`UPDATE campaign_plans SET state='approval2', copy_state='ready' WHERE id=2`);
  await syncPlanTasks(db);
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key='plan:2:scout'`)).rows[0].status, 'done');
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key='plan:2:scribe'`)).rows[0].status, 'done');
});

// ---------- signed task-update links ----------
test('Link: signature accepted; bad, expired, too far ahead or for another agent refused', () => {
  const c = cfg(); const now = Date.parse('2026-11-29T15:00:00Z');
  const link = new URL(taskLinkUrl(c, 12, 'Riley', now));
  assert.equal(link.origin, 'https://engine.test.local');
  assert.equal(link.pathname, '/agent-task/12');
  const [a, e, s] = ['a', 'e', 's'].map((k) => link.searchParams.get(k));
  assert.ok(taskLinkOk(c, 12, a, e, s, now));
  assert.ok(taskLinkOk(c, 12, a, e, s, now + 71 * HOUR), 'valid 72 hours');
  assert.ok(!taskLinkOk(c, 12, a, e, s, now + 73 * HOUR), 'expired');
  assert.ok(!taskLinkOk(c, 13, a, e, s, now), 'another task');
  assert.ok(!taskLinkOk(c, 12, 'Sienna', e, s, now), 'another agent');
  assert.ok(!taskLinkOk(c, 12, a, e, `${s!.slice(0, -2)}xx`, now), 'bad signature');
  assert.ok(!taskLinkOk(cfg({ engineSecret: 'y'.repeat(40) }), 12, a, e, s, now), 'another secret');
  const far = Math.floor(now / 1000) + 30 * 24 * 3600;
  assert.ok(!taskLinkOk(c, 12, 'Riley', String(far), taskLinkSig(c, 12, 'Riley', far), now), 'no links beyond 72 hours');
});

test('Link: only status, step/total/label and a ≤ 300 note; never title, agent, client or link', () => {
  assert.deepEqual(checkTaskUpdate({ status: 'in_progress' }), { status: 'in_progress' });
  assert.deepEqual(checkTaskUpdate({ step: 2, total: 5, label: 'Testing' }), { steps: { step: 2, total: 5, label: 'Testing' } });
  for (const k of ['title', 'agent', 'client', 'link', 'due']) assert.match(String((checkTaskUpdate({ [k]: 'x', status: 'done' }) as any).error), /only status, step, total, label, note, eta_minutes and action/);
  assert.match(String((checkTaskUpdate({ status: 'open' }) as any).error), /in_progress, waiting_alex, done or failed/);
  assert.match(String((checkTaskUpdate({ step: 7, total: 5 }) as any).error), /step must be 0 to total/);
  assert.match(String((checkTaskUpdate({ step: 1, total: 51 }) as any).error), /total must be 1 to 50/);
  assert.match(String((checkTaskUpdate({ label: 'x' }) as any).error), /label goes with step and total/);
  assert.match(String((checkTaskUpdate({ note: 'x'.repeat(301) }) as any).error), /at most 300/);
  assert.deepEqual(checkTaskUpdate({ note: 'x'.repeat(300) }), { note: 'x'.repeat(300) });
  assert.match(String((checkTaskUpdate({}) as any).error), /nothing to change/);
  assert.match(String((checkTaskUpdate([1]) as any).error), /JSON object/);
});

test('Link (HTTP): POST moves the task; title stays; bad link 403; wrong agent 403; HQ host never serves it; 30 an hour', { skip }, async () => {
  const r = await upsertAgentTask(db, { agent: 'Riley', key: 'fixit:Riley:h', title: 'Webhook 500', client: 'GMG', status: 'open' });
  const id = (r as any).id as number;
  const link = pathOf(taskLinkUrl(cfg(), id, 'Riley'));
  let res = await post(link, { status: 'in_progress' });
  assert.deepEqual([res.status, res.body], [200, { ok: true, status: 'in_progress' }]);
  res = await post(link, { step: 2, total: 4, label: 'Testing the fix', note: 'Found it: an expired key' });
  assert.equal(res.status, 200);
  let [t] = await listAgentTasks(db);
  assert.deepEqual([t.status, t.progress.text, t.note, t.title, t.client], ['in_progress', 'Step 2 of 4 · 50% · Testing the fix', 'Found it: an expired key', 'Webhook 500', 'GMG']);
  assert.equal((await post(link, { title: 'Something else' })).status, 400);
  assert.equal((await post(link.replace(/s=[^&]+/, 's=AAAA'), { status: 'done' })).status, 403);
  assert.equal((await post(pathOf(taskLinkUrl(cfg(), id, 'Sienna')), { status: 'done' })).status, 403, "Sienna's link cannot move Riley's task");
  assert.equal((await post(link, { status: 'done' }, 'hq.test.local')).status !== 200, true, 'not on the HQ host');
  res = await post(link, { status: 'done', note: 'Key replaced; webhook returns 200' });
  assert.deepEqual([res.status, res.body.status], [200, 'done']);
  [t] = await listAgentTasks(db, { doneDays: 7 });
  assert.deepEqual([t.status, t.progress.text, t.note], ['done', 'Done', 'Key replaced; webhook returns 200']);
  // The limit: 30 accepted updates per task per hour (4 used above).
  for (let i = 0; i < TASK_LINK.perHour - 3; i++) assert.equal((await applyTaskLink(db, id, 'Riley', { note: `n${i}` })).status, 200, `update ${i}`);
  assert.equal((await post(link, { note: 'one too many' })).status, 429);
  assert.equal((await applyTaskLink(db, id, 'Riley', { note: 'an hour later' }, new Date(Date.now() + HOUR + MIN))).status, 200, 'the window moves on');
});

// ---------- the start carries the link; a stale task is re-sent once ----------
test('Fire: a start for an HQ task carries its signed link and the how-to line, and the link works', { skip }, async () => {
  const r = await fixIt(db, alex, { agent: 'Riley', title: 'Webhook to Close returns 500' }, { cfg: cfg() });
  await settleFires();
  assert.equal(calls.length, 1);
  const text = calls[0].body.text;
  const link = /HQ task update link: (https:\/\/engine\.test\.local\/agent-task\/\d+\?\S+)/.exec(text)?.[1];
  assert.ok(link, text);
  assert.match(link!, new RegExp(`/agent-task/${r.task!.id}\\?a=Riley&e=\\d+&s=`));
  assert.ok(text.includes(`Update this task as you work: POST {status:'in_progress', eta_minutes, step:0, total} at start, {step,total,label,note} after each step, {status:'done', note} at the end ({status:'failed', note:'why'} if it cannot be done) (curl -X POST -H 'content-type: application/json' -d '{...}' '${link}')`));
  const stored = JSON.stringify((await db.query(`SELECT * FROM agent_fire_pending`)).rows);
  assert.doesNotMatch(stored, /agent-task\/|s=/, 'the link is made at send time, never stored');
  assert.equal((await db.query(`SELECT task_id FROM agent_fire_pending`)).rows[0].task_id, String(r.task!.id));
  assert.equal((await post(pathOf(link!), { status: 'in_progress' })).status, 200);
  // fireText itself: no link, no line.
  assert.doesNotMatch(fireText('Riley', [{ reason: 'New System Issue: Y', details: '' }], new Date()), /update link/);
});

test('Fire: a task still "Not started" 30 minutes after its start is re-sent once, with a fresh link', { skip }, async () => {
  const c = cfg();
  const r = await fixIt(db, alex, { agent: 'Riley', title: 'Fix the Make scenario' }, { cfg: c });
  await settleFires();
  assert.equal(calls.length, 1);
  clock += 10 * MIN;
  assert.equal(await resendStaleTasks(db), 0, 'not yet 30 minutes');
  clock += RESEND_AFTER_MS;
  assert.equal(await resendStaleTasks(db), 1);
  assert.equal(await resendStaleTasks(db), 0, 'once');
  assert.equal((await flushAgent(db, c, 'Riley')).status, 'started');
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.text, /Again \(still "Not started" 30 min after the last start\): Alex asked in HQ \(Fix it\): Fix the Make scenario/);
  const l1 = /HQ task update link: (\S+)/.exec(calls[0].body.text)![1], l2 = /HQ task update link: (\S+)/.exec(calls[1].body.text)![1];
  assert.notEqual(l1, l2, 'a fresh link (new expiry)');
  assert.ok(l2.includes(`/agent-task/${r.task!.id}?`));
  // Still not started after the re-send: never a third time.
  clock += RESEND_AFTER_MS + FIRE_WINDOW_MS;
  assert.equal(await resendStaleTasks(db), 0);
  assert.equal((await flushAgent(db, c, 'Riley')).status, 'idle');
  // A task that was started is never re-sent.
  const r2 = await fixIt(db, alex, { agent: 'Riley', title: 'Second fix' }, { cfg: c });
  await settleFires();
  await applyTaskLink(db, r2.task!.id, 'Riley', { status: 'in_progress' });
  clock += RESEND_AFTER_MS + MIN;
  assert.equal(await resendStaleTasks(db), 0);
});
