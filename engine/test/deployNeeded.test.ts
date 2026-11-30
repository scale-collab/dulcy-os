// "Deploy needed" (Alex 2026-11-29): HQ's To-do and Today show what GitHub main has that the server is
// not running, grouped by who made it, with one phone push per waiting batch. GitHub is a fake fetch
// (nothing goes out), the push sender is a fake. Checks: grouping by branch → agent, ahead_by 0 →
// nothing, unknown running commit → nothing, no token → off, one push per head/batch, gone after the
// server catches up, owner-only API, the token never in a response, the database or a log line.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { cleanCommit, cleanRepo, loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { saveSubscription, type PushSender } from '../src/hq/push.js';
import { subscribeLive, _resetLive, type LiveEvent } from '../src/instant/live.js';
import { aggregateNeeds } from '../src/hq/needs.js';
import {
  DEPLOY_COMMAND, DEPLOY_LIMITS, buildView, checkDeploy, deployPageLook, deployView, groupChanges, mainlineChanges, whoForBranch, _resetDeploy, type GhCommit,
} from '../src/hq/deployNeeded.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
const TOKEN = 'github_pat_TESTONLY_0123456789abcdefghijklmnopqrstuvwxyz';
const REPO = 'scale-collab/dulcy-os';
const sha = (label: string) => createHash('sha1').update(label).digest('hex');
const R1 = sha('running-1'), R2 = sha('running-2');

// ---------- a main line on top of R1: 3 Riley PRs, 1 Sienna PR, 1 direct commit, 2 other Claude PRs ----------
interface Line { commits: GhCommit[]; head: string }
function mainOn(base: string, specs: ({ pr: number; branch: string; title: string } | { direct: string })[], tag = ''): Line {
  const commits: GhCommit[] = [];
  let prev = base;
  specs.forEach((s, i) => {
    if ('direct' in s) {
      const c = sha(`${tag}direct${i}`);
      commits.push({ sha: c, commit: { message: s.direct, committer: { date: `2026-11-29T1${i}:00:00Z` } }, parents: [{ sha: prev }] });
      prev = c; return;
    }
    const inner = sha(`${tag}inner${i}`), merge = sha(`${tag}merge${i}`);
    commits.push({ sha: inner, commit: { message: `${s.title}\n\nlong body`, committer: { date: `2026-11-29T1${i}:00:00Z` } }, parents: [{ sha: prev }] });
    commits.push({ sha: merge, commit: { message: `Merge pull request #${s.pr} from scale-collab/${s.branch}\n\n${s.title}`, committer: { date: `2026-11-29T1${i}:05:00Z` } }, parents: [{ sha: prev }, { sha: inner }] });
    prev = merge;
  });
  return { commits, head: prev };
}
const SEVEN = [
  { pr: 301, branch: 'claude/riley-n8n-retry', title: 'Engine: retry n8n calls once' },
  { pr: 302, branch: 'claude/riley-bounce-fix', title: 'Engine: bounce check reads paused campaigns' },
  { pr: 303, branch: 'claude/sienna-friday-scripts', title: 'Sienna: Friday scripts in HQ' },
  { direct: 'Docs: tidy GUIDE wording' },
  { pr: 304, branch: 'claude/riley-airtable-429', title: 'Engine: wait out Airtable 429s' },
  { pr: 305, branch: 'claude/hq-deploy-needed', title: 'HQ: deploy needed item' },
  { pr: 306, branch: 'claude/inbox-tabs', title: 'HQ: inbox tabs on phone' },
];

