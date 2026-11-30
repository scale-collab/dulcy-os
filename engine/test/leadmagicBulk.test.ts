// LeadMagic fast path (2026-11-30): verifier-only for existing emails, parallel bulk batches, results read while the
// jobs run, a stall / time cap that leaves pending people out unverified, 429s waited out, never paid twice.
// Fakes only (test/fakes/leadmagic.ts with a time model, a tiny MillionVerifier); no real credits.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { RetryableError } from '../src/errors.js';
import { createLeadMagicClient } from '../src/providers/leadmagic.js';
import { leadMagicCandidates, findAllSingle } from '../src/verify/leadmagic.js';
import { planBatches, waitDecision, idemKey } from '../src/verify/lmBulk.js';
import { buildCandidates, parseResults, type InputRow } from '../src/verify/rules.js';
import { startLmSim, type LmSim, type SimOpts } from './fakes/leadmagic.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recLMFASTPATH0001';
let db: Db;
let sim: LmSim;

// ---------- tiny MillionVerifier: risky* = catch_all, bad* = invalid, else ok; always finished ----------
let mvUrl = '';
const mvJobs = new Map<string, string[]>();
const mvServer = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', 'http://x');
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/bulkapi/v2/upload') {
    const id = `mv-${mvJobs.size + 1}`;
    mvJobs.set(id, Buffer.concat(chunks).toString().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l)));
    return res.end(JSON.stringify({ file_id: id, status: 'in_progress' }));
  }
  const id = u.searchParams.get('file_id') ?? '';
  if (u.pathname === '/bulkapi/v2/fileinfo') return res.end(JSON.stringify({ file_id: id, status: 'finished', percent: 100 }));
  if (u.pathname === '/bulkapi/v2/download') {
    res.setHeader('content-type', 'text/csv');
    return res.end(['email,result', ...(mvJobs.get(id) ?? []).map((e) => `${e},${e.startsWith('risky') ? 'catch_all' : e.startsWith('bad') ? 'invalid' : 'ok'}`)].join('\n'));
  }
  res.statusCode = 404; res.end('{}');
});

const baseSim: SimOpts = { msPerMin: 60, rate: { email_validation: 600, email_finder: 600 } };
before(async () => {
  await new Promise<void>((r) => mvServer.listen(0, () => r()));
  mvUrl = `http://127.0.0.1:${(mvServer.address() as any).port}`;
  sim = await startLmSim(baseSim);
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { mvServer.close(); sim.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  mvJobs.clear(); sim.reset(baseSim);
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, mv_progress, lead_lm_results, lead_lm_jobs RESTART IDENTITY CASCADE');
});

/** `val` people with a catch-all email (→ validation), `find` people whose email MillionVerifier says is bad (→ finder). */
function people(val: number, find: number): InputRow[] {
  const rows: InputRow[] = [];
  for (let i = 0; i < val; i++) rows.push({ email: `risky${i}@v${i}.com`, firstName: `Val${i}`, lastName: 'Person', domain: `v${i}.com`, company: `V${i}`, type: 'direct' });
  for (let i = 0; i < find; i++) rows.push({ email: `bad${i}@f${i}.com`, firstName: `Fin${i}`, lastName: 'Person', domain: `f${i}.com`, company: `F${i}`, type: 'direct' });
  return rows;
}
function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    millionVerifierApiKey: 'k', millionVerifierBaseUrl: mvUrl, verifyPollMs: 5, dryRun: false,
    leadMagicApiKey: 'lm-key', leadMagicBaseUrl: sim.url, leadMagicMode: 'bulk', leadMagicPollMs: 5,
    leadMagicBulkBatch: 2, leadMagicBulkParallel: 3, ...over,
  };
}
const enqueueVerify = (rows: InputRow[]) => enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: false, input: { rows, leadMagic: true, name: 'Fast Path Test' }, maxAttempts: 5, deadlineMs: 120_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(c: Config, jobId: number, each?: () => Promise<void>, max = 600) {
  for (let i = 0; i < max; i++) {
    await runOnce(db, c);
    if (each) await each();
    const j = await getJob(db, jobId);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await sleep(3);
  }
  throw new Error('job did not settle');
}
const lmJobs = async () => (await db.query(`SELECT job_id, product, closed_at, close_reason, done, array_length(keys,1) AS n FROM lead_lm_jobs WHERE list_id=$1 ORDER BY job_id`, [REC])).rows;
const saved = async () => Number((await db.query(`SELECT count(*) FROM lead_lm_results WHERE list_id=$1`, [REC])).rows[0].count);

