// The portal switch from Softr (Alex, 2026-11-30: "tell clients today to create accounts"; "I don't want
// to have to manually link them… I don't want to review or approve anything"):
//   B. client sign-ups happen on portal.dulcy.io only (hq.dulcy.io/portal refuses them; HQ sign-up stays staff);
//   A. a portal sign-up links itself: a known contact (Portal Users, Onboarding email, Billing Email) or the
//      company's website domain of exactly ONE active client. Free mail, dulcy.io, two clients, inactive: held;
//   2. a held request with the right password is told it is waiting (a wrong one learns nothing);
//   3. Alex gets one To-do item per held request and per new-password ask (no phone push);
//   4. every link adds the person to Airtable Portal Users (the campaign-review email list), never a password;
//   5. old Softr links ("Review your campaign") open that campaign's review;
//   C. no portal answer carries internal data (keys, secrets, money, notes, other clients);
//   D. "Book a call" is Dulcy's own booking link unless PORTAL_MEETING_URL says otherwise.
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
import { _resetPortalUsersCache } from '../src/hq/portalAccounts.js';
import { _resetAutoLinkCache, identifyClient, siteDomain } from '../src/hq/portalAutoLink.js';
import { CAMPAIGNS_T, KF } from '../src/hq/campaigns.js';
import { EMAILS, EF, RA } from '../src/agents/emailsFields.js';
import { portalAskText } from '../src/hq/portalAlerts.js';
import { loadNeeds } from '../src/hq/needs.js';
import { DOC, INV, NOTE, ONB_CLIENT, PU, T, TASK, WS_LOGINS } from '../src/hq/portalFields.js';
import { softrRecordId, softrRoute } from '../src/hq/softrLinks.js';
import { clientDocsFor } from '../src/hq/clientDocsAgent.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const CPW = 'client portal password 1';
const HQ_HOST = 'hq.test.local';
const PORTAL_HOST = 'portal.test.local';
const PASSWORD_FIELD = 'fldDpgfDL6egiRbK0';
const FILES_DIR = path.join(os.tmpdir(), `hqportalswitch-files-${process.pid}`);
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A1 = rec('TwentyWest'), A2 = rec('TwentyWestInt'), B1 = rec('BoltLegal'), C1 = rec('CopyCatCo'), D1 = rec('DeadClient'), DU = rec('DulcyOwn');
// Secret-like values (C): none may ever appear in a portal answer.
const SECRETS = ['EB-API-KEY-tw-123', 'EG-API-KEY-tw-456', 'whsec_TWsecret789', 'Monthly Fee 4517', 'INTERNAL NOTE tw', 'SENDDOMAIN-PASS-tw', 'ECHO DRAFT secret', 'WORKFLOW ERROR internal', 'Xero-Contact-tw',
  'Bolt Legal private lead', 'BOLT-DOC', 'INV-BOLT-9', 'BOLT NOTE', 'EB-API-KEY-bolt'];

