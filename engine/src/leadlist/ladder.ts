// The SOP list ladder (Alex, 2026-11-28: "It's 3000+. Also at the end it's very rare to find 4 valid
// contacts per company. Look at my original SOP."; refined the same day: "a minimum of 2,000–3,000 leads,
// but the idea is as many as possible — it depends on the industry, the TAM size and the type of
// campaign"; "if this was a full campaign I'd want to go all the way, like 10/20k").
//
// The SOP: validate the first 100 companies, then scale 100 → 1,000 → 4,000 → 10,000. The old engine
// guessed the company count as lead goal ÷ 4 (4 valid contacts per company); real lists give ~0.9.
// So the list now grows in rungs and measures the real yield (verified leads per usable company)
// after each rung's contacts + verify, instead of guessing:
//   - proven audience (a top-off / lookalike of what already worked): as many as possible. Rungs
//     1,000 → 4,000 → 10,000 → 20,000 → the TAM, capped by the TAM and by what the client's inboxes
//     can send in a campaign's run. Never below 2,000 unless the TAM can't supply it.
//   - a test (new vertical, new offer, copy test, first campaign): 2,000+ leads, stop at the first rung
//     that reaches it (usually 1,000–4,000 companies). Past 4,000 companies only with Alex's OK.
// Each rung only searches and pays for NEW companies (the expand stage's rolling exclusion list, the
// contact stage's searched-domains table, Verify's reuse of earlier results). Pure functions here;
// the campaign pipeline (agents/campaignPlan.ts) does the reads and presses.
import type { Move } from '../agents/campaignPlan.js';

/** Usable-company targets of the ladder after the first-100 sample (the SOP's 1k → 4k → 10k, then 20k for a full campaign). */
export const LADDER_RUNGS = [1_000, 4_000, 10_000, 20_000] as const;
/** The expand stage's own ceiling (companyExpand.ts clamps the target to 100-100,000). */
export const LADDER_MAX_COMPANIES = 100_000;
/** Minimum leads for any campaign, unless the TAM can't supply them (Alex, 2026-11-28). */
export const MIN_LEADS = 2_000;
/** A test campaign goes past this many companies only with Alex's OK (a Decision card). */
export const TEST_APPROVED_COMPANIES = 4_000;

export type GoalType = 'max' | 'test';
/** Only a top-off (lookalikes of an audience that already worked) is a proven audience. */
export const goalTypeOf = (move: Move | string | undefined): GoalType => (move === 'top_off' ? 'max' : 'test');

export interface LadderGoal {
  type: GoalType;
  /** Leads to reach; null = as many as possible (no sending-capacity number known). */
  leads: number | null;
  /** The client's sending capacity in leads (inboxes x daily limit x run days / steps); null = unknown. */
  capacity: number | null;
  label: string;
}
const fmt = (x: number) => Math.round(x).toLocaleString('en-US');

/** "Goal: as many as possible (proven audience)" / "Goal: 2,000+ (new industry test)". Pure. */
export function goalLabel(type: GoalType, leads: number | null, capacity: number | null = null): string {
  if (type === 'max') return `Goal: as many as possible (proven audience)${capacity ? `; the client's inboxes can send ~${fmt(capacity)} leads in a campaign run` : ''}`;
  return `Goal: ${fmt(leads ?? MIN_LEADS)}+ (new industry test)`;
}

/** The plan's goal. A test keeps a plan's higher number (approval 1 shows it); a proven audience is "max". Pure. */
export function ladderGoal(plan: { move?: Move | string; lead_goal?: number }, capacity: number | null = null): LadderGoal {
  const type = goalTypeOf(plan.move);
  const cap = capacity && capacity > 0 ? Math.round(capacity) : null;
  if (type === 'max') return { type, leads: cap ? Math.max(MIN_LEADS, cap) : null, capacity: cap, label: goalLabel(type, null, cap) };
  const leads = Math.max(MIN_LEADS, Math.round(Number(plan.lead_goal) || 0));
  return { type, leads, capacity: cap, label: goalLabel(type, leads) };
}

