// Ledger bills pay-per-qualified-call clients (Alex 2026-12-01). Replaces the unfinished n8n workflow DulcyPPCInvoice01
// (never worked; left untouched).
//
// Who: ONLY clients whose current agreement is pay per lead ("Pay Per Qualified Call": Workspace IDs Pay Per Call
//   Eligible = 1, or every Current Agreement Type is Pay Per Qualified Call). Read every run, never a hard-coded list.
//   Retainer clients ("Monthly Investment"), clients with no agreement linked, and inactive clients are never touched.
// When: the client's agreement (Billing Cadence / Monthly Billing Day / Short Month Policy, else the Billing Terms Source
//   text). Weekly Friday = the calls Saturday..Friday; monthly on day N = the calls after the last billing day through day
//   N (the last day of a short month). Unreadable = UNKNOWN on the card: no invoice (never guess the money).
// What: each booked meeting (Emails row with a call day in the period) at the client's Billing Rate, billed at most once
//   ever (ppc_billed_calls), minus: no-shows (never billed; listed), calls Cole confirms unqualified from the recording,
//   calls already settled in the old billing records (Call Invoice Coverage), duplicates, calls not held yet.
//   Marked "unqualified" with a link → Cole decides (ppcReview.ts); Cole can't open it → billed by default, flagged.
//   Marked "unqualified" with no link → billed, and the card says why (the client can send the link to dispute).
// Output: a Xero DRAFT invoice (one line per billable call), a hidden Client Invoices row (Batch Reference "engine:ppc:…"),
//   and ONE Ledger card per client per period. Nothing is sent and no money moves before Alex's ✅:
//     Wise / bank → ✅ approves the Xero invoice and emails it from Alex's Gmail (To / Cc from the agreement records).
//     Commas (card on file) → no charge API: the card says "Charge $X in Commas, then ✅ (Mark paid)"; ✅ records the
//       payment in Xero and sends the invoice. Ledger never charges.
//     Ramp (the client's vendor portal) → ✅ approves it in Xero; the PDF is uploaded to Ramp by hand, never emailed.
//   The ✅ step (ledger.ppc_send) is a dry run until it is in LIVE_STAGES. PPC_BILLING=on switches on the drafts.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { XeroClient } from '../providers/xero.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { EF, EMAILS, BK, RA } from './emailsFields.js';
import { CALL_FEEDBACK_T, FEEDBACK_FIELDS } from '../hq/callFeedback.js';
import type { CallReview, CallReviewer } from './ppcReview.js';

type At = { list(t: string, formula: string, fields: string[], max?: number): Promise<AirtableRecord[]>; create(t: string, f: Record<string, unknown>): Promise<string>; update(t: string, id: string, f: Record<string, unknown>): Promise<void>; get?(t: string, id: string, fields: string[]): Promise<AirtableRecord | null> };

export const PPC = {
  billStage: 'ledger.ppc_bill', sendStage: 'ledger.ppc_send',
  sendAction: 'Send PPC Invoice', paidAction: 'Mark PPC Invoice Paid',
  agreement: 'Pay Per Qualified Call', retainer: 'Monthly Investment',
  tz: 'America/New_York', billTime: '17:00',
  /** The schedule only bills a period that ended this recently (no backfill of old periods). */
  catchUpDays: 3,
} as const;

// ---------- records ----------
export const WS_T = 'tblcjRBGJEWh5KgOt';
export const WSF = {
  name: 'fld48x6Yg3v6RP30W', status: 'fldSr8KQs90Uk2d26', wsId: 'fldO0DrfcpgxtpBw5', brand: 'fldTHTrYh0GCFeBLG',
  agreement: 'fldsGYHaXaTcyo9Yy', agreementType: 'fldYdJ6BXOG3e0x2D', eligible: 'fldhNEWSO9X1m4Z7U', billingReady: 'fldrrcUzyBCZ7LooW',
  rate: 'fldgNhqHaOQjHYTYN', currency: 'fldNR6ftwgLzJcidj', terms: 'fldn7mo7EJdiN9JHz', billingEmail: 'fld2wJOvMqJjLEYVW', xeroContact: 'fldIZyOTDcNAz2llX',
  hold: 'fldyLY0UhK7CB63Jv', cadence: 'flduUWPYo44X78eXc', monthDay: 'fldCnylScu8v8SabN', time: 'fldrlhNv9oo4DsfrM', tz: 'fld5q6H7UnURsC0j4',
  shortMonth: 'fldr7eQPnU7VDmoko', route: 'fldPi4JjLMmOVkQTM', routeNotes: 'fld9KOGQFlzymOeHH', dueDays: 'fldNv3tdYjYLSMlzQ',
} as const;
/** Call Invoice Coverage: the old per-call billing records (the n8n opening baseline of 2026-11-01). */
export const COVERAGE_T = 'tblz862FFd4SlDwG1';
export const COVF = { id: 'fld2XzMF3BoWoDr6M', client: 'fld9cSntjeUOAE6tS', source: 'fldqJ1QnDNEK2IMxc', status: 'fldg8DjPHmdnYonxl', invoice: 'fldCKVirmtrr3DvtA' } as const;
/** Coverage statuses that mean "already settled": never billed again by the engine. */
export const SETTLED = ['Excluded', 'Invoiced', 'Reserved', 'Credited', 'Credit Pending'];
export const CLIENT_INVOICES_T = 'tblxGQqMzeEu23iHi';
export const CIF = {
  id: 'fldSTgGRokNJwZp7a', amount: 'fld9hZw9TzROZKmQc', date: 'fldl4ud7hTdlXsSSZ', type: 'fld4EjkIMQbPrW5I3', client: 'fldsMWMdN7B4YkMo8', hide: 'fldpryfkY1uVbeTaL',
  start: 'fldnQ3R7szCzSEIcJ', end: 'fldWpHlYz7BNZK0JN', calls: 'flduAMBy7r7P31SuI', currency: 'fldIgatj1KUro6wXk', batch: 'fldTPqZZ9Ebs0d2D3',
  xeroId: 'fldYJ9Ye5xs0otDeE', xeroLink: 'fldjhUHG6Ittk4W4C', status: 'fldNJY30aY5EZweAX', sentAt: 'fldxeexsyPlw3nccF', evidence: 'fldjVBZoEBSKbnGvF',
} as const;
/** Emails fields for the booked meetings. */
export const MF = { lead: EF.leadName, email: EF.leadEmail, company: EF.company, stage: EF.stage, callDay: BK.callDate, bookedAt: BK.meetingBookedAt, clients: RA.clients, bison: EF.workspace, feedback: 'fld3YSJ9JV7976gYP', dnc: EF.dnc } as const;

const s = (v: unknown): string => (Array.isArray(v) ? v.map(s).filter(Boolean).join(', ') : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const list = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(list) : v && typeof v === 'object' && 'valuesByLinkedRecordId' in (v as any) ? Object.values((v as any).valuesByLinkedRecordId).flatMap(list) : s(v) ? [s(v)] : []);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : String((x as any)?.id ?? ''))).filter(Boolean) : []);
const num = (v: unknown): number | null => { const n = typeof v === 'number' ? v : Number(s(v)); return s(v) !== '' && Number.isFinite(n) ? n : null; };

export interface PpcClient {
  rec: string; name: string; brand: string; wsId: number | null; active: boolean;
  agreementTypes: string[]; eligibleFlag: boolean; billingReady: boolean;
  rate: number | null; currency: string; terms: string; billingEmail: string; xeroContactId: string; hold: string;
  cadenceField: string; monthDay: number | null; time: string; tz: string; shortMonth: string; route: string; routeNotes: string; dueDays: number | null;
}
export function toClient(r: AirtableRecord): PpcClient {
  const f = r.fields;
  return {
    rec: r.id, name: s(f[WSF.name]), brand: s(f[WSF.brand]), wsId: num(f[WSF.wsId]), active: s(f[WSF.status]) === 'Active',
    agreementTypes: list(f[WSF.agreementType]), eligibleFlag: num(f[WSF.eligible]) === 1, billingReady: f[WSF.billingReady] === true,
    rate: num(f[WSF.rate]), currency: s(f[WSF.currency]).toUpperCase(), terms: s(f[WSF.terms]), billingEmail: s(f[WSF.billingEmail]), xeroContactId: s(f[WSF.xeroContact]), hold: s(f[WSF.hold]),
    cadenceField: s(f[WSF.cadence]), monthDay: num(f[WSF.monthDay]), time: s(f[WSF.time]), tz: s(f[WSF.tz]), shortMonth: s(f[WSF.shortMonth]), route: s(f[WSF.route]), routeNotes: s(f[WSF.routeNotes]), dueDays: num(f[WSF.dueDays]),
  };
}

