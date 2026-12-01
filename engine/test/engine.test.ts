// Integration tests against a real Postgres. Set TEST_DATABASE_URL to run.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, claim, getJob } from '../src/queue.js';
import { drain, runOnce, SHUTDOWN_WAIT_MS } from '../src/worker.js';
import { JobContext } from '../src/context.js';
import { NeedsReviewError, RetryableError, WaitError } from '../src/errors.js';
import { sign, verifySignature, createServer } from '../src/http.js';
import { STAGES } from '../src/stages/index.js';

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

test('double click: a second job for the same record is refused while one is active', { skip }, async () => {
  const a = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  const b = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'already_active');
  assert.equal(b.job.id, a.job.id);
});

test('same request id twice returns the same job', { skip }, async () => {
  const a = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, requestId: 'req-1' });
  await db.query(`UPDATE jobs SET status='succeeded' WHERE id=$1`, [a.job.id]);
  const b = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, requestId: 'req-1' });
  assert.equal(b.status, 'duplicate_request');
  assert.equal(b.job.id, a.job.id);
});

test('self-test job runs end to end in dry-run and spends nothing', { skip }, async () => {
  const c = cfg({ dryRun: true });
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, input: { rows: 7 } });
  assert.equal(await runOnce(db, c), true);
  const j = await getJob(db, q.job.id);
  assert.equal(j!.job.status, 'succeeded');
  assert.deepEqual(j!.job.result, { processed: 7, dryRun: true });
  const r = await db.query(`SELECT status FROM receipts`);
  assert.deepEqual(r.rows.map((x) => x.status), ['dry_run']);
});

test('a delayed job keeps its full time limit: the deadline starts at run_after (Riley 2026-11-29)', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, deadlineMs: 30 * 60_000, runAfterMs: 15 * 60_000 });
  const r = (await db.query(`SELECT EXTRACT(EPOCH FROM (deadline_at - run_after))::int AS slack FROM jobs WHERE id=$1`, [q.job.id])).rows[0];
  assert.equal(r.slack, 30 * 60);
  const now = await enqueue(db, { kind: 'engine.selftest', recordId: 'recBBBBBBBBBBBBBB', dryRun: true, deadlineMs: 60_000 });
  const n = (await db.query(`SELECT EXTRACT(EPOCH FROM (deadline_at - created_at))::int AS lim FROM jobs WHERE id=$1`, [now.job.id])).rows[0];
  assert.equal(n.lim, 60);
});

test('a crashed worker never blocks the queue: expired lease is reclaimed', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  const first = await claim(db, 'dead-worker', 1); // 1 ms lease
  assert.equal(first!.id, q.job.id);
  await new Promise((r) => setTimeout(r, 20));
  const again = await claim(db, 'live-worker', 60_000);
  assert.equal(again!.id, q.job.id);
  assert.equal(again!.attempts, 2);
});

test('finished steps are not repeated on retry', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  const ctx = new JobContext(db, cfg(), q.job);
  let runs = 0;
  await ctx.step('s1', async () => { runs++; return { v: 1 }; });
  const out = await ctx.step('s1', async () => { runs++; return { v: 2 }; });
  assert.equal(runs, 1);
  assert.deepEqual(out, { v: 1 });
});

test('paid call: never pays twice, and an unclear outcome goes to review', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: false });
  const live = cfg({ dryRun: false });
  const ctx = new JobContext(db, live, { ...q.job, dry_run: false });
  let calls = 0;
  const call = { callKey: 'k1', provider: 'mv', units: 10, run: async () => { calls++; return { id: 'job-123' }; }, dryRunResult: () => ({ id: 'dry' }) };
  const a = await ctx.paid(call);
  const b = await ctx.paid(call);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);

  // Simulate a crash mid-call: receipt stays 'pending'.
  const crash = { ...call, callKey: 'k2', run: async () => { throw new Error('connection reset'); } };
  await assert.rejects(ctx.paid(crash));
  await assert.rejects(ctx.paid({ ...crash, run: async () => { calls++; return { id: 'x' }; } }), NeedsReviewError);
  assert.equal(calls, 1);
});

