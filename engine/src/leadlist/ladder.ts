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
/** The floor for a test list (Alex 2026-12-04: "I would love at least 2,000 leads"): the goal is at least this whenever the
 *  market has it; a smaller market caps it. Also the goal when neither the inboxes nor the market are known. */
export const MIN_LEADS = 2_000;
/** A test campaign goes past this many companies only with Alex's OK (a Decision card). 4,000 → 8,000 (Alex 2026-12-04: "more leads than not enough"). */
export const TEST_APPROVED_COMPANIES = 8_000;
/** Companies needed = leads ÷ yield × this (not every company the math counts on delivers). 1.2 → 1.5 (Alex 2026-12-04:
 *  assume a lower yield than the estimate; Private-Pay Medical measured 0.43 at the ladder and ended at 0.27 final). */
export const SAFETY_MARGIN = 1.5;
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
 * Campaign list goals (Alex, 2026-11-30, corrected the same evening; RULES.md "Campaign list goals"): NO fixed number.
 * The ideal is enough leads for 2 weeks of this client's sending (twoWeekLeads), split per campaign; when the market is
 * smaller, the goal is what the market has, with a one-line note. Two weeks is the ideal, never a minimum: a plan under
 * it is never blocked or flagged. A lead-maxing client (Twenty West) goes as big as the market allows ('max'), but only
 * on its proven, defined offer: a NEW offer is never maxed. 'test' = a set number of leads (name kept for stored ladders).
 */
export const goalTypeOf = (leadMax: boolean | undefined): GoalType => (leadMax ? 'max' : 'test');

/** The client's sending, for the 2-week math (engine-filled on the plan as plan.sizing; agents/planFacts.ts sendCapacity). */
export interface SendCapacity {
  /** Campaigns that share the inboxes, this one included. */
  campaigns: number;
  /** The client's sending inboxes (connected, not resting). */
  inboxes: number;
  /** Cold emails a day per inbox (their daily limits; 15 when none is set). */
  perDay: number;
  /** Emails in the sequence (3 until the copy is written). */
  steps: number;
  /** Where the inboxes were read: "email accounts" (the client records) or "EmailBison sender inboxes". */
  source?: string;
  // ---- Alex 2026-12-02 (RULES.md "List goal = THIS campaign's inbox share, business days only") ----
  /** Inboxes for THIS campaign (Atlas's call, else an even split); absent on sizing saved before 2026-12-02. */
  share?: number;
  /** How the share was set, in plain words ("Atlas: most inboxes stay on the agency campaigns; this test gets 75"). */
  shareWhy?: string;
  /** Sending days in the 2 weeks: 10 business days, 14 when the campaign sends on weekends. */
  days?: number;
  /** The campaign sends on Saturday / Sunday (its Run on Saturday / Run on Sunday). */
  weekends?: boolean;
  /** The client's other campaigns still sending (Active, under 60% sent) and their names (for Atlas's inbox call). */
  running?: number; runningNames?: string[];
}
/** Sending days in 2 weeks (Alex 2026-12-02: "don't count weekends"): 10 business days; 14 when the campaign sends on weekends. */
export const BUSINESS_DAYS = 10;
export const WEEKEND_DAYS = 14;
/** @deprecated The 14-calendar-day math (before 2026-12-02). Kept for imports; the math uses sendDays(). */
export const TWO_WEEK_DAYS = BUSINESS_DAYS;
/** The sending days for a sizing: its own, else 14 with weekends, else 10 business days. Pure. */
export const sendDays = (c: Pick<SendCapacity, 'days' | 'weekends'> | null | undefined) => (c?.days && c.days > 0 ? c.days : c?.weekends ? WEEKEND_DAYS : BUSINESS_DAYS);
/**
 * Inboxes for THIS campaign: Atlas's number (agents/planFacts.ts inboxShare). Sizing saved before 2026-12-02 has no
 * share: an even split across the campaigns it counted, never all the client's inboxes for a second campaign. Pure.
 */
export function campaignInboxes(c: SendCapacity): { n: number; why: string } {
  if (c.share != null && c.share > 0) return { n: Math.min(c.share, c.inboxes), why: c.shareWhy ?? '' };
  const k = Math.max(1, c.campaigns || 1);
  if (k === 1) return { n: c.inboxes, why: `the client's only running campaign: all ${fmt(c.inboxes)} inboxes` };
  return { n: Math.max(1, Math.floor(c.inboxes / k)), why: `an even split: ${fmt(c.inboxes)} inboxes ÷ ${k} campaigns` };
}
/** Up to the next 50 (3,750 stays 3,750). */
const up50 = (x: number) => Math.ceil(Math.round(x * 1000) / 1000 / 50) * 50;
/** Leads for THIS campaign so its list lasts 2 weeks: its inboxes x per day x 10 business days (14 with weekends) / steps (up to the next 50); null = unknown. Pure. */
export function twoWeekLeads(c: SendCapacity | null | undefined): number | null {
  if (!c || !(c.inboxes > 0) || !(c.perDay > 0)) return null;
  const n = campaignInboxes(c).n;
  return n > 0 ? up50((n * c.perDay * sendDays(c)) / Math.max(1, c.steps || 3)) : null;
}
/** The 2-week math in plain words: "75 inboxes for this campaign x 15/day x 10 business days ÷ 3 steps". Pure. */
export function sendingMath(c: SendCapacity): string {
  const d = sendDays(c);
  return `${fmt(campaignInboxes(c).n)} inboxes for this campaign x ${c.perDay}/day x ${d} ${d === WEEKEND_DAYS ? 'days (sends on weekends)' : 'business days'} ÷ ${Math.max(1, c.steps || 3)} steps`;
}
/** The math with Atlas's reason for the inboxes: "… ÷ 3 steps (Atlas: …)". Pure. */
export function sendingWhy(c: SendCapacity): string {
  const why = campaignInboxes(c).why;
  return `${sendingMath(c)}${why ? ` (${why})` : ''}`;
}

