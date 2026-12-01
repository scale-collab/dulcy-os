// The list ladder: how many companies a campaign's lead list pulls.
//
// 2026-11-28 (Alex): "It's 3000+. Also at the end it's very rare to find 4 valid contacts per company.
// Look at my original SOP." + "a minimum of 2,000–3,000 leads, but the idea is as many as possible".
// 2026-11-30 (Alex): "it shouldn't every single time do 1,000, 4,000, 10,000, 20,000. It kind of
// depends, but you need to use this math... it's flat out unrealistic: you ended with 732 verified
// contacts and you did 3,000 divided by 4. Especially, this was agency space, so you got a lot more.
// Typically, for another type of company, you wouldn't."
//
// So the list is sized by YIELD MATH (verified leads per usable company), not fixed rungs:
//   1. Before any measurement (the plan, the first pull): an expected yield by audience type
//      (YIELD_TABLE; agency / marketing / tech ≈ 0.9, measured on the Dulcy list; other B2B 0.5, an
//      estimate), or the pooled measured yield of earlier lists in the same audience when there is one.
//      Companies = ceil(goal ÷ yield × 1.2), capped by the TAM. Never "goal ÷ 4".
//   2. After a pull's contacts + verify: the yield is measured on everything so far (blended with the
//      estimate while it rests on fewer than 20 verified leads). Short = pull only the shortfall the
//      same way, in one go: + ceil((goal − leads) ÷ yield × 1.2) NEW companies, capped by the TAM.
//   3. Stop when the goal is met or the market is used up (said plainly, and only when the similarity
//      search AND the filter search have no more companies: 2026-11-30).
// Guard rails kept: a set goal (2,000+ by default, Alex 2026-11-30; smaller only for a very targeted
// list with the plan's reason) stops at its goal and goes past 4,000 companies only with Alex's ✅
// (Decision "Approve List Size", with the computed number); a lead-maxing client = as many as the market
// gives (never the inbox capacity, 2026-11-30); each pull searches and pays for NEW companies only.
// Low measured yield (< 0.5): the plan and the list say what could raise it (LeadMagic fallback,
// the Contacts Run's max_coverage) and what each costs; nothing is switched on by itself.
// Pure functions here; the campaign pipeline (agents/campaignPlan.ts) does the reads and presses.
import type { Move } from '../agents/campaignPlan.js';

/** The expand stage's own ceiling (companyExpand.ts clamps the target to 100-100,000). */
export const LADDER_MAX_COMPANIES = 100_000;
/** The expand stage's minimum target. */
export const MIN_PULL = 100;
/** Minimum leads for any campaign, unless the TAM can't supply them (Alex, 2026-11-28). */
export const MIN_LEADS = 2_000;
/** A test campaign goes past this many companies only with Alex's OK (a Decision card). */
export const TEST_APPROVED_COMPANIES = 4_000;
/** Companies needed = leads ÷ yield × this (not every company the math counts on delivers). */
export const SAFETY_MARGIN = 1.2;
/** A measured yield resting on fewer verified leads than this is blended with the estimate. */
export const TRUST_LEADS = 20;
/** The blend's weight of the estimate, in companies (as if 100 companies had given the estimate). */
const PRIOR_COMPANIES = 100;
/** A measured yield under this gets the "what could raise it" note. */
export const LOW_YIELD = 0.5;

