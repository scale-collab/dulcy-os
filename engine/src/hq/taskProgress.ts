// Task progress and estimates (Alex 2026-11-29: "Can we start a small like estimated completion time
// and a progress bar that fills as it progresses for all agents").
//
// CLAUDE.md non-negotiable 6 says "No invented percentages of completion", so:
//   • the bar fills only from real data: the task's own steps ("Step 3 of 5 · Verifying the emails")
//     when the agent knows them, otherwise the status stage (Not started → In progress → Waiting on
//     you → Done). No percentage number is ever produced.
//   • the estimate is the agent's own history: the median time (started → done) of its done tasks of
//     the same kind (the task key's prefix before the first ':', e.g. "fixit", "plan") in the last 90
//     days; else of all its done tasks; at least 3 of them, otherwise "No estimate yet".
// 2026-11-30 (Alex: "I want to know the percentage, how close it is to being completed and the estimated times ...
// every single task has no estimates"; RULES.md 2026-11-30): the percentage is shown, but only from real steps
// (step of total: a share of counted steps, never a guess; a stage-only task shows none until it posts steps).
// Every task gets an estimate, best source first: the agent's own stated time (its update link, eta_minutes), the
// pace of its real steps (time so far / steps done x total), the agent's history (above), else a first estimate for
// the task's kind (DEFAULT_ETA_MS, said as "First estimate"). "No estimate yet" only in a task's first minutes.
// Everything here is pure except etaStats (one grouped query for the whole list).
import type { Db } from '../db/pool.js';
import type { TaskStatus } from './agentTasks.js';

export const ETA_MIN_SAMPLES = 3;
export const ETA_WINDOW_DAYS = 90;
export const MAX_STEPS = 50;
export const LABEL_MAX = 80;
/**
 * The realistic time per kind of task (Alex 2026-11-30: '"New campaign for Twenty West: usually 3 days" is wrong; a
 * campaign is a couple of hours of work'). Work kinds = the hands-on time; calendar kinds (an inbox ramping or resting)
 * really take days. Used until the agent states one or posts steps, and instead of a work kind's history when that
 * history is more than HISTORY_CAP_X times this (it then measured waiting on Alex, a client or a warm-up, not work).
 */
export const DEFAULT_ETA_MS: Record<string, number> = {
  plan: 2 * 3_600_000, 'plan-next': 3_600_000, onboard: 2 * 3_600_000, 'scribe-copy': 3_600_000,
  fixit: 2 * 3_600_000, bounce: 2 * 3_600_000, 'riley-retry': 30 * 60_000,
  ramp: 24 * 3_600_000, rest: 3 * 86_400_000,
  // Sienna's full-video edit in OpusClip (2026-12-07): about 45 minutes until she states her own estimate.
  edit: 45 * 60_000,
};
export const DEFAULT_ETA_OTHER_MS = 2 * 3_600_000;
/** Kinds whose time is calendar time: their history is used as it is. */
export const CALENDAR_KINDS: ReadonlySet<string> = new Set(['ramp', 'rest']);
export const HISTORY_CAP_X = 3;
/** "No estimate yet" only this long after the work started. */
export const NO_ESTIMATE_GRACE_MS = 5 * 60_000;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const NY = 'America/New_York';

export interface TaskSteps { step: number; total: number; label: string }
/** What the bar shows: the real steps, or the status stage (3 stages after "Not started"). */
export type ProgressView =
  | { mode: 'steps'; step: number; total: number; label: string; filled: number; of: number; text: string; pct: number }
  | { mode: 'stage'; stage: TaskStatus; filled: number; of: number; text: string; pct?: number | null };
export interface EtaView {
  /** One short line: "Usually ~2 h · expected by 4:30 PM ET", "No estimate yet", "Done in 1 h 20 m"… */
  text: string;
  tone: 'muted' | 'warn' | 'good';
  /** Not done, past the expected time, and not waiting on Alex or on a planned wait. */
  late: boolean;
  medianMs: number | null;
  samples: number;
  /** Where the estimate comes from: history (kind / agent), the agent's own word, its steps' pace, or the first estimate. */
  basis: 'kind' | 'agent' | 'stated' | 'steps' | 'default' | null;
  expectedAt: string | null;
}
export interface EtaStat { n: number; medianMs: number }
export type EtaStats = Map<string, EtaStat>;

const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The kind of task: its key's prefix before the first ':' ("fixit:Riley:ab12" → "fixit"). Pure. */
export const taskKind = (key: string | null | undefined) => String(key ?? '').split(':')[0].trim().toLowerCase();

/**
 * Check step / total / label (0 ≤ step ≤ total ≤ 50, total ≥ 1, whole numbers; the label at most 80
 * characters on one line). null = clear the steps. Pure.
 */
