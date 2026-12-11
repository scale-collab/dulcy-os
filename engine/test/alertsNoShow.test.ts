// 2026-12-01 (Alex: "turn the old n8n / Airtable alert automations off tonight"; Cole tracks show / no-show): Atlas's
// alert tasks (bounce 2.5–4%, reply rate under 1%, interested under 10% of replies), warm-up off 48 h+ after a bounce
// pause, the PM alerts handed to the agent worker, Cole's no-show watch and cole.noshow, and the funnel numbers.
// Fakes only: an in-memory Airtable, a fake Fathom and a fake Close. No live calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { upsertUser } from '../src/hq/auth.js';
import { ALERT_LIMITS, campaignAlerts, syncAlertTasks, syncPmAlerts, pmAlertKey, warmupTaskRun, type CampaignStatsRow } from '../src/hq/generators.js';
import { bounceOffLate, recordBounceOff, syncWarmupTask, WARMUP_BOUNCE } from '../src/hq/warmupWatch.js';
import { FIRST_CALL, dueForCheck, fathomHeldDay, noShowCandidates, noShowWatch, runNoShow, NOSHOW, type NoShowDeal } from '../src/hq/noShowWatch.js';
import { topNumbers, stagesOf, type Deal } from '../src/hq/sales.js';
import { SALES_T, SF } from '../src/hq/sales.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { TASKS, TF, _resetClientCache } from '../src/hq/tasks.js';
import { _resetMyTasksCache } from '../src/hq/myTasks.js';
import { memAirtable } from './fakes/airtableMem.js';
import type { CloseClient, CloseSequenceSub } from '../src/providers/close.js';
import type { FathomMeeting } from '../src/providers/fathom.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const NOW = new Date('2026-12-01T15:00:00Z'); // 10:00 New York
const H = 3_600_000;
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, fathomApiKey: undefined, closeApiKey: undefined, ...over };
}

before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  await upsertUser(db, 'owner@example.com', 'owner', 'correct horse battery staple', 'Alex');
});
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query(`DELETE FROM hq_agent_tasks WHERE source_key LIKE 'alert:%' OR source_key LIKE 'pm-alert:%' OR source_key = 'warmup-bounce'`);
  await db.query(`DELETE FROM hq_warmup_bounce_off`); await db.query(`DELETE FROM cole_noshows`);
  await db.query(`DELETE FROM hq_chat_messages WHERE dedupe_key LIKE 'noshow%'`);
  _resetClientCache(); _resetMyTasksCache();
});

const camp = (over: Partial<CampaignStatsRow> = {}): CampaignStatsRow => ({ id: 'recCampaign000001', name: 'Dulcy 650', client: 'recClient00000001', status: 'Active', progress: 0.5, sent: 2000, contacted: 1000, replies: 20, interested: 5, bounced: 10, ...over });

test('campaignAlerts: the three conditions, their thresholds, and a calm "keep an eye on it" note', () => {
  assert.deepEqual(campaignAlerts(camp()).map((a) => a.code), []);
  assert.deepEqual(campaignAlerts(camp({ bounced: 30 })).map((a) => a.code), ['bounce']); // 3%
  assert.deepEqual(campaignAlerts(camp({ bounced: 45 })).map((a) => a.code), []); // over 4%: the bounce check's job
  assert.deepEqual(campaignAlerts(camp({ bounced: 30, skipBounce: true })).map((a) => a.code), []);
  assert.deepEqual(campaignAlerts(camp({ replies: 8 })).map((a) => a.code), ['reply']); // 0.8%
  assert.deepEqual(campaignAlerts(camp({ replies: 8, sent: ALERT_LIMITS.replyMinSent - 1 })).map((a) => a.code), []); // too early
  assert.deepEqual(campaignAlerts(camp({ interested: 1 })).map((a) => a.code), ['interested']); // 5% of 20
  assert.deepEqual(campaignAlerts(camp({ interested: 1, sent: 1400 })).map((a) => a.code), []); // under 1,500 sent
  const a = campaignAlerts(camp({ bounced: 30 }), 'Dulcy')[0];
  assert.match(a.title, /^Bounce 2\.5 to 4%: Dulcy: Dulcy 650$/);
  assert.match(a.details, /keep an eye on it/); assert.match(a.details, /No Decision card, no escalation/);
});