// ---------- fake GitHub ----------
let gh: { status: number; body: unknown; headers?: Record<string, string> };
let ghCalls: { url: string; auth: string }[];
const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const u = String(input);
  const h = new Headers(init?.headers);
  ghCalls.push({ url: u, auth: h.get('authorization') ?? '' });
  if (!u.startsWith('https://api.github.com/repos/')) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(gh.body), { status: gh.status, headers: { 'content-type': 'application/json', ...(gh.headers ?? {}) } });
}) as typeof fetch;
const answer = (line: Line, aheadBy?: number) => { gh = { status: 200, body: { status: 'ahead', ahead_by: aheadBy ?? line.commits.length, behind_by: 0, commits: line.commits } }; };

// ---------- logs: every line written while a test runs ----------
let logs: string[];
const orig = { log: console.log, warn: console.warn, error: console.error };
function captureLogs() {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
}
function restoreLogs() { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }

let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let sent: { endpoint: string; payload: any }[];
const sender: PushSender = async (target, payload) => { sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201 }; };
const at = { async list() { return []; }, async get() { return null; }, async create() { throw new Error('no writes'); }, async update() { throw new Error('no writes'); } };

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ENGINE_COMMIT: R1, GITHUB_TOKEN: TOKEN } as NodeJS.ProcessEnv),
    airtableApiKey: undefined, anthropicApiKey: undefined, ...over,
  };
}
function call(method: string, p: string, opts: { body?: unknown; cookie?: string } = {}): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, text }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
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
function browserSub(endpoint: string) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}
const APPLE = 'https://web.push.apple.com/QGRlcGxveQ';
const FCM = 'https://fcm.googleapis.com/fcm/send/member-deploy';
let owner: { id: number }, member: { id: number };
const T0 = new Date('2026-11-29T18:00:00.000Z');
const plus = (ms: number) => new Date(T0.getTime() + ms);
const pushRows = async (userId: number) => (await db.query(`SELECT type, dedupe_key, title, body, url FROM hq_push_log WHERE user_id=$1 ORDER BY id`, [userId])).rows;

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqdeploy-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir, fetchImpl: fakeFetch, pushSender: sender, bisonStats: async () => ({ sent: 0, contacted: 0, replies: 0, interested: 0, bounced: 0 }) as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  restoreLogs();
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  ghCalls = []; sent = []; logs = []; gh = { status: 500, body: {} };
  _resetDeploy(); _resetLive(); restoreLogs();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_reports, hq_agent_tasks, hq_asks, hq_needs_quiet, jobs, steps, receipts, events, hq_deploy_state, hq_push_seen RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Alex');
  await upsertUser(db, MEMBER, 'member', PW, 'Josh');
  owner = { id: Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id) };
  member = { id: Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [MEMBER])).rows[0].id) };
});

// ---------- pure ----------
test('who made it: claude/riley-* → Riley, claude/sienna-* → Sienna, other claude/* → Claude, anything else → Other', () => {
  assert.equal(whoForBranch('claude/riley-n8n-failure-detail'), 'Riley');
  assert.equal(whoForBranch('claude/sienna-friday'), 'Sienna');
  assert.equal(whoForBranch('claude/hq-deploy-needed'), 'Claude');
  assert.equal(whoForBranch('claude/rileyish'), 'Claude', 'only claude/riley- counts as Riley');
  assert.equal(whoForBranch('alex/hotfix'), 'Other');
  assert.equal(cleanCommit(` ${R1.toUpperCase()} `), R1);
  assert.equal(cleanCommit('abc123'), '', 'a short or odd commit is unknown, never guessed');
  assert.equal(cleanRepo('evil repo/../x'), 'scale-collab/dulcy-os');
  assert.equal(cleanRepo('acme/tools'), 'acme/tools');
});