// ---------- who is billed per call (pure) ----------
export type Engagement = 'ppc' | 'retainer' | 'none' | 'mixed';
/** Per-call billing runs ONLY for a pay-per-lead agreement (Alex 2026-12-01). Pure. */
export function engagementOf(c: PpcClient): { kind: Engagement; why: string } {
  if (!c.active) return { kind: 'none', why: 'inactive client' };
  const types = c.agreementTypes.map((t) => t.trim()).filter(Boolean);
  const ppc = types.filter((t) => t === PPC.agreement).length;
  if (c.eligibleFlag || (types.length && ppc === types.length)) return { kind: 'ppc', why: `current agreement: ${PPC.agreement}` };
  if (!types.length) return { kind: 'none', why: 'no current agreement is linked on the client record, so its type is UNKNOWN: no per-call billing' };
  if (!ppc) return { kind: 'retainer', why: `current agreement: ${[...new Set(types)].join(', ')} (retainer): never billed per call` };
  return { kind: 'mixed', why: `${types.length} current agreements (${types.join(', ')}): UNKNOWN which one applies, so no per-call billing` };
}

// ---------- dates (pure) ----------
export const plus = (ymd: string, days: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const dow = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (n: number) => String(n).padStart(2, '0');
export const dayIn = (t: number | Date, tz: string = PPC.tz) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz });
const minutesIn = (t: Date, tz: string) => { const [h, m] = t.toLocaleTimeString('en-GB', { timeZone: tz, hour12: false }).split(':').map(Number); return (h % 24) * 60 + (m || 0); };
export const short = (ymd: string) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : ymd || 'date UNKNOWN');

export type Cadence = { kind: 'weekly' } | { kind: 'monthly'; day: number; lastDay: boolean } | { kind: 'unknown' };
/** The billing cadence from the agreement's billing fields, else its billing terms text. Pure. */
export function cadenceOf(c: PpcClient): { cadence: Cadence; source: string } {
  const t = c.terms;
  const lastDay = /last day/i.test(c.shortMonth) || /last day/i.test(t);
  if (/weekly/i.test(c.cadenceField) && /friday/i.test(c.cadenceField)) return { cadence: { kind: 'weekly' }, source: `billing cadence "${c.cadenceField}"` };
  if (/monthly/i.test(c.cadenceField) && c.monthDay && c.monthDay >= 1 && c.monthDay <= 31) return { cadence: { kind: 'monthly', day: c.monthDay, lastDay }, source: `billing cadence "Monthly", day ${c.monthDay}${lastDay ? ', short months on the last day' : ''}` };
  if (/\bweekly\b[^.;]*\bfriday\b|\bevery friday\b/i.test(t)) return { cadence: { kind: 'weekly' }, source: 'billing terms: weekly Friday' };
  const m = /\bmonthly on (?:day |the )?(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(t);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 31) return { cadence: { kind: 'monthly', day: Number(m[1]), lastDay }, source: `billing terms: monthly on day ${m[1]}` };
  return { cadence: { kind: 'unknown' }, source: 'UNKNOWN: the agreement records give no billing day' };
}

export interface Period { start: string; end: string; label: string }
const monthName = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** The monthly period that ends in month y-m. Pure. */
export function monthPeriod(day: number, y: number, m: number): Period {
  const endOf = (yy: number, mm: number) => `${yy}-${pad(mm)}-${pad(Math.min(day, daysIn(yy, mm)))}`;
  const end = endOf(y, m);
  const prev = m === 1 ? endOf(y - 1, 12) : endOf(y, m - 1);
  return { start: plus(prev, 1), end, label: monthName(end) };
}
/** The week (Saturday..Friday) whose Friday is on or after the day. Pure. */
export function weekPeriod(ymd: string): Period {
  const end = plus(ymd, (5 - dow(ymd) + 7) % 7);
  return { start: plus(end, -6), end, label: `week ending Fri ${short(end)}` };
}
/** The last period that has closed by `now` (its end day passed, or it is the end day and past the billing time). Pure. */
export function lastClosed(cad: Cadence, now: Date, c: Pick<PpcClient, 'tz' | 'time'> = { tz: '', time: '' }): Period | null {
  const tz = c.tz || PPC.tz;
  const today = dayIn(now, tz);
  const [hh, mm] = (/^\d{1,2}:\d{2}$/.test(c.time) ? c.time : PPC.billTime).split(':').map(Number);
  const pastCutoff = minutesIn(now, tz) >= hh * 60 + mm;
  if (cad.kind === 'weekly') {
    const fri = plus(today, -((dow(today) - 5 + 7) % 7));
    return weekPeriod(fri === today && !pastCutoff ? plus(fri, -7) : fri);
  }
  if (cad.kind === 'monthly') {
    const [y, m] = today.split('-').map(Number);
    const p = monthPeriod(cad.day, y, m);
    if (p.end < today || (p.end === today && pastCutoff)) return p;
    return m === 1 ? monthPeriod(cad.day, y - 1, 12) : monthPeriod(cad.day, y, m - 1);
  }
  return null;
}
/** The period Alex named: --period YYYY-MM (monthly) or --week YYYY-MM-DD (weekly). Pure. */
export function namedPeriod(cad: Cadence, o: { period?: string; week?: string }): Period | { error: string } {
  if (cad.kind === 'unknown') return { error: 'billing cadence UNKNOWN' };
  if (o.period) {
    const m = /^(\d{4})-(\d{2})$/.exec(o.period);
    if (!m) return { error: '--period is YYYY-MM' };
    if (cad.kind === 'weekly') return { error: 'this client is billed weekly: use --week YYYY-MM-DD' };
    return monthPeriod(cad.day, Number(m[1]), Number(m[2]));
  }
  if (o.week) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.week)) return { error: '--week is YYYY-MM-DD' };
    if (cad.kind === 'monthly') return { error: 'this client is billed monthly: use --period YYYY-MM' };
    return weekPeriod(o.week);
  }
  return { error: 'no period' };
}

