// HQ voice, streamed answers (Alex 2026-11-28, after his iPhone test: "As soon as it gets the answer back
// it should continue to talk through the sentence as it's being written instead of me sitting here
// waiting", and "It sounds very AI … I want it fluid, like how you can talk to ChatGPT"). The answer is
// streamed from the model, cut into sentences (SentenceChunker), each sentence is spoken at once
// (SpeechQueue, in order, the next made while one plays) and sent as PCM lines in the same NDJSON answer.
// Never calls a real service: the model is a fake that streams, OpenAI is a fake fetch.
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
import { VOICE_GUIDE, type ChatModel } from '../src/hq/chat.js';
import { LINK_NOTE, SentenceChunker, SpeechQueue, voiceStyle, type VoiceLine } from '../src/hq/voice.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Feed text to a chunker a few characters at a time; each piece with the position it came out at. */
function feed(text: string, step = 3, c = new SentenceChunker()): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  for (let i = 0; i < text.length; i += step) for (const t of c.push(text.slice(i, i + step))) out.push({ at: Math.min(text.length, i + step), text: t });
  for (const t of c.flush()) out.push({ at: -1, text: t });
  return out;
}

// ---------- the sentence chunker ----------
test('chunker: the first piece goes out as soon as the first sentence ends (and is at least 40 characters)', () => {
  const text = 'We have 12 replies today, 3 of them interested. The rest are out of office or not now. Want the names?';
  const out = feed(text);
  assert.equal(out[0].text, 'We have 12 replies today, 3 of them interested.');
  assert.ok(out[0].at > 0 && out[0].at <= text.indexOf('The') + 3, `first piece right after its sentence (at ${out[0].at})`);
  // "The rest … now." is 38 characters: it waits and goes out with the next sentence.
  assert.deepEqual(out.map((o) => o.text), ['We have 12 replies today, 3 of them interested.', 'The rest are out of office or not now. Want the names?']);
  // Short sentences wait for the next one (a piece is at least 40 characters), the end lets a short one go.
  assert.deepEqual(feed('Yes. It went out. Three campaigns are live right now, all fine. Ok.').map((o) => o.text), ['Yes. It went out. Three campaigns are live right now, all fine.', 'Ok.']);
});

test('chunker: abbreviations, numbers, initials, domains and list numbers do not end a sentence', () => {
  const out = feed('Dr. Smith from Acme Co. asked about 3.5% on dulcy.io for the U.S. team, e.g. the Jan. list. J. Smith wrote too, at 9 a.m. today. That is all.\n1. First item is the bounce rate on Acme\n2. Second item is the reply rate on Bolt', 4);
  assert.deepEqual(out.map((o) => o.text), [
    'Dr. Smith from Acme Co. asked about 3.5% on dulcy.io for the U.S. team, for example, the Jan. list.',
    'J. Smith wrote too, at 9 a.m. today. That is all.',
    'First item is the bounce rate on Acme Second item is the reply rate on Bolt', // two short list lines, one piece
  ]);
  // Whatever the step, the same pieces (the next character decides a sentence end).
  for (const step of [1, 2, 7, 50]) assert.deepEqual(feed('Dr. Smith wrote at 3.5% today, that is all fine. Then we stopped.', step).map((o) => o.text), ['Dr. Smith wrote at 3.5% today, that is all fine.', 'Then we stopped.'], `step ${step}`);
});

test('chunker: at most 250 characters a piece; a long sentence is cut at a comma or a space', () => {
  const long = `${'We looked at the campaign, '.repeat(14)}and it is fine`;
  const out = feed(long, 5);
  assert.ok(out.length >= 2);
  for (const o of out) assert.ok(o.text.length <= 250 && o.text.length >= 40, `${o.text.length} characters`);
  assert.ok(out[0].at > 0, 'the first cut goes out before the sentence ends');
  assert.equal(out.map((o) => o.text).join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' ').trim());
  const words = feed(`${'word '.repeat(80)}end.`, 9);
  for (const o of words) assert.ok(o.text.length <= 250);
});