test('grouping: merged PRs by branch, direct commits by their first line, a PR\'s own commits not counted twice', () => {
  const line = mainOn(R1, SEVEN);
  const changes = mainlineChanges(line.commits, REPO);
  assert.equal(changes.length, 7, '6 merged PRs + 1 direct commit (the 6 commits inside the PRs are not counted)');
  assert.equal(changes[0].sha, line.head, 'newest first');
  assert.deepEqual(changes.map((c) => c.who), ['Claude', 'Claude', 'Riley', 'Other', 'Sienna', 'Riley', 'Riley']);
  assert.deepEqual(changes[0], { who: 'Claude', title: 'HQ: inbox tabs on phone', pr: 306, url: `https://github.com/${REPO}/pull/306`, sha: line.head, at: '2026-11-29T16:05:00Z' });
  assert.equal(changes[3].title, 'Docs: tidy GUIDE wording');
  assert.equal(changes[3].url, `https://github.com/${REPO}/commit/${sha('direct3')}`);
  assert.deepEqual(groupChanges(changes).map((g) => g.label), ['Riley: 3 fixes merged', 'Sienna: 1 change', 'Claude: 2 changes', 'Other: 1 change']);
  // A squash merge "Title (#12)" links its PR.
  const sq = mainlineChanges([{ sha: sha('sq'), commit: { message: 'HQ: phone fix (#12)' }, parents: [{ sha: R1 }] }], REPO);
  assert.deepEqual([sq[0].pr, sq[0].url, sq[0].who], [12, `https://github.com/${REPO}/pull/12`, 'Other']);
});

test('the view: summary like "Riley: 3 fixes merged · Claude: 2 changes", at most 8 titles, the command; ahead_by 0 or unknown commit → nothing', () => {
  const line = mainOn(R1, SEVEN);
  const v = buildView(R1, { aheadBy: line.commits.length, commits: line.commits }, REPO, T0)!;
  assert.equal(v.summary, 'Riley: 3 fixes merged · Sienna: 1 change · Claude: 2 changes · Other: 1 change');
  assert.deepEqual([v.changes, v.aheadBy, v.running, v.main, v.more], [7, 13, R1.slice(0, 7), line.head.slice(0, 7), 0]);
  assert.equal(v.command, 'cd /opt/dulcy-os && git pull && bash engine/deploy/deploy.sh');
  assert.equal(v.compareUrl, `https://github.com/${REPO}/compare/${R1.slice(0, 12)}...main`);
  assert.equal(v.since, '2026-11-29T10:05:00Z', 'the oldest waiting change');
  const ten = mainOn(R1, Array.from({ length: 10 }, (_, i) => ({ pr: 400 + i, branch: `claude/riley-fix-${i}`, title: `Fix ${i}` })), 'ten');
  const big = buildView(R1, { aheadBy: 20, commits: ten.commits }, REPO, T0)!;
  assert.deepEqual([big.items.length, big.more, big.summary], [DEPLOY_LIMITS.maxItems, 2, 'Riley: 10 fixes merged']);
  assert.equal(buildView(R1, { aheadBy: 0, commits: [] }, REPO, T0), null, 'ahead_by 0 → nothing');
  assert.equal(buildView('', { aheadBy: 5, commits: line.commits }, REPO, T0), null, 'unknown running commit → nothing');
  // The To-do item: owner only, one line, the command as its steps.
  const item = aggregateNeeds({ owner: true, decisions: [], issues: [], signups: 0, asks: [], deploy: v, now: T0.getTime() }).find((i) => i.kind === 'deploy')!;
  assert.equal(item.title, 'Deploy needed: 7 changes waiting');
  assert.equal(item.steps, DEPLOY_COMMAND);
  assert.equal(item.why, `Merged on GitHub, but the server still runs ${R1.slice(0, 7)}, so these changes are not live yet.`);
  assert.equal(item.deploy?.summary, 'Riley: 3 fixes merged · Sienna: 1 change · Claude: 2 changes · Other: 1 change');
  assert.equal(aggregateNeeds({ owner: false, decisions: [], issues: [], signups: 0, asks: [], deploy: v }).some((i) => i.kind === 'deploy'), false, 'members never get it');
});

