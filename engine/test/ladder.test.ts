// The list ladder by yield math (Alex, 2026-11-28 + 2026-11-30; margin 1.5 and approval 8,000 since 2026-12-04): the first pull = goal ÷ expected yield
// × 1.5 (by audience; never goal ÷ 4, never fixed 1,000 → 4,000 → 10,000 → 20,000 rungs), then measure
// and pull only the shortfall in one go; goal types, TAM cap, the approval line, the low-yield note.
// Pure: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audienceOf, companiesFor, expectedYield, firstPull, goalLabel, goalTypeOf, ladderGoal, marketPrior, twoWeekLeads, ladderView, lowYieldNote, nextRung, startLadder, yieldNow, yieldTable, MIN_LEADS, type LadderState, type LadderStep } from '../src/leadlist/ladder.js';
import { stepLabel } from '../src/activity.js';
import { stepBody, stepOf } from '../src/hq/pushWatch.js';

const AGENCY = expectedYield('US digital marketing agencies with 11-50 staff');
const ROOFING = expectedYield('US roofing contractors with 11-50 employees; exclude franchises');

/** Runs the ladder with a fixed real yield until it stops: the targets it pulled and the final step. */
function climb(start: LadderState, yieldPerCompany: number, opts: { tamFound?: number; maxSteps?: number } = {}) {
  let s = { ...start };
  const pulled = [s.target];
  for (let i = 0; i < (opts.maxSteps ?? 10); i++) {
    const found = Math.min(s.target, opts.tamFound ?? Infinity); // DiscoLike returns at most what exists
    const step: LadderStep = nextRung(s, { target: s.target, usable: found, leads: Math.round(found * yieldPerCompany), exhausted: found < s.target });
    if (step.action !== 'expand') return { pulled, step };
    s = { ...s, target: step.to };
    pulled.push(step.to);
  }
  throw new Error('ladder did not stop');
}

test('goal types (Alex 2026-11-30): only a lead-maxing client goes "as many as possible"; every other list has a set goal', () => {
  assert.equal(goalTypeOf(true), 'max');
  for (const m of [false, undefined]) assert.equal(goalTypeOf(m), 'test');
  assert.equal(goalLabel('max', null), 'Goal: as many as possible (lead-maxing client)');
  assert.equal(goalLabel('test', 1400), 'Goal: 1,400 leads');
});