test('paid call: a Claude call cut off (unclear outcome) is asked again ONCE, never twice; list purchases never', { skip }, async () => {
  // Atlas plan 19 / Scribe plans 5 and 11 (2026-11-30): a deploy cut off Claude and the plan stopped in review.
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: false });
  const ctx = new JobContext(db, cfg({ dryRun: false }), { ...q.job, dry_run: false });
  let calls = 0;
  const cut = async (): Promise<string> => { calls++; throw new Error('socket hang up'); };
  const ok = async () => { calls++; return { plan: 'v2' }; };
  const ai = (key: string, run: () => Promise<unknown>) => ctx.paid({ callKey: key, provider: 'anthropic', units: 1, scope: 'record', run, dryRunResult: () => ({}) });
  // Cut off, then re-asked once: the answer is used and saved.
  await assert.rejects(ai('atlas-plan:19', cut));
  assert.deepEqual(await ai('atlas-plan:19', ok), { plan: 'v2' });
  assert.deepEqual(await ai('atlas-plan:19', ok), { plan: 'v2' }, 'saved: not asked a third time');
  assert.equal(calls, 2);
  // Cut off twice: the second unclear outcome goes to review (never re-asked twice), also from a NEW job (record scope).
  calls = 0;
  await assert.rejects(ai('scribe-draft:11:1', cut));
  await assert.rejects(ai('scribe-draft:11:1', cut));
  await assert.rejects(ai('scribe-draft:11:1', ok), (e: unknown) => e instanceof NeedsReviewError && /already asked again once/.test(e.message));
  await db.query(`UPDATE jobs SET status='needs_review' WHERE id=$1`, [q.job.id]); // the plan's job ended in review
  const q2 = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: false });
  assert.notEqual(q2.job.id, q.job.id);
  const ctx2 = new JobContext(db, cfg({ dryRun: false }), { ...q2.job, dry_run: false });
  await assert.rejects(ctx2.paid({ callKey: 'scribe-draft:11:1', provider: 'anthropic', units: 1, scope: 'record', run: ok, dryRunResult: () => ({}) }), NeedsReviewError);
  assert.equal(calls, 2);
  // The re-ask failed cleanly (nothing charged), a normal retry ran and was cut off again: still counted, review.
  calls = 0;
  await assert.rejects(ai('atlas-take:5:1', cut));
  await assert.rejects(ai('atlas-take:5:1', async () => { calls++; throw new RetryableError('Claude 529 overloaded'); }));
  await assert.rejects(ai('atlas-take:5:1', cut));
  await assert.rejects(ai('atlas-take:5:1', ok), NeedsReviewError);
  assert.equal(calls, 3);
  // A list / data purchase with an unclear outcome is never repeated.
  calls = 0;
  const buy = (run: () => Promise<unknown>) => ctx.paid({ callKey: 'contacts-run', provider: 'discolike', units: 1, run, dryRunResult: () => ({}) });
  await assert.rejects(buy(cut));
  await assert.rejects(buy(ok), NeedsReviewError);
  assert.equal(calls, 1);
  // Dry run never re-asks.
  await assert.rejects(ctx.paid({ callKey: 'cole-review:1', provider: 'anthropic', units: 1, run: cut, dryRunResult: () => ({}) }));
  await assert.rejects(new JobContext(db, cfg({ dryRun: false }), { ...q.job, dry_run: true }).paid({ callKey: 'cole-review:1', provider: 'anthropic', units: 1, run: ok, dryRunResult: () => ({}) }), NeedsReviewError);
});

test('deploy stop: the running job may finish first, at most the cap (2.5 min, under the 3 min stop_grace_period)', async () => {
  assert.equal(SHUTDOWN_WAIT_MS, 150_000);
  const compose = (await import('node:fs')).readFileSync(new URL('../../deploy/docker-compose.yml', import.meta.url), 'utf8');
  const grace = /stop_grace_period:\s*(\d+)m/.exec(compose);
  assert.ok(grace && Number(grace[1]) * 60_000 > SHUTDOWN_WAIT_MS, 'Docker waits longer than the engine');
  assert.equal(await drain(new Promise((r) => setTimeout(r, 20)), 1_000), true, 'the job finished in time');
  assert.equal(await drain(new Promise(() => undefined), 30), false, 'a job still running after the cap: stop anyway');
  assert.equal(await drain(Promise.reject(new Error('loop error')), 1_000), true);
});

