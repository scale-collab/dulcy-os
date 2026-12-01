// Resume a failed job from its saved steps (HQ task #374). Integration tests against a real Postgres.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, claim, fail, resume, onEnqueued } from '../src/queue.js';
import { JobContext } from '../src/context.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const REC = 'recAAAAAAAAAAAAAA';
const SECRET = 'x'.repeat(40);

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: SECRET, DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), ...over };
}

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => { if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE'); });

/** Queue a job, run step 'a', then fail step 'b' with no attempts left: status 'failed'. */
async function failedJob(deadlineMs?: number) {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, maxAttempts: 1, deadlineMs });
  const job = (await claim(db, 'w1', 60_000))!;
  assert.equal(job.id, q.job.id);
  const ctx = new JobContext(db, cfg(), job);
  await ctx.step('a', async () => ({ v: 1 }));
  await assert.rejects(ctx.step('b', async () => { throw new Error('boom'); }));
  assert.equal(await fail(db, job, 'boom', { retryable: true }), 'failed');
  return job;
}

test('a failed job resumes as queued and its finished step is skipped on the next run', { skip }, async () => {
  const failed = await failedJob();
  let woke = 0;
  const off = onEnqueued(() => { woke++; });
  const r = await resume(db, failed.id);
  off();
  assert.ok(r);
  assert.equal(r!.id, failed.id);
  assert.equal(r!.status, 'queued');
  assert.equal(r!.max_attempts, failed.attempts + 1);
  assert.equal(woke, 1, 'idle workers are woken');
  const row = (await db.query(`SELECT lease_owner, lease_until, run_after <= now() AS due FROM jobs WHERE id=$1`, [failed.id])).rows[0];
  assert.equal(row.lease_owner, null);
  assert.equal(row.lease_until, null);
  assert.equal(row.due, true);

  const again = (await claim(db, 'w2', 60_000))!;
  assert.equal(again.id, failed.id, 'the same job runs again');
  const ctx = new JobContext(db, cfg(), again);
  let aRuns = 0, bRuns = 0;
  assert.deepEqual(await ctx.step('a', async () => { aRuns++; return { v: 2 }; }), { v: 1 });
  await ctx.step('b', async () => { bRuns++; return { ok: true }; });
  assert.equal(aRuns, 0, "step 'a' is skipped");
  assert.equal(bRuns, 1, "step 'b' runs");
});

test('a second resume returns null (the job is no longer failed)', { skip }, async () => {
  const failed = await failedJob();
  assert.ok(await resume(db, failed.id));
  assert.equal(await resume(db, failed.id), null);
  assert.equal(await resume(db, 999_999), null, 'unknown job');
});

test('resume is refused while another job for the same kind and record is queued', { skip }, async () => {
  const failed = await failedJob();
  const other = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  assert.equal(other.status, 'queued');
  assert.equal(await resume(db, failed.id), null);
  const st = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [failed.id])).rows[0].status;
  assert.equal(st, 'failed', 'nothing changed');
});

test('a needs-review job can be resumed; a past time limit gets its full length again from now', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, deadlineMs: 60_000 });
  const job = (await claim(db, 'w1', 60_000))!;
  await fail(db, job, 'unclear', { retryable: false, needsReview: true });
  await db.query(`UPDATE jobs SET created_at = now() - interval '10 minutes', deadline_at = now() - interval '9 minutes' WHERE id=$1`, [q.job.id]);
  const r = await resume(db, q.job.id);
  assert.ok(r);
  const left = (await db.query(`SELECT EXTRACT(EPOCH FROM (deadline_at - now()))::int AS s FROM jobs WHERE id=$1`, [q.job.id])).rows[0].s;
  assert.ok(left >= 55 && left <= 60, `deadline about 60 s from now, got ${left}`);
});