test('list goals (Alex 2026-11-30, corrected): no fixed default; aim for 2 weeks of sending, else what the market has; maxing only on a proven offer', () => {
  // Sizing saved before 2026-12-02 (no share): an even split, 4 campaigns sharing 200 inboxes = 50 for this one,
  // x 15/day x 10 business days ÷ 3 steps = 2,500 (Alex 2026-12-02: this campaign's inboxes, no weekends).
  const sizing = { campaigns: 4, inboxes: 200, perDay: 15, steps: 3 };
  assert.equal(twoWeekLeads(sizing), 2500);
  assert.equal(twoWeekLeads(null), null);
  assert.equal(twoWeekLeads({ ...sizing, inboxes: 0 }), null, 'no inboxes read: unknown, never a made-up number');
  const g = ladderGoal({ move: 'new_vertical', sizing, targeting: 'US/UK mobile app studios' });
  assert.deepEqual([g.leads, g.why, g.source], [2500, '50 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps (an even split: 200 inboxes ÷ 4 campaigns)', 'two_week']);
  // The market is smaller: the goal is what it has (TAM × yield), with a note. Never flagged for being under 2 weeks.
  const small = ladderGoal({ move: 'new_vertical', sizing: { ...sizing, campaigns: 1 } }, false, { tam: 1100, yield: 0.5 });
  assert.deepEqual([small.leads, small.source], [600, 'market']);
  assert.equal(small.why, 'what this market has (~1,100 companies x 0.5 leads each), less than 2 weeks of this campaign\'s sending (10,000)');
  // The 2,000 floor for a test list (Alex 2026-12-04): 5 campaigns sharing 100 inboxes = 20 x 15/day x 10 days ÷ 3 = 1,000
  // for 2 weeks, raised to 2,000 when the market has it (10,000 companies x 0.5 = 5,000); a smaller market keeps its size.
  const thin = { campaigns: 5, inboxes: 100, perDay: 15, steps: 3 };
  assert.equal(twoWeekLeads(thin), 1000);
  const floor = ladderGoal({ move: 'new_vertical', sizing: thin }, false, { tam: 10_000, yield: 0.5 });
  assert.deepEqual([floor.leads, floor.why, floor.source], [2000, '2,000 leads minimum for a test list (2 weeks of sending is 1,000)', 'plan']);
  const under = ladderGoal({ move: 'new_vertical', sizing: thin }, false, { tam: 1100, yield: 0.5 });
  assert.deepEqual([under.leads, under.why, under.source], [600, 'what this market has (~1,100 companies x 0.5 leads each), less than 2 weeks of this campaign\'s sending (1,000)', 'market']);
  assert.equal(ladderGoal({ move: 'new_vertical', sizing: thin }, false, { tam: 3000, yield: 0.5 }).leads, 1500, 'a market between 2 weeks and the floor: the market (3,000 x 0.5)');
  // The industry guide when the TAM is not known: vocational 2-3K, med spas 3-5K, roofers / HVAC ~20K, agencies ~30K, home services up to 80K.
  assert.deepEqual([marketPrior('US vocational and career schools')?.high, marketPrior('med spas in Texas')?.high, marketPrior('residential roofing contractors')?.high, marketPrior('HVAC companies')?.high, marketPrior('B2B marketing agencies')?.high, marketPrior('plumbing and landscaping, home services')?.high],
    [3000, 5000, 20000, 20000, 30000, 80000]);
  const voc = ladderGoal({ move: 'top_off', sizing: { campaigns: 1, inboxes: 90, perDay: 15, steps: 3 }, icp: 'US vocational schools' });
  assert.deepEqual([voc.leads, voc.why], [3000, 'what this market has (vocational schools: a 2K-3K market), less than 2 weeks of this campaign\'s sending (4,500)']);
  // A very targeted list with its reason caps the goal too.
  assert.equal(ladderGoal({ move: 'top_off', sizing, lead_goal: 600, goal_why: 'past interested leads only' }).leads, 600);
  // Nothing known: the plan's own number, else 2,000 with the reason said (never a silent default).
  assert.match(ladderGoal({ move: 'new_vertical' }).why, /^inboxes UNKNOWN, 2,000 until they are read$/);
  assert.equal(ladderGoal({ move: 'new_vertical', icp: 'roofing contractors' }).leads, 2000, 'the market guide caps, it never sets a bigger goal');
  // Alex 2026-12-02: the planner's own number is never the goal without its reason (goal_why), big or small.
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 500 }).leads, 2000);
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 500, goal_why: 'past interested leads only' }).leads, 500);
  // Lead-maxing: only on the client's proven offer; a NEW offer is never maxed.
  assert.deepEqual(ladderGoal({ move: 'new_vertical', sizing }, true), { type: 'max', leads: null, capacity: null, why: 'lead-maxing client: as many as the market gives', label: 'Goal: as many as possible (lead-maxing client)', source: 'max' });
  assert.equal(ladderGoal({ move: 'top_off', lead_max: true }).type, 'max', 'the plan\'s own lead-max flag');
  const fresh = ladderGoal({ move: 'new_offer_or_copy_test', sizing }, true);
  assert.deepEqual([fresh.type, fresh.leads, fresh.why], ['test', 2500, '50 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps (an even split: 200 inboxes ÷ 4 campaigns) (new offer: not maxed)']);
  assert.equal(ladderGoal({ move: 'first_campaign', sizing }, true).type, 'test', 'a first campaign\'s offer is not proven yet');
  // Small, short campaigns are rare and deliberate: a timing-driven idea keeps its own size and says why.
  assert.deepEqual([ladderGoal({ move: 'new_vertical', sizing, timing: 'Black Friday / Cyber Monday', lead_goal: 600 }).leads, ladderGoal({ move: 'new_vertical', sizing, timing: 'Black Friday / Cyber Monday', lead_goal: 600 }).why], [600, 'a timing campaign (Black Friday / Cyber Monday): small on purpose']);
});

