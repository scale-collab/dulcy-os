// The SOP list ladder (Alex, 2026-11-28): 100 → 1,000 → 4,000 → 10,000 (→ 20,000 → TAM for a proven
// audience), measured yield between rungs, goal types, TAM cap, the approval line. Pure: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstRung, goalLabel, goalTypeOf, ladderGoal, ladderView, nextRung, startLadder, MIN_LEADS, type LadderState, type LadderStep } from '../src/leadlist/ladder.js';
import { stepLabel } from '../src/activity.js';
import { stepBody, stepOf } from '../src/hq/pushWatch.js';

/** Runs the ladder with a fixed yield until it stops: the rungs it pulled and the final step. */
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

test('goal types: only a top-off is a proven audience; every other move is a test', () => {
  assert.equal(goalTypeOf('top_off'), 'max');
  for (const m of ['new_vertical', 'new_offer_or_copy_test', 'first_campaign', undefined]) assert.equal(goalTypeOf(m), 'test');
  assert.equal(goalLabel('max', null), 'Goal: as many as possible (proven audience)');
  assert.equal(goalLabel('test', 2000), 'Goal: 2,000+ (new industry test)');
});

test('goal floor: never below 2,000; a test keeps a plan\'s higher goal; a proven audience is "max" (or the inboxes\' capacity, floored at 2,000)', () => {
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 500 }).leads, MIN_LEADS);
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 0 }).leads, 2000);
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 3000 }).leads, 3000, 'the plan\'s higher goal is kept');
  assert.equal(ladderGoal({ move: 'top_off', lead_goal: 3000 }).leads, null, 'proven: as many as possible');
  assert.equal(ladderGoal({ move: 'top_off' }, 9_000).leads, 9_000, 'proven: capped by what the inboxes can send');
  assert.equal(ladderGoal({ move: 'top_off' }, 280).leads, 2000, 'a small capacity never takes it under 2,000');
  assert.equal(ladderGoal({ move: 'new_vertical', lead_goal: 2000 }).label, 'Goal: 2,000+ (new industry test)');
  assert.match(ladderGoal({ move: 'top_off' }, 9_000).label, /^Goal: as many as possible \(proven audience\); the client's inboxes can send ~9,000 leads/);
});

test('first rung: 1,000 usable companies after the sample, or the TAM when smaller', () => {
  assert.equal(firstRung(null), 1000); assert.equal(firstRung(18_400), 1000); assert.equal(firstRung(640), 640); assert.equal(firstRung(40), 100, 'the expand stage minimum');
  assert.equal(startLadder(ladderGoal({ move: 'new_vertical' }), null).approvedTo, 4000, 'a test: approval 1 covers up to 4,000 companies');
  assert.equal(startLadder(ladderGoal({ move: 'top_off' }), 50_000).approvedTo, 50_000, 'proven: approval 1 covers the TAM');
});

test('low yield (0.9 leads/company): 1,000 → 4,000, stops once the goal is met (never 4 contacts per company)', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical', lead_goal: 3000 }), 18_400);
  const first = nextRung(s, { target: 1000, usable: 1000, leads: 900, exhausted: false });
  assert.deepEqual(first, { action: 'expand', to: 4000, note: 'Rung 1,000: 0.9 leads/company → 900 leads; going to 4,000', flag: undefined });
  const second = nextRung({ ...s, target: 4000 }, { target: 4000, usable: 4000, leads: 3600, exhausted: false });
  assert.equal(second.action, 'done'); assert.equal((second as any).reason, 'goal');
  assert.equal(second.note, 'Rung 4,000: 0.9 leads/company → 3,600 leads; goal 3,000 reached');
  assert.deepEqual(climb(s, 0.9).pulled, [1000, 4000]);
  // The old guess would have pulled 3,000 ÷ 4 = 750 companies and stopped at ~675 leads.
});

test('a test stops at the first rung that reaches 2,000 (here 1,000 is enough at 2.5 leads/company)', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 18_400);
  assert.deepEqual(climb(s, 2.5).pulled, [1000]);
  assert.equal(climb(s, 2.5).step.action, 'done');
});

