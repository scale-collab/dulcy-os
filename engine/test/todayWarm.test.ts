// HQ Today never waits on Airtable (2026-11-29): a background refresher keeps Today's copies warm (every
// TODAY_REFRESH_MIN minutes, and soon after the Airtable bridge sees a change: debounced, at most once a minute),
// never two refreshes at once, skipped while no owner has used HQ for 30 minutes; the page answers from the warm
// copy with 0 Airtable calls. Fake Airtable (counts every call), own Postgres.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { createTodayView, nudgeToday } from '../src/hq/todayView.js';
import { publish } from '../src/instant/live.js';
import { _resetDecisionsCache } from '../src/hq/decisions.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { _resetTodayCache } from '../src/hq/today.js';
import { loadConfig } from '../src/config.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
const OWNER = { role: 'owner' as const }, MEMBER = { role: 'member' as const };
const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let atCalls = 0;
/** Any Airtable method: counted, answers with no rows. */
const at = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => { atCalls++; return []; }) }) as any;
let builds = 0;
const view = (opts = {}) => createTodayView({ db, at, reports: async () => { builds++; return []; }, extras: {} }, { budgetMs: 2_000, staleWaitMs: 2_000, ...opts });

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(() => { atCalls = 0; builds = 0; _resetDecisionsCache(); _resetCampaignsCache(); _resetTodayCache(); });

test('skipped when no owner has used HQ in the last 30 minutes; reads while one has', { skip }, async () => {
  const v = view();
  assert.equal(await v.refresh(), 0, 'nobody seen: nothing read');
  v.seen(MEMBER);
  assert.equal(await v.refresh(), 0, 'a member alone does not keep it warm');
  v.seen(OWNER, Date.now() - 31 * MIN);
  assert.equal(await v.refresh(), 0, 'owner idle 31 min (overnight): nothing read');
  assert.deepEqual([atCalls, builds], [0, 0]);
  v.seen(OWNER);
  assert.equal(await v.refresh(), 2, 'owner and member (both seen lately) read again');
  assert.ok(atCalls > 0);
});

test('never two refreshes at once', { skip }, async () => {
  const v = view();
  v.seen(OWNER);
  const [a, b, c] = [v.refresh(), v.refresh(), v.refresh()];
  assert.equal(a, b); assert.equal(b, c);
  await a;
  assert.equal(builds, 1, 'one read for the three calls');
  await v.refresh();
  assert.equal(builds, 2, 'the next one runs after the first ended');
});

test('runs on its schedule (TODAY_REFRESH_MIN, default 3) and stops', { skip }, async () => {
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv).todayRefreshMin, 3);
  const v = view();
  v.seen(OWNER);
  const stop = v.startRefresher(80);
  await sleep(420);
  stop();
  const n = builds;
  assert.ok(n >= 2 && n <= 6, `${n} refreshes in ~0.4 s at 80 ms`);
  await sleep(200);
  assert.equal(builds, n, 'stopped');
  assert.doesNotThrow(() => v.startRefresher(0)(), '0 = off');
});

test('the page answers from the warm copy with 0 Airtable calls; a change makes the next look read fresh', { skip }, async () => {
  const v = view();
  const stop = v.startRefresher(60 * MIN);
  v.seen(OWNER);
  await v.refresh();
  atCalls = 0; builds = 0;
  const t = await v.get(OWNER);
  assert.deepEqual([atCalls, builds], [0, 0], 'warm: no Airtable call, no read');
  assert.equal(t.stale, undefined, 'no "Showing the copy from…" line for a fresh copy');
  assert.deepEqual(t.pending, []);
  publish(['decisions']); // something changed (a press, a job end)
  await v.get(OWNER);
  assert.equal(builds, 1, 'after a change the next look reads fresh');
  atCalls = 0; builds = 0;
  await v.get(OWNER);
  assert.deepEqual([atCalls, builds], [0, 0], 'and is warm again');
  stop();
  await v.get(OWNER);
  assert.equal(builds, 1, 'without the refresher: the old way (each look reads)');
});

test('an old warm copy (over 5 minutes) is read again', { skip }, async () => {
  const v = view({ warmMs: 50 });
  const stop = v.startRefresher(60 * MIN);
  v.seen(OWNER);
  await v.refresh();
  await sleep(80);
  builds = 0;
  await v.get(OWNER);
  assert.equal(builds, 1);
  stop();
});

test('bridge changes: debounced, at most one refresh per debounce window', { skip }, async () => {
  const v = view({ nudgeDelayMs: 20, debounceMs: 300 });
  const stop = v.startRefresher(60 * MIN);
  v.seen(OWNER);
  for (let i = 0; i < 5; i++) nudgeToday();
  await sleep(150);
  assert.equal(builds, 1, 'five changes in a burst: one refresh');
  nudgeToday(); nudgeToday();
  await sleep(100);
  assert.equal(builds, 1, 'not again inside the window');
  await sleep(300);
  assert.equal(builds, 2, 'once the window has passed: one more');
  stop();
  nudgeToday();
  await sleep(60);
  assert.equal(builds, 2, 'a stopped view is not nudged');
});
