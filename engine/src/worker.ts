import type { Db } from './db/pool.js';
import type { Config } from './config.js';
import { claim, fail, finish, onEnqueued, renewLease, restartDeadline, snooze, type Job } from './queue.js';
import { JobContext } from './context.js';
import { STAGES } from './stages/index.js';
import { NeedsReviewError, PermanentError, RetryableError, WaitError } from './errors.js';
/** How long after a job is created a rate limit still makes it wait instead of using an attempt. */
export const RATE_LIMIT_WAIT_WINDOW_MS = 2 * 3_600_000;
import { alert, alertUrl, logEvent } from './log.js';
import { logJobOutcome } from './activity.js';
import { afterJob, BRIDGE_KINDS } from './instant/afterJob.js';
import { kick } from './instant/kick.js';
import { publishJob } from './instant/live.js';

/** Run one job if there is one. Returns true when a job was processed. */
export async function runOnce(db: Db, cfg: Config): Promise<boolean> {
  const job = await claim(db, cfg.workerId, cfg.leaseMs);
  if (!job) return false;
  await runJob(db, cfg, job);
  return true;
}

/** Jobs at once (WORKER_CONCURRENCY): default 5 (Alex 2026-12-04, was 1: one long job made approvals pass their time
 *  limit in the queue), 1-10. Airtable and LeadMagic limits are shared across jobs, so more jobs don't mean more calls/sec. */
export function workerConcurrency(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.WORKER_CONCURRENCY);
  return Number.isFinite(n) && n >= 1 ? Math.min(10, Math.floor(n)) : 5;
}

/** Jobs running in this process now (a deploy waits for them: drain()). */
let running = 0;
export const jobsRunning = () => running;

async function runJob(db: Db, cfg: Config, job: Job): Promise<void> {
  running++;
  try { await runJobInner(db, cfg, job); } finally { running--; }
}

async function runJobInner(db: Db, cfg: Config, job: Job): Promise<void> {
  const def = STAGES[job.kind];
  const ctx = new JobContext(db, cfg, job);
  if (!def) {
    await fail(db, job, `unknown job kind "${job.kind}"`, { retryable: false });
    await notify(cfg, job, 'failed', `unknown job kind "${job.kind}"`);
    return;
  }
  if (job.deadline_at && new Date(job.deadline_at).getTime() < Date.now() && def.lateStartOk && job.attempts <= 1) {
    // Never started, only waited in the queue: a read-the-current-state sweep runs late rather than not at all.
    const late = Date.now() - new Date(job.deadline_at).getTime();
    await restartDeadline(db, job.id, def.deadlineMs);
    job.deadline_at = new Date(Date.now() + def.deadlineMs);
    await logEvent(db, 'info', 'late start: time limit counted from now', { waitedPastLimitMs: late }, job.id);
  }
  if (job.deadline_at && new Date(job.deadline_at).getTime() < Date.now()) {
    await fail(db, job, 'job passed its time limit', { retryable: false });
    await notify(cfg, job, 'failed', 'job passed its time limit');
    await afterJob(db, cfg, job, 'failed');
    return;
  }
  // Started (2026-11-28): "Running" goes on the Lead List / Campaign record now, not on the bridge's next
  // tick, and open HQ pages show it (instant/live.ts).
  if (BRIDGE_KINDS.test(job.kind)) void kick('airtable.bridge');
  publishJob(job, 'start');
  // Keep the lease alive while the stage runs.
  const renew = setInterval(() => { void renewLease(db, job.id, cfg.workerId, cfg.leaseMs); }, Math.max(1000, cfg.leaseMs / 3));
  try {
    await ctx.log('job started', { kind: job.kind, attempt: job.attempts, dryRun: ctx.dryRun });
    const result = await def.run(ctx);
    await finish(db, job.id, result);
    await ctx.log('job succeeded', { result: brief(result) });
    await logJobOutcome(cfg, job, true, String((result as any)?.message ?? 'Done'));
    // Instant (2026-11-28): what this job made ready starts now, not on the next timer.
    await afterJob(db, cfg, job, 'succeeded');
  } catch (e) {
    if (e instanceof WaitError) {
      await snooze(db, job.id, e.waitMs, e.message);
      await ctx.log('job waiting', { progress: e.message, nextCheckMs: e.waitMs });
      await afterJob(db, cfg, job, 'waiting');
      return;
    }
    // A rate limit (Airtable 429, 2026-11-29: Echo's drafts failed in a 25-minute burst after 3 quick retries):
    // wait it out without using an attempt, for up to 2 hours from the job's creation; then the normal retries.
    if (e instanceof RetryableError && e.retryAfterMs && (!job.created_at || Date.now() - new Date(job.created_at).getTime() < RATE_LIMIT_WAIT_WINDOW_MS)) {
      const wait = e.retryAfterMs + Math.floor(Math.random() * 15_000); // spread so the queue does not all come back at once
      await snooze(db, job.id, wait, `${e.message}: waiting ${Math.round(wait / 1000)} s`, { extendDeadline: true });
      await ctx.log('job waiting', { progress: e.message, nextCheckMs: wait });
      return;
    }
    const msg = String((e as Error).message ?? e);
    const outcome = await fail(db, job, msg, {
      retryable: !(e instanceof PermanentError) && !(e instanceof NeedsReviewError),
      needsReview: e instanceof NeedsReviewError,
    });
    await logEvent(db, 'error', `job ${outcome}`, { error: msg }, job.id);
    if (outcome !== 'retrying') { await notify(cfg, job, outcome, msg); await logJobOutcome(cfg, job, false, msg); }
    // A failed job goes to Riley at once (riley.collect), and a rerun waiting on it starts.
    await afterJob(db, cfg, job, outcome);
  } finally {
    clearInterval(renew);
  }
}

