// Alex 2026-11-29: hand-built campaigns (no Atlas plan) also pick inboxes, build and launch by themselves after the
// client approval and the spintax, through the plan's own steps (agents/campaignPlan.ts advanceToLive).
// Fake Airtable (in memory, over HTTP for the pipeline), own Postgres. No real service is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { memAirtable, serveAirtable, type MemAirtable, type Tables } from './fakes/airtableMem.js';
import { AP } from '../src/campaign/approvedPrepare.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';
import { CC } from '../src/agents/scribe.js';
import { CP, externalWaitPrint, handBuiltApprovals, handLaunchRow, recordSkipApproval, waitsChanged } from '../src/agents/campaignPlan.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { handLaunchView } from '../src/hq/centerActions.js';
import { ACTIVITY } from '../src/activity.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const ACCOUNTS = 'tblMSOBJ0wMgxSg4l';
const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const ACTIVITY_EVENT = 'fldglUB3EzzQVC3ZO';
/** Campaigns fields the launch steps use. */
const K = { status: 'fldZABZwE9SmnwMv3', accounts: 'fldi906rwZ9YOpU64', action: 'fldsvWSdSkH8y16wW', engineStatus: 'fldBIuY7HML1wycLr', jobId: 'fldx3JS89Nu10OjeT', message: 'fldtsSMcX9XX4h1Vc', runsOnEngine: 'flds0oKDXF1XgQUeI' } as const;
/** Email Accounts fields (agents/campaignPlan.ts freeInboxes). */
const AX = { client: 'flduDcGap2GSsqUia', emailId: 'fldR19WUqSSBVQcPO', warmup: 'fldzAnqlrgiM6iIg5', campaigns: 'fldJJWRwowtWJhIfg' } as const;
const WS = 'recWsAcme00000001';
const CAMP = 'recCampHand000001';
const LIST = 'recListHand000001';

