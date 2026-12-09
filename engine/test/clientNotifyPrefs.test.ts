// Client notification settings (Alex 2026-11-30; per login and per channel since 2026-12-01): the portal list always shows
// every type; each login picks Text / Email / Slack per type; HQ shows the client's Slack setting (owner changes, members
// read); n8n asks GET /hooks/client-prefs/<rec> with the n8n hook secret; the engine emails the logins that chose Email. A fake Airtable (every field back, formulas ignored) and the real server.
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
import { deliverClientEmails, etSlot } from '../src/hq/portalNotify.js';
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
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_portal_writes, client_notify_prefs, client_user_notify_prefs, client_note_sends RESTART IDENTITY CASCADE');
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

// ---------- portal (2026-12-01: per login, where each type goes: Text · Email · Slack; the portal always) ----------
const chOf = (b: any) => Object.fromEntries(b.types.map((t: any) => [t.key, t.channels]));
const ALL_SLACK = Object.fromEntries(Object.keys(DEFAULT_PREFS).map((k) => [k, { sms: false, email: k === 'campaignReview', slack: true }])); // review email on by default (Alex 2026-12-09)

test('portal: per login; defaults Slack on (the client setting), Email on only for campaign review, Text off; Text "not set up yet" without Twilio; another login is untouched', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const gina = await clientCookie('gina@twentywest.com', A2);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  let r = await call('GET', '/hq/api/portal/notify-prefs', { cookie: pat });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(chOf(r.body), ALL_SLACK);
  assert.equal(r.body.saved, false);
  assert.equal(r.body.types.length, 8);
  assert.equal(r.body.email, 'pat@twentywest.com', 'emails go to the login\'s own address');
  assert.deepEqual(r.body.channels.map((c: any) => [c.key, c.available]), [['sms', false], ['email', false], ['slack', false]], 'no SMTP, no Slack channel in this test');
  assert.equal(r.body.channels[0].note, 'Text not set up yet', 'no Twilio values in this test');
  assert.equal(r.body.mobile, '', 'no mobile number saved');
  assert.ok(!/\brec[A-Za-z0-9]{14}\b/.test(r.text) && !/airtable/i.test(r.text), 'no record ID, no internal names');
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: { slack: false, email: true }, meetings: { email: true } } } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(chOf(r.body).interested, { sms: false, email: true, slack: false });
  assert.deepEqual(chOf(r.body).meetings, { sms: false, email: true, slack: true });
  // Per login: the other login of the same client and the other client keep the defaults.
  assert.deepEqual(chOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: gina })).body), ALL_SLACK);
  assert.deepEqual(chOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: ben })).body), ALL_SLACK);
  const row = (await db.query(`SELECT client_rec, recs FROM client_user_notify_prefs`)).rows;
  assert.equal(row.length, 1);
  assert.equal(row[0].client_rec, A1);
  assert.deepEqual([...row[0].recs].sort(), [A1, A2].sort());
  assert.deepEqual((await db.query(`SELECT action FROM hq_portal_writes`)).rows.map((x) => x.action), ['notify_channels']);
  // Text cannot be turned on; bad input changes nothing.
  for (const prefs of [{ meetings: { sms: true } }, { meetings: { email: 'yes' } }, { meetings: { fax: true } }, { client: { email: true } }, { meetings: true }]) {
    r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: ben, body: { prefs } });
    assert.equal(r.status, 400, JSON.stringify(prefs));
  }
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM client_user_notify_prefs`)).rows[0].n), 1);
});

test('portal: every notification type is always in the list and its badge, whatever the channels', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: { slack: false }, campaignStatus: { slack: false } } } });
  const r = await call('GET', '/hq/api/portal/notifications', { cookie: pat });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.items.length, 6, 'everything of this client');
  assert.equal((await call('GET', '/hq/api/portal/session', { cookie: pat })).body.badges.unread, 6);
  // Each item says what it opens (no lead or campaign rows here: the list it belongs to).
  const lead = r.body.items.find((x: any) => x.kind === 'Lead');
  assert.deepEqual(lead.open, { path: 'leads', label: 'View leads' });
  assert.equal(r.body.items.find((x: any) => x.kind === 'System').open, null);
  assert.deepEqual(titles((await call('GET', '/hq/api/portal/notifications', { cookie: ben })).body), ['New Interested Lead - Bea']);
});

test('the Airtable field missing: the client setting is still saved (Postgres), HQ says which field to create', { skip }, async () => {
  fieldExists = false;
  const r = await call('POST', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner, body: { prefs: { summary: false } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(onOf(r.body).summary, false);
  const h = await call('GET', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner });
  assert.equal(h.body.airtable, `field "${FIELD}" is missing on Workspace IDs`);
  assert.equal(h.body.field, FIELD);
});

// ---------- HQ ----------
test('HQ client page: the client\'s Slack setting (owner changes, members read); a login that never chose follows it', { skip }, async () => {
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
  const josh = await login('josh@dulcy.io', PW);
  const pat = await clientCookie('pat@twentywest.com', A1);
  let r = await call('GET', `/hq/api/clients/${A2}/notify-prefs`, { cookie: josh });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(onOf(r.body), DEFAULT_PREFS);
  assert.equal(r.body.canChange, false);
  r = await call('POST', `/hq/api/clients/${A1}/notify-prefs`, { cookie: josh, body: { prefs: { interested: true } } });
  assert.equal(r.status, 403);
  r = await call('POST', `/hq/api/clients/${A1}/notify-prefs`, { cookie: owner, body: { prefs: { summary: false } } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(onOf(r.body), { ...DEFAULT_PREFS, summary: false });
  assert.match(r.body.updatedBy, /Alex \(HQ\)/);
  assert.deepEqual(chOf((await call('GET', '/hq/api/portal/notify-prefs', { cookie: pat })).body).summary, { sms: false, email: false, slack: false }, 'the login follows the client setting until it chooses');
  r = await call('GET', `/hq/api/clients/${A1}/notify-prefs`, { cookie: pat });
  assert.equal(r.status, 403);
  // The owner on the portal route acts only as the Dulcy account (none in this data: 404), never as this client.
  r = await call('POST', '/hq/api/portal/notify-prefs', { cookie: owner, body: { prefs: { summary: { slack: true } } } });
  assert.equal(r.status, 404);
});

// ---------- email delivery ----------
test('email: each new notification goes once to the logins of ITS client that chose Email for its type (never older rows)', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  await clientCookie('gina@twentywest.com', A2);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  const sent: { to: string; subject: string; text: string }[] = [];
  const mail = async (m: { to: string; subject: string; text: string }) => { sent.push(m); };
  const run = () => deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: mail as any, now: new Date('2026-12-01T17:00:00Z') });
  // Nobody chose Email: nothing is read or sent.
  assert.deepEqual(await run(), { sent: 0, failed: 0 });
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: { email: true }, meetings: { email: true } } } });
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: ben, body: { prefs: { campaignReview: { email: true } } } });
  assert.deepEqual(await run(), { sent: 0, failed: 0 }, 'rows from before the login chose Email are not sent');
  const soon = new Date(Date.now() + 5_000).toISOString();
  tables[T.notifications][rec('NtLeadNew')] = { [NOTE.title]: 'New Interested Lead - Anne Brown (Email)', [NOTE.message]: 'Good news.', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: soon };
  tables[T.notifications][rec('NtTaskNew')] = { [NOTE.title]: 'Record a video', [NOTE.client]: [A1], [NOTE.type]: 'Task', [NOTE.created]: soon };
  tables[T.notifications][rec('NtTwoNew')] = { [NOTE.title]: 'New Interested Lead - Two (Email)', [NOTE.client]: [A1, B1], [NOTE.type]: 'Lead', [NOTE.created]: soon };
  tables[T.notifications][rec('NtBoltRev')] = { [NOTE.title]: 'New campaign ready for your review', [NOTE.client]: [B1], [NOTE.type]: 'Campaign', [NOTE.created]: soon };
  _resetPortalCache();
  assert.deepEqual(await run(), { sent: 2, failed: 0 });
  assert.deepEqual(sent.map((m) => [m.to, m.subject]).sort(), [['ben@boltlegal.com', 'New campaign ready for your review'], ['pat@twentywest.com', 'New Interested Lead - Anne Brown (Email)']]);
  const p = sent.find((m) => m.to === 'pat@twentywest.com')!;
  assert.match(p.text, /Open it in your portal: https:\/\/portal\.test\.local\/#\/leads/);
  assert.match(p.text, /chose Email for "Interested lead"/);
  assert.ok(!/rec[A-Za-z0-9]{14}/.test(JSON.stringify(sent)), 'no record IDs in an email');
  // Once only; a task (not chosen) and a row naming two clients are never sent.
  assert.deepEqual(await run(), { sent: 0, failed: 0 });
  // A failed send is tried again (at most 3 times), then left.
  tables[T.notifications][rec('NtMeetNew')] = { [NOTE.title]: 'Meeting booked with Bo', [NOTE.client]: [A1], [NOTE.type]: 'Booked Meeting', [NOTE.created]: soon };
  const failing = async () => { throw new Error('SMTP down'); };
  const r1 = await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: failing as any });
  assert.deepEqual(r1, { sent: 0, failed: 1 });
  await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: failing as any });
  await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: failing as any });
  assert.deepEqual(await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: failing as any }), { sent: 0, failed: 0 }, 'three tries, then no more');
});

test('email: the daily summary at 9 AM / 3 PM Eastern, once per slot, only with something new', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { summary: { email: true } } } });
  const sent: { to: string; subject: string }[] = [];
  const mail = async (m: { to: string; subject: string }) => { sent.push(m); };
  const at9 = new Date('2026-12-01T14:05:00Z'); // 9:05 AM EST
  await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: mail as any, now: new Date('2026-12-01T16:05:00Z') });
  assert.equal(sent.length, 0, '11 AM: no summary');
  await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: mail as any, now: at9 });
  await deliverClientEmails({ db, cfg: cfg(), at: at as any, mail: mail as any, now: at9 });
  assert.deepEqual(sent.map((m) => [m.to, m.subject]), [['pat@twentywest.com', 'You have 6 new updates in your client portal']]);
  assert.deepEqual(etSlot(at9), { day: '2026-12-01', hour: 9, minute: 5 });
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
  await call('POST', '/hq/api/portal/notify-prefs', { cookie: pat, body: { prefs: { interested: { slack: false }, summary: { slack: false } } } });
  // Asked with the client's other record (as an n8n flow may hold it): the same answer. Pat is the only login.
  r = await hook(`/hooks/client-prefs/${A2}`, N8N);
  assert.deepEqual(r.body.prefs, DEFAULT_PREFS, 'the client setting is unchanged');
  assert.equal(r.body.slack.interested, false);
  assert.equal(r.body.slack.meetings, true);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=Lead`, N8N)).body.send, false, 'Airtable Type "Lead" = interested: nobody wants it in Slack');
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=Booked%20Meeting`, N8N)).body.send, true);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=summary`, N8N)).body.send, false);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=System`, N8N)).body.send, true, 'a type outside the settings is always sent');
  // A second login that never chose follows the client setting (on): the shared channel gets it again.
  await clientCookie('gina@twentywest.com', A2);
  assert.equal((await hook(`/hooks/client-prefs/${A1}?type=Lead`, N8N)).body.send, true);
  // Another client is unaffected.
  assert.deepEqual((await hook(`/hooks/client-prefs/${B1}`, N8N)).body.prefs, DEFAULT_PREFS);
  // Not on the HQ or portal host.
  r = await call('GET', `/hooks/client-prefs/${A1}`, { host: 'portal.test.local', headers: { 'x-hook-secret': N8N } });
  assert.equal(r.body?.prefs, undefined, 'the portal host never answers the hook');
});
