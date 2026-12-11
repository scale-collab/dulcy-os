// Client notification texts (Alex 2026-12-01: "it doesnt need to be locked ... we can use that number to text them that
// is fine"), the urgent bounce text that lists every paused campaign, and "this goes for any text": every engine text
// reads cleanly on a phone and links only to the new apps. Fake Airtable, fake Twilio (nothing leaves the test), fake
// numbers only (555).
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
import { _resetHookLookups } from '../src/instant/secrets.js';
import { channelState } from '../src/hq/portalNotify.js';
import { deliverClientTexts } from '../src/hq/portalSms.js';
import { isStop, normalizeMobile, STOP_LINE, textBody, textState, TEXT_LIMITS } from '../src/hq/clientText.js';
import { linkOk, phoneText, SOFTR_PATHS, textLine } from '../src/hq/smsFormat.js';
import { createTwilio, listText, pausedCampaigns, pausedList, placeCall, smsText, spokenCampaign, TEXT_HEAD, twilioSignature, UrgentRefused, URGENT_LIMITS } from '../src/hq/urgentCalls.js';
import { insertUrgent } from '../src/hq/urgentQueue.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const CPW = 'client portal password 1';
// Fake values only.
const SID = `AC${'a'.repeat(32)}`, TOKEN = 'test-auth-token-0123456789';
const FROM = '+15550001111', ALEX = '+15550002222';
const PAT = '+15552345678', PAT_TYPED = '(555) 234-5678', BEN = '+15553456789', PROSPECT = '+15554567890';
const TWILIO_ENV = { TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: FROM, URGENT_CALL_TO: ALEX, URGENT_CALLS: 'on', URGENT_TALK: 'off' };
const ENGINE = 'engine.test.local';

let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
const rec = (tag: string) => `rec${(tag + '0'.repeat(14)).slice(0, 14)}`;
const A1 = rec('SmsTwenty'), B1 = rec('SmsBolt');
let tables: Record<string, Record<string, Record<string, unknown>>>;
const at = {
  async list(table: string) { return Object.entries(tables[table] ?? {}).map(([id, f]) => ({ id, fields: { ...f }, createdTime: '2026-11-25T10:00:00.000Z' })); },
  async get(table: string, id: string) { const f = tables[table]?.[id]; return f ? { id, fields: { ...f } } : null; },
  async create() { return rec('New'); },
  async update() { /* not used */ },
};

function cfg(env: Record<string, string> = TWILIO_ENV, over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', PORTAL_HOST: 'portal.test.local', ENGINE_PUBLIC_URL: `https://${ENGINE}`, ...env } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...over };
}

// ---------- the fake Twilio ----------
interface Sent { kind: 'call' | 'sms'; to: string; from: string; body: string }
let sent: Sent[];
let failCode = 0;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = String(input);
  assert.ok(u.startsWith(`https://api.twilio.com/2010-04-01/Accounts/${SID}/`), `only Twilio's API: ${u}`);
  const f = new URLSearchParams(String(init?.body ?? ''));
  const kind = u.endsWith('/Calls.json') ? 'call' : 'sms';
  sent.push({ kind, to: f.get('To') ?? '', from: f.get('From') ?? '', body: f.get('Body') ?? '' });
  if (failCode) return new Response(JSON.stringify({ code: failCode, message: `Attempt to send to unsubscribed recipient ${f.get('To')}` }), { status: 400 });
  return new Response(JSON.stringify({ sid: `SM${'1'.repeat(32)}`, status: 'queued' }), { status: 201 });
}) as typeof fetch;

