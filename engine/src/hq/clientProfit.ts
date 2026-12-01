// Round 4 (Alex 2026-11-28 walkthrough, hq/feedback-2026-11-27.md "Round 4 → Clients"):
//   - Results per client for a Custom date range: EmailBison's own workspace totals for those days
//     (the call the n8n "Analytics - Email" flows write into Airtable's Email Analytics Overview)
//     plus meetings booked in those days from the Emails table (the same booking rule as health).
//   - Profit per client (owner only, checked in the route): revenue in the period from the deal
//     terms minus the costs HQ knows: inboxes x $2.50 a month (Dulcy's real price), .com domains at
//     $9.99 a year (RULES 2026-11-25). Every cost HQ cannot read is the word UNKNOWN, never a guess.
// Read only: nothing here writes to Airtable, EmailBison or Xero.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { bookedAt } from '../agents/atlas.js';
import { EMAILS, val } from '../agents/emailsFields.js';
import { INBOX_MONTHLY_DEFAULT, buildDeliverability, cachedDeliv } from './deliverability.js';
import { domainYearly, type CiIndex } from '../providers/cheapInboxes.js';
import { MONTH_DAYS, customRanges, periodRanges, resultsOf, type DealType, type Period, type Range, type Results } from './clientDeals.js';
import { buildAll, cachedSource } from './clients.js';
import { readFinance, type FinanceDeps } from './finance.js';
import type { HqAirtable } from './decisions.js';