export function checkSteps(p: unknown): TaskSteps | null | { error: string } {
  if (p === null) return null;
  if (typeof p !== 'object' || p === undefined) return { error: 'progress must be {step, total, label?}' };
  const o = p as Record<string, unknown>;
  const step = o.step, total = o.total;
  if (typeof step !== 'number' || typeof total !== 'number' || !Number.isInteger(step) || !Number.isInteger(total)) return { error: 'step and total must be whole numbers' };
  if (total < 1 || total > MAX_STEPS) return { error: `total must be 1 to ${MAX_STEPS}` };
  if (step < 0 || step > total) return { error: 'step must be 0 to total' };
  if (o.label !== undefined && o.label !== null && typeof o.label !== 'string') return { error: 'label must be text' };
  return { step, total, label: oneLine(o.label, LABEL_MAX) };
}

export const STAGE_LABEL: Record<TaskStatus, string> = { open: 'Not started', in_progress: 'In progress', waiting_alex: 'Waiting on you', done: 'Done' };
const STAGE_FILL: Record<TaskStatus, number> = { open: 0, in_progress: 1, waiting_alex: 2, done: 3 };

/** The bar and its text. Real steps when known (a done task is full); else the stage. Pure. */
export function progressView(t: { status: TaskStatus; step: number | null; total: number | null; label: string | null }): ProgressView {
  if (t.total && t.total > 0 && t.step !== null && t.step !== undefined) {
    const label = oneLine(t.label, LABEL_MAX);
    if (t.status === 'done') return { mode: 'steps', step: t.total, total: t.total, label, filled: t.total, of: t.total, text: 'Done', pct: 100 };
    const pct = Math.round((t.step / t.total) * 100);
    return { mode: 'steps', step: t.step, total: t.total, label, filled: t.step, of: t.total, text: `Step ${t.step} of ${t.total} · ${pct}%${label ? ` · ${label}` : ''}`, pct };
  }
  // No steps: no share is known, so no percentage (except the two ends).
  return { mode: 'stage', stage: t.status, filled: STAGE_FILL[t.status] ?? 0, of: 3, text: STAGE_LABEL[t.status] ?? String(t.status), pct: t.status === 'done' ? 100 : t.status === 'open' ? 0 : null };
}

// ---------- durations and times (New York, the HQ convention) ----------
/** "~25 min", "~1.5 h", "~6 h", "~3 d". Pure. */
export function approxDuration(ms: number): string {
  if (ms < HOUR) return `~${Math.max(1, Math.round(ms / MIN))} min`;
  if (ms < 10 * HOUR) { const h = Math.round((ms / HOUR) * 2) / 2; return `~${h} h`; }
  if (ms < 48 * HOUR) return `~${Math.round(ms / HOUR)} h`;
  return `~${Math.round(ms / DAY)} d`;
}
/** "under a minute", "45 m", "1 h 20 m", "2 d 3 h". Pure. */
export function exactDuration(ms: number): string {
  const mins = Math.round(ms / MIN);
  if (mins < 1) return 'under a minute';
  if (mins < 60) return `${mins} m`;
  if (mins < 24 * 60) { const h = Math.floor(mins / 60), m = mins % 60; return `${h} h${m ? ` ${m} m` : ''}`; }
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60);
  return `${d} d${h ? ` ${h} h` : ''}`;
}
const nyParts = (d: Date) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: NY, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: NY });
/** "4:30 PM ET" today, "12/1, 4:30 PM ET" within 6 days, "12/9" later (New York time; slashes, no weekday). Pure. */
export function whenText(at: Date, now: Date): string {
  const p = nyParts(at);
  const time = `${p.hour}:${p.minute} ${p.dayPeriod} ET`;
  if (nyDay(at) === nyDay(now)) return time;
  if (Math.abs(at.getTime() - now.getTime()) < 6 * DAY) return `${p.month}/${p.day}, ${time}`;
  return `${p.month}/${p.day}`;
}
/** Up to the next 5 minutes (an estimate is never shown to the minute). */
const roundUp5 = (ms: number) => Math.ceil(ms / (5 * MIN)) * 5 * MIN;

/** The median from history for this agent and kind (≥ 3 samples), else all its tasks (≥ 3), else none. Pure. */
export function pickStat(stats: EtaStats, agent: string, kind: string): { stat: EtaStat; basis: 'kind' | 'agent' } | null {
  const k = stats.get(`${agent}|${kind}`);
  if (k && k.n >= ETA_MIN_SAMPLES) return { stat: k, basis: 'kind' };
  const a = stats.get(`${agent}|*`);
  if (a && a.n >= ETA_MIN_SAMPLES) return { stat: a, basis: 'agent' };
  return null;
}