// ---------- the look (Postgres) ----------
test('unknown running commit → no GitHub call and nothing shown; no token → off, said once in the log', { skip }, async () => {
  captureLogs();
  const unknown = await checkDeploy(db, cfg({ engineCommit: '' }), { fetchImpl: fakeFetch, now: T0 });
  assert.equal(unknown.status, 'unknown');
  assert.equal(await deployView(db, cfg({ engineCommit: '' }), { role: 'owner' }), null);
  const a = await checkDeploy(db, cfg({ githubToken: undefined }), { fetchImpl: fakeFetch, now: T0 });
  const b = await checkDeploy(db, cfg({ githubToken: undefined }), { fetchImpl: fakeFetch, now: plus(180_000) });
  restoreLogs();
  assert.deepEqual([a.status, b.status], ['off', 'off']);
  assert.equal(ghCalls.length, 0, 'GitHub is never called without a running commit or a token');
  assert.equal(logs.filter((l) => /Deploy needed is off/.test(l)).length, 1, 'off is logged once');
  assert.equal(await deployView(db, cfg({ githubToken: undefined }), { role: 'owner' }), null);
  assert.equal(deployPageLook(db, cfg({ githubToken: undefined }), { role: 'owner' }, { fetchImpl: fakeFetch }), null);
});

test('ahead_by 0 → nothing; ahead → shown with the token only in the Authorization header', { skip }, async () => {
  gh = { status: 200, body: { status: 'identical', ahead_by: 0, behind_by: 0, commits: [] } };
  const none = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: T0 });
  assert.deepEqual([none.status, none.waiting], ['ok', false]);
  assert.equal(await deployView(db, cfg(), { role: 'owner' }), null);
  assert.equal(ghCalls[0].url, `https://api.github.com/repos/${REPO}/compare/${R1}...main`);
  assert.equal(ghCalls[0].auth, `Bearer ${TOKEN}`);
  const line = mainOn(R1, SEVEN); answer(line);
  const r = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(180_000) });
  assert.deepEqual([r.status, r.waiting, r.changed], ['ok', true, true]);
  const v = (await deployView(db, cfg(), { role: 'owner' }))!;
  assert.equal(v.changes, 7);
  assert.equal(await deployView(db, cfg(), { role: 'member' }), null, 'members: never');
  const row = JSON.stringify((await db.query(`SELECT * FROM hq_deploy_state`)).rows);
  assert.equal(row.includes(TOKEN), false, 'the token is never stored');
});

test('one push per new head: the same main commit is never pushed twice; more merges on the same batch do not push again; after a deploy a new batch pushes once', { skip }, async () => {
  await saveSubscription(db, owner, browserSub(APPLE), 'iPhone');
  await saveSubscription(db, member, browserSub(FCM), 'Android');
  const line = mainOn(R1, SEVEN); answer(line);
  const first = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: T0 });
  const again = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(180_000) });
  assert.deepEqual([first.pushed, again.pushed, again.changed], [true, false, false]);
  let rows = await pushRows(owner.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { type: 'deploy', dedupe_key: `deploy:${line.head}`, title: 'Deploy needed: 7 changes waiting', body: 'Riley: 3 fixes merged · Sienna: 1 change · Claude: 2 changes · Other: 1 change. Open To-do to copy the command.', url: '#/needs' });
  assert.equal((await pushRows(member.id)).length, 0, 'the member is never pushed');
  // One more merge while the server still runs R1: the item updates, no second push (same waiting batch).
  const more = mainOn(R1, [...SEVEN, { pr: 307, branch: 'claude/riley-late-fix', title: 'Engine: late fix' }]); answer(more);
  const grown = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(360_000) });
  assert.deepEqual([grown.pushed, grown.changed], [false, true]);
  assert.equal((await deployView(db, cfg(), { role: 'owner' }))!.summary, 'Riley: 4 fixes merged · Sienna: 1 change · Claude: 2 changes · Other: 1 change');
  assert.equal((await pushRows(owner.id)).length, 1);
  // Deployed (R2 = that head), then a new merge on top: a new batch, one push.
  const next = mainOn(R2, [{ pr: 308, branch: 'claude/sienna-thumbs', title: 'Sienna: thumbnails' }], 'b2'); answer(next);
  const b2 = await checkDeploy(db, cfg({ engineCommit: R2 }), { fetchImpl: fakeFetch, now: plus(540_000) });
  const b2again = await checkDeploy(db, cfg({ engineCommit: R2 }), { fetchImpl: fakeFetch, now: plus(720_000) });
  assert.deepEqual([b2.pushed, b2again.pushed], [true, false]);
  rows = await pushRows(owner.id);
  assert.deepEqual(rows.map((r) => r.dedupe_key), [`deploy:${line.head}`, `deploy:${next.head}`]);
  assert.equal(rows[1].title, 'Deploy needed: 1 change waiting');
});