test('syncAlertTasks: one task per campaign and condition, closes itself when it clears, reopens when it comes back', { skip }, async () => {
  const names = new Map([['recClient00000001', 'Dulcy']]);
  let r = await syncAlertTasks(db, [camp({ bounced: 30 })], names, NOW);
  assert.equal(r.opened.length, 1);
  r = await syncAlertTasks(db, [camp({ bounced: 31 })], names, NOW);
  assert.equal(r.opened.length, 0);
  assert.equal((await db.query(`SELECT count(*)::int n FROM hq_agent_tasks WHERE source_key='alert:bounce:recCampaign000001'`)).rows[0].n, 1);
  // Atlas posts his note (in progress): the engine keeps it as "Keeping an eye on it", no due date, no stall.
  await db.query(`UPDATE hq_agent_tasks SET status='in_progress', progress_note='3.1%: mostly 5.1.1, too early to say. I''ll keep an eye on it.' WHERE source_key='alert:bounce:recCampaign000001'`);
  await syncAlertTasks(db, [camp({ bounced: 31 })], names, NOW);
  let t = (await db.query(`SELECT status, waiting_label, due_date, progress_note, waiting_until FROM hq_agent_tasks WHERE source_key='alert:bounce:recCampaign000001'`)).rows[0];
  assert.equal(t.status, 'in_progress'); assert.equal(t.waiting_label, 'Keeping an eye on it'); assert.equal(t.due_date, null);
  assert.match(t.progress_note, /keep an eye/); assert.ok(new Date(t.waiting_until) > NOW);
  // Back under 2.5%: closed by itself.
  r = await syncAlertTasks(db, [camp({ bounced: 10 })], names, NOW);
  assert.equal(r.closed, 1);
  t = (await db.query(`SELECT status, done_note FROM hq_agent_tasks WHERE source_key='alert:bounce:recCampaign000001'`)).rows[0];
  assert.equal(t.status, 'done'); assert.match(t.done_note, /^Cleared:/);
  // Comes back: the same task opens again (never a second one).
  r = await syncAlertTasks(db, [camp({ bounced: 30 })], names, NOW);
  assert.equal(r.opened.length, 1);
  assert.equal((await db.query(`SELECT count(*)::int n FROM hq_agent_tasks WHERE source_key LIKE 'alert:%'`)).rows[0].n, 1);
  // Atlas closed it himself: it stays closed while the number holds.
  await db.query(`UPDATE hq_agent_tasks SET status='done', done_note='Looked: list issue, watching' WHERE source_key='alert:bounce:recCampaign000001'`);
  r = await syncAlertTasks(db, [camp({ bounced: 30 })], names, NOW);
  assert.equal(r.opened.length, 0);
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key='alert:bounce:recCampaign000001'`)).rows[0].status, 'done');
  // The campaign is no longer Active: an open alert closes.
  await syncAlertTasks(db, [camp({ replies: 5 })], names, NOW);
  r = await syncAlertTasks(db, [], names, NOW);
  assert.equal(r.closed, 1);
  assert.match((await db.query(`SELECT done_note FROM hq_agent_tasks WHERE source_key='alert:reply:recCampaign000001'`)).rows[0].done_note, /no longer active/);
});

test('warm-up off for bounces: first seen, 48 h, unknown age at the start, one Atlas task', { skip }, async () => {
  // Tracking starts: the inboxes already off have an unknown age (flagged at once).
  let seen = await recordBounceOff(db, ['recAcct0000000001', 'recAcct0000000002'], NOW);
  assert.equal(seen.get('recAcct0000000001')!.known, false);
  assert.equal(bounceOffLate(seen.get('recAcct0000000001'), NOW), true);
  // A new one later is timed from when it was first seen.
  seen = await recordBounceOff(db, ['recAcct0000000001', 'recAcct0000000003'], new Date(NOW.getTime() + H));
  assert.equal(seen.has('recAcct0000000002'), false); // back on: forgotten
  const third = seen.get('recAcct0000000003')!;
  assert.equal(third.known, true);
  assert.equal(bounceOffLate(third, new Date(NOW.getTime() + 47 * H)), false);
  assert.equal(bounceOffLate(third, new Date(NOW.getTime() + H + WARMUP_BOUNCE.redAfterMs)), true);
  // Atlas's one task: open, then closed when none is left.
  assert.equal(await syncWarmupTask(db, [{ id: 'recAcct0000000001', email: 'a@x.com', client: 'Dulcy', seen: seen.get('recAcct0000000001')! }], NOW), 'open');
  const t = (await db.query(`SELECT agent, status, priority, title FROM hq_agent_tasks WHERE source_key='warmup-bounce'`)).rows[0];
  assert.deepEqual([t.agent, t.status, t.priority], ['Atlas', 'open', 'high']);
  assert.equal(await syncWarmupTask(db, [], NOW), 'closed');
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key='warmup-bounce'`)).rows[0].status, 'done');
});

