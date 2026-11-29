// HQ round 9 (Alex 2026-11-29): the pricing calculator, rebuilt from the calculator in Dulcy's own P&L
// workbook (the cold-email block next to the costs), so a prospect can be walked through it on a call.
// Alex is moving everything off sheets: HQ never reads the sheet for this. The sheet's rates are kept
// here as fixed defaults (labelled "default"); wherever the engine has its own numbers (campaign
// replies, Sales Data show / close rates, Dulcy's inbox price, Echo's measured AI cost per reply) those are used instead and
// labelled "live".
//
// ONE main input: meetings a month, or new clients a month. Everything else is worked backwards from it:
//   new clients = meetings × show rate × close rate                           (one decimal, never rounded to whole clients)
//   meetings    = new clients ÷ (show × close)                                 (when clients is the input)
//   emails sent = meetings ÷ (open rate × reply rate × interested rate × booked rate)
//   inboxes     = emails ÷ 210 (emails per inbox a month) · domains = inboxes ÷ 2
// The sheet's formulas, cell by cell (the "only cold email" column):
//   cost per email   = inbox price ÷ 210 + $0.0085 (list + verification per email)
//   cost a month     = cost per email × emails + reply handling + domains × $3.09 ÷ 12
//                      reply handling = replies × Echo's AI cost per reply handled (replyCost.ts: measured from
//                      real Echo drafts + follow-ups, last 30 days; UNKNOWN until 20+ drafts and the per-token
//                      prices are in the engine config; never invented. The sheet's $1 RevReply line is gone.)
//   Dulcy's margin   = 70% up to 50,000 emails, 60% to 100k, 55% to 200k, 50% to 300k, 40% to 500k, 35% above (IFS)
//   Dulcy's price    = cost ÷ (1 − margin) · Dulcy's take (net) = price − cost
//   client pays      = ROUND(price × 1.035, −1) (to the nearest $10) · cost per meeting = client pays ÷ meetings
//   client revenue   = cost per service × new clients (a month) · LTV added = cost per service × LTV months × new clients
//   ROI              = client revenue ÷ client pays · net profit = client revenue − client pays
//   business net     = net profit × business net profit rate · owner take-home = net profit × owner take-home rate
// Alex 2026-11-29: "7 meetings × 80% show × 30% close = 1.7 new clients": the 80% show rate stays applied,
// there is no separate qualified step (the sheet's 80% is the show rate), and new clients show one decimal.
// Only cold email works today (CLAUDE.md), so the LinkedIn / AI caller / direct mail lines are left out.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import type { Deal } from './sales.js';
import type { Config } from '../config.js';
import { buildRows, cachedCampaigns } from './campaigns.js';
import { echoReplyCost } from './replyCost.js';

export type CalcMode = 'meetings' | 'clients';
/** Where an average comes from: the engine's own data, or the sheet's number kept here as a default. */
export type AvgSource = 'live' | 'default' | 'changed';
export interface CalcAverage { key: AvgKey; label: string; value: number; kind: 'pct' | 'money' | 'number'; source: AvgSource; note: string; unknown?: string }
export type AvgKey = 'openRate' | 'replyRate' | 'interestedRate' | 'bookedRate' | 'showRate' | 'closeRate'
  | 'inboxPrice' | 'emailsPerInbox' | 'dataPerEmail' | 'replyHandling' | 'domainYear';

/** The sheet's numbers, kept as fixed defaults (the calculator never reads the sheet). */
export const CALC_DEFAULTS: Record<AvgKey, number> = {
  openRate: 0.5, replyRate: 0.03, interestedRate: 0.15, bookedRate: 0.2,
  showRate: 0.8, closeRate: 0.3,
  // replyHandling has no default: it is measured (replyCost.ts) or UNKNOWN (0 here only so the type is complete; never used as a price).
  inboxPrice: 2.875, emailsPerInbox: 210, dataPerEmail: 0.0085, replyHandling: 0, domainYear: 3.09,
};
/** The four inputs next to the main one (the sheet's yellow cells), with the sheet's example values as defaults. */
export interface CalcInputs { mode: CalcMode; amount: number; costPerService: number; ltvMonths: number; businessNetRate: number; ownerTakeRate: number }
export const INPUT_DEFAULTS: CalcInputs = { mode: 'meetings', amount: 7, costPerService: 1338, ltvMonths: 12, businessNetRate: 0.6, ownerTakeRate: 0.3 };

