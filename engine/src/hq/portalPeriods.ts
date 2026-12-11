// The portal's period picker (Alex, 2026-11-30): "keep Last 30 days vs the 30 days before as the default, but add a
// period picker with comparisons the client chooses". Home's numbers and the Email / LinkedIn / AI caller pages.
//   Presets: last 7 / 30 / 90 days vs the days before · this month vs last month · this quarter vs last quarter ·
//   a quarter of a year vs another quarter · first half vs second half of a year · this year vs last year (same
//   days) · a custom date range vs the same length before, or vs a second custom range.
// Where the numbers come from (no new Airtable table; one bounded extra read):
//   - Email sent, replies, interested: EmailBison's workspace totals for each range (the client's own EmailBison
//     workspaces, the same call HQ Clients' custom range uses), cached 10 minutes per client and range.
//   - Meetings booked: the client's Emails rows the portal already reads (Meeting Booked At / Date of Call Booked),
//     two years back; a range that starts earlier says UNKNOWN.
//   - The default (Last 30 days) keeps the Email Analytics Overview rows Home showed before (this file is not asked).
//   - LinkedIn and the AI caller have no dated numbers in Airtable (LinkedIn: fixed 10/30/60/120-day totals; AI
//     caller: all-time totals): any other period says so instead of showing a guess.
import type { HqAirtable } from './decisions.js';
import type { HqUser } from './auth.js';
import type { BisonStatsFn } from './clientProfit.js';
import { EF, val } from '../agents/emailsFields.js';
import { XF } from './inbox.js';
import { clientSource, EMAILS_READ_DAYS, PARTS_FOR, slice } from './portal.js';

const DAY = 86_400_000;
export const PERIOD_PRESETS = ['last7', 'last30', 'last90', 'this-month', 'this-quarter', 'quarter', 'half', 'this-year', 'custom'] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];
/** [from, to): to is the day after the last day. */
export interface PRange { from: string; to: string; label: string }
export interface PeriodPair { cur: PRange; prev: PRange }
/** Longest custom range (days) and how far back any range may start (years). */
export const PERIOD_MAX_DAYS = 3 * 366;
const MAX_BACK_YEARS = 5;

const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
const isDay = (x: unknown): x is string => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && Number.isFinite(ms(x)) && ymd(ms(x)) === x;
const addDays = (d: string, n: number) => ymd(ms(d) + n * DAY);
const first = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}-01`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "11/3" (with the year when the range crosses years or is not this year). */
const slash = (d: string, year: boolean) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}${year ? `/${d.slice(0, 4)}` : ''}`;
const quarter = (y: number, q: number): PRange => ({ from: first(y, (q - 1) * 3 + 1), to: q === 4 ? first(y + 1, 1) : first(y, q * 3 + 1), label: `Q${q} ${y}` });
const num = (x: unknown) => { const n = Number(x); return Number.isInteger(n) ? n : NaN; };

/**
 * The two ranges a choice compares (cur first, then what it is compared with). today = the client's day (New York).
 * Returns an error in plain words for a bad choice. Pure.
 */
