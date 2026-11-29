// Sales history runs by itself (Alex 2026-11-29: "I don't need a button, just fix it"). The engine's minute tick
// queues ONE sales.history run while the Close backfill has never finished: never while one is queued or running,
// never twice, never after it is done; the next run after each partial one; a failed read again after an hour, at
// most 3 times. Own Postgres, fake Close. No real service is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { SALES_HISTORY_AUTO, _resetSalesHistoryTables, autoBackfill, backfillRun, historyText, readBackfill, type BackfillState } from '../src/hq/salesHistory.js';
import { salesHistoryTick } from '../src/scheduler.js';
import { createCloseClient } from '../src/providers/close.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const NOW = Date.parse('2026-11-29T15:00:00Z');

const OPPS = Array.from({ length: 5 }, (_, i) => ({
  id: `oppo_${i}`, lead_id: `lead_${i}`, lead_name: `Lead ${i}`, contact_name: `P ${i}`,
  date_created: new Date(Date.parse('2024-06-01T15:00:00Z') + i * 30 * 86_400_000).toISOString(), date_updated: '2026-11-01T00:00:00Z',
  status_label: 'Lost', status_type: 'lost', date_won: '', value: 1000, value_period: 'monthly',
}));
const calls: string[] = [];
const fakeClose = (async (u: string | URL) => {
  const x = new URL(String(u)); calls.push(x.pathname);
  const s = Number(x.searchParams.get('_skip') ?? 0), l = Number(x.searchParams.get('_limit') ?? 100);
  if (x.pathname.endsWith('/activity/status_change/opportunity/')) return Response.json({ data: [], has_more: false });
  if (x.pathname.endsWith('/opportunity/')) return Response.json({ data: OPPS.slice(s, s + l), has_more: s + l < OPPS.length });
  return new Response('{}', { status: 404 });
}) as typeof fetch;

function cfg(o: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40) } as NodeJS.ProcessEnv), closeApiKey: 'k', ...o };
}
const jobs = async () => (await db.query(`SELECT id, status FROM jobs WHERE kind='sales.history' ORDER BY id`)).rows;
const finishAll = () => db.query(`UPDATE jobs SET status='succeeded' WHERE kind='sales.history' AND status IN ('queued','running')`);
async function setState(s: Partial<BackfillState>, agoMs = 0) {
  await db.query(`INSERT INTO hq_sales_history_state (key, value, updated_at) VALUES ('backfill', $1, now() - ($2::bigint * interval '1 millisecond'))
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=EXCLUDED.updated_at`, [JSON.stringify({ ...(await readBackfill(db)), ...s }), agoMs]);
}

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query('DROP TABLE IF EXISTS hq_sales_history, hq_sales_history_changes, hq_sales_won_marks, hq_sales_history_state');
  _resetSalesHistoryTables();
  await db.query(`DELETE FROM jobs WHERE kind='sales.history'`);
  calls.length = 0;
});

test('never read: the engine queues ONE run by itself; not again while it is queued or running; never twice at once', { skip }, async () => {
  const r = await autoBackfill(db, { closeConnected: true, now: Date.now() });
  assert.equal(r.queued, true, 'starts by itself (no button)');
  assert.equal(calls.length, 0, 'queuing never calls Close itself');
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'active' }, 'not again while queued');
  await db.query(`UPDATE jobs SET status='running' WHERE kind='sales.history'`);
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'active' }, 'not again while running');
  assert.equal((await jobs()).length, 1);
  // Two ticks at the same moment (two workers / a boot tick next to the minute tick): still one job.
  await finishAll();
  const both = await Promise.all([autoBackfill(db, { closeConnected: true }), autoBackfill(db, { closeConnected: true })]);
  assert.equal(both.filter((x) => x.queued).length, 1, 'never twice');
  assert.equal((await jobs()).filter((j) => j.status === 'queued').length, 1);
  assert.equal((await readBackfill(db)).status, 'never', 'queued, not run inline');
});