// ---------- Expected yield by audience type (configurable: LIST_YIELD_ESTIMATES) ----------
export interface YieldRow {
  key: string; label: string; yield: number;
  /** measured = a real list gave it; estimate = a conservative guess until a list measures it. */
  source: 'measured' | 'estimate'; note: string;
  /** Words in the plan's targeting / ICP that pick this row (none = the fallback row). */
  match: string[];
  /** Words that rule this row out even when a match word is there (e.g. "digital signage manufacturers"). */
  exclude?: string[];
}
export const YIELD_TABLE: YieldRow[] = [
  { key: 'agency_tech', label: 'agency / marketing / tech services', yield: 0.9, source: 'measured', note: 'measured on the Dulcy agency list, 2026-11 (783 usable companies → ~700 verified leads)',
    match: ['agency', 'agencies', 'marketing', 'advertising', 'digital', 'media', 'creative', 'branding', 'seo', 'ppc', 'lead generation', 'software', 'saas', 'tech', 'technology', 'it services', 'managed service', 'msp', 'web design', 'web development', 'growth'],
    exclude: ['manufactur', 'industrial', 'factory', 'factories', 'construction', 'contractor', 'roofing', 'plumbing', 'hvac', 'logistics', 'trucking', 'wholesale', 'distributor', 'restaurant', 'dental', 'clinic', 'local service'] },
  { key: 'other_b2b', label: 'other B2B (manufacturers, industrial, local services, …)', yield: 0.5, source: 'estimate', note: 'a conservative estimate until a list in this audience measures it', match: [] },
];
/** LIST_YIELD_ESTIMATES (JSON {"agency_tech":0.9,"other_b2b":0.5}) overrides the yields by key. Pure. */
export function yieldTable(overrides?: Record<string, number> | null): YieldRow[] {
  if (!overrides) return YIELD_TABLE;
  return YIELD_TABLE.map((r) => { const v = Number(overrides[r.key]); return v > 0 && v < 25 ? { ...r, yield: v, source: 'estimate', note: 'set on the server (LIST_YIELD_ESTIMATES)' } : r; });
}

export interface YieldEstimate {
  key: string; label: string; yield: number;
  /** table = the audience table; past = measured on earlier lists in the same audience. */
  source: 'table' | 'past';
  /** "est. 0.9 leads/company (agency / marketing / tech services; measured on the Dulcy agency list…)". */
  why: string;
}
/** The plan's words the audience is read from. Pure. */
export const planAudienceText = (p: { targeting?: string; icp?: string; campaign_name?: string } | null | undefined) => [p?.targeting, p?.icp, p?.campaign_name].filter(Boolean).join(' ');
/** The audience row for a plan's targeting text (agency/tech words and no industrial words = agency_tech). Pure. */
export function audienceOf(text: string, table: YieldRow[] = YIELD_TABLE): YieldRow {
  const t = ` ${String(text || '').toLowerCase()} `;
  const has = (w: string) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(t);
  return table.find((r) => r.match.length && r.match.some(has) && !(r.exclude ?? []).some(has)) ?? table.find((r) => !r.match.length) ?? table[table.length - 1];
}
/** Expected yield before this list measures anything: earlier lists in the same audience first, else the table. Pure. */
export function expectedYield(text: string, past?: { usable: number; leads: number; lists: number } | null, table: YieldRow[] = YIELD_TABLE): YieldEstimate {
  const row = audienceOf(text, table);
  if (past && past.usable >= MIN_PULL && past.leads >= TRUST_LEADS) {
    const y = Math.round((past.leads / past.usable) * 100) / 100;
    if (y > 0) return { key: row.key, label: row.label, yield: y, source: 'past', why: `${y1(y)} leads/company measured on ${past.lists} earlier ${past.lists === 1 ? 'list' : 'lists'} (${row.label})` };
  }
  return { key: row.key, label: row.label, yield: row.yield, source: 'table', why: `est. ${y1(row.yield)} leads/company (${row.label}; ${row.source === 'measured' ? row.note : `estimate: ${row.note}`})` };
}
/** The fallback estimate for a ladder that has none saved (older plans). */
const FALLBACK = (): YieldEstimate => expectedYield('');

