// HQ round 9 (Alex 2026-11-29, hq/feedback-2026-11-29.md "Campaigns list" + "Campaign page"): one status per
// campaign, the bulk-done date, the next-campaign line, Atlas's variant read, the inbox cap, the labelled
// EmailBison IDs and the rich-text variables. Pure; no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulkDoneBy, inboxCap, nextPlanText, phaseOf, PHASE_HELP, PHASE_LABEL, PHASE_ORDER, plainToRich, richToPlain, variantRead, type BulkInput } from '../src/hq/campaignStatus.js';
import { bulkOf, factsOf, sendingOf, stepCountOf, type InboxLite } from '../src/hq/campaigns.js';
import { bisonIdsOf } from '../src/hq/centerActions.js';
import { CAMPAIGN_EDIT, checkEdits, variantRows } from '../src/hq/centerParity.js';
import { CC } from '../src/agents/scribe.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';

const WEEKDAYS = [true, true, true, true, true, false, false];
const base = (o: Partial<BulkInput> = {}): BulkInput => ({
  totalLeads: 100, contacted: 0, sent: 0, steps: 1, daysBetween: 2, perDay: 50, newPerDay: 50, days: WEEKDAYS, start: '2026-11-30', today: '2026-11-29', ...o,
});

// ---------- one status per campaign ----------
test('status: a 100% live campaign left on "Build Ready" reads Finishing, never Build Ready', () => {
  const today = '2026-11-30';
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.9996, bulk: { date: '2026-11-30', done: false }, today }), 'finishing');
  // "100%" on screen (99.96% contacted) is Finishing even before the bulk-done date.
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.9996, bulk: { date: '2026-12-02', done: false }, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.99, bulk: { date: '2026-12-02', done: false }, today }), 'live');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 1, bulk: null, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Live', progress: 0.42, bulk: { date: null, done: true }, today }), 'finishing');
  assert.equal(phaseOf({ status: 'Active', stage: 'Build Ready', progress: 0.42, bulk: { date: '2026-12-09', done: false }, today }), 'live');
  assert.equal(phaseOf({ status: 'Active', stage: 'Live', progress: 0.1, bulk: { date: null, done: false }, today }), 'live');
  assert.equal(phaseOf({ status: 'Completed', stage: 'Live', progress: 0.7, today }), 'completed');
  assert.equal(phaseOf({ status: 'Inactive', stage: 'Live', progress: 0.5, today }), 'paused');
  assert.equal(phaseOf({ status: 'Inactive', stage: 'Live', progress: 100, today }), 'completed');
  assert.equal(phaseOf({ status: 'Uploaded', stage: 'Build Ready', progress: 0, today }), 'ready');
  assert.equal(phaseOf({ status: 'Spintax Generated', stage: 'Launch Ready', progress: 0, today }), 'ready');
  assert.equal(phaseOf({ status: 'Spintax Generated', stage: 'Build Ready', progress: 0, today }), 'building');
  assert.equal(phaseOf({ status: '', stage: '', progress: 0, today }), 'building');
  // Every status has a label and a plain-words explanation (the legend).
  for (const k of PHASE_ORDER) { assert.ok(PHASE_LABEL[k]); assert.ok(PHASE_HELP[k].length > 20); }
  assert.equal(PHASE_ORDER.length, 6);
});

// ---------- bulk done by ----------
test('bulk done: one email, 50 a day, Mon-Fri: 90 of 100 sent on the 2nd day', () => {
  const r = bulkDoneBy(base());
  assert.equal(r.date, '2026-12-01');
  assert.equal(r.done, false);
  assert.equal(r.unknown, '');
  assert.match(r.basis, /100 leads × 1 email, up to 50 emails a day \(50 new leads a day\), 2 days between emails, Mon–Fri/);
});

