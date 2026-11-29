// HQ voice call greeting (Alex, iPhone 2026-11-29: "When I call any agent, have them greet me: good
// morning / good afternoon / good evening, Alexander, what can I do to help, or variations of that, not
// exactly the same every time"). The picker (time of day in New York, the name, never one of the last 3)
// and POST /hq/api/voice/greet (saved as the agent's message, once per call, sound made ahead and kept).
// Never calls a real service: text to speech is a fake fetch.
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
import { AGENTS, type AgentName } from '../src/hq/agents.js';
import { _resetGreetings, greetingName, greetingPool, NO_REPEAT, pickGreeting, timeOfDay } from '../src/hq/voiceGreeting.js';

const AGENT_NAMES = Object.keys(AGENTS) as AgentName[];
/** A seeded random number generator (the same picks every run). */
function seeded(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

// ---------- the picker ----------
test('time of day is New York time: morning before 12, afternoon before 17, evening after (winter and summer time)', () => {
  // November: New York is UTC-5.
  assert.equal(timeOfDay(new Date('2026-11-29T05:00:00Z')), 'morning'); // 00:00
  assert.equal(timeOfDay(new Date('2026-11-29T16:59:00Z')), 'morning'); // 11:59
  assert.equal(timeOfDay(new Date('2026-11-29T17:00:00Z')), 'afternoon'); // 12:00
  assert.equal(timeOfDay(new Date('2026-11-29T21:59:00Z')), 'afternoon'); // 16:59
  assert.equal(timeOfDay(new Date('2026-11-29T22:00:00Z')), 'evening'); // 17:00
  assert.equal(timeOfDay(new Date('2026-11-30T04:59:00Z')), 'evening'); // 23:59
  // July: UTC-4 (not the server's clock or UTC).
  assert.equal(timeOfDay(new Date('2026-07-01T15:59:00Z')), 'morning'); // 11:59
  assert.equal(timeOfDay(new Date('2026-07-01T16:00:00Z')), 'afternoon'); // 12:00
  assert.equal(timeOfDay(new Date('2026-07-01T21:00:00Z')), 'evening'); // 17:00
});

test('the name: the owner is "Alexander"; members (Josh) their own first name', () => {
  assert.equal(greetingName({ name: 'Alex', email: 'alex@dulcy.io' }), 'Alexander');
  assert.equal(greetingName({ name: 'Alex Woung', email: 'alex@dulcy.io' }), 'Alexander');
  assert.equal(greetingName({ name: 'Alexander', email: 'a@dulcy.io' }), 'Alexander');
  assert.equal(greetingName({ name: 'Josh', email: 'josh@dulcy.io' }), 'Josh');
  assert.equal(greetingName({ name: 'josh smith', email: 'josh@dulcy.io' }), 'Josh');
  assert.equal(greetingName({ name: '', email: 'josh.smith@dulcy.io' }), 'Josh');
});

test('the pool: at least 10 per time of day, each with the name and its own time of day, plus each agent\'s own lines', () => {
  const word = { morning: /morning/i, afternoon: /afternoon/i, evening: /evening/i } as const;
  for (const agent of AGENT_NAMES) {
    for (const tod of ['morning', 'afternoon', 'evening'] as const) {
      const pool = greetingPool(agent, tod, 'Alexander');
      assert.ok(pool.length >= 10, `${agent} ${tod}: ${pool.length}`);
      assert.equal(new Set(pool).size, pool.length, 'no duplicates');
      for (const g of pool) {
        assert.ok(g.includes('Alexander'), g);
        assert.match(g, word[tod]);
        for (const other of Object.keys(word).filter((k) => k !== tod)) assert.doesNotMatch(g, word[other as keyof typeof word], `${g} says the wrong time of day`);
        assert.match(g, /[?!.]$/);
        assert.ok(g.length < 90, `short: ${g}`);
      }
    }
  }
  assert.ok(greetingPool('Atlas', 'afternoon', 'Alexander').includes('Good afternoon, Alexander. Want a quick read on the campaigns?'));
  assert.ok(greetingPool('Riley', 'morning', 'Josh').includes('Good morning, Josh. Anything broken I should look at?'));
  assert.ok(!greetingPool('Ada', 'morning', 'Alexander').some((g) => /campaigns\?/.test(g)), 'Atlas\'s lines are his own');
});

test('picking: never one of the last 3 for that agent, varied, and the right time of day and name', () => {
  for (const agent of AGENT_NAMES) {
    const rng = seeded(agent.length * 97);
    const said: string[] = []; // newest first
    const now = new Date('2026-11-29T14:00:00Z'); // 9:00 in New York
    for (let i = 0; i < 60; i++) {
      const { text, tod } = pickGreeting({ agent, name: 'Alexander', now, recent: said.slice(0, NO_REPEAT), rng });
      assert.equal(tod, 'morning');
      assert.ok(!said.slice(0, 3).includes(text), `${agent} repeated "${text}" within 3`);
      assert.match(text, /morning/i); assert.ok(text.includes('Alexander'));
      said.unshift(text);
    }
    assert.ok(new Set(said).size >= 8, `${agent}: varied (${new Set(said).size} different in 60 calls)`);
  }
  // The comparison ignores case and punctuation; an older greeting (4th back) may come again.
  const pool = greetingPool('Ada', 'evening', 'Josh');
  const recent = pool.slice(0, 3).map((t) => t.toUpperCase().replace(/[.,!?]/g, ''));
  for (let i = 0; i < 50; i++) assert.ok(!pool.slice(0, 3).includes(pickGreeting({ agent: 'Ada', name: 'Josh', now: new Date('2026-11-29T23:00:00Z'), recent, rng: seeded(i) }).text));
  assert.equal(pickGreeting({ agent: 'Ada', name: 'Josh', now: new Date('2026-11-29T23:00:00Z'), recent: [], rng: () => 0 }).text, pool[0]);
});

// ---------- the route ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db; let server: http.Server; let port = 0; let webDir: string; let conf: Config;
const at = { async list() { return []; }, async get() { return null; }, async create() { return 'recX'; }, async update() { /* no writes */ } };
let seen: any[][] = [];
const model: ChatModel = async (_s, _v, messages, _tools, _max, live) => {
  seen.push(messages.map((m) => ({ role: m.role, content: m.content })));
  const text = 'All three campaigns are fine today.\nSources: Airtable Campaigns';
  live?.onText?.(text);
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
};
interface Tts { input: string; voice: string; format: string; instructions: string }
let tts: Tts[] = [];
const fakeFetch = (async (u: string | URL, init: RequestInit = {}) => {
  const href = String(u);
  if (href.endsWith('/v1/audio/transcriptions')) return new Response(JSON.stringify({ text: 'How are the campaigns doing?' }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (href.endsWith('/v1/audio/speech')) {
    const j = JSON.parse(String(init.body));
    tts.push({ input: j.input, voice: j.voice, format: j.response_format, instructions: j.instructions });
    const mark = tts.length;
    const body = new ReadableStream<Uint8Array>({ async pull(c) { for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 5)); c.enqueue(new Uint8Array(4000).fill(mark)); } c.close(); } });
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/pcm' } });
  }
  throw new Error(`unexpected fetch ${href}`);
}) as typeof fetch;