// ---------- HTTP ----------
interface Res { status: number; body: any; text: string; headers: http.IncomingHttpHeaders }
function call(method: string, p: string, opts: { body?: unknown; raw?: string; cookie?: string; host?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const host = opts.host ?? `127.0.0.1:${port}`;
    const data = opts.raw ?? (opts.body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(opts.body));
    const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
    if (data !== undefined && opts.raw === undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body, text, headers: res.headers }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
const sessionOf = (r: Res) => ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=') && c.length > 20) ?? '';
async function login(email: string, password: string) { return sessionOf(await call('POST', '/hq/api/auth/login', { body: { email, password } })); }
let owner = '';
async function clientCookie(email: string, clientRec: string) {
  const r = await call('POST', '/hq/api/users', { cookie: owner, body: { name: email.split('@')[0], email, role: 'client', clientRec, password: CPW } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return login(email, CPW);
}
const prefs = (cookie: string, body: unknown) => call('POST', '/hq/api/portal/notify-prefs', { cookie, body });
const userId = async (email: string) => Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [email])).rows[0].id);
const soon = () => new Date(Date.now() + 5_000).toISOString();
const run = (over: Partial<Parameters<typeof deliverClientTexts>[0]> = {}) => deliverClientTexts({ db, cfg: cfg(), at: at as any, fetchImpl: fakeFetch, ...over });
/** Every link in a text: the new apps only, never an old Softr page. */
const links = (s: string) => s.match(/https?:\/\/\S+/g) ?? [];
const assertCleanText = (s: string, what: string) => {
  const lines = s.split('\n');
  assert.ok(lines[0].length > 0 && lines[0].length <= 130, `${what}: a short first line`);
  assert.equal(lines[1], '', `${what}: a blank line after the first line`);
  assert.ok(lines.slice(2).some((l) => l.startsWith('• ')), `${what}: "• " items`);
  assert.ok(!lines.some((l) => /\b(and|or)$|[-–—,]$/.test(l.trim())), `${what}: no dangling "and" or "-": ${s}`);
  assert.ok(links(s).length >= 1 && links(s).every((l) => linkOk(l) && !SOFTR_PATHS.test(l)), `${what}: links to the new apps only: ${links(s).join(' ')}`);
};

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqsms-'));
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
  sent = []; failCode = 0;
  tables = {
    [WORKSPACES]: {
      [A1]: { Name: 'Twenty West Media', Status: 'Active', 'Client Type': 'Paying', ID: '11' },
      [B1]: { Name: 'Bolt Legal', Status: 'Active', 'Client Type': 'Paying', ID: '21' },
    },
    [T.notifications]: {},
  };
  _resetPortalCache(); _resetClientsCache(); _resetInboxCache(); _resetPortalUsersCache(); _resetHookLookups();
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_portal_writes, client_notify_prefs, client_user_notify_prefs, client_note_sends, client_sms_numbers, hq_urgent_calls RESTART IDENTITY CASCADE');
  await upsertUser(db, 'alex@dulcy.io', 'owner', PW, 'Alex');
  owner = await login('alex@dulcy.io', PW);
});

// ---------- pure ----------
test('mobile numbers: US only, normalized to +1, never our own number; STOP words; texting needs the Twilio values', () => {
  assert.deepEqual(normalizeMobile(PAT_TYPED), { mobile: PAT });
  for (const ok of ['555-234-5678', '555.234.5678', '+1 555 234 5678', '1 (555) 234-5678', '5552345678']) assert.equal(normalizeMobile(ok).mobile, PAT, ok);
  for (const bad of ['', '234-5678', '+44 20 7946 0958', '055-234-5678', '555-034-5678', 'call me', '555-234-5678 ext 2', null, 12])
    assert.ok(normalizeMobile(bad).error, String(bad));
  assert.match(normalizeMobile('(555) 000-1111', '+15550001111').error ?? '', /enter/i);
  assert.match(normalizeMobile('(555) 222-1111', '+15552221111').error ?? '', /our own number/);
  for (const s of ['STOP', 'stop', ' Stop. ', 'UNSUBSCRIBE', 'cancel', 'Stop all', 'QUIT']) assert.equal(isStop(s), true, s);
  for (const s of ['stop sending me leads at night please', 'START', 'thanks']) assert.equal(isStop(s), false, s);
  assert.equal(textState(cfg()).on, true);
  assert.equal(textState(cfg({ ...TWILIO_ENV, URGENT_CALLS: 'off' })).on, true, 'independent of urgent calls');
  assert.equal(textState(cfg({})).on, false);
  assert.equal(textState(cfg({ ...TWILIO_ENV, CLIENT_NOTIFY_SMS_MIN: '0' })).on, false, '0 = off');
  // The settings grid: Text available only with Twilio set; otherwise "Text not set up yet".
  assert.deepEqual(channelState(cfg(), [])[0], { key: 'sms', label: 'Text', available: true, note: 'To your mobile' });
  assert.deepEqual(channelState(cfg({}), [])[0], { key: 'sms', label: 'Text', available: false, note: 'Text not set up yet' });
});

