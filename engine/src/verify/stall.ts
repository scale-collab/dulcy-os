// MillionVerifier stall watch (2026-11-30). Live: job 32694659 sat at 97% of 822 emails for 60+ minutes and the
// list waited forever. Rule: a file at MV_STALL_PCT (95) % or more whose percent has not moved for MV_STALL_MIN (30)
// minutes is stalled. The verify stage then stops it in MillionVerifier (free; never re-uploaded, never paid twice),
// downloads what was checked, and leaves every email MillionVerifier did not check OUT of Final (counted, and the
// list's contacts move to Contacts (Cut) with STALL_REASON). An unverified email is never sent.
//
// State lives in mv_progress (one row per MillionVerifier file), so the timer survives retries and new jobs for the
// same list, and a later "canceled" status of a file the engine stopped is expected, not a surprise.
import type { Db } from '../db/pool.js';

export const STALL_REASON = 'not verified: MillionVerifier stalled';
/** After this many failed stop / download tries (each one waits a poll), a person looks. Nothing is re-uploaded. */
export const STALL_MAX_FAILURES = 10;

export interface MvWatch {
  percent: number;
  /** When the percent last moved (ms). */
  changedAt: number;
  stoppedAt: number | null;
  stalledMin: number | null;
  failures: number;
  /** The stopped file's download could not be read: what came back instead. */
  unreadable: string | null;
  /** That file's emails were uploaded again once, as this file. */
  retryFile: string | null;
  /** This file IS that one re-upload (of this stalled file): never uploaded again. */
  retryOf: string | null;
}

const toWatch = (r: Record<string, unknown>): MvWatch => ({
  percent: Number(r.percent) || 0,
  changedAt: new Date(r.changed_at as string).getTime(),
  stoppedAt: r.stopped_at ? new Date(r.stopped_at as string).getTime() : null,
  stalledMin: r.stalled_min === null || r.stalled_min === undefined ? null : Number(r.stalled_min),
  failures: Number(r.failures) || 0,
  unreadable: r.unreadable ? String(r.unreadable) : null,
  retryFile: r.retry_file_id ? String(r.retry_file_id) : null,
  retryOf: r.retry_of ? String(r.retry_of) : null,
});
const COLS = 'percent, changed_at, stopped_at, stalled_min, failures, unreadable, retry_file_id, retry_of';

/** Save what MillionVerifier says now. A new percent (any move) restarts the timer. */
export async function watchProgress(db: Db, fileId: string, percent: number, status: string): Promise<MvWatch> {
  const r = await db.query(
    `INSERT INTO mv_progress (file_id, percent, status) VALUES ($1, $2, $3)
     ON CONFLICT (file_id) DO UPDATE SET status = EXCLUDED.status, checked_at = now(),
       changed_at = CASE WHEN mv_progress.percent IS DISTINCT FROM EXCLUDED.percent THEN now() ELSE mv_progress.changed_at END,
       percent = EXCLUDED.percent
     RETURNING ${COLS}`,
    [fileId, Number.isFinite(percent) ? percent : 0, status]);
  return toWatch(r.rows[0]);
}

export async function getWatch(db: Db, fileId: string): Promise<MvWatch | null> {
  const r = await db.query(`SELECT ${COLS} FROM mv_progress WHERE file_id=$1`, [fileId]);
  return r.rows[0] ? toWatch(r.rows[0]) : null;
}

/** Stalled = at or above the percent limit and no move for the minute limit. Pure. */
export function isStalled(w: Pick<MvWatch, 'percent' | 'changedAt'>, o: { pct: number; min: number }, now = Date.now()): boolean {
  return w.percent >= o.pct && now - w.changedAt >= o.min * 60_000;
}

export const minutesSince = (ms: number, now = Date.now()) => Math.max(0, Math.round((now - ms) / 60_000));

export async function markStopped(db: Db, fileId: string, stalledMin: number, note: string): Promise<void> {
  await db.query(`UPDATE mv_progress SET stopped_at = COALESCE(stopped_at, now()), stalled_min = COALESCE(stalled_min, $2), stop_note = $3, failures = 0, last_error = NULL WHERE file_id=$1`,
    [fileId, stalledMin, note.slice(0, 300)]);
}

/** One more failed stop / download try; returns how many in a row. */
export async function noteFailure(db: Db, fileId: string, error: string): Promise<number> {
  const r = await db.query(`UPDATE mv_progress SET failures = failures + 1, last_error = $2 WHERE file_id=$1 RETURNING failures`, [fileId, error.slice(0, 300)]);
  return Number(r.rows[0]?.failures ?? 1);
}

/** A stopped file could not be read and its emails went up again once as `retryFile`. */
export async function markRetry(db: Db, fileId: string, retryFile: string, unreadable: string): Promise<void> {
  await db.query(`UPDATE mv_progress SET unreadable = $3, retry_file_id = $2 WHERE file_id = $1`, [fileId, retryFile, unreadable.slice(0, 300)]);
  await db.query(`INSERT INTO mv_progress (file_id, retry_of) VALUES ($1, $2) ON CONFLICT (file_id) DO UPDATE SET retry_of = EXCLUDED.retry_of`, [retryFile, fileId]);
}

/** Every file of these ids the engine stopped after a stall (their results are final for what was checked). */
export async function stoppedFiles(db: Db, fileIds: string[]): Promise<Set<string>> {
  if (!fileIds.length) return new Set();
  const r = await db.query(`SELECT file_id FROM mv_progress WHERE file_id = ANY($1::text[]) AND stopped_at IS NOT NULL`, [fileIds]);
  return new Set(r.rows.map((x) => String(x.file_id)));
}

/**
 * Mark the list's own contacts: the emails MillionVerifier never checked get STALL_REASON (Contacts (Cut)); every
 * other email of this run loses an earlier stall cut (it was checked now). Returns how many contacts changed.
 */
export async function storeVerifyCut(db: Db, listId: string, unverified: string[], sent: string[]): Promise<{ changed: number }> {
  const cut = [...new Set(unverified.map((e) => e.toLowerCase()))];
  const all = [...new Set([...sent, ...unverified].map((e) => e.toLowerCase()))];
  if (!all.length) return { changed: 0 };
  const q = await db.query(
    `UPDATE lead_contacts k SET verify_cut = CASE WHEN lower(k.email) = ANY($2::text[]) THEN $4 ELSE NULL END
      WHERE k.list_id = $1 AND lower(k.email) = ANY($3::text[])
        AND k.verify_cut IS DISTINCT FROM (CASE WHEN lower(k.email) = ANY($2::text[]) THEN $4 ELSE NULL END)
      RETURNING k.email`,
    [listId, cut, all, STALL_REASON]);
  return { changed: q.rowCount ?? 0 };
}

/** The line for a stopped file that could not be read and went up again once. */
export function retryLine(r: { from: string; reason: string; percent: number; minutes: number; to: string; emails: number }): string {
  return `MillionVerifier file ${r.from} stalled at ${Math.round(r.percent)}% for ${r.minutes} min and its results could not be read (${r.reason}); its ${r.emails.toLocaleString('en-US')} emails were uploaded again once as file ${r.to} (${r.emails.toLocaleString('en-US')} credits)`;
}

/** The plain line for the Engine Message. */
export function stallLine(s: { percent: number; minutes: number; checked: number; unverified: number }): string {
  return `MillionVerifier stalled at ${Math.round(s.percent)}% for ${s.minutes} min: used ${s.checked.toLocaleString('en-US')} checked emails, ${s.unverified.toLocaleString('en-US')} left out unverified`;
}
