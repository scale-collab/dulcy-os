// HQ Deliverability round 6 (Alex, 2026-11-28): one placement report per Friday run (scores that
// EmailGuard finishes on Saturday belong to that Friday); the Bounces numbers checked against their
// source (bounce rate = bounced / contacted, the 2.5% watch / 4% pause definition; per-client filter;
// SMTP code labels); the Verification numbers (a shared list counted once; Good / Risky / Bad); the
// retest of an inbox rested by a Saturday score is the next Friday run. Pure functions only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fridayOnOrBefore, placementFreshness, placementRun, testRuns } from '../src/hq/deliverability.js';
import {
  bounceSummary, filterBounces, hardOf, kindOf, recipientProvider, statsRow, verificationRows, verifierTotals, verifyResults,
  type BounceRow, type CampaignTotals, type ListVerifiers,
} from '../src/hq/bounceStats.js';
import { smtpOf, codeLabel } from '../src/hq/smtpCodes.js';
import { bounceAction, bounceRate } from '../src/campaign/bounce.js';
import { decide, retestDueFor } from '../src/stages/accountHealth.js';

/* ---------- 1. Placement: one report per Friday run ---------- */
test('placement run = the Friday on or before the score day (New York); a Saturday score is the Friday run', () => {
  assert.equal(fridayOnOrBefore('2026-11-27'), '2026-11-27', 'Friday itself');
  assert.equal(fridayOnOrBefore('2026-11-28'), '2026-11-27', 'Saturday');
  assert.equal(fridayOnOrBefore('2026-12-03'), '2026-11-27', 'Thursday before the next run');
  assert.equal(fridayOnOrBefore('2026-12-04'), '2026-12-04');
  assert.equal(placementRun(''), '');
});

const t = (email: string, score: number, date: string, clientKey = 'dulcy') => ({ email, score, at: `${date}T18:00:00.000Z`, date, clientKey });
const p = (email: string, date: string, clientKey = 'dulcy') => ({ email, workspaceId: '1', at: `${date}T15:00:00.000Z`, date, clientKey });

test('11/27 run: Friday + Saturday scores are ONE report (not "119 scored today" + the Friday run); waiting counted; history below', () => {
  const tests = [
    // newest first, like the read
    t('a@x', 40, '2026-11-28'), t('b@x', 80, '2026-11-28'), // EmailGuard finished these on Saturday
    t('c@x', 90, '2026-11-27'), t('d@x', 10, '2026-11-27'), t('a@x', 70, '2026-11-27'), // a@x: Saturday is its newest score
    t('a@x', 95, '2026-11-20'), t('z@y', 5, '2026-11-27', 'other'),
  ];
  const pending = [p('e@x', '2026-11-27'), p('f@x', '2026-11-27'), p('c@x', '2026-11-27'), p('old@x', '2026-11-20')];
  const runs = testRuns(tests, 'dulcy', pending);
  assert.deepEqual(runs.map((r) => [r.date, r.tested, r.waiting, r.started, r.scoredDays.join(',')]), [
    ['2026-11-27', 4, 2, 6, '2026-11-27,2026-11-28'],
    ['2026-11-20', 1, 1, 2, '2026-11-20'],
  ], 'c@x is scored, so not waiting; the 11/20 leftover belongs to the 11/20 run, not the latest');
  assert.deepEqual(runs[0].bands, [1, 1, 0, 2], 'a@x counts once, with its Saturday 40%');
  assert.equal(runs[0].underRest, 2);
  assert.equal(testRuns(tests).length, 2, 'all clients');
  assert.equal(testRuns(tests, 'other')[0].tested, 1, 'per client');
});

test('future runs show by themselves: Friday 12/4 morning, tests started, nothing scored yet → the 12/4 run is listed first with 0 scored', () => {
  const runs = testRuns([t('a@x', 70, '2026-11-28'), t('b@x', 75, '2026-11-27')], undefined, [p('a@x', '2026-12-04'), p('b@x', '2026-12-04')]);
  assert.deepEqual(runs.map((r) => [r.date, r.tested, r.waiting]), [['2026-12-04', 0, 2], ['2026-11-27', 2, 0]]);
  assert.deepEqual(testRuns([], undefined, null), [], 'nothing read');
});

test('freshness: the last run is the Friday even when the newest score is Saturday; next run 12/4', () => {
  const f = placementFreshness('2026-11-28T22:00:00.000Z', new Date('2026-11-29T01:00:00Z'), 400);
  assert.deepEqual([f.lastTest, f.lastRun, f.nextTest, f.fridayMissing], ['2026-11-28', '2026-11-27', '2026-12-04', false]);
});

