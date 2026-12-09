import type { Db } from './db/pool.js';
import type { Config } from './config.js';
import type { Job } from './queue.js';
import { logEvent } from './log.js';
import { NeedsReviewError, PermanentError, RetryableError, WaitError } from './errors.js';

export interface PaidCall<T> {
  /** Unique identity of this call inside the step, e.g. 'batch-3'. */
  callKey: string;
  provider: string;
  /** Credits/rows this call may spend; checked against the caps before calling. */
  units: number;
  /** The real call. Never run in dry-run mode. */
  run: () => Promise<T>;
  /** What to return in dry-run mode. */
  dryRunResult: () => T;
  /**
   * Optional: is a saved answer still real? E.g. a campaign made by an earlier job that was since deleted.
   * false → the old receipt is forgotten and the call is made again (Alex, 2026-12-09: a rebuild after a delete
   * always makes a fresh campaign). Never asked in dry-run.
   */
  stillThere?: (saved: T) => Promise<boolean>;
  /**
   * 'job' (default): the receipt belongs to this job.
   * 'record': the receipt belongs to the Airtable record, so a NEW job for the same record
   * and the same callKey reuses the saved answer instead of paying again.
   */
  scope?: 'job' | 'record';
  /**
   * Called when an earlier attempt left this call 'pending' (outcome unknown). It looks at
   * the provider: return the existing result to adopt it, or null if the call never took
   * effect (then it is safe to make it). Throw if it can't tell. Without it: needs review
   * (except a Claude call: see REASK_ONCE).
   */
  reconcile?: () => Promise<T | null>;
}

/**
 * Providers whose call, when an earlier attempt's outcome is unknown (a deploy or crash cut it off), is asked ONCE more
 * instead of going to review, as if reconcile() had said "never took effect" (Alex 2026-11-30: "Atlas plan 19 stopped
 * after a deploy cut off Claude"; Scribe plans 5 and 11 too). An AI answer is cheap and asking again changes nothing
 * outside. The receipt counts it (receipts.reasks), so a second unclear outcome on the same call goes to review.
 * List and data purchases (DiscoLike, LeadMagic, MillionVerifier, ...) are never repeated: not in this list.
 */
export const REASK_ONCE: readonly string[] = ['anthropic'];

/**
 * Everything a stage handler gets. Stages are written as a list of `step()` calls;
 * finished steps are skipped on retry, and paid work goes through `paid()`.
 */
export class JobContext {
  constructor(
    readonly db: Db,
    readonly cfg: Config,
    readonly job: Job,
  ) {}

  /** Dry-run unless this stage was switched live (LIVE_STAGES) and the job was queued live. */
  get dryRun(): boolean { return this.job.dry_run || (this.cfg.dryRun && !this.cfg.liveStages.includes(this.job.kind)); }

  /** A live progress line while the job runs (shown on the Airtable record; Alex, 2026-11-24). Never fails the job. */
  async progress(text: string): Promise<void> {
    try { await this.db.query(`UPDATE jobs SET progress=$2 WHERE id=$1 AND status='running'`, [this.job.id, text.slice(0, 500)]); } catch { /* display only */ }
  }

  log(message: string, data: Record<string, unknown> = {}, level: 'info' | 'warn' | 'error' = 'info') {
    return logEvent(this.db, level, message, data, this.job.id);
  }

