// HQ round 9 (Alex 2026-11-29, hq/feedback-2026-11-29.md "Campaigns list" + "Campaign page"): plain campaign
// facts worked out from the real data, never guessed. All pure (no reads).
//   - phaseOf: ONE status per campaign row (Building · Ready to launch · Live · Paused · Finishing · Completed).
//     "100% done campaigns still say Build Ready": the old Workflow Stage is often left on Build Ready after a
//     campaign goes live, so the status comes from Campaign Status + the "launch next campaign by" date instead.
//   - launchNextBy (Alex 2026-11-29, replaces round 9's 90% "bulk done by"): the first day the campaign's
//     scheduled emails fall below its full daily volume (inboxes' daily limits / max emails a day), simulated
//     day by day from its own settings: the day the next campaign must be launched. UNKNOWN (null) when a
//     number it needs is missing.
//   - nextPlanText: "Next campaign: being planned / building / live since 11/28" (the next-campaign plan in words).
//   - variantRead: Atlas's one line on which variant leads, with the sample size caveat.
//   - inboxCap: the inbox cap the old Campaign Center showed (campaign/rules.ts inboxTarget).
//   - richToPlain / plainToRich: the sequence bodies are Airtable rich text; the API returns them as markdown
//     with "\_" escapes, which showed as "{FIRST\_NAME}" in HQ ("first / _ last name").
import { inboxTarget } from '../campaign/rules.js';

// ---------- one status per campaign ----------
export type Phase = 'building' | 'ready' | 'live' | 'paused' | 'finishing' | 'completed';
export const PHASE_ORDER: Phase[] = ['live', 'finishing', 'ready', 'building', 'paused', 'completed'];
export const PHASE_LABEL: Record<Phase, string> = {
  building: 'Building', ready: 'Ready to launch', live: 'Live', paused: 'Paused', finishing: 'Finishing', completed: 'Completed',
};
/** The legend (shown under the list and as each status chip's tooltip). */
export const PHASE_HELP: Record<Phase, string> = {
  building: 'Not built yet: the list, copy, client approval or the EmailBison build is still in progress.',
  ready: 'Built in EmailBison as a draft, not sending yet. Launch starts it.',
  live: 'Sending: new leads are still getting their first email.',
  finishing: 'Past its "launch next campaign by" day: no new leads left, only follow-ups, and the inboxes have spare capacity for the next campaign.',
  paused: 'Stopped before the end (Inactive): nothing is sending.',
  completed: 'Finished: nothing left to send (Completed in EmailBison, or Inactive after every lead was contacted).',
};
/** Progress (leads contacted ÷ leads) from which every lead counts as having had email 1 (shown as 100%). */
export const FIRST_EMAIL_DONE = 0.995;
export interface PhaseInput { status: string; stage: string; progress: number; launchBy?: Pick<LaunchBy, 'date'> | null; today: string }
/** The status of one campaign. Pure. */
export function phaseOf(c: PhaseInput): Phase {
  const p = c.progress > 1 ? c.progress / 100 : c.progress;
  if (c.status === 'Completed') return 'completed';
  if (c.status === 'Inactive') return p >= FIRST_EMAIL_DONE ? 'completed' : 'paused';
  // Finishing = on or past the "launch next campaign by" day (Alex 2026-11-29: the same date). Only when that
  // date is UNKNOWN: 99.5%+ of the leads contacted (reads "100%" on screen: every lead has had email 1).
  if (c.status === 'Active') {
    const d = c.launchBy?.date;
    return (d ? d <= c.today : p >= FIRST_EMAIL_DONE) ? 'finishing' : 'live';
  }
  if (c.status === 'Uploaded' || c.stage === 'Launch Ready') return 'ready';
  return 'building';
}

