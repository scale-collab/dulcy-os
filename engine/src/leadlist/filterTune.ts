// Filter auto-tune: volume vs quality (Alex, 2026-11-30: "filters, you want to keep playing with it until you
// find a good balance of volume and quality... this is why I needed to build a system so it tests and does all
// those things automatically"). Runs inside Generate Filters (and `leadlist.tune`, used by
// leadlist-expand-more on a list that already has filters), before anything is spent on contacts:
//   1. a few variants of the plan: keywords narrower, size band wider, no revenue band, no sub-industry / industry
//      labels, and for app / game audiences the App Store / Google Play wording (see below);
//   2. DiscoLike's FREE count of each (the same filter search Check TAM counts and Expand pages through);
//   3. a small paid company sample (default 25) of at most 3 of them (the plan, then the narrowest that reach
//      the goal, then the biggest), each checked with the SAME fit check (the AI fit check since 2026-12-09, with
//      the targeting sentence as its brief; code-only rules only where no AI is passed in): usable % and Tier 1 share;
//   4. the pick: the variant that reaches the goal with usable % at or above the bar (the sample's Passed line,
//      80%), best Tier 1 share first (the plan wins a tie); none reaches it = the biggest that keeps the bar;
//      none keeps the bar = the plan stays.
// Every try is one short line in the engine message (never on Alex's card). Costs: counts are free; samples are
// receipts per list + variant, so a re-run never pays twice (about 75 company records = $0.15 at most).
//
// App Store / Google Play: DiscoLike's technology filter (tech_stack) takes vendor DOMAINS and matches the whole
// registered domain (checked live 2026-11-30, free counts, US+GB: apps.apple.com = apple.com = 1,443,161;
// play.google.com = google.com = 15,539,076, i.e. any Google service). It cannot tell an app listing apart, so
// the engine never uses it for this. What does work is the site's own text: the "Download on the App Store" /
// "Get it on Google Play" badges, as a required phrase ("+app store|google play").
import type { Filters } from './filters.js';
import { widerEmployeeRange } from './filterSizing.js';
import { checkCompanyFit, type FitCriteria, type FitResult } from './fit.js';
import { toCompany } from './companies.js';
import { WaitError } from '../errors.js';

export const APP_STORE_PHRASE = '+app store|google play';
/** Broad app / game wording added with the App Store presence (any one matches, the presence is required). */
export const APP_WORDS = ['mobile game', 'mobile games', 'mobile app', 'our app', 'our games', 'app developer', 'game studio'];
export const TUNE_MAX_VARIANTS = 8;

/** An app or game audience (the targeting sentence or list name says so). Pure. */
export function isAppIcp(text: string): boolean {
  return /\b(mobile (apps?|games?|gaming)|apps? (developers?|studios?|publishers?|compan(y|ies)|makers?)|games? (studios?|developers?|publishers?|compan(y|ies))|gaming studios?|app store|google play|ios (apps?|games?)|android (apps?|games?)|apps? (&|and) games)\b/i.test(text);
}

export interface TuneVariant { key: string; note: string; filters: Filters }
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === '' ? [] : String(v).split(',')).map((x) => x.trim()).filter(Boolean);
const has = (f: Filters, k: string) => list(f[k]).length > 0;
const without = (f: Filters, ...keys: string[]) => { const o = { ...f }; for (const k of keys) delete o[k]; return o; };