export function periodPair(q: Record<string, string | undefined>, today: string): PeriodPair | { error: string } {
  const p = (q.p ?? 'last30') as PeriodPreset;
  if (!PERIOD_PRESETS.includes(p)) return { error: 'Pick a period.' };
  const tomorrow = addDays(today, 1);
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const lastN = (n: number): PeriodPair => ({ cur: { from: addDays(today, 1 - n), to: tomorrow, label: `Last ${n} days` }, prev: { from: addDays(today, 1 - 2 * n), to: addDays(today, 1 - n), label: `The ${n} days before` } });
  if (p === 'last7') return lastN(7);
  if (p === 'last30') return lastN(30);
  if (p === 'last90') return lastN(90);
  if (p === 'this-month') {
    const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
    return { cur: { from: first(y, m), to: tomorrow, label: `${MONTHS[m - 1]} so far` }, prev: { from: first(py, pm), to: first(y, m), label: `${MONTHS[pm - 1]}${py !== y ? ` ${py}` : ''}` } };
  }
  const qNow = Math.floor((m - 1) / 3) + 1;
  if (p === 'this-quarter') {
    const prev = qNow === 1 ? quarter(y - 1, 4) : quarter(y, qNow - 1);
    return { cur: { ...quarter(y, qNow), to: tomorrow, label: `Q${qNow} ${y} so far` }, prev };
  }
  const yearOk = (x: number) => Number.isInteger(x) && x >= y - MAX_BACK_YEARS && x <= y;
  if (p === 'quarter') {
    const qy = q.y ? num(q.y) : y, qq = q.q ? num(q.q) : qNow;
    if (!yearOk(qy) || !(qq >= 1 && qq <= 4)) return { error: 'Pick a quarter and a year.' };
    const [dy, dq] = qq === 1 ? [qy - 1, 4] : [qy, qq - 1];
    const oy = q.y2 ? num(q.y2) : dy, oq = q.q2 ? num(q.q2) : dq;
    if (!yearOk(oy) || !(oq >= 1 && oq <= 4)) return { error: 'Pick the quarter to compare with.' };
    const cur = quarter(qy, qq), prev = quarter(oy, oq);
    if (cur.from > today || prev.from > today) return { error: 'That quarter has not started yet.' };
    return { cur: { ...cur, to: cur.to > tomorrow ? tomorrow : cur.to, label: cur.to > tomorrow ? `${cur.label} so far` : cur.label }, prev: { ...prev, to: prev.to > tomorrow ? tomorrow : prev.to, label: prev.to > tomorrow ? `${prev.label} so far` : prev.label } };
  }
  if (p === 'half') {
    const hy = q.y ? num(q.y) : y;
    if (!yearOk(hy)) return { error: 'Pick a year.' };
    const h1: PRange = { from: first(hy, 1), to: first(hy, 7), label: `Jan to Jun ${hy}` }, h2: PRange = { from: first(hy, 7), to: first(hy + 1, 1), label: `Jul to Dec ${hy}` };
    if (h2.from > today) return { error: `The second half of ${hy} has not started yet.` };
    // The later half first (compared with the earlier one), as every other choice.
    return { cur: { ...h2, to: h2.to > tomorrow ? tomorrow : h2.to, label: h2.to > tomorrow ? `${h2.label} so far` : h2.label }, prev: h1 };
  }
  if (p === 'this-year') return { cur: { from: first(y, 1), to: tomorrow, label: `${y} so far` }, prev: { from: first(y - 1, 1), to: `${y - 1}${tomorrow.slice(4)}`, label: `${y - 1}, same days` } };
  // custom: from and to both included; compared with the same number of days before, or with a second range.
  const range = (a: unknown, b: unknown): PRange | null => {
    if (!isDay(a) || !isDay(b) || b < a || a > today) return null;
    const days = Math.round((ms(b) - ms(a)) / DAY) + 1;
    if (days > PERIOD_MAX_DAYS || Number(a.slice(0, 4)) < y - MAX_BACK_YEARS) return null;
    const end = addDays(b, 1) > tomorrow ? tomorrow : addDays(b, 1);
    const yr = a.slice(0, 4) !== b.slice(0, 4) || a.slice(0, 4) !== today.slice(0, 4);
    return { from: a, to: end, label: a === b ? slash(a, yr) : `${slash(a, yr)} to ${slash(b, yr)}` };
  };
  const cur = range(q.from, q.to);
  if (!cur) return { error: 'Pick a start and an end date (the end on or after the start, not in the future, 3 years at most).' };
  if (q.from2 || q.to2) {
    const prev = range(q.from2, q.to2);
    return prev ? { cur, prev } : { error: 'Pick a start and an end date for the range to compare with.' };
  }
  const days = Math.round((ms(cur.to) - ms(cur.from)) / DAY);
  return { cur, prev: { from: addDays(cur.from, -days), to: cur.from, label: `The ${days} day${days === 1 ? '' : 's'} before` } };
}

export type Channel = 'email' | 'linkedin' | 'ai';
export type Nums = Record<string, number | null>;
export interface PeriodAnswer {
  channel: Channel; preset: PeriodPreset; cur: PRange; prev: PRange;
  /** false = this channel has no numbers by date; `note` says why (the page keeps its default numbers). */
  available: boolean; now: Nums | null; before: Nums | null; notes: string[];
}