test('client text format: who / what, a blank line, "• " the item, a blank line, the portal link; STOP line on the first only', () => {
  const t1 = textBody({ type: 'Interested lead', title: 'New Interested Lead - Anne Brown (Email)', link: 'https://portal.dulcy.io/#/lead/AbCdEfGhIjKl', first: true });
  assert.equal(t1, `Dulcy: Interested lead\n\n• New Interested Lead - Anne Brown (Email)\n\nOpen: https://portal.dulcy.io/#/lead/AbCdEfGhIjKl\n${STOP_LINE}`);
  assertCleanText(t1, 'client text');
  const t2 = textBody({ type: 'Meeting booked', title: 'Meeting booked with Bo', link: 'https://portal.dulcy.io/#/leads', first: false });
  assert.ok(!t2.includes('STOP'));
  assertCleanText(t2, 'client text (not the first)');
  // A long title is cut at a word, never past the limit, and the STOP line survives.
  const long = textBody({ type: 'Campaign status updates', title: `Campaign Status Updated - ${'Very long campaign name and '.repeat(20)}`, link: 'https://portal.dulcy.io/#/campaigns', first: true });
  assert.ok(long.length <= TEXT_LIMITS.maxChars && long.endsWith(STOP_LINE), long);
  assertCleanText(long, 'long client text');
  // An old Softr page link is never texted: the portal's notifications page instead.
  const softr = textBody({ type: 'Campaign status updates', title: 'x', link: 'https://portal.dulcy.io/campaign-calendar', first: false, portalUrl: 'https://portal.dulcy.io' });
  assert.match(softr, /Open: https:\/\/portal\.dulcy\.io\/#\/account\/notifications$/);
  assert.equal(linkOk('https://portal.dulcy.io/#/campaign-overview'), false);
  assert.equal(linkOk('https://hq.dulcy.io/#/report/12'), true);
  assert.equal(textLine('It was sent to the client and'), 'It was sent to the client');
  assert.equal(textLine('Paused campaign -'), 'Paused campaign');
});

test('urgent text format, every type: who / what, "• " items, "Details in HQ: <hq link>"; no Softr path', () => {
  const link = 'https://hq.dulcy.io/#/thread/recEMAIL000000001';
  const texts = {
    ready_to_sign: smsText('Echo', 'Jane Doe at Acme says they are ready to sign and want to get started.', link, { head: TEXT_HEAD.ready_to_sign, need: 'They need the contract and onboarding next.' }),
    meeting_today: smsText('Echo', 'A meeting with Jane Doe at Acme is booked for 3:00 PM today.', 'https://hq.dulcy.io/#/thread/recEMAIL000000002', { head: TEXT_HEAD.meeting_today, need: 'Get ready for the call and' }),
    system_down: smsText('Riley', 'Engine queue stuck: 12 jobs waiting 20 minutes, nothing running', 'https://hq.dulcy.io/#/agents/Riley', { head: TEXT_HEAD.system_down, need: 'It needs a look now' }),
    launch_refused: listText('Atlas', 'Launch refused\n[Dulcy] Bakeries - Direct: nothing went out\nA launch check needs fixing first', 'https://hq.dulcy.io/#/report/41'),
    bounce: listText('Atlas', pausedList([{ client: 'MJJ Brilliant', name: 'US Jewelry Retailers, Wholesale Repair Overflow Fit', id: '604', bounce: '6.61' }]), 'https://hq.dulcy.io/#/report/42'),
  };
  for (const [k, s] of Object.entries(texts)) assertCleanText(s, k);
  assert.equal(texts.ready_to_sign, `Echo: Ready to sign\n\n• Jane Doe at Acme says they are ready to sign and want to get started\n• They need the contract and onboarding next\n\nDetails in HQ: ${link}`);
  assert.ok(texts.meeting_today.includes('• Get ready for the call\n'), 'the dangling "and" is dropped');
  // Alex's example, exactly.
  assert.equal(texts.bounce, 'Atlas: 1 campaign auto-paused for bounces over 4%:\n\n• MJJ Brilliant · US Jewelry Retailers, Wholesale Repair Overflow Fit (604): 6.61%\n\nDetails in HQ: https://hq.dulcy.io/#/report/42');
  assert.match(phoneText({ head: 'X', items: [], link: 'https://hq.dulcy.io/#/today', linkLabel: 'Details in HQ' }), /^X\n\nDetails in HQ: /);
});

test('bounce report with real emoji: only the paused section counts; "not paused" lines never; the text lists every one', () => {
  // The saved report body as HQ keeps it (reports.ts turns :eyes: into 👀): 1 paused, several on the watch list.
  const body = [
    '🛑 Paused for bounce over 4%:',
    '• [MJJ Brilliant] US Jewelry Retailers, Wholesale Repair Overflow Fit (604) [33]: bounce 6.61% at 41% progress',
    '👀 Watch, bounce over 2.5%:',
    '• [GMG] Home Direct (643) [42]: bounce 2.7% at 40% progress',
    '• [Twenty West Media (Internal)] Beauty Brands, USA (607) [66]: bounce 4.4% at 99% progress (Skip Bounce Pause is ticked: not paused)',
    '• [Bolt Legal] Law Firms (650) [21]: bounce 3.1% at 12% progress',
    '❔ Could not check:',
    '• workspace 77: HTTP 500',
  ].join('\n');
  const p = pausedCampaigns(body);
  assert.equal(p.length, 1, JSON.stringify(p));
  assert.deepEqual([p[0].client, p[0].id, p[0].bounce], ['MJJ Brilliant', '604', '6.61']);
  // A "not paused" line in the paused section (an older body) is never counted either.
  assert.equal(pausedCampaigns('🛑 Paused for bounce over 4%:\n• [A] One (1) [1]: bounce 5% at 1% progress\n• [B] Two (2) [1]: bounce 5% at 1% progress (Skip Bounce Pause is ticked: not paused)').length, 1);
  // The old shortcode form still works.
  assert.equal(pausedCampaigns(':octagonal_sign: Paused for bounce over 4%:\n• [A] One (1): bounce 5% at 1% progress\n:eyes: Watch, bounce over 2.5%:\n• [B] Two (2): bounce 3% at 1% progress').length, 1);

  // 14 paused: the call says 2 + "and 12 more"; the text lists all 14 (it fits), one per line.
  const many = Array.from({ length: 14 }, (_, i) => ({ client: `Client ${i + 1}`, name: `Campaign number ${i + 1}, Direct Offer`, id: String(600 + i), bounce: `${5 + i / 10}` }));
  const t = listText('Atlas', pausedList(many), 'https://hq.dulcy.io/#/report/9');
  assert.equal(t.split('\n').filter((l) => l.startsWith('• ')).length, 14);
  assert.ok(t.startsWith('Atlas: 14 campaigns auto-paused for bounces over 4%:\n\n• Client 1 · Campaign number 1, Direct Offer (600): 5%'));
  assertCleanText(t, '14 paused');
  assert.ok(spokenCampaign(many[0]).length < 120, 'the call stays short');
  // Too long for one text: as many as fit, then "+N more in HQ", never past ~1,500 characters.
  const huge = Array.from({ length: 60 }, (_, i) => ({ client: `A rather long client name ${i}`, name: `An even longer campaign name for testing the limit ${i}`, id: String(700 + i), bounce: '5.5' }));
  const h = listText('Atlas', pausedList(huge), 'https://hq.dulcy.io/#/report/10');
  assert.ok(h.length <= URGENT_LIMITS.listTextMax, String(h.length));
  const shown = h.split('\n').filter((l) => l.startsWith('• ')).length;
  assert.ok(shown > 5 && shown < 60);
  assert.match(h, new RegExp(`\\n\\+${60 - shown} more in HQ\\n\\nDetails in HQ: https://hq\\.dulcy\\.io/#/report/10$`));
});

// ---------- Postgres: the portal settings ----------
test('portal: Text on + a mobile number (own login only, validated, never logged); another client never sees it', { skip }, async () => {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  let r = await call('GET', '/hq/api/portal/notify-prefs', { cookie: pat });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.channels[0], { key: 'sms', label: 'Text', available: true, note: 'To your mobile' });
  assert.ok(r.body.types.every((t: any) => t.channels.sms === false), 'Text is off by default for every type');
  assert.equal(r.body.mobile, '');
  r = await prefs(pat, { prefs: { interested: { sms: true } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.types.find((t: any) => t.key === 'interested').channels.sms, true);
  r = await prefs(pat, { mobile: 'call me maybe' });
  assert.equal(r.status, 400);
  r = await prefs(pat, { mobile: '+44 20 7946 0958' });
  assert.equal(r.status, 400, 'US numbers only');
  r = await prefs(pat, { mobile: PAT_TYPED });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.mobile, PAT_TYPED);
  assert.equal((await db.query(`SELECT mobile FROM hq_users WHERE email='pat@twentywest.com'`)).rows[0].mobile, PAT);
  // Another client's login never gets it.
  const b = await call('GET', '/hq/api/portal/notify-prefs', { cookie: ben });
  assert.equal(b.body.mobile, '');
  assert.ok(!b.text.includes('234') && !b.text.includes(PAT));
  // Logged as "mobile", never the number.
  const w = (await db.query(`SELECT fields FROM hq_portal_writes`)).rows.map((x) => x.fields).flat();
  assert.ok(w.includes('mobile'));
  assert.ok(!JSON.stringify((await db.query(`SELECT * FROM hq_portal_writes`)).rows).includes('234-5678') && !JSON.stringify((await db.query(`SELECT * FROM hq_portal_writes`)).rows).includes(PAT));
  // The owner's HQ list of logins does not carry it.
  const users = await call('GET', '/hq/api/users', { cookie: owner });
  assert.ok(!users.text.includes(PAT) && !users.text.includes('234-5678'));
  // Removing it.
  r = await prefs(pat, { mobile: '' });
  assert.equal(r.status, 200); assert.equal(r.body.mobile, '');
});

// ---------- Postgres: delivery ----------
async function setUp() {
  const pat = await clientCookie('pat@twentywest.com', A1);
  const gina = await clientCookie('gina@twentywest.com', A1);
  const ben = await clientCookie('ben@boltlegal.com', B1);
  assert.equal((await prefs(pat, { prefs: { interested: { sms: true }, meetings: { sms: true } }, mobile: PAT_TYPED })).status, 200);
  assert.equal((await prefs(gina, { prefs: { interested: { sms: true } } })).status, 200, 'gina: Text on, no number');
  assert.equal((await prefs(ben, { prefs: { campaignReview: { sms: true } }, mobile: '555-345-6789' })).status, 200);
  return { pat, gina, ben };
}

test('texts: only the chosen types, only to that login\'s own number, never a prospect, once per notification; no number = no text', { skip }, async () => {
  await setUp();
  assert.deepEqual(await run(), { sent: 0, failed: 0, capped: 0 }, 'nothing new');
  const t = soon();
  tables[T.notifications][rec('NtLead')] = { [NOTE.title]: 'New Interested Lead - Anne Brown (Email)', [NOTE.message]: `Anne said call me at ${PROSPECT}.`, [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: t };
  tables[T.notifications][rec('NtTask')] = { [NOTE.title]: 'Record a video', [NOTE.client]: [A1], [NOTE.type]: 'Task', [NOTE.created]: t };
  tables[T.notifications][rec('NtTwo')] = { [NOTE.title]: 'New Interested Lead - Two', [NOTE.client]: [A1, B1], [NOTE.type]: 'Lead', [NOTE.created]: t };
  tables[T.notifications][rec('NtBoltRev')] = { [NOTE.title]: 'New campaign ready for your review', [NOTE.client]: [B1], [NOTE.type]: 'Campaign', [NOTE.created]: t };
  tables[T.notifications][rec('NtBoltLead')] = { [NOTE.title]: 'New Interested Lead - Bea', [NOTE.client]: [B1], [NOTE.type]: 'Lead', [NOTE.created]: t };
  tables[T.notifications][rec('NtSys')] = { [NOTE.title]: 'Investment Failed', [NOTE.client]: [A1], [NOTE.type]: 'System', [NOTE.created]: t };
  _resetPortalCache();
  assert.deepEqual(await run(), { sent: 2, failed: 0, capped: 0 });
  assert.deepEqual(sent.map((s) => [s.kind, s.to, s.from]).sort(), [['sms', PAT, FROM], ['sms', BEN, FROM]]);
  assert.ok(!sent.some((s) => s.to === PROSPECT), 'never a prospect');
  const p = sent.find((s) => s.to === PAT)!;
  assert.equal(p.body, `Dulcy: Interested lead\n\n• New Interested Lead - Anne Brown (Email)\n\nOpen: https://portal.test.local/#/leads\n${STOP_LINE}`);
  assertCleanText(p.body, 'delivered client text');
  assert.ok(!sent.some((s) => /rec[A-Za-z0-9]{14}/.test(s.body)), 'no record IDs');
  // Once only.
  sent = [];
  assert.deepEqual(await run(), { sent: 0, failed: 0, capped: 0 });
  // The next text to the same number has no STOP line.
  tables[T.notifications][rec('NtMeet')] = { [NOTE.title]: 'Meeting booked with Bo', [NOTE.client]: [A1], [NOTE.type]: 'Booked Meeting', [NOTE.created]: soon() };
  _resetPortalCache();
  assert.deepEqual(await run(), { sent: 1, failed: 0, capped: 0 });
  assert.equal(sent[0].to, PAT);
  assert.ok(!sent[0].body.includes('STOP'));
  // gina chose Text but saved no number: never texted (and pat's number is never used for her).
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM client_note_sends WHERE user_id=$1`, [await userId('gina@twentywest.com')])).rows[0].n), 0);
  // Without the Twilio values: nothing at all.
  tables[T.notifications][rec('NtLead2')] = { [NOTE.title]: 'New Interested Lead - Cy', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: soon() };
  _resetPortalCache(); sent = [];
  assert.deepEqual(await run({ cfg: cfg({}) }), { sent: 0, failed: 0, capped: 0 });
  assert.equal(sent.length, 0);
});

test('texts: at most 20 per login a day; no retries; Twilio "unsubscribed" (21610) turns Text off', { skip }, async () => {
  await setUp();
  const pat = await userId('pat@twentywest.com');
  for (let i = 0; i < TEXT_LIMITS.perLoginPerDay; i++) await db.query(`INSERT INTO client_note_sends (note_id, user_id, channel, ok) VALUES ($1, $2, 'sms', true)`, [`old${i}`, pat]);
  tables[T.notifications][rec('NtLead')] = { [NOTE.title]: 'New Interested Lead - Anne', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: soon() };
  _resetPortalCache();
  assert.deepEqual(await run(), { sent: 0, failed: 0, capped: 1 });
  assert.equal(sent.length, 0);
  // A day later: allowed again. Twilio refuses (the number replied STOP to Twilio): failed, not tried again, Text off.
  failCode = 21610;
  const tomorrow = new Date(Date.now() + 25 * 3_600_000);
  assert.deepEqual(await run({ now: tomorrow }), { sent: 0, failed: 1, capped: 0 });
  failCode = 0; sent = [];
  assert.deepEqual(await run({ now: tomorrow }), { sent: 0, failed: 0, capped: 0 }, 'no retry');
  const r = (await db.query(`SELECT prefs FROM client_user_notify_prefs WHERE user_id=$1`, [pat])).rows[0].prefs;
  assert.ok(Object.values(r).every((v: any) => v.sms === false), JSON.stringify(r));
  assert.equal(r.interested.slack, true, 'other channels unchanged');
});

test('calls stay locked: the urgent Twilio path refuses a client\'s number; client texts have no call', { skip }, async () => {
  await setUp();
  const tw = createTwilio(cfg(), fakeFetch);
  await assert.rejects(tw.call(PAT, '<Response/>', 'https://engine.test.local/twilio/status'), UrgentRefused);
  await assert.rejects(tw.sms(PAT, 'hi'), UrgentRefused);
  await assert.rejects(tw.call(BEN, '<Response/>', 'x'), UrgentRefused);
  assert.equal(sent.length, 0);
  tables[T.notifications][rec('NtLead')] = { [NOTE.title]: 'New Interested Lead - Anne', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: soon() };
  _resetPortalCache();
  await run();
  assert.deepEqual(sent.map((s) => s.kind), ['sms'], 'texts only, never a call');
});

test('STOP: Twilio\'s signed inbound text turns Text off for that number; unsigned or another account is refused', { skip }, async () => {
  await setUp();
  const form = (o: Record<string, string>) => new URLSearchParams(o);
  const post = (p: URLSearchParams, sig?: string) => call('POST', '/twilio/sms', { host: ENGINE, raw: p.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...(sig ? { 'x-twilio-signature': sig } : {}) } });
  const stop = form({ AccountSid: SID, From: PAT, To: FROM, Body: 'STOP' });
  assert.equal((await post(stop)).status, 403, 'no signature');
  assert.equal((await post(stop, twilioSignature('wrong', `https://${ENGINE}/twilio/sms`, stop))).status, 403);
  const other = form({ AccountSid: `AC${'c'.repeat(32)}`, From: PAT, To: FROM, Body: 'STOP' });
  assert.equal((await post(other, twilioSignature(TOKEN, `https://${ENGINE}/twilio/sms`, other))).status, 403, 'another account');
  // Not on the HQ or portal host.
  assert.notEqual((await call('POST', '/twilio/sms', { host: 'hq.test.local', raw: stop.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(TOKEN, `https://${ENGINE}/twilio/sms`, stop) } })).text, '<?xml version="1.0" encoding="UTF-8"?><Response/>');
  const pat = await userId('pat@twentywest.com');
  const ben = await userId('ben@boltlegal.com');
  const smsOn = async (id: number) => Object.values((await db.query(`SELECT prefs FROM client_user_notify_prefs WHERE user_id=$1`, [id])).rows[0].prefs).some((v: any) => v.sms === true);
  assert.equal(await smsOn(pat), true);
  // A normal reply changes nothing.
  const hi = form({ AccountSid: SID, From: PAT, To: FROM, Body: 'thanks!' });
  assert.equal((await post(hi, twilioSignature(TOKEN, `https://${ENGINE}/twilio/sms`, hi))).status, 200);
  assert.equal(await smsOn(pat), true);
  const r = await post(stop, twilioSignature(TOKEN, `https://${ENGINE}/twilio/sms`, stop));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.text, '<?xml version="1.0" encoding="UTF-8"?><Response/>');
  assert.equal(await smsOn(pat), false, 'pat: Text off');
  assert.equal(await smsOn(ben), true, 'another number untouched');
  // Nothing more goes to pat.
  tables[T.notifications][rec('NtLead')] = { [NOTE.title]: 'New Interested Lead - Anne', [NOTE.client]: [A1], [NOTE.type]: 'Lead', [NOTE.created]: soon() };
  _resetPortalCache();
  await run();
  assert.ok(!sent.some((s) => s.to === PAT));
});

