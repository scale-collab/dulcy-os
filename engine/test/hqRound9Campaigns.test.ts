// HQ round 9 (Alex 2026-11-29, hq/feedback-2026-11-29.md "Campaigns list" + "Campaign page"): one status per
// campaign, the launch-next-campaign-by date (2026-11-29: replaced the bulk-done date), the next-campaign line, Atlas's variant read, the inbox cap, the labelled
// EmailBison IDs and the rich-text variables. Pure; no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxCap, LAUNCH_HINT, launchNextBy, nextPlanText, phaseOf, PHASE_HELP, PHASE_LABEL, PHASE_ORDER, plainToRich, richToPlain, variantRead, type LaunchInput } from '../src/hq/campaignStatus.js';
import { factsOf, launchByOf, sendingOf, stepCountOf, type InboxLite } from '../src/hq/campaigns.js';
import { bisonIdsOf } from '../src/hq/centerActions.js';
import { CAMPAIGN_EDIT, checkEdits, variantRows } from '../src/hq/centerParity.js';
import { CC } from '../src/agents/scribe.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';

const WEEKDAYS = [true, true, true, true, true, false, false];
const base = (o: Partial<LaunchInput> = {}): LaunchInput => ({
  totalLeads: 100, contacted: 0, sent: 0, steps: 1, daysBetween: 2, perDay: 50, newPerDay: 50, days: WEEKDAYS, start: '2026-11-30', today: '2026-11-29', ...o,
});

// ---------- one status per campaign ----------
test('status: a live campaign left on "Build Ready" reads Live / Finishing from the launch-next-by day, never Build Ready', () => {
  const today = '2026-11-30';
  // Finishing = on or past the "launch next campaign by" day (Alex 2026-11-29: the same date).
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.9996, launchBy: { date: '2026-11-30' }, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.42, launchBy: { date: '2026-11-27' }, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.9996, launchBy: { date: '2026-12-02' }, today }), 'live', 'before the day: still Live');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.42, launchBy: { date: '2026-12-09' }, today }), 'live');
  // The date is UNKNOWN: 99.5%+ contacted ("100%" on screen) still reads Finishing.
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 1, launchBy: null, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.99, launchBy: { date: null }, today }), 'live');
  assert.equal(phaseOf({ status: 'Active', stage: 'Live', progress: 0.1, launchBy: { date: null }, today }), 'live');
  assert.equal(phaseOf({ status: 'Completed', stage: 'Live', progress: 0.7, today }), 'completed');
  assert.equal(phaseOf({ status: 'Inactive', stage: 'Live', progress: 0.5, launchBy: { date: '2026-11-01' }, today }), 'paused', 'Paused stays Paused');
  assert.equal(phaseOf({ status: 'Inactive', stage: 'Live', progress: 100, today }), 'completed');
  assert.equal(phaseOf({ status: 'Uploaded', stage: 'Build Ready', progress: 0, today }), 'ready');
  assert.equal(phaseOf({ status: 'Spintax Generated', stage: 'Launch Ready', progress: 0, today }), 'ready');
  assert.equal(phaseOf({ status: 'Spintax Generated', stage: 'Build Ready', progress: 0, today }), 'building');
  assert.equal(phaseOf({ status: '', stage: '', progress: 0, today }), 'building');
  // Every status has a label and a plain-words explanation (the legend).
  for (const k of PHASE_ORDER) { assert.ok(PHASE_LABEL[k]); assert.ok(PHASE_HELP[k].length > 20); }
  assert.equal(PHASE_ORDER.length, 6);
  assert.doesNotMatch(PHASE_HELP.finishing, /bulk/i);
});

// ---------- launch the next campaign by ----------
test("launch next by: Alex's example (10,000 leads, 50 inboxes × 15 a day = 750, 3 emails = 30,000): the first day below 750", () => {
  const r = launchNextBy({ ...base(), totalLeads: 10_000, steps: 3, perDay: 50 * 15, newPerDay: 0, start: '2026-12-07', perDayFrom: "50 inboxes' daily limits" });
  // 30,000 ÷ 750 = 40 sending days; the 39th (Thu 1/28) is the first that cannot fill 750: the new leads ran out.
  assert.equal(r.date, '2027-01-28');
  assert.equal(r.now, false);
  assert.equal(r.unknown, '');
  assert.equal(r.basis, "10,000 leads × 3 emails = 30,000 emails; full volume 750 emails a day (50 inboxes' daily limits), 600 new leads a day, 2 days between emails, Mon to Fri");
  assert.equal(LAUNCH_HINT, 'after this day the inboxes have spare capacity');
  // Every sending day before it sends the full 750 (the start-up days, held down by the new-leads cap, do not count).
  const before = launchNextBy({ ...base(), totalLeads: 10_000, steps: 3, perDay: 750, newPerDay: 750, start: '2026-12-07' });
  assert.equal(before.date, '2027-01-27', 'no new-leads cap: the leads run out a day sooner');
  const slow = launchNextBy({ ...base(), totalLeads: 10_000, steps: 3, perDay: 750, newPerDay: 250, start: '2026-12-07' });
  assert.ok(slow.date! > r.date!, `250 new leads a day lasts longer (got ${slow.date})`);
});