test('verifier-only is chosen for a contact that has an email; the finder for one without (or with a bad one)', () => {
  const rows: InputRow[] = [
    { email: 'risky0@a.com', firstName: 'A', lastName: 'One', domain: 'a.com', type: 'direct' },      // catch-all → validation
    { email: 'pend0@b.com', firstName: 'B', lastName: 'Two', domain: 'b.com', type: 'direct' },       // not checked (Pending) → validation
    { email: 'bad0@c.com', firstName: 'C', lastName: 'Three', domain: 'c.com', type: 'direct' },      // invalid → finder
    { email: '', firstName: 'D', lastName: 'Four', domain: 'd.com', type: 'direct' },                 // no email → finder
    { email: 'risky1@e.com', type: 'direct' },                                                        // no name: validation by email only
    { email: 'bad1@f.com', type: 'direct' },                                                          // no name, bad: nothing to look up
  ];
  const set = buildCandidates(rows, { includeDirect: true, includeGeneric: false, genericFootprintMax200: false });
  const res = parseResults(['email,result', ...set.send.map((x) => `${x.email},${x.email.startsWith('risky') ? 'catch_all' : x.email.startsWith('bad') ? 'invalid' : x.email.startsWith('pend') ? '' : 'ok'}`)].join('\n'), set.send.map((x) => x.email));
  const got = leadMagicCandidates(set, res).map((c) => `${c.key} ${c.product} ${c.email ?? ''}`).sort();
  assert.deepEqual(got, [
    'a|one|a.com email_validation risky0@a.com',
    'b|two|b.com email_validation pend0@b.com',
    'c|three|c.com email_finder ',
    'd|four|d.com email_finder ',
    'email:risky1@e.com email_validation risky1@e.com',
  ]);
  // Batches: validation first, by product, keys sorted, same people = same batch and key on a retry.
  const cands = leadMagicCandidates(set, res);
  const b1 = planBatches(cands, 2), b2 = planBatches([...cands].reverse(), 2);
  assert.deepEqual(b1.map((b) => `${b.product}:${b.keys.length}`), ['email_validation:2', 'email_validation:1', 'email_finder:2']);
  assert.deepEqual(b1, b2);
  assert.match(idemKey(REC, b1[0]), /^dulcy-recLMFASTPATH0001-val-[0-9a-f]{16}$/);
});

test('bulk fast path: batches go out in parallel; validation jobs finish and are saved while a slow finder job still runs', { skip }, async () => {
  sim.reset({ msPerMin: 60, rate: { email_validation: 300, email_finder: 1 }, submitLatencyMs: 15 });
  const q = await enqueueVerify(people(6, 4));
  let sawSplit = false;
  const j = await settle(cfg(), q.job.id, async () => {
    const js = await lmJobs();
    const valDone = js.filter((x) => x.product === 'email_validation' && x.closed_at).length;
    const finOpen = js.filter((x) => x.product === 'email_finder' && !x.closed_at).length;
    if (valDone === 3 && finOpen > 0 && (await saved()) >= 6) sawSplit = true;
  });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(sawSplit, 'validation answers were saved and their jobs closed while the finder job was still running');
  assert.equal(sim.jobs.size, 5, '3 validation jobs of 2-2-2 + 2 finder jobs of 2-2');
  assert.ok(sim.inFlightMax >= 2, `submits overlapped (max ${sim.inFlightMax} at once)`);
  const lm = j.job.result.leadMagic;
  assert.equal(lm.validate, 6); assert.equal(lm.find, 4); assert.equal(lm.recovered, 10); assert.equal(lm.leftOut, 0); assert.equal(lm.jobs, 5);
  const val = j.job.result.finalDirect.filter((r: any) => r.verificationProvider === 'LeadMagic Email Validation').length;
  assert.equal(val, 6, 'validated emails keep their own address');
  const vjob = [...sim.jobs.values()].find((x) => x.product === 'email_validation')!;
  assert.deepEqual(Object.keys(vjob.rows[0]), ['email'], 'verifier-only rows carry just the email');
});

