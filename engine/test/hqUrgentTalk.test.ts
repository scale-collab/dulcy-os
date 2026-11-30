// Talk back on urgent calls (Alex 2026-11-30: "Is there a way I can talk to it?"). Fake Twilio (a fake fetch: nothing
// leaves the machine), fake text to speech and a fake chat model. Checks: the first TwiML listens after the message;
// a question gets the agent's answer and listens again; "bye" ends; an action request makes an HQ To-do, never an
// action; Twilio's signature, the signed link, Alex's number and the call's own CallSid are required; the whole call is
// kept in the agent's HQ chat "Phone call <date>"; 6 questions at most; a slow turn says "Give me a second".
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
import { twilioSignature, urgentTick, type UrgentDeps } from '../src/hq/urgentCalls.js';
import { queueUrgent } from '../src/hq/urgentQueue.js';
import { TALK_WORDS, isGoodbye, phoneAction, splitTodo, talkLinkOk, talkSig, talkState } from '../src/hq/urgentTalk.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const PW = 'correct horse battery staple';
// Fake values only (555 numbers, made-up SID and token).
const ALEX = '+15550002222', FROM = '+15550001111', OTHER = '+15550003333';
const SID = `AC${'a'.repeat(32)}`, TOKEN = 'test-auth-token-0123456789';
const ENV = { URGENT_CALLS: 'on', TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: TOKEN, TWILIO_FROM: FROM, URGENT_CALL_TO: ALEX };
function cfg(over: Record<string, string> = ENV, extra: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x', HQ_SESSION_SECRET: 's'.repeat(40), HQ_HOST: 'hq.test.local', ...over } as NodeJS.ProcessEnv), airtableApiKey: undefined, anthropicApiKey: undefined, ...extra };
}
const C = cfg();
const ENGINE = 'https://engine.dulcy.io';

// ---------- fakes ----------
let twilioSent: { kind: string; to: string; twiml: string }[];
let callSeq = 0;
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = String(input);
  assert.ok(u.startsWith('https://api.twilio.com/2010-04-01/Accounts/'), `only Twilio's API: ${u}`);
  const f = new URLSearchParams(String(init?.body ?? ''));
  if (init?.method === 'GET') return new Response(JSON.stringify({ status: 'in-progress', duration: '0' }), { status: 200 });
  const kind = u.endsWith('/Calls.json') ? 'call' : 'sms';
  twilioSent.push({ kind, to: f.get('To') ?? '', twiml: f.get('Twiml') ?? '' });
  return new Response(JSON.stringify({ sid: (kind === 'call' ? 'CA' : 'SM') + (++callSeq).toString(16).padStart(32, '0'), status: 'queued' }), { status: 201 });
}) as typeof fetch;
let spoken: { text: string; agent: string }[];
let modelCalls: { varying: string; tools: string[]; last: string }[];
let modelReply: string;
let modelDelayMs: number;
const fakeModel: ChatModel = async (_stable, varying, messages, tools) => {
  const last = messages[messages.length - 1];
  modelCalls.push({ varying, tools: tools.map((t) => t.name), last: typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content) });
  if (modelDelayMs) await new Promise((r) => setTimeout(r, modelDelayMs));
  return { content: [{ type: 'text', text: modelReply }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } };
};
const deps: UrgentDeps = {
  twilioFetch: fakeFetch, chatModel: fakeModel, talkBudgetMs: 2_000, talkWaitMs: 2_000,
  tts: async (text, agent) => { spoken.push({ text, agent }); return new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]); },
};