function makeCfg(): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', VOICE: 'on', OPENAI_API_KEY: 'sk-test-voice' } as NodeJS.ProcessEnv),
    airtableApiKey: undefined, anthropicApiKey: undefined,
  };
}
function request(method: string, p: string, cookie: string, body?: unknown): Promise<{ status: number; type: string; text: string }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, cookie, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
async function login(email: string): Promise<string> {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res); });
    req.on('error', reject); req.write(JSON.stringify({ email, password: PW })); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
async function greet(cookie: string, body: Record<string, unknown>) {
  const r = await request('POST', '/hq/api/voice/greet', cookie, body);
  if (r.status !== 200 || !r.type.includes('ndjson')) return { status: r.status, lines: [] as any[], error: r.text };
  return { status: r.status, lines: r.text.trim().split('\n').map((l) => JSON.parse(l)), error: '' };
}
const audioBytes = (lines: any[]) => lines.filter((l) => 'audio' in l).reduce((n, l) => n + Buffer.from(l.audio, 'base64').length, 0);
let callN = 0;
const callId = () => `test-call-${Date.now().toString(36)}-${++callN}`;

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqvoicegreet-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  conf = makeCfg();
  server = createServer(db, conf, { at: at as any, chatModel: model, webDir, fetchImpl: fakeFetch });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => { if (!skip) { server.close(); await db.end(); } fs.rmSync(webDir, { recursive: true, force: true }); });