test('chunker: the Sources line is never spoken, even written one character at a time; links become one note', () => {
  for (const step of [1, 3, 11]) {
    const out = feed('**12 replies** today, see [the inbox](https://hq.dulcy.io/#/inbox).\n- 3 interested, 2 booked so far this week\nSources: Airtable Emails. engine jobs, HQ task #4', step).map((o) => o.text);
    assert.deepEqual(out, ['12 replies today, see the inbox. 3 interested, 2 booked so far this week'], `step ${step}`);
  }
  assert.deepEqual(feed('Done.\n**Sources:** none').map((o) => o.text), ['Done.']);
  assert.deepEqual(feed('The source of the problem is the DNS record on the main domain.').map((o) => o.text), ['The source of the problem is the DNS record on the main domain.'], '"source" in a sentence is spoken');
  const links = feed('Here is the report: https://hq.dulcy.io/#/reports/12. And the sheet is www.example.com/x too. Anything else?').map((o) => o.text);
  assert.deepEqual(links, [`Here is the report. ${LINK_NOTE}`, 'And the sheet is too. Anything else?']);
  assert.equal(links.join(' ').split(LINK_NOTE).length - 1, 1, 'the note is said once per answer');
  assert.ok(!links.join(' ').match(/https?:|www\.|[*#`[\]]/), 'no address or markdown read out');
});

// ---------- the speech queue ----------
test('speech queue: pieces come out in order even when a later one is ready first; the next is made while one plays; at most 2 at a time', async () => {
  const lines: VoiceLine[] = [];
  let running = 0; let most = 0; const started: string[] = [];
  const q = new SpeechQueue(async (text, onBytes) => {
    started.push(text); running++; most = Math.max(most, running);
    const n = Number(text.slice(-1));
    await sleep(n === 0 ? 60 : 10); // piece 0 is the slowest
    onBytes(new Uint8Array(3000).fill(n + 1)); await sleep(5); onBytes(new Uint8Array(3000).fill(n + 1));
    running--;
  }, (l) => lines.push(l));
  for (let i = 0; i < 4; i++) q.add(`piece ${i}`);
  assert.deepEqual(started, ['piece 0', 'piece 1'], 'piece 1 is made while piece 0 is still going; no more ahead');
  await q.done();
  assert.ok(most <= 2);
  const audio = lines.filter((l): l is { part: number; audio: string } => 'audio' in l);
  assert.deepEqual([...new Set(audio.map((l) => l.part))], [0, 1, 2, 3], 'in order');
  for (const l of audio) assert.ok(Buffer.from(l.audio, 'base64').every((b) => b === l.part + 1), 'each line holds its own piece');
  assert.deepEqual(lines.filter((l) => 'end' in l).map((l) => (l as any).part), [0, 1, 2, 3]);
  assert.equal(q.chars, 'piece 0'.length * 4);
});

test('speech queue: cancel stops the running speech and starts no more; a failed piece is skipped once with a note', async () => {
  const lines: VoiceLine[] = []; const started: string[] = []; const aborted: string[] = [];
  const q = new SpeechQueue(async (text, onBytes, signal) => {
    started.push(text);
    onBytes(new Uint8Array(6000));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 200);
      signal.addEventListener('abort', () => { clearTimeout(t); aborted.push(text); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
  }, (l) => lines.push(l));
  for (let i = 0; i < 5; i++) q.add(`piece ${i}`);
  await sleep(30);
  q.cancel();
  q.add('piece 5');
  await q.done();
  assert.deepEqual(started, ['piece 0', 'piece 1'], 'nothing more is spoken (or paid for) after cancel');
  assert.deepEqual(aborted.sort(), ['piece 0', 'piece 1'], 'the running requests are stopped');
  const n = lines.length; await sleep(250);
  assert.equal(lines.length, n, 'no more lines after cancel');
  assert.ok(!lines.some((l) => 'end' in l || 'failed' in l));

  const lines2: VoiceLine[] = [];
  const q2 = new SpeechQueue(async (text, onBytes) => { if (text !== 'ok 1') throw new Error('HTTP 500'); onBytes(new Uint8Array(10)); }, (l) => lines2.push(l));
  for (const t of ['bad 0', 'ok 1', 'bad 2']) q2.add(t);
  await q2.done();
  assert.deepEqual(lines2.map((l) => Object.keys(l).sort().join(',')), ['failed,part', 'speakError', 'audio,part', 'end,part', 'failed,part']);
});

test('the voice instructions ask for a natural, conversational delivery (not an announcer) in the agent\'s persona', () => {
  const s = voiceStyle('Ada');
  assert.match(s, /Ada/);
  assert.match(s, /conversational/i);
  assert.match(s, /not an announcer/i);
  assert.match(s, /web addresses/);
  assert.match(VOICE_GUIDE, /1 to 3 short spoken sentences unless he asks for more/);
  assert.match(VOICE_GUIDE, /no lists, tables, headings, markdown/);
  assert.match(VOICE_GUIDE, /I've put the link in the chat/);
});

// ---------- the streamed route ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
let db: Db; let server: http.Server; let port = 0; let webDir: string; let conf: Config;

const at = { async list() { return []; }, async get() { return null; }, async create() { return 'recX'; }, async update() { /* no writes */ } };
/** What the fake model writes, round by round, and how fast. */
let rounds: { text: string; tool?: boolean }[];
const ANSWER = 'All three campaigns are running fine today. Acme has 12 replies, 3 of them interested. Bolt is at 1.8% bounce, which is fine.\nSources: Airtable Campaigns';
let charDelay = 1;
let modelDone = 0;
const model: ChatModel = async (_s, _v, _m, _tools, _max, live) => {
  const r = rounds.shift() ?? { text: 'No more.' };
  if (live?.onText) for (let i = 0; i < r.text.length; i += 4) { live.onText(r.text.slice(i, i + 4)); if (charDelay) await sleep(charDelay); }
  modelDone++;
  if (r.tool) return { content: [{ type: 'text', text: r.text }, { type: 'tool_use', id: 'tu1', name: 'list_clients', input: {} }], stop_reason: 'tool_use' };
  return { content: [{ type: 'text', text: r.text }], stop_reason: 'end_turn' };
};
interface Tts { input: string; voice: string; format: string; instructions: string; aborted: boolean }
let tts: Tts[];
let ttsDelay = 5;
const fakeFetch = (async (u: string | URL, init: RequestInit = {}) => {
  const href = String(u);
  if (href.endsWith('/v1/audio/transcriptions')) return new Response(JSON.stringify({ text: 'How are the campaigns doing?' }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (href.endsWith('/v1/audio/speech')) {
    const j = JSON.parse(String(init.body));
    const call: Tts = { input: j.input, voice: j.voice, format: j.response_format, instructions: j.instructions, aborted: false };
    tts.push(call);
    const mark = tts.length; // every byte of the n-th piece is n: the order can be checked at the other end
    const signal = init.signal as AbortSignal | undefined;
    signal?.addEventListener('abort', () => { call.aborted = true; }, { once: true });
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        for (let i = 0; i < 3; i++) {
          await sleep(ttsDelay);
          if (signal?.aborted) { c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
          c.enqueue(new Uint8Array(2400).fill(mark));
        }
        c.close();
      },
    });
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
async function login(): Promise<string> {
  const r = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/auth/login', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res); });
    req.on('error', reject); req.write(JSON.stringify({ email: 'alex@dulcy.io', password: PW })); req.end();
  });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}
/** A streamed voice turn; stopAfter: hang up (like a barge-in) once this many audio lines arrived. */
function streamTurn(cookie: string, stopAfter = 0): Promise<{ lines: any[]; firstAudioMs: number | null }> {
  return new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const data = JSON.stringify({ agent: 'Ada', audio: Buffer.alloc(4000, 7).toString('base64'), mime: 'audio/wav', seconds: 2, speak: 'stream', ttfa: 1234 });
    const t0 = Date.now(); let firstAudioMs: number | null = null;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/hq/api/voice/turn', headers: { host, cookie, origin: `https://${host}`, 'content-type': 'application/json' } }, (res) => {
      let rest = ''; const lines: any[] = []; let audio = 0;
      const done = () => resolve({ lines, firstAudioMs });
      res.on('data', (c: Buffer) => {
        rest += c.toString('utf8');
        let i: number;
        while ((i = rest.indexOf('\n')) >= 0) {
          const l = JSON.parse(rest.slice(0, i)); rest = rest.slice(i + 1); lines.push(l);
          if ('audio' in l) { audio++; if (firstAudioMs === null) firstAudioMs = Date.now() - t0; }
          if (stopAfter && audio >= stopAfter) { req.destroy(); done(); return; }
        }
      });
      res.on('end', done);
      res.on('error', () => done());
    });
    req.on('error', (e) => { if (!stopAfter) reject(e); });
    req.write(data); req.end();
  });
}

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqvoicestream-'));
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
  tts = []; charDelay = 1; ttsDelay = 5; modelDone = 0;
  rounds = [{ text: ANSWER }];
  if (skip) return;
  Object.assign(conf, makeCfg());
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_user_events, hq_chat_threads, hq_chat_messages, hq_voice_uses, hq_push_log RESTART IDENTITY CASCADE');
  await upsertUser(db, 'Alex@dulcy.io', 'owner', PW, 'Alex');
});