/** The first rung after the sample: 1,000 usable companies, or the TAM when it is smaller. Pure. */
export const firstRung = (tam: number | null | undefined) => Math.max(100, Math.min(LADDER_RUNGS[0], tam && tam > 0 ? Math.round(tam) : LADDER_RUNGS[0]));

/** One measured rung: the target, what it gave, and the yield. */
export interface RungResult { companies: number; usable: number; leads: number; yield: number | null; at: string }
/** The ladder as it is kept on the plan (campaign_plans.ladder). */
export interface LadderState {
  type: GoalType; goalLeads: number | null; capacity: number | null; tam: number | null; label: string;
  /** The current expansion target (usable companies). */
  target: number;
  rungs: RungResult[];
  /** Companies Alex's approvals cover (approval 1: the plan's goal type; a ✅ on a size card raises it). */
  approvedTo: number;
  /** A size card is waiting for this many companies. */
  asked?: number;
  /** Why the ladder ended: goal | tam | top | declined. */
  ended?: string;
  /** A shortfall to show on the plan and the list (e.g. "the TAM can't supply 2,000 leads"). */
  flag?: string;
  /** The last plain note ("Rung 1,000: 0.9 leads/company → 900 leads; going to 4,000"). */
  note?: string;
}

/** The ladder a plan starts with at approval 1. Pure. */
export function startLadder(goal: LadderGoal, tam: number | null): LadderState {
  const cap = Math.min(LADDER_MAX_COMPANIES, tam && tam > 0 ? Math.round(tam) : LADDER_MAX_COMPANIES);
  return { type: goal.type, goalLeads: goal.leads, capacity: goal.capacity, tam: tam && tam > 0 ? Math.round(tam) : null, label: goal.label, target: firstRung(tam), rungs: [],
    approvedTo: goal.type === 'test' ? TEST_APPROVED_COMPANIES : cap };
}

export interface LadderNow {
  /** The expansion target the last rung ran with (usable companies). */
  target: number;
  /** Usable (Tier 1 + Tier 2) companies in the list now. */
  usable: number;
  /** Verified final leads (Final Direct + Final Generic) now. */
  leads: number;
  /** The last expand stopped because DiscoLike had no more matches. */
  exhausted: boolean;
}
export type LadderStep =
  | { action: 'done'; reason: 'goal' | 'tam' | 'top'; note: string; flag?: string }
  | { action: 'expand'; to: number; note: string; flag?: string }
  | { action: 'ask'; to: number; note: string; flag?: string };

/** What HQ shows of the ladder (lead list page, plan card). */
export interface LadderView {
  goal: string; type: GoalType; goalLeads: number | null; capacity: number | null; tam: number | null;
  /** The current rung (usable-company target) and its place: "Rung 2 of 4: 4,000 companies". */
  rung: number; rungNo: number; rungsPlanned: number[];
  companies: number; usable: number; leads: number; yieldPerCompany: number | null;
  rungs: RungResult[]; note: string; flag: string; ended: string; asked: number | null; status: string;
}
/** The ladder for HQ. Without a saved ladder (before approval 1) it shows the plan's goal and the rungs to come. Pure. */
export function ladderView(state: LadderState | null, plan: { move?: string; lead_goal?: number } | null, now: { companies: number; usable: number; leads: number }): LadderView | null {
  if (!state && !plan) return null;
  const s = state ?? startLadder(ladderGoal(plan ?? {}), null);
  const cap = Math.min(LADDER_MAX_COMPANIES, s.tam ?? LADDER_MAX_COMPANIES);
  const planned = [...new Set([...LADDER_RUNGS, ...(s.type === 'max' && cap > LADDER_RUNGS[LADDER_RUNGS.length - 1] ? [cap] : [])].map((r) => Math.min(r, cap)))]
    .filter((r) => s.type === 'max' || r <= Math.max(s.approvedTo, s.target));
  const rungNo = Math.max(1, planned.filter((r) => r <= s.target).length);
  const status = s.ended === 'goal' ? 'Goal reached' : s.ended === 'tam' ? 'Ended: TAM used up' : s.ended === 'top' ? 'Ended: top of the ladder' : s.ended === 'declined' ? 'Ended: you kept this size'
    : s.asked ? `Waiting for your OK to expand to ${fmt(s.asked)}` : state ? `Building rung ${fmt(s.target)}` : 'Starts after approval 1';
  return {
    goal: s.label, type: s.type, goalLeads: s.goalLeads, capacity: s.capacity, tam: s.tam, rung: s.target, rungNo, rungsPlanned: planned,
    companies: now.companies, usable: now.usable, leads: now.leads, yieldPerCompany: now.usable ? Math.round((now.leads / now.usable) * 100) / 100 : null,
    rungs: s.rungs, note: s.note ?? '', flag: s.flag ?? '', ended: s.ended ?? '', asked: s.asked ?? null, status,
  };
}

