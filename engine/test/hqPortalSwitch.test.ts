// The portal switch from Softr (Alex, 2026-11-30: "tell clients today to create accounts"):
//   1. a sign-up through ANY portal route (portal.dulcy.io, hq.dulcy.io/portal) is a client portal request, never staff;
//   2. a portal request with the right password is told it is waiting (a wrong one learns nothing);
//   3. the owner gets one push + a To-do item per request and per new-password ask;
//   4. linking adds the person to Airtable Portal Users (the campaign-review email list), never a password;
//   5. old Softr links ("Review your campaign") open that campaign's review;
//   6. "Book a call" has a link even without PORTAL_MEETING_URL; 7. the "portal is ready" message.
// No real services: a fake Airtable (every field back, formulas ignored, writes recorded).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { DEFAULT_PORTAL_MEETING_URL, loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { PORTAL_WAITING, upsertUser } from '../src/hq/auth.js';
import { _resetClientsCache } from '../src/hq/clients.js';
import { WORKSPACES } from '../src/hq/inbox.js';
import { _resetPortalCache, opaque } from '../src/hq/portal.js';
import { _resetPortalUsersCache, readyMessage } from '../src/hq/portalAccounts.js';
import { portalAskText } from '../src/hq/portalAlerts.js';
import { loadNeeds } from '../src/hq/needs.js';
import { PU, T } from '../src/hq/portalFields.js';
import { softrRecordId, softrRoute } from '../src/hq/softrLinks.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const CPW = 'client portal password 1';
const HQ_HOST = 'hq.test.local';
const PORTAL_HOST = 'portal.test.local';
const PASSWORD_FIELD = 'fldDpgfDL6egiRbK0';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A1 = rec('TwentyWest'), A2 = rec('TwentyWestInt'), B1 = rec('BoltLegal');

let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: { op: 'create' | 'update'; table: string; id: string; fields: Record<string, unknown> }[];
let n = 0;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f }, createdTime: '2026-11-25T10:00:00.000Z' })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = rec(`New${++n}`); writes.push({ op: 'create', table, id, fields }); (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ op: 'update', table, id, fields }); tables[table][id] = { ...tables[table][id], ...fields }; },
};
function seed() {
  tables = {
    [WORKSPACES]: {
      [A1]: { Name: 'Twenty West Media', Status: 'Active', 'Client Type': 'Paying', ID: '11' },
      [A2]: { Name: 'Twenty West Media (Internal)', Status: 'Inactive', 'Client Type': 'Internal', ID: '12', Client: [A1] },
      [B1]: { Name: 'Bolt Legal', Status: 'Active', 'Client Type': 'Paying', ID: '21' },
    },
    [T.portalUsers]: {
      [rec('PuPat')]: { [PU.name]: 'Pat Softr', [PU.email]: 'pat@twentywest.com', [PU.client]: [A1], [PASSWORD_FIELD]: 'PLAIN PASSWORD' },
      [rec('PuMo')]: { [PU.name]: 'Mo Other', [PU.email]: 'mo@boltlegal.com', [PU.client]: [B1] },
    },
  };
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST, PORTAL_HOST } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}

interface Res { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string; host?: string; referer?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = opts.host ?? HQ_HOST;
    const data = opts.body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.referer) headers.referer = opts.referer;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
const sessionOf = (r: Res) => ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=') && c.length > 20) ?? '';
const login = async (email: string, password: string, host?: string) => { const r = await call('POST', '/hq/api/auth/login', { body: { email, password }, host }); return { r, cookie: sessionOf(r) }; };
const signup = (email: string, opts: { host?: string; referer?: string; portal?: boolean } = {}) =>
  call('POST', '/hq/api/auth/signup', { host: opts.host, referer: opts.referer, body: { name: 'Pat Smith', email, password: CPW, password2: CPW, ...(opts.portal ? { portal: true } : {}) } });
const row = async (email: string) => (await db.query(`SELECT id, role, pending, portal_signup, client_rec FROM hq_users WHERE email=$1`, [email])).rows[0];
let owner = '';
let ownerId = 0;
const pushes = async () => (await db.query(`SELECT title, body, url, dedupe_key FROM hq_push_log WHERE user_id=$1 ORDER BY id`, [ownerId])).rows;
async function settle(want: number) { for (let i = 0; i < 40 && (await pushes()).length < want; i++) await new Promise((r) => setTimeout(r, 25)); }

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqportalswitch-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  fs.writeFileSync(path.join(webDir, 'portal.html'), '<!doctype html><title>Dulcy client portal</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir, pushSender: async () => ({ statusCode: 201 }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  seed(); writes = []; _resetPortalCache(); _resetClientsCache(); _resetPortalUsersCache();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_portal_tokens, hq_portal_resets, hq_push_log, hq_push_subscriptions, hq_push_settings RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id);
  await db.query(`INSERT INTO hq_push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1,'https://web.push.apple.com/x','p','a')`, [ownerId]);
  owner = (await login('alex@dulcy.io', PW)).cookie;
});

