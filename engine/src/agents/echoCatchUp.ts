// Echo catch-up (Alex 2026-11-28: "Echo must look for replies in the last 14 days that have no draft and draft
// them … so a reply that failed today gets drafted next run"). Every sean.draft run (each event and the hourly
// backup sweep) reads the replies of the last 14 days waiting on Dulcy and drafts those with no draft yet. This
// file keeps the part that makes that safe:
//   - one failing reply never stops the others: Echo notes the failure and moves on;
//   - each run counts one try per reply (the same job, retried, is not a second try);
//   - at 3 tries Echo stops retrying that reply: the Inbox shows "Echo couldn't draft: <reason>", and the
//     Activity Log + Riley (riley.collect → System Issues) are told once;
//   - a reply that already has a pending draft for this exact message is never drafted again (idempotent);
//   - an outage (every reply of the run failing the same way, or a rate limit / connection error) is not counted
//     against the replies: the run fails instead and is retried / logged like any failed job.
// The engine database keeps only the Emails record id, the reply time and the error (no prospect data).
import type { Db } from '../db/pool.js';
import { RA, val } from './emailsFields.js';

/** Echo stops retrying a reply after this many failed runs (Alex 2026-11-28). */
export const ECHO_MAX_TRIES = 3;
/** The catch-up window: replies of the last 14 days (the same window as the Inbox's "No draft yet"). */
export const CATCH_UP_DAYS = 14;
/** Echo's catch-up sweep runs at least this often (minutes), whatever the backup-sweep setting says. */
export const CATCH_UP_EVERY_MIN = 60;

/** The sweep interval for Echo's drafting: the configured one, but never slower than hourly (0 = hourly too). Pure. */
export const catchUpEveryMin = (configured: number) => (configured > 0 && configured <= CATCH_UP_EVERY_MIN ? configured : CATCH_UP_EVERY_MIN);

const key = (rec: string, replyAt: string) => `${rec}|${replyAt}`;

/**
 * The row already holds a draft for this exact prospect message (pending a person, or being sent): drafting it
 * again would make a second card. Echo's own drafts say which message they answer (policy.latestReplyAt); an
 * older draft without it counts when it was written after the message arrived. Pure.
 */
export function hasDraftFor(f: Record<string, unknown>, replyAt: string): boolean {
  if (val(f[RA.state]) !== 'Needs Approval' || !val(f[RA.draft])) return false;
  let p: Record<string, unknown> = {};
  try { const j = JSON.parse(val(f[RA.policy]) || '{}'); if (j && typeof j === 'object') p = j; } catch { /* no policy */ }
  if (p.latestReplyAt) return String(p.latestReplyAt) === replyAt;
  const upd = val(f[RA.updatedAt]);
  return !!upd && !!replyAt && Date.parse(upd) >= Date.parse(replyAt);
}

/** A known problem with this one reply (e.g. no client file): always a try against it, never an outage. */
export class ReplyProblem extends Error {}

/** A failure that is about the service, not the reply (rate limit, overload, connection, timeout). Pure. */
export function isTransient(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e);
  return /\b(429|500|502|503|504|529)\b|rate.?limit|overloaded|too many requests|timed out|timeout|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network/i.test(m);
}

/** Plain, short reason for the Inbox and the reports (no stack, no ids). Pure. */
export function reasonOf(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/\s+/g, ' ').replace(/rec[A-Za-z0-9]{14}/g, 'the thread').trim().slice(0, 300) || 'unknown error';
}

/** Replies Echo gave up on (3 tries): "rec|replyAt". */
export async function gaveUpKeys(db: Db): Promise<Set<string>> {
  const r = await db.query(`SELECT email_record, reply_at FROM echo_draft_failures WHERE gave_up_at IS NOT NULL`);
  return new Set(r.rows.map((x: any) => key(String(x.email_record), String(x.reply_at))));
}

/**
 * One failed try for this reply in this job (a retry of the same job is not a new try). Returns the tries so far
 * and whether Echo just gave up on it (the 3rd try).
 */