test('streamed turn: text as it is written, each sentence spoken at once and in order, then done and audioEnd', { skip }, async () => {
  const alex = await login();
  const { lines } = await streamTurn(alex);
  assert.deepEqual(lines[0], { heard: 'How are the campaigns doing?' });
  const kinds = lines.map((l) => ('heard' in l ? 'heard' : 'text' in l ? 'text' : 'audio' in l ? 'audio' : 'end' in l ? 'end' : 'done' in l ? 'done' : 'audioEnd' in l ? 'audioEnd' : Object.keys(l).join()));
  assert.ok(!kinds.includes('error') && !kinds.includes('speakError'), kinds.join(' '));
  // The text arrives piece by piece, and the first sound comes before the model has finished writing.
  const texts = lines.filter((l) => 'text' in l).map((l) => l.text);
  assert.ok(texts.length > 10);
  assert.equal(texts.join(''), ANSWER, 'the whole answer, as written');
  assert.ok(kinds.indexOf('audio') < kinds.lastIndexOf('text'), 'speaking starts while the answer is still being written');
  // Three pieces (one per sentence), spoken in order with Ada's voice and the natural-delivery instructions, as PCM.
  assert.deepEqual(tts.map((t) => t.input), ['All three campaigns are running fine today.', 'Acme has 12 replies, 3 of them interested.', 'Bolt is at 1.8% bounce, which is fine.']);
  assert.ok(tts.every((t) => t.voice === 'marin' && t.format === 'pcm' && /conversational/.test(t.instructions)));
  const audio = lines.filter((l) => 'audio' in l);
  assert.deepEqual([...new Set(audio.map((l) => l.part))], [0, 1, 2]);
  for (const l of audio) assert.ok(Buffer.from(l.audio, 'base64').every((b) => b === l.part + 1), 'each piece\'s own sound, in order');
  assert.equal(audio.reduce((n, l) => n + Buffer.from(l.audio, 'base64').length, 0), 3 * 3 * 2400, 'every byte arrives');
  const done = lines.find((l) => l.done);
  assert.equal(done.speak, 'All three campaigns are running fine today. Acme has 12 replies, 3 of them interested. Bolt is at 1.8% bounce, which is fine.');
  assert.deepEqual(lines[lines.length - 1], { audioEnd: true, parts: 3, rate: 24000 });
  // Saved in the chat like before; the read-aloud is counted once, with the characters spoken.
  const msgs = (await db.query(`SELECT role, text FROM hq_chat_messages ORDER BY id`)).rows;
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant']);
  assert.match(msgs[1].text, /Sources: Airtable Campaigns/);
  const uses = (await db.query(`SELECT kind, chars FROM hq_voice_uses ORDER BY id`)).rows;
  assert.deepEqual(uses, [{ kind: 'turn', chars: null }, { kind: 'speak', chars: tts.reduce((n, t) => n + t.input.length, 0) }]);
});

