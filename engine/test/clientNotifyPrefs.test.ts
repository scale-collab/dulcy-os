// Client notification settings (Alex 2026-11-30): per client, all on by default; the portal list hides what the
// client switched off; HQ shows the same settings (owner changes, members read); n8n asks GET /hooks/client-prefs/<rec>
// with the n8n hook secret. A fake Airtable (every field back, formulas ignored) and the real server.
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
import { _resetClientsCache } from '../src/hq/clients.js';
import { _resetInboxCache, WORKSPACES } from '../src/hq/inbox.js';
import { _resetPortalCache } from '../src/hq/portal.js';
import { _resetPortalUsersCache } from '../src/hq/portalAccounts.js';
import { NOTE, T } from '../src/hq/portalFields.js';
import { CLIENT_API_ALLOW, portalHostMayCall } from '../src/hq/server.js';
import { DEFAULT_PREFS, noteKeyOf, normalizePrefs, parsePrefsChange } from '../src/hq/clientNotifyPrefs.js';
import { _resetHookLookups } from '../src/instant/secrets.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const CPW = 'client portal password 1';
const N8N = 'n8n-hook-secret-for-tests-0123456789abcdef';
const FIELD = 'Client Notification Prefs';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;

const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A1 = rec('NotifyTW'), A2 = rec('NotifyTWInt'), B1 = rec('NotifyBolt');
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

let tables: Record<string, Record<string, Record<string, unknown>>>;
let updates: { table: string; id: string; fields: Record<string, unknown> }[];
/** When false, Airtable answers as if the Workspace IDs field does not exist (422 UNKNOWN_FIELD_NAME). */
let fieldExists = true;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f }, createdTime: '2026-11-25T10:00:00.000Z' })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create(table: string, fields: Record<string, unknown>) { const id = rec(`New${Object.keys(tables[table] ?? {}).length}`); (tables[table] ??= {})[id] = { ...fields }; return id; },
  async update(table: string, id: string, fields: Record<string, unknown>) {
    if (table === WORKSPACES && FIELD in fields && !fieldExists) throw new Error(`Airtable refused the request: HTTP 422 {"error":{"type":"UNKNOWN_FIELD_NAME","message":"Unknown field name: \\"${FIELD}\\""}}`);
    updates.push({ table, id, fields }); tables[table][id] = { ...tables[table][id], ...fields };
  },
};

function seed() {
  tables = {
    [WORKSPACES]: {
      [A1]: { Name: 'Twenty West Media', Status: 'Active', 'Client Type': 'Paying', ID: '11' },
      [A2]: { Name: 'Twenty West Media (Internal)', Status: 'Inactive', 'Client Type': 'Internal', ID: '12', Client: [A1] },
      [B1]: { Name: 'Bolt Legal', Status: 'Active', 'Client Type': 'Paying', ID: '21' },
    },
    [T.notifications]: {
      [rec('NtLead')]: { [NOTE.title]: 'New Interested Lead - Ann', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: ago(1) },
      [rec('NtMeet')]: { [NOTE.title]: 'Meeting booked with Bo', [NOTE.client]: [A1], [NOTE.type]: 'Booked Meeting', [NOTE.created]: ago(2) },
      [rec('NtFeedback')]: { [NOTE.title]: 'Feedback Form Reminder', [NOTE.client]: [A2], [NOTE.type]: 'Call Feedback', [NOTE.created]: ago(3) },
      [rec('NtCampRev')]: { [NOTE.title]: 'New campaign ready for your review', [NOTE.client]: [A1], [NOTE.type]: 'Campaign', [NOTE.created]: ago(4) },
      [rec('NtCampLive')]: { [NOTE.title]: 'Your campaign is live', [NOTE.client]: [A1], [NOTE.type]: 'Campaign', [NOTE.created]: ago(5) },
      [rec('NtSystem')]: { [NOTE.title]: 'Investment Failed', [NOTE.client]: [A1], [NOTE.type]: 'System', [NOTE.created]: ago(6) },
      [rec('NtBolt')]: { [NOTE.title]: 'New Interested Lead - Bea', [NOTE.client]: [B1], [NOTE.type]: 'Lead', [NOTE.created]: ago(1) },
    },
  };
}

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', PORTAL_HOST: 'portal.test.local', HOOK_SECRET_N8N: N8N } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}