// ---------- launch the next campaign by ----------
export const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
export interface LaunchInput {
  totalLeads: number; contacted: number; sent: number;
  /** Email steps in the sequence (1-4); 0 = unknown. */
  steps: number;
  /** Days between emails (the campaign's setting; default 2, RULES 2026-11-18). */
  daysBetween: number;
  /** The campaign's full daily volume: min(sum of its inboxes' daily limits, max emails per day); 0 = unknown. */
  perDay: number;
  /** New leads a day (max new leads per day); 0 = 80% of perDay (RULES 2026-11-23). */
  newPerDay: number;
  /** Sending days, Monday first. */
  days: boolean[];
  /** When sending started (Started At), else the planned start / launch date; '' = unknown. */
  start: string;
  /** Today (YYYY-MM-DD, New York). */
  today: string;
  /** How the daily volume was found, for the basis line (e.g. "50 inboxes' daily limits"). */
  perDayFrom?: string;
}
export interface LaunchBy {
  /** YYYY-MM-DD: the FIRST sending day whose scheduled emails fall below the full daily volume; null = UNKNOWN. */
  date: string | null;
  /** true = that day is today (or already passed): the inboxes have spare capacity now. */
  now: boolean;
  /** Why there is no date (UNKNOWN), or '' when there is one. */
  unknown: string;
  /** The numbers it used, in words. */
  basis: string;
}
/** The one-line hint under "Launch next campaign by <date>" (Alex 2026-11-29). */
export const LAUNCH_HINT = 'after this day the inboxes have spare capacity';
const DAY_MS = 86_400_000;
const isDay = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x);
const dayNum = (d: string) => Math.floor(Date.parse(`${d}T12:00:00Z`) / DAY_MS);
const dayStr = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
/** Monday = 0 ... Sunday = 6. */
const weekday = (n: number) => (new Date(n * DAY_MS).getUTCDay() + 6) % 7;
const fmt = (x: number) => Math.round(x).toLocaleString('en-US');
export function daysLine(days: boolean[]): string {
  const on = DAY_NAMES.filter((_, i) => days[i]);
  if (on.length === 7) return 'every day';
  if (on.length === 5 && days.slice(0, 5).every(Boolean)) return 'Mon to Fri';
  return on.join(', ');
}

/**
 * When to launch the NEXT campaign (Alex 2026-11-29: "10,000 leads, 50 inboxes, 3-step sequence = 30,000
 * emails; 50 inboxes ≈ 750 emails a day; the day that full daily volume no longer sends is when the next
 * campaign needs to be launched, while the old one finishes and the accounts switch over"). Pure.
 * A day-by-day plan of what EmailBison sends from the campaign's own settings: each sending day the
 * follow-ups that are due go first, then new leads (up to the new-leads cap) with what is left of the daily
 * volume; each lead's next email is due "days between emails" later and goes out on the next sending day.
 * The answer is the FIRST sending day on which no new leads are left and the scheduled emails are below the
 * full daily volume (the start-up days, when only the new-leads cap holds the volume down, do not count).
 * Replies, bounces and unsubscribes end some sequences early, so the real day can only be the same or
 * earlier. A campaign already sending is planned from today: leads not contacted yet, plus the follow-ups
 * still owed to contacted leads (leads x steps − sent), spread over the next (steps − 1) x days-between days.
 */