test('warmupTaskRun: reads the inboxes with a disable status and flags the 5 live ones at once', { skip }, async () => {
  const { ACCOUNTS, EA } = await import('../src/stages/accountHealth.js');
  const { EX } = await import('../src/hq/deliverability.js');
  const rows: Record<string, Record<string, unknown>> = {};
  for (let i = 1; i <= 6; i++) rows[`recAcctLive00000${i}`] = { warmup_disable_status: 'Disabled for receiving bounces', [EX.warmupDisable]: 'Disabled for receiving bounces', [EX.lastWarmupCheck]: '2026-12-01T10:00:00Z', [EX.warmupOn]: i === 6, [EA.email]: `inbox${i}@dulcy-mail.com`, [EA.stage]: 'Healthy' };
  const at = memAirtable({ [ACCOUNTS]: rows });
  const s = await warmupTaskRun(db, at as never, NOW);
  assert.match(s, /^5 late of 5 off for bounces \(open\)$/); // the 6th has warm-up on again
  assert.match((await db.query(`SELECT progress_note FROM hq_agent_tasks WHERE source_key='warmup-bounce'`)).rows[0].progress_note, /^5 inboxes/);
});

test('PM alerts go to the agent worker: one HQ task per alert, done in HQ = Done in Airtable', { skip }, async () => {
  const at = memAirtable({
    [TASKS]: {
      recTask0000000001: { Status: 'Todo', [TF.name]: 'Increasing Bounce Rate - [Dulcy] Accounting Firms', [TF.status]: 'Todo', [TF.stage]: 'Not Started', [TF.due]: '2026-12-01' },
      recTask0000000002: { Status: 'Todo', [TF.name]: 'Increasing Bounce Rate - [Dulcy] Accounting Firms', [TF.status]: 'Todo', [TF.stage]: 'Not Started', [TF.due]: '2026-12-01' },
      recTask0000000003: { Status: 'Todo', [TF.name]: 'Run payroll', [TF.status]: 'Todo', [TF.stage]: 'Not Started', [TF.due]: '2026-12-01' },
    },
  });
  let r = await syncPmAlerts(db, at as never, NOW);
  assert.equal(r.mirrored, 1); // copies = one; payroll is Ledger's money task, not an alert
  const key = pmAlertKey('Atlas', 'Increasing Bounce Rate - [Dulcy] Accounting Firms');
  const t = (await db.query(`SELECT agent, status, job_kind FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0];
  assert.deepEqual([t.agent, t.status, t.job_kind], ['Atlas', 'open', null]); // open, no engine job: taskWaits step 5 works it
  r = await syncPmAlerts(db, at as never, NOW);
  assert.equal(r.mirrored, 0); // never twice
  await db.query(`UPDATE hq_agent_tasks SET status='done', done_note='Bounce is 2.1% now' WHERE source_key=$1`, [key]);
  _resetMyTasksCache();
  r = await syncPmAlerts(db, at as never, NOW);
  assert.equal(r.closedAirtable, 2);
  assert.equal(at.tables[TASKS].recTask0000000001[TF.status], 'Done');
  assert.match(String(at.tables[TASKS].recTask0000000002[TF.notes]), /Done by Atlas in HQ: Bounce is 2\.1% now/);
});

// ---------- Cole's no-show watch ----------
const deal = (over: Partial<NoShowDeal> = {}): NoShowDeal => ({
  salesRec: 'recSales000000001', name: 'Pat Lee', company: 'Lee Roofing', email: 'pat@leeroofing.com', airtableStage: 'Audit Call Scheduled', callDate: '2026-11-28',
  stages: { booked: true, showed: false, qualified: false, sent: false, signed: false, paid: false, onboarded: false }, ...over,
});
const meeting = (email: string, at: string): FathomMeeting => ({ id: 'm1', title: 'Audit', url: '', createdAt: at, recordedBy: 'Alex', recordedByEmail: 'alex@dulcy.io', invitees: [{ name: '', email, external: true }], transcript: [], summary: '' });
function fakeClose(o: { inSeq?: boolean; contractSent?: boolean } = {}) {
  const calls: string[] = [];
  const subs: CloseSequenceSub[] = o.inSeq ? [{ id: 'sub_1', sequenceId: NOSHOW.sequenceId, leadId: 'lead_1', contactId: 'cont_1', contactEmail: 'pat@leeroofing.com', status: 'active', senderAccountId: 'emailacct_1', senderName: 'Alex', senderEmail: 'alex@dulcy.io', created: '2026-11-01' }] : [];
  const c: Partial<CloseClient> = {
    async findContact(e) { calls.push(`find ${e}`); return { leadId: 'lead_1', contactId: 'cont_1', name: 'Pat Lee' }; },
    async leadOpportunities() { calls.push('opps'); return [{ id: 'oppo_1', leadId: 'lead_1', leadName: 'Lee Roofing', status: o.contractSent ? 'Contract Sent' : 'Audit Call Scheduled', statusType: 'active', value: null, valuePeriod: '', confidence: null, created: '', updated: '2026-11-20', won: '', note: '', contactName: '', userName: '', statusId: 'stat_audit', pipelineId: 'pipe_1' }]; },
    async pipelines() { return [{ id: 'pipe_1', name: 'Sales', statuses: [{ id: 'stat_audit', label: 'Audit Call Scheduled', type: 'active' }, { id: 'stat_noshow', label: 'No Show', type: 'active' }] }]; },
    async sequenceSubscriptions(q) { calls.push(`subs ${q.leadId ?? q.sequenceId}`); return q.sequenceId && !q.leadId ? [{ ...(subs[0] ?? { id: 'sub_0', sequenceId: NOSHOW.sequenceId, leadId: 'lead_9', contactId: 'cont_9', contactEmail: '', status: 'finished', senderAccountId: 'emailacct_1', senderName: 'Alex', senderEmail: 'alex@dulcy.io', created: '2026-10-01' }) }] : subs; },
    async createSequenceSubscription(s) { calls.push(`ENROLL ${s.contactId} ${s.sequenceId} ${s.senderAccountId}`); const x = { id: 'sub_new', sequenceId: s.sequenceId, leadId: 'lead_1', contactId: s.contactId, contactEmail: s.contactEmail, status: 'active', senderAccountId: s.senderAccountId, senderName: s.senderName, senderEmail: s.senderEmail, created: '2026-12-01' }; subs.push(x); return x; },
    async setOpportunityStatus(id, st) { calls.push(`STATUS ${id} ${st}`); return { id, statusId: st } as never; },
  };
  return { close: c as CloseClient, calls };
}

test('no-show rules: first calls only, past, unresolved; due from the next morning; Fathom match within a day', () => {
  assert.ok(FIRST_CALL.test('Audit Call Scheduled')); assert.ok(FIRST_CALL.test('Outbound Consultation Scheduled'));
  assert.ok(!FIRST_CALL.test('Follow Up Call'));
  const list = noShowCandidates([deal(), deal({ salesRec: 'recSales000000002', airtableStage: 'Follow Up Call' }), deal({ salesRec: 'recSales000000003', callDate: '2026-12-01' }),
    deal({ salesRec: 'recSales000000004', stages: { ...deal().stages, sent: true, showed: true } }), deal({ salesRec: 'recSales000000005', canceled: true }), deal({ salesRec: 'recSales000000006', airtableStage: 'Canceled' })], NOW);
  assert.deepEqual(list.map((d) => d.salesRec), ['recSales000000001']);
  assert.equal(dueForCheck('2026-11-30', new Date('2026-12-01T11:00:00Z')), false); // 6 AM New York
  assert.equal(dueForCheck('2026-11-30', new Date('2026-12-01T14:00:00Z')), true); // 9 AM
  assert.equal(fathomHeldDay([meeting('PAT@leeroofing.com', '2026-11-28T19:00:00Z')], 'pat@leeroofing.com', '2026-11-28'), '2026-11-28');
  assert.equal(fathomHeldDay([meeting('pat@leeroofing.com', '2026-11-25T19:00:00Z')], 'pat@leeroofing.com', '2026-11-28'), '');
});

test('noShowWatch: Fathom recording → Call Held? written once; none → ONE card; covered rows and rulings skipped', { skip }, async () => {
  const at = memAirtable({ [SALES_T]: { recSales000000001: { [SF.held]: false }, recSales000000002: { [SF.held]: false } }, [DECISIONS]: {
    recDecision000001: { [DF.status]: 'Waiting', [DF.agent]: 'Cole', [DF.title]: 'Chavda → Lost, Not a Fit', Status: 'Waiting', [DF.issue]: 'Chavda Group, 10/19' },
  } });
  const fathom = { async meetings() { return [meeting('held@acme.com', '2026-11-27T18:00:00Z')]; } };
  const { close, calls } = fakeClose();
  const deals = [
    deal({ salesRec: 'recSales000000002', name: 'Held Person', company: 'Acme', email: 'held@acme.com', callDate: '2026-11-27' }),
    deal(),
    deal({ salesRec: 'recSales000000003', name: 'Raj', company: 'Chavda Group', email: 'raj@chavda.com', callDate: '2026-10-19' }),
    deal({ salesRec: 'recSales000000004', name: 'Joe', company: 'Plumbers Pro', email: 'joe@plumberspro.com', callDate: '2026-11-24' }),
  ];
  const deps = { at: at as never, deals: async () => deals, fathom, close };
  const r = await noShowWatch(db, cfg(), deps, NOW);
  assert.deepEqual({ held: r.held, cards: r.cards, skipped: r.skipped, ruled: r.ruled }, { held: 1, cards: 1, skipped: 1, ruled: 1 });
  assert.equal(at.tables[SALES_T].recSales000000002[SF.held], true);
  assert.equal(at.tables[SALES_T].recSales000000002[SF.heldDate], '2026-11-27');
  const cards = Object.values(at.tables[DECISIONS]).filter((f) => f[DF.action] === NOSHOW.action);
  assert.equal(cards.length, 1);
  assert.equal(cards[0][DF.title], 'No-show: Pat Lee (Lee Roofing), 11/28');
  assert.match(String(cards[0][DF.fix]), /✅ = start the No Show sequence/);
  assert.deepEqual(JSON.parse(String(cards[0][DF.actionInput])).salesRec, 'recSales000000001');
  assert.ok(!calls.some((c) => /ENROLL|STATUS/.test(c))); // the watch never writes to Close
  const states = Object.fromEntries((await db.query(`SELECT sales_rec, state FROM cole_noshows`)).rows.map((x) => [x.sales_rec, x.state]));
  assert.deepEqual(states, { recSales000000001: 'asked', recSales000000002: 'held', recSales000000004: 'canceled' });
  // One per message (other test files' owners in the same database get their own copy).
  const msgs = (await db.query(`SELECT DISTINCT ON (split_part(dedupe_key, ':u', 1)) text, kind, id FROM hq_chat_messages WHERE dedupe_key LIKE 'noshow%' ORDER BY split_part(dedupe_key, ':u', 1), id`)).rows;
  assert.equal(msgs.length, 2); // one ruling line (Plumbers Pro), one no-show message with the card
  assert.match(msgs[0].text, /unqualified, not a no-show/);
  // A second run: nothing read or posted again.
  calls.length = 0;
  const r2 = await noShowWatch(db, cfg(), deps, new Date(NOW.getTime() + 15 * 60_000));
  assert.equal(r2.cards, 0); assert.equal(r2.candidates, 1); // only the covered Chavda row is still open (left to its card)
  assert.equal(calls.length, 0);
  assert.equal(Object.values(at.tables[DECISIONS]).filter((f) => f[DF.action] === NOSHOW.action).length, 1);
});

test('noShowWatch: already in the No Show sequence, or a contract sent in Close → no card', { skip }, async () => {
  const at = memAirtable({});
  for (const [o, state] of [[{ inSeq: true }, 'skipped'], [{ contractSent: true }, 'held']] as const) {
    await db.query(`DELETE FROM cole_noshows`);
    const { close } = fakeClose(o);
    const r = await noShowWatch(db, cfg(), { at: at as never, deals: async () => [deal()], fathom: { async meetings() { return []; } }, close }, NOW);
    assert.equal(r.cards, 0);
    assert.equal((await db.query(`SELECT state FROM cole_noshows`)).rows[0].state, state);
  }
});

test('cole.noshow: dry run changes nothing; live sets No Show + enrolls once; a second run does nothing', { skip }, async () => {
  const input = { salesRec: 'recSales000000001', email: 'pat@leeroofing.com', name: 'Pat Lee', callDate: '2026-11-28' };
  await db.query(`INSERT INTO cole_noshows (sales_rec, name, email, state) VALUES ('recSales000000001','Pat Lee','pat@leeroofing.com','asked')`);
  const { close, calls } = fakeClose();
  const dry = await runNoShow(db, cfg(), close, input, { dryRun: true, jobId: 1 });
  assert.equal(dry.status, 'dry_run');
  assert.match(dry.message, /would opportunity "Audit Call Scheduled" → No Show; enroll pat@leeroofing\.com in the No Show sequence/);
  assert.ok(!calls.some((c) => /ENROLL|STATUS/.test(c)));
  const live = await runNoShow(db, cfg(), close, input, { dryRun: false, jobId: 2 });
  assert.equal(live.status, 'done');
  assert.deepEqual(calls.filter((c) => /ENROLL|STATUS/.test(c)), ['STATUS oppo_1 stat_noshow', `ENROLL cont_1 ${NOSHOW.sequenceId} emailacct_1`]);
  assert.equal((await db.query(`SELECT state FROM cole_noshows`)).rows[0].state, 'done');
  const again = await runNoShow(db, cfg(), close, input, { dryRun: false, jobId: 3 });
  assert.equal(again.status, 'already');
  assert.equal(calls.filter((c) => /ENROLL/.test(c)).length, 1);
});

// ---------- the funnel ----------
test('topNumbers: qualified = scheduled minus canceled; Cole no-shows count; pitched only when Offer Made? is used', () => {
  const base = { stages: stagesOf({ airtableStage: 'Audit Call Scheduled', callDate: '', heldDate: '', heldFlag: false, offerMade: false, dealClosed: false, cash: 0, feedbackStatus: '', agreement: null, clientPaid: false, onboarded: false }), feedback: [], signedDay: '', heldDate: '' };
  const d = (x: Partial<Deal>): Deal => ({ salesRec: 'recS', callDate: '2026-11-10', airtableStage: 'Audit Call Scheduled', ...base, ...x } as Deal);
  const showed = stagesOf({ airtableStage: 'Call Done', callDate: '', heldDate: '', heldFlag: true, offerMade: true, dealClosed: false, cash: 0, feedbackStatus: '', agreement: null, clientPaid: false, onboarded: false });
  const noShow = stagesOf({ airtableStage: 'Audit Call Scheduled', callDate: '', heldDate: '', heldFlag: false, offerMade: false, dealClosed: false, cash: 0, feedbackStatus: '', agreement: null, clientPaid: false, onboarded: false, noShow: true });
  assert.equal(noShow.showed, false);
  const deals = [d({ stages: showed, offerMade: true }), d({ stages: showed }), d({ stages: noShow, noShow: true }), d({ airtableStage: 'Canceled' }), d({ canceled: true })];
  const m = topNumbers(deals, '2026-11-30', false).thisMonth;
  assert.equal(m.booked, 5);
  assert.deepEqual([m.qualifiedRate.n, m.qualifiedRate.of], [3, 5]);
  assert.deepEqual([m.showRate.n, m.showRate.of], [2, 3]);
  assert.deepEqual([m.pitchRate!.n, m.pitchRate!.of], [1, 2]);
  assert.equal(m.noShows, 1);
  // Nobody uses Offer Made?: no number ("—" on screen), never a made-up one.
  assert.equal(topNumbers(deals.map((x) => ({ ...x, offerMade: false })), '2026-11-30', false).thisMonth.pitchRate, null);
});