let db: Db;
let server: http.Server;
let port = 0;
let webDir: string;
function call(method: string, p: string, opts: { host?: string; raw?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: opts.host ?? `127.0.0.1:${port}`, ...(opts.headers ?? {}) };
    if (opts.raw !== undefined) headers['content-length'] = String(Buffer.byteLength(opts.raw));
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.raw !== undefined) req.write(opts.raw);
    req.end();
  });
}
const unxml = (s: string) => s.replace(/&amp;/g, '&');
const actionOf = (twiml: string) => { const m = /<Gather [^>]*action="([^"]+)"/.exec(twiml); return m ? unxml(m[1]) : ''; };
const redirectOf = (twiml: string) => { const m = /<Redirect method="POST">([^<]+)<\/Redirect>/.exec(twiml); return m ? unxml(m[1]) : ''; };
/** Twilio posts what Alex said, signed like Twilio does (the full URL + the posted fields). */
async function say(link: string, fields: Record<string, string>, o: { sig?: string; sid?: string; to?: string; account?: string } = {}) {
  const params = new URLSearchParams({ AccountSid: o.account ?? SID, CallSid: o.sid ?? callSid, To: o.to ?? ALEX, From: FROM, CallStatus: 'in-progress', ...fields });
  const sig = o.sig ?? twilioSignature(TOKEN, link, params);
  return call('POST', link.replace(ENGINE, ''), { host: 'engine.dulcy.io', raw: params.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig } });
}
let callSid = '';
let firstAction = '';
/** Queue a campaign alert and place the call (real time: the conversation link is checked against the clock). */
async function placeAlert(key = 'report:talk1') {
  await queueUrgent(db, C, { type: 'campaign_alert', agent: 'Atlas', key, ref: '1', link: 'report/1', what: 'A campaign was auto-paused for bounces over 4 percent: Twenty West Media, campaign 607, at 5.1 percent', need: 'It needs a look before it goes back on' }, new Date());
  await urgentTick(db, C, deps, new Date());
  const c = twilioSent.find((x) => x.kind === 'call')!;
  const row = (await db.query(`SELECT id, call_sid FROM hq_urgent_calls ORDER BY id DESC LIMIT 1`)).rows[0];
  callSid = row.call_sid; firstAction = actionOf(c.twiml);
  return { twiml: c.twiml, id: Number(row.id) };
}
const threadMsgs = async () => (await db.query(`SELECT t.title, t.agent, m.role, m.author, m.text FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id ORDER BY m.id`)).rows;

before(async () => {
  webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hqtalk-'));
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
  twilioSent = []; spoken = []; modelCalls = []; modelDelayMs = 0;
  modelReply = "It's Twenty West Media's beauty brands campaign, number 607, at 5.1 percent bounce.\nSources: Airtable Campaigns";
  if (skip) return;
  await db.query('TRUNCATE hq_users, hq_sessions, hq_reports, jobs, hq_push_watch, hq_push_seen, hq_push_log, hq_urgent_calls, hq_urgent_settings, hq_urgent_audio, hq_asks, hq_chat_threads, hq_chat_messages RESTART IDENTITY CASCADE');
  await upsertUser(db, 'owner@example.com', 'owner', PW, 'Alex');
  // No quiet hours while testing with the real clock.
  await db.query(`INSERT INTO hq_urgent_settings (id, calls_on, quiet_start, quiet_end) VALUES (1, true, '00:00', '00:00')`);
});

// ---------- pure ----------
test('words: bye ends the call; an action request is spotted, a question is not', () => {
  for (const t of ['Bye', 'okay bye!', 'No.', 'nope', "No thanks, that's all", 'Thank you.', "That's it", "I'm good, talk later"]) assert.equal(isGoodbye(t), true, t);
  for (const t of ['No, why did it pause?', 'Which campaign was it?', 'Thanks, and what is the bounce on 643?', 'what about the other one']) assert.equal(isGoodbye(t), false, t);
  for (const t of ['Resume it.', 'Okay, can you pause campaign 643?', 'Go ahead and send the reply', 'Atlas, turn it back on', 'yes do it', 'please launch the next one']) assert.ok(phoneAction(t), t);
  for (const t of ['Why did it pause?', 'Should I resume it?', 'What is the bounce rate?', 'Can you tell me which client?', 'Which inboxes caused it?']) assert.equal(phoneAction(t), '', t);
  assert.deepEqual(splitTodo('TODO: resume campaign 607\nIt\'s waiting in HQ for your tap.'), { todo: 'resume campaign 607.', text: "It's waiting in HQ for your tap." });
  assert.equal(splitTodo('Just an answer.').todo, '');
});