test('launch next by: small lists, weekends skipped, a launch date in the past plans from today', () => {
  // 100 leads × 1 email, 50 a day: Mon 50, Tue 50, Wed nothing left → Wed.
  assert.equal(launchNextBy(base({ start: '2026-11-30' })).date, '2026-12-02');
  assert.equal(launchNextBy(base({ start: '2026-12-04' })).date, '2026-12-08', 'Fri 50, Mon 50, Tue below');
  assert.equal(launchNextBy(base({ start: '2026-11-01', today: '2026-12-04' })).date, '2026-12-08');
  // A list smaller than one day's volume: spare capacity from the first day.
  const tiny = launchNextBy(base({ totalLeads: 30, start: '2026-11-30' }));
  assert.equal(tiny.date, '2026-11-30');
  // No new-leads cap set = 80% of the daily volume (RULES 2026-11-23).
  assert.match(launchNextBy(base({ newPerDay: 0 })).basis, /, 40 new leads a day,/);
});

test('launch next by: a live campaign plans from today with what is still owed', () => {
  // Every lead contacted, 5,000 follow-ups owed at 750 a day: 6 full days (Wed 12/30 … Wed 1/6), Thu 1/7 below.
  const r = launchNextBy({ totalLeads: 10_000, contacted: 10_000, sent: 25_000, steps: 3, daysBetween: 2, perDay: 750, newPerDay: 600, days: WEEKDAYS, start: '2026-12-07', today: '2026-12-30' });
  assert.equal(r.date, '2027-01-07');
  // Nothing left to send: spare capacity today.
  const over = launchNextBy({ totalLeads: 3761, contacted: 3761, sent: 11_283, steps: 3, daysBetween: 2, perDay: 1500, newPerDay: 500, days: WEEKDAYS, start: '2026-11-05T17:46:24.480Z', today: '2026-11-30' });
  assert.deepEqual([over.date, over.now], ['2026-11-30', true]);
  const mid = launchNextBy({ totalLeads: 3000, contacted: 1000, sent: 1500, steps: 3, daysBetween: 2, perDay: 300, newPerDay: 150, days: WEEKDAYS, start: '2026-11-20', today: '2026-11-30' });
  assert.ok(mid.date && mid.date > '2026-12-10', `got ${mid.date}`);
});

test('launch next by: UNKNOWN when a number is missing (never invented)', () => {
  assert.match(launchNextBy(base({ steps: 0 })).unknown, /number of emails/);
  assert.match(launchNextBy(base({ perDay: 0 })).unknown, /daily sending volume/);
  assert.match(launchNextBy(base({ days: [false, false, false, false, false, false, false] })).unknown, /sending days/);
  assert.match(launchNextBy(base({ totalLeads: 0 })).unknown, /total leads/);
  assert.match(launchNextBy(base({ start: '' })).unknown, /no start or launch date/);
  for (const r of [launchNextBy(base({ steps: 0 })), launchNextBy(base({ start: '' }))]) assert.equal(r.date, null);
});