test('incremental: rows of a running job are saved as they finish, not only when the job ends', { skip }, async () => {
  sim.reset({ msPerMin: 60, rate: { email_validation: 2, email_finder: 2 } });
  const q = await enqueueVerify(people(0, 6));
  let partial = false;
  const j = await settle(cfg({ leadMagicBulkBatch: 10 }), q.job.id, async () => {
    const js = await lmJobs();
    const n = await saved();
    if (js.length === 1 && !js[0].closed_at && n > 0 && n < 6) partial = true;
  });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(partial, 'some answers were saved while the job was still running');
  assert.equal(sim.jobs.size, 1);
  assert.equal(j.job.result.leadMagic.recovered, 6);
});

test('stall cap: a row still pending at 95%+ with no progress is left out unverified (never sent); read again later, never paid twice', { skip }, async () => {
  sim.reset({ msPerMin: 60, rate: { email_validation: 600, email_finder: 600 }, slow: (_p, r) => (String(r.email ?? '').startsWith('risky3@') ? Infinity : 0) });
  const c = cfg({ leadMagicBulkBatch: 20, leadMagicStallPct: 75, leadMagicStallMin: 0.003, leadMagicMaxWaitMin: 60 });
  const q = await enqueueVerify(people(4, 0));
  const j = await settle(c, q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.leadMagic.recovered, 3);
  assert.equal(r.leadMagic.leftOut, 1);
  assert.match(r.message, /LeadMagic: 1 still pending after \d+ min, left out unverified \(not sent/);
  assert.ok(!r.finalDirect.some((x: any) => x.email === 'risky3@v3.com'), 'the unverified email is not in Final');
  assert.equal(r.counts.risky, 1, 'it stays Risky');
  assert.deepEqual((await lmJobs()).map((x) => x.close_reason), ['stalled']);
  // LeadMagic finishes the row later: the next Verify reads the same job (free), submits nothing, and uses it.
  sim.finishAll();
  const q2 = await enqueueVerify(people(4, 0));
  const j2 = await settle(c, q2.job.id);
  assert.equal(j2.job.status, 'succeeded', j2.job.error);
  assert.equal(sim.submitCalls, 1, 'never submitted again');
  assert.equal(j2.job.result.leadMagic.recovered, 4);
  assert.equal(j2.job.result.leadMagic.leftOut, 0);
  // The time cap is the same rule for a job that never moves.
  const t0 = Date.now();
  assert.equal(waitDecision({ processed: 0, total: 10, changedAt: t0 }, { stallPct: 95, stallMin: 15, maxWaitMin: 120, startedAt: t0 - 121 * 60_000 }, t0), 'time_cap');
  assert.equal(waitDecision({ processed: 96, total: 100, changedAt: t0 - 16 * 60_000 }, { stallPct: 95, stallMin: 15, maxWaitMin: 120, startedAt: t0 - 30 * 60_000 }, t0), 'stalled');
  assert.equal(waitDecision({ processed: 50, total: 100, changedAt: t0 - 16 * 60_000 }, { stallPct: 95, stallMin: 15, maxWaitMin: 120, startedAt: t0 - 30 * 60_000 }, t0), null);
});

test('no double pay: a submit whose answer was lost is found by its name and adopted; a retry never submits again', { skip }, async () => {
  sim.reset({ msPerMin: 60, rate: { email_validation: 600, email_finder: 600 }, loseSubmitAnswer: 1 });
  const c = cfg({ leadMagicBulkBatch: 20 });
  const q = await enqueueVerify(people(3, 0));
  for (let i = 0; i < 5; i++) { await runOnce(db, c); await db.query(`UPDATE jobs SET run_after = now() WHERE id = $1`, [q.job.id]); }
  const j = await settle(c, q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(sim.submitCalls, 1, 'the job LeadMagic made is used; nothing sent twice');
  assert.equal(j.job.result.leadMagic.recovered, 3);
  const rec = (await db.query(`SELECT status, error FROM receipts WHERE provider='leadmagic'`)).rows;
  assert.deepEqual(rec.map((x) => x.status), ['done']);
  assert.match(String(rec[0].error), /reconciled/);
  // The same key sent again (e.g. an answer lost after LeadMagic accepted it): 409 → the same job, not a new one.
  const lm = createLeadMagicClient({ apiKey: 'k', baseUrl: sim.url });
  const job = [...sim.jobs.values()][0];
  assert.equal(await lm.submitBulk('email_validation', job.rows, { idempotencyKey: job.idem, fileName: job.fileName }), job.id);
  assert.equal(sim.jobs.size, 1);
});

test('429: a rate-limited submit is waited out and accepted once; still limited = retried later, never an unclear (pending) receipt', { skip }, async () => {
  sim.reset({ msPerMin: 60, rate: { email_validation: 600, email_finder: 600 }, rateLimitSubmits: 2 });
  const q = await enqueueVerify(people(2, 0));
  const j = await settle(cfg({ leadMagicBulkBatch: 20 }), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(sim.rateLimited, 2);
  assert.equal(sim.jobs.size, 1, 'one job: the 429s were not accepted');
  assert.equal(j.job.result.leadMagic.recovered, 2);
  // Always 429: the client gives up with a RetryableError that asks the job to wait (never "outcome unknown").
  let calls = 0;
  const lm = createLeadMagicClient({ apiKey: 'k', baseUrl: 'http://x', tries429: 3, sleep: async () => {}, fetchImpl: (async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '7' } }); }) as any });
  await assert.rejects(lm.submitBulk('email_finder', [{ first_name: 'a', last_name: 'b', domain: 'c.com' }], { idempotencyKey: 'k1' }), (e: unknown) => e instanceof RetryableError && (e.retryAfterMs ?? 0) >= 30_000 && /nothing was accepted or charged/.test(e.message));
  assert.equal(calls, 3);
  assert.equal(lm.rateLimited, 3);
  // Single calls: a 429 is waited out too, then the answer is used.
  let n = 0;
  const lm2 = createLeadMagicClient({ apiKey: 'k', baseUrl: 'http://x', sleep: async () => {}, fetchImpl: (async () => (++n === 1 ? new Response('{}', { status: 429 }) : Response.json({ email: 'a@c.com', email_status: 'valid' }))) as any });
  const out = await findAllSingle([{ key: 'k', row: {}, originalEmail: 'a@c.com', body: { first_name: '', last_name: '', domain: '' }, product: 'email_validation', email: 'a@c.com' }], (cand) => lm2.validateOne(String(cand.email)), { concurrency: 1, perMin: 6000, isFatal: () => false });
  assert.equal(out[0].verdict, 'Good');
});