// ---------- The math ----------
const fmt = (x: number) => Math.round(x).toLocaleString('en-US');
/** "0.9" (one decimal; "0.04" under 0.1). */
const y1 = (y: number) => (y >= 0.1 ? y.toFixed(1) : y.toFixed(2));
/** Up to the next 100 (float noise ignored: 3,000 ÷ 0.9 × 1.2 = 4,000, not 4,100). */
const up100 = (x: number) => Math.ceil(Math.round(x * 1000) / 1000 / 100) * 100;
/** Companies to pull for this many leads at this yield, with the safety margin. Pure. */
export const companiesFor = (leads: number, y: number) => (leads > 0 && y > 0 ? up100((leads / y) * SAFETY_MARGIN) : 0);
/** The yield the math uses now: measured; blended with the estimate under 20 verified leads; the estimate before any. Pure. */
export function yieldNow(m: { usable: number; leads: number }, est: number): { y: number; how: 'estimate' | 'measured' | 'blended'; measured: number | null } {
  if (!(m.usable > 0)) return { y: est, how: 'estimate', measured: null };
  const measured = m.leads / m.usable;
  if (m.leads >= TRUST_LEADS) return { y: measured, how: 'measured', measured };
  return { y: (m.leads + est * PRIOR_COMPANIES) / (m.usable + PRIOR_COMPANIES), how: 'blended', measured };
}

export type GoalType = 'max' | 'test';
/**
 * Campaign list goals (Alex, 2026-11-30, RULES.md "Campaign list goals"): 2,000+ final leads per campaign by default
 * (never the client's inbox capacity); a lead-maxing client (a flag per client, Twenty West) goes as big as the market
 * allows ('max'); a very targeted list (past interested leads, a narrow niche) may be smaller when the plan says why.
 * No hard "new industry test" minimum. 'test' = a set number of leads (the name is kept for stored ladders).
 */
export const goalTypeOf = (leadMax: boolean | undefined): GoalType => (leadMax ? 'max' : 'test');

export interface LadderGoal {
  type: GoalType;
  /** Leads to reach; null = as many as possible (a lead-maxing client: the market decides). */
  leads: number | null;
  /** Kept for ladders stored before 2026-11-30 (the inbox-capacity goal); always null now. */
  capacity: number | null;
  /** Where the number comes from, in a few words ("the default per campaign", the plan's own reason). */
  why: string;
  label: string;
  /** A top up (lookalikes of an audience that already worked): approval 1 covers the market, no 4,000-company card. */
  proven?: boolean;
}

/** The smallest goal a very targeted list may set (one expand pull). */
export const MIN_TARGETED = 100;
/** "Goal: as many as possible (lead-maxing client)" / "Goal: 2,000+ leads". Pure. */
export function goalLabel(type: GoalType, leads: number | null): string {
  if (type === 'max') return 'Goal: as many as possible (lead-maxing client)';
  return `Goal: ${fmt(leads ?? MIN_LEADS)}+ leads`;
}

/**
 * The plan's goal. `leadMax` = the client is lead-maxing (agents/campaignPlan.ts leadMaxClient); else the plan's
 * lead_goal with its goal_why (Atlas sets it from the industry and the TAM), 2,000+ when it gives no reason. A plan
 * from before 2026-11-30 (no goal_why) keeps 2,000+ at least; its top-off "10,000" (= the inboxes) is now 2,000+. Pure.
 */
export function ladderGoal(plan: { move?: Move | string; lead_goal?: number; goal_why?: string; lead_max?: boolean }, leadMax: boolean = plan.lead_max === true): LadderGoal {
  if (leadMax) return { type: 'max', leads: null, capacity: null, why: 'lead-maxing client: as many as the market gives', label: goalLabel('max', null) };
  const why = String(plan.goal_why ?? '').trim();
  const asked = Math.round(Number(plan.lead_goal) || 0);
  const leads = why ? (asked >= MIN_TARGETED ? asked : MIN_LEADS) : plan.move === 'top_off' ? MIN_LEADS : Math.max(MIN_LEADS, asked);
  return { type: 'test', leads, capacity: null, why: why || (leads === MIN_LEADS ? 'the default per campaign' : 'the size in the plan'), label: goalLabel('test', leads), ...(plan.move === 'top_off' ? { proven: true } : {}) };
}