/** Alex's industry guide (RULES.md "Campaign list goals"): the market prior in leads when the TAM is not known. */
export interface MarketPrior { key: string; label: string; low: number; high: number }
const PRIORS: (MarketPrior & { match: RegExp })[] = [
  { key: 'vocational', label: 'vocational schools', low: 2_000, high: 3_000, match: /\b(vocational|career (?:schools?|colleges?)|trade schools?|technical schools?|cosmetology schools?|beauty schools?)\b/i },
  { key: 'med_spa', label: 'med spas', low: 3_000, high: 5_000, match: /\b(med ?spas?|medical spas?|aesthetics? clinics?)\b/i },
  { key: 'roofing', label: 'roofers', low: 20_000, high: 20_000, match: /\broof(?:er|ers|ing)\b/i },
  { key: 'hvac', label: 'HVAC', low: 20_000, high: 20_000, match: /\bhvac\b|\bheating (?:and|&) (?:air|cooling)\b/i },
  { key: 'agency', label: 'agencies', low: 30_000, high: 30_000, match: /\bagenc(?:y|ies)\b/i },
  { key: 'home_services', label: 'home services', low: 20_000, high: 80_000, match: /\b(home services?|plumb\w*|landscap\w*|electricians?|pest control|cleaning (?:services?|companies)|remodel\w*)\b/i },
];
/** The industry guide's row for a plan's words (roofers / HVAC before broad home services); null = not in the guide. Pure. */
export function marketPrior(text: string): MarketPrior | null {
  const row = PRIORS.find((r) => r.match.test(String(text ?? '')));
  return row ? { key: row.key, label: row.label, low: row.low, high: row.high } : null;
}
const kx = (x: number) => (x >= 1000 ? `${Math.round(x / 100) / 10}K` : fmt(x));
/** The guide's range in words: "vocational schools: a 2K-3K market". Pure. */
export const priorText = (p: MarketPrior) => `${p.label}: a ${p.low === p.high ? `~${kx(p.high)}` : `${kx(p.low)}-${kx(p.high)}`} market`;

export interface LadderGoal {
  type: GoalType;
  /** Leads to reach; null = as many as possible (a lead-maxing client: the market decides). */
  leads: number | null;
  /** Kept for ladders stored before 2026-11-30 (the inbox-capacity goal); always null now. */
  capacity: number | null;
  /** Where the number comes from, in a few words ("enough for 2 weeks across 5 campaigns", "what this market has"). */
  why: string;
  label: string;
  /** A top up (lookalikes of an audience that already worked): approval 1 covers the market, no 4,000-company card. */
  proven?: boolean;
  /** two_week = the 2-week math; market = what the market has (smaller, or the inboxes are UNKNOWN); plan = a timing campaign's own size or the 2,000 last resort; max = lead-maxing. */
  source?: 'two_week' | 'market' | 'plan' | 'max';
}

/** The smallest goal a very targeted list may set (one expand pull). */
export const MIN_TARGETED = 100;
/** "Goal: as many as possible (lead-maxing client)" / "Goal: 1,400 leads". Pure. */
export function goalLabel(type: GoalType, leads: number | null): string {
  if (type === 'max') return 'Goal: as many as possible (lead-maxing client)';
  return `Goal: ${fmt(leads ?? MIN_LEADS)} leads`;
}
/** A NEW offer is never maxed (Alex, 2026-11-30): only a top up or a new vertical on the client's proven offer. */
export const provenOffer = (move?: string) => move === 'top_off' || move === 'new_vertical';

/** What the market can give: Check TAM's count x the expected yield, else the industry guide. */
export interface GoalMarket { tam?: number | null; yield?: number | null; text?: string }
/**
 * The plan's goal (Alex, 2026-11-30, corrected): aim for 2 weeks of sending (plan.sizing); when the market is smaller
 * (TAM x yield, else the plan's own targeted size with its reason, else Alex's industry guide) the goal is what the market
 * has, with a one-line note. Never a fixed 2,000: MIN_LEADS is only the last resort when neither the inboxes nor the
 * market are known (it says so). `leadMax` = the client is lead-maxing and only counts on a proven offer. Pure.
 */