test('credit cap stops a job before it spends', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: false });
  const ctx = new JobContext(db, cfg({ dryRun: false, capPerJob: 100 }), { ...q.job, dry_run: false });
  let calls = 0;
  await assert.rejects(
    ctx.paid({ callKey: 'big', provider: 'mv', units: 101, run: async () => { calls++; return {}; }, dryRunResult: () => ({}) }),
    NeedsReviewError,
  );
  assert.equal(calls, 0);
});

test('rate limited paid call (WaitError): nothing charged, the next attempt calls again (no "unclear outcome")', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: false });
  const ctx = new JobContext(db, cfg({ dryRun: false }), { ...q.job, dry_run: false });
  let calls = 0;
  const call = (fail: boolean) => ctx.paid({ callKey: 'rl', provider: 'discolike', units: 1, run: async () => { calls++; if (fail) throw new WaitError('rate limited', 60_000); return { ok: true }; }, dryRunResult: () => ({}) });
  await assert.rejects(call(true), WaitError);
  assert.deepEqual(await call(false), { ok: true });
  assert.equal(calls, 2);
});

test('step time limit: a hung step fails instead of running for hours', { skip }, async () => {
  const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
  const ctx = new JobContext(db, cfg(), q.job);
  await assert.rejects(ctx.step('hang', () => new Promise(() => undefined), { timeoutMs: 50 }), /timed out/);
});

test('signatures: valid passes; wrong, missing or old ones are rejected', async () => {
  const c = cfg();
  const ts = String(Date.now());
  const body = '{"a":1}';
  assert.equal(verifySignature(c, ts, sign(SECRET, ts, body), body), null);
  assert.equal(verifySignature(c, ts, sign('y'.repeat(40), ts, body), body), 'bad signature');
  assert.equal(verifySignature(c, undefined, undefined, body), 'missing signature');
  const old = String(Date.now() - 10 * 60_000);
  assert.equal(verifySignature(c, old, sign(SECRET, old, body), body), 'stale or invalid timestamp');
});

test('HTTP: unsigned requests are refused; a signed one queues a job', { skip }, async () => {
  const c = cfg();
  const server = createServer(db, c).listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  try {
    const body = JSON.stringify({ kind: 'engine.selftest', recordId: REC });
    const unsigned = await fetch(`http://localhost:${port}/jobs`, { method: 'POST', body });
    assert.equal(unsigned.status, 401);
    const ts = String(Date.now());
    const ok = await fetch(`http://localhost:${port}/jobs`, { method: 'POST', body, headers: { 'x-dulcy-timestamp': ts, 'x-dulcy-signature': sign(SECRET, ts, body) } });
    assert.equal(ok.status, 202);
    const health = await fetch(`http://localhost:${port}/health`);
    assert.equal(health.status, 200);
  } finally { server.close(); }
});

test('every stage has a time limit', () => {
  for (const [k, d] of Object.entries(STAGES)) assert.ok(d.deadlineMs > 0 && d.maxAttempts >= 1, k);
});

test('bounce.investigate waits up to 2 hours in the queue (jobs queued during a deploy were expiring before they ran)', () => {
  assert.ok(STAGES['bounce.investigate'].deadlineMs >= 2 * 60 * 60_000);
});

test('a rate limit (Airtable 429) waits without using an attempt; after 2 hours it retries normally', { skip }, async () => {
  const def = STAGES['engine.selftest'];
  const run = def.run;
  (def as any).run = async () => { throw new RetryableError('Airtable: HTTP 429 (too many requests)', 30_000); };
  try {
    const q = await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true });
    assert.equal(await runOnce(db, cfg({ dryRun: true })), true);
    const j = (await db.query(`SELECT status, attempts, progress, run_after > now() + interval '25 seconds' AS later FROM jobs WHERE id=$1`, [q.job.id])).rows[0];
    assert.equal(j.status, 'queued');
    assert.equal(j.attempts, 0, 'no attempt used');
    assert.equal(j.later, true, 'waits about 30 s');
    assert.match(j.progress, /429.*waiting \d+ s/);
    // An old job (past the 2-hour window) uses the normal retry path.
    await db.query(`UPDATE jobs SET created_at = now() - interval '3 hours', run_after = now() WHERE id=$1`, [q.job.id]);
    assert.equal(await runOnce(db, cfg({ dryRun: true })), true);
    const k = (await db.query(`SELECT status, attempts, error FROM jobs WHERE id=$1`, [q.job.id])).rows[0];
    assert.equal(k.attempts, 1);
    assert.match(k.error, /429/);
  } finally { (def as any).run = run; }
});