test('expected yield by audience: agency / marketing / tech 0.9 (measured on the Dulcy list), other B2B 0.5 (estimate); earlier lists in the audience win; the table is configurable', () => {
  assert.deepEqual([AGENCY.key, AGENCY.yield, AGENCY.source], ['agency_tech', 0.9, 'table']);
  assert.match(AGENCY.why, /^est\. 0\.9 leads\/company \(agency \/ marketing \/ tech services; measured on the Dulcy agency list/);
  assert.deepEqual([ROOFING.key, ROOFING.yield], ['other_b2b', 0.5]);
  assert.match(ROOFING.why, /estimate: a conservative estimate/);
  assert.equal(audienceOf('SaaS companies selling to HR teams').key, 'agency_tech');
  assert.equal(audienceOf('digital signage manufacturers in Ohio').key, 'other_b2b', 'an industrial word rules the agency row out');
  assert.equal(audienceOf('').key, 'other_b2b', 'nothing known: the conservative row');
  // Earlier lists in the same audience (pooled, 100+ usable companies, 20+ leads) beat the table.
  const past = expectedYield('US roofing contractors', { usable: 3000, leads: 1080, lists: 2 });
  assert.deepEqual([past.yield, past.source], [0.36, 'past']);
  assert.equal(past.why, '0.4 leads/company measured on 2 earlier lists (other B2B (manufacturers, industrial, local services, …))');
  assert.equal(expectedYield('US roofing contractors', { usable: 50, leads: 10, lists: 1 }).source, 'table', 'too little measured: the table');
  // LIST_YIELD_ESTIMATES overrides a row's number.
  assert.equal(expectedYield('US roofing contractors', null, yieldTable({ other_b2b: 0.4 })).yield, 0.4);
  assert.equal(yieldTable({ other_b2b: -1 })[1].yield, 0.5, 'a nonsense override is ignored');
});

test('the math: companies = leads ÷ yield × 1.5 (to the next 100); a measured yield under 20 verified leads is blended with the estimate', () => {
  assert.equal(companiesFor(3000, 0.9), 5000);
  assert.equal(companiesFor(2000, 0.5), 6000);
  assert.equal(companiesFor(2000, 0.9), 3400, '3,333.3 up to the next 100');
  assert.deepEqual(yieldNow({ usable: 0, leads: 0 }, 0.9), { y: 0.9, how: 'estimate', measured: null });
  assert.deepEqual(yieldNow({ usable: 100, leads: 50 }, 0.9), { y: 0.5, how: 'measured', measured: 0.5 });
  assert.deepEqual(yieldNow({ usable: 100, leads: 10 }, 0.9), { y: 0.5, how: 'blended', measured: 0.1 }, '(10 + 0.9 × 100) ÷ 200');
  assert.ok(yieldNow({ usable: 1000, leads: 0 }, 0.5).y < 0.05, '1,000 companies with no lead is a real signal, not the estimate');
});

test('first pull from the expected yield (never goal ÷ 4, never a fixed 1,000), capped by the TAM', () => {
  assert.equal(firstPull({ type: 'test', leads: 3000 }, AGENCY, 18_400).companies, 5000);
  assert.equal(firstPull({ type: 'test', leads: 3000 }, AGENCY, 18_400).note, 'Plan: 3,000 leads ÷ est. 0.9 leads/company × 1.5 = 5,000 companies');
  assert.equal(firstPull({ type: 'test', leads: 2000 }, AGENCY, null).companies, 3400);
  assert.equal(firstPull({ type: 'test', leads: 2000 }, ROOFING, 3000).companies, 3000, 'the TAM caps it');
  assert.match(firstPull({ type: 'test', leads: 2000 }, ROOFING, 3000).note, /= 6,000 companies \(the TAM caps it at 3,000\)$/);
  assert.equal(firstPull({ type: 'test', leads: 2000 }, ROOFING, 40).companies, 100, 'the expand stage minimum');
  assert.equal(firstPull({ type: 'max', leads: null }, AGENCY, 45_000).companies, 45_000, 'as many as possible: the TAM in one pull');
  assert.equal(firstPull({ type: 'max', leads: null }, AGENCY, null).companies, 3400, 'TAM unknown: size for the 2,000 minimum first, then measure');
  // A test's first pull stays within approval 1 (8,000); more only after measuring, with a size card.
  // 3,000 leads ÷ 0.5 (roofers) × 1.5 = 9,000 companies: 8,000 first.
  const t = startLadder(ladderGoal({ move: 'new_vertical', lead_goal: 3000, goal_why: 'a set 3,000-lead list' }), 50_000, ROOFING);
  assert.deepEqual([t.target, t.planned, t.approvedTo], [8000, 9000, 8000]);
  assert.match(String(t.note), /= 9,000 companies; pulling 8,000 first \(your plan approval covers 8,000\), then measuring$/);
  const t2 = startLadder(ladderGoal({ move: 'new_vertical' }), 50_000, ROOFING);
  assert.deepEqual([t2.target, t2.planned, t2.approvedTo], [6000, 6000, 8000], '2,000 ÷ 0.5 × 1.5 = 6,000: within approval 1, in one pull');
  assert.equal(startLadder(ladderGoal({ move: 'top_off' }, true), 50_000, AGENCY).approvedTo, 50_000, 'lead-maxing: approval 1 covers the TAM');
  assert.equal(startLadder(ladderGoal({ move: 'new_vertical' }), null).est?.key, 'other_b2b', 'no estimate given: the conservative one');
});

test('REGRESSION (the 750-company Dulcy list): goal 3,000 in agency space → 5,000 companies in one pull, not 750 (3,000 ÷ 4) and not 1,000 → 4,000', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical', lead_goal: 3000, goal_why: 'a set 3,000-lead list' }), 18_400, AGENCY);
  assert.equal(s.target, 5000);
  const r = climb(s, 0.9);
  assert.deepEqual(r.pulled, [5000], 'one pull reaches the goal');
  assert.equal(r.step.action, 'done'); assert.equal((r.step as any).reason, 'goal');
  assert.equal(r.step.note, 'Measured 0.9 leads/company on 5,000 companies → 4,500 leads; goal 3,000 reached');
  // The old list itself (750 target, 783 usable, 700 leads): the shortfall in ONE pull.
  // 2,300 ÷ (700 ÷ 783) × 1.5 = 3,859 → 783 + 3,859 = 4,642, up to 4,700 (3,917 more).
  const old = nextRung({ ...s, target: 750 }, { target: 750, usable: 783, leads: 700, exhausted: false });
  assert.equal(old.action, 'expand'); assert.equal((old as any).to, 4700);
  assert.equal(old.note, 'Measured 0.9 leads/company on 783 companies → 700 leads; short 2,300: 2,300 ÷ 0.89 × 1.5 = 3,917 more companies → going to 4,700');
});