beforeEach(async () => {
  tts = []; seen = []; _resetGreetings();
  if (skip) return;
  Object.assign(conf, makeCfg());
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_voice_uses, hq_voice_greetings, hq_push_log RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
  await upsertUser(db, 'josh@dulcy.io', 'member', PW, 'Josh');
});

test('greet: Ada greets Alexander for the time of day, in her voice, saved as her first message in a new chat', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const { lines } = await greet(alex, { agent: 'Ada', callId: callId() });
  const g = lines[0];
  assert.equal(typeof g.greet, 'string');
  assert.ok(g.greet.includes('Alexander'), g.greet);
  assert.match(g.greet, new RegExp(timeOfDay(), 'i'));
  assert.ok(greetingPool('Ada', timeOfDay(), 'Alexander').includes(g.greet), 'from the pool, no model call');
  assert.ok(g.threadId > 0 && g.messageId > 0);
  // Its sound: PCM lines in Ada's voice with her speaking instructions, then the end.
  assert.equal(tts.length, 1);
  assert.deepEqual([tts[0].input, tts[0].voice, tts[0].format], [g.greet, 'marin', 'pcm']);
  assert.match(tts[0].instructions, /conversational/); assert.match(tts[0].instructions, /picking up a call/);
  assert.equal(audioBytes(lines), 12_000);
  assert.ok(lines.filter((l) => 'audio' in l).every((l) => l.part === 0 && Buffer.from(l.audio, 'base64').length <= 4800));
  assert.deepEqual(lines.slice(-2), [{ part: 0, end: true }, { audioEnd: true, parts: 1, rate: 24000 }]);
  // In the chat: the agent's message (the first in the chat).
  const msgs = (await db.query(`SELECT role, author, text FROM hq_chat_messages WHERE thread_id=$1 ORDER BY id`, [g.threadId])).rows;
  assert.deepEqual(msgs, [{ role: 'assistant', author: 'Ada', text: g.greet }]);
  const th = (await db.query(`SELECT agent, user_id, title FROM hq_chat_threads WHERE id=$1`, [g.threadId])).rows[0];
  assert.deepEqual(th, { agent: 'Ada', user_id: 1, title: '' });
  // Counted as one read-aloud (for the hourly limit and the cost).
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_voice_uses WHERE kind='speak'`)).rows[0].n), 1);
});

test('greet: once per call (a reconnect in the same call is not greeted again)', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const id = callId();
  const first = await greet(alex, { agent: 'Ada', callId: id });
  const again = await greet(alex, { agent: 'Ada', callId: id });
  assert.deepEqual(again.lines, [{ greet: null, again: true, threadId: first.lines[0].threadId }]);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages`)).rows[0].n), 1);
  assert.equal(tts.length, 1, 'no second sound');
  // At once twice (two tabs racing): still one greeting.
  const id2 = callId();
  const both = await Promise.all([greet(alex, { agent: 'Atlas', callId: id2 }), greet(alex, { agent: 'Atlas', callId: id2 })]);
  assert.equal(both.filter((r) => typeof r.lines[0]?.greet === 'string').length, 1);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE author='Atlas'`)).rows[0].n), 1);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_threads WHERE agent='Atlas'`)).rows[0].n), 1, 'no empty chat for the second ask');
});

test('greet: never one of that agent\'s last 3 to this person; Josh is greeted by his own name', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const said: string[] = [];
  for (let i = 0; i < 12; i++) {
    const { lines } = await greet(alex, { agent: 'Riley', callId: callId() });
    assert.ok(!said.slice(-3).includes(lines[0].greet), `call ${i + 1} repeated "${lines[0].greet}"`);
    said.push(lines[0].greet);
  }
  assert.ok(new Set(said).size >= 5, `varied: ${new Set(said).size} different in 12 calls`);
  assert.ok(said.every((t) => t.includes('Alexander')));
  const josh = await login('josh@dulcy.io');
  const j = await greet(josh, { agent: 'Riley', callId: callId() });
  assert.ok(j.lines[0].greet.includes('Josh') && !j.lines[0].greet.includes('Alexander'), j.lines[0].greet);
  // Owner-only agents stay owner-only.
  const ledger = await greet(josh, { agent: 'Ledger', callId: callId() });
  assert.equal(ledger.status, 403);
  // Josh may not greet into Alex's chat.
  const other = await greet(josh, { agent: 'Riley', callId: callId(), threadId: said.length && (await db.query(`SELECT id FROM hq_chat_threads WHERE user_id=1 LIMIT 1`)).rows[0].id });
  assert.equal(other.status, 404);
  assert.equal((await greet(alex, { agent: 'Ada' })).status, 400, 'a call id is needed');
});

