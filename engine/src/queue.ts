import type { Db } from './db/pool.js';

export interface Job {
  id: number;
  kind: string;
  record_id: string;
  client_id: string | null;
  input: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts: number;
  dry_run: boolean;
  deadline_at: Date | null;
  created_at?: Date;
}

export interface EnqueueInput {
  kind: string;
  recordId: string;
  clientId?: string;
  input?: Record<string, unknown>;
  requestId?: string;
  dryRun: boolean;
  maxAttempts?: number;
  /** Whole-job time limit in ms. */
  deadlineMs?: number;
  /** Start no earlier than this many ms from now (default: right away). */
  runAfterMs?: number;
}

export type EnqueueResult =
  | { status: 'queued'; job: Job }
  | { status: 'duplicate_request'; job: Job }
  | { status: 'already_active'; job: Job };

// Jobs queued in this process wake the idle workers at once (worker.ts idle); a job that waits
// (run_after in the future) or one queued by another process is found on the next 2-second look.
const wakers = new Set<() => void>();
/** Call fn when a job that can run now is queued here. Returns the unsubscribe. */
export function onEnqueued(fn: () => void): () => void { wakers.add(fn); return () => { wakers.delete(fn); }; }
function wake() { for (const f of [...wakers]) { try { f(); } catch { /* never fails the enqueue */ } } }

/**
 * Queue a job. A repeated request id returns the original job; a second job for a
 * record that already has an active job of the same kind is refused (returns it).
 */
// The time limit (deadlineMs) starts when the job may start (run_after), not when it is queued: a job held back on
// purpose (the reply check waits RECONCILE_DELAY_MIN after a webhook) keeps its full limit (Riley 2026-11-29).
export async function enqueue(db: Db, e: EnqueueInput): Promise<EnqueueResult> {
  if (e.requestId) {
    const prior = await db.query<Job>('SELECT * FROM jobs WHERE request_id = $1', [e.requestId]);
    if (prior.rows[0]) return { status: 'duplicate_request', job: prior.rows[0] };
  }
  try {
    const r = await db.query<Job>(
      `INSERT INTO jobs (kind, record_id, client_id, input, request_id, dry_run, max_attempts, deadline_at, run_after)
       VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8::bigint IS NULL THEN NULL ELSE now() + ((COALESCE($9::bigint, 0) + $8::bigint) * interval '1 millisecond') END,
               now() + (COALESCE($9::bigint, 0) * interval '1 millisecond'))
       RETURNING *`,
      [e.kind, e.recordId, e.clientId ?? null, e.input ?? {}, e.requestId ?? null, e.dryRun, e.maxAttempts ?? 3, e.deadlineMs ?? null, e.runAfterMs && e.runAfterMs > 0 ? Math.round(e.runAfterMs) : null],
    );
    if (!(e.runAfterMs && e.runAfterMs > 0)) wake();
    return { status: 'queued', job: r.rows[0] };
  } catch (err: unknown) {
    if ((err as { code?: string }).code === '23505') {
      const active = await db.query<Job>(
        `SELECT * FROM jobs WHERE kind = $1 AND record_id = $2 AND status IN ('queued','running') LIMIT 1`,
        [e.kind, e.recordId],
      );
      if (active.rows[0]) return { status: 'already_active', job: active.rows[0] };
      if (e.requestId) {
        const prior = await db.query<Job>('SELECT * FROM jobs WHERE request_id = $1', [e.requestId]);
        if (prior.rows[0]) return { status: 'duplicate_request', job: prior.rows[0] };
      }
    }
    throw err;
  }
}

/**
 * Claim the next runnable job with a lease. Expired leases (a crashed worker) are
 * reclaimable, so one stuck job never blocks the queue.
 */
export async function claim(db: Db, workerId: string, leaseMs: number): Promise<Job | null> {
  const r = await db.query<Job>(
    `UPDATE jobs SET status = 'running', lease_owner = $1,
            lease_until = now() + ($2::bigint * interval '1 millisecond'),
            attempts = attempts + 1, updated_at = now()
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_after <= now())
          OR (status = 'running' AND lease_until < now())
       ORDER BY id
       FOR UPDATE SKIP LOCKED
       LIMIT 1)
     RETURNING *`,
    [workerId, leaseMs],
  );
  return r.rows[0] ?? null;
}

/** Start a job's time limit again from now (a sweep that only waited in the queue: worker.ts lateStartOk). */
export async function restartDeadline(db: Db, jobId: number, deadlineMs: number): Promise<void> {
  await db.query(`UPDATE jobs SET deadline_at = now() + ($2::bigint * interval '1 millisecond'), updated_at = now() WHERE id = $1`, [jobId, deadlineMs]);
}