test('a rung that cannot reach the goal is skipped (projection), and a miss even at the top is said plainly', () => {
  const s = startLadder(ladderGoal({ move: 'top_off' }, 30_000), 100_000);
  // 0.5/company, goal 30,000: 4,000 → 2,000 and 10,000 → 5,000 cannot reach it; 20,000 → 10,000 cannot either → the TAM (100,000).
  const step = nextRung(s, { target: 1000, usable: 1000, leads: 500, exhausted: false });
  assert.equal(step.action, 'expand'); assert.equal((step as any).to, 100_000); assert.equal(step.note, 'Rung 1,000: 0.5 leads/company → 500 leads; going to 100,000 (4,000 would give only ~2,000)');
  const st = startLadder(ladderGoal({ move: 'new_vertical', lead_goal: 2000 }), 100_000);
  const miss = nextRung({ ...st, approvedTo: 100_000 }, { target: 1000, usable: 1000, leads: 50, exhausted: false });
  assert.equal(miss.action, 'expand'); assert.equal((miss as any).to, 20_000, 'a test\'s rungs end at 20,000');
  assert.match(String(miss.flag), /^Projected ~1,000 leads at 20,000 companies still misses the 2,000 goal: going to what's available$/);
});

test('TAM cap: TAM below the next rung = the TAM; TAM used up ends the ladder and flags the shortfall', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 2_500);
  const a = nextRung(s, { target: 1000, usable: 1000, leads: 900, exhausted: false });
  assert.equal(a.action, 'expand'); assert.equal((a as any).to, 2500, 'TAM 2,500 < rung 4,000: go to the TAM');
  const b = nextRung({ ...s, target: 2500 }, { target: 2500, usable: 1900, leads: 1710, exhausted: true });
  assert.equal(b.action, 'done'); assert.equal((b as any).reason, 'tam');
  assert.equal(b.flag, "The TAM can't supply more: 1,710 leads, short of the 2,000 goal");
  // A TAM smaller than the first rung starts there and ends there.
  const tiny = startLadder(ladderGoal({ move: 'new_vertical' }), 600);
  assert.equal(tiny.target, 600);
  const t = nextRung(tiny, { target: 600, usable: 400, leads: 360, exhausted: false });
  assert.equal(t.action, 'done'); assert.match(String(t.flag), /TAM can't supply more: 360 leads/);
  // DiscoLike running out mid-rung also ends it, even when the free count looked bigger.
  const out = climb(startLadder(ladderGoal({ move: 'top_off' }), 50_000), 0.9, { tamFound: 2_200 });
  assert.deepEqual(out.pulled, [1000, 4000]);
  assert.equal(out.step.action, 'done'); assert.equal((out.step as any).reason, 'tam');
  assert.equal(out.step.flag, "The TAM can't supply more: 1,980 leads, short of the 2,000 minimum");
});

test('proven audience, no capacity number: climbs one rung at a time past 10,000 (20,000, then the TAM) until the TAM is used up', () => {
  const s = startLadder(ladderGoal({ move: 'top_off' }), 45_000);
  const r = climb(s, 0.9);
  assert.deepEqual(r.pulled, [1000, 4000, 10_000, 20_000, 45_000]);
  assert.equal(r.step.action, 'done'); assert.equal((r.step as any).reason, 'tam');
  assert.equal(r.step.flag, undefined, 'plenty of leads: no shortfall flag');
  // With the client's sending capacity known (9,000 leads), it stops at the rung that fills the inboxes.
  assert.deepEqual(climb(startLadder(ladderGoal({ move: 'top_off' }, 9_000), 45_000), 0.9).pulled, [1000, 10_000]);
});

test('approval needed: a test past 4,000 companies asks Alex instead of spending; after his ✅ the next rung is covered', () => {
  const s = startLadder(ladderGoal({ move: 'new_vertical' }), 50_000);
  const step = nextRung(s, { target: 1000, usable: 1000, leads: 300, exhausted: false });
  assert.equal(step.action, 'ask'); assert.equal((step as any).to, 10_000, '0.3/company: 4,000 gives 1,200, 10,000 gives 3,000');
  assert.equal(step.note, 'Rung 1,000: 0.3 leads/company → 300 leads; going to 10,000 (4,000 would give only ~1,200)');
  assert.equal(nextRung({ ...s, approvedTo: 10_000 }, { target: 1000, usable: 1000, leads: 300, exhausted: false }).action, 'expand');
  // A proven audience never asks (approval 1 covers up to the TAM).
  assert.notEqual(nextRung(startLadder(ladderGoal({ move: 'top_off' }), 50_000), { target: 4000, usable: 4000, leads: 1200, exhausted: false }).action, 'ask');
});

test('HQ view and step names: current rung, leads vs goal, yield; "Expand companies to 4,000"', () => {
  const s: LadderState = { ...startLadder(ladderGoal({ move: 'new_vertical' }), 18_400), target: 4000, rungs: [{ companies: 1000, usable: 1000, leads: 900, yield: 0.9, at: '' }], note: 'Rung 1,000: 0.9 leads/company → 900 leads; going to 4,000' };
  const v = ladderView(s, null, { companies: 4400, usable: 4000, leads: 3600 })!;
  assert.equal(v.goal, 'Goal: 2,000+ (new industry test)');
  assert.deepEqual([v.rung, v.rungNo, v.rungsPlanned], [4000, 2, [1000, 4000]]);
  assert.deepEqual([v.leads, v.goalLeads, v.yieldPerCompany, v.status], [3600, 2000, 0.9, 'Building rung 4,000']);
  assert.equal(ladderView(null, { move: 'top_off' }, { companies: 0, usable: 0, leads: 0 })!.status, 'Starts after approval 1');
  assert.equal(stepLabel('leadlist.expand', { target: 4000 }), 'Expand companies to 4,000');
  assert.equal(stepLabel('leadlist.expand', {}), 'Expand companies');
  assert.equal(stepLabel('leadlist.verify', { target: 4000 }), 'Verify and finalize');
  const st = stepOf({ id: 1, kind: 'leadlist.expand', rec: 'recAAAAAAAAAAAAAA', at: 1, target: 10_000 })!;
  assert.equal(stepBody([st]), 'Step 5/11 done: Expand companies to 10,000 · next: Find contacts');
});