test('bulk done: follow-ups go first and wait the days between emails', () => {
  // 100 leads x 2 emails = 200, 90% = 180. Mon 50 new, Tue 50 new, Wed 50 follow-ups, Thu 50 follow-ups → 200 on Thu.
  const r = bulkDoneBy(base({ steps: 2, perDay: 100, newPerDay: 50 }));
  assert.equal(r.date, '2026-12-03');
});

test('bulk done: weekends are skipped; a launch date in the past plans from today', () => {
  assert.equal(bulkDoneBy(base({ start: '2026-12-04' })).date, '2026-12-07'); // Fri 50, Mon 50
  assert.equal(bulkDoneBy(base({ start: '2026-11-01', today: '2026-12-04' })).date, '2026-12-07');
  // No new-leads cap set = 80% of the daily cap (RULES 2026-11-23).
  assert.match(bulkDoneBy(base({ newPerDay: 0 })).basis, /\(40 new leads a day\)/);
});

test('bulk done: a live campaign plans from today with what is still owed (rec82G3: 3,761 leads x 3, 9,884 sent)', () => {
  const r = bulkDoneBy({ totalLeads: 3761, contacted: 3761, sent: 9884, steps: 3, daysBetween: 2, perDay: 1500, newPerDay: 500, days: WEEKDAYS, start: '2026-11-05T17:46:24.480Z', today: '2026-11-30' });
  // 11,283 planned, 90% = 10,155; 1,399 follow-ups owed over the next 4 days: the first day passes 90%.
  assert.equal(r.date, '2026-11-30');
  // Half-way: still days to go, and a later date than the first sending day.
  const mid = bulkDoneBy({ totalLeads: 3000, contacted: 1000, sent: 1500, steps: 3, daysBetween: 2, perDay: 300, newPerDay: 150, days: WEEKDAYS, start: '2026-11-20', today: '2026-11-30' });
  assert.ok(mid.date && mid.date > '2026-12-10', `got ${mid.date}`);
});

test('bulk done: already done, and UNKNOWN when a number is missing (never invented)', () => {
  assert.deepEqual({ ...bulkDoneBy(base({ sent: 95, contacted: 100 })), basis: '' }, { date: null, done: true, unknown: '', basis: '' });
  assert.match(bulkDoneBy(base({ steps: 0 })).unknown, /number of emails/);
  assert.match(bulkDoneBy(base({ perDay: 0 })).unknown, /daily sending limit/);
  assert.match(bulkDoneBy(base({ days: [false, false, false, false, false, false, false] })).unknown, /sending days/);
  assert.match(bulkDoneBy(base({ totalLeads: 0 })).unknown, /total leads/);
  assert.match(bulkDoneBy(base({ start: '' })).unknown, /no start or launch date/);
  for (const r of [bulkDoneBy(base({ steps: 0 })), bulkDoneBy(base({ start: '' }))]) assert.equal(r.date, null);
});

test('bulk done from a Campaigns record: steps from the variant counts, cap lowered to the inboxes', () => {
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
  const r = bulkOf(c, Date.parse('2026-11-29T15:00:00Z'), inboxes);
  assert.match(r.basis, /100 leads × 2 emails, up to 50 emails a day/);
  assert.equal(r.date, '2026-12-03');
  // No inboxes known: the record's max emails per day.
  assert.match(bulkOf(c, Date.parse('2026-11-29T15:00:00Z')).basis, /up to 500 emails a day/);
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

test('inbox health in the row: one "need attention" count (each inbox once)', () => {
  const i = (status: InboxLite['status'], warmupOff = false): InboxLite => ({ status, warmupOff, email: '', dailyLimit: 20, warmupLimit: null, warmup: null, score: null });
  const m = new Map([['a', i('healthy')], ['b', i('spam', true)], ['c', i('risk')], ['d', i('resting')], ['e', i('healthy', true)]]);
  const s = sendingOf(['a', 'b', 'c', 'd', 'e', 'f'], m)!;
  assert.equal(s.total, 6);
  assert.equal(s.attention, 4);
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