export function launchNextBy(x: LaunchInput): LaunchBy {
  const unknown = (why: string): LaunchBy => ({ date: null, now: false, unknown: why, basis: '' });
  if (!(x.totalLeads > 0)) return unknown('the total leads are not known');
  if (!(x.steps > 0)) return unknown('the number of emails in the sequence is not known');
  if (!(x.perDay > 0)) return unknown('the daily sending volume is not known (no inboxes with a daily limit and no max emails per day)');
  if (!x.days.some(Boolean)) return unknown('no sending days are ticked');
  if (!isDay(x.today)) return unknown('today is not known');
  const gap = Math.max(1, Math.round(x.daysBetween) || 2);
  const cap = Math.floor(x.perDay);
  const newCap = Math.max(1, Math.min(cap, Math.floor(x.newPerDay > 0 ? x.newPerDay : cap * 0.8)));
  const total = x.totalLeads * x.steps;
  const basis = `${fmt(x.totalLeads)} leads × ${x.steps} email${x.steps === 1 ? '' : 's'} = ${fmt(total)} emails; full volume ${fmt(cap)} emails a day${x.perDayFrom ? ` (${x.perDayFrom})` : ''}, ${fmt(newCap)} new leads a day, ${gap} day${gap === 1 ? '' : 's'} between emails, ${daysLine(x.days)}`;
  const started = x.sent > 0 || x.contacted > 0;
  if (!started && !isDay(x.start.slice(0, 10))) return unknown('it has not started and has no start or launch date');
  const today = dayNum(x.today);
  const from = started ? today : Math.max(dayNum(x.start.slice(0, 10)), today);
  // The queue of emails due: { due day, step it is, count }.
  const queue: { due: number; step: number; count: number }[] = [];
  let fresh = Math.max(0, x.totalLeads - x.contacted);
  if (started) {
    const owed = Math.max(0, x.contacted * x.steps - x.sent);
    const span = Math.max(1, (x.steps - 1) * gap);
    for (let k = 0; k < span && owed > 0; k++) queue.push({ due: from + k, step: x.steps, count: owed / span });
  }
  for (let t = from; t < from + 730; t++) {
    if (!x.days[weekday(t)]) continue;
    let room = cap;
    queue.sort((a, b) => a.due - b.due);
    for (const q of queue) {
      if (q.due > t || room <= 0 || q.count <= 0) continue;
      const take = Math.min(q.count, room);
      q.count -= take; room -= take;
      if (q.step < x.steps) queue.push({ due: t + gap, step: q.step + 1, count: take });
    }
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].count <= 1e-9) queue.splice(i, 1);
    const add = Math.min(fresh, newCap, Math.max(0, Math.floor(room)));
    if (add > 0) { fresh -= add; room -= add; if (x.steps > 1) queue.push({ due: t + gap, step: 2, count: add }); }
    // Below the full volume with no new leads left: from this day on the inboxes have spare capacity.
    if (fresh <= 0 && room > 1e-6) return { date: dayStr(t), now: t <= today, unknown: '', basis };
  }
  return unknown('the plan runs past two years');
}

// ---------- the next-campaign plan in words ----------
export type NextPhase = 'planned' | 'building' | 'live' | 'stopped';
const PLANNED = new Set(['planning', 'filters', 'tam', 'sample', 'approval1']);
const STOPPED = new Set(['rejected', 'copy_rejected', 'stuck']);
const md = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric' }) : '');
/** "Next campaign: being planned · Company sample" / "building · Finding contacts" / "live since 11/28" / "stopped · Stuck". Pure. */
export function nextPlanText(p: { state: string; label: string; updated: string } | null): { phase: NextPhase; text: string } | null {
  if (!p) return null;
  if (p.state === 'live') return { phase: 'live', text: `Next campaign: live since ${md(p.updated) || 'UNKNOWN'}` };
  if (STOPPED.has(p.state)) return { phase: 'stopped', text: `Next campaign: stopped (${p.label})` };
  if (PLANNED.has(p.state)) return { phase: 'planned', text: `Next campaign: being planned (${p.label})` };
  return { phase: 'building', text: `Next campaign: building (${p.label})` };
}

// ---------- Atlas's one line on the variants ----------
export interface VariantRow { step: number; variant: string; sent: number; replies: number; interested: number }
/** Sample size bands (the old Campaign Center: 2,000+ sent ideal, 1,000+ okay). */
export const SAMPLE = { ideal: 2000, okay: 1000 } as const;
const pc = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '0%');
/**
 * Which variant leads, by interested replies ÷ replies (the Variants table's quality measure), then replies ÷
 * sent. Email 1 first (where the angles are tested); otherwise the first email with 2+ variants that sent.
 * Always says the sample size. Pure; computed from the rows, never invented.
 */