test('disappears by itself after a deploy: a new running commit hides the old batch at once, and the next look finds main caught up', { skip }, async () => {
  const line = mainOn(R1, SEVEN); answer(line);
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: T0 });
  assert.ok(await deployView(db, cfg(), { role: 'owner' }));
  // The new engine runs main's head: before any look, the stored batch (measured against R1) is not shown.
  const deployed = cfg({ engineCommit: line.head });
  assert.equal(await deployView(db, deployed, { role: 'owner' }), null);
  const events: LiveEvent[] = [];
  const off = subscribeLive((e) => events.push(e));
  gh = { status: 200, body: { status: 'identical', ahead_by: 0, behind_by: 0, commits: [] } };
  const r = await checkDeploy(db, deployed, { fetchImpl: fakeFetch, now: plus(180_000) });
  off();
  assert.deepEqual([r.waiting, r.changed], [false, true]);
  assert.equal((await db.query(`SELECT waiting FROM hq_deploy_state`)).rows[0].waiting, false);
  assert.deepEqual(events.map((e) => [e.topic, e.ownerOnly]).sort(), [['needs', true], ['today', true]], 'open pages are told (owner only)');
});

test('live: open pages are told when the batch changes, not on an unchanged look', { skip }, async () => {
  const events: LiveEvent[] = [];
  const off = subscribeLive((e) => events.push(e));
  const line = mainOn(R1, SEVEN); answer(line);
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: T0 });
  assert.equal(events.length, 2);
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(180_000) });
  off();
  assert.equal(events.length, 2, 'nothing new: no event');
  assert.ok(events.every((e) => e.ownerOnly === true && (e.topic === 'needs' || e.topic === 'today')));
});

test('401/403: one Riley-style log line, nothing shown, GitHub left alone for an hour; a rate limit waits for the reset and keeps the item', { skip }, async () => {
  const line = mainOn(R1, SEVEN); answer(line);
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: T0 });
  captureLogs();
  // Rate limit: the item stays, no call until the reset.
  gh = { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(plus(20 * 60_000).getTime() / 1000)) } };
  const rate = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(60_000) });
  assert.equal(rate.status, 'rate');
  assert.ok(await deployView(db, cfg(), { role: 'owner' }), 'a rate limit keeps what was shown');
  const calls = ghCalls.length;
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(10 * 60_000) });
  assert.equal(ghCalls.length, calls, 'backs off until the reset');
  // After the reset: the token is refused.
  gh = { status: 401, body: { message: 'Bad credentials' } };
  const a1 = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(21 * 60_000) });
  const a2 = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(24 * 60_000) });
  gh = { status: 403, body: { message: 'Resource not accessible by personal access token' } };
  const a3 = await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: plus(90 * 60_000) });
  restoreLogs();
  assert.deepEqual([a1.status, a2.status, a3.status], ['auth', 'auth', 'auth']);
  assert.equal(ghCalls.length, calls + 2, 'after a refused token: no call for an hour');
  assert.equal(await deployView(db, cfg(), { role: 'owner' }), null, 'feature quiet: nothing shown');
  const riley = logs.filter((l) => /"agent":"Riley"/.test(l));
  assert.equal(riley.length, 1, 'one Riley System Issue style line, not one per look');
  assert.match(riley[0], /"where":"hq\.deploy_needed"/);
  assert.match(riley[0], /GitHub refused the token/);
  assert.equal(logs.join('\n').includes(TOKEN), false, 'the token is never in a log line');
  assert.equal(logs.join('\n').includes('github_pat_'), false);
});

