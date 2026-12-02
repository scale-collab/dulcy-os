// Requirements are filters (Alex, 2026-12-02: "requirements should always be filters").
//   Human Marketing's plan 9 brief was "US Shopify DTC Brands, $5M-$30M Rev, 1,000+ Reviews, Active Meta Ads", yet its
//   list was built without filtering on Shopify, the Meta pixel or reviews: approval 2 only "checked" them afterwards.
// Now:
//   1. A plan's HARD requirements come from the plan itself (Atlas's planner writes `requirements`, each tagged
//      filterable or not). Older plans with no such field: the brief / Alex's changes / the targeting sentence are read,
//      and a word that is negated, an exclusion or an example ("not Shopify", "e.g. Shopify") never counts.
//   2. A requirement DiscoLike can filter (a technology in its tech_stack: Shopify, Meta pixel, Google Ads tag, TikTok
//      pixel) goes INTO the company search: tech_stack "+<vendor domain>" (the "+" makes it required; plain values are
//      ANY-OF. Checked live with the free count 2026-12-02, US: shopify.com 1,100,596; facebook.com 3,207,609; both plain
//      4,162,344 (either); "+shopify.com,+facebook.com" 145,863 (both)). Check TAM then counts with it.
//   3. A requirement DiscoLike cannot filter ("1,000+ reviews") is checked per company with DiscoGen (company scope,
//      the company's own site and store pages) BEFORE contacts are searched (stages/requirementsCheck.ts). A clear fail
//      is cut; a company that can't be verified is kept and marked; nothing is ever invented.
//   4. The cards show only real requirements: "Required (filter)" / "Checked: X of Y companies match" / "Can't check: why".
//   5. Balance (Alex, 2026-12-02, same day: "every extra requirement shrinks the list"): only what the brief names as a
//      HARD requirement becomes a filter or a cut (Shopify on "US Shopify DTC Brands"). Softer signals (Meta pixel /
//      active Meta ads, 1,000+ reviews) are checked and only COUNTED: every company is kept (nothing ranked, nothing
//      cut) and the card shows "Meta pixel: 1,240 of 7,033 companies". A word that is only mentioned (Scroll Stop
//      Sports' "Shopify") is nothing.
// Pure functions here; the stage does the calls.
import { TECH_SIGNALS, REVIEWS, type SignalResult } from './signals.js';

export type RequirementKind = 'tech' | 'reviews' | 'other';
export interface Requirement {
  key: string;
  /** What the card calls it ("Shopify", "1,000+ reviews"). */
  label: string;
  kind: RequirementKind;
  /** DiscoLike can filter it (a tech_stack vendor domain exists). */
  filterable: boolean;
  /** Hard = the brief names it as what the company must be (filter + cut). Soft = checked and preferred, cut only
   *  when the list stays at or above its goal. */
  hard: boolean;
  /** Vendor domains for a tech requirement (the first is the one the filter uses). */
  domains: string[];
  /** Reviews: the least number required (1,000 for "1,000+ reviews"); null = not a number. */
  min?: number | null;
  /** The requirement as written (sent to DiscoGen for a per-company check). */
  text: string;
}
/** What the planner writes (Plan.requirements). */
export interface PlanRequirementIn { text: string; filterable?: boolean; hard?: boolean }

/** The platform a company runs on, named as what the company IS ("Shopify brands", "on Shopify"): a hard requirement. */
const PLATFORM_TYPE = /\bshopify\s+(?:plus\s+)?(?:dtc\s+|d2c\s+|e-?commerce\s+)?(?:brands?|stores?|merchants?|sellers?|shops?|companies|retailers?|sites?)\b|\b(?:on|using|uses|use|built on|runs? on|powered by|hosted on)\s+shopify\b/i;
/** Words in the same clause that make a softer signal hard ("must have 1,000+ reviews", "only brands with active Meta ads"). */
const MUST = /\b(?:must|only|required?|requires|need(?:s|ed)? to|has to|have to|hard requirement)\b/i;