let db: Db; let at: MemAirtable; let tables: Tables; let srv: { url: string; close: () => void } | null = null;
before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  tables = {}; at = memAirtable(tables); srv = await serveAirtable(at);
});
after(async () => { srv?.close(); if (!skip) await db.end(); });
const seed = (camp: Record<string, unknown> = {}) => {
  for (const k of Object.keys(tables)) delete tables[k];
  Object.assign(tables, {
    [WORKSPACES]: { [WS]: { fld48x6Yg3v6RP30W: 'Acme Roofing' } },
    [CAMPAIGNS]: { [CAMP]: {
      [AP.name]: '[Acme] Roofers hand built', [AP.status]: 'Draft', [AP.client]: [WS], [CP.leadList]: [LIST], [CC.workflow]: 'Client Review',
      [CC.submittedAt]: '2026-11-27T15:00:00.000Z', [CC.clientFeedback]: ['Approve Campaign'],
      [CC.review[0].subject]: 'quick idea', [CC.review[0].body]: 'Hi {FIRST_NAME}, one idea for {COMPANY}.', ...camp,
    } },
    // 60 Direct leads → at most 2 inboxes (60 ÷ 2 days ÷ 15 a day): the old Campaign Center's cap.
    [LEAD_LISTS]: { [LIST]: { [F.finalDirect]: 60, [F.finalGeneric]: 0 } },
    [ACCOUNTS]: {
      recAcct0000000001: { [AX.client]: [WS], [AX.emailId]: 11, [AX.warmup]: 98 },
      recAcct0000000002: { [AX.client]: [WS], [AX.emailId]: 12, [AX.warmup]: 97 },
      recAcct0000000003: { [AX.client]: [WS], [AX.emailId]: 13, [AX.warmup]: 96 },
      recAcct0000000004: { [AX.client]: [WS], [AX.emailId]: 14, [AX.warmup]: 40 }, // still warming: never picked
    },
  });
};
beforeEach(async () => {
  if (skip) return;
  await db.query(`TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE; DELETE FROM hq_auto_prepare; DELETE FROM hq_auto_launch; DELETE FROM hq_auto_spintax; DELETE FROM campaign_plans; DELETE FROM client_onboarding`);
  seed();
});
const cfg = (o: Partial<Config> = {}): Config => ({
  ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
  airtableApiKey: 'at', airtableBaseUrl: srv?.url ?? '', anthropicApiKey: undefined, knowledgeDir: '/nonexistent',
  dryRun: false, liveStages: ['campaign.pipeline'], atlasCampaignsOn: true, ...o,
});
let n = 0;
async function pipeline(o: Partial<Config> = {}) {
  const q = await enqueue(db, { kind: 'campaign.pipeline', recordId: `campaign-pipeline-${++n}`, input: {}, dryRun: !!o.dryRun, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, cfg(o)); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!.job; }
  throw new Error('pipeline did not settle');
}
const C = () => tables[CAMPAIGNS][CAMP];
const state = async () => (await handLaunchRow(db, CAMP))?.state;
/** What the bridge does after it ran a Campaign button: clears the action, writes the job id, its status and message. */
async function engineDone(kind: string, status: 'Done' | 'Failed' = 'Done', message = 'ok') {
  const q = await enqueue(db, { kind, recordId: `fake-${kind}-${++n}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status=$2 WHERE id=$1`, [q.job.id, status === 'Done' ? 'succeeded' : 'failed']);
  Object.assign(C(), { [K.action]: null, [K.engineStatus]: status, [K.jobId]: String(q.job.id), [K.message]: message });
}
const decisions = () => Object.values(tables[DECISIONS] ?? {});
const events = () => Object.values(tables[ACTIVITY] ?? {}).map((a) => String(a[ACTIVITY_EVENT] ?? ''));

test('hand-built: client approves → spintax → inboxes cut to the target → Build → checks pass → Launch → live', { skip }, async () => {
  // The client approved: the engine prepares the sequence and the launch steps start at the spintax.
  let j = await pipeline();
  assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
  assert.match(String(j.result.message), /\[Acme\] Roofers hand built: client approved → approved copy in the sequence, spintax requested/);
  assert.equal(C()[CC.workflow], 'Spintax in Progress');
  assert.equal(await state(), 'spintax');
  // Waits for the spintax workflow; nothing pressed.
  await pipeline();
  assert.equal(await state(), 'spintax');
  assert.equal(C()[K.action], undefined);
  // Spintax done. Three inboxes were linked by hand: cut to the 2 the list can keep busy, then Build Campaign.
  Object.assign(C(), { [K.status]: 'Spintax Generated', [K.accounts]: ['recAcct0000000001', 'recAcct0000000002', 'recAcct0000000003'] });
  j = await pipeline();
  assert.match(String(j.result.message), /spintax done → 2 inbox\(es\) \(of 3; the most this list can keep busy\) → Build Campaign/);
  assert.deepEqual(C()[K.accounts], ['recAcct0000000001', 'recAcct0000000002']);
  assert.equal(C()[K.action], 'Build Campaign'); assert.equal(C()[K.runsOnEngine], true);
  assert.equal(await state(), 'building');
  // Idempotent: while the build runs nothing is pressed again.
  C()[K.action] = null; C()[K.engineStatus] = 'Running';
  await pipeline();
  assert.equal(C()[K.action], null, 'no second press while the build runs');
  assert.equal(await state(), 'building');
  // Built → Launch Campaign (the launch checks run in that stage) → every check passes → live.
  await engineDone('campaign.build');
  await pipeline();
  assert.equal(C()[K.action], 'Launch Campaign');
  assert.equal(await state(), 'launching');
  await engineDone('campaign.launch', 'Done', 'launched 501 (active). All launch checks passed');
  j = await pipeline();
  assert.match(String(j.result.message), /\[Acme\] Roofers hand built: LIVE/);
  assert.equal(await state(), 'live');
  assert.ok(events().includes('Campaign live: [Acme] Roofers hand built'));
  // Done: further runs do nothing (no restart for the same approval round, no press).
  C()[CC.workflow] = 'Client Review'; C()[K.action] = null;
  j = await pipeline();
  assert.equal(await state(), 'live');
  assert.equal(C()[K.action], null);
  // HQ: the plan's own step labels.
  const v = handLaunchView({ state: 'need_inboxes', error: '', launchNotBefore: '', updated: '' }, CAMP);
  assert.deepEqual([v.label, v.step, v.total, v.stepLabel], ['Needs inboxes', 15, 17, 'Inboxes']);
  assert.deepEqual([handLaunchView({ state: 'spintax', error: '', launchNotBefore: '', updated: '' }, CAMP).stepLabel, handLaunchView({ state: 'launching', error: '', launchNotBefore: '', updated: '' }, CAMP).stepLabel], ['Spintax', 'Launching']);
  assert.equal(handLaunchView({ state: 'live', error: '', launchNotBefore: '', updated: '' }, CAMP).ended, true);
});

test('hand-built: free healthy inboxes when none are linked; a failing launch check stops it (no loop) and says why', { skip }, async () => {
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  assert.deepEqual(C()[K.accounts], ['recAcct0000000001', 'recAcct0000000002'], 'free, healthy, warmed: at most the target');
  await engineDone('campaign.build'); await pipeline();
  assert.equal(C()[K.action], 'Launch Campaign');
  // The launch stage refused (client paused): nothing launched; the steps stop and say why.
  await engineDone('campaign.launch', 'Failed', 'launch refused, nothing was launched. Failed check: client active');
  const j = await pipeline();
  assert.match(String(j.result.message), /launch refused: launch refused, nothing was launched\. Failed check: client active/);
  const row = await handLaunchRow(db, CAMP);
  assert.equal(row?.state, 'stuck'); assert.match(row!.error, /Failed check: client active/);
  assert.ok(events().includes('Stopped before live: [Acme] Roofers hand built'));
  assert.match(handLaunchView(row!, CAMP).note, /^Stopped: launch refused.*hand-launch-resume recCampHand000001/);
  C()[K.action] = null;
  await pipeline();
  assert.equal(C()[K.action], null, 'stuck: never pressed again by itself');
});

test('hand-built: a failed build stops it and shows why (no loop)', { skip }, async () => {
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  await engineDone('campaign.build', 'Failed', 'EmailBison refused the senders');
  await pipeline();
  assert.deepEqual([await state(), (await handLaunchRow(db, CAMP))?.error], ['stuck', 'build failed: EmailBison refused the senders']);
  await pipeline();
  assert.equal(C()[K.action], null, 'no second Build');
});

test('hand-built: no free healthy inbox → the "Pick inboxes" card (once); it builds as soon as they are picked', { skip }, async () => {
  for (const a of Object.values(tables[ACCOUNTS])) a[AX.warmup] = 30;
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  assert.equal(await state(), 'need_inboxes');
  assert.equal(decisions().length, 1);
  assert.match(String(decisions()[0][DF.title]), /^Pick inboxes: \[Acme\] Roofers hand built$/);
  assert.equal(decisions()[0][DF.client], 'Acme Roofing');
  assert.match(String(decisions()[0][DF.details]), /Hand-built campaign \(no Atlas plan\), Campaign recCampHand000001/);
  await pipeline();
  assert.equal(decisions().length, 1, 'one card');
  // The bridge sees the pick as a change (the pipeline starts at once).
  const before1 = await externalWaitPrint(db, at);
  C()[K.accounts] = ['recAcct0000000004', 'recAcct0000000003', 'recAcct0000000002'];
  assert.equal(waitsChanged(before1, await externalWaitPrint(db, at)), true);
  await pipeline();
  assert.deepEqual(C()[K.accounts], ['recAcct0000000004', 'recAcct0000000003'], 'cut to the target');
  assert.equal(C()[K.action], 'Build Campaign');
  assert.equal(await state(), 'building');
});

test('hand-built: waiting on "Pick inboxes" and inboxes free up = Atlas closes the card and picks them himself (Alex 2026-12-07)', { skip }, async () => {
  for (const a of Object.values(tables[ACCOUNTS])) a[AX.warmup] = 30;
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  assert.equal(await state(), 'need_inboxes');
  const card = Object.keys(tables[DECISIONS])[0];
  for (const a of Object.values(tables[ACCOUNTS])) a[AX.warmup] = 95; // warmed up: available now
  await pipeline();
  assert.equal(tables[DECISIONS][card][DF.status], 'Done');
  assert.match(String(tables[DECISIONS][card][DF.result]), /Atlas found inboxes himself \(4 available, 0 releasing soon\)/);
  await pipeline();
  assert.equal(C()[K.action], 'Build Campaign');
  assert.equal(await state(), 'building');
  assert.equal(Object.keys(tables[DECISIONS]).length, 1, 'no second card');
});

test('hand-built: built by hand first = left alone; back in review = paused until the next approval; a dry run writes nothing', { skip }, async () => {
  // Dry run: nothing prepared, no launch steps.
  const dry = await pipeline({ dryRun: true, liveStages: [] });
  assert.match(String(dry.result.message), /would put the approved copy into the sequence/);
  assert.equal(await state(), undefined);
  assert.equal(C()[CC.workflow], 'Client Review');
  await pipeline();
  // Alex built it by hand in Campaign Center before the spintax step finished.
  C()[K.status] = 'Uploaded';
  await pipeline();
  assert.equal(await state(), 'manual');
  assert.equal(C()[K.action], undefined, 'nothing pressed');
  // A new review round restarts the steps; sent back for review stops them again.
  Object.assign(C(), { [K.status]: 'Draft', [CC.workflow]: 'Client Review', [CC.submittedAt]: '2026-11-30T15:00:00.000Z' });
  await handBuiltApprovals(db, at, { dryRun: false, jobId: null });
  assert.equal(await state(), 'spintax');
  C()[CC.workflow] = 'Changes Requested';
  await pipeline();
  assert.equal(await state(), 'stopped');
});

test('hand-built: a new client in onboarding waits for the warm-up end before its inboxes are picked', { skip }, async () => {
  await db.query(`INSERT INTO client_onboarding (ws_rec, client_key, client, state, warmup_end) VALUES ($1, 'acme', 'Acme Roofing', 'open', '2099-01-01')`, [WS]);
  const on = { atlasOnboardingOn: true };
  await pipeline(on);
  C()[K.status] = 'Spintax Generated';
  await pipeline(on);
  assert.equal(await state(), 'warmup_wait');
  assert.equal((await handLaunchRow(db, CAMP))?.launchNotBefore, '2099-01-01');
  assert.equal(C()[K.action], undefined, 'Build not pressed before the warm-up ends');
  await db.query(`UPDATE client_onboarding SET warmup_end='2026-11-01'`);
  await pipeline(on);
  assert.equal(await state(), 'building');
  assert.equal(C()[K.action], 'Build Campaign');
});

test('hand-built: an Atlas plan\'s campaign is never moved by these steps', { skip }, async () => {
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec) VALUES ('t-hl',$1,'Acme','client_review',$2)`, [WS, CAMP]);
  await db.query(`INSERT INTO hq_auto_launch (campaign_rec, ws_rec, state) VALUES ($1,$2,'spintax')`, [CAMP, WS]);
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  assert.equal(await state(), 'spintax');
  assert.equal(C()[K.action], undefined);
});

// ---------- Dulcy's own campaigns with "Skip client approval" (Alex 2026-11-29: "yes") ----------
// Dulcy's own hand-built campaigns approved with Skip client approval also go through the launch steps once
// their spintax is asked for: the same code (advanceToLive), the same gates and launch checks. Dulcy Free
// Campaigns (its prospect approves by email) and client workspaces are never included.
const DULCY = 'recJx0WwHsdsvcVIN';
const FREE = 'recAz51KXdggxnb6c';
/** A hand-built campaign of `ws`, approved by Dulcy with Skip client approval (HQ's approve-prepare with the exception). */
function seedSkip(ws: string) {
  seed({ [AP.client]: [ws], [CC.workflow]: 'Approved', [CC.approvalSource]: 'Internal approval exception', [CC.clientFeedback]: undefined, [AP.name]: '[Dulcy] Agencies hand built' });
  tables[WORKSPACES][ws] = { fld48x6Yg3v6RP30W: ws === DULCY ? 'Dulcy' : ws === FREE ? 'Dulcy Free Campaigns' : 'Acme Roofing' };
  for (const a of Object.values(tables[ACCOUNTS])) a[AX.client] = [ws];
}
/** Alex presses Generate spintax (HQ or the Campaign Center): what that writes on the Campaign. */
const askSpintax = (at = '2026-11-29T20:00:00.000Z') => Object.assign(C(), {
  [CC.workflow]: 'Spintax in Progress', [AP.createSpintax]: true, [AP.automationRequest]: JSON.stringify({ kind: 'spintax', label: 'Generate and validate spintax', requestedAt: at, baselineStatus: 'Draft', baselineBisonId: '' }),
});

test('Dulcy skip: the engine presses Generate spintax itself; then spintax → inboxes → Build → checks pass → Launch → live, once', { skip }, async () => {
  seedSkip(DULCY);
  // Alex 2026-11-30: "Yes have it press it for me". The same pipeline run presses Generate spintax (the managed
  // press: request + create_spintax + Spintax in Progress) and starts the launch steps.
  let j = await pipeline();
  assert.equal(j.status, 'succeeded', JSON.stringify(j.error));
  assert.match(String(j.result.message), /\[Dulcy\] Agencies hand built: Dulcy's own, Skip client approval → Generate spintax pressed/);
  assert.equal(C()[CC.workflow], 'Spintax in Progress');
  assert.equal(C()[AP.createSpintax], true);
  const req = JSON.parse(String(C()[AP.automationRequest]));
  assert.deepEqual([req.kind, req.label, req.baselineStatus], ['spintax', 'Generate and validate spintax', 'Draft']);
  assert.equal(C()[K.status], 'Draft', 'Campaign Status is never written by the press (the automation sets Spintax Generated)');
  assert.match(String(j.result.message), /\[Dulcy\] Agencies hand built: Dulcy's own, approved with Skip client approval → launch steps start/);
  assert.equal(await state(), 'spintax');
  assert.equal((await db.query(`SELECT round FROM hq_auto_launch WHERE campaign_rec=$1`, [CAMP])).rows[0].round, `skip:${req.requestedAt}`);
  assert.equal((await db.query(`SELECT state FROM hq_auto_spintax WHERE campaign_rec=$1`, [CAMP])).rows[0].state, 'pressed');
  assert.equal(C()[K.action], undefined, 'waits for the spintax workflow');
  // Spintax done → at most the 2 inboxes the list keeps busy → Build Campaign.
  C()[K.status] = 'Spintax Generated';
  j = await pipeline();
  assert.match(String(j.result.message), /spintax done → 2 inbox\(es\) \(of 3; the most this list can keep busy\) → Build Campaign/);
  assert.deepEqual(C()[K.accounts], ['recAcct0000000001', 'recAcct0000000002']);
  assert.equal(C()[K.action], 'Build Campaign');
  assert.equal(await state(), 'building');
  await engineDone('campaign.build');
  await pipeline();
  assert.equal(C()[K.action], 'Launch Campaign', 'Launch: the launch checks run in that stage first');
  await engineDone('campaign.launch', 'Done', 'launched 702 (active). All launch checks passed');
  j = await pipeline();
  assert.match(String(j.result.message), /\[Dulcy\] Agencies hand built: LIVE/);
  assert.equal(await state(), 'live');
  assert.ok(events().includes('Campaign live: [Dulcy] Agencies hand built'));
  // Idempotent: the same spintax request never starts it again; a later spintax request on a live campaign neither.
  C()[K.action] = null;
  await pipeline();
  askSpintax('2026-12-01T10:00:00.000Z');
  await pipeline();
  assert.equal(await state(), 'live');
  assert.equal(C()[K.action], null, 'nothing pressed again');
});

test('Dulcy skip: a failing launch check stops it and says why (nothing launched, no loop); a dry run writes nothing', { skip }, async () => {
  seedSkip(DULCY);
  askSpintax();
  const dry = await pipeline({ dryRun: true, liveStages: [] });
  assert.match(String(dry.result.message), /Dulcy's own, Skip client approval, spintax asked for → would start the launch steps \(dry run\)/);
  assert.equal(await state(), undefined);
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  await pipeline();
  await engineDone('campaign.build'); await pipeline();
  await engineDone('campaign.launch', 'Failed', 'launch refused, nothing was launched. Failed check: bounce history');
  await pipeline();
  const row = await handLaunchRow(db, CAMP);
  assert.equal(row?.state, 'stuck'); assert.match(row!.error, /Failed check: bounce history/);
  C()[K.action] = null;
  await pipeline();
  assert.equal(C()[K.action], null, 'stuck: never pressed again by itself');
});

test('skip path: Dulcy Free Campaigns and client workspaces never launch by themselves; built by hand first = left alone', { skip }, async () => {
  for (const ws of [FREE, WS]) {
    await db.query('DELETE FROM hq_auto_launch');
    seedSkip(ws);
    askSpintax();
    C()[K.status] = 'Spintax Generated';
    await pipeline();
    assert.equal(await state(), undefined, `${ws === FREE ? 'Dulcy Free Campaigns (its prospect approves)' : 'a client'}: no launch steps`);
    assert.equal(C()[K.action], undefined, 'nothing pressed');
  }
  // Dulcy's own, but Alex built it in the Campaign Center already: the engine leaves it.
  await db.query('DELETE FROM hq_auto_launch');
  seedSkip(DULCY); askSpintax(); C()[K.status] = 'Uploaded';
  await pipeline();
  assert.equal(await state(), undefined);
  assert.equal(C()[K.action], undefined);
  // An Atlas plan's campaign: its plan moves it (a Dulcy plan skips the client review itself).
  seedSkip(DULCY); askSpintax();
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec) VALUES ('t-skip',$1,'Dulcy','spintax',$2)`, [DULCY, CAMP]);
  await pipeline();
  assert.equal(await state(), undefined);
});

