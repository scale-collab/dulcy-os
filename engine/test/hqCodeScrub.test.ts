// HQ code scrub (2026-11-28, hq/code-scrub-2026-11-28.md): the server-side fixes.
// 1. An error after a streamed answer started (voice turn) ended the response instead of writing new
//    headers (that threw past every catch: an unhandled rejection stops the whole engine process).
// 2. A JSON body of null (or 5) answers 400, not a 500 TypeError.
// 3. ?limit=-1 / 2.5 and over-long ids answer normally (were Postgres errors → 500).
// 4. Dates are New York days: "This month" on the 30th at 9 pm ET, portal meetings and feedback due,
//    meetings booked late on the last day of a month.
// Never calls a real service: OpenAI is a fake fetch, the model and Airtable are fakes.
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
import type { ChatModel } from '../src/hq/chat.js';
import { periodRanges } from '../src/hq/clientDeals.js';
import { meetingsByWorkspace } from '../src/hq/clientProfit.js';
import { buildOurMeetings, callHappened, type Mine } from '../src/hq/portal.js';
import { MEET } from '../src/hq/portalFields.js';
import { XF } from '../src/hq/inbox.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;

const at = { async list() { return []; }, async get() { return null; }, async create() { return 'recNEW00000000001'; }, async update() { /* none */ } };
const model: ChatModel = async () => ({ content: [{ type: 'text', text: 'Fine.' }], stop_reason: 'end_turn' });
const fakeFetch = (async (u: string | URL) => {
  if (String(u).endsWith('/v1/audio/transcriptions')) return new Response(JSON.stringify({ text: 'How many replies came in?', usage: { type: 'duration', seconds: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  throw new Error(`unexpected fetch ${String(u)}`);
}) as typeof fetch;
const makeCfg = (): Config => ({
  ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', VOICE: 'on', OPENAI_API_KEY: 'sk-test-voice' } as NodeJS.ProcessEnv),
  airtableApiKey: undefined, anthropicApiKey: undefined,
});

interface Raw { status: number; text: string; body: any }
function call(method: string, p: string, opts: { body?: unknown; raw?: string; cookie?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const headers: Record<string, string> = { host };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let body: any = null; try { body = JSON.parse(text); } catch { /* not one JSON */ } resolve({ status: res.statusCode ?? 0, text, body }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login() {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res); });
    req.on('error', reject); req.write(JSON.stringify({ email: 'alex@dulcy.io', password: PW })); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}

let rejections: unknown[] = [];
const onRejection = (e: unknown) => { rejections.push(e); };
before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqscrub-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, makeCfg(), { at: at as any, chatModel: model, webDir, fetchImpl: fakeFetch });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  process.on('unhandledRejection', onRejection);
});
after(async () => {
  process.off('unhandledRejection', onRejection);
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  rejections = [];
  if (skip) return;
  await db.query('ALTER TABLE hq_voice_uses DROP CONSTRAINT IF EXISTS scrub_no_insert');
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_voice_uses RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
});

test('a failure after the voice answer started streaming ends that answer; the engine keeps serving', { skip }, async () => {
  const cookie = await login();
  // The usage row written after the clip is heard fails: the stream (200, NDJSON) is already open then.
  await db.query('ALTER TABLE hq_voice_uses ADD CONSTRAINT scrub_no_insert CHECK (false) NOT VALID');
  const errs: string[] = []; const was = console.error; console.error = (...a: unknown[]) => { errs.push(a.map(String).join(' ')); };
  let r: Raw;
  try { r = await call('POST', '/hq/api/voice/turn', { cookie, body: { agent: 'Ada', audio: Buffer.alloc(4000, 7).toString('base64'), mime: 'audio/webm;codecs=opus', seconds: 3 } }); } finally { console.error = was; }
  assert.equal(r.status, 200, 'the stream had started');
  await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(rejections, [], 'no unhandled rejection (it stopped the engine process)');
  assert.ok(errs.some((e) => e.includes('hq error')), 'the failure is logged');
  assert.ok(!errs.some((e) => e.includes('ERR_HTTP_HEADERS_SENT')), 'no second set of headers');
  await db.query('ALTER TABLE hq_voice_uses DROP CONSTRAINT scrub_no_insert');
  assert.equal((await call('GET', '/hq/api/me', { cookie })).status, 200, 'the next request is answered');
});

test('a JSON body that is not an object answers 400, not 500', { skip }, async () => {
  const cookie = await login();
  for (const raw of ['null', '5', '"approve"']) {
    const r = await call('POST', '/hq/api/decisions/recAAAAAAAAAAAAAA', { cookie, raw });
    assert.equal(r.status, 400, `body ${raw}`);
    assert.equal(r.body.error, 'send a JSON object');
  }
  const c = await call('POST', '/hq/api/campaigns/plans', { cookie, raw: 'null' });
  assert.equal(c.status, 400, 'the campaign routes too');
});

test('odd limits and over-long ids answer normally (were Postgres errors → 500)', { skip }, async () => {
  const cookie = await login();
  for (const q of ['-1', '2.5', '0', 'abc']) {
    const r = await call('GET', `/hq/api/reports?limit=${q}`, { cookie });
    assert.equal(r.status, 200, `reports limit=${q}`);
    const c = await call('GET', `/hq/api/team/conversations?limit=${q}`, { cookie });
    assert.equal(c.status, 200, `conversations limit=${q}`);
  }
  const big = '9'.repeat(25);
  assert.equal((await call('POST', `/hq/api/agent-tasks/${big}/done`, { cookie, body: {} })).status, 404);
  assert.equal((await call('GET', `/hq/api/reports/${big}`, { cookie })).status, 404);
  assert.equal((await call('GET', `/hq/api/chat/threads/${big}`, { cookie })).status, 404);
});

// ---------- New York days (pure) ----------
const NINE_PM_ET_NOV_30 = new Date('2026-12-01T02:00:00Z'); // 9 pm EST on Monday 11/30
test('"This month" is the New York month: on the 30th at 9 pm ET it is still November', () => {
  assert.deepEqual(periodRanges('this-month', NINE_PM_ET_NOV_30).cur, { from: '2026-11-01', to: '2026-12-01', label: 'This month' });
  assert.equal(periodRanges('last-month', NINE_PM_ET_NOV_30).cur.from, '2026-10-01');
  assert.equal(periodRanges('this-month', new Date('2026-12-01T05:30:00Z')).cur.from, '2026-12-01', 'past midnight ET it is December');
});

test('a meeting booked at 9 pm ET on the last day counts in that month', () => {
  const row = (iso: string) => ({ id: 'recM', fields: { 'Workspace ID (Bison)': '7', 'Meeting Booked At': iso } }) as any;
  const nov = { from: '2026-11-01', to: '2026-12-01' }, dec = { from: '2026-12-01', to: '2027-01-01' };
  assert.equal(meetingsByWorkspace([row('2026-12-01T02:00:00.000Z')], nov).get('7'), 1);
  assert.equal(meetingsByWorkspace([row('2026-12-01T02:00:00.000Z')], dec).get('7'), undefined);
  assert.equal(meetingsByWorkspace([row('2026-12-01')], dec).get('7'), 1, 'a plain date stays as written');
});

test('portal: a meeting today (ET) is still upcoming in the evening; feedback is due the day after the call (ET)', () => {
  const mine = { meetings: [{ id: 'recMEET0000000001', fields: { [MEET.title]: 'Monthly review', [MEET.date]: '2026-11-30' } }] } as unknown as Mine;
  const r = buildOurMeetings(mine, NINE_PM_ET_NOV_30);
  assert.equal(r.upcoming.length, 1, 'still 11/30 in New York');
  assert.equal(r.past.length, 0);
  assert.equal(callHappened({ [XF.callBookedAt]: '2026-11-30' }, NINE_PM_ET_NOV_30.getTime()), false, 'the call day is not over in New York');
  assert.equal(callHappened({ [XF.callBookedAt]: '2026-11-30' }, Date.parse('2026-12-01T06:00:00Z')), true);
});