const DAY = 86_400_000;
const day = (iso: string) => Date.parse(`${String(iso).slice(0, 10)}T12:00:00Z`);
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const r2 = (x: number) => Math.round(x * 100) / 100;
const usd = (x: number) => `$${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const CACHE_MS = 5 * 60_000;

/* ---------- Meetings booked in a range (Emails table) ---------- */
const MEETING_FIELDS = ['Workspace ID (Bison)', 'Meeting Booked At', 'Date of Call Booked', 'Latest Reply Time', 'Opportunity Status', 'Pipeline Stage'];
/**
 * The New York day a meeting counts on ('' = none), from atlas.bookedAt's answer: a plain date stays as written; a time
 * is read in New York (by the UTC day a 9 pm ET booking on the 30th was next month's). The one rule for Clients, Today
 * and Inbox → Stats (Alex 2026-11-30: the top number must equal the breakdown). Pure.
 */
export function bookedDayOf(at: string): string {
  if (!at) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(at)) return at;
  const t = Date.parse(at);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '';
}
/** Meetings booked in [from, to) per EmailBison workspace id, by atlas.bookedAt (dated, else a WON row's latest reply). Pure. */
export function meetingsByWorkspace(rows: AirtableRecord[], r: Pick<Range, 'from' | 'to'>): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of rows) {
    const d = bookedDayOf(bookedAt(e));
    if (!d || d < r.from || d >= r.to) continue;
    const ws = val(e.fields['Workspace ID (Bison)']);
    if (ws) out.set(ws, (out.get(ws) ?? 0) + 1);
  }
  return out;
}
/** The Emails rows that can hold a booking in [from, to): one bounded read (20,000 rows at most). */
export function readMeetingRows(at: HqAirtable, r: Pick<Range, 'from' | 'to'>): Promise<AirtableRecord[]> {
  // One day of margin on both sides: the rows are counted by their New York day (meetingsByWorkspace).
  const after = ymd(day(r.from) - DAY); const before = ymd(day(r.to) + DAY);
  const inside = (f: string) => `AND(IS_AFTER({${f}},'${after}'),IS_BEFORE({${f}},'${before}'))`;
  const won = `OR({Opportunity Status}='WON',{Pipeline Stage}='Booked Meeting',{Pipeline Stage}='Completed Meeting',{Pipeline Stage}='Closed Deal')`;
  const formula = `OR(${inside('Meeting Booked At')},${inside('Date of Call Booked')},AND(${won},${inside('Latest Reply Time')}))`;
  return at.list(EMAILS, formula, MEETING_FIELDS, 20000, { byName: true });
}

/* ---------- Custom range results ---------- */
export interface BisonTotals { sent: number; contacted: number; replies: number; interested: number; bounced: number }
/** EmailBison workspace totals for [from, to] (both days included). Tests pass a fake. */
export type BisonStatsFn = (teamId: number, from: string, to: string) => Promise<BisonTotals>;
export function bisonStatsFrom(cfg: Pick<Config, 'emailBisonKeys' | 'emailBisonBaseUrl' | 'bounceCheckKey'> & Partial<Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>>, fetchImpl?: typeof fetch): BisonStatsFn {
  // Each workspace with its own key (EMAILBISON_KEY_WS<ID>, or Airtable's "EmailBison API" at runtime); never switched
  // (Alex 2026-12-01). No own key: that workspace's read fails with "no own EmailBison key ... run bison-keys-sync" and
  // the row says "not read". Calls still go one after another (oneAtATime) to keep EmailBison's load low.
  return (teamId, from, to) => oneAtATime(() => bisonForTeam(cfg, cfg.bounceCheckKey, teamId, { fetchImpl, timeoutMs: 20_000 }).workspaceStats(from, to));
}
let statsQueue: Promise<unknown> = Promise.resolve();
/** Run f after every earlier EmailBison stats call has ended (failed or not). */
export function oneAtATime<T>(f: () => Promise<T>): Promise<T> {
  const run = statsQueue.then(f, f);
  statsQueue = run.catch(() => undefined);
  return run;
}
export interface CustomResultsRow { id: string; key: string; name: string; results: Results | null; note: string }
export interface CustomResults { from: string; to: string; label: string; rows: CustomResultsRow[]; errors: string[]; readAt: string }
const customCache = new Map<string, { at: number; data: Promise<CustomResults> }>();
export function _resetProfitCache() { customCache.clear(); }

/** GET /clients/results?from&to: every active client's results for a custom range. Cached 5 minutes per range. */
export function customResults(at: HqAirtable, db: Db, stats: BisonStatsFn, from: string, to: string, refresh = false): Promise<CustomResults> {
  const rg = customRanges(from, to);
  if (!rg) return Promise.reject(Object.assign(new Error('pick a from and a to date (to on or after from, 3 years at most)'), { status: 400 }));
  const k = `${from}|${to}`;
  const hit = customCache.get(k);
  if (hit && Date.now() - hit.at < (refresh ? 30_000 : CACHE_MS)) return hit.data;
  const data = (async (): Promise<CustomResults> => {
    const errors: string[] = [];
    const why = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 140);
    const [src, mrows] = await Promise.all([cachedSource(at, db), readMeetingRows(at, rg.cur).catch((e) => { errors.push(`Meetings not read: ${why(e)}`); return null; })]);
    const meet = mrows ? meetingsByWorkspace(mrows, rg.cur) : null;
    const rows: CustomResultsRow[] = [];
    for (const { row } of buildAll(src, false, new Date())) {
      if (!row.active) continue;
      const ids = row.workspaces.map((w) => w.bisonId).filter(Boolean);
      const t = { sent: 0, replies: 0, interested: 0, contacted: 0, meetings: 0 }; let got = 0; const failed: string[] = [];
      for (const id of ids) { // one after another (each with its own key)
        try { const s = await stats(Number(id), from, to); t.sent += s.sent; t.replies += s.replies; t.interested += s.interested; t.contacted += s.contacted; got++; } catch (e) { failed.push(id); errors.push(`${row.name} (EmailBison ${id}): not read: ${why(e)}`); }
        if (meet) t.meetings += meet.get(id) ?? 0;
      }
      const results = got && meet ? resultsOf('custom', t) : null;
      rows.push({ id: row.id, key: row.key, name: row.name, results, note: !ids.length ? 'No EmailBison workspace on record' : failed.length && got ? `Part only: ${failed.length} of ${ids.length} workspaces not read` : '' });
    }
    return { from, to, label: rg.cur.label, rows, errors, readAt: new Date().toISOString() };
  })();
  customCache.set(k, { at: Date.now(), data });
  data.catch(() => customCache.delete(k));
  return data;
}

/* ---------- Profit per client ---------- */
// Alex 2026-12-01: "I don't understand 'Inboxes $23, Domains unknown, revenue…'". Every number now has a plain label and
// one line saying how it was worked out ("Inboxes: $23 this month = 46 inboxes × $2.50 a month × 0.2 of a month").
// Domains are priced from Cheap Inboxes itself (each domain's own yearly price, else Cheap Inboxes' price for its ending),
// spread per month; "not tracked yet" only for the domains Cheap Inboxes has no price for, with how many.
/** RULES 2026-11-25: a replacement domain is "1 .com domain at $9.99" (Cheap Inboxes): the .com price when Cheap Inboxes is not connected. */
export const DOMAIN_COM_YEARLY = 9.99;
export interface ProfitDomain { name: string; /** Yearly price from Cheap Inboxes; null = it has none. */ yearly: number | null }
export interface ProfitInput {
  id: string; key: string; name: string;
  /** Monthly retainer; null when the deal is UNKNOWN. */ retainer: number | null; perCall: number; dealType: DealType;
  start: string; end: string;
  /** Meetings booked in the range; null when they could not be read. */ meetings: number | null;
  /** Today's inboxes (Deliverability); null when it could not be read. */ inboxes: number | null;
  /** Today's domains with their Cheap Inboxes yearly price; null when the domain list could not be read. */ domains: ProfitDomain[] | null;
  /** Where domain prices came from: Cheap Inboxes, or (not connected) the .com rule. */ domainPrices?: 'cheapinboxes' | 'com-rule';
}
/** One line of the breakdown: a plain label, the amount (null = not tracked yet) and one line on how it was worked out. */
export interface CostPart { label: string; amount: number | null; note: string; explain: string }
export interface ClientProfit {
  id: string; key: string; name: string; months: number; periodWords: string;
  revenue: number | null; revenueNote: string; revenueExplain: string;
  costs: CostPart[]; knownCosts: number; profit: number | null; profitExplain: string; unknown: string[];
}

/** Days of [from, to) the client was a client (start to end, or today). Pure. */
export function activeDays(r: Pick<Range, 'from' | 'to'>, start: string, end: string): number {
  const a = Math.max(day(r.from), start ? day(start) : -Infinity);
  const b = Math.min(day(r.to), end ? day(end) + DAY : Infinity);
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? Math.round((b - a) / DAY) : 0;
}
/** "0.2 of a month" / "1 month" / "2.97 months". Pure. */
export const monthWords = (m: number) => (m === 1 ? '1 month' : m < 1 ? `${m} of a month` : `${m} months`);
const money2 = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: x % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/**
 * One client's profit for a range: revenue from the deal (retainer x months in the range + per-call price x meetings booked
 * in it) minus the costs HQ tracks. A cost HQ has no number for is "not tracked yet" (amount null, with the reason) and is
 * listed in `unknown`; profit = revenue - tracked costs. Pure.
 */
export function clientProfit(p: ProfitInput, r: Pick<Range, 'from' | 'to'>): ClientProfit {
  const months = r2(activeDays(r, p.start, p.end) / MONTH_DAYS);
  const mw = monthWords(months);
  const unknown: string[] = [];
  let revenue: number | null = null; let revenueNote = ''; let revenueExplain = '';
  if (p.retainer === null || p.dealType === 'unknown') { revenueNote = 'Deal UNKNOWN'; revenueExplain = 'Not tracked yet: no deal on record for this client (monthly fee or price per call).'; unknown.push('revenue (deal UNKNOWN)'); }
  else if (p.perCall > 0 && p.meetings === null) { revenueNote = 'Meetings UNKNOWN (not read)'; revenueExplain = 'Not tracked yet: the meetings booked in this period could not be read, and the deal pays per call.'; unknown.push('revenue (meetings not read)'); }
  else {
    const fromRetainer = p.retainer * months; const fromCalls = p.perCall * (p.meetings ?? 0);
    revenue = r2(fromRetainer + fromCalls);
    revenueNote = [p.retainer ? `${usd(p.retainer)}/mo x ${months} mo` : '', p.perCall ? `${p.meetings ?? 0} meetings x ${usd(p.perCall)}` : ''].filter(Boolean).join(' + ') || 'no fee';
    revenueExplain = `${money2(revenue)} = ${[p.retainer ? `${money2(p.retainer)} a month × ${mw}` : '', p.perCall ? `${p.meetings ?? 0} meeting${p.meetings === 1 ? '' : 's'} × ${money2(p.perCall)} per call` : ''].filter(Boolean).join(' + ') || 'no fee in the deal'}.`;
  }
  const costs: CostPart[] = [];
  if (p.inboxes === null) { costs.push({ label: 'Inboxes', amount: null, note: 'not tracked yet: inbox count not read', explain: 'Not tracked yet: the inbox count could not be read just now.' }); unknown.push('inboxes'); }
  else {
    const amount = r2(p.inboxes * INBOX_MONTHLY_DEFAULT * months);
    costs.push({ label: 'Inboxes', amount, note: `${p.inboxes} inboxes x $${INBOX_MONTHLY_DEFAULT.toFixed(2)}/mo (today's count)`,
      explain: `${money2(amount)} = ${p.inboxes} inbox${p.inboxes === 1 ? '' : 'es'} × $${INBOX_MONTHLY_DEFAULT.toFixed(2)} a month × ${mw} (today's inbox count).` });
  }
  if (p.domains === null) { costs.push({ label: 'Domains', amount: null, note: 'not tracked yet: domain list not read', explain: 'Not tracked yet: the domain list could not be read just now.' }); unknown.push('domains'); }
  else {
    const fallback = p.domainPrices === 'com-rule';
    const priced = p.domains.map((d) => ({ ...d, yearly: d.yearly ?? (fallback && /\.com$/i.test(d.name.trim()) ? DOMAIN_COM_YEARLY : null) })).filter((d) => d.yearly !== null);
    const unpriced = p.domains.length - priced.length;
    const yearly = r2(priced.reduce((a, d) => a + (d.yearly ?? 0), 0));
    const amount = r2((yearly / 12) * months);
    const where = fallback ? 'the .com price ($9.99 a year; Cheap Inboxes is not connected on the server)' : 'Cheap Inboxes prices';
    if (unpriced) unknown.push(`${unpriced} domain${unpriced === 1 ? '' : 's'} with no price in Cheap Inboxes`);
    const noneLine = `${unpriced} domain${unpriced === 1 ? '' : 's'} not tracked yet: ${fallback ? 'not .com, and Cheap Inboxes is not connected' : 'Cheap Inboxes has no price for'} ${unpriced === 1 ? 'it' : 'them'}`;
    costs.push({
      label: 'Domains', amount: priced.length || !unpriced ? amount : null,
      note: [priced.length ? `${priced.length} domains, ${money2(yearly)}/yr` : '', unpriced ? `${unpriced} with no price` : '', !p.domains.length ? 'no domains on record' : ''].filter(Boolean).join(' · '),
      explain: !p.domains.length ? 'No domains on record for this client: $0.'
        : priced.length ? `${money2(amount)} = ${priced.length} domain${priced.length === 1 ? '' : 's'} costing ${money2(yearly)} a year ÷ 12 × ${mw} (${where}).${unpriced ? ` ${noneLine}.` : ''}`
          : `Not tracked yet: ${noneLine}.`,
    });
  }
  costs.push({ label: 'Leads and verification', amount: null, note: 'not tracked yet: no per-client lead or verification cost', explain: 'Not tracked yet: lead and email-check spend (DiscoLike, LeadMagic, MillionVerifier) is not recorded per client.' });
  unknown.push('leads and verification');
  const knownCosts = r2(costs.reduce((a, c) => a + (c.amount ?? 0), 0));
  const profit = revenue === null ? null : r2(revenue - knownCosts);
  const profitExplain = profit === null ? 'Not tracked yet: revenue is not known.' : `${money2(profit)} = revenue ${money2(revenue!)} − tracked costs ${money2(knownCosts)}${costs.some((c) => c.amount === null) ? ' (costs not tracked yet are not in it)' : ''}.`;
  return { id: p.id, key: p.key, name: p.name, months, periodWords: mw, revenue, revenueNote, revenueExplain, costs, knownCosts, profit, profitExplain, unknown };
}
/** Domains and inboxes per client key from Deliverability's domain rows. Pure. */
export function domainCounts(domains: { clientKey: string; name: string; inboxes: number }[]): Map<string, { inboxes: number; com: number; other: number; names: string[] }> {
  const out = new Map<string, { inboxes: number; com: number; other: number; names: string[] }>();
  for (const d of domains) {
    if (!d.clientKey || d.clientKey === 'none') continue;
    const x = out.get(d.clientKey) ?? { inboxes: 0, com: 0, other: 0, names: [] };
    x.inboxes += d.inboxes || 0;
    if (/\.com$/i.test(d.name.trim())) x.com++; else x.other++;
    x.names.push(d.name.trim().toLowerCase());
    out.set(d.clientKey, x);
  }
  return out;
}