/** Words just before a match that make it NOT a requirement: negation, exclusion, example, comparison. */
const NOT_REQUIRED = /\b(?:not|no|non|never|without|exclud\w*|except|avoid\w*|other than|rather than|instead of|unlike|e\.?\s?g\.?|eg|i\.?e\.?|such as|like|for example|for instance|examples?|vs\.?|versus|compared (?:to|with)|whether|or not|don'?t|doesn'?t|isn'?t|aren'?t|no need)\b[^.;:\n]*$|\bnon-\s*$/i;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'req';
const fmtN = (n: number) => n.toLocaleString('en-US');

/** One requirement phrase → a Requirement (a known technology, a review count, or "other"). Pure. */
export function requirementFrom(textIn: string, filterableHint?: boolean, hardHint?: boolean): Requirement | null {
  const text = String(textIn ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const tech = TECH_SIGNALS.find((x) => x.re.test(text));
  if (tech) return { key: tech.spec.key, label: tech.spec.label, kind: 'tech', filterable: true, hard: hardHint ?? defaultHard(tech.spec.key, text), domains: [...tech.spec.domains], text };
  const r = REVIEWS.exec(text);
  if (r) {
    const n = Number(r[1].replace(/[^\d.]/g, ''));
    const min = /hundreds/i.test(r[1]) ? 100 : /thousands/i.test(r[1]) ? 1000 : Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    const label = min ? `${fmtN(min)}+ reviews` : `${r[1].trim()} reviews`;
    return { key: 'reviews', label, kind: 'reviews', filterable: false, hard: hardHint ?? MUST.test(text), domains: [], min, text };
  }
  // The planner may call something filterable that DiscoLike has no filter for: never trusted (no vendor domain).
  void filterableHint;
  return { key: `other_${slug(text)}`, label: text.length > 60 ? `${text.slice(0, 57)}…` : text, kind: 'other', filterable: false, hard: hardHint ?? false, domains: [], text };
}
/** Hard by default: the platform named as the company type (Shopify brands); ad pixels and ad activity are soft unless "must"/"only". Pure. */
export function defaultHard(key: string, text: string): boolean {
  if (key === 'shopify') return PLATFORM_TYPE.test(text) || MUST.test(text);
  return MUST.test(text);
}

/**
 * Requirements named in free text (the fallback for plans written before the planner had a `requirements` field).
 * Only a technology or a review count counts, and only when it is not negated, excluded or an example in its own
 * clause ("not Shopify", "exclude Shopify stores", "e.g. Shopify"). Pure.
 */
export function requirementsFromText(text: string): Requirement[] {
  const t = String(text ?? '');
  const out: Requirement[] = [];
  // "e.g." / "i.e." are not sentence ends (their dots would hide the example cue).
  const clauseOf = (i: number) => t.slice(Math.max(0, i - 80), i).replace(/\b(e)\.\s?(g)\.?|\b(i)\.\s?(e)\.?/gi, '$1$2$3$4').split(/[.;:\n()]|,\s*(?=[A-Z$\d])/).at(-1) ?? '';
  const affirmed = (re: RegExp): { m: RegExpExecArray; clause: string } | null => {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (let m = g.exec(t); m; m = g.exec(t)) {
      const before = clauseOf(m.index);
      if (!NOT_REQUIRED.test(before)) return { m, clause: before };
      if (m[0].length === 0) g.lastIndex++;
    }
    return null;
  };
  for (const x of TECH_SIGNALS) {
    // A platform counts only when it is what the company IS ("Shopify brands"); a bare mention is nothing (Scroll Stop Sports).
    const a = affirmed(x.spec.key === 'shopify' ? PLATFORM_TYPE : x.re);
    if (!a) continue;
    out.push({ key: x.spec.key, label: x.spec.label, kind: 'tech', filterable: true, hard: x.spec.key === 'shopify' ? true : MUST.test(a.clause), domains: [...x.spec.domains], text: a.m[0] });
  }
  const r = affirmed(REVIEWS);
  if (r) { const q = requirementFrom(r.m[0], undefined, MUST.test(r.clause)); if (q) out.push(q); }
  return out;
}

/** Same key twice (two phrasings of one requirement): the first wins. Pure. */
const dedupe = (rs: Requirement[]) => rs.filter((r, i) => rs.findIndex((x) => x.key === r.key) === i);

/**
 * A plan's requirements: the planner's own list when the plan has the field (even empty: it looked and found none),
 * else the brief, Alex's changes and the targeting sentence (never the angles, the name or examples). Pure.
 */
export function planRequirements(r: { brief?: string | null; plan_feedback?: string | null; plan?: { requirements?: PlanRequirementIn[] | null; targeting?: string | null } | null }): Requirement[] {
  const own = r.plan?.requirements;
  if (Array.isArray(own)) return dedupe(own.map((x) => requirementFrom(x?.text ?? '', x?.filterable, typeof x?.hard === 'boolean' ? x.hard : undefined)).filter((x): x is Requirement => !!x));
  return dedupe(requirementsFromText([r.brief, r.plan_feedback, r.plan?.targeting].filter(Boolean).join('\n')));
}

const listOf = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
const bare = (v: string) => v.replace(/^\+/, '').toLowerCase();

/** The saved filters already REQUIRE this technology ("+shopify.com"; a single plain value counts too). Pure. */
export function filterRequires(filters: Record<string, unknown> | null | undefined, r: Pick<Requirement, 'domains'>): boolean {
  if (!filters || !r.domains.length) return false;
  const ts = listOf(filters.tech_stack);
  const req = ts.filter((x) => x.startsWith('+')).map(bare);
  // One plain value alone is required too (ANY-OF of one); several plain values are "any of", so not required.
  const plain = ts.filter((x) => !x.startsWith('+')).map(bare);
  const have = [...req, ...(plain.length === 1 ? plain : [])];
  return r.domains.some((d) => have.includes(d.toLowerCase()));
}

/**
 * The company filters with every filterable requirement in tech_stack as "+<vendor domain>" (required). Values already
 * there are kept; a requirement already required is not added twice. Returns the filters and the domains added. Pure.
 */
export function withRequirementFilters(filters: Record<string, unknown>, reqs: Requirement[]): { filters: Record<string, unknown>; added: string[] } {
  // Only a HARD requirement narrows the search (Alex 2026-12-02: every extra requirement shrinks the list).
  const tech = reqs.filter((r) => r.hard && r.filterable && r.kind === 'tech' && r.domains.length);
  if (!tech.length) return { filters, added: [] };
  const ts = listOf(filters.tech_stack);
  const added: string[] = [];
  for (const r of tech) {
    if (filterRequires({ tech_stack: ts }, r)) continue;
    // A plain value of the same vendor becomes the required one.
    const i = ts.findIndex((x) => r.domains.includes(bare(x)));
    const v = `+${r.domains[0]}`;
    if (i >= 0) ts[i] = v; else ts.push(v);
    added.push(r.domains[0]);
  }
  return { filters: added.length ? { ...filters, tech_stack: ts } : filters, added };
}

// ---------- Size and revenue: the plan's numbers ARE the filters (2026-12-02) ----------
// Scroll Stop's Consumer Tech (rec0NM3d8OAROLYGE) and Sports (recPWs75ovLTOw5mJ) plans said "$10M+ revenue, 11-200
// employees" but the saved filters were revenue_range "0,100000" and employee_range "1,500" (0.6 people found per
// company). Root cause, two bugs in Generate Filters:
//   1. the copied n8n plan code reads a revenue RANGE as "revenue/sales" + up to 25 non-digits + "N-M": in
//      "$10M+ revenue, 11-200 employees" that is the EMPLOYEE range, read as $11-$200, snapped to "0,100000" (under
//      $100K: DiscoLike's under-$1M bucket). The "$10M+" itself was never read (it only reads "revenue of $10M+").
//   2. the size step widened 11-200 one step each side to "1,500" (and the auto-tune can widen it or drop revenue).
// Now: revenue comes from the engine's own reading (the plan first, then the targeting sentence) and is never widened;
// a misread one is removed. Employees (Alex 2026-12-02): NO employee cap unless Alex's brief or changes ask for one
// (Atlas added "11-200" himself; a $10M+ company often has more than 200 people): a plan without one has no
// employee_range at all. DiscoLike's revenue_range is RAW DOLLARS "min,max" ("+" on the max = unbounded), checked with
// the free count 2026-12-02, US: "10000000,1000000000+" = 450,710 ($10M+); "0,100000" = 15,522,988 (under $1M and
// unknown: what Scroll Stop got). It filters by buckets (<1M, 1-10M, 10-100M, 100M-1B, >1B), so a floor snaps DOWN to
// a bucket ($15M / £15M → $10M) and the deep review / fit check enforces the rest.
export interface PlanSize {
  /** DiscoLike employee_range ("11,200", "50,"), only when Alex's brief or changes ask for one. */
  employees?: string;
  /** DiscoLike revenue_range in raw dollars, snapped to its buckets, e.g. "10000000,1000000000+". */
  revenue?: string;
  /** The words they came from, for the message ("$15M+ revenue", "11-200 employees"). */
  from: string[];
  /** A campaign plan is behind the list: no employee cap unless asked. */
  planDriven?: boolean;
}
/** DiscoLike's revenue buckets (raw dollars): a floor snaps down, a ceiling up. */
export const REVENUE_STOPS = [0, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000];
const money = (raw: string, unit?: string): number | null => {
  const v = Number(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(v)) return null;
  const u = String(unit ?? '').toLowerCase();
  return Math.round(v * (/^(?:b|bn|billion)$/.test(u) ? 1e9 : /^(?:m|mm|million)$/.test(u) ? 1e6 : /^(?:k|thousand)$/.test(u) ? 1e3 : 1));
};
const MONEY = String.raw`[$£€]\s?([\d][\d,.]*)\s*(k|m|mm|b|bn|million|billion|thousand)?`;
const REV_WORD = String.raw`(?:rev(?:enue)?s?|sales|arr|annual revenue|in revenue|turnover)\b`;
const floorStop = (v: number) => [...REVENUE_STOPS].reverse().find((s) => s <= v) ?? 0;
const ceilStop = (v: number) => REVENUE_STOPS.find((s) => s >= v);
/** "$5M-$30M Rev", "$10M+ revenue", "£15M+ turnover", "revenue of $10M+", "under $5M revenue" → raw-dollar range on DiscoLike's buckets. Pure. */
export function revenueRange(text: string): { range: string; from: string } | null {
  const t = String(text ?? '');
  const range = (lo: number, hi: number | null) => {
    const a = floorStop(lo);
    const c = hi === null ? undefined : ceilStop(hi);
    return `${a},${c === undefined || c >= 1_000_000_000 ? '1000000000+' : c}`;
  };
  // A range: "$5M-$30M Rev", "$5-30M revenue", "revenue between $5M and $30M" (a missing first unit takes the second's).
  for (const re of [new RegExp(String.raw`${MONEY}\s*(?:-|–|to)\s*${MONEY}\s*(?:in\s+)?${REV_WORD}`, 'i'), new RegExp(String.raw`${REV_WORD}\s*(?:of|between|from)?\s*${MONEY}\s*(?:-|–|to|and)\s*${MONEY}`, 'i')]) {
    const m = re.exec(t);
    if (!m) continue;
    const lo = money(m[1], m[2] ?? m[4]), hi = money(m[3], m[4]);
    if (lo !== null && hi !== null && hi > lo) return { range: range(lo, hi), from: m[0].trim() };
  }
  // A floor: "$10M+ revenue", "£15M+ turnover", "over $10M in revenue", "revenue of $10M+", "revenue over $10M".
  for (const re of [new RegExp(String.raw`${MONEY}\s*\+\s*(?:in\s+|of\s+)?${REV_WORD}`, 'i'), new RegExp(String.raw`(?:over|above|more than|at least|minimum(?: of)?)\s*${MONEY}\s*\+?\s*(?:in\s+|of\s+)?${REV_WORD}`, 'i'),
    new RegExp(String.raw`${REV_WORD}\s*(?:of\s+|:\s*)?(?:over\s+|above\s+|more than\s+|at least\s+)?${MONEY}\s*(?:\+|or more|and up|and above)`, 'i'), new RegExp(String.raw`${REV_WORD}\s*(?:over|above|more than|at least)\s*${MONEY}`, 'i')]) {
    const m = re.exec(t);
    if (!m) continue;
    const lo = money(m[1], m[2]);
    if (lo !== null && lo > 0) return { range: range(lo, null), from: m[0].trim() };
  }
  const ceil = new RegExp(String.raw`(?:under|below|less than|up to)\s*${MONEY}\s*(?:in\s+)?${REV_WORD}`, 'i').exec(t);
  if (ceil) { const hi = money(ceil[1], ceil[2]); if (hi) return { range: range(0, hi), from: ceil[0].trim() }; }
  return null;
}
/** "11-200 employees", "11–200 Empl", "50+ employees", "10 to 50 staff" → DiscoLike employee_range. Pure. */
export function employeeRange(text: string): { range: string; from: string } | null {
  const t = String(text ?? '');
  const EMP = String.raw`(?:employees?|empl\.?|staff|people|headcount|FTEs?)`;
  const r = new RegExp(String.raw`\b(\d[\d,]*)\s*(?:-|–|to)\s*(\d[\d,]*)\s*${EMP}`, 'i').exec(t);
  if (r) { const lo = Number(r[1].replace(/,/g, '')), hi = Number(r[2].replace(/,/g, '')); if (hi > lo && lo >= 1) return { range: `${lo},${hi}`, from: r[0].trim() }; }
  const up = new RegExp(String.raw`\b(\d[\d,]*)\s*\+\s*${EMP}|(?:over|more than|at least)\s*(\d[\d,]*)\s*${EMP}`, 'i').exec(t);
  if (up) { const lo = Number((up[1] ?? up[2]).replace(/,/g, '')); if (lo >= 1) return { range: `${lo},`, from: up[0].trim() }; }
  return null;
}
/**
 * The plan's size and revenue. Revenue: Alex's changes and brief first, then the targeting sentence, the ICP and the
 * campaign name. Employees: ONLY Alex's brief or changes (Alex 2026-12-02: never an employee cap he did not ask for). Pure.
 */
export function planSize(r: { brief?: string | null; plan_feedback?: string | null; plan?: { targeting?: string | null; icp?: string | null; campaign_name?: string | null } | null }): PlanSize {
  const alex = [r.plan_feedback, r.brief].map((x) => String(x ?? '')).filter(Boolean);
  const atlas = [r.plan?.targeting, r.plan?.icp, r.plan?.campaign_name].map((x) => String(x ?? '')).filter(Boolean);
  const out: PlanSize = { from: [], planDriven: true };
  for (const t of [...alex, ...atlas]) { const x = revenueRange(t); if (x) { out.revenue = x.range; out.from.push(x.from); break; } }
  for (const t of alex) { const x = employeeRange(t); if (x) { out.employees = x.range; out.from.push(x.from); break; } }
  return out;
}
/**
 * The filters with the plan's size and revenue exactly. Revenue: the plan's, else the one the engine reads in the
 * targeting `sentence`; a revenue band the copied n8n code read from anything else is removed (it misreads "revenue,
 * 11-200 employees" as $11-$200), except its e-commerce default ($1M-$100M). Employees: the brief's, else none on a
 * plan-driven list (no employee cap). Pure.
 */
export function withSizeFilters(filters: Record<string, unknown>, s: PlanSize, sentence = ''): { filters: Record<string, unknown>; changed: string[] } {
  const f = { ...filters };
  const changed: string[] = [];
  const rev = s.revenue ?? revenueRange(sentence)?.range;
  if (rev) { if (String(f.revenue_range ?? '') !== rev) { changed.push(`revenue_range ${String(f.revenue_range ?? 'none')} → ${rev}`); f.revenue_range = rev; } }
  else if (misreadRevenue(f.revenue_range, sentence)) { changed.push(`revenue_range ${String(f.revenue_range)} removed (an employee count read as revenue)`); delete f.revenue_range; }
  if (s.employees) { if (String(f.employee_range ?? '') !== s.employees) { changed.push(`employee_range ${String(f.employee_range ?? 'none')} → ${s.employees}`); f.employee_range = s.employees; } }
  else if (s.planDriven && f.employee_range !== undefined && f.employee_range !== null && f.employee_range !== '') { changed.push(`employee_range ${String(f.employee_range)} removed (no employee cap unless the brief asks)`); delete f.employee_range; }
  return { filters: f, changed };
}
/** The copied n8n code's misread: a revenue band ending under $1M while the sentence names an employee range ("0,100000"). Pure. */
export function misreadRevenue(v: unknown, sentence: string): boolean {
  const m = /^(\d+),(\d+)\+?$/.exec(String(v ?? '').trim());
  return !!m && Number(m[2]) < 1_000_000 && employeeRange(sentence) !== null && revenueRange(sentence) === null;
}
/** The filter keys the plan fixes (never widened or dropped by the size steps or the auto-tune). Pure. */
export const lockedKeys = (s: PlanSize): string[] => [...(s.employees || s.planDriven ? ['employee_range'] : []), ...(s.revenue ? ['revenue_range'] : [])];

/** The requirements that still need a per-company check: every non-tech one, and a tech one the filters don't require. Pure. */
export const toCheck = (reqs: Requirement[], filters: Record<string, unknown> | null | undefined) => reqs.filter((r) => r.kind !== 'tech' || !filterRequires(filters, r));

// ---------- The per-company check results ----------
export type Verdict = 'pass' | 'fail' | 'unknown';
export interface CheckCounts { pass: number; fail: number; unknown: number; cut: number }
export interface RequirementResult {
  key: string; label: string;
  /** Hard (filter / cut) or soft (counted only). Missing = hard. */
  hard?: boolean;
  /** filter = in the company filters (every company has it); checked = per company; pending = checked before contacts; cant_check = why. */
  status: 'filter' | 'checked' | 'pending' | 'cant_check';
  match?: number; of?: number; failed?: number; unknown?: number; cut?: number;
  why?: string;
}

/**
 * One requirement on the card. Hard: "Shopify: Required (filter)" / "Shopify: Required · Checked: X of Y companies match ·
 * F don't (cut)". Soft (counted only, Alex 2026-12-02): "Meta pixel: 1,240 of 7,033 companies". Else "X: Can't check: why". Pure.
 */
export function requirementLine(r: RequirementResult): string {
  const hard = r.hard !== false;
  if (r.status === 'filter') return `${r.label}: Required (filter)`;
  if (r.status === 'pending') return hard ? `${r.label}: Required; can't be filtered, so checked per company with DiscoGen before contacts`
    : `${r.label}: counted per company before contacts (not a filter; nobody is cut for it)`;
  if (r.status === 'cant_check') return `${r.label}: Can't check: ${r.why ?? 'UNKNOWN why'}`;
  if (!hard) return `${r.label}: ${fmtN(r.match ?? 0)} of ${fmtN(r.of ?? 0)} companies${r.unknown ? ` (${fmtN(r.unknown)} can't be verified)` : ''}`;
  const failed = r.failed ?? 0, cut = r.cut ?? 0;
  const parts = [`${r.label}: Required · Checked: ${fmtN(r.match ?? 0)} of ${fmtN(r.of ?? 0)} companies match`];
  if (failed) parts.push(cut >= failed ? `${fmtN(failed)} don't (cut)` : cut ? `${fmtN(failed)} don't (${fmtN(cut)} cut)` : `${fmtN(failed)} don't (not cut yet)`);
  if (r.unknown) parts.push(`${fmtN(r.unknown)} can't be verified (kept, marked)`);
  return parts.join(' · ');
}
/** One card line: "Requirements: A · B · C" ('' with no requirement). Pure. */
export function requirementsLine(rs: RequirementResult[] | null | undefined): string {
  return rs?.length ? `Requirements: ${rs.map(requirementLine).join(' · ')}` : '';
}

/**
 * The card's results for the plan's requirements. `filters` = the list's saved company filters; `checks` = per
 * requirement key, the per-company verdict counts (lead_requirement_checks); `tam` = Check TAM's signal results (a hard
 * technology not in the filters: its share of the market); `stage` = approval 1 (before the list is built) or 2. Pure.
 */
export function requirementResults(reqs: Requirement[], o: { filters?: Record<string, unknown> | null; checks?: Record<string, CheckCounts>; tam?: SignalResult[] | null; stage: 1 | 2; checkError?: string | null }): RequirementResult[] {
  return reqs.map((r): RequirementResult => {
    const base = { key: r.key, label: r.label, hard: r.hard };
    if (r.kind === 'tech' && filterRequires(o.filters, r)) return { ...base, status: 'filter' };
    const c = o.checks?.[r.key];
    if (c && c.pass + c.fail + c.unknown > 0) return { ...base, status: 'checked', match: c.pass, of: c.pass + c.fail + c.unknown, failed: c.fail, unknown: c.unknown, cut: c.cut };
    if (o.checkError) return { ...base, status: 'cant_check', why: o.checkError };
    if (r.kind === 'tech' && r.hard) {
      const t = o.tam?.find((x) => x.key === r.key);
      const share = t?.status === 'found' && t.of === 'market' ? `; ~${t.pct ?? 0}% of the matching market has it` : '';
      return { ...base, status: 'cant_check', why: o.stage === 1 ? `not in the company filters yet (Generate Filters again adds it)${share}` : `not in this list's filters and its companies were not checked yet (requirements-recheck)${share}` };
    }
    return o.stage === 1 ? { ...base, status: 'pending' } : { ...base, status: 'cant_check', why: 'not checked yet (the check runs before contacts; requirements-recheck for a list built earlier)' };
  });
}

// ---------- DiscoGen and DiscoLike answers → verdicts ----------
/** The DiscoGen request (company scope) for one requirement on these domains. Pure. */
export function discoGenRequest(r: Requirement, domains: string[], seed: Record<string, Record<string, unknown>> = {}) {
  const what = r.kind === 'reviews'
    ? `The brand must have ${r.min ? `${fmtN(r.min)} or more` : r.label.replace(/ reviews$/, '')} customer reviews. Count the reviews the company's OWN website and store show (product pages, the reviews page, review widgets such as Yotpo, Judge.me, Okendo, Stamped, Loox, Trustpilot badges on the site): the store-wide total when shown, else the largest single product's count.`
    : `Requirement: ${r.text}. Check it on the company's own website and store pages.`;
  const query = `${what}
Return one JSON object per domain: {"MEETS": "yes" | "no" | "unknown", "VALUE": "<what you found, e.g. the review count as a number>", "SOURCE": "<the URL you read>"}.
"yes" only when the site shows it is met; "no" only when the site clearly shows it is not met; "unknown" when it cannot be verified from the site. Never guess and never invent a number, a URL or a fact.
This is company-level research. Return one JSON object per domain containing every required output key and no commentary. Use supplied company context first and web research only when needed.`;
  return { query, domains, context_mode: 'website', web_search: true, search_context_size: 'high', previous_discogen_data: Object.fromEntries(domains.filter((d) => seed[d]).map((d) => [d, seed[d]])) };
}

const clean = (v: unknown) => String(v ?? '').trim();
const normDomain = (v: unknown) => clean(v).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/:?#]/)[0];
function asObject(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string') {
    const t = v.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    try { const x = JSON.parse(t); return x && typeof x === 'object' && !Array.isArray(x) ? x : null; } catch { return null; }
  }
  return null;
}
const pick = (o: Record<string, unknown>, ...keys: string[]) => {
  for (const [k, v] of Object.entries(o)) if (keys.includes(k.toLowerCase())) return v;
  return undefined;
};
/** The first whole number in a value ("1,284 reviews" → 1284); null = none. Pure. */
export function countIn(v: unknown): number | null {
  const m = /(\d[\d,.]*)\s*([kK])?\b/.exec(clean(v));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(m[2] ? n * 1000 : n);
}

export interface CheckRow { domain: string; verdict: Verdict; value: string; source: string }
/**
 * DiscoGen's completed answers → one verdict per domain asked. A review count wins over the model's yes/no (1,000+ needs
 * a number of 1,000 or more); no clear answer = unknown (kept, never invented). Pure.
 */
export function discoGenVerdicts(r: Requirement, domains: string[], answer: any): CheckRow[] {
  const raw = answer?.results ?? answer?.data?.results ?? answer?.output ?? answer?.data?.output ?? answer?.result ?? {};
  const byDomain = new Map<string, Record<string, unknown>>();
  const add = (d: string, v: unknown) => { const o = asObject(v); if (o && d) byDomain.set(normDomain(d), o); };
  if (Array.isArray(raw)) for (const x of raw) { const o = asObject(x) ?? {}; add(clean(o.domain ?? o.entity ?? o.key), o.result ?? o.output ?? o); }
  else if (raw && typeof raw === 'object') for (const [d, v] of Object.entries(raw)) add(d, v);
  return domains.map((domain) => {
    const o = byDomain.get(normDomain(domain));
    if (!o) return { domain, verdict: 'unknown', value: '', source: '' };
    const meets = clean(pick(o, 'meets', 'match', 'verdict', 'result')).toLowerCase();
    const value = clean(pick(o, 'value', 'review_count', 'reviews', 'count')).slice(0, 200);
    const source = clean(pick(o, 'source', 'url', 'source_url')).slice(0, 300);
    let verdict: Verdict = /^(?:yes|true|pass|met)\b/.test(meets) ? 'pass' : /^(?:no|false|fail|not met)\b/.test(meets) ? 'fail' : 'unknown';
    if (r.kind === 'reviews' && r.min) {
      const n = countIn(value);
      if (n !== null && verdict !== 'unknown') verdict = n >= r.min ? 'pass' : 'fail';
      else if (n !== null && meets === '' ) verdict = n >= r.min ? 'pass' : 'fail';
      if (verdict === 'pass' && n === null) verdict = 'unknown'; // "yes" with no number is not proof of 1,000+
    }
    return { domain, verdict, value, source };
  });
}

/**
 * DiscoLike's vendor data (append, dataset vendors) → one verdict per domain for a technology: the vendor domain in its
 * list = pass; a vendor list without it = fail (the same data DiscoLike's tech_stack filter uses); no vendor data = unknown. Pure.
 */
export function vendorVerdicts(r: Requirement, domains: string[], rows: any[]): CheckRow[] {
  const by = new Map<string, string[]>();
  for (const x of Array.isArray(rows) ? rows : []) {
    const d = normDomain(x?.domain ?? x?.['input:domain']);
    const v = x?.vendors ?? x?.['vendors:vendors'];
    if (!d || !Array.isArray(v)) continue;
    by.set(d, v.map((y: unknown) => clean(typeof y === 'object' && y ? ((y as any).vendor_domain ?? (y as any).domain) : y).toLowerCase()).filter(Boolean));
  }
  return domains.map((domain) => {
    const v = by.get(normDomain(domain));
    if (!v || !v.length) return { domain, verdict: 'unknown', value: '', source: 'DiscoLike vendor data' };
    const hit = v.find((x) => r.domains.some((d) => x === d || x.endsWith(`.${d}`)));
    return { domain, verdict: hit ? 'pass' : 'fail', value: hit ?? `${v.length} vendors, not ${r.domains[0]}`, source: 'DiscoLike vendor data' };
  });
}

/** Dry-run / recheck summary, one line per requirement: "1,000+ reviews: 1,900 of 6,800 fail → would cut 1,900 companies (412 leads)". Pure. */
export function recheckLine(label: string, c: { checked: number; pass: number; fail: number; unknown: number; notChecked: number; leads?: number | null }, applied: boolean): string {
  const lead = c.leads !== undefined && c.leads !== null ? ` (${fmtN(c.leads)} leads)` : '';
  return `${label}: ${fmtN(c.pass)} of ${fmtN(c.checked)} checked companies match · ${fmtN(c.fail)} don't → ${applied ? 'removed' : 'would remove'} ${fmtN(c.fail)} companies${lead} · ${fmtN(c.unknown)} can't be verified (kept, marked)${c.notChecked ? ` · ${fmtN(c.notChecked)} not checked` : ''}`;
}
