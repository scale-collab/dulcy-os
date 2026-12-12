// Urgent phone calls (Alex 2026-11-29). Fake Twilio (a fake fetch: nothing leaves the machine) and fake text to
// speech. Checks: only URGENT_CALL_TO is ever called or texted; each item calls once; 3 an hour / 10 a day; quiet
// hours hold the call (system down does not wait); the test call is owner-only; the signed audio link expires; the
// Twilio status webhook needs a valid signature; the "ready to sign" check is conservative; off = nothing.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServer } from '../src/http.js';
import { upsertUser } from '../src/hq/auth.js';
import { saveReport } from '../src/hq/reports.js';
import { EMAILS, EF, BK } from '../src/agents/emailsFields.js';
import {
  URGENT_LIMITS, TEST_TEXT, audioLinkOk, audioSig, audioUrl, callText, callTwiml, createTwilio, inQuiet, isAlexNumber, outcomeOf, quietEndsAt, scrub, smsText,
  systemDownItems, twilioSignature, urgentTick, UrgentRefused, type UrgentDeps,
} from '../src/hq/urgentCalls.js';
import { queueUrgent, readyToSign, ownWords, urgentState } from '../src/hq/urgentQueue.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
const OWNER = 'owner@example.com', MEMBER = 'member@example.com';
// Fake values only (555 numbers, made-up SID and token).
const ALEX = '+15550002222', FROM = '+15550001111', OTHER = '+15550003333';
const SID = `AC${'a'.repeat(32)}`, TOKEN = 'test-auth-token-0123456789';
const URGENT_ENV = { URGENT_CALLS: 'on', TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: FROM, URGENT_CALL_TO: ALEX };
function cfg(over: Record<string, string> = URGENT_ENV, extra: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ...over } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...extra };
}

// ---------- fakes ----------
interface Sent { kind: 'call' | 'sms' | 'get'; to: string; from: string; twiml: string; body: string; status: string; auth: string; url: string }
let sent: Sent[];
let twilioFails = false;
let callSeq = 0;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = String(input);
  assert.ok(u.startsWith('https://api.twilio.com/2010-04-01/Accounts/'), `only Twilio's API: ${u}`);
  const f = new URLSearchParams(String(init?.body ?? ''));
  const auth = String((init?.headers as Record<string, string>)?.authorization ?? '');
  if (init?.method === 'GET') {
    sent.push({ kind: 'get', to: '', from: '', twiml: '', body: '', status: '', auth, url: u });
    return new Response(JSON.stringify({ status: 'no-answer', duration: '0' }), { status: 200 });
  }
  const kind = u.endsWith('/Calls.json') ? 'call' : 'sms';
  sent.push({ kind, to: f.get('To') ?? '', from: f.get('From') ?? '', twiml: f.get('Twiml') ?? '', body: f.get('Body') ?? '', status: f.get('StatusCallback') ?? '', auth, url: u });
  if (twilioFails && kind === 'call') return new Response(JSON.stringify({ code: 21211, message: `The 'To' number ${ALEX} is not a valid phone number.` }), { status: 400 });
  const sid = (kind === 'call' ? 'CA' : 'SM') + (++callSeq).toString(16).padStart(32, '0');
  return new Response(JSON.stringify({ sid, status: 'queued' }), { status: 201 });
}) as typeof fetch;
let spoken: { text: string; agent: string }[];
let ttsFails = false;
const deps: UrgentDeps = {
  twilioFetch: fakeFetch,
  tts: async (text, agent) => { spoken.push({ text, agent }); if (ttsFails) throw new Error('OpenAI text to speech: HTTP 500'); return new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]); },
};