test('short after a pull: only the shortfall, in one go, from the yield measured on everything so far', () => {
  // Agency estimate 0.9 but the list really gives 0.5: 3,400 → 1,700 leads; 300 short ÷ 0.5 × 1.5 = 900 → 4,300.
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 50_000, AGENCY);
  assert.equal(s.target, 3400);
  const st = nextRung(s, { target: 3400, usable: 3400, leads: 1700, exhausted: false });
  assert.equal(st.action, 'expand'); assert.equal((st as any).to, 4300);
  assert.equal(st.lowYield, undefined, '0.5 is not low');
  assert.deepEqual(climb(s, 0.5).pulled, [3400, 4300]);
  // Never re-pulls companies it has: the new target is always above the current one.
  const tiny = nextRung({ ...s, target: 4300 }, { target: 4300, usable: 4300, leads: 1999, exhausted: false });
  assert.equal((tiny as any).to, 4400);
});

test('approval: a test past 8,000 companies asks Alex with the computed number; after his ✅ it is covered; a proven audience never asks', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 50_000, ROOFING);
  assert.deepEqual([s.target, s.approvedTo], [6000, 8000]);
  const step = nextRung(s, { target: 6000, usable: 6000, leads: 1200, exhausted: false }, {});
  assert.equal(step.action, 'ask'); assert.equal((step as any).to, 12_000, '800 short ÷ 0.2 × 1.5 = 6,000 more');
  assert.equal((step as any).basis, 'yield 0.2/company measured on 6,000 companies');
  assert.equal(step.note, 'Measured 0.2 leads/company on 6,000 companies → 1,200 leads; short 800: 800 ÷ 0.2 × 1.5 = 6,000 more companies → going to 12,000');
  assert.match(String(step.lowYield), /^Yield is low \(0\.2 leads\/company\)\. It could go up if you tick "Use LeadMagic Fallback".*; or set "relevance": "max_coverage".*Neither is switched on by itself\.$/);
  assert.equal(nextRung({ ...s, approvedTo: 12_000 }, { target: 6000, usable: 6000, leads: 1200, exhausted: false }).action, 'expand');
  // Under the line no card: 4,000 companies at 0.3 → 800 short ÷ 0.3 × 1.5 = 4,000 more → 8,000, exactly what approval 1 covers.
  assert.equal(nextRung(s, { target: 4000, usable: 4000, leads: 1200, exhausted: false }).action, 'expand');
  assert.notEqual(nextRung(startLadder(ladderGoal({ move: 'top_off' }, true), 50_000, AGENCY), { target: 12_000, usable: 12_000, leads: 3000, exhausted: false }).action, 'ask');
  // A small sample is blended: 100 usable, 10 leads, agency estimate 0.9 → 0.5/company; 1,990 short ÷ 0.5 × 1.5 = 5,970 → 6,100.
  const b = nextRung(startLadder(ladderGoal({ move: 'new_vertical' }), 50_000, AGENCY), { target: 100, usable: 100, leads: 10, exhausted: false });
  assert.equal((b as any).to, 6100); assert.equal((b as any).how, 'blended');
  assert.match((b as any).basis, /^yield 0\.5\/company blended \(only 10 verified leads on 100 companies\)$/);
  assert.equal(b.lowYield, undefined, 'a blended yield is not trusted enough for the low-yield note');
});