/** The estimate line for one task. Pure. */
export function etaView(t: { agent: string; key: string; status: TaskStatus; started: string; done: string | null; waitingUntil: string | null; etaAt?: string | null; step?: number | null; total?: number | null }, stats: EtaStats, now = new Date()): EtaView {
  const none = (text: string, tone: EtaView['tone'] = 'muted'): EtaView => ({ text, tone, late: false, medianMs: null, samples: 0, basis: null, expectedAt: null });
  const started = Date.parse(t.started);
  if (t.status === 'done') {
    const done = t.done ? Date.parse(t.done) : NaN;
    return Number.isFinite(done) && Number.isFinite(started) && done > started ? none(`Done in ${exactDuration(done - started)}`, 'good') : none('Done', 'good');
  }
  const kind = taskKind(t.key);
  const work = DEFAULT_ETA_MS[kind] ?? DEFAULT_ETA_OTHER_MS;
  const raw = pickStat(stats, t.agent, kind);
  // A work kind's history that is far longer than the work itself measured waiting, not work: not an estimate.
  const tooLong = !!raw && !CALENDAR_KINDS.has(kind) && raw.stat.medianMs > HISTORY_CAP_X * work;
  const picked = tooLong ? null : raw;
  const usual = picked ? `usually ${approxDuration(picked.stat.medianMs)}` : '';
  const base = (text: string, tone: EtaView['tone'], late: boolean, expectedAt: string | null): EtaView =>
    ({ text, tone, late, medianMs: picked?.stat.medianMs ?? null, samples: picked?.stat.n ?? 0, basis: picked?.basis ?? null, expectedAt });
  // A planned wait (an account resting until its retest) is not late.
  const wait = t.waitingUntil ? Date.parse(t.waitingUntil) : NaN;
  if (Number.isFinite(wait) && wait > now.getTime()) return base(`Waiting until ${whenText(new Date(wait), now)}`, 'muted', false, null);
  if (!Number.isFinite(started)) return none('No estimate yet');
  const other = (basis: EtaView['basis'], at: number, words: string): EtaView => {
    const expected = new Date(roundUp5(at));
    const past = now.getTime() > expected.getTime();
    if (past && t.status === 'waiting_alex') return { text: `Waiting on you (${words})`, tone: 'muted', late: false, medianMs: null, samples: 0, basis, expectedAt: expected.toISOString() };
    if (past) return { text: `Taking longer than expected (${words}: ${whenText(expected, now)})`, tone: 'warn', late: true, medianMs: null, samples: 0, basis, expectedAt: expected.toISOString() };
    return { text: `${words[0].toUpperCase()}${words.slice(1)} · expected by ${whenText(expected, now)}`, tone: 'muted', late: false, medianMs: null, samples: 0, basis, expectedAt: expected.toISOString() };
  };
  // 1. The agent's own word (its update link: eta_minutes).
  const stated = t.etaAt ? Date.parse(t.etaAt) : NaN;
  if (Number.isFinite(stated)) return other('stated', stated, `${t.agent}'s estimate`);
  // 2. The pace of its real steps: time so far / steps done x total.
  if (t.step && t.total && t.step > 0 && t.step < t.total && now.getTime() > started && t.status !== 'waiting_alex') {
    const per = (now.getTime() - started) / t.step;
    return other('steps', now.getTime() + per * (t.total - t.step), `about ${approxDuration(per * (t.total - t.step))} left at this pace`);
  }
  // 4. No history: a first estimate for the kind (not in a task's first minutes, before anyone has looked at it).
  if (!picked) {
    if (t.status === 'open' && now.getTime() - started < NO_ESTIMATE_GRACE_MS) return none('No estimate yet');
    const ms = work;
    return other('default', started + ms, tooLong || !CALENDAR_KINDS.has(kind) ? `about ${approxDuration(ms).replace(/^~/, '')} of work` : `first estimate ${approxDuration(ms)}`);
  }
  // 3. The agent's history.
  const expected = new Date(roundUp5(started + picked.stat.medianMs));
  if (now.getTime() <= expected.getTime()) return base(`Usually ${approxDuration(picked.stat.medianMs)} · expected by ${whenText(expected, now)}`, 'muted', false, expected.toISOString());
  // Past the usual time. Waiting on Alex is not the agent running late: say so plainly, no warning.
  if (t.status === 'waiting_alex') return base(`Waiting on you (${usual})`, 'muted', false, expected.toISOString());
  return base(`Taking longer than usual (${usual})`, 'warn', true, expected.toISOString());
}

/**
 * The medians, in ONE grouped query: per agent and kind, and per agent overall, from the tasks done in
 * the last 90 days (a task inserted already done has no duration and is not counted).
 */
export async function etaStats(db: Db, now = new Date()): Promise<EtaStats> {
  const r = await db.query(
    `SELECT agent, split_part(lower(COALESCE(source_key,'')), ':', 1) AS kind, GROUPING(split_part(lower(COALESCE(source_key,'')), ':', 1)) AS all_kinds,
            count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM done_at - started_at)) AS med
       FROM hq_agent_tasks
      WHERE status='done' AND done_at IS NOT NULL AND done_at > started_at AND done_at > $1::timestamptz - ($2::int * interval '1 day') AND done_at <= $1::timestamptz
      GROUP BY GROUPING SETS ((agent, split_part(lower(COALESCE(source_key,'')), ':', 1)), (agent))`,
    [now, ETA_WINDOW_DAYS]);
  const out: EtaStats = new Map();
  for (const x of r.rows) out.set(`${x.agent}|${Number(x.all_kinds) ? '*' : String(x.kind)}`, { n: Number(x.n), medianMs: Math.round(Number(x.med) * 1000) });
  return out;
}