export function variantRead(rows: VariantRow[]): { leader: string; text: string } {
  const steps = [...new Set(rows.map((r) => r.step))].sort((a, b) => a - b);
  const step = steps.find((s) => rows.filter((r) => r.step === s && r.sent > 0).length >= 2);
  if (step === undefined) return { leader: '', text: rows.length ? 'Only one variant has sent per email, so there is nothing to compare yet.' : 'No variant results yet.' };
  const vs = rows.filter((r) => r.step === step && r.sent > 0);
  const iRate = (r: VariantRow) => (r.replies ? r.interested / r.replies : 0);
  const rRate = (r: VariantRow) => r.replies / r.sent;
  const ranked = [...vs].sort((a, b) => iRate(b) - iRate(a) || rRate(b) - rRate(a) || b.sent - a.sent);
  const [a, b] = ranked;
  const name = (r: VariantRow) => `${r.step}${r.variant}`;
  const small = Math.min(a.sent, b.sent);
  const sample = small >= SAMPLE.ideal ? `Good sample: ${fmt(a.sent)} and ${fmt(b.sent)} sent.`
    : `${small >= SAMPLE.okay ? 'Okay' : 'Small'} sample: ${name(a)} ${fmt(a.sent)} sent, ${name(b)} ${fmt(b.sent)} sent; ${fmt(SAMPLE.ideal)}+ each is needed to call it.`;
  if (!vs.some((r) => r.replies > 0)) return { leader: '', text: `No replies yet on Email ${step}'s variants, so no variant leads. ${sample}` };
  const tie = iRate(a) === iRate(b) && rRate(a) === rRate(b);
  if (tie) return { leader: '', text: `Email ${step}: ${name(a)} and ${name(b)} are level (${pc(a.interested, a.replies)} of replies interested, ${pc(a.replies, a.sent)} reply rate). ${sample}` };
  const by = iRate(a) !== iRate(b)
    ? `${pc(a.interested, a.replies)} of its replies interested (${fmt(a.interested)} of ${fmt(a.replies)}) vs ${name(b)} ${pc(b.interested, b.replies)} (${fmt(b.interested)} of ${fmt(b.replies)})`
    : `the same interested share, more replies: ${pc(a.replies, a.sent)} reply rate vs ${name(b)} ${pc(b.replies, b.sent)}`;
  return { leader: name(a), text: `Variant ${name(a)} leads: ${by}. ${sample}` };
}

// ---------- the inbox cap (old Campaign Center) ----------
export interface InboxCap { total: number; generic: number; direct: number; leads: number; daysBetween: number; dailyLimit: number; text: string }
/**
 * The most inboxes this campaign's list can keep busy (RULES 2026-11-29: a limit, not a target; leads ÷ days
 * between emails ÷ daily limit per inbox, rounded up, per part). Daily limit = the median of the client's
 * inboxes (as the build), 15 when unknown. null = no leads known. Pure.
 */
export function inboxCap(generic: number, direct: number, daysBetween: number, limits: number[]): InboxCap | null {
  const g = Math.max(0, generic || 0), d = Math.max(0, direct || 0);
  if (!(g + d > 0)) return null;
  const sorted = limits.filter((x) => x > 0).sort((a, b) => a - b);
  const dailyLimit = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 15;
  const gap = Math.max(1, Math.round(daysBetween) || 2);
  const t = inboxTarget(g, d, gap, dailyLimit);
  const parts = [d ? `${fmt(d)} Direct → ${t.direct}` : '', g ? `${fmt(g)} Generic → ${t.generic}` : ''].filter(Boolean).join(', ');
  return { ...t, leads: g + d, daysBetween: gap, dailyLimit, text: `Up to ${t.total} inbox${t.total === 1 ? '' : 'es'}: ${parts} (leads ÷ ${gap} days between emails ÷ ${dailyLimit} a day per inbox). A limit, not a target.` };
}

// ---------- rich text (sequence bodies) ----------
/** Airtable rich text comes back as markdown with backslash escapes ("{FIRST\_NAME}"): shown without them. Pure. */
export const richToPlain = (t: string) => t.replace(/\\([\\_*#\-.!()[\]{}<>|`~+=])/g, '$1');
/** Back to rich text on save: the characters markdown would read as formatting are escaped again, so "{FIRST_NAME}" stays as typed. Pure. */
export const plainToRich = (t: string) => t.replace(/([\\_*`~])/g, '\\$1');