// ---------- 1. Portal sign-ups are client requests on every portal route ----------
test('a sign-up from hq.dulcy.io/portal (flag or referer) or portal.dulcy.io is a client portal request; HQ sign-up stays staff', { skip }, async () => {
  assert.equal((await signup('a@twentywest.com', { portal: true })).status, 200, 'hq.dulcy.io/portal page (sends portal: true)');
  assert.equal((await signup('b@twentywest.com', { referer: `https://${HQ_HOST}/portal` })).status, 200, 'an older portal bundle: the referer says portal');
  assert.equal((await signup('c@twentywest.com', { referer: `https://${HQ_HOST}/hq/portal.html#/signup` })).status, 200);
  assert.equal((await signup('d@twentywest.com', { host: PORTAL_HOST })).status, 200);
  assert.equal((await signup('staff@dulcy.io', { referer: `https://${HQ_HOST}/#/login` })).status, 200, 'the HQ login page');
  for (const e of ['a@twentywest.com', 'b@twentywest.com', 'c@twentywest.com', 'd@twentywest.com']) {
    const r = await row(e);
    assert.deepEqual([r.role, r.pending, r.portal_signup, r.client_rec], ['member', true, true, null], e);
    assert.equal((await call('POST', `/hq/api/users/${r.id}/approve`, { cookie: owner, body: { role: 'member' } })).status, 409, `${e}: never approved into HQ`);
  }
  assert.equal((await row('staff@dulcy.io')).portal_signup, false, 'HQ sign-up is a staff request');
  // The same answer on every portal route.
  const msgs = new Set([(await signup('e@x.com', { portal: true })).body.message, (await signup('f@x.com', { host: PORTAL_HOST })).body.message]);
  assert.equal(msgs.size, 1);
});

// ---------- 2. Waiting, not "do not match" ----------
test('an unlinked portal request with the right password is told it is waiting; a wrong password learns nothing', { skip }, async () => {
  await signup('pat@twentywest.com', { host: PORTAL_HOST });
  const right = await login('pat@twentywest.com', CPW, PORTAL_HOST);
  assert.equal(right.r.status, 403);
  assert.equal(right.r.body.error, PORTAL_WAITING);
  assert.equal(PORTAL_WAITING, "Your account is waiting for your Dulcy team to finish setting it up. You'll be told when it's ready.");
  assert.equal(right.cookie, '', 'no session');
  const wrong = await login('pat@twentywest.com', 'not the password at all', PORTAL_HOST);
  const unknown = await login('nobody@nowhere.com', 'not the password at all', PORTAL_HOST);
  assert.deepEqual([wrong.r.status, wrong.r.body], [unknown.r.status, unknown.r.body], 'a wrong password looks like an unknown email');
  assert.equal(wrong.r.status, 401);
  // A staff request is not a portal request: no waiting message.
  await signup('staff@dulcy.io');
  assert.equal((await login('staff@dulcy.io', CPW)).r.status, 401);
  // Once linked, the same password signs in.
  const id = (await row('pat@twentywest.com')).id;
  assert.equal((await call('POST', `/hq/api/users/${id}/link`, { cookie: owner, body: { clientRec: A1 } })).status, 200);
  assert.equal((await login('pat@twentywest.com', CPW, PORTAL_HOST)).r.status, 200);
});