/** "0.9" (one decimal; "0.04" under 0.1). */
const y1 = (y: number) => (y >= 0.1 ? y.toFixed(1) : y.toFixed(2));

/**
 * After a rung's contacts + verify: stop, climb (one press of Expand Companies with the new target),
 * or ask Alex first (the rung is past what his approvals cover). Picks the smallest rung whose
 * projected leads (measured yield x companies) reach the goal; none does = the top rung left, and
 * says the projection still misses. "As many as possible" with no capacity number climbs one rung at
 * a time. The TAM caps every rung (TAM < next rung = the TAM). Pure.
 */
export function nextRung(s: Pick<LadderState, 'type' | 'goalLeads' | 'tam' | 'approvedTo'> & Partial<LadderState>, now: LadderNow): LadderStep {
  const yieldNow = now.usable > 0 ? now.leads / now.usable : null;
  const goal = s.goalLeads;
  const head = `Rung ${fmt(now.target)}: ${yieldNow === null ? 'no usable companies' : `${y1(yieldNow)} leads/company`} → ${fmt(now.leads)} leads`;
  const short = (why: string) => (now.leads < (goal ?? MIN_LEADS) ? `${why}: ${fmt(now.leads)} leads, short of ${goal ? `the ${fmt(goal)} goal` : `the ${fmt(MIN_LEADS)} minimum`}` : undefined);
  if (goal !== null && now.leads >= goal) return { action: 'done', reason: 'goal', note: `${head}; goal ${fmt(goal)} reached` };
  const cap = Math.min(LADDER_MAX_COMPANIES, s.tam && s.tam > 0 ? s.tam : LADDER_MAX_COMPANIES);
  if (now.exhausted || now.target >= cap) {
    const why = now.exhausted ? 'DiscoLike has no more matching companies (TAM used up)' : `the TAM is ~${fmt(cap)} companies`;
    return { action: 'done', reason: 'tam', note: `${head}; ${why}, so the ladder ends here`, flag: short(`The TAM can't supply more`) };
  }
  // Proven audiences go on past 10,000 (20,000, then the TAM); a test's rungs stop at 20,000 (each past 4,000 asks Alex).
  const steps: number[] = [...LADDER_RUNGS];
  if (s.type === 'max' && cap > steps[steps.length - 1]) steps.push(cap);
  const options = [...new Set(steps.map((r) => Math.min(r, cap)))].filter((r) => r > now.target);
  if (!options.length) return { action: 'done', reason: 'top', note: `${head}; top of the ladder`, flag: short('Top of the ladder reached') };
  let to = options[0];
  let flag: string | undefined;
  let proj = '';
  if (goal !== null && yieldNow !== null && yieldNow > 0) {
    const reach = options.find((r) => yieldNow * r >= goal);
    to = reach ?? options[options.length - 1];
    if (!reach) {
      flag = `Projected ~${fmt(yieldNow * to)} leads at ${fmt(to)} companies still misses the ${fmt(goal)} goal: going to what's available`;
      proj = `; ${flag.charAt(0).toLowerCase()}${flag.slice(1)}`;
    } else if (to !== options[0]) proj = ` (${fmt(options[0])} would give only ~${fmt(yieldNow * options[0])})`;
  }
  const note = `${head}; going to ${fmt(to)}${proj}`;
  return to > s.approvedTo ? { action: 'ask', to, note, flag } : { action: 'expand', to, note, flag };
}