export interface ProfitView {
  period: Period | 'custom'; range: Range; clients: ClientProfit[];
  totals: { revenue: number; knownCosts: number; profit: number; clientsWithRevenue: number };
  rules: string[]; errors: string[]; readAt: string;
}
type DelivCfg = Parameters<typeof buildDeliverability>[1];
/** GET /clients/profit?period=…(&from&to): profit per active client (owner only, checked in the route). */
export async function profitView(at: HqAirtable, db: Db, cfg: DelivCfg, finance: FinanceDeps, period: Period | 'custom', from?: string, to?: string, now = new Date()): Promise<ProfitView> {
  const rg = period === 'custom' ? customRanges(from, to) : periodRanges(period, now);
  if (!rg) throw Object.assign(new Error('pick a from and a to date (to on or after from, 3 years at most)'), { status: 400 });
  const errors: string[] = [];
  const why = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 140);
  let cheap: CiIndex | null = null;
  const [src, fin, mrows, deliv] = await Promise.all([
    cachedSource(at, db), readFinance(finance, now),
    readMeetingRows(at, rg.cur).catch((e) => { errors.push(`Meetings not read: ${why(e)}`); return null; }),
    cachedDeliv(at, db).then((s) => { cheap = s.cheap ?? null; return buildDeliverability(s, cfg); }).catch((e) => { errors.push(`Inboxes and domains not read: ${why(e)}`); return null; }),
  ]);
  const ci = cheap as CiIndex | null;
  if (ci?.error) errors.push(`Cheap Inboxes not read (domain prices): ${ci.error}`);
  const domainPrices: ProfitInput['domainPrices'] = ci && !ci.error ? 'cheapinboxes' : 'com-rule';
  const meet = mrows ? meetingsByWorkspace(mrows, rg.cur) : null;
  const counts = deliv ? domainCounts(deliv.domains) : null;
  const clients = buildAll(src, true, now, { finance: fin }).map((b) => b.row).filter((r) => r.active && !r.internal && r.money).map((r) => {
    const ids = r.workspaces.map((w) => w.bisonId).filter(Boolean);
    const c = counts ? counts.get(r.key) ?? { inboxes: 0, com: 0, other: 0, names: [] as string[] } : null;
    return clientProfit({
      id: r.id, key: r.key, name: r.name, retainer: r.money!.fee, perCall: r.money!.perCall ?? 0, dealType: r.money!.dealType, start: r.startDate, end: r.endDate,
      meetings: meet ? ids.reduce((a, id) => a + (meet.get(id) ?? 0), 0) : null, inboxes: c ? c.inboxes : null,
      domains: c ? c.names.map((name) => ({ name, yearly: domainYearly(ci, name) })) : null, domainPrices,
    }, rg.cur);
  }).sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity) || a.name.localeCompare(b.name));
  const known = clients.filter((c) => c.revenue !== null);
  return {
    period, range: rg.cur, clients,
    totals: { revenue: r2(known.reduce((a, c) => a + (c.revenue ?? 0), 0)), knownCosts: r2(known.reduce((a, c) => a + c.knownCosts, 0)), profit: r2(known.reduce((a, c) => a + (c.profit ?? 0), 0)), clientsWithRevenue: known.length },
    rules: [
      'Revenue: what the deal pays in the period (monthly fee × the part of the period they were a client, plus the price per call × meetings booked in it). Not Xero payments.',
      `Inboxes: today's inbox count × $${INBOX_MONTHLY_DEFAULT.toFixed(2)} a month, for the part of the period.`,
      domainPrices === 'cheapinboxes' ? "Domains: each domain's yearly price in Cheap Inboxes (its own, else the price for its ending), ÷ 12 per month." : `Domains: Cheap Inboxes is not connected on the server, so .com domains count at $${DOMAIN_COM_YEARLY} a year and other endings are not tracked yet.`,
      'Leads and verification: not tracked yet (no per-client spend recorded).',
      'Profit: revenue minus the costs tracked; costs not tracked yet are not in it.',
    ],
    errors: [...errors, ...fin.errors.filter((e) => /sheet/i.test(e))], readAt: src.readAt,
  };
}