// ---------- 3. Alex is told: one push and a To-do item per ask ----------
test('a portal request and a new-password ask each give the owner one push and a To-do item; nothing twice; staff sign-ups stay one line', { skip }, async () => {
  await signup('pat@twentywest.com', { host: PORTAL_HOST });
  await settle(1);
  await signup('pat@twentywest.com', { host: PORTAL_HOST }); // the same person again: no second push
  await signup('stranger@unknown.io', { portal: true });
  await settle(2);
  await new Promise((r) => setTimeout(r, 100));
  let p = await pushes();
  assert.equal(p.length, 2, JSON.stringify(p));
  assert.equal(p[0].body, 'Pat Smith from twentywest.com asked for a portal account — link to Twenty West Media');
  assert.equal(p[0].url, '#/users');
  assert.match(p[1].body, /^Pat Smith from unknown\.io asked for a portal account — no match in Airtable Portal Users/);
  // Forgot password of a linked client login → one push; again → nothing new; an unknown email → nothing.
  const id = (await row('pat@twentywest.com')).id;
  await call('POST', `/hq/api/users/${id}/link`, { cookie: owner, body: { clientRec: A1 } });
  await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com' } });
  await settle(3);
  await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com' } });
  await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'ghost@nowhere.com' } });
  await new Promise((r) => setTimeout(r, 100));
  p = await pushes();
  assert.equal(p.length, 3);
  assert.equal(p[2].body, 'Pat Smith (Twenty West Media) asked for a new portal password — send a link');
  // A staff sign-up gets no portal push.
  await signup('staff@dulcy.io');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await pushes()).length, 3);
  // To-do: one item per open ask, the staff sign-up stays the one "sign-ups waiting" line.
  const ownerUser = { id: ownerId, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const };
  const items = (await loadNeeds(db, at as any, ownerUser)).items;
  const portal = items.filter((i) => i.key.startsWith('portal:'));
  assert.deepEqual(portal.map((i) => i.title).sort(), [
    'Pat Smith (Twenty West Media) asked for a new portal password — send a link',
    'Pat Smith from unknown.io asked for a portal account — no match in Airtable Portal Users: check who they are',
  ]);
  assert.ok(portal.every((i) => i.action?.href === 'users'));
  assert.equal(items.find((i) => i.key === 'signups')?.count, 1, 'staff sign-ups only');
  // Members never see them.
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  const josh = { id: Number((await row('josh@dulcy.io')).id), email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };
  assert.equal((await loadNeeds(db, at as any, josh)).items.filter((i) => i.key.startsWith('portal:')).length, 0);
  // Handled = gone: the reset link is made, the request denied.
  await call('POST', `/hq/api/users/${id}/setup-link`, { cookie: owner, body: {} });
  await call('POST', `/hq/api/users/${(await row('stranger@unknown.io')).id}/deny`, { cookie: owner, body: {} });
  assert.equal((await loadNeeds(db, at as any, ownerUser)).items.filter((i) => i.key.startsWith('portal:')).length, 0);
});