// ---------- payment and recipients (pure) ----------
export type Mode = 'email' | 'commas' | 'ramp' | 'unknown';
export interface Payment { method: string; mode: Mode; source: string }
const squash = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
/** The processor column of the P/L sheet snapshot (company/client-pricing-and-goals-*.md) for this client, or ''. Pure. */
export function plProcessor(snapshot: string, c: Pick<PpcClient, 'name' | 'brand'>): string {
  const names = [c.name, c.brand].map(squash).filter((x) => x.length >= 4);
  for (const line of snapshot.split('\n')) {
    if (!/^\|/.test(line) || /^\|\s*-/.test(line)) continue;
    const cells = line.split('|').map((x) => x.trim());
    const who = cells[1] ?? '';
    const parts = who.split(/[/(]/).map(squash).filter((x) => x.length >= 4);
    if (!parts.some((p) => names.some((n) => n.includes(p) || p.includes(n)))) continue;
    const proc = cells.find((x) => /\d(st|nd|rd|th)\s*\/\s*\w+/i.test(x));
    if (proc) return proc.split('/').slice(1).join('/').trim();
  }
  return '';
}
/** How the client pays, from the agreement records, else the P/L snapshot; UNKNOWN otherwise. Pure. */
export function paymentOf(c: PpcClient, plSnapshot = ''): Payment {
  if (/ramp/i.test(c.route)) return { method: 'Ramp', mode: 'ramp', source: 'invoice route "Ramp" on the client record' };
  const text = [c.terms, c.routeNotes, c.hold].join(' ');
  const pick = (t: string, source: string): Payment | null => {
    if (/\bcommas\b|\bfanbasis\b/i.test(t)) return { method: 'Commas', mode: 'commas', source };
    if (/\bwise\b/i.test(t)) return { method: 'Wise', mode: 'email', source };
    if (/\bbank( transfer)?\b|\bach\b|\bwire\b/i.test(t)) return { method: 'Bank', mode: 'email', source };
    return null;
  };
  return pick(text, 'billing terms on the client record')
    ?? pick(plProcessor(plSnapshot, c), 'P/L sheet (Nov 17 snapshot)')
    ?? { method: 'UNKNOWN', mode: 'unknown', source: 'no payment method in the agreement records' };
}
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** To / Cc from the invoice delivery notes ("To a@x … Cc b@x plus c@x"), else the Billing Email. Pure. */
export function recipientsOf(c: Pick<PpcClient, 'routeNotes' | 'billingEmail'>): { to: string[]; cc: string[]; source: string } {
  const n = c.routeNotes;
  // Cc is the first "Cc" AFTER "To": an earlier "CC" in prose ("exact CC semantics") must not end the To list.
  const toAt = n.search(/\bTo\b/); const ccRel = toAt >= 0 ? n.slice(toAt).search(/\bCc\b/i) : -1; const ccAt = ccRel >= 0 ? toAt + ccRel : -1;
  if (toAt >= 0) {
    const toPart = n.slice(toAt, ccAt > toAt ? ccAt : undefined);
    const to = [...new Set((toPart.match(EMAIL_RE) ?? []).map((x) => x.toLowerCase()))];
    const ccPart = ccAt > toAt ? n.slice(ccAt).split(/\.\s/)[0] : '';
    const cc = [...new Set((ccPart.match(EMAIL_RE) ?? []).map((x) => x.toLowerCase()))].filter((x) => !to.includes(x));
    if (to.length) return { to, cc, source: 'invoice delivery notes on the client record' };
  }
  if (c.billingEmail && new RegExp(`^${EMAIL_RE.source}$`).test(c.billingEmail)) return { to: [c.billingEmail.toLowerCase()], cc: [], source: 'billing email on the client record' };
  return { to: [], cc: [], source: 'UNKNOWN: no billing contact in the agreement records' };
}

// ---------- calls (pure) ----------
export interface Feedback { rec: string; status: string; notes: string; link: string; newDate: string; created: string }
export interface PpcCall { emailRec: string; lead: string; email: string; company: string; day: string; dayFrom: 'call' | 'booked'; feedback: Feedback | null; clientConflict: string }
export type Exclusion = 'no_show' | 'unqualified' | 'billed' | 'settled' | 'duplicate' | 'not_held' | 'rescheduled' | 'not_tracked' | 'other_client';
export interface Judged { call: PpcCall; bill: boolean; why: string; excluded?: Exclusion; flag?: string; review?: CallReview }

/** A reason in the client's note that is NOT an ICP miss ("can't afford", "didn't close", "not now"). Pure. */
export function notIcpReason(notes: string): string {
  const m = /(can'?t|cannot|couldn'?t|could not) afford|too expensive|over (their|the) budget|price|pricing|didn'?t (close|buy|sign)|did not (close|buy|sign)|not (ready|interested)( (right )?now| at the moment| yet)?|not now|bad timing|timing|next (quarter|year|month)|went quiet|ghost(ed)?|no follow.?up/i.exec(notes);
  return m ? m[0] : '';
}
const who = (c: PpcCall) => `${c.lead || c.email || 'unknown name'}${c.company ? `, ${c.company}` : ''}`;

/**
 * Bill or not, and why, for one booked meeting. `review` = Cole's verdict when the client marked it unqualified and
 * gave a link. Pure.
 */
export function judgeCall(call: PpcCall, x: { period: Period; today: string; billed?: string; settled?: string; review?: CallReview | null }): Judged {
  const f = call.feedback; const st = (f?.status ?? '').toLowerCase();
  if (call.clientConflict) return { call, bill: false, excluded: 'other_client', why: `the row points at two clients (${call.clientConflict}): check it before billing` };
  if (x.billed) return { call, bill: false, excluded: 'billed', why: `already billed (${x.billed})` };
  if (x.settled) return { call, bill: false, excluded: 'settled', why: `already settled in the old billing records (${x.settled})` };
  if (st === 'no show') return { call, bill: false, excluded: 'no_show', why: 'no-show: never billed' };
  if (/don'?t track/.test(st)) return { call, bill: false, excluded: 'not_tracked', why: 'marked "don\'t track this call"' };
  let day = call.day;
  if (st === 'new date' && /^\d{4}-\d{2}-\d{2}/.test(f?.newDate ?? '')) {
    const nd = f!.newDate.slice(0, 10);
    if (nd > x.period.end || nd < x.period.start) return { call, bill: false, excluded: 'rescheduled', why: `moved to ${short(nd)}: billed in that period` };
    day = nd;
  }
  if (day > x.today) return { call, bill: false, excluded: 'not_held', why: `the call is on ${short(day)}, still to come` };
  const c = day === call.day ? call : { ...call, day };
  const dayNote = c.dayFrom === 'booked' ? ' (call day UNKNOWN: booking day used)' : '';
  if (st === 'unqualified') {
    const link = (f?.link ?? '').trim();
    const reason = notIcpReason(f?.notes ?? '');
    const theirs = f?.notes ? ` Their note: "${f.notes.replace(/\s+/g, ' ').slice(0, 140)}".` : '';
    if (!link) {
      return { call: c, bill: true, why: `marked unqualified with no recording link: billed. They can send the recording to dispute it.${reason ? ` Their reason ("${reason}") isn't an ICP miss anyway.` : ''}${theirs}${dayNote}` };
    }
    const r = x.review;
    if (r?.verdict === 'Unqualified') return { call: c, bill: false, excluded: 'unqualified', review: r, why: `Cole reviewed the recording: unqualified. ${r.reason}${r.quote ? ` ("${r.quote}")` : ''}` };
    if (r?.verdict === 'Qualified') return { call: c, bill: true, review: r, why: `marked unqualified; Cole reviewed the recording: fits their ICP, so billable. ${r.reason}${r.quote ? ` ("${r.quote}")` : ''}${dayNote}` };
    return { call: c, bill: true, review: r ?? undefined, flag: `Cole couldn't review the recording for ${who(c)}: ${r?.reason ?? 'not reviewed'}. Billed by default; check it.`, why: `marked unqualified; Cole couldn't open the recording (${r?.reason ?? 'not reviewed'}): billed by default.${dayNote}` };
  }
  if (st === 'qualified') return { call: c, bill: true, why: `client marked it qualified${dayNote}` };
  return { call: c, bill: true, why: `booked meeting, no feedback from the client${dayNote}` };
}

/** The same person on the same day more than once (two Emails rows): the first is kept. Pure. */
export function dedupe(calls: PpcCall[]): { keep: PpcCall[]; dupes: { call: PpcCall; of: PpcCall }[] } {
  const seen = new Map<string, PpcCall>(); const keep: PpcCall[] = []; const dupes: { call: PpcCall; of: PpcCall }[] = [];
  for (const c of [...calls].sort((a, b) => a.day.localeCompare(b.day) || a.emailRec.localeCompare(b.emailRec))) {
    const k = `${(c.email || `${c.lead}|${c.company}`).toLowerCase()}|${c.day}`;
    const prev = seen.get(k);
    if (prev) dupes.push({ call: c, of: prev }); else { seen.set(k, c); keep.push(c); }
  }
  return { keep, dupes };
}

/** The booked meetings of this client in the period from Emails rows (+ their latest Call Feedback). Pure. */
export function callsFrom(rows: AirtableRecord[], feedback: Map<string, Feedback>, c: Pick<PpcClient, 'rec' | 'wsId'>, period: Period, allClients: Map<number, string> = new Map()): PpcCall[] {
  const out: PpcCall[] = [];
  for (const r of rows) {
    const f = r.fields;
    const links = ids(f[MF.clients]); const bison = num(f[MF.bison]);
    const mine = links.length ? links.includes(c.rec) : bison !== null && bison === c.wsId;
    if (!mine) continue;
    const otherBison = bison !== null && c.wsId !== null && bison !== c.wsId && allClients.has(bison) ? allClients.get(bison)! : '';
    const conflict = links.length > 1 ? `${links.length} client links` : otherBison ? `sending workspace is ${otherBison}'s` : '';
    const callDay = s(f[MF.callDay]).slice(0, 10);
    const booked = s(f[MF.bookedAt]);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(callDay) ? callDay : booked ? dayIn(Date.parse(booked)) : '';
    const fbs = ids(f[MF.feedback]).map((id) => feedback.get(id)).filter((x): x is Feedback => !!x).sort((a, b) => b.created.localeCompare(a.created));
    const fb = fbs[0] ?? null;
    const effective = fb && fb.status.toLowerCase() === 'new date' && /^\d{4}-\d{2}-\d{2}/.test(fb.newDate) ? fb.newDate.slice(0, 10) : day;
    if (!day || ((day < period.start || day > period.end) && (effective < period.start || effective > period.end))) continue;
    if (!(s(f[MF.callDay]) || booked || ['Booked Meeting', 'Completed Meeting', 'Closed Deal'].includes(s(f[MF.stage])))) continue;
    out.push({ emailRec: r.id, lead: s(f[MF.lead]), email: s(f[MF.email]).toLowerCase(), company: s(f[MF.company]), day, dayFrom: /^\d{4}-\d{2}-\d{2}$/.test(callDay) ? 'call' : 'booked', feedback: fb, clientConflict: conflict });
  }
  return out;
}

// ---------- the run (what the card shows) ----------
export interface RunView {
  clientRec: string; client: string; period: Period; rate: number | null; currency: string;
  billed: Judged[]; excluded: Judged[]; flags: string[]; total: number | null;
  payment: Payment; recipients: { to: string[]; cc: string[]; source: string }; cadenceSource: string; dueDays: number | null;
  /** Anything that stops a draft (UNKNOWN rate, currency, cadence or Xero contact). */
  blocking: string[]; holds: string[];
  xero?: { id: string; number: string; link: string } | null; runId?: number;
}
export const money = (n: number | null, cur: string) => (n === null ? 'UNKNOWN' : `${cur === 'USD' ? '$' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}${cur === 'USD' ? '' : ` ${cur || 'UNKNOWN currency'}`}`);
/** Wise clients pay from a Wise payment request Alex makes each invoice (Alex 2026-12-02): the card asks for it. Pure. */
export const needsWiseLink = (v: Pick<RunView, 'payment'>): boolean => v.payment.mode === 'email' && /\bwise\b/i.test(v.payment.method);
/** A Wise payment link (wise.com/pay/r/… request or wise.com/pay/me/…), trimmed, or '' if it is not one. Pure. */
export function wiseLinkOf(x: unknown): string {
  const t = String(x ?? '').trim();
  return /^https:\/\/(?:www\.)?wise\.com\/pay\/[A-Za-z0-9/_.-]+$/.test(t) && t.length <= 300 ? t : '';
}
export const xeroLink = (id: string) => `https://go.xero.com/AccountsReceivable/View.aspx?InvoiceID=${encodeURIComponent(id)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What ✅ does, in one plain line per payment mode. Pure. */
export function proposedLine(v: Pick<RunView, 'total' | 'currency' | 'payment' | 'recipients' | 'xero' | 'blocking'>): string {
  if (v.blocking.length) return `Nothing drafted: ${v.blocking.join('; ')}. Fix that and run it again; ✅ on this card sends nothing.`;
  const inv = v.xero?.number ? `Xero invoice ${v.xero.number}` : 'the Xero draft';
  const to = v.recipients.to.length ? `To ${v.recipients.to.join(', ')}${v.recipients.cc.length ? `, Cc ${v.recipients.cc.join(', ')}` : ''}` : '';
  if (v.payment.mode === 'commas') {
    return `Charge ${money(v.total, v.currency)} in Commas (card on file), then tap ✅ (Mark paid): I record the payment on ${inv} and ${to ? `send it ${to}` : 'do NOT send it (billing contact UNKNOWN)'}. I never charge the card myself.`;
  }
  if (v.payment.mode === 'ramp') return `On ✅ I approve ${inv} in Xero. You upload its PDF to their Ramp vendor portal; it is never emailed to them.`;
  if (v.payment.mode === 'email' && to && needsWiseLink(v)) return `Make a ${money(v.total, v.currency)} payment request in Wise, paste its link on this card in HQ, then ✅: I approve ${inv} and email it ${to} with the Wise link (they pay by Wise).`;
  if (v.payment.mode === 'email') return to ? `On ✅ I approve ${inv} and email it ${to} (they pay by ${v.payment.method}).` : `Billing contact UNKNOWN: ✅ sends nothing. Tell me who gets the invoice.`;
  return `Payment method UNKNOWN: ✅ sends nothing. Tell me how they pay (Commas, Wise or bank).`;
}

/** The Ledger card (Decision fields). Plain English, no record-system names. Pure. */
export function cardFields(v: RunView): Record<string, unknown> {
  const head = `${plural(v.billed.length, 'billable call')} in ${v.period.label} (${short(v.period.start)} to ${short(v.period.end)}) at ${money(v.rate, v.currency)} = ${money(v.total, v.currency)}.`;
  const outs = v.excluded.length ? ` ${plural(v.excluded.length, 'call')} not billed (${[...countBy(v.excluded)].map(([k, n]) => `${n} ${k}`).join(', ')}).` : '';
  const callLine = (j: Judged) => `• ${short(j.call.day)} · ${who(j.call)}${v.rate !== null ? ` · ${money(v.rate, v.currency)}` : ''}: ${j.why}`;
  const checked = [
    v.billed.length ? `Billed:\n${v.billed.map(callLine).join('\n')}` : 'Billed: none',
    v.excluded.length ? `Not billed:\n${v.excluded.map((j) => `• ${short(j.call.day)} · ${who(j.call)}: ${j.why}`).join('\n')}` : '',
    v.flags.length ? `Check:\n${v.flags.map((x) => `• ${x}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  const details = [
    v.xero?.id ? `Xero draft: ${v.xero.number || 'no number yet'} ${xeroLink(v.xero.id)}` : 'Xero draft: none',
    `Pays by: ${v.payment.method} (${v.payment.source}).`,
    `Invoice goes to: ${v.recipients.to.length ? `To ${v.recipients.to.join(', ')}${v.recipients.cc.length ? `; Cc ${v.recipients.cc.join(', ')}` : ''}` : 'UNKNOWN'} (${v.recipients.source}).`,
    `Billing period: ${v.cadenceSource}. Due: ${v.dueDays !== null ? `${v.dueDays} days after the invoice date` : 'UNKNOWN (Xero contact default)'}.`,
    ...v.holds,
    v.runId ? `Billing run #${v.runId}. Each call is billed once, ever.` : '',
  ].filter(Boolean).join('\n');
  return {
    [DF.title]: `Bill ${v.client} for ${v.period.label}: ${plural(v.billed.length, 'call')}, ${money(v.total, v.currency)}`.slice(0, 200),
    [DF.agent]: 'Ledger', [DF.client]: v.client,
    [DF.issue]: `${head}${outs}`.slice(0, 1000),
    [DF.checked]: checked.slice(0, 20_000),
    [DF.fix]: proposedLine(v),
    [DF.details]: details.slice(0, 20_000),
    [DF.action]: v.payment.mode === 'commas' ? PPC.paidAction : PPC.sendAction,
  };
}
function countBy(js: Judged[]): Map<string, number> {
  const label: Record<Exclusion, string> = { no_show: 'no-show', unqualified: 'unqualified (Cole)', billed: 'already billed', settled: 'already settled', duplicate: 'duplicate', not_held: 'not held yet', rescheduled: 'moved', not_tracked: 'not tracked', other_client: 'client unclear' };
  const m = new Map<string, number>();
  for (const j of js) { const k = label[j.excluded ?? 'other_client']; m.set(k, (m.get(k) ?? 0) + 1); }
  return m;
}

/** The dry run, printed by the CLI. Pure. */
export function dryRunText(v: RunView): string {
  const f = cardFields(v);
  return [
    `${v.client}: ${v.period.label} (${v.period.start} → ${v.period.end})`,
    String(f[DF.issue]), '', String(f[DF.checked]), '', String(f[DF.fix]), '', String(f[DF.details]),
  ].join('\n');
}

// ---------- Xero (the calls Ledger makes) ----------
export interface PpcXero {
  contactsByName(name: string): Promise<{ id: string; name: string }[]>;
  lastInvoiceStyle(contactId: string): Promise<{ accountCode?: string; lineAmountTypes?: string } | null>;
  createDraft(inv: Record<string, unknown>, key: string): Promise<{ id: string; number: string; total: number }>;
  invoice(id: string): Promise<{ id: string; number: string; status: string; total: number; amountDue: number; currency: string }>;
  approve(id: string, key: string): Promise<void>;
  onlineUrl(id: string): Promise<string>;
  markSent(id: string, key: string): Promise<void>;
  paymentAccount(code: string): Promise<{ code?: string; id?: string; name: string } | null>;
  pay(id: string, amount: number, account: { code?: string; id?: string }, day: string, key: string): Promise<string>;
}
export function xeroForPpc(x: Pick<XeroClient, 'get' | 'put' | 'post'>): PpcXero {
  const toInv = (i: any) => ({ id: String(i?.InvoiceID ?? ''), number: String(i?.InvoiceNumber ?? ''), status: String(i?.Status ?? ''), total: Number(i?.Total ?? 0), amountDue: Number(i?.AmountDue ?? 0), currency: String(i?.CurrencyCode ?? '') });
  return {
    async contactsByName(name) {
      const j = await x.get('Contacts', { where: `Name=="${name.replace(/"/g, '')}"`, summaryOnly: 'true' });
      return (j?.Contacts ?? []).map((c: any) => ({ id: String(c.ContactID), name: String(c.Name) }));
    },
    async lastInvoiceStyle(contactId) {
      const j = await x.get('Invoices', { ContactIDs: contactId, where: 'Type=="ACCREC"', order: 'Date DESC', page: 1 });
      const i = (j?.Invoices ?? [])[0];
      if (!i) return null;
      return { accountCode: i.LineItems?.find((l: any) => l.AccountCode)?.AccountCode, lineAmountTypes: i.LineAmountTypes };
    },
    async createDraft(inv, key) {
      const j = await x.put('Invoices', { Invoices: [inv] }, key);
      const i = toInv(j?.Invoices?.[0]);
      if (!i.id) throw new Error('Xero made no invoice');
      return { id: i.id, number: i.number, total: i.total };
    },
    async invoice(id) { return toInv((await x.get(`Invoices/${id}`))?.Invoices?.[0]); },
    async approve(id, key) { await x.post(`Invoices/${id}`, { Invoices: [{ InvoiceID: id, Status: 'AUTHORISED' }] }, key); },
    async onlineUrl(id) { const j = await x.get(`Invoices/${id}/OnlineInvoice`); return String(j?.OnlineInvoices?.[0]?.OnlineInvoiceUrl ?? ''); },
    async markSent(id, key) { await x.post(`Invoices/${id}`, { Invoices: [{ InvoiceID: id, SentToContact: true }] }, key); },
    async paymentAccount(code) {
      const j = await x.get('Accounts');
      const all: any[] = j?.Accounts ?? [];
      const a = code ? all.find((y) => String(y.Code) === code) : all.find((y) => /commas|fanbasis/i.test(String(y.Name)) && (y.Type === 'BANK' || y.EnablePaymentsToAccount === true) && y.Status !== 'ARCHIVED');
      return a ? { code: a.Code ? String(a.Code) : undefined, id: String(a.AccountID), name: String(a.Name) } : null;
    },
    async pay(id, amount, account, day, key) {
      const j = await x.put('Payments', { Payments: [{ Invoice: { InvoiceID: id }, Account: account.id ? { AccountID: account.id } : { Code: account.code }, Date: day, Amount: amount, Reference: 'Commas (card on file)' }] }, key);
      return String(j?.Payments?.[0]?.PaymentID ?? '');
    },
  };
}

// ---------- reading the records ----------
const esc = (x: string) => x.replace(/\\/g, '').replace(/'/g, "\\'");
export async function readClients(at: Pick<At, 'list'>): Promise<PpcClient[]> {
  const rows = await at.list(WS_T, `OR({Billing Rate}>0,{Current Agreement}!='',{Billing Terms Source}!='')`, Object.values(WSF), 500);
  return rows.map(toClient).filter((c) => c.name);
}
/** All clients by sending-workspace number (for the two-clients check). */
async function workspaceNames(at: Pick<At, 'list'>): Promise<Map<number, string>> {
  const rows = await at.list(WS_T, `{ID}>0`, [WSF.name, WSF.wsId], 1000);
  return new Map(rows.map((r) => [num(r.fields[WSF.wsId]) ?? -1, s(r.fields[WSF.name])] as [number, string]).filter(([k]) => k >= 0));
}

export interface PlanDeps { db: Db; cfg: Config; at: At; xero?: PpcXero | null; reviewer?: CallReviewer | null; plSnapshot?: string; now?: Date }
export interface Plan { view: RunView; client: PpcClient; contactId: string; style: { accountCode?: string; lineAmountTypes?: string } | null }

/** Reads everything for one client and period and judges each call. Reads only (Cole's review may call Claude). */
export async function planRun(d: PlanDeps, c: PpcClient, period: Period): Promise<Plan> {
  const now = d.now ?? new Date();
  const today = dayIn(now, c.tz || PPC.tz);
  const from = plus(period.start, -1), fromBooked = plus(period.start, -75), to = plus(period.end, 1);
  const whoF = `OR({Workspace ID (Bison)}&''='${c.wsId ?? -1}',FIND('${esc(c.name)}',ARRAYJOIN({Clients Table})))`;
  const when = `OR(AND(IS_AFTER({Date of Call Booked},'${from}'),IS_BEFORE({Date of Call Booked},'${plus(to, 60)}')),AND(NOT({Date of Call Booked}),IS_AFTER({Meeting Booked At},'${fromBooked}')))`;
  const rows = await d.at.list(EMAILS, `AND(${whoF},${when})`, Object.values(MF), 3000);
  const fbIds = [...new Set(rows.flatMap((r) => ids(r.fields[MF.feedback])))];
  const feedback = new Map<string, Feedback>();
  for (let i = 0; i < fbIds.length; i += 40) {
    const chunk = fbIds.slice(i, i + 40);
    for (const r of await d.at.list(CALL_FEEDBACK_T, `OR(${chunk.map((id) => `RECORD_ID()='${id}'`).join(',')})`, [FEEDBACK_FIELDS.status, FEEDBACK_FIELDS.notes, FEEDBACK_FIELDS.link, FEEDBACK_FIELDS.newDate, FEEDBACK_FIELDS.clientsCreated], 100)) {
      if (!chunk.includes(r.id)) continue;
      feedback.set(r.id, { rec: r.id, status: s(r.fields[FEEDBACK_FIELDS.status]), notes: s(r.fields[FEEDBACK_FIELDS.notes]), link: s(r.fields[FEEDBACK_FIELDS.link]), newDate: s(r.fields[FEEDBACK_FIELDS.newDate]), created: s(r.fields[FEEDBACK_FIELDS.clientsCreated]) || r.createdTime || '' });
    }
  }
  const allWs = await workspaceNames(d.at).catch(() => new Map<number, string>());
  const calls = callsFrom(rows, feedback, c, period, allWs);
  // Settled in the old billing records (coverage) and in the engine's own ledger.
  const cov = await d.at.list(COVERAGE_T, `LEFT({Coverage ID},17)='${c.rec}'`, Object.values(COVF), 2000);
  const settled = new Map<string, string>();
  for (const r of cov) {
    const st = s(r.fields[COVF.status]);
    const forClient = ids(r.fields[COVF.client]).includes(c.rec) || s(r.fields[COVF.id]).startsWith(c.rec);
    if (!forClient || !SETTLED.includes(st)) continue;
    for (const src of ids(r.fields[COVF.source])) settled.set(src, `${st}${s(r.fields[COVF.invoice]) ? `, ${s(r.fields[COVF.invoice])}` : ''}`);
  }
  const billed = new Map<string, string>();
  if (calls.length) {
    const q = await d.db.query(`SELECT b.email_rec, r.id, r.xero_number, r.period_end::text AS period_end FROM ppc_billed_calls b JOIN ppc_runs r ON r.id=b.run_id WHERE b.email_rec = ANY($1)`, [calls.map((x) => x.emailRec)]);
    for (const r of q.rows) billed.set(r.email_rec, `${r.xero_number ? `invoice ${r.xero_number}` : `billing run #${r.id}`}, period ending ${short(r.period_end)}`);
  }
  const { keep, dupes } = dedupe(calls);
  const judged: Judged[] = [];
  for (const call of keep) {
    const fb = call.feedback;
    let review: CallReview | null = null;
    const needsReview = fb?.status.toLowerCase() === 'unqualified' && !!fb.link.trim() && !billed.has(call.emailRec) && !settled.has(call.emailRec);
    if (needsReview) {
      review = d.reviewer ? await d.reviewer.review({ client: { name: c.name, wsId: c.wsId }, call: { emailRec: call.emailRec, lead: call.lead, email: call.email, company: call.company, day: call.day, notes: fb!.notes }, link: fb!.link.trim() })
        : { verdict: 'Unreadable', reason: 'Cole is not connected here', quote: '' };
    }
    judged.push(judgeCall(call, { period, today, billed: billed.get(call.emailRec), settled: settled.get(call.emailRec), review }));
  }
  for (const x of dupes) judged.push({ call: x.call, bill: false, excluded: 'duplicate', why: `same person and day as another row (${who(x.of)})` });
  judged.sort((a, b) => a.call.day.localeCompare(b.call.day));
  const billedCalls = judged.filter((j) => j.bill); const excluded = judged.filter((j) => !j.bill);
  const cad = cadenceOf(c);
  const blocking: string[] = [];
  if (cad.cadence.kind === 'unknown') blocking.push('billing cadence UNKNOWN');
  if (c.rate === null || !(c.rate > 0)) blocking.push('billing rate UNKNOWN');
  if (!/^[A-Z]{3}$/.test(c.currency)) blocking.push('invoice currency UNKNOWN');
  // Xero: the contact (read only here).
  let contactId = c.xeroContactId; let style: Plan['style'] = null;
  if (billedCalls.length && !blocking.length) {
    if (!d.xero) blocking.push('Xero is not connected');
    else {
      try {
        if (!contactId) {
          const found = await d.xero.contactsByName(c.name);
          if (found.length === 1) contactId = found[0].id;
          else blocking.push(found.length ? `${found.length} Xero contacts are called "${c.name}": set the Xero Contact ID on the client record` : `no Xero contact called "${c.name}": set the Xero Contact ID on the client record`);
        }
        if (contactId) style = await d.xero.lastInvoiceStyle(contactId).catch(() => null);
      } catch (e) { blocking.push(`Xero couldn't be read (${String((e as Error).message ?? e).slice(0, 160)})`); }
    }
  }
  const payment = paymentOf(c, d.plSnapshot ?? '');
  const recipients = recipientsOf(c);
  const flags = judged.map((j) => j.flag).filter((x): x is string => !!x);
  if (billedCalls.some((j) => j.call.dayFrom === 'booked')) flags.push('Some call days are UNKNOWN on the records; the booking day was used for those.');
  if (!d.cfg.ppcXeroAccountCode && !style?.accountCode && billedCalls.length) flags.push('No sales account code (PPC_XERO_ACCOUNT_CODE, or the client\'s last invoice): set the account on the Xero draft before ✅, or Xero will refuse to approve it.');
  const holds: string[] = [];
  if (!c.billingReady && c.hold) holds.push(`Old billing hold on the client record (from the n8n setup): "${c.hold.slice(0, 300)}". This card is your review.`);
  const total = c.rate !== null && c.rate > 0 ? Math.round(c.rate * billedCalls.length * 100) / 100 : null;
  return {
    client: c, contactId, style,
    view: { clientRec: c.rec, client: c.name, period, rate: c.rate, currency: c.currency || 'UNKNOWN', billed: billedCalls, excluded, flags, total, payment, recipients, cadenceSource: cad.source, dueDays: c.dueDays ?? (/due within (\d+) days/i.exec(c.terms) ? Number(/due within (\d+) days/i.exec(c.terms)![1]) : null), blocking, holds, xero: null },
  };
}

// ---------- making the draft and the card ----------
/** The Xero DRAFT invoice body: one line per billable call. Pure. */
export function draftBody(p: Plan, cfg: Pick<Config, 'ppcXeroAccountCode'>): Record<string, unknown> {
  const v = p.view; const code = cfg.ppcXeroAccountCode || p.style?.accountCode;
  return {
    Type: 'ACCREC', Status: 'DRAFT', Contact: { ContactID: p.contactId }, Date: v.period.end, ...(v.dueDays !== null ? { DueDate: plus(v.period.end, v.dueDays) } : {}),
    CurrencyCode: v.currency, LineAmountTypes: p.style?.lineAmountTypes || 'NoTax', Reference: `Qualified calls ${short(v.period.start)} to ${short(v.period.end)}`.slice(0, 255),
    LineItems: v.billed.map((j) => ({ Description: `Qualified call ${j.call.day} · ${j.call.lead || j.call.email || 'prospect'}${j.call.company ? ` · ${j.call.company}` : ''}`.slice(0, 4000), Quantity: 1, UnitAmount: v.rate, ...(code ? { AccountCode: code } : {}) })),
  };
}

export interface MakeResult { status: 'made' | 'exists' | 'nothing' | 'blocked_card' | 'refused'; message: string; runId?: number; view: RunView }
/**
 * --yes / the schedule: one run per client and period. Claims the period and the calls first (atomic), then the Xero
 * DRAFT, the hidden Client Invoices row and ONE Ledger card. A Xero failure gives the period and the calls back.
 */
export async function makeRun(d: PlanDeps, p: Plan): Promise<MakeResult> {
  const v = p.view; const now = d.now ?? new Date();
  if (v.period.end > dayIn(now, p.client.tz || PPC.tz)) return { status: 'refused', message: `${v.client}: the period runs to ${v.period.end}; it is not over yet`, view: v };
  const prior = (await d.db.query(`SELECT id, status, xero_invoice_id, xero_number, decision_rec FROM ppc_runs WHERE client_rec=$1 AND period_start=$2 AND period_end=$3 AND status<>'rejected'`, [v.clientRec, v.period.start, v.period.end])).rows[0];
  if (prior && prior.xero_invoice_id) return { status: 'exists', message: `${v.client} ${v.period.label}: already drafted (run #${prior.id}, ${prior.xero_number || 'Xero draft'}, ${prior.status}). Use --redo to replace it.`, runId: Number(prior.id), view: v };
  if (prior) {
    await rejectRun(d.db, d.at, Number(prior.id), 'replaced by a new run');
    if (prior.decision_rec) await d.at.update(DECISIONS, prior.decision_rec, { [DF.status]: 'Done', [DF.result]: 'Replaced by a newer billing card. Nothing sent.' }).catch(() => {});
  }
  if (!v.billed.length) return { status: 'nothing', message: `${v.client} ${v.period.label}: nothing to bill (${plural(v.excluded.length, 'call')} not billed)`, view: v };
  const c = await d.db.connect();
  let runId = 0;
  try {
    await c.query('BEGIN');
    runId = Number((await c.query(`INSERT INTO ppc_runs (client_rec, client_name, period_start, period_end, mode, total, currency, calls, payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [v.clientRec, v.client, v.period.start, v.period.end, v.payment.mode, v.total ?? 0, v.currency, v.billed.length, JSON.stringify(v)])).rows[0].id);
    if (!v.blocking.length) {
      for (const j of v.billed) {
        const r = await c.query(`INSERT INTO ppc_billed_calls (email_rec, run_id, client_rec, call_day, lead, amount) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [j.call.emailRec, runId, v.clientRec, j.call.day || null, who(j.call).slice(0, 200), v.rate ?? 0]);
        if (!r.rowCount) throw new Error(`${who(j.call)} was billed by another run a moment ago: run it again`);
      }
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); if (/ppc_runs_one_per_period/.test(String(e))) return { status: 'exists', message: `${v.client} ${v.period.label}: another run is making it right now`, view: v }; throw e; } finally { c.release(); }
  v.runId = runId;
  // UNKNOWN money: the card says so, nothing is drafted.
  if (v.blocking.length) {
    const rec = await d.at.create(DECISIONS, { ...cardFields(v), [DF.status]: 'New', [DF.actionInput]: JSON.stringify({ runId, ...(needsWiseLink(v) && !v.blocking.length ? { needsWiseLink: true } : {}) }) });
    await d.db.query(`UPDATE ppc_runs SET decision_rec=$2, payload=$3 WHERE id=$1`, [runId, rec, JSON.stringify(v)]);
    return { status: 'blocked_card', message: `${v.client} ${v.period.label}: nothing drafted (${v.blocking.join('; ')}); card posted`, runId, view: v };
  }
  try {
    const x = await d.xero!.createDraft(draftBody(p, d.cfg), `ppc-draft:${runId}`);
    v.xero = { id: x.id, number: x.number, link: xeroLink(x.id) };
    await d.db.query(`UPDATE ppc_runs SET xero_invoice_id=$2, xero_number=$3, payload=$4 WHERE id=$1`, [runId, x.id, x.number, JSON.stringify(v)]);
  } catch (e) {
    await rejectRun(d.db, null, runId, `Xero draft failed: ${String((e as Error).message ?? e).slice(0, 200)}`);
    throw e;
  }
  let note = '';
  try {
    const ci = await d.at.create(CLIENT_INVOICES_T, {
      [CIF.id]: v.xero.number || `engine-ppc-${runId}`, [CIF.amount]: v.total, [CIF.date]: `${v.period.end}T12:00:00.000Z`, [CIF.type]: 'Unpaid', [CIF.client]: [v.clientRec], [CIF.hide]: true,
      [CIF.start]: v.period.start, [CIF.end]: v.period.end, [CIF.calls]: v.billed.length, [CIF.currency]: v.currency, [CIF.batch]: `engine:ppc:${runId}`,
      [CIF.xeroId]: v.xero.id, [CIF.xeroLink]: v.xero.link, [CIF.status]: 'Draft',
      [CIF.evidence]: [`Source: engine (Ledger pay-per-call billing, run #${runId}). Waiting for Alex's ✅.`, ...v.billed.map((j) => `+ ${j.call.day} ${who(j.call)} [${j.call.emailRec}]: ${j.why}`), ...v.excluded.map((j) => `- ${j.call.day} ${who(j.call)} [${j.call.emailRec}]: ${j.why}`)].join('\n').slice(0, 90_000),
    });
    await d.db.query(`UPDATE ppc_runs SET client_invoice_rec=$2 WHERE id=$1`, [runId, ci]);
  } catch (e) { note = ` (invoice record not written: ${String((e as Error).message ?? e).slice(0, 120)})`; }
  const rec = await d.at.create(DECISIONS, { ...cardFields(v), [DF.status]: 'New', [DF.actionInput]: JSON.stringify({ runId, ...(needsWiseLink(v) && !v.blocking.length ? { needsWiseLink: true } : {}) }) });
  await d.db.query(`UPDATE ppc_runs SET decision_rec=$2, payload=$3 WHERE id=$1`, [runId, rec, JSON.stringify(v)]);
  return { status: 'made', message: `${v.client} ${v.period.label}: Xero draft ${v.xero.number || v.xero.id} for ${money(v.total, v.currency)} (${plural(v.billed.length, 'call')}); card posted${note}`, runId, view: v };
}

/** A run that will not go out: its calls are free again. The Xero draft stays (Ledger never deletes): the card says so. */
export async function rejectRun(db: Db, at: Pick<At, 'update'> | null, runId: number, why: string): Promise<void> {
  const r = (await db.query(`UPDATE ppc_runs SET status='rejected', result=$2, done_at=now() WHERE id=$1 AND status IN ('card','failed') RETURNING client_invoice_rec, xero_number`, [runId, why.slice(0, 500)])).rows[0];
  if (!r) return;
  await db.query(`DELETE FROM ppc_billed_calls WHERE run_id=$1`, [runId]);
  if (at && r.client_invoice_rec) await at.update(CLIENT_INVOICES_T, r.client_invoice_rec, { [CIF.status]: 'Needs Review', [CIF.hide]: true, [CIF.evidence]: `Not sent: ${why}. The Xero draft ${r.xero_number || ''} is left as a draft (Ledger never deletes); delete it in Xero.` }).catch(() => {});
}

/** Cards Alex rejected (❌): their runs are rejected and their calls freed. Read only on Decisions. */
export async function syncRejected(db: Db, at: Pick<At, 'list' | 'update'>): Promise<number> {
  const open = (await db.query(`SELECT id, decision_rec FROM ppc_runs WHERE status='card' AND decision_rec IS NOT NULL`)).rows;
  if (!open.length) return 0;
  const rows = await at.list(DECISIONS, `OR(${open.map((r) => `RECORD_ID()='${r.decision_rec}'`).join(',')})`, [DF.status, DF.decidedBy], 200);
  let n = 0;
  for (const r of open) {
    const d = rows.find((x) => x.id === r.decision_rec);
    if (d && s(d.fields[DF.status]) === 'Rejected') { await rejectRun(db, at, Number(r.id), `rejected by ${s(d.fields[DF.decidedBy]) || 'Alex'}`); n++; }
  }
  return n;
}

// ---------- Alex's ✅ (ledger.ppc_send) ----------
export interface Mailer { from(): Promise<string | null>; send(e: { to: string; cc?: string; subject: string; body: string; dedupeKey?: string }): Promise<{ id: string }> }
export interface SendDeps { db: Db; cfg: Pick<Config, 'ppcCommasAccountCode'>; at: Pick<At, 'update'> | null; xero: PpcXero | null; mail: Mailer | null; now?: Date }

/** The invoice email (plain text, from Alex's Gmail). Pure. */
export function invoiceEmail(v: RunView, url: string, paid: boolean, wiseLink = ''): { subject: string; body: string } {
  const n = v.xero?.number ? `invoice ${v.xero.number}` : 'our invoice';
  const lines = v.billed.map((j) => `- ${short(j.call.day)}: ${who(j.call)}`).join('\n');
  const body = [
    'Hi,', '',
    paid ? `Here's ${n} for the qualified calls from ${short(v.period.start)} to ${short(v.period.end)}: ${plural(v.billed.length, 'call')} at ${money(v.rate, v.currency)} = ${money(v.total, v.currency)}. It's paid with the card on file; nothing to do.`
      : `Here's ${n} for the qualified calls from ${short(v.period.start)} to ${short(v.period.end)}: ${plural(v.billed.length, 'call')} at ${money(v.rate, v.currency)} = ${money(v.total, v.currency)}${v.dueDays !== null ? `, due in ${v.dueDays} days` : ''}.`,
    '', lines, '',
    ...(wiseLink && !paid ? [`Pay by Wise: ${wiseLink}`, url ? `View the invoice: ${url}` : ''] : [url ? `${paid ? 'View it' : 'View and pay'}: ${url}` : '']),
    '', 'Thanks,', 'Alex',
  ].filter((x, i, a) => !(x === '' && a[i - 1] === ''));
  return { subject: `Dulcy ${paid ? 'receipt' : 'invoice'} ${v.xero?.number ?? ''}: qualified calls ${short(v.period.start)} to ${short(v.period.end)}`.replace(/\s+/g, ' ').trim(), body: body.join('\n') };
}

/** What ✅ would do, or why it can't (checked before anything changes). Pure. */
export function sendBlockers(v: RunView, mode: Mode, hasMail: boolean, wiseLink = ''): string[] {
  const out = [...v.blocking];
  if (!v.xero?.id) out.push('no Xero draft');
  if (mode === 'unknown') out.push('payment method UNKNOWN');
  if (mode === 'email' && !v.recipients.to.length) out.push('billing contact UNKNOWN');
  if (mode === 'email' && needsWiseLink(v) && !wiseLinkOf(wiseLink)) out.push('no Wise payment link: make the request in Wise and paste its link on the card in HQ (or ppc-billing --send <run> --wise <link>)');
  if (mode === 'email' && !hasMail) out.push('Gmail is not connected (HQ → Notifications & settings → Connect Gmail)');
  return out;
}

/**
 * Alex's ✅. live=false (ledger.ppc_send not in LIVE_STAGES) → says what it would do, changes nothing. Live: the run is
 * claimed once (card → sending), then Xero approve → email / record payment. Never retried by itself after the claim.
 */
export async function ppcSend(d: SendDeps, runId: number, by: string, live: boolean, wiseLink = ''): Promise<{ message: string; done: boolean }> {
  const run = (await d.db.query(`SELECT * FROM ppc_runs WHERE id=$1`, [runId])).rows[0];
  if (!run) throw new Error(`no billing run #${runId}`);
  if (run.status !== 'card') return { message: `Billing run #${runId} is already ${run.status}${run.result ? `: ${run.result}` : ''}. Nothing done.`, done: false };
  const v = run.payload as RunView; const mode = run.mode as Mode;
  const from = mode !== 'ramp' && d.mail ? await d.mail.from() : null;
  const wise = needsWiseLink(v) ? wiseLinkOf(wiseLink) : '';
  const blockers = sendBlockers(v, mode, !!from, wise);
  if (blockers.length) return { message: `Nothing sent: ${blockers.join('; ')}.`, done: false };
  if (!d.xero) return { message: 'Nothing sent: Xero is not connected.', done: false };
  const inv = await d.xero.invoice(v.xero!.id);
  if (Math.abs(inv.total - Number(run.total)) > 0.005) return { message: `Nothing sent: the Xero invoice now says ${money(inv.total, v.currency)}, the card ${money(Number(run.total), v.currency)}. Run ppc-billing --redo for a new card.`, done: false };
  if (!['DRAFT', 'SUBMITTED', 'AUTHORISED'].includes(inv.status)) return { message: `Nothing sent: the Xero invoice is ${inv.status}.`, done: false };
  let account: { code?: string; id?: string; name: string } | null = null;
  if (mode === 'commas') {
    account = await d.xero.paymentAccount(d.cfg.ppcCommasAccountCode);
    if (!account) return { message: 'Nothing recorded: UNKNOWN which Xero account Commas payments go to (set PPC_COMMAS_ACCOUNT_CODE).', done: false };
  }
  const to = v.recipients.to.join(', '); const cc = v.recipients.cc.join(', ');
  if (!live) {
    const would = mode === 'commas' ? `approve ${inv.number || 'the invoice'}, record ${money(inv.total, v.currency)} paid to "${account!.name}"${to ? ` and email it To ${to}${cc ? `, Cc ${cc}` : ''}` : ''}`
      : mode === 'ramp' ? `approve ${inv.number || 'the invoice'} in Xero (Ramp upload stays by hand)` : `approve ${inv.number || 'the invoice'} and email it To ${to}${cc ? `, Cc ${cc}` : ''}${wise ? ` with the Wise link ${wise}` : ''}`;
    return { message: `Dry run (${PPC.sendStage} is not in LIVE_STAGES): would ${would}. Nothing changed.`, done: false };
  }
  const claimed = await d.db.query(`UPDATE ppc_runs SET status='sending', decided_by=$2 WHERE id=$1 AND status='card'`, [runId, by.slice(0, 80)]);
  if (!claimed.rowCount) return { message: `Billing run #${runId} is already being handled. Nothing done.`, done: false };
  const steps: string[] = [];
  try {
    if (inv.status !== 'AUTHORISED') await d.xero.approve(inv.id, `ppc-approve:${runId}`);
    steps.push(`approved ${inv.number || 'the invoice'} in Xero`);
    let status: 'sent' | 'approved' | 'paid' = 'approved'; let sentAt: string | null = null;
    if (mode === 'commas') {
      const day = dayIn(d.now ?? new Date());
      await d.xero.pay(inv.id, inv.amountDue || inv.total, account!, day, `ppc-pay:${runId}`);
      steps.push(`recorded ${money(inv.amountDue || inv.total, v.currency)} paid (Commas → ${account!.name})`); status = 'paid';
    }
    if (mode === 'email' || (mode === 'commas' && to && from)) {
      const url = await d.xero.onlineUrl(inv.id).catch(() => '');
      const e = invoiceEmail(v, url, mode === 'commas', wise);
      await d.mail!.send({ to, cc: cc || undefined, subject: e.subject, body: e.body, dedupeKey: `ppc-invoice:${runId}` });
      await d.xero.markSent(inv.id, `ppc-sent:${runId}`).catch(() => {});
      sentAt = (d.now ?? new Date()).toISOString();
      steps.push(`emailed it To ${to}${cc ? `, Cc ${cc}` : ''}${wise ? ' with the Wise link' : ''}`);
      if (status !== 'paid') status = 'sent';
    } else if (mode === 'commas') steps.push('not emailed (billing contact UNKNOWN or Gmail not connected)');
    if (mode === 'ramp') steps.push('upload its PDF to their Ramp vendor portal (not emailed)');
    await d.db.query(`UPDATE ppc_runs SET status=$2, result=$3, done_at=now() WHERE id=$1`, [runId, status, steps.join('; ')]);
    if (d.at && run.client_invoice_rec) {
      await d.at.update(CLIENT_INVOICES_T, run.client_invoice_rec, {
        [CIF.status]: status === 'paid' ? 'Paid' : 'Awaiting Payment', [CIF.type]: status === 'paid' ? 'Successful' : 'Unpaid', [CIF.hide]: false, ...(inv.number ? { [CIF.id]: inv.number } : {}), ...(sentAt ? { [CIF.sentAt]: sentAt } : {}),
      }).catch(() => {});
    }
    return { message: `Done: ${steps.join('; ')}.`, done: true };
  } catch (e) {
    const msg = `${steps.length ? `Done so far: ${steps.join('; ')}. ` : ''}Stopped: ${String((e as Error).message ?? e).slice(0, 240)}. Not retried by itself; check Xero${mode !== 'ramp' ? ' and Gmail' : ''}.`;
    await d.db.query(`UPDATE ppc_runs SET status='failed', result=$2, done_at=now() WHERE id=$1`, [runId, msg.slice(0, 500)]);
    throw new Error(msg);
  }
}

// ---------- the schedule ----------
/** Clients whose period closed in the last few days and have no run yet (PPC_BILLING=on, once an hour). Pure-ish. */
export async function duePeriods(db: Db, clients: PpcClient[], now: Date): Promise<{ client: PpcClient; period: Period }[]> {
  const out: { client: PpcClient; period: Period }[] = [];
  for (const c of clients) {
    if (engagementOf(c).kind !== 'ppc') continue;
    const p = lastClosed(cadenceOf(c).cadence, now, c);
    if (!p || p.end < plus(dayIn(now, c.tz || PPC.tz), -PPC.catchUpDays)) continue;
    const had = (await db.query(`SELECT 1 FROM ppc_runs WHERE client_rec=$1 AND period_start=$2 AND period_end=$3`, [c.rec, p.start, p.end])).rowCount;
    if (!had) out.push({ client: c, period: p });
  }
  return out;
}

/** --redo: an unsent run of this period is set aside (its calls freed, its card closed). A sent / paid run is never redone. */
export async function setAsideForRedo(db: Db, at: Pick<At, 'update'>, clientRec: string, period: Period): Promise<string> {
  const prior = (await db.query(`SELECT id, status, decision_rec, xero_number FROM ppc_runs WHERE client_rec=$1 AND period_start=$2 AND period_end=$3 AND status<>'rejected'`, [clientRec, period.start, period.end])).rows[0];
  if (!prior) return '';
  if (!['card', 'failed'].includes(prior.status)) throw new Error(`run #${prior.id} for this period is already ${prior.status}: it is not redone`);
  await rejectRun(db, at, Number(prior.id), 'redone by Alex');
  if (prior.decision_rec) await at.update(DECISIONS, prior.decision_rec, { [DF.status]: 'Done', [DF.result]: 'Replaced by a newer billing card. Nothing sent.' }).catch(() => {});
  return `set aside run #${prior.id}${prior.xero_number ? ` (Xero draft ${prior.xero_number} stays a draft: delete it in Xero)` : ''}`;
}

// ---------- wiring: the real dependencies, the two stages, the hourly watch ----------
export async function realDeps(db: Db, cfg: Config, now = new Date()): Promise<PlanDeps & { mail: Mailer }> {
  const { createAirtableClient } = await import('../providers/airtable.js');
  const { readKnowledge } = await import('./knowledge.js');
  const { coleReviewer } = await import('./ppcReview.js');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const xero = cfg.xeroClientId && cfg.xeroClientSecret ? xeroForPpc((await import('../providers/xero.js')).createXeroClient(db, cfg)) : null;
  return { db, cfg, at, xero, reviewer: coleReviewer(db, cfg), plSnapshot: readKnowledge(cfg.knowledgeDir, 'company/client-pricing-and-goals-2026-11-17.md'), now, mail: gmailMailer(db, cfg) };
}
export function gmailMailer(db: Db, cfg: Config): Mailer {
  return {
    async from() { return (await db.query(`SELECT email FROM hq_gmail WHERE id=1`).catch(() => ({ rows: [] as any[] }))).rows[0]?.email ?? null; },
    // The one Gmail send (hq/sendAlexEmail.ts): Alex's signature once, never twice (this run's key + his sent mail).
    async send(e) { const { sendFromAlex } = await import('../hq/sendAlexEmail.js'); const s = await sendFromAlex(db, cfg, { to: e.to, cc: e.cc, subject: e.subject, body: e.body, dedupeKey: e.dedupeKey || `ppc-invoice:${e.subject}` }); return { id: s.messageId }; },
  };
}

/** ledger.ppc_bill: one client and period (from the hourly watch). Drafts only with PPC_BILLING=on. */
export async function ppcBillStage(ctx: { db: Db; cfg: Config; job: { input: Record<string, unknown> } }): Promise<Record<string, unknown>> {
  const d = await realDeps(ctx.db, ctx.cfg);
  const rec = String(ctx.job.input.clientRec ?? ''); const start = String(ctx.job.input.start ?? ''); const end = String(ctx.job.input.end ?? '');
  await syncRejected(ctx.db, d.at).catch(() => 0);
  const c = (await readClients(d.at)).find((x) => x.rec === rec);
  if (!c) return { message: `no client record ${rec}` };
  const e = engagementOf(c);
  if (e.kind !== 'ppc') return { message: `${c.name}: not billed per call (${e.why})` };
  const plan = await planRun(d, c, { start, end, label: String(ctx.job.input.label ?? `${start} to ${end}`) });
  if (!ctx.cfg.ppcBillingOn) return { message: `PPC_BILLING is off: nothing drafted.\n${dryRunText(plan.view)}` };
  const r = await makeRun(d, plan);
  return { message: r.message, runId: r.runId ?? null, status: r.status };
}

/** ledger.ppc_send: Alex's ✅ on the card. Dry run until ledger.ppc_send is in LIVE_STAGES. */
export async function ppcSendStage(ctx: { db: Db; cfg: Config; dryRun: boolean; job: { input: Record<string, unknown> } }): Promise<Record<string, unknown>> {
  const runId = Number(ctx.job.input.runId);
  if (!Number.isInteger(runId) || runId <= 0) throw new Error('no billing run on the card');
  const d = await realDeps(ctx.db, ctx.cfg);
  const r = await ppcSend({ db: ctx.db, cfg: ctx.cfg, at: d.at, xero: d.xero ?? null, mail: d.mail }, runId, String(ctx.job.input.by ?? 'Alex'), !ctx.dryRun, String(ctx.job.input.wiseLink ?? ''));
  if (!r.done && /^Dry run/.test(r.message)) return { message: `${r.message} After adding ${PPC.sendStage} to LIVE_STAGES: ppc-billing --send ${runId}` };
  if (!r.done && /^Nothing/.test(r.message)) throw new Error(r.message);
  return { message: r.message };
}

/** The hourly watch (PPC_BILLING=on): a client whose billing period just closed gets its run queued once. */
export async function ppcBillingWatch(db: Db, cfg: Config, at: Pick<At, 'list' | 'update'>, now = new Date(), enqueueFn?: (x: { clientRec: string; period: Period }) => Promise<void>): Promise<number> {
  if (!cfg.ppcBillingOn) return 0;
  await syncRejected(db, at).catch(() => 0);
  const due = await duePeriods(db, await readClients(at), now);
  for (const x of due) {
    if (enqueueFn) { await enqueueFn({ clientRec: x.client.rec, period: x.period }); continue; }
    const { enqueue } = await import('../queue.js');
    const { STAGES } = await import('../stages/index.js');
    const def = STAGES[PPC.billStage];
    await enqueue(db, { kind: PPC.billStage, recordId: x.client.rec, input: { clientRec: x.client.rec, start: x.period.start, end: x.period.end, label: x.period.label }, requestId: `ppc:${x.client.rec}:${x.period.end}`, dryRun: false, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
  }
  return due.length;
}