export async function recordFailure(db: Db, o: { rec: string; replyAt: string; reason: string; jobId: number | null }): Promise<{ attempts: number; gaveUp: boolean; newlyGaveUp: boolean }> {
  const r = await db.query(
    `INSERT INTO echo_draft_failures AS f (email_record, reply_at, attempts, last_error, last_job, gave_up_at)
       VALUES ($1, $2, 1, $3, $4, CASE WHEN 1 >= $5 THEN now() END)
     ON CONFLICT (email_record, reply_at) DO UPDATE SET
       attempts = f.attempts + CASE WHEN f.last_job IS NOT DISTINCT FROM EXCLUDED.last_job THEN 0 ELSE 1 END,
       last_error = EXCLUDED.last_error, last_job = EXCLUDED.last_job, updated_at = now(),
       gave_up_at = COALESCE(f.gave_up_at, CASE WHEN f.attempts + CASE WHEN f.last_job IS NOT DISTINCT FROM EXCLUDED.last_job THEN 0 ELSE 1 END >= $5 THEN now() END)
     RETURNING attempts, gave_up_at, reported_at`,
    [o.rec, o.replyAt, o.reason.slice(0, 500), o.jobId, ECHO_MAX_TRIES]);
  const x = r.rows[0];
  const gaveUp = !!x.gave_up_at;
  return { attempts: Number(x.attempts), gaveUp, newlyGaveUp: gaveUp && !x.reported_at };
}

/** A draft that worked: the failure count for this reply is gone. */
export async function clearFailure(db: Db, rec: string, replyAt: string): Promise<void> {
  await db.query(`DELETE FROM echo_draft_failures WHERE email_record = $1 AND reply_at = $2`, [rec, replyAt]);
}

/** The give-ups not told to anyone yet, marked as told. */
export async function takeUnreported(db: Db): Promise<{ rec: string; replyAt: string; attempts: number; reason: string }[]> {
  const r = await db.query(`UPDATE echo_draft_failures SET reported_at = now() WHERE gave_up_at IS NOT NULL AND reported_at IS NULL
    RETURNING email_record, reply_at, attempts, last_error`);
  return r.rows.map((x: any) => ({ rec: String(x.email_record), replyAt: String(x.reply_at), attempts: Number(x.attempts), reason: String(x.last_error) }));
}

export interface EchoFailure { attempts: number; reason: string; gaveUp: boolean }
/** Failures for these Emails rows, by "rec|replyAt" (the HQ Inbox's "No draft yet" notes). */
export async function failuresFor(db: Db, recs: string[]): Promise<Map<string, EchoFailure>> {
  if (!recs.length) return new Map();
  const r = await db.query(`SELECT email_record, reply_at, attempts, last_error, gave_up_at FROM echo_draft_failures WHERE email_record = ANY($1)`, [recs]);
  return new Map(r.rows.map((x: any) => [key(String(x.email_record), String(x.reply_at)), { attempts: Number(x.attempts), reason: String(x.last_error), gaveUp: !!x.gave_up_at }]));
}

/** The Inbox line for a reply Echo could not draft. Pure. */
export function failureNote(f: EchoFailure): string {
  return f.gaveUp ? `Echo couldn't draft: ${f.reason}` : `Echo tried ${f.attempts} time${f.attempts === 1 ? '' : 's'} and failed (${f.reason}); it tries again on its next run`;
}

/**
 * Riley's view (riley.collect): replies Echo gave up on since `since`, one problem each, same error = one
 * System Issue (the signature strips the record ids). Only record ids, never prospect data.
 */
export async function echoProblems(db: Db, since: Date) {
  const r = await db.query(`SELECT email_record, reply_at, attempts, last_error, last_job, gave_up_at FROM echo_draft_failures WHERE gave_up_at > $1 ORDER BY gave_up_at`, [since]);
  return r.rows.map((x: any) => ({
    source: 'Engine' as const, where: 'sean.draft', title: `sean.draft: Echo could not draft a reply (${x.attempts} tries)`, error: `Echo could not draft: ${String(x.last_error)}`,
    details: { emailsRecords: [String(x.email_record)], replyAt: String(x.reply_at), attempts: Number(x.attempts), jobIds: x.last_job ? [Number(x.last_job)] : [] },
    key: `echo:${x.email_record}:${x.reply_at}`, at: new Date(x.gave_up_at).toISOString(),
  }));
}