/** The variants to try, the plan first. At most TUNE_MAX_VARIANTS; never touches geography. Pure. */
export function tuneVariants(base: Filters, o: { appIcp?: boolean; broaderCategories?: string[]; locked?: string[] } = {}): TuneVariant[] {
  const out: TuneVariant[] = [{ key: 'plan', note: 'plan as generated', filters: base }];
  const kws = list(base.phrase_match);
  const required = kws.filter((k) => k.startsWith('+'));
  const plain = kws.filter((k) => !k.startsWith('+'));
  const phrases = (xs: string[]) => [...new Set(xs)].slice(0, 20);
  if (plain.length >= 4) out.push({ key: 'keywords-half', note: `keywords: top ${Math.ceil(plain.length / 2)} of ${plain.length} (narrower)`, filters: { ...base, phrase_match: phrases([...required, ...plain.slice(0, Math.ceil(plain.length / 2))]) } });
  const wider = widerEmployeeRange(base.employee_range);
  // The plan's own size / revenue (locked, 2026-12-02) is a requirement: never widened or dropped.
  if (wider && !o.locked?.includes('employee_range')) out.push({ key: 'employees-wider', note: `employees ${wider.replace(',', '-')} (wider)`, filters: { ...base, employee_range: wider } });
  if (!o.locked?.includes('revenue_range') && base.revenue_range !== undefined && base.revenue_range !== null && base.revenue_range !== '') out.push({ key: 'no-revenue', note: 'no revenue band', filters: without(base, 'revenue_range') });
  if (has(base, 'sub_industry')) {
    const cats = o.broaderCategories ?? [];
    out.push({ key: 'no-sub-industry', note: cats.length ? `whole industries instead of sub-industries (${cats.join(', ')})` : 'no sub-industry labels', filters: cats.length ? { ...without(base, 'sub_industry'), category: cats } : without(base, 'sub_industry') });
  }
  if (has(base, 'category') || has(base, 'sub_industry')) out.push({ key: 'no-labels', note: 'no industry labels', filters: without(base, 'category', 'sub_industry') });
  if (o.appIcp && !kws.some((k) => k.toLowerCase() === APP_STORE_PHRASE)) {
    if (plain.length) out.push({ key: 'app-store-strict', note: 'App Store / Google Play on the site required + the plan keywords', filters: { ...base, phrase_match: phrases([APP_STORE_PHRASE, ...required, ...plain]) } });
    out.push({ key: 'app-store-broad', note: 'App Store / Google Play on the site required + broad app / game wording', filters: { ...base, phrase_match: phrases([APP_STORE_PHRASE, ...required, ...plain, ...APP_WORDS]) } });
  }
  return out.slice(0, TUNE_MAX_VARIANTS);
}

export interface Tried {
  key: string; note: string; count: number | null; expectedReal: number | null; reaches: boolean;
  sampled: number; usable: number | null; tier1: number | null; verdict: string;
}
export interface TuneDeps {
  /** DiscoLike's free count of a variant's filter search; null = not countable. Throws WaitError to wait. */
  count: (f: Filters) => Promise<number | null>;
  /** A small paid sample of a variant's filter search (raw DiscoLike rows), with its own receipt. */
  sample: (f: Filters, key: string) => Promise<any[]>;
  /** The fit check of a sample's raw rows (the AI fit check, 2026-12-09). Without it: the code-only rules. */
  fit?: (rows: any[]) => Promise<FitResult[]>;
}
export interface TuneOpts {
  companiesNeeded: number; countYield: number; criteria: FitCriteria;
  minUsable?: number; maxSampled?: number; appIcp?: boolean; broaderCategories?: string[]; locked?: string[];
}

const n = (x: number) => Math.round(x).toLocaleString('en-US');
const pc = (x: number) => `${Math.round(x * 100)}%`;

/** Quality of a sample with the given fit rules: usable share (Tier 1 + 2) and Tier 1 share. Pure. */
export function sampleQuality(rows: any[], criteria: FitCriteria): { n: number; usable: number; tier1: number } {
  return qualityOf(rows.map(toCompany).filter((c) => c.domain).map((c) => checkCompanyFit(c, criteria)));
}
/** Usable share and Tier 1 share of fit results. Pure. */
export function qualityOf(res: FitResult[]): { n: number; usable: number; tier1: number } {
  const total = res.length;
  if (!total) return { n: 0, usable: 0, tier1: 0 };
  return { n: total, usable: res.filter((r) => r.decision !== 'drop').length / total, tier1: res.filter((r) => r.decision === 'fit').length / total };
}