/* ---------- 2. Bounces: checked against EmailBison's definition ---------- */
test('bounce rate = bounced / contacted x 100 (Airtable "Bounced %" formula; EmailBison numbers); 2.5% watch, 4% pause at 35%+', () => {
  // Live check 2026-11-28: campaign 551 EmailBison 38 bounced / 946 contacted = 4.02 (Airtable 4.02); 601: 1,008 / 14,841 = 6.79.
  assert.equal(bounceRate({ bounced: 38, contacted: 946 }), 4.02);
  assert.equal(bounceRate({ bounced: 1008, contacted: 14841 }), 6.79);
  assert.equal(bounceRate({ bounced: 5, contacted: 0 }), 0, 'nothing contacted');
  const c = (bounced: number, contacted: number, progress: number) => ({ id: 1, name: 'x', status: 'active', bounced, contacted, progress });
  assert.equal(bounceAction(c(25, 1000, 50)), 'ok', '2.5% is not over 2.5%');
  assert.equal(bounceAction(c(26, 1000, 50)), 'watch');
  assert.equal(bounceAction(c(41, 1000, 34)), 'watch', 'under 35% progress: watch only');
  assert.equal(bounceAction(c(41, 1000, 35)), 'pause');
});

test('SMTP codes: 550 5.1.1 = address does not exist; 5.7.x = spam / policy block; 4xx = soft (temporary)', () => {
  const nf = smtpOf('550-5.1.1 The email account that you tried to reach does not exist.');
  assert.deepEqual([nf.code, nf.enhanced, nf.meaning, nf.soft], ['550', '5.1.1', 'Address does not exist', false]);
  assert.equal(kindOf('550-5.1.1 The email account that you tried to reach does not exist.', '5.1.1'), 'not_found');
  const blk = smtpOf('550 5.7.1 Message rejected due to content restrictions');
  assert.deepEqual([blk.code, blk.enhanced, blk.meaning], ['550', '5.7.1', 'Blocked (spam / policy)']);
  assert.equal(kindOf('', '5.7.1'), 'blocked');
  assert.deepEqual([smtpOf('', '554').code, kindOf('', '554'), hardOf('', '554')], ['554', 'blocked', true], 'the Bounce Code field alone');
  const soft = smtpOf('421 4.7.0 Try again later, closing connection.');
  assert.deepEqual([soft.code, soft.soft, hardOf('Hard Bounce', soft.code)], ['421', true, false], 'any 4xx is soft, whatever the Bounce Type says');
  assert.deepEqual([smtpOf('', '').code, hardOf('Hard Bounce', 'Unknown')], ['Unknown', true], '"Unk" with no notice: the Bounce Type decides');
  assert.equal(smtpOf('Delivery failed: 5.1.1 user unknown').code, '550', 'only the enhanced code: mapped to 550');
  assert.equal(codeLabel('452'), '452 · Mailbox full or too many messages (for now)');
});

const row = (o: Partial<BounceRow>): BounceRow => ({
  id: 'r', lead: 'x@y.com', domain: 'y.com', inbox: 'i@d.com', campaign: 'C1', campaignRec: 'rec1', clientKey: 'a', client: 'A', at: new Date().toISOString(),
  code: '550', enhanced: '5.1.1', meaning: '', hard: true, kind: 'not_found', landing: 'google', gateway: '', verifier: '', emailType: 'Direct', ...o,
});

test('per-client filter: only that client\'s bounces; counts and shares add up', () => {
  const rows = [row({}), row({ clientKey: 'b', client: 'B', campaign: 'C2', campaignRec: 'rec2' }), row({ code: '421', enhanced: '4.7.0', hard: false, kind: 'other' }), row({ clientKey: 'none' })];
  assert.equal(filterBounces(rows, { client: 'a' }).length, 2);
  const s = bounceSummary(rows, { client: 'a' });
  assert.equal(s.total, 2);
  assert.deepEqual(s.byType.map((x) => [x.key, x.n]), [['hard', 1], ['soft', 1]]);
  assert.deepEqual(s.codes.map((c) => [c.code, c.n, c.soft]), [['421', 1, true], ['550', 1, false]]);
  assert.deepEqual(s.options.clients.map((c) => [c.key, c.count]), [['a', 2], ['b', 1]], '"No client" is not a client option');
});

test('"EmailBison" as Email Sending Provider is not where the bounce landed (MX lookup instead)', () => {
  assert.equal(recipientProvider('EmailBison'), '');
  assert.equal(recipientProvider('Mimecast'), 'Mimecast');
});

