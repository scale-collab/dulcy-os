// HQ Today speed (Alex 2026-11-29: "HQ Today takes 30-45 s to load"). The cause, measured: since the same
// day the engine paces every Airtable call (one start every 220 ms per base, shared by the whole process,
// to stop the 429s), so a page costs about 0.22 s per Airtable request (each 100-row page is one request).
// Today read ~95 pages one after another on a cold load (two overlapping Emails reads, the decisions twice,
// every Sales table for "calls today"), and every live event re-ran all of it.
// This test runs the real HTTP server with the real Airtable client and its real pacer (220 ms) over a
// fake Airtable that answers pages of rows at the sizes below and counts every request.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { createAirtableClient, AIRTABLE_GAP_MS } from '../src/providers/airtable.js';
import { _resetLive, subscribeLive } from '../src/instant/live.js';
import { _resetDecisionsCache } from '../src/hq/decisions.js';
import { checkDeploy, _resetDeploy } from '../src/hq/deployNeeded.js';
import { _resetCampaignsCache } from '../src/hq/campaigns.js';
import { _resetClientsCache } from '../src/hq/clients.js';
import { _resetSalesCache } from '../src/hq/sales.js';
import { _resetTodayCache } from '../src/hq/today.js';
import { _resetDelivCache } from '../src/hq/deliverability.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';

/**
 * Row counts per read (assumed sizes for Dulcy's base on 2026-11-29: 5 active clients, ~250 current
 * campaigns, a month of replies). Pages = ceil(rows / 100); every page is one Airtable request.
 */
const T = {
  emails: 'tblADFhWhTcLrl1UY', activity: 'tbl4DK6tEuy2ZEmbP', campaigns: 'tblAVAA6uBPaMj28P', workspaces: 'tblcjRBGJEWh5KgOt', decisions: 'tbldkqPZFBxeEVqg3',
  issues: 'tblZvXQongRlV0vsl', overview: 'tblZkEi6qylqfOj9Z', feedback: 'tbljJ0uWryVMuilXn', sales: 'tblmEyHVAXDRwPxN9', intake: 'tbljivFOoUW2nZ6FN',
  contracts: 'tblFhsgZ970B44r1s', invoices: 'tblxGQqMzeEu23iHi', lists: 'tblVOg9BkPOMmnitt', accounts: 'tblMSOBJ0wMgxSg4l', domains: 'tblJHdcoT1x3vh3DN',
} as const;
/** Airtable's own answer time per request (measured 200-600 ms on the real API; 250 ms here). */
const LATENCY_MS = 250;
const NAME = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));
function rowsFor(table: string, formula: string): number {
  if (/RECORD_ID\(\)=/.test(formula)) return (formula.match(/RECORD_ID\(\)=/g) ?? []).length;
  switch (table) {
    case T.emails: return /Needs Approval/.test(formula) ? 20 : /-31,/.test(formula) ? 2500 : 1300;
    case T.campaigns: return /\{Campaign Status\}='Active'/.test(formula) ? 120 : 250;
    case T.workspaces: return 60;
    case T.decisions: return 60;
    case T.issues: return 5;
    case T.activity: return 400;
    case T.overview: return 300;
    case T.feedback: return /CREATED_TIME/.test(formula) ? 800 : 600;
    case T.sales: return 1200;
    case T.intake: return 500;
    case T.contracts: return 300;
    case T.invoices: return 400;
    case T.accounts: return 1500;
    case T.domains: return 750;
    default: return 20;
  }
}