test('the conversation link: signed, expires, any change is refused; talking back needs the auth token and chat', () => {
  const now = Date.now(), exp = Math.floor(now / 1000) + 300;
  assert.equal(talkLinkOk(C, 7, String(exp), talkSig(C, 7, exp), now), true);
  assert.equal(talkLinkOk(C, 8, String(exp), talkSig(C, 7, exp), now), false, 'another call');
  assert.equal(talkLinkOk(C, 7, String(exp + 1), talkSig(C, 7, exp), now), false, 'changed expiry');
  assert.equal(talkLinkOk(C, 7, String(exp), talkSig(C, 7, exp), now + 301_000), false, 'expired');
  assert.equal(talkLinkOk(C, 7, String(exp + 3600), talkSig(C, 7, exp + 3600), now), false, 'too far ahead');
  assert.equal(talkState(C, { chatModel: fakeModel }).on, true);
  assert.equal(talkState(C).on, false, 'no chat');
  assert.equal(talkState(cfg({ ...ENV, URGENT_TALK: 'off' }), { chatModel: fakeModel }).on, false, 'URGENT_TALK=off');
  assert.equal(talkState(cfg({ ...ENV, TWILIO_AUTH_TOKEN: '', TWILIO_API_KEY_SID: `SK${'b'.repeat(32)}`, TWILIO_API_KEY_SECRET: 'k'.repeat(32) }), { chatModel: fakeModel }).on, false, 'an API key cannot check signatures');
});

// ---------- the call (Postgres) ----------
test('first turn: the message, then "Anything you want to know?" inside a speech Gather to the signed talk link; one call, only Alex', { skip }, async () => {
  const { twiml, id } = await placeAlert();
  assert.equal(twilioSent.filter((x) => x.kind === 'call').length, 1);
  assert.ok(twilioSent.every((x) => x.to === ALEX), 'only Alex');
  assert.match(twiml, /^<\?xml[^>]*><Response><Pause length="3"\/><Play>[^<]+<\/Play><Gather input="speech" speechTimeout="auto"[^>]*>/, '3 s pause, the message, then listen');
  assert.match(twiml, /<Gather [^>]*><Pause length="2"\/><Play>[^<]+<\/Play><Play>[^<]+<\/Play><\/Gather><Play>[^<]+<\/Play><Hangup\/><\/Response>$/, 'the message again + the question inside; silence = bye');
  assert.match(firstAction, new RegExp(`^${ENGINE}/twilio/talk/${id}\\?e=\\d+&s=[A-Za-z0-9_-]+&n=1$`));
  assert.deepEqual(spoken.map((s) => s.agent), ['Atlas', 'Atlas', 'Atlas', 'Atlas'], 'all in Atlas\'s voice');
  assert.ok(spoken.some((s) => s.text === TALK_WORDS.ask));
  assert.equal(twilioSent.filter((x) => x.kind === 'sms').length, 1, 'the text still goes, as before');
  // No chat on the server: the call stays one-way (said twice, no Gather).
  twilioSent = [];
  await queueUrgent(db, C, { type: 'campaign_alert', agent: 'Atlas', key: 'report:oneway', link: 'report/2', what: 'x happened', need: 'y' }, new Date());
  await urgentTick(db, C, { ...deps, chatModel: undefined }, new Date());
  const oneWay = twilioSent.find((x) => x.kind === 'call')!.twiml;
  assert.doesNotMatch(oneWay, /<Gather/); assert.equal(oneWay.match(/<Play>/g)?.length, 2);
});