/** One measured pull: its target, what it gave, and the yield. */
export interface RungResult { companies: number; usable: number; leads: number; yield: number | null; at: string }
/** The ladder as it is kept on the plan (campaign_plans.ladder). */
export interface LadderState {
  type: GoalType; goalLeads: number | null; capacity: number | null; tam: number | null; label: string;
  /** Where the goal comes from (2026-11-30); absent on older ladders. */
  why?: string;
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
  /** The last plain note ("Measured 0.9 leads/company on 1,000 companies → 900 leads; …"). */
  note?: string;
  /** The expected yield before any measurement (audience table or earlier lists). */
  est?: YieldEstimate;
  /** Companies the math says the goal needs now (may be past what the approvals cover). */
  planned?: number;
  /** The yield the last decision used, and how it was got. */
  yieldUsed?: number; yieldHow?: 'estimate' | 'measured' | 'blended';
  /** Low measured yield: what could raise it and what it costs (never switched on by itself). */
  lowYield?: string;
}

/** The first pull after the 100 sample, from the expected yield: companies = goal ÷ yield × 1.2, capped by the TAM. Pure. */
export function firstPull(goal: Pick<LadderGoal, 'type' | 'leads'>, est: YieldEstimate, tam: number | null | undefined): { companies: number; note: string } {
  const cap = Math.min(LADDER_MAX_COMPANIES, tam && tam > 0 ? Math.round(tam) : LADDER_MAX_COMPANIES);
  const clamp = (x: number) => Math.max(MIN_PULL, Math.min(x, cap));
  // As many as possible with no capacity number: the whole TAM when it is known; unknown TAM = size for the 2,000 minimum first, measure, then go on.
  if (goal.leads === null && tam && tam > 0) return { companies: clamp(cap), note: `Plan: as many as possible → the TAM (~${fmt(cap)} companies) in one pull` };
  const leads = goal.leads ?? MIN_LEADS;
  const want = companiesFor(leads, est.yield);
  const to = clamp(want);
  return { companies: to, note: `Plan: ${goal.leads === null ? 'as many as possible, TAM unknown, so first ' : ''}${fmt(leads)} leads ÷ ${est.why.replace(/ \(.*$/, '')} × ${SAFETY_MARGIN} = ${fmt(want)} companies${to < want ? ` (the TAM caps it at ${fmt(to)})` : ''}` };
}

/** The ladder a plan starts with at approval 1. Pure. */
export function startLadder(goal: LadderGoal, tam: number | null, est: YieldEstimate = FALLBACK()): LadderState {
  const cap = Math.min(LADDER_MAX_COMPANIES, tam && tam > 0 ? Math.round(tam) : LADDER_MAX_COMPANIES);
  // A proven audience (top up) or a lead-maxing client: approval 1 covers the market. A new market: up to 4,000 companies.
  const capped = goal.type === 'test' && !goal.proven;
  const approvedTo = capped ? TEST_APPROVED_COMPANIES : cap;
  const p = firstPull(goal, est, tam);
  // A test's first pull stays within what approval 1 covers; the measured yield decides the rest (a card past 4,000).
  const target = capped ? Math.min(p.companies, Math.max(MIN_PULL, approvedTo)) : p.companies;
  const note = target < p.companies ? `${p.note}; pulling ${fmt(target)} first (your plan approval covers ${fmt(approvedTo)}), then measuring` : p.note;
  return { type: goal.type, goalLeads: goal.leads, capacity: goal.capacity, why: goal.why, tam: tam && tam > 0 ? Math.round(tam) : null, label: goal.label, target, rungs: [], approvedTo,
    est, planned: p.companies, yieldUsed: est.yield, yieldHow: 'estimate', note };
}

export interface LadderNow {
  /** The expansion target the last pull ran with (usable companies). */
  target: number;
  /** Usable (Tier 1 + Tier 2) companies in the list now. */
  usable: number;
  /** Verified final leads (Final Direct + Final Generic) now. */
  leads: number;
  /** The last expand stopped because DiscoLike had no more matches: the similarity search AND the
   *  filter search (2026-11-30). A similarity search that ran out alone is never "exhausted". */
  exhausted: boolean;
  /** Companies pulled into the list so far, and how many match the filters (free count), for the wording. */
  pulled?: number | null;
  matching?: number | null;
}
/** What is already switched on for the list (for the low-yield note). */
export interface LadderOpts { leadMagicOn?: boolean; relevance?: string }
export type LadderStep =
  | { action: 'done'; reason: 'goal' | 'tam' | 'top'; note: string; flag?: string; lowYield?: string; y?: number; how?: string }
  | { action: 'expand'; to: number; note: string; flag?: string; lowYield?: string; y: number; how: string; basis: string; planned: number }
  | { action: 'ask'; to: number; note: string; flag?: string; lowYield?: string; y: number; how: string; basis: string; planned: number };