let tables: Record<string, Record<string, Record<string, unknown>>>;
let writes: { op: 'create' | 'update'; table: string; id: string; fields: Record<string, unknown> }[];
let n = 0;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f }, createdTime: '2026-11-25T10:00:00.000Z' })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = rec(`New${++n}`); writes.push({ op: 'create', table, id, fields }); (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) { writes.push({ op: 'update', table, id, fields }); tables[table][id] = { ...tables[table][id], ...fields }; },
};
const ONB = { email: 'fld0aNQPMhyEZRhn5', website: 'fld6EvR6lV0EnmVFK' };
function seed() {
  tables = {
    [WORKSPACES]: {
      [A1]: { Name: 'Twenty West Media', Status: 'Active', 'Client Type': 'Paying', ID: '11', 'Cold Email': true, 'EmailBison API': 'EB-API-KEY-tw-123', 'EmailGuard API': 'EG-API-KEY-tw-456', 'Webhook Secret': 'whsec_TWsecret789', 'Monthly Fee': 'Monthly Fee 4517', Notes: 'INTERNAL NOTE tw', 'Xero Contact ID': 'Xero-Contact-tw', fld2wJOvMqJjLEYVW: 'billing@twentywest-books.com', [WS_LOGINS]: 'Your EmailBison login: see send.dulcy.io' },
      [A2]: { Name: 'Twenty West Media (Internal)', Status: 'Inactive', 'Client Type': 'Internal', ID: '12', Client: [A1] },
      [B1]: { Name: 'Bolt Legal', Status: 'Active', 'Client Type': 'Paying', ID: '21', 'EmailBison API': 'EB-API-KEY-bolt' },
      [C1]: { Name: 'Copy Cat Co', Status: 'Active', 'Client Type': 'Paying', ID: '31' },
      [D1]: { Name: 'Dead Client', Status: 'Inactive', 'Client Type': 'Paying', ID: '41' },
      [DU]: { Name: 'Dulcy', Status: 'Active', 'Client Type': 'Internal', ID: '2' },
    },
    [T.portalUsers]: {
      [rec('PuPat')]: { [PU.name]: 'Pat Softr', [PU.email]: 'pat@twentywest.com', [PU.client]: [A1], [PASSWORD_FIELD]: 'PLAIN PASSWORD' },
      [rec('PuMo')]: { [PU.name]: 'Mo Other', [PU.email]: 'mo@boltlegal.com', [PU.client]: [B1] },
      [rec('PuTwo')]: { [PU.name]: 'Two Hats', [PU.email]: 'two@hats.com', [PU.client]: [A1, B1] },
    },
    [T.onboarding]: {
      [rec('OnbTW')]: { [ONB_CLIENT]: [A1], [ONB.email]: 'founder@gmail.com', [ONB.website]: 'https://www.twentywest.com/about' },
      [rec('OnbBolt')]: { [ONB_CLIENT]: [B1], [ONB.website]: 'boltlegal.com' },
      [rec('OnbCopy1')]: { [ONB_CLIENT]: [C1], [ONB.website]: 'https://shared-group.com' },
      [rec('OnbCopy2')]: { [ONB_CLIENT]: [B1], [ONB.website]: 'shared-group.com' }, // two clients claim one domain
      [rec('OnbDead')]: { [ONB_CLIENT]: [D1], [ONB.website]: 'deadclient.com' },
      [rec('OnbDulcy')]: { [ONB_CLIENT]: [DU], [ONB.website]: 'https://dulcy.io' },
    },
    [CAMPAIGNS_T]: {
      [rec('CampTW')]: { [KF.name]: 'TW Dentists', [KF.status]: 'Active', [KF.client]: [A1], [KF.sent]: 100, [KF.workflowError]: 'WORKFLOW ERROR internal', 'Sending Domain Password': 'SENDDOMAIN-PASS-tw' },
      [rec('CampBolt')]: { [KF.name]: 'Bolt Legal private lead', [KF.status]: 'Active', [KF.client]: [B1] },
    },
    [EMAILS]: {
      [rec('EmTW')]: { [EF.leadName]: 'Ann Prospect', [EF.company]: 'Smile Co', [EF.workspace]: '11', [EF.leadStatus]: 'Interested', [EF.clientHandling]: true, [EF.latestReplyAt]: new Date().toISOString(), [RA.draft]: 'ECHO DRAFT secret' },
      [rec('EmBolt')]: { [EF.leadName]: 'Bolt Legal private lead', [EF.workspace]: '21', [EF.leadStatus]: 'Interested', [EF.clientHandling]: true, [EF.latestReplyAt]: new Date().toISOString() },
    },
    [T.tasks]: { [rec('TaskBolt')]: { [TASK.name]: 'BOLT-DOC task', [TASK.client]: [B1] } },
    [T.documents]: { [rec('DocBolt')]: { [DOC.title]: 'BOLT-DOC', [DOC.client]: [B1] }, [rec('DocTWInt')]: { [DOC.title]: 'INTERNAL NOTE tw', [DOC.client]: [A1], [DOC.internal]: true } },
    [T.invoices]: { [rec('InvBolt')]: { [INV.id]: 'INV-BOLT-9', [INV.client]: [B1], [INV.status]: 'Paid' } },
    [T.notifications]: { [rec('NoteBolt')]: { [NOTE.title]: 'BOLT NOTE', [NOTE.client]: [B1] } },
  };
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST, PORTAL_HOST, CLOSE_API_KEY: 'close-test-key', CLOSE_PORTAL_LEAD_ID: 'lead_PortalCodes', HQ_CHAT_FILES_DIR: FILES_DIR } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}
// ---------- fake Close: the code emails (POST activity/email/), nothing else ----------
let outbox: { to: string; subject: string; text: string; lead: string; sender: string; status: string }[] = [];
let closeDown = false;
const fakeClose = async (u: string | URL, init?: RequestInit) => {
  const href = String(u);
  if (href === 'https://api.close.com/api/v1/activity/email/' && init?.method === 'POST') {
    if (closeDown) return new Response('{}', { status: 400 });
    const b = JSON.parse(String(init.body));
    outbox.push({ to: b.to[0], subject: b.subject, text: b.body_text, lead: b.lead_id, sender: b.sender, status: b.status });
    return new Response(JSON.stringify({ id: `acti_${outbox.length}` }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};
const lastCode = (email: string) => { const m = [...outbox].reverse().find((o) => o.to === email); return m ? /(\d{6})/.exec(m.subject)![1] : ''; };

interface Res { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string; host?: string; referer?: string; port?: number; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = opts.host ?? HQ_HOST;
    const data = opts.body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}), host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.referer) headers.referer = opts.referer;
    const req = http.request({ host: '127.0.0.1', port: opts.port ?? port, method, path: p, headers }, (res) => {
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

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqportalswitch-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  fs.writeFileSync(path.join(webDir, 'portal.html'), '<!doctype html><title>Dulcy client portal</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir, pushSender: async () => ({ statusCode: 201 }), fetchImpl: fakeClose as any });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); fs.rmSync(FILES_DIR, { recursive: true, force: true }); });
beforeEach(async () => {
  seed(); writes = []; outbox = []; closeDown = false; _resetPortalCache(); _resetClientsCache(); _resetPortalUsersCache(); _resetAutoLinkCache();
  if (skip) return;
  await db.query('TRUNCATE hq_client_docs, hq_portal_views, hq_portal_codes, hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_portal_tokens, hq_portal_resets, hq_push_log, hq_push_subscriptions, hq_push_settings RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  ownerId = Number((await db.query(`SELECT id FROM hq_users WHERE email='alex@dulcy.io'`)).rows[0].id);
  await db.query(`INSERT INTO hq_push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1,'https://web.push.apple.com/x','p','a')`, [ownerId]);
  owner = (await login('alex@dulcy.io', PW)).cookie;
});

const linkedTo = async (email: string) => (await row(email))?.client_rec ?? null;
/** A portal sign-up the person finishes: the account, then the code from the email (portalVerify.ts). */
async function portalSignup(email: string) {
  const s = await signup(email, { host: PORTAL_HOST });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.body.verify, true, `${email}: a code is asked for`);
  assert.equal(sessionOf(s), '', 'never a session before the code');
  return call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email, code: lastCode(email) } });
}
const ownerUser = () => ({ id: ownerId, email: 'alex@dulcy.io', name: 'Alex', role: 'owner' as const });

// ---------- B. portal.dulcy.io only ----------
test('client sign-up happens on portal.dulcy.io only: hq.dulcy.io/portal refuses it; HQ sign-up stays a staff request', { skip }, async () => {
  for (const o of [{ portal: true }, { referer: `https://${HQ_HOST}/portal` }, { referer: `https://${HQ_HOST}/hq/portal.html#/signup` }]) {
    const r = await signup('pat@twentywest.com', o);
    assert.equal(r.status, 403, JSON.stringify(o));
    assert.match(r.body.error, /^Create your account at portal\.test\.local/);
  }
  assert.equal(await row('pat@twentywest.com'), undefined, 'nothing filed');
  assert.equal((await signup('staff@dulcy.io', { referer: `https://${HQ_HOST}/#/login` })).status, 200);
  const staff = await row('staff@dulcy.io');
  assert.deepEqual([staff.role, staff.pending, staff.portal_signup], ['member', true, false], 'HQ sign-up is a staff request');
  assert.equal((await call('GET', '/hq/api/auth/config', { host: HQ_HOST })).body.portalUrl, `https://${PORTAL_HOST}/`);
});

// ---------- Round 2 (Alex 2026-11-30): sign-up with an existing login; the owner's own login on the portal ----------
test('portal sign-up with an email that already has ANY login stops before a code; a waiting sign-up gets a fresh code; a new email as before', { skip }, async () => {
  const exists = 'You already have an account. Sign in (or reset your password).';
  // The owner (Alex's HQ login): no code, the email comes back for the Sign in button.
  const own = await signup('alex@dulcy.io', { host: PORTAL_HOST });
  assert.deepEqual([own.status, own.body.clash, own.body.error, own.body.email], [409, 'exists', exists, 'alex@dulcy.io'], own.text);
  assert.equal(outbox.length, 0, 'no code');
  assert.equal((await row('alex@dulcy.io')).role, 'owner', 'the login is untouched');
  // A team member and an active client account: the same.
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  assert.deepEqual([(await signup('josh@dulcy.io', { host: PORTAL_HOST })).body.clash, outbox.length], ['exists', 0]);
  assert.equal((await portalSignup('pat@twentywest.com')).status, 200);
  outbox = [];
  const again = await signup('pat@twentywest.com', { host: PORTAL_HOST });
  assert.deepEqual([again.status, again.body.error, outbox.length, sessionOf(again)], [409, exists, 0, '']);
  // A sign-up still waiting for its code: a fresh code, as before.
  assert.equal((await signup('gina@twentywest.com', { host: PORTAL_HOST })).body.verify, true);
  const second = await signup('gina@twentywest.com', { host: PORTAL_HOST });
  assert.deepEqual([second.status, second.body.verify, second.body.clash], [200, true, undefined]);
  assert.equal(outbox.filter((o) => o.to === 'gina@twentywest.com').length, 2, 'a fresh code');
  // A new email: unchanged. HQ's own sign-up never says whether an email exists.
  assert.equal((await signup('new@unknown-co.com', { host: PORTAL_HOST })).body.verify, true);
  const hq = await signup('alex@dulcy.io', { referer: `https://${HQ_HOST}/#/login` });
  assert.deepEqual([hq.status, hq.body.clash], [200, undefined]);
});

test('the owner signs in on the portal and sees Dulcy\'s own account; "View as client" opens another client read only', { skip }, async () => {
  const r = await call('POST', '/hq/api/auth/login', { host: PORTAL_HOST, body: { email: 'alex@dulcy.io', password: PW } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.redirect, undefined, 'no redirect to HQ');
  const ck = sessionOf(r);
  assert.ok(ck, 'a session on the portal');
  const s = await call('GET', '/hq/api/portal/session', { host: PORTAL_HOST, cookie: ck });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.body.client.name, 'Dulcy');
  assert.equal(s.body.viewer.own, opaque(DU));
  assert.equal(s.body.viewer.readOnly, false);
  assert.deepEqual(s.body.viewer.clients.map((c: any) => c.name), ['Bolt Legal', 'Copy Cat Co', 'Dulcy', 'Twenty West Media'], 'active clients only');
  assert.ok(!/\brec[A-Za-z0-9]{14}\b/.test(s.text), 'no record IDs');
  // View as Twenty West: its data, read only.
  const tw = { 'x-portal-client': opaque(A1) };
  const h = await call('GET', '/hq/api/portal/session', { host: PORTAL_HOST, cookie: ck, headers: tw });
  assert.deepEqual([h.body.client.name, h.body.viewer.readOnly, h.body.viewer.current], ['Twenty West Media', true, opaque(A1)]);
  const pipe = await call('GET', '/hq/api/portal/pipeline', { host: PORTAL_HOST, cookie: ck, headers: tw });
  assert.ok(pipe.text.includes('Ann Prospect') && !pipe.text.includes('Bolt Legal private lead'));
  const w = await call('POST', '/hq/api/portal/notifications/dismiss', { host: PORTAL_HOST, cookie: ck, headers: tw, body: {} });
  assert.deepEqual([w.status, w.body.viewing], [403, true], 'writes refused while viewing another client');
  assert.equal((await call('POST', `/hq/api/portal/campaign/${opaque(rec('CampTW'))}/review`, { host: PORTAL_HOST, cookie: ck, headers: tw, body: { feedback: 'Approve Campaign' } })).status, 403);
  assert.equal(writes.length, 0, 'nothing written');
  // An inactive client or a made-up key: refused.
  assert.equal((await call('GET', '/hq/api/portal/session', { host: PORTAL_HOST, cookie: ck, headers: { 'x-portal-client': opaque(D1) } })).status, 404);
  // Its own account: writes go on as for a client; HQ's routes stay closed on the portal host.
  assert.equal((await call('POST', '/hq/api/portal/notifications/dismiss', { host: PORTAL_HOST, cookie: ck, body: {} })).status, 200);
  assert.equal((await call('POST', '/hq/api/portal/account', { host: PORTAL_HOST, cookie: ck, body: { name: 'X' } })).status, 403, 'name and password change in HQ');
  assert.equal((await call('GET', '/hq/api/clients', { host: PORTAL_HOST, cookie: ck })).status, 404);
});

test('a team member signing in on the portal goes to HQ; a client cannot view another client', { skip }, async () => {
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  const m = await call('POST', '/hq/api/auth/login', { host: PORTAL_HOST, body: { email: 'josh@dulcy.io', password: PW } });
  assert.deepEqual([m.status, m.body.redirect, sessionOf(m)], [200, `https://${HQ_HOST}/`, '']);
  // A member's HQ session on the portal routes: refused (the portal shows money).
  const josh = (await login('josh@dulcy.io', PW)).cookie;
  assert.equal((await call('GET', '/hq/api/portal/session', { cookie: josh })).status, 403);
  // A client: the header is ignored (its own client only), the picker is never in its answer.
  assert.equal((await portalSignup('pat@twentywest.com')).status, 200);
  const pat = (await login('pat@twentywest.com', CPW, PORTAL_HOST)).cookie;
  const s = await call('GET', '/hq/api/portal/session', { host: PORTAL_HOST, cookie: pat, headers: { 'x-portal-client': opaque(B1) } });
  assert.deepEqual([s.status, s.body.client.name, s.body.viewer], [200, 'Twenty West Media', undefined]);
  const b = await call('GET', '/hq/api/portal/pipeline', { host: PORTAL_HOST, cookie: pat, headers: { 'x-portal-client': opaque(B1) } });
  assert.ok(!b.text.includes('Bolt Legal private lead'));
});

// ---------- A. The account links itself ----------
test('a portal sign-up links itself: known contact, or the company domain of exactly one active client; signed in at once', { skip }, async () => {
  const pat = await portalSignup('pat@twentywest.com'); // Portal Users contact
  assert.equal(pat.status, 200, pat.text);
  assert.equal(pat.body.user.role, 'client');
  assert.ok(sessionOf(pat), 'a session at once');
  assert.equal((await call('GET', '/hq/api/portal/session', { cookie: sessionOf(pat), host: PORTAL_HOST })).body.client.name, 'Twenty West Media');
  assert.equal(await linkedTo('pat@twentywest.com'), A1);
  // The Onboarding form's email (a known contact, even on free mail) and the Billing Email.
  assert.equal((await portalSignup('founder@gmail.com')).body.user?.role, 'client');
  assert.equal(await linkedTo('founder@gmail.com'), A1);
  assert.equal((await portalSignup('billing@twentywest-books.com')).body.user?.role, 'client');
  assert.equal(await linkedTo('billing@twentywest-books.com'), A1);
  // Company domain (Onboarding website, www and path stripped) → that client, and added to Portal Users.
  writes = [];
  assert.equal((await portalSignup('new.person@twentywest.com')).body.user?.role, 'client');
  assert.equal(await linkedTo('new.person@twentywest.com'), A1);
  assert.equal((await portalSignup('kim@boltlegal.com')).body.user?.role, 'client');
  assert.equal(await linkedTo('kim@boltlegal.com'), B1, 'never the wrong client');
  assert.deepEqual(writes.map((w) => [w.op, w.table, w.fields[PU.email], w.fields[PU.client]]), [['create', T.portalUsers, 'new.person@twentywest.com', [A1]], ['create', T.portalUsers, 'kim@boltlegal.com', [B1]]]);
  assert.ok(!JSON.stringify(writes).includes(PASSWORD_FIELD), 'never a password field');
  const ev = (await db.query(`SELECT detail FROM hq_user_events WHERE action='auto-link' ORDER BY id`)).rows.map((r) => r.detail);
  assert.ok(ev.includes('client for Bolt Legal (company domain boltlegal.com)'), ev.join(' | '));
  assert.ok(ev.includes('client for Twenty West Media (known contact)'), ev.join(' | '));
});

test('never auto-linked: free mail, two clients, an inactive client, an unknown company; they wait and Alex gets one To-do item each (no push)', { skip }, async () => {
  const held = ['someone@gmail.com', 'founder2@outlook.com', 'two@hats.com', 'x@shared-group.com', 'y@deadclient.com', 'q@unknown-co.com'];
  for (const e of held) {
    const r = await portalSignup(e);
    assert.equal(r.status, 200, e);
    assert.equal(r.body.user, undefined, `${e}: not signed in`);
    assert.equal(sessionOf(r), '', e);
    assert.match(r.body.message, /waiting for your Dulcy team/);
    const u = await row(e);
    assert.deepEqual([u.role, u.pending, u.portal_signup, u.client_rec], ['member', true, true, null], `${e}: held`);
  }
  assert.deepEqual(await identifyClient(at as any, 'two@hats.com'), { client: null, why: 'ambiguous' });
  assert.deepEqual(await identifyClient(at as any, 'x@shared-group.com'), { client: null, why: 'ambiguous' });
  assert.deepEqual(await identifyClient(at as any, 'y@deadclient.com'), { client: null, why: 'inactive' });
  // dulcy.io and dulcymedia.com link to Dulcy's own client account (Alex 2026-11-30).
  assert.deepEqual(await identifyClient(at as any, 'z@dulcy.io'), { client: { id: DU, name: 'Dulcy' }, how: 'domain' });
  assert.deepEqual(await identifyClient(at as any, 'z@dulcymedia.com'), { client: { id: DU, name: 'Dulcy' }, how: 'domain' });
  assert.deepEqual(await identifyClient(at as any, 'someone@gmail.com'), { client: null, why: 'none' });
  // To-do: one item per held request, owner only; no push at all.
  const items = (await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:request:'));
  assert.equal(items.length, held.length);
  assert.ok(items.some((i) => i.title === 'Pat Smith from hats.com asked for a portal account — no match in Airtable Portal Users: check who they are'), items.map((i) => i.title).join('\n'));
  assert.ok(items.every((i) => i.action?.href === 'users'));
  assert.equal((await pushes()).length, 0, 'no phone push');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  const josh = { id: Number((await row('josh@dulcy.io')).id), email: 'josh@dulcy.io', name: 'Josh', role: 'member' as const };
  assert.equal((await loadNeeds(db, at as any, josh)).items.filter((i) => i.key.startsWith('portal:')).length, 0, 'members never');
  await call('POST', `/hq/api/users/${(await row('q@unknown-co.com')).id}/deny`, { cookie: owner, body: {} });
  assert.equal((await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:request:')).length, held.length - 1, 'handled = gone');
});

// ---------- 2. Waiting, not "do not match" ----------
test('a held request with the right password is told it is waiting; a wrong one learns nothing; once Airtable knows them, signing in links them', { skip }, async () => {
  await portalSignup('lee@newclient.com');
  const right = await login('lee@newclient.com', CPW, PORTAL_HOST);
  assert.equal(right.r.status, 403);
  assert.equal(right.r.body.error, PORTAL_WAITING);
  assert.equal(PORTAL_WAITING, "Your account is waiting for your Dulcy team to finish setting it up. You'll be told when it's ready.");
  assert.equal(right.cookie, '');
  const wrong = await login('lee@newclient.com', 'not the password at all', PORTAL_HOST);
  const unknown = await login('nobody@nowhere.com', 'not the password at all', PORTAL_HOST);
  assert.deepEqual([wrong.r.status, wrong.r.body], [unknown.r.status, unknown.r.body], 'a wrong password looks like an unknown email');
  assert.equal(wrong.r.status, 401);
  // The new client's onboarding lands in Airtable: the next sign-in links them by domain.
  tables[T.onboarding][rec('OnbNew')] = { [ONB_CLIENT]: [C1], [ONB.website]: 'https://newclient.com' };
  _resetAutoLinkCache();
  const again = await login('lee@newclient.com', CPW, PORTAL_HOST);
  assert.equal(again.r.status, 200, again.r.text);
  assert.equal(await linkedTo('lee@newclient.com'), C1);
});

// ---------- 1 (coordinator). Email proven by a code before any auto-link ----------
test('the sign-up code: one plain email through Close on the fixed lead; nothing links before the right code; wrong, expired and used codes fail', { skip }, async () => {
  const s = await signup('pat@twentywest.com', { host: PORTAL_HOST });
  assert.deepEqual([s.status, s.body.verify, sessionOf(s)], [200, true, '']);
  assert.equal(outbox.length, 1);
  assert.deepEqual({ ...outbox[0], text: '' }, { to: 'pat@twentywest.com', subject: `Your Dulcy portal code: ${lastCode('pat@twentywest.com')}`, text: '', lead: 'lead_PortalCodes', sender: 'Dulcy <scale@dulcy.io>', status: 'outbox' });
  assert.match(outbox[0].text, /^Your Dulcy portal code is \d{6}\./);
  // A known contact, but not linked until the code: the password alone asks for the code.
  assert.equal(await linkedTo('pat@twentywest.com'), null);
  const early = await login('pat@twentywest.com', CPW, PORTAL_HOST);
  assert.deepEqual([early.r.status, early.r.body.verify, early.cookie], [403, true, '']);
  // An unknown email gets the same sign-up answer (and a code only goes to a new request).
  assert.deepEqual((await signup('stranger@unknown-co.com', { host: PORTAL_HOST })).body, s.body);
  // Wrong code: refused, counted; the right one still works after it.
  const code = lastCode('pat@twentywest.com');
  const wrong = code === '000000' ? '111111' : '000000';
  const w = await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code: wrong } });
  assert.deepEqual([w.status, w.body.error], [400, 'That code is not right. Check the email, or send a new code.']);
  assert.equal((await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code: 'abc' } })).status, 400);
  const ok = await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.user.role, 'client');
  assert.ok(sessionOf(ok));
  assert.equal(await linkedTo('pat@twentywest.com'), A1);
  assert.equal((await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code } })).status, 400, 'a code works once');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hq_portal_codes WHERE code_hash LIKE $1`, [`%${code}%`])).rows[0].n, 0, 'only a hash is kept');
  // Expired: 10 minutes.
  await signup('kim@boltlegal.com', { host: PORTAL_HOST });
  await db.query(`UPDATE hq_portal_codes SET expires_at = now() - interval '1 second'`);
  const ex = await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'kim@boltlegal.com', code: lastCode('kim@boltlegal.com') } });
  assert.deepEqual([ex.status, ex.body.error], [400, 'That code has expired or was used. Send a new code.']);
  assert.equal(await linkedTo('kim@boltlegal.com'), null);
  // Resend: a new code (the old one stops), at most 4 codes an hour (the first + 3 resends).
  for (let i = 0; i < 5; i++) await call('POST', '/hq/api/auth/verify-resend', { host: PORTAL_HOST, body: { email: 'kim@boltlegal.com' } });
  assert.equal(outbox.filter((o) => o.to === 'kim@boltlegal.com').length, 4, 'first + 3 resends');
  assert.equal((await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'kim@boltlegal.com', code: lastCode('kim@boltlegal.com') } })).body.user?.role, 'client');
  assert.equal(await linkedTo('kim@boltlegal.com'), B1);
});

test('SMTP set up (2026-11-30): the code goes by SMTP, not Close; the right code links; an SMTP failure holds the sign-up and logs no password', { skip }, async () => {
  const PASS = 'smtp-secret-pass-77';
  const smtpOut: { from: string; to: string; subject: string; text: string }[] = [];
  let smtpDown = false;
  const smtpSend = async (m: { from: string; to: string; subject: string; text: string }) => {
    if (smtpDown) throw Object.assign(new Error(`Invalid login: 535 Username and Password not accepted (${PASS})`), { code: 'EAUTH' });
    smtpOut.push(m);
  };
  const smtpServer = createServer(db, cfg({ smtpUser: 'scale@dulcy.io', smtpPass: PASS, portalCodeSender: 'Dulcy <scale@dulcy.io>' }), { at: at as any, webDir, fetchImpl: fakeClose as any, smtpSend });
  await new Promise<void>((r) => smtpServer.listen(0, '127.0.0.1', () => r()));
  const sp = (smtpServer.address() as AddressInfo).port;
  const errs: string[] = [];
  const realErr = console.error;
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')); };
  try {
    const s = await call('POST', '/hq/api/auth/signup', { host: PORTAL_HOST, port: sp, body: { name: 'Pat Smith', email: 'pat@twentywest.com', password: CPW, password2: CPW } });
    assert.deepEqual([s.status, s.body.verify], [200, true], s.text);
    assert.equal(outbox.length, 0, 'nothing through Close');
    assert.equal(smtpOut.length, 1);
    assert.deepEqual([smtpOut[0].from, smtpOut[0].to], ['Dulcy <scale@dulcy.io>', 'pat@twentywest.com']);
    const code = /(\d{6})/.exec(smtpOut[0].subject)![1];
    assert.match(smtpOut[0].text, new RegExp(`^Your Dulcy portal code is ${code}\\.`));
    const ok = await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, port: sp, body: { email: 'pat@twentywest.com', code } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(await linkedTo('pat@twentywest.com'), A1);
    // SMTP refuses: held for Alex (never auto-linked), logged with the reason and without the password.
    smtpDown = true;
    const s2 = await call('POST', '/hq/api/auth/signup', { host: PORTAL_HOST, port: sp, body: { name: 'Pat Smith', email: 'kim@boltlegal.com', password: CPW, password2: CPW } });
    assert.deepEqual([s2.status, s2.body], [200, s.body], 'the same answer (no hint that the send failed)');
    assert.equal(await linkedTo('kim@boltlegal.com'), null);
    assert.equal(outbox.length, 0, 'no silent fall back to Close');
    const items = (await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:request:'));
    assert.deepEqual(items.map((i) => i.title), ['Pat Smith from boltlegal.com asked for a portal account — link to Bolt Legal']);
    const log = errs.join('\n');
    assert.match(log, /portal code email not sent.*"via":"smtp".*EAUTH: Invalid login: 535/);
    assert.ok(!log.includes(PASS), 'the password is never logged');
  } finally { console.error = realErr; smtpServer.close(); }
});

test('5 wrong tries end a code; too many wrong codes from one address are refused for 15 minutes', { skip }, async () => {
  await signup('lee@twentywest.com', { host: PORTAL_HOST });
  const code = lastCode('lee@twentywest.com');
  const bad = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'lee@twentywest.com', code: bad } })).status, 400);
  const late = await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'lee@twentywest.com', code } });
  assert.equal(late.status, 400, 'the right code no longer works after 5 wrong ones');
  assert.equal(await linkedTo('lee@twentywest.com'), null);
  for (let i = 0; i < 6; i++) await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'lee@twentywest.com', code: bad } });
  assert.equal((await call('POST', '/hq/api/auth/verify', { host: PORTAL_HOST, body: { email: 'lee@twentywest.com', code: bad } })).status, 429);
});

test('no Close (or a send that fails): never auto-linked; held with one To-do item for Alex; forgot password goes to Alex', { skip }, async () => {
  // A server without CLOSE_PORTAL_LEAD_ID: no codes at all.
  const off = createServer(db, cfg({ portalCodeLeadId: '' }), { at: at as any, webDir, fetchImpl: fakeClose as any });
  await new Promise<void>((r) => off.listen(0, '127.0.0.1', () => r()));
  const offPort = (off.address() as AddressInfo).port;
  try {
    const s = await call('POST', '/hq/api/auth/signup', { host: PORTAL_HOST, port: offPort, body: { name: 'Pat Smith', email: 'pat@twentywest.com', password: CPW, password2: CPW } });
    assert.equal(s.status, 200);
    assert.equal(s.body.verify, undefined);
    assert.match(s.body.message, /waiting for your Dulcy team/);
    assert.equal(outbox.length, 0);
    assert.equal(await linkedTo('pat@twentywest.com'), null, 'a known contact, but unproven: never auto-linked');
    assert.equal((await call('POST', '/hq/api/auth/login', { host: PORTAL_HOST, port: offPort, body: { email: 'pat@twentywest.com', password: CPW } })).body.error, PORTAL_WAITING);
  } finally { off.close(); }
  // Close refuses the send: held too, and Alex sees it.
  closeDown = true;
  const s2 = await signup('kim@boltlegal.com', { host: PORTAL_HOST });
  assert.equal(s2.status, 200);
  assert.equal(await linkedTo('kim@boltlegal.com'), null);
  const items = (await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:request:'));
  assert.deepEqual(items.map((i) => i.title).sort(), ['Pat Smith from boltlegal.com asked for a portal account — link to Bolt Legal', 'Pat Smith from twentywest.com asked for a portal account — link to Twenty West Media']);
  // A sign-up still waiting for its code is not on Alex's list.
  closeDown = false;
  await signup('new@twentywest.com', { host: PORTAL_HOST });
  assert.equal((await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:request:')).length, 2);
});

// ---------- Forgot password by code; a manual link still syncs Portal Users ----------
test('forgot password: a code by email, then a new password and signed in (no To-do); without Close it goes to Alex; a manual link adds them to Portal Users', { skip }, async () => {
  await portalSignup('pat@twentywest.com');
  outbox = [];
  const f = await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com' } });
  assert.deepEqual([f.status, f.body.code], [200, true]);
  assert.deepEqual((await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'ghost@nowhere.com' } })).body, f.body, 'the same answer for every email');
  assert.deepEqual(outbox.map((o) => o.to), ['pat@twentywest.com'], 'a code only to a real login');
  assert.match(outbox[0].text, /set a new password/);
  const NEW = 'a brand new password 9';
  const bad = await call('POST', '/hq/api/auth/reset', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code: '999999' === lastCode('pat@twentywest.com') ? '888888' : '999999', password: NEW, password2: NEW } });
  assert.equal(bad.status, 400);
  const r = await call('POST', '/hq/api/auth/reset', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com', code: lastCode('pat@twentywest.com'), password: NEW, password2: NEW } });
  assert.equal(r.status, 200, r.text);
  assert.ok(sessionOf(r));
  assert.equal((await login('pat@twentywest.com', NEW, PORTAL_HOST)).r.status, 200);
  assert.equal((await login('pat@twentywest.com', CPW, PORTAL_HOST)).r.status, 401, 'the old password is gone');
  assert.equal((await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:reset:')).length, 0, 'no To-do: the client did it');
  // Close refuses the send: the ask goes to Alex.
  closeDown = true;
  const f2 = await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'pat@twentywest.com' } });
  assert.equal(f2.body.code, undefined);
  assert.deepEqual((await loadNeeds(db, at as any, ownerUser())).items.filter((i) => i.key.startsWith('portal:reset:')).map((i) => i.title), ['Pat Smith (Twenty West Media) asked for a new portal password — send a link']);
  assert.equal((await pushes()).length, 0);
  closeDown = false;
  // A held request (verified, no match) linked by hand → a Portal Users row (name, email, client only).
  await portalSignup('q@unknown-co.com');
  writes = [];
  const l = await call('POST', `/hq/api/users/${(await row('q@unknown-co.com')).id}/link`, { cookie: owner, body: { clientRec: A2 } });
  assert.equal(l.status, 200, l.text);
  assert.equal(l.body.portalUsers, 'created');
  assert.deepEqual(writes, [{ op: 'create', table: T.portalUsers, id: writes[0].id, fields: { [PU.name]: 'Pat Smith', [PU.email]: 'q@unknown-co.com', [PU.client]: [A1] } }]);
  // In Portal Users for another client → this client is added, the old link kept.
  await db.query(`INSERT INTO hq_users (email, name, role, password_hash, disabled, pending, portal_signup) VALUES ('mo@boltlegal.com','Mo','member',NULL,true,true,true)`);
  writes = [];
  const l2 = await call('POST', `/hq/api/users/${(await row('mo@boltlegal.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
  assert.equal(l2.body.portalUsers, 'updated');
  assert.deepEqual(writes, [{ op: 'update', table: T.portalUsers, id: rec('PuMo'), fields: { [PU.client]: [B1, A1] } }]);
  // "Add client login" adds them too; an Airtable failure never undoes a link and says so.
  assert.equal((await call('POST', '/hq/api/users', { cookie: owner, body: { name: 'Kai', email: 'kai@x-co.com', role: 'client', clientRec: B1, password: CPW } })).body.portalUsers, 'created');
  const create = at.create; at.create = async () => { throw new Error('Airtable down'); };
  try {
    await portalSignup('r@unknown-co.com');
    const l3 = await call('POST', `/hq/api/users/${(await row('r@unknown-co.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
    assert.deepEqual([l3.status, l3.body.portalUsers, (await row('r@unknown-co.com')).role], [200, 'failed', 'client']);
  } finally { at.create = create; }
});

// ---------- 2 (coordinator). Access & logins: a proven email only; every view logged ----------
test('Access & logins: only a login whose email is proven sees it; every view (and refusal) is logged', { skip }, async () => {
  const ok = sessionOf(await portalSignup('pat@twentywest.com'));
  const a = await call('GET', '/hq/api/portal/access', { cookie: ok, host: PORTAL_HOST });
  assert.equal(a.status, 200, a.text);
  assert.match(a.text, /Your EmailBison login/);
  // Linked by hand without a proven email (no code service at sign-up): no logins.
  await db.query(`INSERT INTO hq_users (email, name, role, password_hash, disabled, pending, portal_signup) VALUES ('ann@unknown-co.com','Ann','member',$1,true,true,true)`, [(await db.query(`SELECT password_hash FROM hq_users WHERE email='pat@twentywest.com'`)).rows[0].password_hash]);
  await call('POST', `/hq/api/users/${(await row('ann@unknown-co.com')).id}/link`, { cookie: owner, body: { clientRec: A1 } });
  const ann = (await login('ann@unknown-co.com', CPW, PORTAL_HOST)).cookie;
  assert.ok(ann);
  const no = await call('GET', '/hq/api/portal/access', { cookie: ann, host: PORTAL_HOST });
  assert.equal(no.status, 403);
  assert.ok(!no.text.includes('EmailBison login'));
  assert.equal((await call('GET', '/hq/api/portal/home', { cookie: ann, host: PORTAL_HOST })).status, 200, 'the rest of the portal works');
  // A code (forgot password) proves the email; then the logins show.
  await call('POST', '/hq/api/auth/forgot', { host: PORTAL_HOST, body: { email: 'ann@unknown-co.com' } });
  const NEW = 'another new password 7';
  const r = await call('POST', '/hq/api/auth/reset', { host: PORTAL_HOST, body: { email: 'ann@unknown-co.com', code: lastCode('ann@unknown-co.com'), password: NEW, password2: NEW } });
  assert.equal((await call('GET', '/hq/api/portal/access', { cookie: sessionOf(r), host: PORTAL_HOST })).status, 200);
  const views = (await db.query(`SELECT user_email, client_rec, what FROM hq_portal_views ORDER BY id`)).rows;
  assert.deepEqual(views, [
    { user_email: 'pat@twentywest.com', client_rec: A1, what: 'access' },
    { user_email: 'ann@unknown-co.com', client_rec: A1, what: 'access refused: email not verified' },
    { user_email: 'ann@unknown-co.com', client_rec: A1, what: 'access' },
  ]);
});

// ---------- C. No internal data in any portal answer ----------
test('no portal answer carries internal data: API keys, webhook secrets, sending passwords, money, notes, drafts or another client\'s rows', { skip }, async () => {
  const cookie = sessionOf(await portalSignup('pat@twentywest.com'));
  assert.ok(cookie);
  const words = ['me', 'overview', 'leads', 'meetings', 'session', 'home', 'email', 'linkedin', 'ai-caller', 'campaigns', 'calendar', 'pipeline', 'feedback', 'tasks', 'documents', 'our-meetings', 'billing', 'notifications', 'access', 'onboarding', 'pathway'];
  const bodies: string[] = [];
  for (const w of words) { const r = await call('GET', `/hq/api/portal/${w}`, { cookie, host: PORTAL_HOST }); assert.ok(r.status < 500, `${w}: ${r.status} ${r.text}`); bodies.push(r.text); }
  const camps = (JSON.parse(bodies[words.indexOf('campaigns')]).campaigns ?? []) as { key: string }[];
  assert.ok(camps.length >= 1);
  for (const c of camps) bodies.push((await call('GET', `/hq/api/portal/campaign/${c.key}`, { cookie, host: PORTAL_HOST })).text);
  const all = bodies.join('\n');
  for (const s of SECRETS) assert.ok(!all.includes(s), `leaked: ${s}`);
  assert.ok(!/rec[A-Za-z0-9]{14}/.test(all), 'no Airtable record IDs');
  const keys = new Set<string>();
  const walk = (x: unknown) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { keys.add(k); walk(v); } };
  for (const b of bodies) { try { walk(JSON.parse(b)); } catch { /* not JSON */ } }
  const bad = [...keys].filter((k) => /api.?key|secret|token|passw|webhook|fee(?!dback)|margin|profit|cost|xero|internal|draft/i.test(k));
  assert.deepEqual(bad, [], `secret-like keys: ${bad.join(', ')}`);
  assert.ok(all.includes('Twenty West Media') && all.includes('TW Dentists'), 'the scan read real answers');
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


test('client booking links: "Talk with Alexander" and "Sales Training with Alexander"; never the prospect call (round 2)', () => {
  const env = (x: Record<string, string> = {}) => loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', ...x } as NodeJS.ProcessEnv);
  assert.equal(cfg().portalMeetingUrl, DEFAULT_PORTAL_MEETING_URL);
  assert.equal(DEFAULT_PORTAL_MEETING_URL, 'https://calendly.com/dulcymedia/talk-with-dulcy');
  assert.equal(env().portalTrainingUrl, 'https://calendly.com/dulcymedia/sales-training-with-alexander');
  assert.equal(env({ PORTAL_MEETING_URL: 'https://calendly.com/dulcy/client-call' }).portalMeetingUrl, 'https://calendly.com/dulcy/client-call');
  assert.equal(env({ PORTAL_TRAINING_URL: 'https://calendly.com/dulcy/training' }).portalTrainingUrl, 'https://calendly.com/dulcy/training');
  assert.equal(env({ PORTAL_MEETING_URL: 'javascript:alert(1)' }).portalMeetingUrl, DEFAULT_PORTAL_MEETING_URL);
  // The prospect sales call (round 1's default by mistake) is refused for clients, even from the env.
  assert.equal(env({ PORTAL_MEETING_URL: 'https://calendly.com/dulcymedia/outreach-consultation' }).portalMeetingUrl, DEFAULT_PORTAL_MEETING_URL);
  assert.equal(env({ PORTAL_TRAINING_URL: 'https://calendly.com/dulcymedia/outreach-consultation?x=1' }).portalTrainingUrl, 'https://calendly.com/dulcymedia/sales-training-with-alexander');
});

test('the To-do line for each kind of ask; website domains', () => {
  assert.equal(portalAskText({ kind: 'request', name: 'Pat', email: 'pat@acme.com', client: 'Acme' }), 'Pat from acme.com asked for a portal account — link to Acme');
  assert.equal(portalAskText({ kind: 'reset', name: 'Pat', email: 'pat@acme.com', client: 'Acme' }), 'Pat (Acme) asked for a new portal password — send a link');
  assert.equal(siteDomain('https://www.Acme.com/about?x=1'), 'acme.com');
  assert.equal(siteDomain('acme.co.uk'), 'acme.co.uk');
  assert.equal(siteDomain('not a site'), '');
});

// ---------- G. Lead stage by hand ----------
test('a client moves its own lead to another stage (the Emails "Pipeline Stage" field); never another client\'s lead, never a made-up stage', { skip }, async () => {
  const cookie = sessionOf(await portalSignup('pat@twentywest.com'));
  const mine = opaque(rec('EmTW')), theirs = opaque(rec('EmBolt'));
  const lead = await call('GET', `/hq/api/portal/lead/${mine}`, { cookie, host: PORTAL_HOST });
  assert.equal(lead.status, 200, lead.text);
  assert.ok(lead.body.choices.stage.includes('Lost'));
  writes = [];
  assert.equal((await call('POST', `/hq/api/portal/lead/${mine}/stage`, { cookie, host: PORTAL_HOST, body: { stage: 'Lost' } })).status, 200);
  assert.deepEqual(writes, [{ op: 'update', table: EMAILS, id: rec('EmTW'), fields: { [EF.stage]: 'Lost' } }]);
  assert.equal((await call('POST', `/hq/api/portal/lead/${mine}/stage`, { cookie, host: PORTAL_HOST, body: { stage: 'Won big' } })).status, 400);
  assert.equal((await call('POST', `/hq/api/portal/lead/${theirs}/stage`, { cookie, host: PORTAL_HOST, body: { stage: 'Lost' } })).status, 404);
  assert.equal(writes.length, 1);
});

// ---------- E. Documents from the client ----------
function rawPost(p: string, bytes: Buffer, cookie: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { host: PORTAL_HOST, origin: `https://${PORTAL_HOST}`, cookie, 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers }); });
    });
    req.on('error', reject); req.end(bytes);
  });
}
test('documents from the client: upload (sniffed, 20 MB), listed for that client only, on HQ\'s client page, and read by the agents', { skip }, async () => {
  const pat = sessionOf(await portalSignup('pat@twentywest.com'));
  const kim = sessionOf(await portalSignup('kim@boltlegal.com'));
  const up = await rawPost('/hq/api/portal/files?name=Our%20best%20customers.txt', Buffer.from('Our best customers are family dentists in Ohio with 3+ chairs.'), pat);
  assert.equal(up.status, 200, up.text);
  assert.equal(up.body.doc.name, 'Our best customers.txt');
  assert.equal((await rawPost('/hq/api/portal/files?name=deck.pdf', Buffer.from('not really a pdf'), pat)).status, 415, 'content must match the name');
  assert.equal((await rawPost('/hq/api/portal/files?name=big.txt', Buffer.alloc(20 * 1024 * 1024 + 1, 97), pat)).status, 413);
  // Listed and downloadable for Twenty West only.
  const list = await call('GET', '/hq/api/portal/files', { cookie: pat, host: PORTAL_HOST });
  assert.deepEqual(list.body.docs.map((d: any) => d.name), ['Our best customers.txt']);
  const key = list.body.docs[0].key;
  const dl = await call('GET', `/hq/api/portal/file/${key}`, { cookie: pat, host: PORTAL_HOST });
  assert.equal(dl.status, 200);
  assert.match(dl.text, /family dentists in Ohio/);
  assert.match(String(dl.headers['content-disposition']), /^attachment;/);
  assert.equal((await call('GET', '/hq/api/portal/files', { cookie: kim, host: PORTAL_HOST })).body.docs.length, 0, 'another client sees none');
  assert.equal((await call('GET', `/hq/api/portal/file/${key}`, { cookie: kim, host: PORTAL_HOST })).status, 404, 'and cannot download it');
  // HQ: the client's page (any record of the client), owner and members; never a client login.
  const hq = await call('GET', `/hq/api/clients/${A2}/client-docs`, { cookie: owner });
  assert.deepEqual(hq.body.docs.map((d: any) => [d.name, d.by]), [['Our best customers.txt', 'Pat Smith']]);
  assert.equal((await call('GET', `/hq/api/clients/${A1}/client-docs/${key}`, { cookie: owner })).status, 200);
  assert.equal((await call('GET', `/hq/api/clients/${B1}/client-docs/${key}`, { cookie: owner })).status, 404, 'only under its own client');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  assert.equal((await call('GET', `/hq/api/clients/${A1}/client-docs`, { cookie: (await login('josh@dulcy.io', PW)).cookie })).status, 200);
  assert.equal((await call('GET', `/hq/api/clients/${A1}/client-docs`, { cookie: pat })).status, 403);
  // The agents (Atlas's plan, Scribe's copy) read it as client facts, from any record of the client.
  const forAgents = await clientDocsFor(db, cfg(), at as any, A2);
  assert.match(forAgents, /^## Our best customers\.txt \(from the client, \d{4}-\d\d-\d\d\)\nOur best customers are family dentists in Ohio/);
  // 2026-11-30: the client's Documents table rows (the old portal's files) are client facts too; never another client's uploads.
  const forB = await clientDocsFor(db, cfg(), at as any, B1);
  assert.equal(forB, '## BOLT-DOC (client document)\n');
  assert.doesNotMatch(forB, /best customers|INTERNAL NOTE tw/);
});
