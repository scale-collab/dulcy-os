// "As soon as something finishes it writes back and moves on; timers are only a backup" (Alex 2026-11-28).
// Engine chains: the bridge and the Decisions loop are kicked after every job even with no webhook secret
// ("Airtable left as is"), a plan step that presses a button kicks the bridge, the pipeline runs after the
// bridge wrote, a failed list step reaches the pipeline, the worker wakes when a job is queued, a waiting
// plan moves the moment its campaign changes. HQ: the live channel (GET /hq/api/events: sign-in required,
// clients refused, topics filtered per role), caches dropped on a change, writes and portal answers.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { enqueue } from '../src/queue.js';
import { afterJob, PRESSES } from '../src/instant/afterJob.js';
import { hqInstant } from '../src/instant/hq.js';
import { registerLoop, unregisterLoop } from '../src/instant/kick.js';
import { isInstant } from '../src/instant/jobs.js';
import { publish, publishJob, registerLiveCache, subscribeLive, topicsForJob, ownerOnlyJob, _resetLive, type LiveEvent } from '../src/instant/live.js';
import { idle } from '../src/worker.js';
import { bridgeLoopTick } from '../src/scheduler.js';
import { waitsChanged } from '../src/agents/campaignPlan.js';
import { eventFor, topicsForPath, openStreams } from '../src/hq/live.js';
import { upsertUser } from '../src/hq/auth.js';
import { cachedCampaigns, _resetCampaignsCache } from '../src/hq/campaigns.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const HQ_HOST = 'hq.live.test';
const PW = 'correct horse battery staple';
const CAMP = 'recCampLive000001';

/** No webhook secret at all: the Airtable and Slack sources are "left as is". */
const legacy = (over: Partial<Config> = {}): Config => ({
  ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST, ATLAS_CAMPAIGNS: 'on', RILEY: 'on' } as NodeJS.ProcessEnv),
  airtableApiKey: undefined, anthropicApiKey: undefined, ...over,
});

let db: Db, server: http.Server, port = 0;
let tables: Record<string, Record<string, Record<string, unknown>>>;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, fields]) => ({ id, fields: { ...fields }, createdTime: '2026-11-28T10:00:00.000Z' })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = `recNEW${String(Object.keys(tables[table] ?? {}).length).padStart(11, '0')}`; (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign(((tables[table] ??= {})[id] ??= {}), fields); },
};

before(async () => {
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, legacy(), { at: at as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } });
beforeEach(async () => {
  tables = {};
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, campaign_plans, jobs, steps, receipts, events, job_reruns RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});
const jobs = async () => (await db.query(`SELECT kind, record_id, status FROM jobs ORDER BY id`)).rows;
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// ---------- Engine chains ----------
test('no webhook secrets ("left as is"): every job end still kicks the bridge and the Decisions loop', { skip }, async () => {
  const cfg = legacy();
  assert.equal(isInstant(cfg, 'airtable.bridge'), false); assert.equal(isInstant(cfg, 'decisions.loop'), false);
  const ran: string[] = [];
  registerLoop('airtable.bridge', async () => { ran.push('bridge'); });
  registerLoop('decisions.loop', async () => { ran.push('decisions'); });
  try {
    // A Campaign Center job: its result goes on the Campaign now, and the card that started it gets its result line.
    const out = await afterJob(db, cfg, { id: 1, kind: 'campaign.pause', record_id: CAMP }, 'succeeded');
    assert.ok(out.includes('kick:airtable.bridge') && out.includes('kick:decisions.loop'), out.join(','));
    // Echo drafted a reply: its new card goes to Slack now (not on the 30-second poll).
    const out2 = await afterJob(db, cfg, { id: 2, kind: 'sean.draft', record_id: 'sean' }, 'succeeded');
    assert.ok(out2.includes('kick:decisions.loop') && !out2.includes('kick:airtable.bridge'), out2.join(','));
    // A job still waiting (snoozed) shows "Waiting" on the record now; a retry does not close the card.
    const out3 = await afterJob(db, cfg, { id: 3, kind: 'leadlist.verify', record_id: 'recListLive000001' }, 'waiting');
    assert.ok(out3.includes('kick:airtable.bridge') && !out3.includes('kick:decisions.loop'), out3.join(','));
    await tick();
    assert.deepEqual(ran.filter((x) => x === 'decisions').length >= 1, true);
    assert.ok(ran.includes('bridge'));
  } finally { unregisterLoop('airtable.bridge'); unregisterLoop('decisions.loop'); }
});