test('stats row: bounce rate from EmailBison\'s bounced / contacted; both counts shown when Airtable has fewer notices', () => {
  const camps: CampaignTotals[] = [
    { id: 'rec1', name: 'C1', clientKey: 'a', sent: 42447, contacted: 14841, replies: 0, interested: 0, booked: 0, bounce: 6.79, activeInPeriod: true, bounced: 1008 },
    { id: 'rec2', name: 'C2', clientKey: 'a', sent: 2698, contacted: 946, replies: 0, interested: 0, booked: 0, bounce: 4.02, activeInPeriod: true, bounced: 38 },
  ];
  const bounces = Array.from({ length: 610 }, () => row({}));
  const one = statsRow([], camps, bounces, { campaign: 'rec1' }, 30);
  assert.deepEqual([one.bounceRate, one.bisonBounced, one.bounces], [6.79, 1008, 610]);
  assert.match(one.note, /EmailBison counts 1,008 bounced on it \(lifetime\); the codes below come from the 610 with a bounce notice/);
  const all = statsRow([], camps, bounces, { client: 'a' }, 30);
  assert.deepEqual([all.bisonBounced, all.bounceRate], [1046, bounceRate({ bounced: 1046, contacted: 15787 })]);
  assert.equal(statsRow([], camps, bounces, { account: 'i@d.com' }, 30).bounceRate, null, 'no per-inbox contacted');
});

/* ---------- 3. Verification ---------- */
const list = (id: string, o: Partial<ListVerifiers> = {}): ListVerifiers => ({ id, name: `List ${id}`, direct: 'MillionVerifier', generic: 'MillionVerifier', directCount: 100, genericCount: 0, source: 'DiscoLike', ...o });

test('a lead list linked to two campaigns counts once in the verifier totals (was double-counted)', () => {
  const lists = new Map([['L1', list('L1')], ['L2', list('L2', { directCount: 50 })]]);
  const camps = [
    { id: 'c1', name: 'One', clientKey: 'a', client: 'A', contacted: 80, bounce: 1, status: 'Active', lists: ['L1'] },
    { id: 'c2', name: 'Top-up', clientKey: 'a', client: 'A', contacted: 20, bounce: 1, status: 'Active', lists: ['L1', 'L2'] },
  ];
  const rows = verificationRows(camps, lists, [row({ campaignRec: 'c1', verifier: 'MillionVerifier' })], []);
  const mv = verifierTotals(rows).find((x) => x.verifier === 'MillionVerifier')!;
  assert.equal(mv.leads, 150, 'L1 100 once + L2 50 (not 250)');
  assert.equal(mv.bounces, 1);
});

test('Verify results: Good / Risky / Bad of the lists in view (each once; catch-all is Risky; client-verified left out); new lists add', () => {
  const lists = new Map([
    ['L1', list('L1', { good: 800, risky: 150, bad: 50 })],
    ['L2', list('L2', { good: 200, risky: 0, bad: 0 })],
    ['L3', list('L3', { good: null, risky: null, bad: null })],
    ['L4', list('L4', { clientVerified: true, good: 5, risky: 5, bad: 5 })],
  ]);
  const r = verifyResults([{ lists: ['L1', 'L2'] }, { lists: ['L1', 'L3', 'L4'] }], lists);
  assert.deepEqual([r.lists, r.notRun, r.good, r.risky, r.bad, r.total, r.goodRate, r.riskyRate, r.badRate], [2, 1, 1000, 150, 50, 1200, 83.3, 12.5, 4.2]);
  lists.set('L5', list('L5', { good: 300, risky: 0, bad: 0 }));
  assert.equal(verifyResults([{ lists: ['L1', 'L2', 'L5'] }], lists).good, 1300, 'a new verified list adds to the counts');
});

/* ---------- 4. Rest protocol: the retest is the next Friday run ---------- */
test('retest due: a Saturday-evening score is retested by the next Friday run (not "held" a second week)', () => {
  const sat = '2026-11-29T01:00:00.000Z'; // Sat 11/28 20:00 New York
  const due = retestDueFor(sat, true);
  assert.equal(due, '2026-12-04T05:00:00.000Z', '00:00 New York on Fri 12/4');
  const resting = { stage: 'Resting 7 Days', retestDue: due };
  assert.equal(decide(resting, { score: 85, at: '2026-12-04T12:00:00.000Z' }), 'recover', 'the 12/4 07:00 ET score counts');
  assert.equal(decide(resting, { score: 30, at: '2026-12-04T12:00:00.000Z' }), 'replace');
  assert.equal(decide(resting, { score: 30, at: '2026-12-02T12:00:00.000Z' }), 'hold', 'not before the run');
  // A Friday score: unchanged (6.5 days: Thu evening, so the next Friday counts).
  assert.equal(retestDueFor('2026-11-27T15:00:00.000Z', true), '2026-12-04T03:00:00.000Z');
  // A mid-week test (Thursday, from the "Run test" button): a full 6.5 days, not "tomorrow's Friday".
  assert.equal(retestDueFor('2026-12-03T15:00:00.000Z', true), '2026-12-10T03:00:00.000Z');
  // A bounce rest (Wednesday): still a full 6.5 days.
  assert.equal(retestDueFor('2026-12-02T15:00:00.000Z', false), '2026-12-09T03:00:00.000Z');
});