test('urgent bounce text to Alex lists every paused campaign (the call stays short)', { skip }, async () => {
  const named = pausedCampaigns('🛑 Paused for bounce over 4%:\n• [MJJ Brilliant] US Jewelry Retailers, Wholesale Repair Overflow Fit (604) [33]: bounce 6.61% at 41% progress\n• [GMG] Home Direct (643) [42]: bounce 4.7% at 40% progress\n• [Bolt Legal] Law Firms (650) [21]: bounce 5.1% at 12% progress\n👀 Watch, bounce over 2.5%:\n• [X] Y (1) [1]: bounce 3% at 1% progress');
  assert.equal(named.length, 3);
  const id = await insertUrgent(db, { type: 'campaign_alert', agent: 'Atlas', key: 'report:77', link: 'report/77', what: '3 campaigns were auto-paused', need: 'It needs a look', text: pausedList(named) });
  assert.ok(id);
  const r = await placeCall(db, cfg(), { twilioFetch: fakeFetch, tts: async () => new Uint8Array([1, 2, 3]) }, { id: id!, type: 'campaign_alert', agent: 'Atlas', what: '3 campaigns were auto-paused', need: 'It needs a look', link: 'report/77', sms_text: pausedList(named) });
  assert.equal(r.sms, 'sent');
  const text = sent.find((s) => s.kind === 'sms')!;
  assert.equal(text.to, ALEX);
  assert.equal(text.body, 'Atlas: 3 campaigns auto-paused for bounces over 4%:\n\n• MJJ Brilliant · US Jewelry Retailers, Wholesale Repair Overflow Fit (604): 6.61%\n• GMG · Home Direct (643): 4.7%\n• Bolt Legal · Law Firms (650): 5.1%\n\nDetails in HQ: https://hq.test.local/#/report/77');
  assertCleanText(text.body, 'bounce text');
});