// ---------- speed report (LM_BENCH=1): 1,000 people, simulated LeadMagic, before vs after ----------
const bench = !url ? 'TEST_DATABASE_URL not set' : process.env.LM_BENCH !== '1' ? 'set LM_BENCH=1 to print the speed table' : false;
test('speed: 1,000 people (810 with a catch-all email, 190 to find), before vs after', { skip: bench, timeout: 600_000 }, async () => {
  const MS = 200; // real ms per simulated minute
  const rows = people(810, 190);
  const slow = (_p: string, _r: any, i: number) => (i % 50 === 49 ? 45 : 0); // 2% of rows wait 45 min (greylisting etc.)
  const scenarios: { name: string; sim: SimOpts }[] = [
    { name: 'LeadMagic runs a workspace\'s jobs side by side', sim: { msPerMin: MS, rate: { email_validation: 19, email_finder: 19 }, slow } },
    { name: 'LeadMagic runs a workspace\'s jobs one queue', sim: { msPerMin: MS, rate: { email_validation: 19, email_finder: 19 }, slow, shared: true } },
  ];
  const lines: string[] = [];
  const minutes = (ms: number) => Math.round(ms / MS);
  for (const s of scenarios) {
    // BEFORE (engine until today, LEADMAGIC_MODE=bulk): everyone to the finder in ONE job, read only when the job is
    // completed, checked every 2 min, at the 19 rows/min measured live (ticket T-1619; that rate already includes slow rows).
    sim.reset({ ...s.sim, slow: undefined });
    const lm = createLeadMagicClient({ apiKey: 'k', baseUrl: sim.url });
    const finderRows = rows.map((r) => ({ first_name: String(r.firstName), last_name: 'Person', domain: String(r.domain) }));
    const t0 = Date.now();
    const id = await lm.submitBulk('email_finder', finderRows, { idempotencyKey: 'bench-before' });
    while ((await lm.job(id)).status !== 'completed') await sleep(2 * MS);
    for (let off = 0; ; off += 200) { if ((await lm.results(id, off, 200)).length < 200) break; }
    const before = Date.now() - t0;
    // The old engine on today's LeadMagic (2% slow rows wait on their own): it still waits for the very last row.
    sim.reset({ ...s.sim });
    const t1 = Date.now();
    const id2 = await lm.submitBulk('email_finder', finderRows, { idempotencyKey: 'bench-mid' });
    while ((await lm.job(id2)).status !== 'completed') await sleep(2 * MS);
    const mid = Date.now() - t1;
    // AFTER: the engine's Verify stage, bulk mode, defaults (batches of 250, 4 at once, read every 30 s, stall 95% / 15 min).
    sim.reset({ ...s.sim });
    await db.query('TRUNCATE jobs, steps, receipts, events, mv_progress, lead_lm_results, lead_lm_jobs RESTART IDENTITY CASCADE');
    const c = cfg({ leadMagicBulkBatch: 250, leadMagicBulkParallel: 4, leadMagicPollMs: MS / 2, leadMagicStallMin: (15 * MS) / 60_000, leadMagicMaxWaitMin: (120 * MS) / 60_000, capPerJob: 1e9, capPerDay: 1e9 });
    const q = await enqueueVerify(rows);
    let firstSubmit = 0;
    const j = await settle(c, q.job.id, async () => { if (!firstSubmit && sim.jobs.size) firstSubmit = Date.now(); }, 100_000);
    const after = Date.now() - firstSubmit;
    assert.equal(j.job.status, 'succeeded', j.job.error);
    const lmr = j.job.result.leadMagic;
    lines.push(`${s.name}: before ${minutes(before)} min | old engine on today's LeadMagic ${minutes(mid)} min | after ${minutes(after)} min (${lmr.recovered} answered, ${lmr.leftOut} left out unverified, ${lmr.jobs} jobs)`);
  }
  // Single mode (the default since 2026-11-25): 250 calls a minute, 40 at once.
  sim.reset({ msPerMin: MS, rate: { email_validation: 19, email_finder: 19 } });
  const lm = createLeadMagicClient({ apiKey: 'k', baseUrl: sim.url });
  const set = buildCandidates(rows, { includeDirect: true, includeGeneric: false, genericFootprintMax200: false });
  const res = parseResults(['email,result', ...set.send.map((x) => `${x.email},${x.email.startsWith('risky') ? 'catch_all' : 'invalid'}`)].join('\n'), set.send.map((x) => x.email));
  const cands = leadMagicCandidates(set, res);
  const t2 = Date.now();
  await findAllSingle(cands, (cd) => (cd.product === 'email_validation' ? lm.validateOne(String(cd.email)) : lm.findOne(cd.body)), { concurrency: 40, perMin: 250 * (60_000 / MS), isFatal: () => false });
  lines.push(`single mode (default): ${minutes(Date.now() - t2)} min at 250 calls/min (LeadMagic's answer time not modelled: ~1-3 s a call, 40 at once)`);
  console.log(`\nLeadMagic speed, 1,000 people (simulated; 1 min = ${MS} ms):\n${lines.map((l) => `  ${l}`).join('\n')}\n`);
});