/** Renew the lease while working. Returns false if the job was taken away. */
export async function renewLease(db: Db, jobId: number, workerId: string, leaseMs: number): Promise<boolean> {
  const r = await db.query(
    `UPDATE jobs SET lease_until = now() + ($3::bigint * interval '1 millisecond'), updated_at = now()
     WHERE id = $1 AND lease_owner = $2 AND status = 'running'`,
    [jobId, workerId, leaseMs],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function finish(db: Db, jobId: number, result: unknown): Promise<void> {
  await db.query(
    `UPDATE jobs SET status = 'succeeded', result = $2, lease_owner = NULL, lease_until = NULL, error = NULL, updated_at = now() WHERE id = $1`,
    [jobId, result ?? null],
  );
}

/** Fail a job: retry later with backoff while attempts remain, else mark failed. */
export async function fail(db: Db, job: Job, error: string, opts: { retryable: boolean; needsReview?: boolean }): Promise<'retrying' | 'failed' | 'needs_review'> {
  if (opts.needsReview) {
    await db.query(`UPDATE jobs SET status='needs_review', error=$2, lease_owner=NULL, lease_until=NULL, updated_at=now() WHERE id=$1`, [job.id, error]);
    return 'needs_review';
  }
  if (opts.retryable && job.attempts < job.max_attempts) {
    const backoffMs = Math.min(15 * 60_000, 30_000 * 2 ** (job.attempts - 1));
    await db.query(
      `UPDATE jobs SET status='queued', error=$2, lease_owner=NULL, lease_until=NULL,
              run_after = now() + ($3::bigint * interval '1 millisecond'), updated_at=now() WHERE id=$1`,
      [job.id, error, backoffMs],
    );
    return 'retrying';
  }
  await db.query(`UPDATE jobs SET status='failed', error=$2, lease_owner=NULL, lease_until=NULL, updated_at=now() WHERE id=$1`, [job.id, error]);
  return 'failed';
}

/**
 * Resume a failed (or needs-review) job by hand: the SAME job goes back in the queue, so every step it
 * already finished is skipped (context.ts step()). It gets one more attempt from now; a time limit, if
 * set, is given its full length again from now (never shortened). Refused (null) when the job is not
 * failed/needs_review, or another job of the same kind and record is queued or running (the
 * one-active-job index). A pending paid-call receipt still goes to review on the next run: resuming
 * never pays twice. HQ task #374 (Riley 2026-12-01).
 */
export async function resume(db: Db, jobId: number): Promise<Job | null> {
  try {
    const r = await db.query<Job>(
      `UPDATE jobs j SET status='queued', max_attempts = j.attempts + 1, run_after = now(),
              lease_owner = NULL, lease_until = NULL,
              deadline_at = CASE WHEN j.deadline_at IS NULL THEN NULL
                                 ELSE GREATEST(j.deadline_at, now() + (j.deadline_at - j.created_at)) END,
              updated_at = now()
       WHERE j.id = $1 AND j.status IN ('failed','needs_review')
         AND NOT EXISTS (SELECT 1 FROM jobs o WHERE o.kind = j.kind AND o.record_id = j.record_id
                         AND o.id <> j.id AND o.status IN ('queued','running'))
       RETURNING j.*`,
      [jobId],
    );
    const job = r.rows[0] ?? null;
    if (job) wake();
    return job;
  } catch (err: unknown) {
    // Another job for the same record was queued at the same moment: the unique index refused this one.
    if ((err as { code?: string }).code === '23505') return null;
    throw err;
  }
}

/**
 * Put a running job back in the queue to run again later (it is waiting, not failing).
 * The attempt it used is given back, so waiting never exhausts max_attempts.
 */
export async function snooze(db: Db, jobId: number, waitMs: number, progress: string, opts: { extendDeadline?: boolean } = {}): Promise<void> {
  // extendDeadline (a provider rate-limit wait): the time limit, if set, moves out by the same wait, so a job told to
  // wait (Xero Retry-After, up to 2 h) is not failed with "job passed its time limit" when it comes back
  // (Riley 2026-12-02, ledger.prep job 10230; System Issue recDAimf6uuHxkEg6).
  await db.query(
    `UPDATE jobs SET status='queued', progress=$2, attempts=GREATEST(attempts-1,0), lease_owner=NULL, lease_until=NULL,
            run_after = now() + ($3::bigint * interval '1 millisecond'),
            deadline_at = CASE WHEN $4::boolean AND deadline_at IS NOT NULL
                               THEN deadline_at + ($3::bigint * interval '1 millisecond') ELSE deadline_at END,
            updated_at=now() WHERE id=$1`,
    [jobId, progress, waitMs, opts.extendDeadline === true],
  );
}

export async function getJob(db: Db, id: number) {
  const job = await db.query('SELECT * FROM jobs WHERE id = $1', [id]);
  if (!job.rows[0]) return null;
  const steps = await db.query('SELECT step_key, status, error, attempts, started_at, finished_at FROM steps WHERE job_id = $1 ORDER BY started_at', [id]);
  const events = await db.query('SELECT level, message, data, created_at FROM events WHERE job_id = $1 ORDER BY id DESC LIMIT 50', [id]);
  return { job: job.rows[0], steps: steps.rows, events: events.rows };
}