/** Logs keep counts, not lead rows: lists (emails, names) are replaced by their length. */
function brief(result: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(result ?? {}).map(([k, v]) => [k, Array.isArray(v) ? `${v.length} rows` : v]));
}

function notify(cfg: Config, job: Job, outcome: string, msg: string) {
  return alert(alertUrl(cfg), `:warning: Lead engine job ${job.id} (${job.kind}, record ${job.record_id}) ${outcome}: ${msg}`);
}

/**
 * Idle wait: up to `ms`, or until a job is queued in this process (an HQ press, a webhook, a job's
 * follow-up), so the next job starts at once, not on the next 2-second look (2026-11-28).
 */
export function idle(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let off = () => {};
    const done = () => { clearTimeout(t); off(); signal?.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    off = onEnqueued(done);
    signal?.addEventListener('abort', done);
  });
}

/**
 * A deploy stops the engine (SIGTERM): the work loops take no new job, and the job running now may finish first, for
 * at most SHUTDOWN_WAIT_MS (2.5 minutes; docker compose's stop_grace_period is 3 minutes, so Docker never has to kill
 * it). A job still running after that is stopped anyway: its lease runs out and it is picked up again after the
 * restart (a cut-off Claude call is asked once more: context.ts REASK_ONCE). Alex 2026-11-30: "Atlas plan 19 stopped
 * after a deploy cut off Claude"; a deploy must not hang for the length of a long job either.
 */
export const SHUTDOWN_WAIT_MS = 150_000;
/** Wait for the (already stopped) work loops to finish their current job, at most capMs. true = they finished. */
export function drain(loops: Promise<unknown>, capMs = SHUTDOWN_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), capMs);
    const done = () => { clearTimeout(t); resolve(true); };
    loops.then(done, done);
  });
}

/** Loop forever, idling briefly when the queue is empty (woken at once when a job is queued). */
export async function workLoop(db: Db, cfg: Config, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    let did = false;
    try { did = await runOnce(db, cfg); } catch (e) { console.error(JSON.stringify({ level: 'error', message: 'worker loop error', err: String(e) })); }
    if (!did) await idle(2000, signal);
  }
}
