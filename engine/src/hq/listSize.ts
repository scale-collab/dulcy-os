// Sizes are in final verified leads; the engine back-engineers the companies (Alex, 2026-12-02): "When I say I need
// 100 leads, or a client needs a list of 1,000 leads, that's 1,000 verified final leads ... 100 companies is going to be
// like 50 contacts, and after verification 20 or 25 ... you want to backwards engineer to what that result may be."
//
// companies = ceil(leads ÷ verified leads per company × 1.2), capped at the list-only maximum. The yield, best first:
//   1. measured on this client's own earlier lists (list_actuals, 100+ usable companies, 20+ verified leads);
//   2. measured on other clients' lists in the same audience (list_actuals);
//   3. measured on earlier campaign lists' ladders in the same audience (campaignPlan.planYield, read only);
//   4. the audience table's measured row (agency / marketing / tech services: 0.9, the Dulcy agency list);
//   5. Alex's rule of thumb: 0.22 verified leads per company (100 companies ≈ 20-25 verified).
// Reads only.
import type { Db } from '../db/pool.js';
import { expectedYield, SAFETY_MARGIN, TRUST_LEADS, MIN_PULL, yieldTable } from '../leadlist/ladder.js';
import { LIST_ONLY_MAX } from '../agents/campaignPlan.js';

/** Verified leads per company when the engine has no real yield for the client or the audience (Alex: 100 → 20-25). */
export const DEFAULT_LEADS_PER_COMPANY = 0.22;
/** Final verified leads a list-only card asks for when none is given. */
export const LIST_LEADS_DEFAULT = 100;
/** The most leads a card takes as input (the companies are capped separately at LIST_ONLY_MAX). */
export const LIST_LEADS_MAX = 100_000;

export interface ListYield { yield: number; source: string }
export interface ListSize {
  /** Final verified leads wanted. */
  leads: number;
  /** Companies to pull (capped at LIST_ONLY_MAX). */
  companies: number;
  /** Companies the math asked for before the cap. */
  needed: number;
  capped: boolean;
  /** Verified leads expected from `companies` (= leads unless capped). */
  expected: number;
  yield: number;
  /** Where the yield comes from, in plain words. */
  source: string;
  /** "Goal: 100 verified leads ≈ 546 companies (based on …)". */
  goal: string;
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const y2 = (y: number) => String(Math.round(y * 100) / 100);

/** The leads asked for: a whole number 1 to LIST_LEADS_MAX (default 100); null = refused. Pure. */
export function leadsGoal(x: unknown): number | null {
  if (x === undefined || x === null || x === '') return LIST_LEADS_DEFAULT;
  const n = Number(String(x).replace(/[,\s]/g, ''));
  if (!Number.isFinite(n) || n < 1 || n > LIST_LEADS_MAX) return null;
  return Math.round(n);
}

/** Companies for this many verified leads at this yield, with the 1.2 buffer (float noise ignored). Pure. */
export function companiesForLeads(leads: number, y: number): number {
  if (!(leads > 0) || !(y > 0)) return 0;
  return Math.ceil(Math.round((leads / y) * SAFETY_MARGIN * 1000) / 1000);
}

/** The size and its plain line, from a goal and a yield. Pure. */
export function listSizeFrom(leads: number, y: ListYield, max = LIST_ONLY_MAX): ListSize {
  const needed = Math.max(1, companiesForLeads(leads, y.yield));
  const capped = needed > max;
  const companies = capped ? max : needed;
  const expected = capped ? Math.floor((max * y.yield) / SAFETY_MARGIN) : leads;
  const base = `based on ${y.source}`;
  const goal = capped
    ? `Goal: ${fmt(leads)} verified leads ≈ ${fmt(needed)} companies, capped at ${fmt(max)} companies (the most one list-only pull takes) ≈ ${fmt(expected)} verified leads expected (${base}). Ask for a second list for the rest.`
    : `Goal: ${fmt(leads)} verified leads ≈ ${fmt(companies)} companies (${base}).`;
  return { leads, companies, needed, capped, expected, yield: y.yield, source: y.source, goal };
}

/** An old card's companies (no leads on it): the leads it was expected to give, for the card's line. Pure. */
export function leadsFromCompanies(companies: number, y: number): number {
  return Math.max(1, Math.floor((companies * y) / SAFETY_MARGIN));
}

interface Pool { usable: number; leads: number; lists: number }
const pooled = (rows: { usable: unknown; leads: unknown }[]): Pool => {
  let usable = 0, leads = 0, lists = 0;
  for (const r of rows) { const u = Number(r.usable) || 0; if (u >= MIN_PULL) { usable += u; leads += Number(r.leads) || 0; lists++; } }
  return { usable, leads, lists };
};
const trusted = (p: Pool) => p.lists > 0 && p.usable >= MIN_PULL && p.leads >= TRUST_LEADS;
const lists = (n: number) => `${n} earlier ${n === 1 ? 'list' : 'lists'}`;

/**
 * The verified leads per company for a client's list, the best source first (see the header). `text` is the list's
 * name and brief (for the audience). Never throws: a read that fails falls through to the next source.
 */
export async function listYield(db: Db, cfg: { listYieldEstimates?: Record<string, number> | null }, x: { wsRecs: string[]; client: string; text: string }): Promise<ListYield> {
  const table = yieldTable(cfg.listYieldEstimates ?? null);
  const est = expectedYield(x.text, null, table);
  try {
    const own = pooled((await db.query(`SELECT usable, leads FROM list_actuals WHERE ws_rec = ANY($1) ORDER BY recorded_at DESC LIMIT 12`, [x.wsRecs])).rows);
    if (trusted(own)) return { yield: own.leads / own.usable, source: `${y2(own.leads / own.usable)} verified leads per company measured on ${lists(own.lists)} for ${x.client}` };
    const same = pooled((await db.query(`SELECT usable, leads FROM list_actuals WHERE NOT (ws_rec = ANY($1)) AND audience=$2 ORDER BY recorded_at DESC LIMIT 12`, [x.wsRecs, est.key])).rows);
    if (trusted(same)) return { yield: same.leads / same.usable, source: `${y2(same.leads / same.usable)} verified leads per company measured on ${lists(same.lists)} in ${est.label}` };
  } catch { /* list_actuals unreadable: the next source */ }
  try {
    const { planYield } = await import('../agents/campaignPlan.js');
    const p = await planYield(db, { id: 0, plan: { targeting: x.text } }, cfg);
    if (p.source === 'past' && p.yield > 0) return { yield: p.yield, source: `${y2(p.yield)} verified leads per company measured on earlier campaign lists in ${p.label}` };
  } catch { /* the ladders unreadable: the next source */ }
  const row = table.find((r) => r.key === est.key);
  if (row && row.source === 'measured' && row.yield > 0) return { yield: row.yield, source: `${y2(row.yield)} verified leads per company in ${row.label}, ${row.note}` };
  return { yield: DEFAULT_LEADS_PER_COMPANY, source: `the default ${DEFAULT_LEADS_PER_COMPANY} verified leads per company: 100 companies ≈ 20-25 verified; no list history yet for ${x.client} or this audience` };
}

/** The size for a list-only card: the goal in verified leads → companies. */
export async function listSize(db: Db, cfg: { listYieldEstimates?: Record<string, number> | null }, x: { wsRecs: string[]; client: string; text: string; leads: number }): Promise<ListSize> {
  return listSizeFrom(x.leads, await listYield(db, cfg, x));
}