/** The low-yield note: what could raise it and what each costs. Nothing is switched on here. Pure. */
export function lowYieldNote(y: number, opts: LadderOpts = {}): string {
  const ways = [
    opts.leadMagicOn ? null : 'tick "Use LeadMagic Fallback" on the Lead List (Verify then looks up an email for each direct contact MillionVerifier could not pass; LeadMagic credits, 1 per email found, inside the engine\'s LeadMagic caps)',
    String(opts.relevance ?? '').toLowerCase() === 'max_coverage' ? null : 'set "relevance": "max_coverage" in Contact Filters JSON (the Contacts Run returns more people per company, a looser fit; DiscoLike bills per contact record, ~$0.002 each on the 2026-11-23 test run)',
  ].filter(Boolean);
  if (!ways.length) return `Yield is low (${y1(y)} leads/company) and LeadMagic + max_coverage are already on: a wider people description (Contact Persona DNA) is what is left.`;
  return `Yield is low (${y1(y)} leads/company). It could go up if you ${ways.join('; or ')}. Neither is switched on by itself.`;
}

/**
 * After a pull's contacts + verify: stop (goal met / market used up), pull the shortfall in one go
 * (one press of Expand Companies with the new target; only new companies are searched), or ask Alex
 * first (the target is past what his approvals cover). Pure.
 */
export function nextRung(s: Pick<LadderState, 'type' | 'goalLeads' | 'tam' | 'approvedTo'> & Partial<LadderState>, now: LadderNow, opts: LadderOpts = {}): LadderStep {
  const est = s.est ?? FALLBACK();
  const goal = s.goalLeads;
  const yn = yieldNow(now, est.yield);
  const on = `${fmt(now.usable)} ${now.usable === 1 ? 'company' : 'companies'}`;
  const head = yn.measured === null ? `${fmt(now.target)} pulled: no usable companies → ${fmt(now.leads)} leads`
    : `Measured ${y1(yn.measured)} leads/company on ${on} → ${fmt(now.leads)} leads`;
  const lowYield = yn.how === 'measured' && yn.measured !== null && yn.measured < LOW_YIELD ? lowYieldNote(yn.measured, opts) : undefined;
  const short = (why: string) => (now.leads < (goal ?? MIN_LEADS) ? `${why}: ${fmt(now.leads)} leads, short of ${goal ? `the ${fmt(goal)} goal` : `the ${fmt(MIN_LEADS)} minimum`}` : undefined);
  if (goal !== null && now.leads >= goal) return { action: 'done', reason: 'goal', note: `${head}; goal ${fmt(goal)} reached`, lowYield, y: yn.y, how: yn.how };
  const cap = Math.min(LADDER_MAX_COMPANIES, s.tam && s.tam > 0 ? s.tam : LADDER_MAX_COMPANIES);
  if (now.exhausted || now.target >= cap) {
    const numbers = now.pulled ? `: ${fmt(now.pulled)} companies pulled${now.matching ? ` of ~${fmt(now.matching)} matching the filters` : ''}` : '';
    const why = now.exhausted ? `DiscoLike has no more companies matching the filters (market used up${numbers})` : `the TAM is ~${fmt(cap)} companies`;
    return { action: 'done', reason: 'tam', note: `${head}; ${why}, so the list ends here`, flag: short(`The market can't supply more`), lowYield, y: yn.y, how: yn.how };
  }
  const base = Math.max(now.usable, now.target);
  const yTxt = `${String(Math.round(yn.y * 100) / 100)}${yn.how === 'blended' ? ` (blended with the ${y1(est.yield)} estimate: under ${TRUST_LEADS} verified leads)` : ''}`;
  let want: number; let math: string;
  if (goal === null || !(yn.y > 0)) { want = cap; math = 'as many as possible → the rest of the TAM'; }
  else {
    const need = goal - now.leads;
    want = up100(base + (need / yn.y) * SAFETY_MARGIN);
    const extra = want - base;
    math = `short ${fmt(need)}: ${fmt(need)} ÷ ${yTxt} × ${SAFETY_MARGIN} = ${fmt(extra)} more companies`;
  }
  const to = Math.min(want, cap);
  let flag: string | undefined;
  if (goal !== null && want > cap) flag = `Projected ~${fmt(now.leads + yn.y * (cap - base))} leads at ${fmt(cap)} companies (the TAM) still misses the ${fmt(goal)} goal: going to what's available`;
  const note = `${head}; ${math} → going to ${fmt(to)}${flag ? ` (the TAM caps it)` : ''}`;
  const basis = `yield ${y1(yn.y)}/company ${yn.how === 'blended' ? `blended (only ${fmt(now.leads)} verified leads on ${on})` : `measured on ${on}`}`;
  const step = { to, note, flag, lowYield, y: yn.y, how: yn.how, basis, planned: want };
  return to > s.approvedTo ? { action: 'ask', ...step } : { action: 'expand', ...step };
}

