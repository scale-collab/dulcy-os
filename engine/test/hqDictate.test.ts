// HQ Chat dictation (Alex 2026-11-30: "can we add an option between Talk and Send like a microphone that
// is for dictating, so I can just speak what I want, like Claude / ChatGPT have it"). POST
// /hq/api/voice/dictate turns one clip into text for the message box: nothing is posted, sent or stored.
// Never calls a real service: OpenAI is a fake fetch. Covers auth (owner, member, view-as, client portal),
// the hourly limit, sizes and formats, empty audio, the on/off switch and that no chat message is made.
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
import { dictateByteLimit, dictateState } from '../src/hq/voice.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const JOSH_PW = 'josh long password 1';
let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
let conf: Config;

interface SttCall { model: string; fileName: string; fileType: string; fileSize: number }
let stt: SttCall[];
let heardText: string;
let sttStatus: number;
let other: string[];
const fakeFetch = (async (u: string | URL, init: RequestInit = {}) => {
  const href = String(u);
  if (href.endsWith('/v1/audio/transcriptions')) {
    const form = init.body as FormData;
    const file = form.get('file') as File;
    stt.push({ model: String(form.get('model')), fileName: file.name, fileType: file.type, fileSize: file.size });
    if (sttStatus !== 200) return new Response('{"error":"boom"}', { status: sttStatus });
    return new Response(JSON.stringify({ text: heardText, usage: { type: 'duration', seconds: 4 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  other.push(href);
  throw new Error(`unexpected fetch ${href}`);
}) as typeof fetch;

function makeCfg(env: Record<string, string> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', OPENAI_API_KEY: 'sk-test-dictate', ...env } as NodeJS.ProcessEnv),
    airtableApiKey: undefined, anthropicApiKey: undefined,
  };
}

interface Raw { status: number; body: any }
function call(method: string, p: string, opts: { body?: unknown; cookie?: string; origin?: string; headers?: Record<string, string> } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers.origin = opts.origin ?? `https://${host}`; }
    if (opts.cookie) headers.cookie = opts.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let body: any = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
async function login(email = 'alex@dulcy.io', password = PW) {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const body = JSON.stringify({ email, password });
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res); });
    req.on('error', reject); req.write(body); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
const clip = (bytes = 4000) => Buffer.alloc(bytes, 7).toString('base64');
const dictate = (cookie: string, over: Record<string, unknown> = {}, headers?: Record<string, string>) =>
  call('POST', '/hq/api/voice/dictate', { cookie, headers, body: { audio: clip(), mime: 'audio/webm;codecs=opus', seconds: 4, ...over } });
const messages = async () => Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n);
const uses = async (kind: string) => Number((await db.query(`SELECT count(*)::int AS n FROM hq_voice_uses WHERE kind=$1`, [kind])).rows[0].n);

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqdictate-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  conf = makeCfg();
  server = createServer(db, conf, { webDir, fetchImpl: fakeFetch });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  stt = []; other = []; heardText = 'Draft a follow-up for the Acme reply, keep it short.'; sttStatus = 200;
  if (skip) return;
  Object.assign(conf, makeCfg());
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_voice_uses RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', JOSH_PW, 'Josh');
});

test('dictation state: on with the OpenAI key alone (VOICE=on not needed); DICTATE=off; limits read and bounded', () => {
  const base = makeCfg();
  assert.equal(base.voiceOn, false, 'voice mode is off in this config');
  assert.deepEqual(dictateState(base, true), { on: true, reason: '', maxSeconds: 120, perHour: 60 }, 'default 2 minutes, 60 an hour');
  assert.match(dictateState(base, false).reason, /OPENAI_API_KEY/);
  assert.match(dictateState(makeCfg({ DICTATE: 'off' }), true).reason, /DICTATE=off/);
  const c = makeCfg({ DICTATE_MAX_SECONDS: '9999', DICTATE_PER_HOUR: '5' });
  assert.deepEqual([c.dictateMaxSeconds, c.dictatePerHour], [300, 5], 'a clip is never longer than 5 minutes');
  assert.ok(dictateByteLimit(base) < 25_000_000, "under OpenAI's file limit");
});

