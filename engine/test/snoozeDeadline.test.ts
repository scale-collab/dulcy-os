// A rate-limit wait moves the job's time limit out by the same wait; read-only sweeps that only waited in the queue
// still run (Riley 2026-12-02/03: ledger.prep job 10230; campaign.pipeline / ledger.check / atlas.tasks 11638-11643).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { enqueue, claim, snooze, restartDeadline } from '../src/queue.js';
import { STAGES } from '../src/stages/index.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const REC = 'recAAAAAAAAAAAAAA';

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => { if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE'); });

const deadlineOf = async (id: number) => new Date((await db.query('SELECT deadline_at AS d FROM jobs WHERE id = $1', [id])).rows[0].d).getTime();

test('a rate-limit snooze moves the time limit out by the wait', { skip }, async () => {
  await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, maxAttempts: 2, deadlineMs: 15 * 60_000 });
  const job = (await claim(db, 'w1', 60_000))!;
  const b = await deadlineOf(job.id);
  await snooze(db, job.id, 60 * 60_000, 'Xero: HTTP 429: waiting 3600 s', { extendDeadline: true });
  assert.equal((await deadlineOf(job.id)) - b, 60 * 60_000);
});

test('a plain snooze keeps the time limit; no limit stays none', { skip }, async () => {
  await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, maxAttempts: 2, deadlineMs: 15 * 60_000 });
  const job = (await claim(db, 'w1', 60_000))!;
  const b = await deadlineOf(job.id);
  await snooze(db, job.id, 60_000, 'waiting');
  assert.equal(await deadlineOf(job.id), b);
  await db.query('TRUNCATE jobs RESTART IDENTITY CASCADE');
  await enqueue(db, { kind: 'engine.selftest', recordId: REC, dryRun: true, maxAttempts: 2 });
  const j2 = (await claim(db, 'w1', 60_000))!;
  await snooze(db, j2.id, 60_000, 'waiting', { extendDeadline: true });
  assert.equal((await db.query('SELECT deadline_at FROM jobs WHERE id = $1', [j2.id])).rows[0].deadline_at, null);
});

test('only the read-the-current-state sweeps may start late; restartDeadline counts from now', { skip }, async () => {
  assert.deepEqual(Object.entries(STAGES).filter(([, d]) => d.lateStartOk).map(([k]) => k).sort(), ['atlas.tasks', 'campaign.contacts_approved', 'campaign.copy_approved', 'campaign.ladder_approved', 'campaign.pipeline', 'campaign.plan_approved', 'leadlist.tam', 'ledger.check', 'reply.send']);
  await enqueue(db, { kind: 'engine.selftest', recordId: 'late-start', dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
  const job = (await claim(db, 'w1', 60_000))!;
  await db.query(`UPDATE jobs SET deadline_at = now() - interval '10 minutes' WHERE id = $1`, [job.id]);
  await restartDeadline(db, job.id, 5 * 60_000);
  const left = (await db.query(`SELECT EXTRACT(EPOCH FROM (deadline_at - now()))::int AS left FROM jobs WHERE id = $1`, [job.id])).rows[0].left;
  assert.ok(left > 290 && left <= 300, String(left));
});