interface Res { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string; host?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = opts.host ?? `127.0.0.1:${port}`;
    const data = opts.body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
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
async function login(email: string, password: string) { const r = await call('POST', '/hq/api/auth/login', { body: { email, password } }); return sessionOf(r); }
let owner = '';
async function clientCookie(email: string, clientRec: string) {
  const r = await call('POST', '/hq/api/users', { cookie: owner, body: { name: email.split('@')[0], email, role: 'client', clientRec, password: CPW } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return login(email, CPW);
}
const onOf = (b: any) => Object.fromEntries(b.types.map((t: any) => [t.key, t.on]));
const titles = (b: any) => b.items.map((x: any) => x.title);
const hook = (p: string, secret?: string) => call('GET', p, { headers: secret ? { 'x-hook-secret': secret } : {} });

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqnotify-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>HQ</title>');
  fs.writeFileSync(path.join(webDir, 'portal.html'), '<!doctype html><title>Portal</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, cfg(), { at: at as any, webDir });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  seed(); updates = []; fieldExists = true; _resetPortalCache(); _resetClientsCache(); _resetInboxCache(); _resetPortalUsersCache(); _resetHookLookups();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_portal_writes, client_notify_prefs RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  owner = await login('alex@dulcy.io', PW);
});

// ---------- pure ----------
test('types: all on by default; Airtable Types map to the five settings; System and unknown types are never hidden', () => {
  assert.deepEqual(DEFAULT_PREFS, { interested: true, meetings: true, campaignReview: true, campaignStatus: true, summary: true, tasks: true, documents: true, weeklyReport: true });
  assert.deepEqual(normalizePrefs({ interested: false, meetings: 'no', extra: false }), { ...DEFAULT_PREFS, interested: false });
  assert.equal(noteKeyOf('Lead'), 'interested');
  assert.equal(noteKeyOf('Booked Meeting'), 'meetings');
  assert.equal(noteKeyOf('Call Feedback'), 'meetings');
  assert.equal(noteKeyOf('Campaign', 'New campaign ready for your review'), 'campaignReview');
  assert.equal(noteKeyOf('Campaign Review'), 'campaignReview');
  assert.equal(noteKeyOf('Campaign', 'Your campaign is live'), 'campaignStatus');
  assert.equal(noteKeyOf('summary'), 'summary');
  assert.equal(noteKeyOf('System'), null);
  assert.equal(noteKeyOf('Task'), 'tasks');
  assert.equal(noteKeyOf('Document'), 'documents');
  assert.equal(noteKeyOf('Weekly Report'), 'weeklyReport');
  assert.deepEqual(parsePrefsChange({ prefs: { meetings: false } }), { change: { meetings: false } });
  assert.ok(parsePrefsChange({ prefs: { meetings: 'off' } }).error);
  assert.ok(parsePrefsChange({ prefs: { fee: false } }).error);
  assert.ok(parsePrefsChange({}).error);
  assert.ok(CLIENT_API_ALLOW.some((re) => re.test('/hq/api/portal/notify-prefs')));
  assert.ok(portalHostMayCall('/hq/api/portal/notify-prefs'));
});

// ---------- portal ----------
test('portal: all on by default; a change is saved per client, every login of that client sees it, other clients are untouched', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const gina = await clientCookie('gina@twentywest.com', A2);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  let r = await call('GET', '/hq/api/portal/notify-prefs', { cookie: pat });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(onOf(r.body), DEFAULT_PREFS);
  assert.equal(r.body.saved, false);
  assert.equal(r.body.types.length, 8);
  assert.ok(!/\brec[A-Za-z0-9]{14}\b/.test(r.text), 'no Airtable record ID');
  // "Some only want booked meetings": everything else off.
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: false, campaignReview: false, campaignStatus: false, summary: false } } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(onOf(r.body), { ...DEFAULT_PREFS, interested: false, campaignReview: false, campaignStatus: false, summary: false });
  assert.equal(r.body.airtable, undefined, 'the client is not shown internal sync details');
  // The other login of the same client (its Internal record) sees the same; Bolt still has all on.
  assert.deepEqual(onOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: gina })).body), { ...DEFAULT_PREFS, interested: false, campaignReview: false, campaignStatus: false, summary: false });
  assert.deepEqual(onOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: ben })).body), DEFAULT_PREFS);
  // One row for the client, keyed by its main record, holding both records.
  const rows = (await db.query(`SELECT client_rec, recs, airtable_state FROM client_notify_prefs`)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].client_rec, A1);
  assert.deepEqual([...rows[0].recs].sort(), [A1, A2].sort());
  assert.equal(rows[0].airtable_state, 'saved');
  // Copied to Airtable as JSON on both Workspace IDs records of the client, never on Bolt's.
  const written = updates.filter((u) => u.table === WORKSPACES);
  assert.deepEqual(written.map((u) => u.id).sort(), [A1, A2].sort());
  const json = JSON.parse(String(tables[WORKSPACES][A2][FIELD]));
  assert.equal(json.meetings, true); assert.equal(json.interested, false); assert.ok(json.updatedAt);
  assert.equal(tables[WORKSPACES][B1][FIELD], undefined);
  // Logged without values.
  const log = (await db.query(`SELECT action, fields FROM hq_portal_writes`)).rows;
  assert.deepEqual(log.map((x) => x.action), ['notify_prefs']);
  // Bad input is refused and changes nothing.
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: ben, body: { prefs: { meetings: 'off' } } });
  assert.equal(r.status, 400);
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: ben, body: { prefs: { client: false } } });
  assert.equal(r.status, 400);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM client_notify_prefs`)).rows[0].n), 1);
});

test('portal: the notification list and its "N new" badge hide the types the client switched off (System always shows)', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  let r = await call('GET', '/hq/api/portal/notifications', { cookie: pat });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.items.length, 6, 'all on: everything of this client');
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: false, campaignStatus: false } } });
  r = await call('GET', '/hq/api/portal/notifications', { cookie: pat });
  assert.deepEqual(titles(r.body).sort(), ['Feedback Form Reminder', 'Investment Failed', 'Meeting booked with Bo', 'New campaign ready for your review'].sort());
  const s = await call('GET', '/hq/api/portal/session', { cookie: pat });
  assert.equal(s.body.badges.unread, 4);
  const h = await call('GET', '/hq/api/portal/home', { cookie: pat });
  assert.equal(h.body.todo.unread, 4);
  // "Only booked meetings": the meeting and its feedback reminder, plus System.
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { campaignReview: false } } });
  assert.deepEqual(titles((await call('GET', '/hq/api/portal/notifications', { cookie: pat })).body).sort(), ['Feedback Form Reminder', 'Investment Failed', 'Meeting booked with Bo']);
  // Bolt is not affected.
  assert.deepEqual(titles((await call('GET', '/hq/api/portal/notifications', { cookie: ben })).body), ['New Interested Lead - Bea']);
});

test('the Airtable field missing: the setting is still saved (Postgres), HQ says which field to create', { skip }, async () => {
  fieldExists = false;
  const pat = await clientCookie('pat@twentywest.com', A1);
  const r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { summary: false } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(onOf(r.body).summary, false);
  const h = await call('GET', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner });
  assert.equal(h.body.airtable, `field "${FIELD}" is missing on Workspace IDs`);
  assert.equal(h.body.field, FIELD);
});

// ---------- HQ ----------
test('HQ client page: owner and members read the same settings; only the owner changes them; clients cannot call it', { skip }, async () => {
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  const josh = await login('josh@dulcy.io', PW);
  const pat = await clientCookie('pat@twentywest.com', A1);
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: false } } });
  // Any record of the client finds its settings (here the Internal one).
  let r = await call('GET', `/hq/api/clients/${A2}/notify-prefs`, { cookie: josh });
  assert.equal(r.status, 200, r.text);
  assert.equal(onOf(r.body).interested, false);
  assert.equal(r.body.canChange, false);
  assert.match(r.body.updatedBy, /pat \(portal\)/);
  r = await call('POST', `/hq/api/clients/${A1}/notify-prefs`, { cookie: josh, body: { prefs: { interested: true } } });
  assert.equal(r.status, 403);
  r = await call('GET', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner });
  assert.equal(r.body.canChange, true);
  r = await call('POST', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner, body: { prefs: { interested: true, summary: false } } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(onOf(r.body), { ...DEFAULT_PREFS, summary: false });
  assert.match(r.body.updatedBy, /Alex \(HQ\)/);
  assert.deepEqual(onOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: pat })).body), { ...DEFAULT_PREFS, summary: false }, 'the client sees the owner\'s change');
  // A client login cannot reach the HQ route, even for its own client.
  r = await call('GET', `/hq/api/clients/${A1}/notify-prefs`, { cookie: pat });
  assert.equal(r.status, 403);
  // Round 2: the owner on the portal route acts only as the Dulcy account (none in this data: 404), never as this client.
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: owner, body: { prefs: { summary: true } } });
  assert.equal(r.status, 404);
});

// ---------- n8n hook ----------
test('n8n hook: GET /hooks/client-prefs/<rec> needs the n8n secret; answers the prefs (defaults when never saved) and send for ?type=', { skip }, async () => {
  let r = await hook(`/hooks/client-prefs/${A1}`);
  assert.equal(r.status, 401);
  assert.equal(r.body.error, 'missing secret');
  r = await hook(`/hooks/client-prefs/${A1}`, 'wrong-secret');
  assert.equal(r.status, 401);
  assert.equal(r.body.error, 'bad secret');
  r = await hook(`/hooks/client-prefs/${A1}?key=${N8N}`);
  assert.equal(r.status, 401, 'the secret goes in the header, never the URL');
  r = await hook(`/hooks/client-prefs/${A1}`, N8N);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.prefs, DEFAULT_PREFS);
  assert.equal(r.body.saved, false);
  r = await hook('/hooks/client-prefs/not-a-record', N8N);
  assert.equal(r.status, 400);
  r = await call('POST', `/hooks/client-prefs/${A1}`, { headers: { 'x-hook-secret': N8N } });
  assert.equal(r.status, 405);

  const pat = await clientCookie('pat@twentywest.com', A1);
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: false, summary: false } } });
  // Asked with the client's other record (as an n8n flow may hold it): the same answer.
  r = await hook(`/hooks/client-prefs/${A2}`, N8N);
  assert.deepEqual(r.body.prefs, { ...DEFAULT_PREFS, interested: false, summary: false });
  assert.equal(r.body.saved, true);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=Lead`, N8N)).body.send, false, 'Airtable Type "Lead" = interested: off');
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=Booked%20Meeting`, N8N)).body.send, true);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=summary`, N8N)).body.send, false);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=System`, N8N)).body.send, true, 'a type outside the settings is always sent');
  // Another client is unaffected.
  assert.deepEqual((await hook(`/hooks/client-prefs/${B1}`, N8N)).body.prefs, DEFAULT_PREFS);
  // Not on the HQ or portal host.
  r = await call('GET', `/hooks/client-prefs/${A1}`, { host: 'portal.test.local', headers: { 'x-hook-secret': N8N } });
  assert.equal(r.body?.prefs, undefined, 'the portal host never answers the hook');
});