test('a dictation: transcribed with the voice model, text returned, nothing posted or sent', { skip }, async () => {
  const alex = await login();
  const st = await call('GET', '/hq/api/voice/status', { cookie: alex });
  assert.equal(st.status, 200);
  assert.equal(st.body.on, false, 'voice mode (Talk) is off here…');
  assert.deepEqual(st.body.dictate, { on: true, reason: '', maxSeconds: 120, perHour: 60 }, '…dictation is on (it needs only the OpenAI key)');
  const r = await dictate(alex);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { text: 'Draft a follow-up for the Acme reply, keep it short.' });
  assert.equal(stt.length, 1);
  assert.deepEqual([stt[0].model, stt[0].fileName, stt[0].fileType, stt[0].fileSize], [conf.openAiSttModel, 'clip.webm', 'audio/webm', 4000], 'the same speech-to-text model as voice mode');
  assert.equal(await messages(), 0, 'nothing is posted into a chat');
  assert.equal(other.length, 0, 'no other call (no chat model, no text to speech)');
  assert.equal(await uses('dictate'), 1, 'counted (time and length only)');
  assert.equal(await uses('turn'), 0, "dictation does not use voice mode's count");
  // iPhone Safari records mp4.
  assert.equal((await dictate(alex, { mime: 'audio/mp4' })).status, 200);
  assert.equal(stt[1].fileName, 'clip.mp4');
  // A 2-minute clip fits.
  assert.equal((await dictate(alex, { seconds: 120, audio: clip(120 * 16_000) })).status, 200);
});

test('empty audio and silence: a short message, nothing transcribed for an empty clip', { skip }, async () => {
  const alex = await login();
  assert.equal((await dictate(alex, { audio: '' })).status, 400);
  const tiny = await dictate(alex, { audio: clip(10) });
  assert.equal(tiny.status, 400);
  assert.match(tiny.body.error, /empty/);
  assert.equal(stt.length, 0, 'an empty clip is never sent');
  heardText = ' . ';
  const quiet = await dictate(alex);
  assert.deepEqual([quiet.status, quiet.body], [200, { text: '', empty: true }], 'silence: no words, the box is not touched');
  sttStatus = 500;
  const fail = await dictate(alex);
  assert.equal(fail.status, 502);
  assert.match(fail.body.error, /couldn't turn that into text/);
});

test('auth: signed in, same-site, owner and member allowed, view-as and client portal refused', { skip }, async () => {
  assert.equal((await dictate('')).status, 401);
  const alex = await login();
  assert.equal((await call('POST', '/hq/api/voice/dictate', { cookie: alex, origin: 'https://evil.example', body: { audio: clip(), mime: 'audio/webm', seconds: 3 } })).status, 403, 'cross-site refused');
  assert.equal((await dictate(alex, {}, { 'x-hq-view': 'member' })).status, 403, 'view as member is read only');
  assert.equal(stt.length, 0);
  const josh = await login('josh@dulcy.io', JOSH_PW);
  const j = await dictate(josh);
  assert.deepEqual([j.status, j.body.text], [200, heardText], 'a member (Josh) can dictate');
  await upsertUser(db, 'client@example.com', 'member', JOSH_PW, 'Client');
  await db.query(`UPDATE hq_users SET role='client', client_rec='recAAAAAAAAAAAAAA' WHERE email='client@example.com'`);
  const client = await login('client@example.com', JOSH_PW);
  const c = await dictate(client);
  assert.equal(c.status, 403, 'the client portal never reaches dictation');
  assert.equal((await call('GET', '/hq/api/voice/status', { cookie: client })).status, 403);
  assert.equal(stt.length, 1, 'only the member clip was transcribed');
});

test('limits: clip length, size, format, dictations per hour (per person)', { skip }, async () => {
  const alex = await login();
  assert.equal((await dictate(alex, { seconds: 121.5 })).status, 413);
  assert.equal((await dictate(alex, { audio: clip(dictateByteLimit(conf) + 10) })).status, 413);
  assert.equal((await dictate(alex, { mime: 'video/quicktime' })).status, 415);
  assert.equal((await dictate(alex, { seconds: undefined })).status, 400);
  assert.equal(stt.length, 0, 'nothing is transcribed (or paid) before the checks pass');

  conf.dictatePerHour = 2;
  assert.equal((await dictate(alex)).status, 200);
  assert.equal((await dictate(alex)).status, 200);
  const third = await dictate(alex);
  assert.equal(third.status, 429);
  assert.match(third.body.error, /2 dictations this hour/);
  assert.equal(stt.length, 2, 'the third clip is not sent');
  const josh = await login('josh@dulcy.io', JOSH_PW);
  assert.equal((await dictate(josh)).status, 200, 'the limit is per person');
});

test('off: DICTATE=off or no OpenAI key → the status says so (the button hides) and the route refuses', { skip }, async () => {
  const alex = await login();
  conf.dictateOn = false;
  const st = await call('GET', '/hq/api/voice/status', { cookie: alex });
  assert.equal(st.body.dictate.on, false);
  const r = await dictate(alex);
  assert.deepEqual([r.status, r.body.off], [503, true]);
  conf.dictateOn = true; conf.openAiApiKey = undefined;
  assert.match((await call('GET', '/hq/api/voice/status', { cookie: alex })).body.dictate.reason, /OPENAI_API_KEY/);
  assert.equal((await dictate(alex)).status, 503);
  assert.equal(stt.length, 0);
});