let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
const C = cfg();
function call(method: string, p: string, opts: { body?: unknown; cookie?: string; host?: string; raw?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const host = opts.host ?? `127.0.0.1:${port}`;
    const data = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
    if (data !== undefined) { headers['content-type'] ??= 'application/json'; headers.origin = `https://${host}`; headers['content-length'] = String(Buffer.byteLength(data)); }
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
async function login(email: string) {
  const r = await call('POST', '/hq/api/auth/login', { body: { email, password: PW } });
  return ([] as string[]).concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-hq_session=')) ?? '';
}

// Mon 30 Nov 2026, New York is UTC-5.
const NOON = new Date('2026-11-30T17:00:00.000Z');       // 12:00 ET
const LATE = new Date('2026-12-01T04:30:00.000Z');       // 23:30 ET (quiet hours)
const MORNING = new Date('2026-12-01T12:01:00.000Z');    // 07:01 ET
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);
const item = (key: string, over: Partial<Parameters<typeof queueUrgent>[2]> = {}) => ({
  type: 'ready_to_sign' as const, agent: 'Echo', key, ref: 'recEMAIL000000001', link: 'thread/recEMAIL000000001',
  what: 'Jane Doe at Acme says they are ready to sign and want to get started', need: 'They need the contract and onboarding next', ...over,
});
const rows = async () => (await db.query(`SELECT id, type, status, call_status, call_sid, sms_status, audio, error, call_after FROM hq_urgent_calls ORDER BY id`)).rows;

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqurgent-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Dulcy HQ</title>');
  if (skip) return;
  db = createPool(url!); await migrate(db);
  server = createServer(db, C, { webDir, urgent: deps, pushSender: async () => ({ statusCode: 201 }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});
after(async () => {
  if (!skip) { server.close(); await db.end(); }
  fs.rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  sent = []; spoken = []; twilioFails = false; ttsFails = false;
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_login_attempts, hq_reports, jobs, hq_push_watch, hq_push_seen, hq_push_log, hq_urgent_calls, hq_urgent_settings, hq_urgent_audio, hq_draft_events RESTART IDENTITY CASCADE');
  await upsertUser(db, OWNER, 'owner', PW, 'Owner');
  await upsertUser(db, MEMBER, 'member', PW, 'Member');
});

// ---------- pure ----------
test('urgentState: off without URGENT_CALLS=on or any Twilio value; never shows a value or number', () => {
  assert.equal(urgentState(cfg()).on, true);
  const off = urgentState(cfg({ ...URGENT_ENV, URGENT_CALLS: '' }));
  assert.equal(off.on, false); assert.match(off.reason, /URGENT_CALLS=on/);
  for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_FROM', 'URGENT_CALL_TO'] as const) {
    const s = urgentState(cfg({ ...URGENT_ENV, [k]: '' }));
    assert.equal(s.on, false, k); assert.ok(s.missing.some((m) => m.startsWith(k)), k);
  }
  assert.equal(urgentState(cfg({ ...URGENT_ENV, TWILIO_AUTH_TOKEN: '' })).on, false, 'needs a token or an API key');
  assert.equal(urgentState(cfg({ ...URGENT_ENV, TWILIO_AUTH_TOKEN: '', TWILIO_API_KEY_SID: `SK${'b'.repeat(32)}`, TWILIO_API_KEY_SECRET: 'k'.repeat(32) })).on, true, 'an API key pair works');
  assert.equal(urgentState(cfg({ ...URGENT_ENV, URGENT_CALL_TO: '5550002222' })).on, false, 'not +E.164');
  assert.equal(urgentState(cfg({ ...URGENT_ENV, URGENT_CALL_TO: FROM })).on, false, 'never the Twilio number itself');
  assert.equal(urgentState(cfg({ ...URGENT_ENV, URGENT_CALL_TO: '+1 (555) 000-2222' })).on, true, 'spaces and brackets are dropped');
  const text = JSON.stringify([urgentState(cfg({ ...URGENT_ENV, URGENT_CALLS: '' })), urgentState(cfg({ ...URGENT_ENV, TWILIO_FROM: '' }))]);
  for (const secret of [ALEX, FROM, SID, TOKEN]) assert.ok(!text.includes(secret), 'no value in the state');
});

test('quiet hours (New York): 22:00-07:00 wraps midnight; the call comes at 07:00', () => {
  const q = { quietStart: '22:00', quietEnd: '07:00' };
  assert.equal(inQuiet(NOON, q), false);
  assert.equal(inQuiet(LATE, q), true);
  assert.equal(inQuiet(new Date('2026-12-01T11:59:00Z'), q), true, '06:59');
  assert.equal(inQuiet(new Date('2026-12-01T12:00:00Z'), q), false, '07:00');
  assert.equal(inQuiet(new Date('2026-12-01T03:00:00Z'), q), true, '22:00');
  assert.equal(inQuiet(new Date('2026-12-01T02:59:00Z'), q), false, '21:59');
  assert.equal(quietEndsAt(LATE, q).toISOString(), '2026-12-01T12:00:00.000Z', '23:30 → 07:00 next morning');
  assert.equal(quietEndsAt(new Date('2026-12-01T09:00:00Z'), q).toISOString(), '2026-12-01T12:00:00.000Z', '04:00 → 07:00 the same morning');
  assert.equal(quietEndsAt(new Date('2026-07-01T05:00:00Z'), q).toISOString(), '2026-07-01T11:00:00.000Z', 'summer time: 07:00 EDT');
  assert.equal(quietEndsAt(NOON, q).getTime(), NOON.getTime(), 'not quiet: now');
  assert.equal(inQuiet(NOON, { quietStart: '09:00', quietEnd: '17:00' }), true, 'a daytime window');
  assert.equal(inQuiet(LATE, { quietStart: '00:00', quietEnd: '00:00' }), false, 'start = end: no quiet hours');
});

test('words: the call, the text and the TwiML', () => {
  const t = callText('Echo', 'Jane at Acme says they are ready to sign', 'They need the contract next');
  assert.equal(t, "Hey Alexander, it's Echo. Jane at Acme says they are ready to sign. They need the contract next. I've put the details in HQ.");
  assert.match(callText('nobody', 'x happened', 'y'), /^Hey Alexander, it's Ada\./);
  // Every text reads cleanly on a phone (Alex 2026-12-01): who / what, a blank line, "• " items, a blank line, the link.
  const s = smsText('Echo', 'Jane at Acme says they are ready to sign.', 'https://hq.dulcy.io/#/thread/recEMAIL000000001', { head: 'Ready to sign', need: 'They need the contract next.' });
  assert.equal(s, 'Echo: Ready to sign\n\n• Jane at Acme says they are ready to sign\n• They need the contract next\n\nDetails in HQ: https://hq.dulcy.io/#/thread/recEMAIL000000001');
  assert.ok(smsText('Echo', 'x'.repeat(1000), 'https://hq.dulcy.io/#/today').length <= 480);
  const play = callTwiml({ audioUrl: 'https://engine.dulcy.io/twilio/audio/abc.mp3?e=1&s=x', text: 'hi' });
  assert.match(play, /<Play>https:\/\/engine\.dulcy\.io\/twilio\/audio\/abc\.mp3\?e=1&amp;s=x<\/Play>/, 'the & is escaped');
  assert.doesNotMatch(play, /<Say/);
  assert.match(play, /^<\?xml[^>]*><Response><Pause length="3"\/><Play>/, 'a 3-second pause before speaking (Alex 2026-11-29)');
  assert.equal(play.match(/<Play>/g)?.length, 2, 'said twice');
  const say = callTwiml({ audioUrl: null, text: 'Tom & Jerry <script>' });
  assert.match(say, /<Say voice="Polly\.Joanna-Neural" language="en-US">Tom &amp; Jerry &lt;script&gt;<\/Say>/);
  assert.equal(scrub(`The 'To' number ${ALEX} is bad for ${SID}`), "The 'To' number [number] is bad for [id]");
  assert.equal(outcomeOf('called', 'completed'), 'answered');
  assert.equal(outcomeOf('called', 'no-answer'), 'no_answer');
  assert.equal(outcomeOf('called', 'busy'), 'no_answer');
  assert.equal(outcomeOf('failed', null), 'failed');
  assert.equal(outcomeOf('held', null), 'waiting');
});

test('ready to sign is conservative: Echo\'s flag + buying words in the prospect\'s own words, no stop or "not yet"', () => {
  const yes = { ready_to_sign: true, intent: 'Interested', action: 'reply' };
  assert.equal(readyToSign(yes, "We're ready to sign. Send over the contract and we'll get started."), true);
  assert.equal(readyToSign(yes, 'Let\'s move forward. Where do I sign?'), true);
  assert.equal(readyToSign(yes, 'Sounds great, how do we get started? Happy to onboard next week.'), true);
  assert.equal(readyToSign({ ...yes, ready_to_sign: false }, "We're ready to sign."), false, 'Echo did not say so');
  assert.equal(readyToSign(yes, 'Sounds interesting, can we talk Tuesday?'), false, 'no buying words');
  assert.equal(readyToSign(yes, "We're not ready to sign yet, maybe next quarter."), false, 'not yet');
  assert.equal(readyToSign(yes, 'Please unsubscribe me. Not signing anything.'), false, 'stop');
  assert.equal(readyToSign({ ...yes, intent: 'Not Interested' }, 'ready to sign'), false);
  assert.equal(readyToSign({ ...yes, action: 'skip' }, 'ready to sign'), false);
  assert.equal(readyToSign(yes, 'Can you send more info?\n\nOn Mon, Nov 30, Alex wrote:\n> Ready to get started? Reply stop to unsubscribe.'), false, 'our quoted email does not count');
  assert.equal(readyToSign(yes, "Let's do it, send the contract.\n\nOn Mon, Nov 30, Alex wrote:\n> Reply stop to unsubscribe."), true, 'a quoted footer does not block a real yes');
  assert.equal(ownWords('Yes!\n> quoted'), 'Yes!');
});

test('Riley "system down": a stuck queue or a core job failing 3+ times with no success; one per kind per day', () => {
  const ok = { waiting: 0, oldestWaitMin: 0, finished15: 3, runningLive: 0 };
  assert.deepEqual(systemDownItems(ok, [], '2026-11-30'), []);
  const stuck = systemDownItems({ waiting: 4, oldestWaitMin: 22, finished15: 0, runningLive: 0 }, [], '2026-11-30');
  assert.equal(stuck.length, 1); assert.equal(stuck[0].key, 'system-down:queue:2026-11-30'); assert.match(stuck[0].what, /4 jobs have been waiting 22 minutes/);
  assert.deepEqual(systemDownItems({ waiting: 4, oldestWaitMin: 22, finished15: 0, runningLive: 1 }, [], '2026-11-30'), [], 'a job is running: busy, not down');
  assert.deepEqual(systemDownItems({ waiting: 4, oldestWaitMin: 22, finished15: 2, runningLive: 0 }, [], '2026-11-30'), [], 'jobs still finish');
  const fail = systemDownItems(ok, [{ kind: 'reply.send', failed: 3, succeeded: 0, error: 'x' }, { kind: 'sean.draft', failed: 5, succeeded: 1, error: '' }, { kind: 'leadlist.verify', failed: 9, succeeded: 0, error: '' }], '2026-11-30');
  assert.deepEqual(fail.map((x) => x.key), ['system-down:reply.send:2026-11-30'], 'one success clears it; not a core job: no call');
  assert.match(fail[0].what, /Sending replies failed 3 times/);
});

test('signed audio link: valid for 15 minutes, any change or expiry is refused', () => {
  const id = randomBytes(16).toString('hex');
  const now = Date.parse('2026-11-30T17:00:00Z');
  const exp = Math.floor(now / 1000) + 15 * 60;
  const sig = audioSig(C, id, exp);
  assert.equal(audioLinkOk(C, id, String(exp), sig, now), true);
  assert.equal(audioLinkOk(C, id, String(exp), sig, now + 15 * 60_000 + 1_000), false, 'expired');
  assert.equal(audioLinkOk(C, id, String(exp + 1), sig, now), false, 'another expiry');
  assert.equal(audioLinkOk(C, id.replace(/^./, id[0] === 'a' ? 'b' : 'a'), String(exp), sig, now), false, 'another id');
  assert.equal(audioLinkOk(C, id, String(exp), `${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`, now), false, 'another signature');
  const far = Math.floor(now / 1000) + 3 * 3600;
  assert.equal(audioLinkOk(C, id, String(far), audioSig(C, id, far), now), false, 'a link longer than 15 minutes is never valid');
  assert.equal(audioLinkOk(cfg({ ...URGENT_ENV, ENGINE_SECRET: 'y'.repeat(40) }), id, String(exp), sig, now), false, 'another server secret');
  assert.match(audioUrl(C, id, exp), new RegExp(`^https://engine\\.dulcy\\.io/twilio/audio/${id}\\.mp3\\?e=${exp}&s=`));
});

test('Twilio: only URGENT_CALL_TO is ever called or texted; anything else is refused before a request', async () => {
  const tw = createTwilio(C, fakeFetch);
  await assert.rejects(tw.call(OTHER, '<Response/>', 'https://engine.dulcy.io/twilio/status'), UrgentRefused);
  await assert.rejects(tw.sms(OTHER, 'hi'), UrgentRefused);
  await assert.rejects(tw.call(`${ALEX} `, '<Response/>', 'x'), UrgentRefused, 'not even with a space');
  await assert.rejects(createTwilio(cfg({ ...URGENT_ENV, URGENT_CALLS: 'off' }), fakeFetch).call(ALEX, '<Response/>', 'x'), UrgentRefused, 'off = nothing');
  assert.equal(sent.length, 0, 'no request was made');
  assert.equal(isAlexNumber(C, ALEX), true);
  assert.equal(isAlexNumber(C, FROM), false);
  await tw.call(ALEX, '<Response/>', 'https://engine.dulcy.io/twilio/status');
  assert.equal(sent.length, 1); assert.equal(sent[0].to, ALEX); assert.equal(sent[0].from, FROM);
  assert.equal(sent[0].auth, `Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
  const key = createTwilio(cfg({ ...URGENT_ENV, TWILIO_API_KEY_SID: `SK${'b'.repeat(32)}`, TWILIO_API_KEY_SECRET: 'k'.repeat(32) }), fakeFetch);
  await key.sms(ALEX, 'x');
  assert.equal(sent[1].auth, `Basic ${Buffer.from(`SK${'b'.repeat(32)}:${'k'.repeat(32)}`).toString('base64')}`, 'API key auth');
  assert.ok(sent[1].url.includes(`/Accounts/${SID}/Messages.json`));
});

test('Twilio signature: computed like Twilio (URL + sorted params), a changed param fails', () => {
  const p = new URLSearchParams({ CallSid: 'CA1', CallStatus: 'completed', AccountSid: SID });
  const s = twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', p);
  const again = twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', new URLSearchParams({ AccountSid: SID, CallStatus: 'completed', CallSid: 'CA1' }));
  assert.equal(s, again, 'order does not matter');
  assert.notEqual(twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', new URLSearchParams({ CallSid: 'CA1', CallStatus: 'no-answer', AccountSid: SID })), s);
  assert.notEqual(twilioSignature('other', 'https://engine.dulcy.io/twilio/status', p), s);
});

// ---------- the loop (Postgres) ----------
test('an urgent item: one call to Alex in the agent\'s voice (signed audio link), then one text with the HQ link; never twice', { skip }, async () => {
  assert.ok(await queueUrgent(db, C, item('ready:rec1:t1'), NOON));
  assert.equal(await queueUrgent(db, C, item('ready:rec1:t1'), NOON), null, 'the same key is handed over once');
  const r = await urgentTick(db, C, deps, NOON);
  assert.equal(r.called, 1);
  const calls = sent.filter((x) => x.kind === 'call'), texts = sent.filter((x) => x.kind === 'sms');
  assert.equal(calls.length, 1); assert.equal(texts.length, 1);
  assert.ok(sent.every((x) => x.to === ALEX && x.from === FROM), 'only Alex, from the Twilio number');
  assert.equal(spoken[0].agent, 'Echo');
  assert.equal(spoken[0].text, "Hey Alexander, it's Echo. Jane Doe at Acme says they are ready to sign and want to get started. They need the contract and onboarding next. I've put the details in HQ.");
  const m = /<Play>(https:\/\/engine\.dulcy\.io\/twilio\/audio\/([0-9a-f]{32})\.mp3\?e=(\d+)&amp;s=([A-Za-z0-9_-]+))<\/Play>/.exec(calls[0].twiml);
  assert.ok(m, calls[0].twiml);
  assert.ok(Number(m![3]) - NOON.getTime() / 1000 <= 15 * 60, 'expires within 15 minutes');
  assert.equal(calls[0].status, 'https://engine.dulcy.io/twilio/status');
  assert.equal(texts[0].body, 'Echo: Ready to sign\n\n• Jane Doe at Acme says they are ready to sign and want to get started\n• They need the contract and onboarding next\n\nDetails in HQ: https://hq.test.local/#/thread/recEMAIL000000001');
  const [row] = await rows();
  assert.equal(row.status, 'called'); assert.equal(row.audio, 'agent'); assert.equal(row.sms_status, 'sent'); assert.match(row.call_sid, /^CA/);
  // Nothing is retried: the next minutes place no new call.
  await urgentTick(db, C, deps, plus(NOON, 60_000));
  await urgentTick(db, C, deps, plus(NOON, 5 * 60_000));
  assert.equal(sent.filter((x) => x.kind !== 'get').length, 2);
  assert.equal(sent.filter((x) => x.kind === 'get').length, 1, 'after 3 minutes without a callback the status is read once');
  assert.equal((await rows())[0].call_status, 'no-answer', 'unanswered: the item stays, no second call');
});

test('no audio → Twilio reads the text (<Say>); a refused call still sends the text; no number in the error', { skip }, async () => {
  ttsFails = true;
  await queueUrgent(db, C, item('ready:rec1:t2'), NOON);
  await urgentTick(db, C, deps, NOON);
  const call1 = sent.find((x) => x.kind === 'call')!;
  assert.match(call1.twiml, /<Say [^>]*>Hey Alexander, it&apos;s Echo\./);
  assert.equal((await rows())[0].audio, 'say');
  ttsFails = false; twilioFails = true; sent = [];
  await queueUrgent(db, C, item('ready:rec1:t3'), plus(NOON, 60_000));
  await urgentTick(db, C, deps, plus(NOON, 60_000));
  const r = (await rows())[1];
  assert.equal(r.status, 'failed'); assert.equal(r.sms_status, 'sent', 'the text still goes');
  assert.ok(!String(r.error).includes(ALEX), 'the number is scrubbed'); assert.match(String(r.error), /\[number\]/);
});

test('limits: at most 3 calls an hour and 10 a day; past the limit the text still goes', { skip }, async () => {
  for (let i = 0; i < 5; i++) await queueUrgent(db, C, item(`ready:rec:${i}`), NOON);
  await urgentTick(db, C, deps, NOON);
  assert.equal(sent.filter((x) => x.kind === 'call').length, 3);
  assert.equal(sent.filter((x) => x.kind === 'sms').length, 5, 'every item is texted');
  assert.deepEqual((await rows()).map((r) => r.status), ['called', 'called', 'called', 'limited', 'limited']);
  // A day with 10 calls already: the 11th is text only, even hours later.
  await db.query(`TRUNCATE hq_urgent_calls`); sent = [];
  for (let i = 0; i < 10; i++) {
    await db.query(`INSERT INTO hq_urgent_calls (type, agent, dedupe_key, what, status, called_at) VALUES ('ready_to_sign','Echo',$1,'x','called',$2)`, [`old:${i}`, new Date(Date.parse('2026-11-30T06:00:00Z') + i * 3_600_000)]);
  }
  await queueUrgent(db, C, item('ready:rec:11'), plus(NOON, 6 * 3_600_000));
  await urgentTick(db, C, deps, plus(NOON, 6 * 3_600_000));
  assert.equal(sent.filter((x) => x.kind === 'call').length, 0);
  assert.equal(sent.filter((x) => x.kind === 'sms').length, 1);
  assert.equal((await rows()).at(-1).status, 'limited');
});

test('quiet hours: no call or text, only the push; the call comes at 07:00 if not handled; system down calls at once', { skip }, async () => {
  // The owner has a phone with notifications on: the push is queued in quiet hours.
  const owner = Number((await db.query(`SELECT id FROM hq_users WHERE email=$1`, [OWNER])).rows[0].id);
  await db.query(`INSERT INTO hq_push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1,'https://web.push.apple.com/x','p','a')`, [owner]);
  await queueUrgent(db, C, item('ready:a'), LATE);
  await queueUrgent(db, C, item('ready:b', { ref: 'recEMAIL000000002' }), LATE);
  await queueUrgent(db, C, { type: 'system_down', agent: 'Riley', key: 'system-down:queue:2026-11-30', link: 'agents/Riley', what: 'The engine is stuck', need: 'It needs a restart' }, LATE);
  await urgentTick(db, C, deps, LATE);
  const calls = sent.filter((x) => x.kind === 'call');
  assert.equal(calls.length, 1, 'only system down calls in quiet hours');
  assert.equal(spoken[0].agent, 'Riley');
  assert.deepEqual((await rows()).map((r) => r.status), ['held', 'held', 'called']);
  assert.equal(new Date((await rows())[0].call_after).toISOString(), '2026-12-01T12:00:00.000Z', 'at 07:00 ET');
  assert.equal(sent.filter((x) => x.kind === 'sms').length, 1, 'held items get no text at night');
  const pushes = (await db.query(`SELECT dedupe_key FROM hq_push_log WHERE user_id=$1 ORDER BY id`, [owner])).rows.map((r) => r.dedupe_key);
  assert.deepEqual(pushes, ['urgent-call:ready:a', 'urgent-call:ready:b', 'urgent-call:system-down:queue:2026-11-30'], 'the phone notification goes at night');
  // One of them is handled before morning: a reply was sent on that thread.
  await db.query(`INSERT INTO hq_draft_events (email_record, kind, created_at) VALUES ('recEMAIL000000002','sent',$1)`, [plus(LATE, 3_600_000)]);
  sent = [];
  await urgentTick(db, C, deps, plus(LATE, 2 * 3_600_000));
  assert.equal(sent.filter((x) => x.kind !== 'get').length, 0, 'still quiet at 01:30');
  await urgentTick(db, C, deps, MORNING);
  assert.equal(sent.filter((x) => x.kind === 'call').length, 1, 'the one not handled is called at 07:00');
  assert.deepEqual((await rows()).map((r) => r.status), ['called', 'resolved', 'called']);
});

test('switches: HQ off, a type off, or the server off = no call; detectors find bounce pauses, refused launches, today\'s meetings, a stuck engine', { skip }, async () => {
  await db.query(`INSERT INTO hq_urgent_settings (id, calls_on, types) VALUES (1, true, '{"ready_to_sign": false}')`);
  await queueUrgent(db, C, item('ready:off'), NOON);
  await urgentTick(db, C, deps, NOON);
  assert.equal(sent.length, 0); assert.equal((await rows())[0].status, 'off');
  assert.equal(await queueUrgent(db, cfg({ ...URGENT_ENV, URGENT_CALLS: '' }), item('ready:server-off'), NOON), null);
  assert.equal((await urgentTick(db, cfg({ ...URGENT_ENV, URGENT_CALLS: '' }), deps, NOON)).skipped?.includes('URGENT_CALLS'), true);
  await db.query(`TRUNCATE hq_urgent_calls, hq_urgent_settings, hq_push_watch, hq_push_seen`);

  // Baseline: what is there before the first run never calls.
  await saveReport(db, { agent: 'Atlas', kind: 'bounce_check', title: 'Bounce check, 3 workspaces: 1 paused', body: 'x', urgent: true, dedupeKey: 'bounce:old' });
  await db.query(`UPDATE hq_reports SET created_at=$1`, [plus(NOON, -60_000)]);
  const at = { list: async (table: string) => (table === EMAILS ? emailRows : []) } as unknown as UrgentDeps['at'];
  let emailRows: any[] = [];
  await urgentTick(db, C, { ...deps, at }, NOON);
  assert.equal(sent.length, 0, 'baseline only');
  await saveReport(db, { agent: 'Atlas', kind: 'bounce_check', title: 'Bounce check, 3 workspaces: 2 paused', body: 'x', urgent: true, dedupeKey: 'bounce:new' });
  await saveReport(db, { agent: 'Atlas', kind: 'launch_refused', title: 'Launch refused: Acme - Dentists (nothing launched)', body: 'x', urgent: true, dedupeKey: 'launch:new' });
  await saveReport(db, { agent: 'Atlas', kind: 'bounce_check', title: 'dry', body: 'x', urgent: false, dryRun: true, dedupeKey: 'bounce:dry' });
  await db.query(`INSERT INTO jobs (kind, record_id, status, dry_run, result, updated_at) VALUES ('calendar.book','recEMAIL000000009','succeeded',false,$1,$2)`,
    [JSON.stringify({ booked: true, start: '2026-11-30T20:00:00.000Z', who: 'jane Doe at Acme' }), plus(NOON, 30_000)]);
  for (let i = 0; i < 3; i++) await db.query(`INSERT INTO jobs (kind, record_id, status, dry_run, error, updated_at) VALUES ('reply.send',$1,'failed',false,'EmailBison 500',$2)`, [`recR${i}`, plus(NOON, 20_000)]);
  emailRows = [{ id: 'recEMAIL000000007', fields: { [BK.meetingBookedAt]: NOON.toISOString(), [BK.callDate]: '2026-11-30', [EF.leadName]: 'Sam Roe', [EF.company]: 'Beta' } },
    { id: 'recEMAIL000000008', fields: { [BK.meetingBookedAt]: NOON.toISOString(), [BK.callDate]: '2026-12-02', [EF.leadName]: 'Not Today', [EF.company]: 'Later' } }];
  await db.query(`UPDATE hq_reports SET created_at=$1`, [plus(NOON, 30_000)]);
  await urgentTick(db, C, { ...deps, at }, plus(NOON, 60_000));
  await urgentTick(db, C, { ...deps, at }, plus(NOON, 11 * 60_000)); // the Emails read runs every 10 minutes
  const texts = spoken.map((x) => `${x.agent}: ${x.text}`);
  assert.equal(sent.filter((x) => x.kind === 'call').length, 3, `3 an hour: ${JSON.stringify(await db.query(`SELECT dedupe_key, status, error FROM hq_urgent_calls ORDER BY id`).then((r) => r.rows))}`);
  assert.ok(texts.some((t) => t.startsWith('Atlas: Hey Alexander, it\'s Atlas. 2 campaigns were auto-paused for bounces over 4 percent.')), texts.join('\n'));
  assert.ok(texts.some((t) => t.includes('The launch of Acme - Dentists was refused by the launch checks')), texts.join('\n'));
  assert.ok(texts.some((t) => t.includes('Jane Doe at Acme just booked a meeting for today at 3:00 PM Eastern')), texts.join('\n'));
  const all = (await db.query(`SELECT type, dedupe_key, status FROM hq_urgent_calls ORDER BY id`)).rows;
  assert.deepEqual(all.map((r) => r.dedupe_key).sort(), ['meeting:recEMAIL000000007:2026-11-30', 'meeting:recEMAIL000000009:2026-11-30', 'report:2', 'report:3', 'system-down:reply.send:2026-11-30'].sort(),
    'the old report and the meeting on another day are not items');
  assert.equal(all.filter((r) => r.status === 'limited').length, 2);
});

// ---------- HTTP: HQ (owner only) and the engine host ----------
test('HQ: settings, test call and the last 10 calls are owner-only; the test call says "This is a test call from Ada." and texts nothing', { skip }, async () => {
  const member = await login(MEMBER), owner = await login(OWNER);
  assert.equal((await call('GET', '/hq/api/urgent', { cookie: member })).status, 403);
  assert.equal((await call('POST', '/hq/api/urgent/test', { cookie: member, body: {} })).status, 403);
  assert.equal((await call('PUT', '/hq/api/urgent/settings', { cookie: member, body: { on: false } })).status, 403);
  assert.equal(sent.length, 0);
  const v = await call('GET', '/hq/api/urgent', { cookie: owner });
  assert.equal(v.status, 200); assert.equal(v.body.state.on, true); assert.deepEqual(v.body.settings.types, { ready_to_sign: true, meeting_today: true, campaign_alert: true, client_negative: true, system_down: true });
  for (const secret of [ALEX, FROM, SID, TOKEN]) assert.ok(!v.text.includes(secret), 'no number or key in the answer');
  const t = await call('POST', '/hq/api/urgent/test', { cookie: owner, body: {} });
  assert.equal(t.status, 200, t.text); assert.equal(t.body.audio, 'agent');
  assert.deepEqual(spoken, [{ text: TEST_TEXT, agent: 'Ada' }]);
  assert.equal(sent.length, 1); assert.equal(sent[0].kind, 'call'); assert.equal(sent[0].to, ALEX);
  assert.equal((await call('POST', '/hq/api/urgent/test', { cookie: owner, body: {} })).status, 429, 'one a minute');
  const bad = await call('PUT', '/hq/api/urgent/settings', { cookie: owner, body: { quietStart: '25:00' } });
  assert.equal(bad.status, 400);
  const ok = await call('PUT', '/hq/api/urgent/settings', { cookie: owner, body: { quietStart: '21:30', quietEnd: '06:45', types: { meeting_today: false } } });
  assert.equal(ok.status, 200); assert.equal(ok.body.settings.quietStart, '21:30'); assert.equal(ok.body.settings.types.meeting_today, false);
  const list = await call('GET', '/hq/api/urgent', { cookie: owner });
  assert.equal(list.body.calls.length, 1); assert.equal(list.body.calls[0].typeLabel, 'Test call'); assert.equal(list.body.calls[0].outcomeLabel, 'Calling…');
  // A held item can be marked handled (it will not call at 07:00).
  await queueUrgent(db, C, item('ready:handle'), LATE);
  await urgentTick(db, C, deps, LATE);
  const held = (await call('GET', '/hq/api/urgent', { cookie: owner })).body.calls.find((c: any) => c.canHandle);
  assert.ok(held);
  assert.equal((await call('POST', `/hq/api/urgent/calls/${held.id}/handled`, { cookie: member, body: {} })).status, 403);
  assert.equal((await call('POST', `/hq/api/urgent/calls/${held.id}/handled`, { cookie: owner, body: {} })).status, 200);
  sent = [];
  await urgentTick(db, C, deps, MORNING);
  assert.equal(sent.length, 0, 'handled: no call in the morning');
});

test('engine host: the audio link serves the mp3 until it expires; the status webhook needs Twilio\'s signature', { skip }, async () => {
  // Real time is used here (the link's expiry is checked against the clock), so turn quiet hours off
  // (start = end): run at 10 pm New York this test used to find no call to inspect.
  await db.query(`INSERT INTO hq_urgent_settings (id, calls_on, quiet_start, quiet_end) VALUES (1, true, '00:00', '00:00') ON CONFLICT (id) DO UPDATE SET quiet_start='00:00', quiet_end='00:00'`);
  await queueUrgent(db, C, item('ready:http'), new Date());
  await urgentTick(db, C, deps, new Date());
  const call1 = sent.find((x) => x.kind === 'call')!;
  const link = /<Play>([^<]+)<\/Play>/.exec(call1.twiml)![1].replace(/&amp;/g, '&');
  const pathQ = link.replace('https://engine.dulcy.io', '');
  const a = await call('GET', pathQ, { host: 'engine.dulcy.io' });
  assert.equal(a.status, 200); assert.equal(a.headers['content-type'], 'audio/mpeg');
  assert.equal((await call('GET', pathQ.replace(/s=[^&]+/, 's=AAAA'), { host: 'engine.dulcy.io' })).status, 404, 'a changed signature');
  assert.notEqual((await call('GET', pathQ, { host: 'hq.test.local' })).headers['content-type'], 'audio/mpeg', 'not on the HQ host');
  // An expired link (signed correctly, but its time is up).
  const id = /audio\/([0-9a-f]{32})\.mp3/.exec(link)![1];
  const past = Math.floor(Date.now() / 1000) - 5;
  assert.equal((await call('GET', `/twilio/audio/${id}.mp3?e=${past}&s=${audioSig(C, id, past)}`, { host: 'engine.dulcy.io' })).status, 404, 'expired');
  // The status callback: signed → saved; unsigned or wrong → 403 and nothing changes.
  const sid = (await rows())[0].call_sid;
  const params = new URLSearchParams({ AccountSid: SID, CallSid: sid, CallStatus: 'completed', CallDuration: '14' });
  const wrong = await call('POST', '/twilio/status', { host: 'engine.dulcy.io', raw: params.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'bad' } });
  assert.equal(wrong.status, 403);
  const none = await call('POST', '/twilio/status', { host: 'engine.dulcy.io', raw: params.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(none.status, 403);
  assert.equal((await rows())[0].call_status, 'queued');
  const sig = twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', params);
  const good = await call('POST', '/twilio/status', { host: 'engine.dulcy.io', raw: params.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig } });
  assert.equal(good.status, 200); assert.match(good.text, /<Response\/>/);
  const r = (await db.query(`SELECT call_status, call_seconds FROM hq_urgent_calls WHERE call_sid=$1`, [sid])).rows[0];
  assert.equal(r.call_status, 'completed'); assert.equal(r.call_seconds, 14);
  // A late "ringing" never overwrites the final answer.
  const late = new URLSearchParams({ AccountSid: SID, CallSid: sid, CallStatus: 'ringing' });
  await call('POST', '/twilio/status', { host: 'engine.dulcy.io', raw: late.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', late) } });
  assert.equal((await db.query(`SELECT call_status FROM hq_urgent_calls WHERE call_sid=$1`, [sid])).rows[0].call_status, 'completed');
  // Another account's signed callback is refused too.
  const other = new URLSearchParams({ AccountSid: `AC${'c'.repeat(32)}`, CallSid: sid, CallStatus: 'failed' });
  assert.equal((await call('POST', '/twilio/status', { host: 'engine.dulcy.io', raw: other.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(TOKEN, 'https://engine.dulcy.io/twilio/status', other) } })).status, 403);
  const v = (await call('GET', '/hq/api/urgent', { cookie: await login(OWNER) })).body.calls[0];
  assert.equal(v.outcomeLabel, 'Answered'); assert.equal(v.seconds, 14);
  assert.ok(URGENT_LIMITS.audioTtlMs === 15 * 60_000);
});

test('bounce call names the campaign (Alex 2026-11-30: "which campaign?")', async () => {
  const { pausedCampaigns, spokenCampaign } = await import('../src/hq/urgentCalls.js');
  const body = ':octagonal_sign: Paused for bounce over 4%:\n• [Twenty West Media (Internal)] Smaller-Scale Beauty Product Brands, USA, DiscoLike (Direct Offer) - Generic Emails (607) [66]: bounce 5.1% at 99% progress\n:eyes: Watch, bounce over 2.5%:\n• [GMG] Home Direct (643) [42]: bounce 2.7% at 40% progress';
  const p = pausedCampaigns(body);
  assert.equal(p.length, 1, 'only the paused section, not the watch list');
  assert.deepEqual([p[0].client, p[0].id, p[0].bounce], ['Twenty West Media', '607', '5.1']);
  const said = spokenCampaign(p[0]);
  assert.match(said, /^Twenty West Media, Smaller-Scale Beauty Product Brands/);
  assert.match(said, /campaign 607, at 5\.1 percent$/);
  assert.deepEqual(pausedCampaigns('nothing here'), []);
});