test('low-yield note: says what could raise it and what it costs; skips what is already on; switches nothing on', () => {
  assert.match(lowYieldNote(0.3), /LeadMagic credits, 1 per email found/);
  assert.match(lowYieldNote(0.3), /~\$0\.002 each/);
  assert.doesNotMatch(lowYieldNote(0.3, { leadMagicOn: true }), /LeadMagic Fallback/);
  assert.doesNotMatch(lowYieldNote(0.3, { relevance: 'max_coverage' }), /max_coverage" in Contact/);
  assert.match(lowYieldNote(0.3, { leadMagicOn: true, relevance: 'max_coverage' }), /already on: a wider people description/);
});

test('TAM cap: a target past the TAM goes to the TAM and says the projection misses; TAM used up ends it and flags the shortfall', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 2_500, AGENCY);
  assert.equal(s.target, 2500, 'first pull 3,400 capped by the TAM');
  const b = nextRung(s, { target: 2500, usable: 1900, leads: 1710, exhausted: true });
  assert.equal(b.action, 'done'); assert.equal((b as any).reason, 'tam');
  assert.equal(b.flag, "The market can't supply more: 1,710 leads, short of the 2,000 goal");
  const c = startLadder(ladderGoal({ move: 'new_vertical' }), 3_000, ROOFING);
  const m = nextRung({ ...c, approvedTo: 10_000 }, { target: 2000, usable: 2000, leads: 600, exhausted: false });
  assert.equal(m.action, 'expand'); assert.equal((m as any).to, 3000);
  assert.equal(m.flag, "Projected ~900 leads at 3,000 companies (the TAM) still misses the 2,000 goal: going to what's available");
  // DiscoLike running out mid-pull also ends it, even when the free count looked bigger.
  const out = climb(startLadder(ladderGoal({ move: 'top_off' }, true), 50_000, AGENCY), 0.9, { tamFound: 2_200 });
  assert.deepEqual(out.pulled, [50_000]);
  assert.equal(out.step.action, 'done'); assert.equal((out.step as any).reason, 'tam');
  assert.equal(out.step.flag, "The market can't supply more: 1,980 leads, short of the 2,000 minimum");
});