test('streamed turn with a look-up: the short lead-in is spoken while the look-up runs, and saved with the answer', { skip }, async () => {
  const alex = await login();
  rounds = [{ text: 'Let me check the clients.', tool: true }, { text: 'You have 5 active clients right now, plus Dulcy itself.\nSources: Airtable Workspace IDs' }];
  const { lines } = await streamTurn(alex);
  assert.deepEqual(tts.map((t) => t.input), ['Let me check the clients.', 'You have 5 active clients right now, plus Dulcy itself.'], 'the lead-in is a piece of its own, said first');
  const text = lines.filter((l) => 'text' in l).map((l) => l.text).join('');
  assert.ok(text.startsWith('Let me check the clients.\n\nYou have 5'), 'the screen shows the two parts apart');
  const saved = (await db.query(`SELECT text FROM hq_chat_messages WHERE role='assistant'`)).rows[0].text;
  assert.equal(saved, 'Let me check the clients.\n\nYou have 5 active clients right now, plus Dulcy itself.\nSources: Airtable Workspace IDs');
  assert.equal(lines.find((l) => l.done).speak, 'Let me check the clients. You have 5 active clients right now, plus Dulcy itself.');
});

test('streamed turn: hanging up (barge-in) stops the speech; nothing more is made; the answer is still saved', { skip }, async () => {
  const alex = await login();
  rounds = [{ text: 'First, the Acme campaign is doing well this week. Second, the Bolt campaign needs a new list soon. Third, the Crest campaign is paused for bounces. Fourth, Dulcy itself has two new replies. Fifth, nothing else is waiting on you.\nSources: Airtable Campaigns' }];
  charDelay = 3; ttsDelay = 30;
  const { lines } = await streamTurn(alex, 1);
  assert.equal(lines.filter((l) => 'audio' in l).length, 1);
  const startedAtHangUp = tts.length;
  assert.ok(startedAtHangUp <= 2, `at most the playing piece and the next were started (${startedAtHangUp})`);
  for (let i = 0; i < 100 && modelDone < 1; i++) await sleep(20);
  await sleep(150);
  assert.equal(tts.length, startedAtHangUp, 'no new speech after the hang-up, though three more sentences were written');
  assert.ok(tts.every((t) => t.aborted), 'the running speech requests were stopped');
  const msgs = (await db.query(`SELECT role FROM hq_chat_messages ORDER BY id`)).rows.map((r) => r.role);
  assert.deepEqual(msgs, ['user', 'assistant'], 'the answer is in the chat');
  const uses = (await db.query(`SELECT kind FROM hq_voice_uses ORDER BY id`)).rows.map((r) => r.kind);
  assert.deepEqual(uses, ['turn', 'speak']);
});

test('time to first audio: the first sound goes out right after the first sentence, not after the whole answer', { skip }, async () => {
  const alex = await login();
  // 4 characters every 15 ms: the whole answer takes ~0.5 s to write; the first sentence ~0.17 s.
  charDelay = 15;
  const { lines, firstAudioMs } = await streamTurn(alex);
  const firstTextAt = lines.findIndex((l) => 'text' in l);
  assert.ok(firstTextAt > 0 && firstAudioMs !== null);
  assert.ok(firstAudioMs! < 450, `first audio after ${firstAudioMs} ms (the answer took ~500 ms to write)`);
});