test('a page load looks at most once a minute; members never cause a GitHub call', { skip }, async () => {
  const line = mainOn(R1, SEVEN); answer(line);
  const first = deployPageLook(db, cfg(), { role: 'owner' }, { fetchImpl: fakeFetch, now: T0 });
  assert.ok(first); await first;
  assert.equal(deployPageLook(db, cfg(), { role: 'owner' }, { fetchImpl: fakeFetch, now: plus(30_000) }), null, 'within a minute: no look');
  assert.equal(deployPageLook(db, cfg(), { role: 'member' }, { fetchImpl: fakeFetch, now: plus(120_000) }), null);
  assert.equal(ghCalls.length, 1);
});

// ---------- the API ----------
test('owner-only API: /deploy, the To-do item and the Today banner for the owner; members get none of it; the token is never in a response', { skip }, async () => {
  const line = mainOn(R1, SEVEN); answer(line);
  await checkDeploy(db, cfg(), { fetchImpl: fakeFetch, now: new Date() }); // fresh: the page looks do not call again
  const oc = await login(OWNER), mc = await login(MEMBER);
  const d = await call('GET', '/hq/api/deploy', { cookie: oc });
  assert.equal(d.status, 200);
  assert.equal(d.body.deploy.changes, 7);
  assert.equal(d.body.deploy.items.length, 7);
  assert.equal(d.body.deploy.items[0].url, `https://github.com/${REPO}/pull/306`);
  assert.equal((await call('GET', '/hq/api/deploy', { cookie: mc })).status, 403);
  assert.equal((await call('GET', '/hq/api/deploy')).status, 401);
  const needs = await call('GET', '/hq/api/needs', { cookie: oc });
  const item = needs.body.items.find((i: any) => i.kind === 'deploy');
  assert.equal(item.title, 'Deploy needed: 7 changes waiting');
  assert.equal(item.deploy.command, DEPLOY_COMMAND);
  const mNeeds = await call('GET', '/hq/api/needs', { cookie: mc });
  assert.equal(mNeeds.body.items.some((i: any) => i.kind === 'deploy'), false);
  const today = await call('GET', '/hq/api/today', { cookie: oc });
  assert.equal(today.status, 200);
  assert.equal(today.body.deploy.summary, 'Riley: 3 fixes merged · Sienna: 1 change · Claude: 2 changes · Other: 1 change');
  assert.equal(today.body.needs.top.some((i: any) => i.kind === 'deploy'), false, 'the banner, not again in Do now');
  assert.ok(today.body.needs.counts.total >= 1, 'it counts on the To-do badge');
  const mToday = await call('GET', '/hq/api/today', { cookie: mc });
  assert.equal(mToday.status, 200);
  assert.equal('deploy' in mToday.body, false);
  const badges = await call('GET', '/hq/api/badges', { cookie: oc });
  assert.equal(badges.body.needs, 1);
  for (const r of [d, needs, today, mNeeds, mToday, badges]) assert.equal(r.text.includes(TOKEN), false, 'never the token');
  const health = await call('GET', '/health');
  assert.deepEqual(health.body, { ok: true, dryRun: true, commit: R1.slice(0, 7) });
  assert.equal(ghCalls.filter((c) => c.url.startsWith('https://api.github.com/')).length, 1, 'page loads within a minute of a look do not call GitHub');
});