const LABEL: Record<AvgKey, { label: string; kind: CalcAverage['kind'] }> = {
  openRate: { label: 'Open rate', kind: 'pct' }, replyRate: { label: 'Reply rate (of opened)', kind: 'pct' },
  interestedRate: { label: 'Interested (of replies)', kind: 'pct' }, bookedRate: { label: 'Booked a meeting (of interested)', kind: 'pct' },
  showRate: { label: 'Show rate', kind: 'pct' }, closeRate: { label: 'Close rate (of shows)', kind: 'pct' },
  inboxPrice: { label: 'Price per inbox a month', kind: 'money' }, emailsPerInbox: { label: 'Emails per inbox a month', kind: 'number' },
  dataPerEmail: { label: 'List + verification per email', kind: 'money' }, replyHandling: { label: "Reply handling per reply (Echo's AI cost)", kind: 'money' },
  domainYear: { label: 'Domain cost a year', kind: 'money' },
};
export const AVG_ORDER: AvgKey[] = ['openRate', 'replyRate', 'interestedRate', 'bookedRate', 'showRate', 'closeRate', 'inboxPrice', 'emailsPerInbox', 'dataPerEmail', 'replyHandling', 'domainYear'];

/** Dulcy's margin by monthly email volume (the sheet's IFS). Pure. */
export function marginFor(emails: number): number {
  if (emails <= 50_000) return 0.7;
  if (emails <= 100_000) return 0.6;
  if (emails <= 200_000) return 0.55;
  if (emails <= 300_000) return 0.5;
  if (emails <= 500_000) return 0.4;
  return 0.35;
}
/** Google Sheets ROUND(x, -1): to the nearest 10, halves away from zero. Pure. */
const round10 = (x: number) => Math.sign(x) * Math.round(Math.abs(x) / 10) * 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
/** One decimal, to the nearest (1.68 → 1.7): new clients are never rounded down to whole clients (Alex 2026-11-29). */
export const r1 = (x: number) => Math.round(x * 10 + 1e-9) / 10;

export interface CalcLine { key: string; label: string; value: number | null; kind: 'money' | 'number' | 'pct'; note?: string }
export interface CalcResult {
  inputs: CalcInputs; averages: CalcAverage[];
  /** The funnel, top to bottom: emails → opened → replies → interested → meetings → shows → new clients. */
  funnel: CalcLine[];
  /** What it takes: emails, inboxes, domains. */
  volume: CalcLine[];
  /** Dulcy's side: cost, margin, price, take. */
  dulcy: CalcLine[];
  /** The client's side: what they pay and what they make. */
  client: CalcLine[];
  /** A line when an input or an average makes the chain impossible (a 0% rate). */
  problem: string;
}