test('not after done; a partial run goes on by itself in a new run until done', { skip }, async () => {
  const close = createCloseClient('k', fakeClose)!;
  const small = { pageSize: 2, pagesPerRun: 2, maxRuns: 10 };
  const p = await backfillRun({ db, close, now: NOW, pacing: async () => undefined, limits: small });
  assert.equal(p.status, 'partial');
  assert.equal((await autoBackfill(db, { closeConnected: true })).queued, true, 'partial and no job behind it: the next run is queued');
  await finishAll();
  let s = p;
  for (let i = 0; i < 5 && s.status !== 'done'; i++) s = await backfillRun({ db, close, pacing: async () => undefined, limits: small });
  assert.equal(s.status, 'done');
  assert.equal(s.opps, 5, 'each run went on from its cursor (nothing read twice)');
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'done' }, 'never again after done');
  assert.deepEqual(await autoBackfill(db, { closeConnected: false }), { queued: false, why: 'no_close' });
});

test('a "running" state with no job (engine restarted mid-run) is picked up after 5 minutes, not before', { skip }, async () => {
  await setState({ status: 'running', from: '2022-11-29', opps: 40 }, 60_000);
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'running' });
  await setState({ status: 'running' }, SALES_HISTORY_AUTO.staleMs + 1_000);
  assert.equal((await autoBackfill(db, { closeConnected: true })).queued, true);
});

test('a failed read: tried again by itself after an hour, at most 3 times; it resumes from its cursor', { skip }, async () => {
  await setState({ status: 'failed', from: '2022-11-29', phase: 'opps', oppSkip: 2, opps: 2, runs: 10, error: 'Close HTTP 503' }, 10 * 60_000);
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'retry_later' }, 'not straight away');
  for (let i = 1; i <= SALES_HISTORY_AUTO.failedRetries; i++) {
    await setState({ status: 'failed' }, SALES_HISTORY_AUTO.failedRetryMs + 1_000);
    assert.equal((await autoBackfill(db, { closeConnected: true })).queued, true, `retry ${i}`);
    assert.equal((await readBackfill(db)).autoTries, i);
    await finishAll();
  }
  await setState({ status: 'failed' }, SALES_HISTORY_AUTO.failedRetryMs + 1_000);
  assert.deepEqual(await autoBackfill(db, { closeConnected: true }), { queued: false, why: 'stopped' }, 'bounded: then the quiet "Try again"');
  assert.match(historyText(await readBackfill(db), true), /stopped after 2 deals: Close HTTP 503\. It tried again 3 times by itself/);
  // The resumed run reads on from where it stopped, with a fresh run budget.
  const s = await backfillRun({ db, close: createCloseClient('k', fakeClose)!, pacing: async () => undefined, limits: { pageSize: 2, pagesPerRun: 10 } });
  assert.equal(s.status, 'done');
  assert.equal(s.opps, 5, '2 before + 3 after: the first 2 were not read again');
  assert.ok(calls.some((c) => c.endsWith('/opportunity/')));
});

test('the scheduler tick: only with HQ on and Close connected; the HQ line shows progress, never "press"', { skip }, async () => {
  assert.equal(await salesHistoryTick(db, cfg({ closeApiKey: undefined })), 0);
  assert.equal(await salesHistoryTick(db, cfg({ hqSessionSecret: undefined })), 0);
  assert.equal((await jobs()).length, 0);
  assert.equal(await salesHistoryTick(db, cfg()), 1);
  assert.equal(await salesHistoryTick(db, cfg()), 0, 'the next minute: already queued');
  const base = await readBackfill(db);
  assert.match(historyText(base, true), /starts by itself/);
  assert.equal(historyText({ ...base, status: 'running', opps: 1234, changes: 0 }, true), 'Reading Close history: 1,234 deals so far. It goes on by itself.');
  assert.match(historyText({ ...base, status: 'partial', opps: 400, changes: 90 }, true), /^Reading Close history: 400 deals so far, 90 status changes/);
  assert.match(historyText(base, false), /not connected/);
  for (const st of ['never', 'running', 'partial', 'failed', 'done'] as const) assert.doesNotMatch(historyText({ ...base, status: st }, true), /[Pp]ress/);
});