test('launch next by from a Campaigns record: steps from the variant counts, volume = the inboxes\' daily limits', () => {
  const f: Record<string, unknown> = {
    fldSsb4QjS9UyvKhj: 'X', fldZABZwE9SmnwMv3: 'Active', fldbYOfqWk4KrNgfz: 100, fld8nKHhBCV8UFm0G: 0, fldDmaS8NZF3j0ZBY: 0,
    fld0PxY90RaShLgvw: 500, fldPRrn97ehpYGomi: 500, fldbX8yCSVIhfJ6v7: { name: '2' }, fldZGNVkmKEzcq4yj: '2026-11-30',
    fldEX5XHj8lIkkp4g: true, fldLoKQBjHmvA0sVd: true, fldWdOeNb5mc95BZp: true, fldnJtB1br2i2zkLx: true, fldsOIQHZfuILVYyx: true,
    [CC.variants[0]]: { name: '2' }, [CC.variants[1]]: { name: '1' }, fldi906rwZ9YOpU64: ['recA0000000000001', 'recA0000000000002'],
  };
  assert.equal(stepCountOf(f), 2);
  assert.equal(stepCountOf({ ...f, [CC.thread[3]]: true }), 3);
  assert.equal(stepCountOf({}), 0);
  const c = factsOf({ id: 'recC0000000000001', createdTime: '', fields: f } as any);
  const inbox = (dailyLimit: number): InboxLite => ({ status: 'healthy', warmupOff: false, email: 'a@x.com', dailyLimit, warmupLimit: null, warmup: null, score: null });
  const inboxes = new Map([['recA0000000000001', inbox(25)], ['recA0000000000002', inbox(25)]]);
  const r = launchByOf(c, Date.parse('2026-11-29T15:00:00Z'), inboxes);
  assert.match(r.basis, /100 leads × 2 emails = 200 emails; full volume 50 emails a day \(2 inboxes' daily limits\)/);
  // 2 inboxes × 25 = 50 a day: Mon 50 new, Tue 50 new, Wed 50 follow-ups, Thu 50 follow-ups, Fri nothing left → Fri.
  assert.equal(r.date, '2026-12-04');
  // No inboxes known: the record's max emails per day.
  assert.match(launchByOf(c, Date.parse('2026-11-29T15:00:00Z')).basis, /full volume 500 emails a day \(max emails per day\)/);
});

// ---------- the next-campaign plan ----------
test('next campaign in plain words: planned / building / live since / stopped', () => {
  assert.equal(nextPlanText(null), null);
  assert.deepEqual(nextPlanText({ state: 'live', label: 'Live', updated: '2026-11-28T15:00:00Z' }), { phase: 'live', text: 'Next campaign: live since 11/28' });
  assert.deepEqual(nextPlanText({ state: 'approval1', label: 'Waiting for your OK (plan)', updated: '' }), { phase: 'planned', text: 'Next campaign: being planned (Waiting for your OK (plan))' });
  assert.equal(nextPlanText({ state: 'contacts', label: 'Finding contacts', updated: '' })!.phase, 'building');
  assert.equal(nextPlanText({ state: 'stuck', label: 'Stuck', updated: '' })!.text, 'Next campaign: stopped (Stuck)');
});

// ---------- variants ----------
test('variant read: the leader by interested share of replies, with the sample size', () => {
  const r = variantRead([
    { step: 1, variant: 'A', sent: 1190, replies: 22, interested: 2 },
    { step: 1, variant: 'B', sent: 1210, replies: 18, interested: 4 },
    { step: 2, variant: 'A', sent: 2000, replies: 10, interested: 1 },
  ]);
  assert.equal(r.leader, '1B');
  assert.equal(r.text, 'Variant 1B leads: 22.2% of its replies interested (4 of 18) vs 1A 9.1% (2 of 22). Okay sample: 1B 1,210 sent, 1A 1,190 sent; 2,000+ each is needed to call it.');
  const small = variantRead([{ step: 1, variant: 'A', sent: 300, replies: 3, interested: 0 }, { step: 1, variant: 'B', sent: 290, replies: 6, interested: 0 }]);
  assert.equal(small.leader, '1B');
  assert.match(small.text, /more replies: 2.1% reply rate vs 1A 1%\. Small sample: 1B 290 sent, 1A 300 sent/);
  assert.match(variantRead([{ step: 1, variant: 'A', sent: 3000, replies: 30, interested: 6 }, { step: 1, variant: 'B', sent: 2500, replies: 25, interested: 2 }]).text, /Good sample: 3,000 and 2,500 sent\./);
  assert.deepEqual(variantRead([{ step: 1, variant: 'A', sent: 500, replies: 0, interested: 0 }, { step: 1, variant: 'B', sent: 500, replies: 0, interested: 0 }]).leader, '');
  assert.match(variantRead([{ step: 1, variant: 'A', sent: 500, replies: 4, interested: 1 }]).text, /Only one variant/);
  assert.equal(variantRead([]).text, 'No variant results yet.');
  // The Variants table uses the same leader.
  const SQ = { campaign: 'fldOj7Uk9JSNnI1kF', step: 'fldbgt319A6pym3Ni', variant: 'fldqPCQ7mcynXjSUL', sent: 'fldWasIzQZHOeHlig', replies: 'fldIvQkJnFcZlImqA', interested: 'fldAcRMZyCly08iDj' };
  const row = (v: string, sent: number, replies: number, interested: number) => ({ id: `rec${v}`, createdTime: '', fields: { [SQ.campaign]: ['recC0000000000001'], [SQ.step]: 1, [SQ.variant]: v, [SQ.sent]: sent, [SQ.replies]: replies, [SQ.interested]: interested } });
  const t = variantRows([row('A', 1000, 10, 1), row('B', 1000, 10, 3)] as any, 'recC0000000000001');
  assert.equal(t.leader, '1B');
  assert.match(t.read, /^Variant 1B leads/);
});

// ---------- inboxes ----------
test('inbox cap: the old Campaign Center cap per part (401 Direct + 196 Generic = 21)', () => {
  const c = inboxCap(196, 401, 2, [15, 15, 20]);
  assert.equal(c!.total, 21);
  assert.equal(c!.direct, 14);
  assert.equal(c!.generic, 7);
  assert.match(c!.text, /^Up to 21 inboxes: 401 Direct → 14, 196 Generic → 7 \(leads ÷ 2 days between emails ÷ 15 a day per inbox\)\. A limit, not a target\./);
  assert.equal(inboxCap(0, 0, 2, []), null);
  assert.equal(inboxCap(0, 300, 2, [])!.total, 10); // 300 / 2 / 15
});

test('inbox health in the row: "need attention" = in spam only (Alex 2026-12-07)', () => {
  const i = (status: InboxLite['status'], warmupOff = false): InboxLite => ({ status, warmupOff, email: '', dailyLimit: 20, warmupLimit: null, warmup: null, score: null });
  const m = new Map([['a', i('healthy')], ['b', i('spam', true)], ['c', i('risk')], ['d', i('resting')], ['e', i('healthy', true)]]);
  const s = sendingOf(['a', 'b', 'c', 'd', 'e', 'f'], m)!;
  assert.equal(s.total, 6);
  assert.equal(s.attention, 1, 'only the spam inbox; at risk, resting and warm-up off are to watch');
  assert.equal(s.unknown, 1);
});

// ---------- EmailBison IDs ----------
test('EmailBison IDs: labelled, each number once ("626 + 626" was the same campaign twice)', () => {
  const ID = CAMPAIGN_FIELDS.ID, D = CAMPAIGN_FIELDS['EmailBison Direct Campaign ID'], G = CAMPAIGN_FIELDS['EmailBison Generic Campaign ID'];
  assert.deepEqual(bisonIdsOf({ [ID]: 626, [D]: 626 }), [{ label: 'Campaign', id: 626 }]);
  assert.deepEqual(bisonIdsOf({ [D]: 627, [G]: 628 }), [{ label: 'Direct emails part', id: 627 }, { label: 'Generic emails part', id: 628 }]);
  assert.deepEqual(bisonIdsOf({}), []);
});

// ---------- rich text variables ----------
test('sequence variables: {FIRST\\_NAME} shows as {FIRST_NAME} and is escaped again on save', () => {
  assert.equal(richToPlain('{Hey|Hi} {FIRST\\_NAME}, {COMPANY} works with {CLIENT\\_TYPE}.'), '{Hey|Hi} {FIRST_NAME}, {COMPANY} works with {CLIENT_TYPE}.');
  assert.equal(plainToRich('Hi {FIRST_NAME}, *note*'), 'Hi {FIRST\\_NAME}, \\*note\\*');
  assert.equal(richToPlain(plainToRich('a_b *c* `d` ~e~ \\f')), 'a_b *c* `d` ~e~ \\f');
  const body = Object.entries(CAMPAIGN_EDIT).find(([k]) => k === 'seq1v1b')!;
  assert.equal(body[1].rich, true);
  const r = checkEdits(CAMPAIGN_EDIT, { seq1v1b: 'Hi {FIRST_NAME}', body1: 'Hi {FIRST_NAME}' });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.fields[body[1].id], 'Hi {FIRST\\_NAME}');
    assert.equal(r.fields[CAMPAIGN_EDIT.body1.id], 'Hi {FIRST_NAME}'); // the review copy is plain long text: as typed
  }
});