test('greet: prepared ahead, the call speaks from memory (no text-to-speech wait) and says the prepared one', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const p = await request('POST', '/hq/api/voice/greet', alex, { agent: 'Atlas', prepare: true });
  assert.equal(p.status, 200); assert.deepEqual(JSON.parse(p.text), { prepared: true });
  assert.equal(tts.length, 1);
  assert.equal(tts[0].voice, 'ash', 'Atlas\'s own voice');
  // Asked again (another page with the button): nothing new is made.
  await request('POST', '/hq/api/voice/greet', alex, { agent: 'Atlas', prepare: true });
  assert.equal(tts.length, 1);
  const t0 = Date.now();
  const { lines } = await greet(alex, { agent: 'Atlas', callId: callId() });
  const ms = Date.now() - t0;
  assert.equal(lines[0].greet, tts[0].input, 'the prepared greeting is the one said');
  assert.equal(tts.length, 1, 'its sound came from memory');
  assert.equal(audioBytes(lines), 12_000);
  assert.ok(ms < 500, `answered in ${ms} ms`);
  // The next call gets a different greeting (the said one is not prepared again).
  const next = await greet(alex, { agent: 'Atlas', callId: callId() });
  assert.notEqual(next.lines[0].greet, lines[0].greet);
});

test('greet: in the chat given (or the latest with latest: true); the first spoken turn goes on in that chat', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  const first = await greet(alex, { agent: 'Ada', callId: callId() });
  const tid = first.lines[0].threadId;
  // latest: true (Call Ada before the page knew the chat) finds the same chat.
  const second = await greet(alex, { agent: 'Ada', callId: callId(), latest: true });
  assert.equal(second.lines[0].threadId, tid);
  const third = await greet(alex, { agent: 'Ada', callId: callId(), threadId: tid });
  assert.equal(third.lines[0].threadId, tid);
  assert.equal((await greet(alex, { agent: 'Atlas', callId: callId(), threadId: tid })).status, 409, 'not into another agent\'s chat');
  // A spoken turn in a chat that starts with greetings: the model still gets a conversation that starts with the person.
  const turn = await request('POST', '/hq/api/voice/turn', alex, { agent: 'Ada', threadId: tid, audio: Buffer.alloc(4000, 7).toString('base64'), mime: 'audio/wav', seconds: 2, speak: 'stream' });
  assert.equal(turn.status, 200);
  assert.ok(turn.text.includes('"done":true'), turn.text.slice(0, 300));
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].role, 'user');
  const msgs = (await db.query(`SELECT role, author FROM hq_chat_messages WHERE thread_id=$1 ORDER BY id`, [tid])).rows.map((r) => `${r.role}:${r.author}`);
  assert.deepEqual(msgs, ['assistant:Ada', 'assistant:Ada', 'assistant:Ada', 'user:Alex', 'assistant:Ada']);
});

test('greet: voice off says why; past the read-aloud limit the greeting is still saved and shown, just not spoken', { skip }, async () => {
  const alex = await login('alex@dulcy.io');
  conf.voiceOn = false;
  assert.equal((await greet(alex, { agent: 'Ada', callId: callId() })).status, 503);
  conf.voiceOn = true;
  conf.voiceTurnsPerHour = 1; // 2 read-alouds an hour
  await db.query(`INSERT INTO hq_voice_uses (user_id, kind, chars) VALUES (1,'speak',10), (1,'speak',10)`);
  const { lines } = await greet(alex, { agent: 'Ada', callId: callId() });
  assert.equal(typeof lines[0].greet, 'string');
  assert.equal(audioBytes(lines), 0);
  assert.deepEqual(lines.at(-1), { audioEnd: true, parts: 0, rate: 24000 });
  assert.equal(tts.length, 0);
});