/** What HQ shows of the ladder (lead list page, plan card). */
export interface LadderView {
  goal: string; type: GoalType; goalLeads: number | null; capacity: number | null; tam: number | null;
  /** The current target (usable companies), its pull number, and every pull's target so far. */
  rung: number; rungNo: number; rungsPlanned: number[];
  companies: number; usable: number; leads: number; yieldPerCompany: number | null;
  /** Companies the math says the goal needs; the yield it used and how ("estimate" / "measured" / "blended"); the estimate's reason. */
  planned: number | null; yieldUsed: number | null; yieldHow: string; estimate: string;
  lowYield: string;
  rungs: RungResult[]; note: string; flag: string; ended: string; asked: number | null; status: string;
}
/** The ladder for HQ. Without a saved ladder (before approval 1) it shows the plan's goal and the planned first pull. Pure. */
export function ladderView(state: LadderState | null, plan: { move?: string; lead_goal?: number; goal_why?: string; lead_max?: boolean; targeting?: string; icp?: string; campaign_name?: string } | null, now: { companies: number; usable: number; leads: number }): LadderView | null {
  if (!state && !plan) return null;
  const s = state ?? startLadder(ladderGoal(plan ?? {}), null, expectedYield(planAudienceText(plan)));
  const pulls = [...new Set([...s.rungs.map((g) => g.companies), s.target])].sort((a, b) => a - b);
  const rungNo = Math.max(1, pulls.indexOf(s.target) + 1);
  const status = s.ended === 'goal' ? 'Goal reached' : s.ended === 'tam' ? 'Ended: market used up' : s.ended === 'top' ? 'Ended: top of the ladder' : s.ended === 'declined' ? 'Ended: you kept this size'
    : s.asked ? `Waiting for your OK to expand to ${fmt(s.asked)}` : state ? `Pulling ${fmt(s.target)} companies` : 'Starts after approval 1';
  return {
    goal: s.label, type: s.type, goalLeads: s.goalLeads, capacity: s.capacity, tam: s.tam, rung: s.target, rungNo, rungsPlanned: pulls,
    companies: now.companies, usable: now.usable, leads: now.leads, yieldPerCompany: now.usable ? Math.round((now.leads / now.usable) * 100) / 100 : null,
    planned: s.planned ?? null, yieldUsed: s.yieldUsed != null ? Math.round(s.yieldUsed * 100) / 100 : null, yieldHow: s.yieldHow ?? '', estimate: s.est?.why ?? '', lowYield: s.lowYield ?? '',
    rungs: s.rungs, note: s.note ?? '', flag: s.flag ?? '', ended: s.ended ?? '', asked: s.asked ?? null, status,
  };
}
