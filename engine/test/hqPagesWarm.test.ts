// HQ Campaigns and Clients never wait on Airtable (2026-11-30; Today since 2026-11-29). Cold loads were 7.5 s and
// 9.2 s. The Today refresher now also reads their sources (and the shared Call Feedback, the inboxes) in the same
// cycle; a warm page answers with 0 Airtable calls; after a change it waits at most ~1 s and otherwise serves the
// last copy and reloads when the fresh one lands. Clients and Sales share ONE Call Feedback read.
// The real HTTP server and Airtable client over a fake Airtable that counts every request. No real service.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { _resetLive, publish, subscribeLive } from '../src/instant/live.js';
import { _resetDecisionsCache } from '../src/hq/decisions.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { _resetClientsCache } from '../src/hq/clients.js';
import { _resetSalesCache, readSalesSource } from '../src/hq/sales.js';
import { _resetTodayCache } from '../src/hq/today.js';
import { _resetDelivCache } from '../src/hq/deliverability.js';
import { CALL_FEEDBACK_T, FEEDBACK_FIELDS, clientsFeedback, salesFeedback, cachedCallFeedback, _resetCallFeedbackCache } from '../src/hq/callFeedback.js';
import { cachedRead, freshOrLast, prime, resetSlot, setPagesWarm, warmSlot } from '../src/hq/warm.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com';
const T = { campaigns: 'tblAVAA6uBPaMj28P', feedback: CALL_FEEDBACK_T, overview: 'tblZkEi6qylqfOj9Z' } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let calls: { table: string; formula: string; at: number }[] = [];
/** Extra answer time per table (ms), to play a slow Airtable. */
let slow: Record<string, number> = {};
const fakeAirtable = (async (input: string | URL) => {
  const u = new URL(String(input));
  const table = u.pathname.split('/')[3];
  calls.push({ table, formula: u.searchParams.get('filterByFormula') ?? '', at: Date.now() });
  if (slow[table]) await sleep(slow[table]);
  const records = Array.from({ length: 3 }, (_, i) => ({ id: `rec${table.slice(3, 9)}${String(i).padStart(8, '0')}`, fields: {}, createdTime: new Date().toISOString() }));
  return new Response(JSON.stringify({ records }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

let db: Db; let server: http.Server; let port = 0; let webDir: string;
function cfg(): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local' } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, todayRefreshMin: 0.01 };
}
function call(method: string, p: string, cookie = ''): Promise<{ status: number; body: any; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, ms: Date.now() - t0 }); });
    });
    req.on('error', reject); req.end();
  });
}
async function login(email: string) {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const data = JSON.stringify({ email, password: PW });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
    req.on('error', reject); req.write(data); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
const resetCaches = () => { _resetCampaignsCache(); _resetClientsCache(); _resetSalesCache(); _resetTodayCache(); _resetDelivCache(); _resetDecisionsCache(); _resetCallFeedbackCache(); };
/** Wait until the refresher's reads are done: at least `min` calls, then none for 400 ms. */
async function settle(min = 1) {
  const t0 = Date.now();
  while (Date.now() - t0 < 20_000) {
    await sleep(100);
    if (calls.length >= min && Date.now() - (calls[calls.length - 1]?.at ?? 0) > 400) return;
  }
  throw new Error('the refresher never settled');
}

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqwarm-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  const at = createAirtableClient({ apiKey: 'test-only', baseId: 'appTEST', baseUrl: 'http://airtable.fake', minGapMs: 0, fetchImpl: fakeAirtable });
  // todayRefresh: the background refresher runs (0.01 min = 600 ms here), as on the server with the real Airtable.
  server = createServer(db, cfg(), { at, webDir, todayRefresh: true, bisonStats: (async () => ({ sent: 0, contacted: 0, replies: 0, interested: 0, bounced: 0 })) as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  setPagesWarm(0);
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  calls = []; slow = {}; _resetLive(); resetCaches();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_reports, hq_agent_tasks, jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
});

test('warm: Campaigns and Clients answer with 0 Airtable calls; the refresher reads Call Feedback once per cycle', { skip }, async () => {
  const oc = await login(OWNER);
  assert.equal((await call('GET', '/hq/api/today', oc)).status, 200); // an owner uses HQ: the refresher keeps it warm
  await settle(5);
  await sleep(700); await settle(1); // a full cycle after the first look
  calls = [];
  const c = await call('GET', '/hq/api/campaigns', oc);
  const k = await call('GET', '/hq/api/clients', oc);
  assert.deepEqual([c.status, k.status], [200, 200]);
  assert.ok(Array.isArray(c.body.rows) && Array.isArray(k.body.clients));
  assert.deepEqual(calls.map((x) => x.table), [], 'warm pages: no Airtable call at all');
  console.log(JSON.stringify({ measure: 'warm pages (owner)', campaignsMs: c.ms, clientsMs: k.ms, airtableCalls: calls.length }));
  // Each refresh cycle reads Call Feedback once (Clients and Sales share it): never more often than the
  // Clients source itself (its Overview read), whatever pages the cycle warms.
  calls = [];
  await sleep(1_500); await settle(1);
  const fb = calls.filter((x) => x.table === T.feedback).length, overview = calls.filter((x) => x.table === T.overview).length;
  assert.ok(overview >= 1, 'the refresher ran');
  assert.ok(fb <= overview, `${fb} Call Feedback reads for ${overview} cycles`);
});

test('after a change (a press, a job end) a slow fresh read is not waited for: the last copy at once, then a live reload', { skip }, async () => {
  const oc = await login(OWNER);
  await call('GET', '/hq/api/today', oc);
  await settle(5);
  assert.equal((await call('GET', '/hq/api/campaigns', oc)).status, 200);
  publish(['campaign']); // drops the campaigns cache
  slow = { [T.campaigns]: 3_000 };
  const told = new Promise<void>((resolve) => { const off = subscribeLive((e) => { if (e.topic === 'campaign') { off(); resolve(); } }); });
  const r = await call('GET', '/hq/api/campaigns', oc);
  assert.equal(r.status, 200);
  assert.ok(r.ms < 2_500, `answered in ${r.ms} ms from the last copy (Airtable takes 3 s here)`);
  await told; // the fresh read landed: the open Campaigns page reloads
  slow = {};
  await settle(1);
});

test('Clients and Sales share one Call Feedback read; each keeps its own rows', { skip }, async () => {
  // Its own counting client (the server's refresher above keeps running in the background with the other one).
  const mine: string[] = [];
  const at = createAirtableClient({ apiKey: 'test-only', baseId: 'appTEST', baseUrl: 'http://airtable.fake', minGapMs: 0, fetchImpl: ((u: string | URL) => { const x = new URL(String(u)); if (x.pathname.split('/')[3] === T.feedback) mine.push(x.searchParams.get('filterByFormula') ?? ''); return fakeAirtable(u); }) as typeof fetch });
  _resetCallFeedbackCache(); _resetSalesCache();
  await Promise.all([readSalesSource(at), cachedCallFeedback(at)]);
  await readSalesSource(at);
  assert.equal(mine.length, 1, 'one Call Feedback read for both');
  assert.match(mine[0], /^OR\(\{Call Status\}!='',IS_AFTER\(CREATED_TIME\(\),DATEADD\(TODAY\(\),-400,'days'\)\)\)$/);
  const now = Date.parse('2026-11-30T12:00:00Z');
  const rows = [
    { id: 'recA', fields: { [FEEDBACK_FIELDS.status]: 'Qualified' }, createdTime: '2026-11-01T00:00:00.000Z' },
    { id: 'recB', fields: {}, createdTime: '2026-11-20T00:00:00.000Z' }, // no Call Status yet: Sales flags it, Clients skips it
    { id: 'recC', fields: { [FEEDBACK_FIELDS.status]: 'No Show' }, createdTime: '2024-01-01T00:00:00.000Z' }, // older than 400 days: Clients only
  ];
  assert.deepEqual(clientsFeedback(rows).map((r) => r.id), ['recA', 'recC']);
  assert.deepEqual(salesFeedback(rows, now).map((r) => r.id), ['recA', 'recB']);
});

test('warm slots: served up to the warm TTL; a background read swaps in only when done; a change during it wins', async () => {
  setPagesWarm(0); // the server above switched it on with its refresher
  const w = warmSlot<number>();
  let reads = 0; const read = async () => ++reads;
  const t0 = 1_000_000;
  assert.equal(await cachedRead(w, read, 60_000, 10_000, false, t0), 1);
  assert.equal(await cachedRead(w, read, 60_000, 10_000, false, t0 + 90_000), 2, 'not warm: 60 s');
  setPagesWarm(5 * 60_000);
  try {
    assert.equal(await cachedRead(w, read, 60_000, 10_000, false, t0 + 90_000 + 4 * 60_000), 2, 'warm: kept up to 5 minutes');
    assert.equal(await prime(w, read), true);
    assert.equal(await cachedRead(w, read, 60_000, 10_000), 3, 'primed copy served');
    // A change during a background read: the read does not replace the newer state.
    const slowRead = () => new Promise<number>((r) => setTimeout(() => r(99), 50));
    const p = prime(w, slowRead); resetSlot(w);
    assert.equal(await p, false);
    assert.equal(w.slot, null, 'the next look reads fresh');
    assert.equal(w.last, 3, 'the last copy stays for freshOrLast');
    // freshOrLast: fresh within the budget, else the last copy.
    assert.equal(await freshOrLast(Promise.resolve(7), 3, 'campaign', 50), 7);
    assert.equal(await freshOrLast(new Promise<number>((r) => setTimeout(() => r(8), 300)), 3, 'campaign', 50), 3);
  } finally { setPagesWarm(0); }
  assert.equal(await freshOrLast(new Promise<number>((r) => setTimeout(() => r(8), 100)), 3, 'campaign', 10), 8, 'not warm: always the fresh read');
});
