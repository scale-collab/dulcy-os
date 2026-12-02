// Out of office and "check back later" never get a reply; they get ONE follow-up on the right day (Alex 2026-12-01:
// "Out of office: reply with nothing. If the auto-reply gives a return date, schedule one follow-up for the day after
// they return"; "check back in 3 months: never lose the lead"). The thread is armed with the existing follow-up
// scheduler's fields (State Scheduled + Due At + Follow-up Type), so sean.followup drafts it when the day comes. Nothing
// here sends. The date comes from the message itself (parsed here, no model call) or from Echo's "follow_up_on" when Echo
// classified the reply.
// The HQ replier's "Follow-up later" row is Auto-send / Draft / Skip again (Alex 2026-12-02: "I'd rather it go back to
// auto-send, draft or skip"), stored like every other reply type (Routing Settings JSON groups + the old fields) and
// read here: Skip = the later message is never scheduled; Draft (the default) = it waits for a person on the day;
// Auto-send = it goes out by itself on the day, only at or above the client's auto-send confidence.
import { RA } from './emailsFields.js';
import { autoSendDecision, type ClientSettings } from './settings.js';

export const LATER_TYPES = ['Out of Office', 'Check Back Later'] as const;
export type LaterType = (typeof LATER_TYPES)[number];
export const isLater = (t: string): t is LaterType => (LATER_TYPES as readonly string[]).includes(t);

const DAY = 86_400_000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** "YYYY-MM-DD" of a date in New York. Pure. */
export const nyDay = (t: number | Date): string => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const valid = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const monthOf = (s: string) => MONTHS.findIndex((m) => m.startsWith(s.toLowerCase().replace(/\.$/, '').slice(0, 3))) + 1;

/** A month/day with no year: this year, or next year when it has passed (a reply in December about "January 2"). */
function withYear(m: number, d: number, today: string, y?: number): string {
  const ty = Number(today.slice(0, 4));
  if (y) return valid(y, m, d) ? iso(y, m, d) : '';
  if (!valid(ty, m, d) && !valid(ty + 1, m, d)) return '';
  const day = iso(ty, m, d);
  return day < addDays(today, -1) ? iso(ty + 1, m, d) : day;
}

/** The prospect's own words, without the quoted history under "On … wrote:". Pure. */
export const ownWords = (text: string): string => String(text ?? '').split(/\n\s*(?:On\s[^\n]+wrote:|-{2,}\s*Original Message|From:\s)/i)[0].replace(/^>.*$/gm, '');