// ---------- The engine presses Generate spintax after Skip client approval (Alex 2026-11-30: "Yes have it press it for me") ----------
test('Dulcy skip → spintax press: once per approval, a new HQ approval presses again; never while a step runs; dry run writes nothing', { skip }, async () => {
  await db.query('DELETE FROM hq_auto_spintax');
  seedSkip(DULCY);
  // Dry run: says so, writes nothing.
  const dry = await pipeline({ dryRun: true, liveStages: [] });
  assert.match(String(dry.result.message), /Dulcy's own, Skip client approval → would press Generate spintax \(dry run\)/);
  assert.equal(C()[CC.workflow], 'Approved');
  assert.equal(C()[AP.automationRequest], undefined);
  // A step running on the campaign, or the automation still processing: not pressed.
  C()[K.action] = 'Build Campaign';
  await pipeline();
  assert.equal(C()[AP.automationRequest], undefined, 'engine action set: not pressed');
  C()[K.action] = null; C()['fldCebt3IMI8ZxdQq'] = 'Running';
  await pipeline();
  assert.equal(C()[AP.automationRequest], undefined, 'automation processing: not pressed');
  C()['fldCebt3IMI8ZxdQq'] = 'Completed';
  // Pressed once.
  await pipeline();
  const first = String(C()[AP.automationRequest]);
  assert.match(first, /"kind":"spintax"/);
  assert.equal((await db.query(`SELECT round FROM hq_auto_spintax WHERE campaign_rec=$1`, [CAMP])).rows[0].round, 'first', 'approved in the Campaign Center screen: round "first"');
  // The stage goes back to Approved (e.g. the automation reset it): the same approval is never pressed twice.
  await db.query('DELETE FROM hq_auto_launch');
  Object.assign(C(), { [CC.workflow]: 'Approved', [AP.createSpintax]: false });
  await pipeline();
  assert.equal(String(C()[AP.automationRequest]), first, 'same approval: not pressed again');
  assert.equal(C()[CC.workflow], 'Approved');
  // Alex presses Skip client approval again in HQ: a new approval round → pressed again.
  await recordSkipApproval(db, CAMP, new Date('2026-11-30T15:00:00.000Z'));
  await pipeline();
  assert.notEqual(String(C()[AP.automationRequest]), first);
  assert.equal(C()[CC.workflow], 'Spintax in Progress');
  const row = (await db.query(`SELECT round, state FROM hq_auto_spintax WHERE campaign_rec=$1`, [CAMP])).rows[0];
  assert.deepEqual([row.round, row.state], ['skip:2026-11-30T15:00:00.000Z', 'pressed']);
});

test('Dulcy skip → spintax press: split tests in the review copy go into the sequence first; never for Dulcy Free Campaigns, a client or a plan', { skip }, async () => {
  await db.query('DELETE FROM hq_auto_spintax');
  seedSkip(DULCY);
  Object.assign(C(), { [CC.review[0].subject]: 'Variant 1: quick idea\nVariant 2: one question', [CC.review[0].body]: 'Variant 1\nHi {FIRST_NAME}, idea A.\nVariant 2\nHi {FIRST_NAME}, idea B.' });
  await pipeline();
  assert.equal(C()[CAMPAIGN_FIELDS['Campaign Body 1 Version 2']], 'Hi {FIRST_NAME}, idea B.', 'variant B refreshed into the sequence before the spintax');
  assert.equal(C()[CC.workflow], 'Spintax in Progress');
  for (const ws of [FREE, WS]) {
    await db.query('DELETE FROM hq_auto_spintax');
    await db.query('DELETE FROM hq_auto_launch');
    seedSkip(ws);
    await pipeline();
    assert.equal(C()[CC.workflow], 'Approved', `${ws === FREE ? 'Dulcy Free Campaigns' : 'a client'}: not pressed`);
    assert.equal(C()[AP.automationRequest], undefined);
  }
  await db.query('DELETE FROM hq_auto_spintax');
  seedSkip(DULCY);
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec) VALUES ('t-skip-press',$1,'Dulcy','client_approved',$2)`, [DULCY, CAMP]);
  await pipeline();
  assert.equal(C()[AP.automationRequest], undefined, "an Atlas plan's campaign: its plan asks for its own spintax");
});

test('inbox pick (Alex 2026-12-02): the build takes THIS campaign\'s share of the inboxes, the same number the list goal counted', { skip }, async () => {
  // The list could keep 10 inboxes busy (300 Direct leads), but the client has another campaign sending: with no number
  // from Atlas this one gets an even split of its 4 connected inboxes (4 ÷ 2 = 2), never all of them.
  const other = () => { tables[CAMPAIGNS].recCampOther00001 = { [AP.name]: '[Acme] Main', 'Campaign Status': 'Active', [AP.status]: 'Active', [AP.client]: [WS], fldGM1f8fNNu6ODo2: 0.2 }; tables[LEAD_LISTS][LIST] = { [F.finalDirect]: 300, [F.finalGeneric]: 0 }; };
  other();
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  let j = await pipeline();
  assert.match(String(j.result.message), /spintax done → 2 inbox\(es\) \(of 3; this campaign's share of the client's inboxes\) → Build Campaign/);
  assert.equal((C()[K.accounts] as string[]).length, 2);
  // Atlas's own number on the plan behind the campaign (a finished plan, so these steps still own it): 1 inbox.
  seed(); other();
  await db.query(`DELETE FROM hq_auto_launch; DELETE FROM hq_auto_prepare; DELETE FROM hq_auto_spintax`);
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec, plan) VALUES ('t-share',$1,'Acme','done',$2,$3)`, [WS, CAMP, JSON.stringify({ inboxes_for_campaign: 1, inboxes_why: 'a small test next to the main campaign' })]);
  await pipeline();
  C()[K.status] = 'Spintax Generated';
  j = await pipeline();
  assert.match(String(j.result.message), /spintax done → 1 inbox\(es\) \(of 3; this campaign's share of the client's inboxes\)/);
});