test('a question: Atlas answers (read-only, told it is on the phone) and listens again; the call is kept in "Phone call <date>"', { skip }, async () => {
  const { id } = await placeAlert();
  const r = await say(firstAction, { SpeechResult: 'Which campaign was it?', Confidence: '0.92' });
  assert.equal(r.status, 200);
  const next = actionOf(r.text);
  assert.match(next, new RegExp(`/twilio/talk/${id}\\?e=\\d+&s=[^&]+&n=2$`), 'listens for question 2');
  assert.match(r.text, /<Gather [^>]*><Play>[^<]+<\/Play><\/Gather><Play>[^<]+<\/Play><Hangup\/>/, 'the answer inside the Gather (he can cut in), bye after silence');
  assert.equal(modelCalls.length, 1);
  assert.match(modelCalls[0].varying, /PHONE CALL: you phoned Alexander/);
  assert.match(modelCalls[0].varying, /auto-paused for bounces/, 'the alert is the context');
  for (const t of ['ask_agent', 'attach_file', 'link_card', 'set_agreed', 'start_plan', 'my_cards']) assert.ok(!modelCalls[0].tools.includes(t), `no ${t} on the phone`);
  assert.ok(modelCalls[0].tools.includes('list_campaigns'), 'read-only look-ups');
  const answer = spoken[spoken.length - 1];
  assert.equal(answer.agent, 'Atlas');
  assert.equal(answer.text, "It's Twenty West Media's beauty brands campaign, number 607, at 5.1 percent bounce. Anything else?", 'Sources line not spoken');
  const msgs = await threadMsgs();
  assert.match(msgs[0].title, /^Phone call /);
  assert.ok(msgs.every((m) => m.agent === 'Atlas'), "Atlas's chat");
  assert.deepEqual(msgs.map((m) => m.role), ['assistant', 'user', 'assistant']);
  assert.match(msgs[0].text, /^Urgent call: Hey Alexander, it's Atlas\. A campaign was auto-paused/);
  assert.equal(msgs[1].text, 'Which campaign was it?');
  assert.match(msgs[2].text, /number 607/);
  // Bye: the call ends, saved in the chat; the link stops working.
  const bye = await say(next, { SpeechResult: 'Okay, thanks. Bye.' });
  assert.match(bye.text, /<Play>[^<]+<\/Play><Hangup\/><\/Response>$/);
  assert.doesNotMatch(bye.text, /<Gather/);
  assert.equal(modelCalls.length, 1, 'no agent turn for bye');
  const after = await threadMsgs();
  assert.deepEqual(after.slice(-2).map((m) => m.text), ['Okay, thanks. Bye.', TALK_WORDS.bye]);
  const again = await say(next.replace('n=2', 'n=3'), { SpeechResult: 'One more thing' });
  assert.equal(again.text, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>', 'ended');
  const row = (await db.query(`SELECT talk_turns, talk_thread, talk_ended_at FROM hq_urgent_calls WHERE id=$1`, [id])).rows[0];
  assert.equal(row.talk_turns, 1); assert.ok(row.talk_thread); assert.ok(row.talk_ended_at);
  assert.equal(twilioSent.filter((x) => x.kind === 'call').length, 1, 'no new call or text from talking');
});

test('"resume it" by voice: an HQ To-do for Alex\'s tap, never an action; a TODO line from the agent does the same', { skip }, async () => {
  await placeAlert();
  modelReply = "I haven't resumed it: it's in HQ as a To-do for your tap.\nSources: none";
  const r = await say(firstAction, { SpeechResult: 'Okay, resume it.' });
  assert.equal(r.status, 200);
  let asks = (await db.query(`SELECT agent, title, priority, action_url FROM hq_asks ORDER BY id`)).rows;
  assert.equal(asks.length, 1);
  assert.deepEqual([asks[0].agent, asks[0].title, asks[0].priority, asks[0].action_url], ['Atlas', 'From your call: Okay, resume it.', 'high', 'report/1']);
  assert.match(modelCalls[0].varying, /It was NOT done\. A To-do "From your call: Okay, resume it\." is now in HQ/);
  assert.ok(!modelCalls[0].tools.some((t) => /pause|resume|send|launch|approve/.test(t)), 'no tool that acts');
  assert.equal(twilioSent.length, 2, 'only the call and the text: nothing else went out');
  // The agent spots one the words missed ("TODO:" line): a To-do, and the line is not read out.
  modelReply = "TODO: pause campaign 643\nThat's waiting in HQ for your tap.\nSources: none";
  const r2 = await say(actionOf(r.text), { SpeechResult: 'And what about the other GMG one, take it down too' });
  assert.equal(r2.status, 200);
  asks = (await db.query(`SELECT title FROM hq_asks ORDER BY id`)).rows;
  assert.deepEqual(asks.map((a) => a.title), ['From your call: Okay, resume it.', 'From your call: pause campaign 643.']);
  assert.equal(spoken[spoken.length - 1].text, "That's waiting in HQ for your tap. Anything else?");
});

test('refused: a bad signature (403), another account (403), not Alex\'s number, another call, a changed link, a finished call', { skip }, async () => {
  const { id } = await placeAlert();
  const q = { SpeechResult: 'Which campaign?' };
  assert.equal((await say(firstAction, q, { sig: 'bad' })).status, 403);
  const p = new URLSearchParams({ AccountSid: SID, CallSid: callSid, To: ALEX, ...q });
  assert.equal((await call('POST', firstAction.replace(ENGINE, ''), { host: 'engine.dulcy.io', raw: p.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 403, 'no signature');
  assert.equal((await say(firstAction, q, { account: `AC${'c'.repeat(32)}` })).status, 403);
  const hang = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
  assert.equal((await say(firstAction, q, { to: OTHER })).text, hang, 'only URGENT_CALL_TO');
  assert.equal((await say(firstAction, q, { sid: `CA${'f'.repeat(32)}` })).text, hang, "the call's own CallSid");
  assert.equal((await say(firstAction.replace(/s=[^&]+/, 's=AAAA'), q)).text, hang, 'a changed link');
  assert.equal((await say(firstAction.replace(`/talk/${id}?`, `/talk/${id + 1}?`), q)).text, hang, 'another id');
  assert.equal((await call('POST', firstAction.replace(ENGINE, ''), { host: 'hq.test.local', raw: 'x=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).text.includes('<Response>'), false, 'not on the HQ host');
  assert.equal(modelCalls.length, 0, 'the agent never ran');
  await db.query(`UPDATE hq_urgent_calls SET call_status='completed' WHERE id=$1`, [id]);
  assert.equal((await say(firstAction, q)).text, hang, 'the link ends with the call');
  assert.equal(modelCalls.length, 0);
  assert.equal((await threadMsgs()).length, 0);
});

test('slow turn: "Give me a second", then Twilio comes back for the answer; question 6 ends the call', { skip }, async () => {
  const { id } = await placeAlert();
  modelDelayMs = 2_600; // past the 2 s test budget
  const r = await say(firstAction, { SpeechResult: 'How many emails were sent?' });
  const back = redirectOf(r.text);
  assert.match(back, new RegExp(`/twilio/talk/${id}/wait\\?e=\\d+&s=[^&]+&n=1&w=1$`));
  assert.match(r.text, /^<\?xml[^>]*><Response><Play>[^<]+<\/Play><Redirect/, '"Give me a second" in the agent\'s voice');
  const w = await say(back, {});
  assert.match(w.text, /<Gather [^>]*n=2"><Play>/, 'the answer, then listen');
  assert.equal(modelCalls.length, 1, 'one agent turn');
  // Question 6 is the last: the answer, bye, hang up.
  modelDelayMs = 0;
  await db.query(`UPDATE hq_urgent_calls SET talk_turns=5 WHERE id=$1`, [id]);
  const last = await say(firstAction.replace('n=1', 'n=6'), { SpeechResult: 'And the reply rate?' });
  assert.doesNotMatch(last.text, /<Gather/);
  assert.match(last.text, /<Play>[^<]+<\/Play><Play>[^<]+<\/Play><Hangup\/><\/Response>$/);
  assert.ok(!spoken[spoken.length - 1].text.endsWith(TALK_WORDS.more), 'no "Anything else?" on the last one');
  assert.equal((await say(firstAction.replace('n=1', 'n=7'), { SpeechResult: 'more' })).text.includes('<Hangup/>'), true);
});