/** Every explicit date in the text, in order ("January 1", "Jan 1st, 2027", "1 January", "12/5", "2026-12-05", "Monday"). Pure. */
export function datesIn(text: string, today: string): { day: string; at: number }[] {
  const t = ownWords(text);
  const out: { day: string; at: number }[] = [];
  const push = (day: string, at: number) => { if (day) out.push({ day, at }); };
  for (const m of t.matchAll(/\b(20\d\d)-(\d{2})-(\d{2})\b/g)) push(valid(+m[1], +m[2], +m[3]) ? iso(+m[1], +m[2], +m[3]) : '', m.index ?? 0);
  for (const m of t.matchAll(new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d\\d))?\\b`, 'gi'))) push(withYear(monthOf(m[1]), +m[2], today, m[3] ? +m[3] : undefined), m.index ?? 0);
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}(?:,?\\s+(20\\d\\d))?\\b`, 'gi'))) push(withYear(monthOf(m[2]), +m[1], today, m[3] ? +m[3] : undefined), m.index ?? 0);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : undefined;
    push(withYear(+m[1], +m[2], today, y), m.index ?? 0);
  }
  for (const m of t.matchAll(/\b(?:on\s+|until\s+|till\s+|back\s+)(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
    const want = WEEKDAYS.indexOf(m[1].toLowerCase());
    const now = new Date(`${today}T12:00:00Z`).getUTCDay();
    push(addDays(today, ((want - now + 7) % 7) || 7), m.index ?? 0);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** "in 3 months", "a few weeks", "next quarter", "after the new year", "in March": the day it points to ('' = none). Pure. */
export function relativeDay(text: string, today: string): string {
  const t = ownWords(text).toLowerCase();
  const words: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, couple: 2, 'a couple of': 2, 'a couple': 2, three: 3, few: 3, 'a few': 3, four: 4, five: 5, six: 6, nine: 9, twelve: 12 };
  const n = (x: string) => (/^\d+$/.test(x) ? Number(x) : words[x.trim()] ?? NaN);
  const m = /\b(?:in|after|about|another|for)\s+(\d+|a couple(?: of)?|a few|couple|few|an?|one|two|three|four|five|six|nine|twelve)\s+(day|week|month|year)s?\b/.exec(t)
    ?? /\b(\d+|a couple(?: of)?|a few|couple|few|two|three|four|five|six)\s+(day|week|month|year)s?\s+(?:from now|out|time)\b/.exec(t);
  if (m && Number.isFinite(n(m[1]))) {
    const k = n(m[1]);
    if (m[2] === 'day') return addDays(today, k);
    if (m[2] === 'week') return addDays(today, 7 * k);
    const d = new Date(`${today}T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + (m[2] === 'year' ? 12 * k : k));
    return d.toISOString().slice(0, 10);
  }
  if (/\bnext week\b/.test(t)) return addDays(today, 7);
  if (/\bnext month\b/.test(t)) return addDays(today, 30);
  if (/\bnext quarter\b|\bq[1-4]\b/.test(t)) {
    const q = /\bq([1-4])\b/.exec(t);
    const y = Number(today.slice(0, 4)), cur = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;
    const want = q ? Number(q[1]) : (cur % 4) + 1;
    const year = want <= cur ? y + 1 : y;
    return iso(year, (want - 1) * 3 + 1, 5);
  }
  if (/\bnext year\b|\b(?:after|in) the new year\b|\bafter the holidays\b/.test(t)) return withYear(1, 5, today);
  const mm = new RegExp(`\\b(?:in|after|around|early|mid|late)\\s+${MON}\\b`, 'i').exec(t);
  if (mm) return withYear(monthOf(mm[1]), 5, today);
  return '';
}

/** Monday when the day falls on a weekend. Pure. */
const weekday = (day: string) => { const w = new Date(`${day}T12:00:00Z`).getUTCDay(); return w === 6 ? addDays(day, 2) : w === 0 ? addDays(day, 1) : day; };

export interface LaterPlan { day: string; due: string; why: string; label: string; fromMessage: boolean }

/**
 * When the one follow-up goes out. Out of office: the day after the return date (from the message, else Echo's
 * follow_up_on); no date given = 7 days. Check back later: the date they named; none = 7 days (Alex 2026-12-01). Never in the past,
 * never on a weekend; 9:00 New York. Pure.
 */
export function laterPlan(o: { type: LaterType; text: string; followUpOn?: string; now?: number }): LaterPlan {
  const now = o.now ?? Date.now();
  const today = nyDay(now);
  const said = /^\d{4}-\d{2}-\d{2}$/.test(o.followUpOn ?? '') ? String(o.followUpOn) : '';
  const explicit = datesIn(o.text, today).map((x) => x.day).filter((d) => d >= today);
  let day = '', fromMessage = true;
  if (o.type === 'Out of Office') {
    const back = explicit[explicit.length - 1] || said; // "out from Dec 1 until Jan 2": the last date is the return
    day = back ? addDays(back, 1) : (fromMessage = false, addDays(today, 7));
  } else {
    const when = explicit[0] || relativeDay(o.text, today) || said;
    day = when || (fromMessage = false, addDays(today, 7));
  }
  if (day <= today) day = addDays(today, 1);
  day = weekday(day);
  const due = new Date(Date.parse(`${day}T14:00:00Z`)).toISOString(); // 9:00 EST / 10:00 EDT
  const short = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  const why = o.type === 'Out of Office' ? (fromMessage ? 'back from OOO' : 'out of office, no return date given') : (fromMessage ? 'asked to check back' : 'asked to check back, no date given');
  return { day, due, why, label: `Follow-up scheduled ${short} (${why})`, fromMessage };
}

/** The Emails fields that arm the one follow-up (the existing scheduler's fields; no draft, nothing to approve). Pure. */
export function scheduleLaterFields(type: LaterType, plan: LaterPlan, o: { intent?: string; reason?: string; theySaid?: string; replyAt?: string; now?: number } = {}): Record<string, unknown> {
  const now = new Date(o.now ?? Date.now()).toISOString();
  return {
    [RA.state]: 'Scheduled', [RA.dueAt]: plan.due, [RA.followupType]: type, [RA.draft]: '', [RA.humanAction]: 'None',
    [RA.intent]: o.intent || type, [RA.seanReason]: `${plan.label}. ${o.reason ?? ''}`.trim(), [RA.seanInput]: '', [RA.updatedAt]: now,
    [RA.policy]: JSON.stringify({ agent: 'sean', action: 'scheduled', followupType: type, followUpOn: plan.day, scheduledWhy: plan.why, scheduledLabel: plan.label, they_said: o.theySaid ?? '', latestReplyAt: o.replyAt ?? '', seanFollowupsSent: 0 }),
  };
}

/**
 * The client's choice for the later message of this type (HQ → AI replier → Reply controls → Follow-up later). Pure.
 *   skip  = the type's group is "Do Not Reply": no later message is scheduled at all
 *   auto  = a sure, clean later message would go out by itself under the client's settings (same check as every auto-send)
 *   draft = everything else (the default, also with no settings row): it waits for a person on the day
 */
export function laterChoice(s: ClientSettings, type: LaterType): 'auto' | 'draft' | 'skip' {
  if (s.routes[type] === 'Do Not Reply') return 'skip';
  return autoSendDecision(s, { action: 'reply', intent: type, confidence: 100, draft: 'ok' }, 0, true).auto ? 'auto' : 'draft';
}

/**
 * Does the later message go out by itself on the day? The normal auto-send rule (autoSendDecision: engine switch, client
 * on, mode, Always Require Human Review, placeholders, max automatic replies), and always the client's minimum auto
 * confidence too, even where the old OOO Mode = Auto Send skipped it (Alex 2026-12-02: auto-send only at or above the
 * threshold; otherwise it waits for a person). Pure.
 */
export function laterSendDecision(s: ClientSettings, type: LaterType, d: { action: string; confidence?: number; draft: string }, autoSentBefore: number, engineOn = true): { auto: boolean; why: string } {
  if (laterChoice(s, type) === 'skip') return { auto: false, why: `${type}: Skip (no later message)` };
  const base = autoSendDecision(s, { ...d, intent: type }, autoSentBefore, engineOn);
  if (!base.auto) return base;
  const c = (Number(d.confidence) || 0) / 100;
  if (c < s.minConfidence) return { auto: false, why: `confidence ${Math.round(c * 100)}% is under the client's ${Math.round(s.minConfidence * 100)}%` };
  return { auto: true, why: `${type}: Auto-send (${Math.round(c * 100)}% ≥ ${Math.round(s.minConfidence * 100)}%)` };
}