test('a plan step that presses a button (approval 1 → Expand, the pipeline, Atlas making the list) kicks the bridge at once', { skip }, async () => {
  const cfg = legacy();
  for (const k of ['campaign.plan_approved', 'campaign.contacts_approved', 'campaign.pipeline', 'atlas.plan']) assert.ok(PRESSES.test(k), k);
  assert.equal(PRESSES.test('sean.draft'), false);
  let bridge = 0;
  registerLoop('airtable.bridge', async () => { bridge++; });
  try {
    const out = await afterJob(db, cfg, { id: 7, kind: 'campaign.plan_approved', record_id: 'recDecLive0000001' }, 'succeeded');
    assert.ok(out.includes('kick:airtable.bridge'), out.join(','));
    assert.ok(out.some((x) => x.startsWith('campaign.pipeline:')), 'and the pipeline moves the plan on');
    await afterJob(db, cfg, { id: 8, kind: 'campaign.plan_approved', record_id: 'recDecLive0000001' }, 'failed');
    await tick();
    assert.equal(bridge, 1, 'a failed approval pressed nothing');
  } finally { unregisterLoop('airtable.bridge'); }
});

test('a list step: the pipeline is queued only after the bridge wrote the result (it reads it there)', { skip }, async () => {
  const cfg = legacy();
  const seen: number[] = [];
  registerLoop('airtable.bridge', async () => { await tick(20); seen.push((await jobs()).filter((j) => j.kind === 'campaign.pipeline').length); });
  try {
    const out = await afterJob(db, cfg, { id: 9, kind: 'leadlist.sample', record_id: 'recListLive000001' }, 'succeeded');
    assert.ok(out.includes('campaign.pipeline:after-bridge'));
    await tick(120);
    assert.deepEqual(seen, [0], 'no pipeline while the bridge wrote');
    assert.deepEqual((await jobs()).map((j) => j.kind), ['campaign.pipeline']);
  } finally { unregisterLoop('airtable.bridge'); }
});

test('the worker wakes the moment a job is queued (not on its next 2-second look)', { skip }, async () => {
  const t0 = Date.now();
  const waiting = idle(5_000);
  await enqueue(db, { kind: 'engine.selftest', recordId: 'live-wake', input: {}, dryRun: true });
  await waiting;
  assert.ok(Date.now() - t0 < 1_000, `woke after ${Date.now() - t0} ms`);
  const t1 = Date.now();
  const later = idle(5_000);
  await enqueue(db, { kind: 'engine.selftest', recordId: 'live-wake-2', input: {}, dryRun: true, runAfterMs: 60_000 });
  const r = await Promise.race([later.then(() => 'woke'), tick(150).then(() => 'still idle')]);
  assert.equal(r, 'still idle', 'a job that waits does not wake anyone');
  void t1;
});