const cache = new Map<string, { at: number; data: Promise<{ sent: number; replies: number; interested: number } | null> }>();
const STATS_MS = 10 * 60_000;
export function _resetPeriodCache() { cache.clear(); }
/** EmailBison totals for the client's workspaces over one range (null = not read). Cached 10 minutes; at most 300 kept. */
function statsFor(stats: BisonStatsFn, bison: string[], r: PRange): Promise<{ sent: number; replies: number; interested: number } | null> {
  const k = `${bison.join(',')}|${r.from}|${r.to}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < STATS_MS) return hit.data;
  if (cache.size >= 300) cache.delete(cache.keys().next().value as string);
  const data = (async () => {
    if (!bison.length) return null;
    const t = { sent: 0, replies: 0, interested: 0 };
    // EmailBison's end date is included: the day before `to`.
    for (const id of bison) { const s = await stats(Number(id), r.from, addDays(r.to, -1)); t.sent += s.sent; t.replies += s.replies; t.interested += s.interested; }
    return t;
  })();
  cache.set(k, { at: Date.now(), data });
  data.catch(() => cache.delete(k));
  return data;
}

/** The client's day (New York, as the rest of the portal). */
const etDay = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/** GET /hq/api/portal/period?ch=email|linkedin|ai&p=<preset>[&y&q&y2&q2|&from&to[&from2&to2]] for a client session. */
export async function portalPeriod(at: Pick<HqAirtable, 'list'>, stats: BisonStatsFn, user: HqUser, q: Record<string, string | undefined>, now = Date.now()): Promise<{ status: number; body: unknown }> {
  if (user.role !== 'client' || !user.clientRec) return { status: 403, body: { error: 'The portal is for client logins.' } };
  const channel = (['email', 'linkedin', 'ai'] as const).find((c) => c === q.ch);
  if (!channel) return { status: 400, body: { error: 'Pick a channel.' } };
  const today = etDay(now);
  const pair = periodPair(q, today);
  if ('error' in pair) return { status: 400, body: pair };
  const base = { channel, preset: (q.p ?? 'last30') as PeriodPreset, ...pair };
  if (channel === 'linkedin') return { status: 200, body: { ...base, available: false, now: null, before: null, notes: ['LinkedIn numbers come as fixed totals (the last 10, 30, 60 and 120 days), not by date, so only "Last 30 days" can be shown.'] } satisfies PeriodAnswer };
  if (channel === 'ai') return { status: 200, body: { ...base, available: false, now: null, before: null, notes: ['AI caller numbers are all-time totals only (not by date), so they cannot be split into periods yet.'] } satisfies PeriodAnswer };
  const src = await clientSource(at, user.clientRec, PARTS_FOR.period, now);
  const mine = src ? slice(src, user.clientRec) : null;
  if (!mine) return { status: 404, body: { error: 'Your account is not linked to a client yet. Please contact your Dulcy team.' } };
  const bison = [...new Set(mine.group.map((w) => val(w.fields.ID)).filter((x) => /^\d{1,9}$/.test(x)))];
  const notes: string[] = [];
  // EMAILS_READ_DAYS 0 = the Emails read is all time (2026-11-30): every range can be counted.
  const readFrom = EMAILS_READ_DAYS > 0 ? etDay(now - EMAILS_READ_DAYS * DAY) : '0000-00-00';
  const booked = (r: PRange): number | null => {
    if (r.from < readFrom) return null;
    return mine.emails.filter((e) => e.fields[EF.dnc] !== true).filter((e) => { const d = (val(e.fields[XF.meetingBookedAt]) || val(e.fields[XF.callBookedAt])).slice(0, 10); return !!d && d >= r.from && d < r.to; }).length;
  };
  const read = async (r: PRange): Promise<Nums> => {
    const s = await statsFor(stats, bison, r).catch(() => null);
    return { sent: s?.sent ?? null, replies: s?.replies ?? null, interested: s?.interested ?? null, booked: booked(r) };
  };
  const [cur, prev] = await Promise.all([read(pair.cur), read(pair.prev)]);
  if (!bison.length) notes.push('Emails sent, replies and interested: UNKNOWN (no EmailBison workspace on record for you yet).');
  else if (cur.sent === null || prev.sent === null) notes.push('Emails sent, replies and interested: UNKNOWN right now (our sending platform did not answer). Try again in a minute.');
  if (cur.booked === null || prev.booked === null) notes.push(`Meetings booked: UNKNOWN before ${readFrom} (the portal keeps two years of meetings).`);
  return { status: 200, body: { ...base, available: true, now: cur, before: prev, notes } satisfies PeriodAnswer };
}