test('lead-maxing client: as many as possible = the TAM in one pull; anyone else: the 2,000+ default', () => {
  const r = climb(startLadder(ladderGoal({ move: 'top_off' }, true), 45_000, AGENCY), 0.9);
  assert.deepEqual(r.pulled, [45_000]);
  assert.equal(r.step.action, 'done'); assert.equal((r.step as any).reason, 'tam');
  assert.equal(r.step.flag, undefined, 'plenty of leads: no shortfall flag');
  assert.deepEqual(climb(startLadder(ladderGoal({ move: 'top_off' }), 45_000, AGENCY), 0.9).pulled, [3_400], 'a top-off for a normal client is the 2,000+ default, never the inboxes');
});

test('HQ view and step names: goal, yield, planned companies; "Expand companies to 4,000"', () => {
  // First pull 6,000 (2,000 ÷ 0.5 × 1.5) measured 0.2 → 1,200 leads; 800 short ÷ 0.2 × 1.5 = 6,000 more → 12,000 (after Alex's ✅).
  const s: LadderState = { ...startLadder(ladderGoal({ move: 'new_vertical' }), 18_400, ROOFING), target: 12_000, planned: 12_000, yieldUsed: 0.2, yieldHow: 'measured', rungs: [{ companies: 6000, usable: 6000, leads: 1200, yield: 0.2, at: '' }], note: 'x' };
  const v = ladderView(s, null, { companies: 12_200, usable: 12_000, leads: 2100 })!;
  assert.equal(v.goal, 'Goal: 2,000 leads');
  assert.deepEqual([v.rung, v.rungNo, v.rungsPlanned], [12_000, 2, [6000, 12_000]]);
  assert.deepEqual([v.leads, v.goalLeads, v.yieldPerCompany, v.status], [2100, 2000, 0.18, 'Pulling 12,000 companies']);
  assert.deepEqual([v.planned, v.yieldUsed, v.yieldHow], [12_000, 0.2, 'measured']);
  assert.match(v.estimate, /^est\. 0\.5 leads\/company/);
  const before = ladderView(null, { move: 'new_vertical', lead_goal: 3000, goal_why: 'a set 3,000-lead list', targeting: 'US marketing agencies' }, { companies: 0, usable: 0, leads: 0 })!;
  assert.deepEqual([before.status, before.planned, before.yieldUsed, before.yieldHow], ['Starts after approval 1', 5000, 0.9, 'estimate']);
  assert.equal(stepLabel('leadlist.expand', { target: 4000 }), 'Expand companies to 4,000');
  assert.equal(stepLabel('leadlist.expand', {}), 'Expand companies');
  const st = stepOf({ id: 1, kind: 'leadlist.expand', rec: 'recAAAAAAAAAAAAAA', at: 1, target: 10_000 })!;
  assert.equal(stepBody([st]), 'Step 5/11 done: Expand companies to 10,000 · next: Find contacts');
});

test('honest end (live GMG list, 2026-11-30): "market used up" only when the expand says so, with pulled of matching', () => {
  const s = { ...startLadder(ladderGoal({ move: 'new_vertical', lead_goal: 7000, goal_why: 'a set 7,000-lead list' }), 31_854, AGENCY), approvedTo: 100_000 };
  // The similarity search ran out at 2,533 of ~31,854 matching companies: NOT exhausted, the ladder keeps pulling.
  const go = nextRung({ ...s, target: 9400 }, { target: 9400, usable: 2493, leads: 545, exhausted: false, pulled: 2533, matching: 31_854 });
  assert.notEqual(go.action, 'done');
  assert.doesNotMatch(go.note, /used up/);
  // Both searches used up: the end says so with the numbers.
  const end = nextRung({ ...s, target: 9400 }, { target: 9400, usable: 2493, leads: 545, exhausted: true, pulled: 2533, matching: 31_854 });
  assert.equal(end.action, 'done');
  assert.match(end.note, /DiscoLike has no more companies matching the filters \(market used up: 2,533 companies pulled of ~31,854 matching the filters\), so the list ends here/);
  assert.equal(end.flag, "The market can't supply more: 545 leads, short of the 7,000 goal");
  assert.doesNotMatch(end.note + String(end.flag), /TAM used up/);
});