/** Every Airtable request the server made: table name and formula kind. */
let atCalls: { table: string; formula: string; at: number }[] = [];
const fakeAirtable = (async (input: string | URL) => {
  const u = new URL(String(input));
  const table = u.pathname.split('/')[3];
  const formula = u.searchParams.get('filterByFormula') ?? '';
  atCalls.push({ table: NAME[table] ?? table, formula, at: Date.now() });
  const total = Math.min(rowsFor(table, formula), Number(u.searchParams.get('maxRecords') ?? 100));
  const from = Number(u.searchParams.get('offset') ?? 0);
  const n = Math.max(0, Math.min(100, total - from));
  const records = Array.from({ length: n }, (_, i) => ({ id: `rec${table.slice(3, 9)}${String(from + i).padStart(8, '0')}`, fields: {}, createdTime: '2026-11-28T00:00:00.000Z' }));
  const body = { records, ...(from + n < total ? { offset: String(from + n) } : {}) };
  await new Promise((r) => setTimeout(r, LATENCY_MS));
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let bisonCalls = 0;
const RUNNING = createHash('sha1').update('running').digest('hex');
const MERGED = createHash('sha1').update('merged-282').digest('hex'), INNER = createHash('sha1').update('inner-282').digest('hex');
function cfg(): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ENGINE_COMMIT: RUNNING, GITHUB_TOKEN: 'github_pat_TESTONLY_speed' } as NodeJS.ProcessEnv),
    airtableApiKey: undefined, anthropicApiKey: undefined,
  };
}
/** GitHub's compare answer: main caught up (0) or one merged PR on top of the running commit. */
let ahead = 0;
const fakeGitHub = (async (input: string | URL) => {
  if (!String(input).startsWith('https://api.github.com/repos/')) return new Response('{}', { status: 404 });
  const commits = ahead ? [
    { sha: INNER, commit: { message: 'Hand-built campaigns launch by themselves', committer: { date: '2026-11-29T18:00:00Z' } }, parents: [{ sha: RUNNING }] },
    { sha: MERGED, commit: { message: 'Merge pull request #282 from scale-collab/claude/dulcy-foundation-review\n\nHand-built campaigns launch by themselves', committer: { date: '2026-11-29T18:05:00Z' } }, parents: [{ sha: RUNNING }, { sha: INNER }] },
  ] : [];
  return new Response(JSON.stringify({ status: ahead ? 'ahead' : 'identical', ahead_by: ahead ? 2 : 0, behind_by: 0, commits }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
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
const byTable = () => {
  const out: Record<string, number> = {};
  for (const c of atCalls) out[c.table] = (out[c.table] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
const resetCaches = () => { _resetCampaignsCache(); _resetClientsCache(); _resetSalesCache(); _resetTodayCache(); _resetDelivCache(); _resetDecisionsCache(); };

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqspeed-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  const at = createAirtableClient({ apiKey: 'test-only', baseId: 'appTEST', baseUrl: 'http://airtable.fake', minGapMs: AIRTABLE_GAP_MS, fetchImpl: fakeAirtable });
  const bisonStats = async () => { bisonCalls++; await new Promise((r) => setTimeout(r, 300)); return { sent: 100, contacted: 0, replies: 0, interested: 0, bounced: 0 }; };
  server = createServer(db, cfg(), { at, webDir, bisonStats: bisonStats as any, fetchImpl: fakeGitHub });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  atCalls = []; bisonCalls = 0; ahead = 0; _resetLive(); resetCaches(); _resetDeploy();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_reports, hq_agent_tasks, hq_asks, hq_needs_quiet, jobs, steps, receipts, events, hq_deploy_state RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
  await upsertUser(db, MEMBER, 'member', PW, 'Josh');
});

/** Resolves when the server tells the open pages that Today changed (its background read finished). */
const todayNotified = () => new Promise<number>((resolve) => { const off = subscribeLive((e) => { if (e.topic === 'today') { off(); resolve(Date.now()); } }); });

// Before the fix (measured on main incl. PR #282, same fake and sizes): the first byte came after the whole
// read: 95 Airtable requests, 21.4 s; again within 60 s: 2 requests, 0.57 s.
export const BEFORE = { coldCalls: 95, coldMs: 21_372, warmCalls: 2, warmMs: 572 };
/** The ceilings this test holds the code to. */
export const CEILING = { paintMs: 2_000, coldCalls: 85, warmCalls: 2, warmMs: 1_000 };

test('Today paints within 2 s on a cold load, the rest arrives live; fewer Airtable requests; a second look reads nothing', { skip }, async () => {
  const oc = await login(OWNER);
  const done = todayNotified();
  const t0 = Date.now();
  const r = await call('GET', '/hq/api/today', oc);
  assert.equal(r.status, 200);
  assert.ok(r.ms < CEILING.paintMs, `first paint in ${r.ms} ms (ceiling ${CEILING.paintMs})`);
  assert.ok(r.body.pending.length > 0, 'a cold load lists the parts still being read');
  assert.ok(r.body.brief !== undefined && Array.isArray(r.body.team) && Array.isArray(r.body.reports), 'the Postgres parts are there at once');
  assert.ok(r.body.needs, 'Do now is there at once (decisions, tasks; the sales calls / client health follow)');
  const doneAt = await done;
  const full = { ms: doneAt - t0, calls: atCalls.length, byTable: byTable() };
  assert.ok(full.calls <= CEILING.coldCalls, `${full.calls} Airtable requests for the whole read (ceiling ${CEILING.coldCalls}, before ${BEFORE.coldCalls})`);
  assert.equal(atCalls.filter((c) => c.table === 'decisions').length, 1, 'the decisions are read once (Today + the Clients source)');
  assert.equal(atCalls.filter((c) => c.table === 'emails' && !/-31,|Needs Approval/.test(c.formula)).length, 0, 'no separate Emails read for the scorecard');

  atCalls = [];
  const r2 = await call('GET', '/hq/api/today', oc);
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body.pending, [], 'complete after the background read');
  assert.equal(r2.body.stale, undefined);
  assert.ok(r2.body.campaigns && r2.body.week && r2.body.activity);
  assert.ok(atCalls.length <= CEILING.warmCalls && atCalls.every((c) => c.table === 'decisions' || c.table === 'issues'), `${atCalls.length} Airtable requests on a second look (only the 15-second decisions / issues)`);
  assert.ok(r2.ms < CEILING.warmMs, `second look in ${r2.ms} ms`);
  console.log(JSON.stringify({ measure: 'today (owner) after the fix', before: BEFORE, firstPaintMs: r.ms, pendingAtFirstPaint: r.body.pending, wholeReadMs: full.ms, wholeReadCalls: full.calls, byTable: full.byTable, secondLook: { ms: r2.ms, calls: atCalls.length } }));

  // The sources expire (60 s) while the page stays open: the last copy is served at once, marked stale, and
  // the fresh read follows live.
  resetCaches(); atCalls = [];
  const again = todayNotified();
  const r3 = await call('GET', '/hq/api/today', oc);
  assert.ok(r3.ms < CEILING.paintMs, `stale copy in ${r3.ms} ms`);
  assert.equal(r3.body.stale, true);
  assert.deepEqual(r3.body.pending, [], 'every section shows (from the last copy) while it reads again');
  assert.ok(r3.body.campaigns && r3.body.week);
  await again;
  console.log(JSON.stringify({ measure: 'today (owner) after the caches expired', firstPaintMs: r3.ms, calls: atCalls.length }));
});

test("a member's Today: within 2 s too, never the deploy field", { skip }, async () => {
  const mc = await login(MEMBER);
  const done = todayNotified();
  const r = await call('GET', '/hq/api/today', mc);
  assert.equal(r.status, 200);
  assert.ok(r.ms < CEILING.paintMs, `${r.ms} ms`);
  assert.equal('deploy' in r.body, false);
  await done;
});

// Alex 2026-11-29: the phone push "Deploy needed: 1 change waiting" came, the Today banner did not. Cause:
// the banner was only part of Today's own answer, which took 30-45 s and read the deploy state before the
// GitHub look (started by that same page load) had stored the batch; the page then needed a second whole
// Today load (30-45 s again, behind every other live reload) to show it. Now GET /deploy answers from
// Postgres at once, the live "today" event says when it changes, and /today reads it on every request.
test('deploy needed: the banner data is there within a second of the live event, while Today is still reading Airtable', { skip }, async () => {
  const oc = await login(OWNER);
  const mc = await login(MEMBER);
  const first = await call('GET', '/hq/api/today', oc);
  assert.equal(first.body.deploy, null, 'nothing waiting yet');
  const events: { topic: string; ownerOnly?: boolean }[] = [];
  subscribeLive((e) => events.push(e));
  ahead = 1;
  const look = await checkDeploy(db, cfg(), { fetchImpl: fakeGitHub });
  assert.equal(look.waiting, true);
  assert.ok(events.some((e) => e.topic === 'today' && e.ownerOnly), 'the open Today pages are told (owner only)');
  const d = await call('GET', '/hq/api/deploy', oc);
  assert.equal(d.status, 200);
  assert.equal(d.body.deploy.changes, 1);
  assert.equal(d.body.deploy.summary, 'Claude: 1 change');
  assert.ok(d.ms < 500, `GET /deploy in ${d.ms} ms (Today's Airtable read is still going on)`);
  const t = await call('GET', '/hq/api/today', oc);
  assert.ok(t.ms < CEILING.paintMs, `Today in ${t.ms} ms`);
  assert.equal(t.body.deploy.changes, 1, 'Today reads it fresh too (never from a copy)');
  assert.equal((await call('GET', '/hq/api/deploy', mc)).status, 403, 'members: no');
  assert.equal('deploy' in (await call('GET', '/hq/api/today', mc)).body, false);
  // Let the background reads finish before the next test.
  await new Promise((r) => setTimeout(r, 100));
  while (atCalls.length && Date.now() - atCalls[atCalls.length - 1].at < 1500) await new Promise((r) => setTimeout(r, 500));
});

test('measure: Campaigns and Clients pages (owner, cold)', { skip }, async () => {
  const oc = await login(OWNER);
  for (const p of ['/hq/api/campaigns', '/hq/api/clients']) {
    resetCaches(); atCalls = [];
    const r = await call('GET', p, oc);
    console.log(JSON.stringify({ measure: `${p} cold (owner)`, status: r.status, ms: r.ms, airtableCalls: atCalls.length, byTable: byTable() }));
  }
});