/** The calculator. averages = the values to use (live or default) by key. Pure. */
export function priceCalc(raw: Partial<CalcInputs>, averages: CalcAverage[]): CalcResult {
  const num = (v: unknown, d: number, lo: number, hi: number) => { const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
  const inputs: CalcInputs = {
    mode: raw.mode === 'clients' ? 'clients' : 'meetings',
    amount: num(raw.amount, INPUT_DEFAULTS.amount, 0, 10_000),
    costPerService: num(raw.costPerService, INPUT_DEFAULTS.costPerService, 0, 10_000_000),
    ltvMonths: num(raw.ltvMonths, INPUT_DEFAULTS.ltvMonths, 0, 600),
    businessNetRate: num(raw.businessNetRate, INPUT_DEFAULTS.businessNetRate, 0, 1),
    ownerTakeRate: num(raw.ownerTakeRate, INPUT_DEFAULTS.ownerTakeRate, 0, 1),
  };
  const a = (k: AvgKey) => averages.find((x) => x.key === k)?.value ?? CALC_DEFAULTS[k];
  const emailFunnel = a('openRate') * a('replyRate') * a('interestedRate') * a('bookedRate');
  const salesFunnel = a('showRate') * a('closeRate');
  let problem = '';
  let meetings: number, clients: number;
  if (inputs.mode === 'clients') {
    clients = inputs.amount;
    meetings = salesFunnel > 0 ? clients / salesFunnel : 0;
    if (salesFunnel <= 0 && clients > 0) problem = 'A show or close rate of 0% means no number of meetings makes a client.';
  } else {
    meetings = inputs.amount;
    clients = r1(meetings * salesFunnel);
  }
  const emails = emailFunnel > 0 ? meetings / emailFunnel : 0;
  if (emailFunnel <= 0 && meetings > 0) problem ||= 'An open, reply, interested or booked rate of 0% means no number of emails books a meeting.';
  const opened = emails * a('openRate'), replies = opened * a('replyRate'), interested = replies * a('interestedRate');
  const shows = meetings * a('showRate');
  const inboxes = a('emailsPerInbox') > 0 ? emails / a('emailsPerInbox') : 0;
  const domains = inboxes / 2;
  const perEmail = (a('emailsPerInbox') > 0 ? a('inboxPrice') / a('emailsPerInbox') : 0) + a('dataPerEmail');
  const rh = averages.find((x) => x.key === 'replyHandling');
  const replyUnknown = !rh || (rh.source !== 'changed' && !!rh.unknown) ? (rh?.unknown || 'not measured yet') : '';
  const sendCost = perEmail * emails, replyCost = replyUnknown ? 0 : replies * a('replyHandling'), domainCost = (domains * a('domainYear')) / 12;
  const cost = sendCost + replyCost + domainCost;
  const margin = marginFor(emails);
  const price = cost / (1 - margin);
  const take = price - cost;
  const pays = round10(price * 1.035);
  const revenue = inputs.costPerService * clients;
  const net = revenue - pays;
  const ceil = (x: number) => Math.ceil(x - 1e-9);
  return {
    inputs, averages, problem,
    funnel: [
      { key: 'emails', label: 'Emails sent a month', value: Math.round(emails), kind: 'number' },
      { key: 'opened', label: 'Opened', value: Math.round(opened), kind: 'number' },
      { key: 'replies', label: 'Replies', value: Math.round(replies), kind: 'number' },
      { key: 'interested', label: 'Interested', value: Math.round(interested), kind: 'number' },
      { key: 'meetings', label: 'Meetings booked', value: r2(meetings), kind: 'number' },
      { key: 'shows', label: 'Showed up', value: r2(shows), kind: 'number' },
      { key: 'clients', label: 'New clients a month', value: inputs.mode === 'meetings' ? clients : r2(clients), kind: 'number', ...(inputs.mode === 'meetings' ? { note: 'meetings × show rate × close rate, one decimal' } : {}) },
    ],
    volume: [
      { key: 'inboxes', label: 'Inboxes needed', value: ceil(inboxes), kind: 'number', note: `emails ÷ ${a('emailsPerInbox')} a month` },
      { key: 'domains', label: 'Domains needed', value: ceil(domains), kind: 'number', note: '2 inboxes per domain' },
      { key: 'perEmail', label: 'Cost per email sent', value: Math.round(perEmail * 10_000) / 10_000, kind: 'money', note: 'inbox price ÷ emails per inbox + list and verification' },
    ],
    dulcy: [
      { key: 'cost', label: 'Dulcy cost a month', value: r2(cost), kind: 'money', note: replyUnknown ? `sending ${r2(sendCost)} + domains ${r2(domainCost)}; reply handling UNKNOWN (${replyUnknown}), not in this cost` : `sending ${r2(sendCost)} + reply handling ${r2(replyCost)} (${Math.round(replies)} replies × Echo's cost per reply) + domains ${r2(domainCost)}` },
      { key: 'margin', label: 'Dulcy margin', value: margin, kind: 'pct', note: 'by emails a month: 70% up to 50k, then 60 / 55 / 50 / 40 / 35%' },
      { key: 'price', label: "Dulcy's price", value: r2(price), kind: 'money', note: 'cost ÷ (1 − margin)' },
      { key: 'take', label: 'What Dulcy makes a month', value: r2(take), kind: 'money', note: 'price − cost' },
    ],
    client: [
      { key: 'pays', label: 'Client pays a month', value: pays, kind: 'money', note: "Dulcy's price + 3.5%, to the nearest $10" },
      { key: 'perMeeting', label: 'Cost per meeting', value: meetings > 0 ? r2(pays / meetings) : null, kind: 'money' },
      { key: 'revenue', label: 'Client revenue a month', value: r2(revenue), kind: 'money', note: 'cost per service × new clients' },
      { key: 'ltv', label: 'Lifetime value added a month', value: r2(inputs.costPerService * inputs.ltvMonths * clients), kind: 'money', note: `cost per service × ${inputs.ltvMonths} months × new clients` },
      { key: 'roi', label: 'Return on what they pay', value: pays > 0 ? Math.round((revenue / pays) * 10_000) / 10_000 : null, kind: 'pct', note: 'client revenue ÷ what they pay' },
      { key: 'net', label: 'Client net profit from Dulcy', value: r2(net), kind: 'money', note: 'client revenue − what they pay' },
      { key: 'businessNet', label: 'Business net profit', value: r2(net * inputs.businessNetRate), kind: 'money', note: `net profit × ${Math.round(inputs.businessNetRate * 100)}%` },
      { key: 'ownerTake', label: 'Owner take-home', value: r2(net * inputs.ownerTakeRate), kind: 'money', note: `net profit × ${Math.round(inputs.ownerTakeRate * 100)}%` },
    ],
  };
}

// ---------- the averages: the engine's own numbers where it has them ----------
export interface EmailTotals { sent: number; replies: number; interested: number; booked: number; campaigns: number }
export interface SalesTotals { pastCalls: number; showed: number; qualified: number; signed: number; days: number }
/** Below this many, a live rate is too thin to replace the default. */
export const MIN_SAMPLE = 5;
/**
 * The averages: live where the engine has enough of its own data, else the sheet's default. Pure.
 * email: all clients' campaigns (Airtable Campaigns: sent, replies, interested, meetings booked);
 * sales: Dulcy's own Sales Data (show = showed of past calls, close = signed of shows);
 * inboxPrice: Dulcy's Cheap Inboxes price (RULES 2026-11-28), when given.
 * replyCost: Echo's measured AI cost per reply handled (replyCost.ts); without it (or while it is UNKNOWN) the
 * reply-handling line is UNKNOWN and left out of Dulcy's cost, never a made-up price.
 */
export function calcAverages(email: EmailTotals | null, sales: SalesTotals | null, inboxPrice?: number, replyCost?: { value: number | null; unknown: string; note: string }): CalcAverage[] {
  const pctTxt = (x: number) => `${Math.round(x * 1000) / 10}%`;
  const out = new Map<AvgKey, CalcAverage>();
  const put = (key: AvgKey, value: number, source: AvgSource, note: string) => out.set(key, { key, ...LABEL[key], value, source, note });
  for (const k of AVG_ORDER) put(k, CALC_DEFAULTS[k], 'default', 'default: a fixed number until the engine has its own');
  put('openRate', CALC_DEFAULTS.openRate, 'default', 'default: opens are not tracked on Dulcy campaigns');
  if (email && email.sent >= 1000 && email.replies >= MIN_SAMPLE) {
    const perSent = email.replies / email.sent;
    put('replyRate', Math.min(1, perSent / CALC_DEFAULTS.openRate), 'live', `${email.replies.toLocaleString('en-US')} replies of ${email.sent.toLocaleString('en-US')} emails (${pctTxt(perSent)} of sent) across ${email.campaigns} campaigns, shown per opened email`);
  }
  if (email && email.replies >= MIN_SAMPLE && email.interested > 0) put('interestedRate', Math.min(1, email.interested / email.replies), 'live', `${email.interested} interested of ${email.replies} replies`);
  if (email && email.interested >= MIN_SAMPLE && email.booked > 0) put('bookedRate', Math.min(1, email.booked / email.interested), 'live', `${email.booked} meetings of ${email.interested} interested`);
  if (sales && sales.pastCalls >= MIN_SAMPLE) put('showRate', sales.showed / sales.pastCalls, 'live', `${sales.showed} of ${sales.pastCalls} past calls showed (Dulcy's own, last ${sales.days} days)`);
  if (sales && sales.showed >= MIN_SAMPLE) put('closeRate', Math.min(1, sales.signed / sales.showed), 'live', `${sales.signed} of ${sales.showed} shows signed`);
  if (inboxPrice !== undefined && inboxPrice > 0) put('inboxPrice', inboxPrice, 'live', "Dulcy's Cheap Inboxes price (RULES 2026-11-28)");
  if (replyCost && replyCost.value !== null && !replyCost.unknown) put('replyHandling', replyCost.value, 'live', replyCost.note);
  else {
    const why = replyCost?.unknown || 'Echo\'s AI cost per reply is not measured yet';
    out.set('replyHandling', { key: 'replyHandling', ...LABEL.replyHandling, value: 0, source: 'default', note: `UNKNOWN: ${why}`, unknown: why });
  }
  return AVG_ORDER.map((k) => out.get(k)!);
}
/** The owner's own change to an average (typed on the screen) replaces it for that view only. Pure. */
export function withOverrides(avgs: CalcAverage[], over: Record<string, unknown> = {}): CalcAverage[] {
  return avgs.map((x) => {
    const v = Number(over[x.key]);
    const ok = Number.isFinite(v) && v >= 0 && (x.kind === 'pct' ? v <= 1 : v <= 1_000_000) && !(x.key === 'emailsPerInbox' && v === 0);
    const was = x.unknown ? 'UNKNOWN' : `${x.source === 'live' ? 'live' : 'the default'} ${x.kind === 'pct' ? `${Math.round(x.value * 1000) / 10}%` : x.value}`;
    return ok && over[x.key] !== '' && over[x.key] !== null && over[x.key] !== undefined ? { ...x, value: v, source: 'changed' as const, unknown: undefined, note: `changed here (was ${was})` } : x;
  });
}

/** Dulcy's own Sales Data over the last `days`: past calls (canceled left out), showed, qualified, signed. Pure. */
export function salesTotalsOf(deals: Pick<Deal, 'salesRec' | 'callDate' | 'airtableStage' | 'stages'>[], today: string, days = 365): SalesTotals {
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const past = deals.filter((d) => d.salesRec && d.callDate && d.callDate >= from && d.callDate < today && d.airtableStage !== 'Canceled');
  const showed = past.filter((d) => d.stages.showed), qualified = showed.filter((d) => d.stages.qualified);
  return { pastCalls: past.length, showed: showed.length, qualified: qualified.length, signed: showed.filter((d) => d.stages.signed).length, days };
}
/** Dulcy's price per inbox a month (RULES 2026-11-28: Cheap Inboxes discount). The sheet's line used $2.875. */
export const DULCY_INBOX_PRICE = 2.5;

/** GET/POST /sales/pricing: the calculator with the engine's averages (campaigns + Sales Data), the owner's inputs and changes. */
export async function calculatorView(x: {
  at: Pick<HqAirtable, 'list'>; db: Db; deals: Deal[]; today: string; body?: { inputs?: Partial<CalcInputs>; averages?: Record<string, unknown> };
  /** Claude prices (engine config) for Echo's cost per reply; missing = that cost is UNKNOWN. */
  prices?: Config['claudePrices'];
}): Promise<CalcResult & { readAt: string; emailError: string }> {
  let email: EmailTotals | null = null; let emailError = '';
  try { email = emailTotalsOf(buildRows(await cachedCampaigns(x.at, x.db))); }
  catch (e) { emailError = String((e as Error).message ?? e).slice(0, 200); }
  const reply = await echoReplyCost(x.db, x.prices ?? {}).catch((e) => ({ value: null, unknown: `Echo's usage could not be read (${String((e as Error).message ?? e).slice(0, 120)})`, note: '' }));
  const avgs = withOverrides(calcAverages(email, salesTotalsOf(x.deals, x.today), DULCY_INBOX_PRICE, reply), x.body?.averages ?? {});
  return { ...priceCalc(x.body?.inputs ?? {}, avgs), readAt: new Date().toISOString(), emailError };
}

/** All clients' campaigns that sent (test campaigns left out): sent, replies, interested, meetings booked. Pure. */
export function emailTotalsOf(rows: { sent: number; replies: number; interested: number; booked: number; test?: boolean }[]): EmailTotals {
  const xs = rows.filter((r) => !r.test && r.sent > 0);
  const sum = (k: 'sent' | 'replies' | 'interested' | 'booked') => xs.reduce((a, r) => a + (Number.isFinite(r[k]) ? r[k] : 0), 0);
  return { sent: sum('sent'), replies: sum('replies'), interested: sum('interested'), booked: sum('booked'), campaigns: xs.length };
}