export function ladderGoal(plan: { move?: Move | string; lead_goal?: number; goal_why?: string; lead_max?: boolean; sizing?: SendCapacity | null; timing?: string; targeting?: string; icp?: string; campaign_name?: string },
  leadMax: boolean = plan.lead_max === true, m: GoalMarket = {}): LadderGoal {
  const proven = plan.move === 'top_off' ? { proven: true } : {};
  if (leadMax && provenOffer(plan.move)) return { type: 'max', leads: null, capacity: null, why: 'lead-maxing client: as many as the market gives', label: goalLabel('max', null), source: 'max', ...proven };
  const two = twoWeekLeads(plan.sizing);
  const asked = Math.round(Number(plan.lead_goal) || 0);
  // A deliberate small, timing-driven campaign (rare: Black Friday / Cyber Monday, spring apparel): its own size, said so.
  const timing = String(plan.timing ?? '').trim();
  if (timing && asked >= MIN_TARGETED) return { type: 'test', leads: asked, capacity: null, why: `a timing campaign (${timing}): small on purpose`, label: goalLabel('test', asked), source: 'plan', ...proven };
  const why = String(plan.goal_why ?? '').trim();
  const prior = marketPrior(m.text ?? planAudienceText(plan));
  // What the market has: Check TAM's count x the (measured) yield; else the plan's own number ONLY with its reason
  // (goal_why: a small or very targeted market); else Alex's industry guide. The planner's lead_goal without a goal_why is
  // never used (Alex 2026-12-02, RULES.md: "a list goal never comes from a guessed number"; MJJ's card said "goal 10,000
  // = the plan's size (inboxes UNKNOWN)" against a market of ~4,043).
  const measured = m.tam && m.tam > 0 && m.yield && m.yield > 0 ? { leads: up100(m.tam * m.yield), note: `~${fmt(m.tam)} companies x ${y1(m.yield)} leads each` } : null;
  const targeted = why && asked >= MIN_TARGETED ? { leads: asked, note: why } : null;
  // The smallest real estimate is the market: a targeted list with its reason is smaller than the filters' count on purpose.
  const smallest = <X extends { leads: number }>(xs: (X | null)[]) => xs.filter((x): x is X => !!x).sort((a, b) => a.leads - b.leads)[0] ?? null;
  const market = smallest([measured, targeted]) ?? (prior ? { leads: prior.high, note: priorText(prior) } : null);
  const c = plan.sizing;
  // The math in plain numbers (Alex 2026-12-02: "just do the math"; then "THIS campaign's inboxes, business days only"):
  // inboxes for this campaign x daily sends x 10 business days (14 with weekends) ÷ steps, and the rule that set the inboxes.
  const across = c ? sendingWhy(c) : '';
  const newOffer = leadMax ? ' (new offer: not maxed)' : '';
  // The ideal (2 weeks of sending). Inboxes UNKNOWN = the market estimate (TAM x yield, or the plan's targeted size with
  // its reason); only when neither is known, 2,000, said so. The market caps it (the industry guide never sets a bigger goal).
  const known = smallest([measured, targeted]);
  const base = two !== null ? { leads: two, src: 'two_week' as const, why: across }
    : known === targeted && targeted ? { leads: targeted.leads, src: 'plan' as const, why: `the plan's targeted size (${targeted.note}); the client's sending inboxes could not be read` }
      : known ? { leads: known.leads, src: 'market' as const, why: `what this market has (${known.note}); the client's sending inboxes could not be read, so the market is the goal` }
      : { leads: MIN_LEADS, src: 'plan' as const, why: `inboxes UNKNOWN, ${fmt(MIN_LEADS)} until they are read` };
  let leads = base.leads; let src: LadderGoal['source'] = base.src; let w = base.why;
  const less = two !== null ? `, less than 2 weeks of this campaign's sending (${fmt(two)})` : '';
  // The 2,000 floor (Alex 2026-12-04): a test list aims for at least 2,000 leads; the market (when known) caps it below.
  if (leads < MIN_LEADS) { leads = MIN_LEADS; src = 'plan'; w = `${fmt(MIN_LEADS)} leads minimum for a test list (2 weeks of sending is ${base.src === 'two_week' ? fmt(base.leads) : 'less'})`; }
  if (market && market.leads < leads) {
    leads = market.leads;
    if (market === targeted) { src = 'plan'; w = `the plan's targeted size (${market.note})${less}`; } else { src = 'market'; w = `what this market has (${market.note})${less}`; }
  }
  w += newOffer;
  return { type: 'test', leads, capacity: null, why: w.replace(/\s+/g, ' ').trim(), label: goalLabel('test', leads), source: src, ...proven };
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
export function ladderView(state: LadderState | null, plan: { move?: string; lead_goal?: number; goal_why?: string; lead_max?: boolean; sizing?: SendCapacity | null; targeting?: string; icp?: string; campaign_name?: string } | null, now: { companies: number; usable: number; leads: number }): LadderView | null {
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