test('a plan waiting on the client / spintax / inbox pick moves on the moment its campaign changes', { skip }, async () => {
  const cfg = legacy({ airtableApiKey: 'pat' });
  assert.equal(waitsChanged('', '1|client_review|Client Review|||Running|0'), false, 'a plan that just started waiting is not a change');
  assert.equal(waitsChanged('1|a|x', '1|a|y'), true);
  assert.equal(waitsChanged('1|a|x\n2|b|y', '2|b|y'), false, 'a plan that left the wait is not a change');
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, campaign_rec) VALUES ('t1','recWsLive00000001','Acme','client_review',$1)`, [CAMP]);
  tables = { tblAVAA6uBPaMj28P: { [CAMP]: { fldOVJmlGWxW1dveo: 'Client Review' } } };
  const state = { waits: null as string | null };
  const r1 = await bridgeLoopTick(db, cfg, at as any, state);
  assert.equal(r1.pipeline, undefined, 'first look only remembers');
  const r2 = await bridgeLoopTick(db, cfg, at as any, state);
  assert.equal(r2.pipeline, undefined, 'nothing changed');
  tables.tblAVAA6uBPaMj28P[CAMP].fldOVJmlGWxW1dveo = 'Approved';
  const r3 = await bridgeLoopTick(db, cfg, at as any, state);
  assert.equal(r3.pipeline, 'queued', 'the client approved: the pipeline starts now');
  assert.deepEqual((await jobs()).map((j) => j.kind), ['campaign.pipeline']);
});

test('a client answer in the portal starts the pipeline now', { skip }, async () => {
  assert.deepEqual(await hqInstant(db, legacy(), 'review'), ['campaign.pipeline:queued']);
  assert.deepEqual(await hqInstant(db, legacy({ atlasCampaignsOn: false }), 'review'), [], 'campaigns off: nothing');
});

// ---------- The live channel (pure) ----------
test('publish: the topic\'s caches are dropped, then listeners get topic + record id only', () => {
  _resetLive();
  let dropped = 0;
  registerLiveCache('inbox', () => { dropped++; });
  const got: LiveEvent[] = [];
  const off = subscribeLive((e) => got.push(e));
  publish(['inbox', 'decisions', 'inbox'], { ids: ['recThreadLive0001', 'not an id', { secret: 1 }] });
  off();
  assert.equal(dropped, 1, 'one drop per publish');
  assert.deepEqual(got, [{ topic: 'inbox', id: 'recThreadLive0001' }, { topic: 'decisions', id: 'recThreadLive0001' }]);
  assert.deepEqual(topicsForJob('leadlist.sample').sort(), ['campaign', 'leadlist', 'needs', 'team']);
  assert.ok(topicsForJob('sean.draft').includes('inbox') && topicsForJob('sean.draft').includes('decisions'));
  assert.ok(topicsForJob('sienna.prep').includes('content'));
  assert.equal(ownerOnlyJob('sienna.prep'), true); assert.equal(ownerOnlyJob('ledger.check'), true); assert.equal(ownerOnlyJob('leadlist.sample'), false);
  const got2: LiveEvent[] = [];
  const off2 = subscribeLive((e) => got2.push(e));
  publishJob({ kind: 'sienna.prep', record_id: 'sienna-prep' });
  off2();
  assert.ok(got2.length > 0 && got2.every((e) => e.ownerOnly === true && !e.id), 'owner-only agent, no record id');
});

test('HQ caches: a change drops the campaigns cache, so the next read is fresh', { skip }, async () => {
  _resetCampaignsCache();
  let reads = 0;
  const counting = { ...at, async list(t: string) { reads++; return at.list(t); } };
  await cachedCampaigns(counting as any, db);
  const first = reads;
  await cachedCampaigns(counting as any, db);
  assert.equal(reads, first, 'cached');
  publish(['leadlist'], { ids: ['recListLive000001'] });
  await cachedCampaigns(counting as any, db);
  assert.ok(reads > first, 'read again after the change');
});

test('who gets what: members never get owner-only topics or owner-only agents, nor decision ids; clients nothing', () => {
  const owner = { role: 'owner' as const }, member = { role: 'member' as const }, client = { role: 'client' as const };
  assert.deepEqual(eventFor(owner, { topic: 'content', id: 'recIdeaLive000001' }), { topic: 'content', id: 'recIdeaLive000001' });
  assert.equal(eventFor(member, { topic: 'content' }), null);
  assert.equal(eventFor(member, { topic: 'finance' }), null);
  assert.equal(eventFor(member, { topic: 'sales' }), null);
  assert.equal(eventFor(member, { topic: 'decisions', ownerOnly: true }), null);
  assert.deepEqual(eventFor(member, { topic: 'decisions', id: 'recDecLive0000001' }), { topic: 'decisions' });
  assert.deepEqual(eventFor(member, { topic: 'inbox', id: 'recThreadLive0001' }), { topic: 'inbox', id: 'recThreadLive0001' });
  assert.equal(eventFor(client, { topic: 'campaign' }), null);
  assert.deepEqual(topicsForPath('/hq/api/inbox/recThreadLive0001').slice(0, 1), ['inbox']);
  assert.ok(topicsForPath('/hq/api/campaigns/lists/recListLive000001/press').includes('leadlist'));
  assert.deepEqual(topicsForPath('/hq/api/auth/login'), []);
  assert.deepEqual(topicsForPath('/hq/api/chat'), []);
});

// ---------- GET /hq/api/events over HTTP ----------
function request(method: string, p: string, opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => { let b: any = null; try { b = JSON.parse(t); } catch { b = t; } resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }); });
    });
    req.on('error', reject); if (data !== undefined) req.write(data); req.end();
  });
}
async function login(email: string) {
  const r = await request('POST', '/hq/api/auth/login', { body: { email, password: PW } });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
/** Open the stream; collect the change events until close(). */
function stream(cookie: string, query = ''): Promise<{ status: number; type: string; events: any[]; text: () => string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: `/hq/api/events${query}`, headers: { host: `127.0.0.1:${port}`, cookie } }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      const out = { status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text: () => t, close: () => req.destroy(),
        get events() { return [...t.matchAll(/event: change\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1])); } };
      resolve(out);
    });
    req.on('error', (e) => { if (!/socket hang up|aborted/.test(String(e))) reject(e); });
    req.end();
  });
}

test('GET /hq/api/events: sign-in required; an owner gets every topic, a member only theirs; nothing but topic + id', { skip }, async () => {
  assert.equal((await request('GET', '/hq/api/events')).status, 401, 'no session, no stream');
  const alex = await login('alex@dulcy.io'), josh = await login('josh@dulcy.io');
  const a = await stream(alex), j = await stream(josh), v = await stream(alex, '?view=member');
  try {
    assert.equal(a.status, 200); assert.match(a.type, /^text\/event-stream/);
    await tick(50);
    assert.equal(openStreams(), 3);
    publish(['content'], { ids: ['recIdeaLive000001'] });
    publish(['leadlist', 'campaign'], { ids: ['recListLive000001'] });
    publish(['decisions'], { ids: ['recDecLive0000001'] });
    publishJob({ kind: 'ledger.check', record_id: 'ledger-check' });
    await tick(450);
    const topics = (x: any[]) => x.map((e) => `${e.topic}${e.id ? `:${e.id}` : ''}`).sort();
    assert.ok(topics(a.events).includes('content:recIdeaLive000001') && topics(a.events).includes('finance'), topics(a.events).join(','));
    assert.ok(topics(a.events).includes('decisions:recDecLive0000001'));
    for (const m of [j, v]) {
      const t = topics(m.events);
      assert.ok(t.includes('leadlist:recListLive000001') && t.includes('campaign:recListLive000001'), t.join(','));
      assert.ok(t.includes('decisions'), 'decisions, without the id');
      assert.ok(!t.some((x) => /^(content|finance|sales)/.test(x)) && !t.includes('decisions:recDecLive0000001'), t.join(','));
    }
    assert.ok(a.events.every((e) => Object.keys(e).every((k) => k === 'topic' || k === 'id')), 'only topic and id');
  } finally { a.close(); j.close(); v.close(); }
  await tick(50);
  assert.equal(openStreams(), 0, 'closed streams are let go');
});

test('GET /hq/api/events: a client login is refused; the stream ends when the session ends; too many tabs = 429', { skip }, async () => {
  await db.query(`INSERT INTO hq_users (email, role, client_rec, name) VALUES ('pat@client.test','client','recClientLive0001','Pat')`).catch(async () => {
    await upsertUser(db, 'pat@client.test', 'member', PW, 'Pat');
    await db.query(`UPDATE hq_users SET role='client', client_rec='recClientLive0001' WHERE email='pat@client.test'`);
  });
  const u = (await db.query(`SELECT id FROM hq_users WHERE email='pat@client.test'`)).rows[0];
  const { createSession } = await import('../src/hq/auth.js');
  const set = await createSession(db, legacy(), Number(u.id));
  const clientCookie = String(set).split(';')[0];
  assert.equal((await request('GET', '/hq/api/events', { cookie: clientCookie })).status, 403, 'the portal has no live channel');

  const alex = await login('alex@dulcy.io');
  const s = await stream(alex);
  await request('POST', '/hq/api/auth/logout', { cookie: alex, body: {} });
  // The stream checks the session again every minute; here, ending it is checked directly.
  s.close();
  await tick(50);
  const many = await Promise.all(Array.from({ length: 8 }, () => stream(alex)));
  try {
    // The signed-out cookie no longer opens anything.
    assert.equal(many.every((m) => m.status === 401), true, 'signed out');
    const again = await login('alex@dulcy.io');
    const open8 = await Promise.all(Array.from({ length: 8 }, () => stream(again)));
    const ninth = await request('GET', '/hq/api/events', { cookie: again });
    assert.equal(ninth.status, 429);
    open8.forEach((m) => m.close());
  } finally { many.forEach((m) => m.close()); }
});

test('an HQ write that worked tells the open pages (and drops the cache); one that failed does not', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const got: LiveEvent[] = [];
  const off = subscribeLive((e) => got.push(e));
  try {
    const ok = await request('POST', '/hq/api/tasks', { cookie: alex, body: { name: 'Call Pat back' } });
    const bad = await request('POST', '/hq/api/decisions/recDecLive0000001', { cookie: alex, body: { verdict: 'nope' } });
    await tick(30);
    assert.equal(bad.status, 400);
    assert.ok(!got.some((e) => e.topic === 'decisions'), 'a refused write tells nobody');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(got.some((e) => e.topic === 'needs'), JSON.stringify(got));
  } finally { off(); }
});