// ---------- 4. Airtable Portal Users keeps the review emails reaching new-portal users ----------
test('linking adds the person to Airtable Portal Users (name, email, client only; never a password) and returns the ready message', { skip }, async () => {
  // New email → a new Portal Users row for the client's main record.
  await signup('jane@twentywest.com', { host: PORTAL_HOST });
  const l = await call('POST', `/hq/api/users/${(await row('jane@twentywest.com')).id}/link`, { cookie: owner, body: { clientRec: A2 } });
  assert.equal(l.status, 200, l.text);
  assert.equal(l.body.portalUsers, 'created');
  assert.deepEqual(writes, [{ op: 'create', table: T.portalUsers, id: writes[0].id, fields: { [PU.name]: 'Pat Smith', [PU.email]: 'jane@twentywest.com', [PU.client]: [A1] } }]);
  assert.ok(!JSON.stringify(writes).includes(PASSWORD_FIELD), 'never a password field');
  assert.equal(l.body.signInUrl, `https://${PORTAL_HOST}/`);
  assert.equal(l.body.message, readyMessage({ name: 'Pat Smith', email: 'jane@twentywest.com', clientName: 'Twenty West Media', signInUrl: `https://${PORTAL_HOST}/` }));
  assert.match(l.body.message, /^Hi Pat,\n\nYour Dulcy portal is ready\. Sign in here: https:\/\/portal\.test\.local\//);
  // Already there for this client → nothing written.
  writes = [];
  await signup('pat@twentywest.com', { host: PORTAL_HOST });
  const l2 = await call('POST', `/hq/api/users/${(await row('pat@twentywest.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
  assert.equal(l2.body.portalUsers, 'unchanged');
  assert.deepEqual(writes, []);
  // There for another client → this client is added, the old link kept, the password column untouched.
  await signup('mo@boltlegal.com', { host: PORTAL_HOST });
  const l3 = await call('POST', `/hq/api/users/${(await row('mo@boltlegal.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
  assert.equal(l3.body.portalUsers, 'updated');
  assert.deepEqual(writes, [{ op: 'update', table: T.portalUsers, id: rec('PuMo'), fields: { [PU.client]: [B1, A1] } }]);
  // "Add client login" adds them too.
  writes = [];
  const add = await call('POST', '/hq/api/users', { cookie: owner, body: { name: 'Kim Bolt', email: 'kim@boltlegal.com', role: 'client', clientRec: B1, password: CPW } });
  assert.equal(add.body.portalUsers, 'created');
  assert.deepEqual(writes.map((w) => [w.op, w.fields[PU.email], w.fields[PU.client]]), [['create', 'kim@boltlegal.com', [B1]]]);
  // An Airtable failure never undoes the link; it says so.
  writes = [];
  const create = at.create; at.create = async () => { throw new Error('Airtable down'); };
  try {
    await signup('lee@twentywest.com', { host: PORTAL_HOST });
    const l4 = await call('POST', `/hq/api/users/${(await row('lee@twentywest.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
    assert.equal(l4.status, 200);
    assert.equal(l4.body.portalUsers, 'failed');
    assert.equal((await row('lee@twentywest.com')).role, 'client');
  } finally { at.create = create; }
});

// ---------- 5. Old Softr links ----------
test('old Softr links: the automation\'s "Review your campaign" link opens that campaign\'s review; other pages map; the web copy is the same code', () => {
  const C = rec('CampTWReview');
  // Exactly what "Send Campaign for Client Approval" builds (Slack and email).
  const link = new URL(`https://portal.dulcy.io/campaign-calendar?modal=%2Fcampaign-overview%3FrecordId%3D${C}&modalSize=L&modalPlacement=center`);
  assert.equal(softrRecordId(link.search), C);
  assert.equal(softrRoute(link.pathname, link.search), `campaign-rec/${C}`);
  assert.equal(softrRoute('/campaign-overview', `?recordId=${C}`), `campaign-rec/${C}`);
  assert.equal(softrRoute('/campaign-calendar', ''), 'home', 'no record: Home');
  assert.equal(softrRoute('/campaign-calendar', '?modal=%2Fcampaign-overview%3FrecordId%3Dnot-a-record'), 'home');
  assert.equal(softrRoute('/pipeline', ''), 'pipeline');
  assert.equal(softrRoute('/billing/', ''), 'billing');
  assert.equal(softrRoute('/some-page-we-never-had', ''), 'home');
  assert.equal(softrRoute('/%3Cscript%3E', ''), 'home');
  for (const p of ['/', '', '/portal', '/portal/', '/hq/portal', '/hq/portal.html']) assert.equal(softrRoute(p, `?recordId=${C}`), null, p);
  // The browser's opaque key (portal-main.tsx) is the server's: sha256("portal:" + rec), base64url, 12.
  assert.equal(opaque(C), createHash('sha256').update(`portal:${C}`).digest('base64url').slice(0, 12));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const code = (f: string) => fs.readFileSync(f, 'utf8');
  assert.equal(code(path.resolve(here, '../../../hq/web/src/portal/softrLinks.ts')), code(path.resolve(here, '../../src/hq/softrLinks.ts')));
  const main = code(path.resolve(here, '../../../hq/web/src/portal-main.tsx'));
  assert.match(main, /digest\('SHA-256', new TextEncoder\(\)\.encode\(`portal:\$\{rec\}`\)\)/);
  assert.match(main, /\.slice\(0, 12\)/);
});

test('the old Softr path is served the portal page on the portal host (the browser then maps it)', { skip }, async () => {
  const r = await call('GET', `/campaign-calendar?modal=%2Fcampaign-overview%3FrecordId%3D${rec('CampTWReview')}&modalSize=L`, { host: PORTAL_HOST });
  assert.equal(r.status, 200);
  assert.match(r.text, /Dulcy client portal/);
});

// ---------- 6 + 7 ----------
test('"Book a call" falls back to Dulcy\'s Calendly page when PORTAL_MEETING_URL is unset; the env still wins', () => {
  assert.equal(cfg().portalMeetingUrl, DEFAULT_PORTAL_MEETING_URL);
  assert.equal(DEFAULT_PORTAL_MEETING_URL, 'https://calendly.com/dulcymedia');
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', PORTAL_MEETING_URL: 'https://calendly.com/dulcy/client-call' } as NodeJS.ProcessEnv).portalMeetingUrl, 'https://calendly.com/dulcy/client-call');
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', PORTAL_MEETING_URL: 'javascript:alert(1)' } as NodeJS.ProcessEnv).portalMeetingUrl, DEFAULT_PORTAL_MEETING_URL);
});

test('the To-do / push line for each kind of ask', () => {
  assert.equal(portalAskText({ kind: 'request', name: 'Pat', email: 'pat@acme.com', client: 'Acme' }), 'Pat from acme.com asked for a portal account — link to Acme');
  assert.equal(portalAskText({ kind: 'request', name: '', email: 'jo.lee@acme.com', client: null }), 'Jo from acme.com asked for a portal account — no match in Airtable Portal Users: check who they are');
  assert.equal(portalAskText({ kind: 'reset', name: 'Pat', email: 'pat@acme.com', client: 'Acme' }), 'Pat (Acme) asked for a new portal password — send a link');
  assert.match(readyMessage({ name: '', email: 'x@y.com', clientName: 'Acme', signInUrl: 'https://portal.dulcy.io/' }), /^Hi there,/);
});