/** The pick (pure): reaches the goal at the bar, best Tier 1 (plan wins ties); else the biggest at the bar; else the plan. */
export function pickVariant(tried: Tried[], minUsable: number): { key: string; why: string } {
  const ok = tried.filter((t) => t.usable !== null && t.usable >= minUsable);
  const reach = ok.filter((t) => t.reaches);
  const better = (a: Tried, b: Tried) => (b.tier1 ?? 0) - (a.tier1 ?? 0) || (a.key === 'plan' ? -1 : b.key === 'plan' ? 1 : 0) || (a.count ?? 0) - (b.count ?? 0);
  if (reach.length) { const t = [...reach].sort(better)[0]; return { key: t.key, why: `reaches the goal with ${pc(t.usable!)} usable (bar ${pc(minUsable)}), ${pc(t.tier1 ?? 0)} Tier 1` }; }
  if (ok.length) { const t = [...ok].sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || better(a, b))[0]; return { key: t.key, why: `no variant reaches the goal at the bar; the biggest that keeps ${pc(minUsable)} usable` }; }
  return { key: 'plan', why: `no variant keeps ${pc(minUsable)} usable in its sample; the plan stays` };
}

/** Try the variants (counts first, then at most maxSampled small samples) and pick one. */
export async function tunePlan(base: Filters, deps: TuneDeps, o: TuneOpts): Promise<{ chosen: TuneVariant; changed: boolean; tried: Tried[]; why: string; lines: string[]; sampledCompanies: number }> {
  const minUsable = o.minUsable ?? 0.8;
  const maxSampled = Math.max(1, o.maxSampled ?? 3);
  const variants = tuneVariants(base, { appIcp: o.appIcp, broaderCategories: o.broaderCategories, locked: o.locked });
  const tried: Tried[] = [];
  for (const v of variants) {
    let count: number | null = null; let verdict = '';
    try { count = await deps.count(v.filters); if (count === null) verdict = 'not countable'; }
    catch (e) { if (e instanceof WaitError) throw e; verdict = `count failed (${String((e as Error).message ?? e).slice(0, 80)})`; }
    const expectedReal = count === null ? null : Math.round(count * o.countYield);
    tried.push({ key: v.key, note: v.note, count, expectedReal, reaches: expectedReal !== null && expectedReal >= o.companiesNeeded, sampled: 0, usable: null, tier1: null, verdict });
  }
  // Which to sample: the plan, the narrowest that reach the goal, then the biggest.
  const countable = tried.filter((t) => t.count !== null && t.count > 0);
  const order = [
    ...countable.filter((t) => t.key === 'plan'),
    ...countable.filter((t) => t.key !== 'plan' && t.reaches).sort((a, b) => a.count! - b.count!),
    ...countable.filter((t) => t.key !== 'plan' && !t.reaches).sort((a, b) => b.count! - a.count!),
  ].slice(0, maxSampled);
  let sampledCompanies = 0;
  for (const t of order) {
    const v = variants.find((x) => x.key === t.key)!;
    const rows = await deps.sample(v.filters, v.key);
    const q = deps.fit ? qualityOf(await deps.fit(rows)) : sampleQuality(rows, o.criteria);
    sampledCompanies += rows.length;
    t.sampled = q.n; t.usable = q.n ? q.usable : null; t.tier1 = q.n ? q.tier1 : null;
    if (!q.n) t.verdict = 'sample came back empty';
  }
  const pick = pickVariant(tried, minUsable);
  const chosen = variants.find((v) => v.key === pick.key)!;
  for (const t of tried) {
    if (t.key === chosen.key) t.verdict = `chosen: ${pick.why}`;
    else if (t.verdict) continue;
    else if (t.usable === null) t.verdict = t.count === 0 ? 'no companies' : 'not sampled';
    else if (t.usable < minUsable) t.verdict = `quality under the ${pc(minUsable)} bar`;
    else if (!t.reaches) t.verdict = 'short of the goal';
    else t.verdict = 'reaches the goal, lower Tier 1 share';
  }
  const lines = [
    `Tuning (volume vs quality: free counts, ${order.length} small samples; goal ~${n(o.companiesNeeded)} companies)`,
    ...tried.map((t) => `• ${t.note}: ${t.count === null ? 'no count' : `${n(t.count)} (~${n(t.expectedReal ?? 0)} real${t.reaches ? ', reaches the goal' : ''})`}${t.usable !== null ? ` · sample ${t.sampled}: ${pc(t.usable)} usable, ${pc(t.tier1 ?? 0)} Tier 1` : ''} → ${t.verdict}`),
  ];
  return { chosen, changed: chosen.key !== 'plan', tried, why: pick.why, lines, sampledCompanies };
}