  /**
   * Run a checkpointed step. If it already finished in an earlier attempt, its saved
   * output is returned and the work is not repeated. Each step has a time limit.
   */
  async step<T>(stepKey: string, fn: () => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
    const prior = await this.db.query('SELECT status, output FROM steps WHERE job_id = $1 AND step_key = $2', [this.job.id, stepKey]);
    if (prior.rows[0]?.status === 'done') return prior.rows[0].output as T;

    await this.db.query(
      `INSERT INTO steps (job_id, step_key, status, attempts) VALUES ($1,$2,'running',1)
       ON CONFLICT (job_id, step_key) DO UPDATE SET status='running', attempts = steps.attempts + 1, error = NULL, started_at = now(), finished_at = NULL`,
      [this.job.id, stepKey],
    );
    const timeoutMs = opts.timeoutMs ?? this.cfg.stepTimeoutMs;
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const output = await Promise.race([
        fn(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RetryableError(`step "${stepKey}" timed out after ${timeoutMs} ms`)), timeoutMs); }),
      ]);
      await this.db.query(`UPDATE steps SET status='done', output=$3, finished_at=now() WHERE job_id=$1 AND step_key=$2`, [this.job.id, stepKey, JSON.stringify(output ?? null)]);
      await this.log('step done', { step: stepKey, ms: Date.now() - started });
      return output;
    } catch (e) {
      await this.db.query(`UPDATE steps SET status='failed', error=$3, finished_at=now() WHERE job_id=$1 AND step_key=$2`, [this.job.id, stepKey, String((e as Error).message ?? e)]);
      if (!(e instanceof WaitError)) await this.log('step failed', { step: stepKey, ms: Date.now() - started, error: String((e as Error).message ?? e) }, 'error');
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * A paid provider call with a receipt written first:
   *  - a finished receipt  → the saved answer is returned; never pay twice;
   *  - a pending receipt   → the last attempt's outcome is unknown → reconcile() if given, else needs review, never
   *                          auto-retried; a Claude call (REASK_ONCE) is asked once more, never twice;
   *  - over a credit cap   → needs review before anything is spent;
   *  - dry-run             → nothing is called; a dry_run receipt is recorded.
   */
  async paid<T>(c: PaidCall<T>): Promise<T> {
    const key = c.scope === 'record'
      ? `rec:${this.job.kind}:${this.job.record_id}:${c.provider}:${c.callKey}`
      : `${this.job.id}:${c.provider}:${c.callKey}`;
    const prior = await this.db.query('SELECT status, response, reasks FROM receipts WHERE receipt_key = $1', [key]);
    const p = prior.rows[0];
    let fresh = false;
    if (p?.status === 'done') {
      if (!c.stillThere || this.dryRun || await c.stillThere(p.response as T)) return p.response as T;
      await this.log('saved answer no longer exists (deleted since); making the call again', { provider: c.provider, call: c.callKey });
      fresh = true;
    }
    // A dry-run answer is only reused in dry-run; a live run makes the real call.
    if (p?.status === 'dry_run' && this.dryRun) return p.response as T;
    let reask = false;
    if (p?.status === 'pending' && !c.reconcile && !this.dryRun && REASK_ONCE.includes(c.provider)) {
      if (Number(p.reasks ?? 0) >= 1) {
        throw new NeedsReviewError(`paid call ${key} has an unclear outcome from an earlier attempt, and it was already asked again once; check ${c.provider} before retrying`);
      }
      reask = true;
      await this.log('paid call re-asked once: the earlier attempt\'s outcome is unknown (an AI call is safe to ask again once)', { provider: c.provider, call: c.callKey });
    } else if (p?.status === 'pending' && !fresh) {
      if (!c.reconcile || this.dryRun) {
        throw new NeedsReviewError(`paid call ${key} has an unclear outcome from an earlier attempt; check ${c.provider} before retrying`);
      }
      const found = await c.reconcile();
      if (found !== null) {
        await this.db.query(`UPDATE receipts SET status='done', response=$2, error='reconciled after an unclear attempt', finished_at=now() WHERE receipt_key=$1`, [key, JSON.stringify(found ?? null)]);
        await this.log('paid call reconciled: adopted the existing result', { provider: c.provider, call: c.callKey });
        return found;
      }
      await this.log('paid call reconciled: it never took effect; making it now', { provider: c.provider, call: c.callKey });
    }

    await this.checkCaps(c.provider, c.units);

    if (this.dryRun) {
      const result = c.dryRunResult();
      await this.db.query(
        `INSERT INTO receipts (receipt_key, job_id, provider, units, status, response, finished_at) VALUES ($1,$2,$3,$4,'dry_run',$5, now())
         ON CONFLICT (receipt_key) DO UPDATE SET status='dry_run', response=EXCLUDED.response, finished_at=now()`,
        [key, this.job.id, c.provider, c.units, JSON.stringify(result ?? null)],
      );
      await this.log('paid call skipped (dry run)', { provider: c.provider, call: c.callKey, units: c.units });
      return result;
    }

    // Receipt first. If the process dies after this line, the next attempt sees 'pending'. A re-ask is counted on it
    // (kept across later retries of the same receipt), so it never happens twice.
    await this.db.query(
      `INSERT INTO receipts (receipt_key, job_id, provider, units, status) VALUES ($1,$2,$3,$4,'pending')
       ON CONFLICT (receipt_key) DO UPDATE SET status='pending', error=NULL, job_id=EXCLUDED.job_id, units=EXCLUDED.units, response=NULL, created_at=now(),
         reasks = receipts.reasks + (CASE WHEN $5 THEN 1 ELSE 0 END)`,
      [key, this.job.id, c.provider, c.units, reask],
    );
    try {
      const result = await c.run();
      await this.db.query(`UPDATE receipts SET status='done', response=$2, finished_at=now() WHERE receipt_key=$1`, [key, JSON.stringify(result ?? null)]);
      await this.log('paid call done', { provider: c.provider, call: c.callKey, units: c.units });
      return result;
    } catch (e) {
      // Only a failure we know happened before anything was charged may be retried.
      if (e instanceof RetryableError || e instanceof PermanentError || e instanceof WaitError) {
        await this.db.query(`UPDATE receipts SET status='failed', error=$2, finished_at=now() WHERE receipt_key=$1`, [key, String(e.message)]);
      }
      // Any other error leaves the receipt 'pending' on purpose (outcome unclear).
      throw e;
    }
  }

  /** Check the caps for several paid calls at once, before the first (so calls made in parallel cannot race past them). */
  async checkCredits(provider: string, units: number): Promise<void> {
    await this.checkCaps(provider, units);
  }

  private async checkCaps(provider: string, units: number): Promise<void> {
    if (units <= 0) return;
    if ((this.cfg.capFreeProviders ?? []).includes(provider.toLowerCase())) return; // no cap (the list size is the limit)
    const job = await this.db.query(
      `SELECT COALESCE(SUM(units),0)::float AS used FROM receipts WHERE job_id=$1 AND provider=$2 AND status IN ('pending','done','dry_run')`,
      [this.job.id, provider],
    );
    if (Number(job.rows[0].used) + units > this.cfg.capPerJob) {
      throw new NeedsReviewError(`credit cap: this job would use ${Number(job.rows[0].used) + units} ${provider} units (cap ${this.cfg.capPerJob} per job)`);
    }
    const day = await this.db.query(
      `SELECT COALESCE(SUM(units),0)::float AS used FROM receipts WHERE provider=$1 AND status IN ('pending','done') AND created_at > now() - interval '1 day'`,
      [provider],
    );
    if (!this.dryRun && Number(day.rows[0].used) + units > this.cfg.capPerDay) {
      throw new NeedsReviewError(`credit cap: ${provider} would reach ${Number(day.rows[0].used) + units} units in 24h (cap ${this.cfg.capPerDay})`);
    }
  }
}
