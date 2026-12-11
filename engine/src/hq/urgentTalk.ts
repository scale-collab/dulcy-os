// Talk back on urgent calls (Alex 2026-11-30: "when the agent calls and texts me… that was really cool. Is there a way
// I can talk to it? It just sounds like a pre-recorded message — I can't talk to Atlas, can I?" He said yes to a two-way call).
//
// How: after the alert (urgentCalls.ts callTwiml: 3 s pause, the message, the message again) the agent asks "Anything you
// want to know?" inside a Twilio <Gather input="speech">. Twilio turns what Alex says into text and posts it to
// POST /twilio/talk/<call id>?e=&s=&n=<turn> on the engine host. The engine runs one chat turn as the alert's agent
// (chatTurn with `phone`: read-only look-ups only, up to HQ_CHAT_MAX_ROUNDS like typed chat since 2026-12-11 (a slow
// answer lands in the HQ chat, below), told it is on the phone: 2-3 short spoken sentences) in a
// dedicated HQ chat "Phone call <date>" that starts with the alert, speaks the answer in the agent's own voice (the same
// OpenAI voice as HQ Talk, a signed 15-minute link; Twilio's <Say> when it could not be made) and listens again.
// It ends when Alex says bye (or "no", "that's all", "thanks"), hangs up, after 6 questions or 5 minutes.
//
// Safety: the phone only ANSWERS and explains. Nothing is sent, paused, resumed, launched, approved or changed by voice:
// an action request ("resume it", "pause 607") puts a To-do in HQ ("From your call: …", Needs you) for Alex's own tap,
// and the agent says so. Every webhook needs Twilio's signature (made with TWILIO_AUTH_TOKEN; no token = no talk), the
// right account, the call's own CallSid and To = URGENT_CALL_TO; the conversation link is signed and expires with the
// call (10 minutes at most, and at once when Twilio reports the call finished). Each turn has a 12 s budget (Twilio waits
// 15 s): slower, the agent says "Give me a second." and Twilio comes back for the answer (twice at most, then the answer
// is left in the HQ chat). The SMS after the call is unchanged.
//
// Note: urgentCalls.ts imports this file and this file imports urgentCalls.ts; only functions are used across the two
// (never at load time), so the cycle is safe.
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { agentByName, type AgentName } from './agents.js';
import { chatTurn } from './chat.js';
import { spokenText } from './voice.js';
import { addAsk } from './asks.js';
import { sentence, urgentState } from './urgentQueue.js';
import { createAirtableClient } from '../providers/airtable.js';
import {
  FINAL_CALL, TEST_TEXT, callText, defaultTts, isAlexNumber, readForm, same, saveAudio, audioUrl, scrub, twilioSignature, xml, type UrgentDeps,
} from './urgentCalls.js';

export const TALK_LIMITS = {
  /** Questions answered per call. */
  turns: 6,
  /** From the first question. */
  talkMs: 5 * 60_000,
  /** One agent turn (chat + voice) before "Give me a second." Twilio waits 15 s for an answer. */
  turnBudgetMs: 12_000,
  /** Each "Give me a second." waits this long for the answer, at most `waits` times. */
  waitMs: 10_000,
  waits: 2,
  /** The signed conversation link: ring (30 s) + message + 5 minutes of talk, with room. Ends earlier with the call. */
  tokenMs: 10 * 60_000,
  /** The answer's voice: at least this long (ms) even when the turn used its budget; else Twilio's voice reads it. */
  ttsMinMs: 1_500,
} as const;

/** What the agent says around the answers (in its own voice; Twilio's voice when the audio could not be made). */
export const TALK_WORDS = {
  ask: 'Anything you want to know? Just ask, or say bye.',
  more: 'Anything else?',
  bye: "Okay, it's all in HQ. Bye for now.",
  wait: 'Give me a second.',
  slow: "Sorry, that's taking too long. I'll put the answer in your HQ chat.",
  late: "That's all the time I have on the phone. The rest is in HQ. Bye for now.",
  again: "Sorry, I didn't catch that. Anything else?",
  failed: "Sorry, I couldn't look that up just now. It's in HQ.",
} as const;

export interface TalkState { on: boolean; reason: string }
/** Can urgent calls talk back? Calls on, URGENT_TALK not off, the auth token (signatures) and chat. Pure. */
export function talkState(cfg: Config, deps: Pick<UrgentDeps, 'chatModel'> = {}): TalkState {
  if (!urgentState(cfg).on) return { on: false, reason: 'urgent calls are off' };
  if (!cfg.urgentTalkOn) return { on: false, reason: 'URGENT_TALK=off' };
  if (!cfg.twilioAuthToken) return { on: false, reason: 'talking back needs TWILIO_AUTH_TOKEN (Twilio signs each webhook with it)' };
  if (!cfg.anthropicApiKey && !deps.chatModel) return { on: false, reason: 'talking back needs chat (ANTHROPIC_API_KEY)' };
  return { on: true, reason: '' };
}

// ---------- the signed conversation link (pure) ----------
const talkKey = (cfg: Pick<Config, 'engineSecret'>) => createHash('sha256').update(`urgent-talk:${cfg.engineSecret}`).digest();
export function talkSig(cfg: Pick<Config, 'engineSecret'>, id: number, exp: number): string {
  return createHmac('sha256', talkKey(cfg)).update(`${id}.${exp}`).digest('base64url');
}
/** POST /twilio/talk/<id>[/wait]?e=&s=&n=<turn>[&w=<wait>]. */
export function talkUrl(cfg: Pick<Config, 'engineSecret' | 'enginePublicUrl'>, id: number, exp: number, n: number, w = 0): string {
  return `${cfg.enginePublicUrl}/twilio/talk/${id}${w ? '/wait' : ''}?e=${exp}&s=${talkSig(cfg, id, exp)}&n=${n}${w ? `&w=${w}` : ''}`;
}
/** Is this conversation link valid now: not expired, not too far ahead, the right signature? Pure. */
export function talkLinkOk(cfg: Pick<Config, 'engineSecret'>, id: number, e: string | null, s: string | null, now = Date.now()): boolean {
  const exp = Number(e);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(exp) || !s || s.length > 100) return false;
  const nowSec = Math.floor(now / 1000);
  if (exp < nowSec || exp > nowSec + TALK_LIMITS.tokenMs / 1000 + 60) return false;
  return same(talkSig(cfg, id, exp), s);
}

// ---------- words (pure) ----------
/** Bye, no, that's all, thanks: the call ends. A question that starts with "no" is not a goodbye. Pure. */
export function isGoodbye(text: string): boolean {
  const x = String(text ?? '').toLowerCase().replace(/[’]/g, "'").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!x) return false;
  if (/\b(bye|goodbye|good bye|hang up|talk (to you )?later|that'?s all|that is all|that'?s it|nothing else|no more questions|i'?m good|i'?m all set|all good|we'?re good)\b/.test(x)) return true;
  return /^(no|nope|nah|no thanks|no thank you|thanks|thank you|thank you very much|ok thanks|okay thanks|cool thanks|great thanks|got it|got it thanks|perfect thanks|perfect)$/.test(x);
}

const LEAD = /^(?:(?:ok(?:ay)?|yeah|yes|yep|alright|all right|so|well|hey|please|then|and|just|great|cool|good|right|now|ada|atlas|riley|echo|cole|ledger|sienna|scout|scribe)[\s,.!]+)*/i;
const ASK = /^(?:(?:can|could|would|will) you\s+(?:please\s+)?|please\s+|go ahead and\s+|i (?:want|need) you to\s+|i'?d like you to\s+|let'?s\s+)/i;
const VERB = /^(?:resume|unpause|un-pause|restart|pause|stop|launch|start|send|approve|reject|decline|delete|remove|cancel|turn|switch|book|reschedule|reply|email|text|message|call|retry|re-?run|move|change|update|set|add|archive|buy|pay|refund|fix|deploy|enable|disable|put|mark|rest|raise|lower|increase|decrease|swap|replace)\b/i;
/**
 * Does Alex ask the agent to DO something ("resume it", "can you pause 607", "go ahead")? Returns the request as one
 * sentence (the To-do's title), or '' for a question ("why did it pause?", "should I resume it?"). Pure.
 */
export function phoneAction(text: string): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const rest = t.replace(LEAD, '').replace(ASK, '');
  if (VERB.test(rest) || /\b(go ahead|do it|do that|make it so)\b/i.test(t)) return sentence(t, 140);
  return '';
}

/** What the agent is told on the phone (added to its instructions by chatTurn). Pure. */
export function phoneGuide(alert: string, todo: string): string {
  return [
    `PHONE CALL: you phoned Alexander about this and he is on the line now: "${alert}". He is talking to you out loud; his words come through speech to text, so a word can be misheard.`,
    '- Answer in at most 2 to 3 short spoken sentences: result first, exact numbers, natural contractions. Plain speech only: no lists, markdown, links, IDs, emojis or symbols.',
    '- Look facts up with the read-only tools first when needed: one look-up if that answers it. A deeper check is fine (Alex 2026-12-11): say in a few words that you\'re checking; if it runs long, the call tells him the answer will be in his HQ chat. Never guess, and never say you can\'t check something a tool can check.',
    '- A phone call can only answer and explain. You can\'t send, pause, resume, launch, approve, change or delete anything from a call, and you never say you did.',
    todo
      ? `- He just asked for an action ("${todo}"). It was NOT done. A To-do "From your call: ${todo}" is now in HQ for his own tap. Tell him that in one short sentence (and answer any question in what he said).`
      : '- If he asks you to do something, don\'t do it: start your answer with one line "TODO: <the action in a few words>" (that line puts a To-do in HQ for his own tap and is not read out), then tell him it\'s waiting in HQ for his tap.',
    '- Don\'t end with a question: the call asks "Anything else?" for you.',
  ].join('\n');
}

/** The model's own "TODO: …" line, if any (the action it was asked for), and the text without it. Pure. */
export function splitTodo(text: string): { todo: string; text: string } {
  const m = /^\s*\**TODO\**\s*:\s*(.+)$/im.exec(String(text ?? ''));
  return { todo: m ? sentence(m[1], 140) : '', text: String(text ?? '').replace(/^\s*\**TODO\**\s*:.*$/gim, '').trim() };
}

// ---------- TwiML (pure) ----------
export interface Clip { url?: string | null; text: string }
export const clipTag = (c: Clip) => (c.url ? `<Play>${xml(c.url)}</Play>` : `<Say voice="Polly.Joanna-Neural" language="en-US">${xml(c.text.slice(0, 1200))}</Say>`);
/** Listen for speech (Twilio's own speech recognition); the agent's words inside can be cut in on. */
export const gatherTag = (action: string, inner: string) =>
  `<Gather input="speech" speechTimeout="auto" timeout="6" language="en-US" actionOnEmptyResult="false" method="POST" action="${xml(action)}">${inner}</Gather>`;
const doc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
export const hangupTwiml = () => doc('<Hangup/>');
/** An answer: listen again after it (Alex can cut in), else bye and hang up. `final`: the answer, bye, hang up. Pure. */
export function answerTwiml(o: { answer: Clip; next: string | null; bye: Clip }): string {
  return o.next ? doc(`${gatherTag(o.next, clipTag(o.answer))}${clipTag(o.bye)}<Hangup/>`) : doc(`${clipTag(o.answer)}${clipTag(o.bye)}<Hangup/>`);
}
export const waitTwiml = (wait: Clip, redirect: string) => doc(`${clipTag(wait)}<Redirect method="POST">${xml(redirect)}</Redirect>`);
export const endTwiml = (c: Clip) => doc(`${clipTag(c)}<Hangup/>`);

// ---------- the call's fixed phrases (made when the call is placed) ----------
interface ClipIds { exp: number; ask?: string | null; bye?: string | null; wait?: string | null }
export interface TalkSetup { action: string; ask: Clip; bye: Clip }
/**
 * For placeCall: when talking back is on, make "Anything you want to know?", "Bye for now" and "Give me a second" in the
 * agent's voice (signed 15-minute links; each falls back to Twilio's voice) and return the first <Gather>'s pieces. Null = off.
 */
export async function talkSetup(db: Db, cfg: Config, deps: UrgentDeps, callId: number, agent: AgentName, now: Date): Promise<TalkSetup | null> {
  if (!talkState(cfg, deps).on) return null;
  const tts = deps.tts ?? defaultTts(cfg);
  const make = async (text: string): Promise<string | null> => {
    try {
      const mp3 = await tts(text, agent);
      if (!mp3?.length) return null;
      return /\/audio\/([0-9a-f]{32})\.mp3/.exec(await saveAudio(db, cfg, callId, mp3, now))?.[1] ?? null;
    } catch { return null; }
  };
  const [ask, bye, wait] = await Promise.all([make(TALK_WORDS.ask), make(TALK_WORDS.bye), make(TALK_WORDS.wait)]);
  const exp = Math.floor((now.getTime() + TALK_LIMITS.tokenMs) / 1000);
  const audioExp = Math.floor((now.getTime() + 15 * 60_000) / 1000);
  const ids: ClipIds = { exp: audioExp, ask, bye, wait };
  await db.query(`UPDATE hq_urgent_calls SET talk_clips=$2, talk_turns=0, talk_thread=NULL, talk_started_at=NULL, talk_ended_at=NULL WHERE id=$1`, [callId, JSON.stringify(ids)]);
  const c = clips(cfg, ids);
  return { action: talkUrl(cfg, callId, exp, 1), ask: c.ask, bye: c.bye };
}
function clips(cfg: Pick<Config, 'engineSecret' | 'enginePublicUrl'>, ids: ClipIds | null): { ask: Clip; bye: Clip; wait: Clip } {
  const one = (id: string | null | undefined, text: string): Clip => ({ text, url: id && /^[0-9a-f]{32}$/.test(id) && ids?.exp ? audioUrl(cfg, id, ids.exp) : null });
  return { ask: one(ids?.ask, TALK_WORDS.ask), bye: one(ids?.bye, TALK_WORDS.bye), wait: one(ids?.wait, TALK_WORDS.wait) };
}

// ---------- one turn ----------
interface TurnOut { answer: Clip; final: boolean }
interface Pending { p: Promise<TurnOut>; value?: TurnOut }
/** Turns in flight, by "<call id>:<CallSid>:<turn>" (in memory: the engine is one process; a lost one says "slow" and the answer is in HQ). */
const pending = new Map<string, Pending>();
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, Math.max(0, ms)); t.unref?.(); });
async function within<T>(p: Promise<T>, ms: number): Promise<{ v: T } | null> {
  return Promise.race([p.then((v) => ({ v })), sleep(ms).then(() => null)]);
}
const nyTitle = (d: Date) => `Phone call ${d.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;

async function ownerUser(db: Db): Promise<HqUser | null> {
  const r = (await db.query(`SELECT id, email, name FROM hq_users WHERE role='owner' AND NOT disabled AND NOT pending ORDER BY id LIMIT 1`)).rows[0];
  return r ? { id: Number(r.id), email: String(r.email), name: String(r.name || 'Alex'), role: 'owner' } : null;
}

interface CallRow { id: number; type: string; agent: string; what: string; need: string; link: string; call_sid: string | null; call_status: string | null; talk_clips: ClipIds | null; talk_thread: number | null; talk_turns: number; talk_started_at: Date | null; talk_ended_at: Date | null }
const alertOf = (r: CallRow, agent: AgentName) => (r.type === 'test' ? TEST_TEXT : callText(agent, r.what, r.need));

/** The call's HQ chat ("Phone call <date>", the agent's): made on the first question, starting with the alert. */
async function callThread(db: Db, r: CallRow, owner: HqUser, agent: AgentName, now: Date): Promise<number> {
  if (r.talk_thread) return Number(r.talk_thread);
  const id = Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title, created_at, updated_at) VALUES ($1,$2,'user',$3,$4,$4) RETURNING id`,
    [owner.id, agent, nyTitle(now), now])).rows[0].id);
  // The alert as the agent's own first message (already heard: read, never pushed).
  await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, sources, tools, proactive, kind, link, push_state, read_at, created_at) VALUES ($1,'assistant',$2,$3,'[]','[]',true,'update',$4,'off',$5,$5)`,
    [id, agent, `Urgent call: ${alertOf(r, agent)}`, /^[A-Za-z0-9_\-./%?=&]{1,200}$/.test(r.link) ? r.link : null, now]);
  await db.query(`UPDATE hq_urgent_calls SET talk_thread=$2 WHERE id=$1`, [r.id, id]);
  r.talk_thread = id;
  return id;
}
async function note(db: Db, threadId: number | null, role: 'user' | 'assistant', author: string, text: string, now: Date): Promise<void> {
  if (!threadId) return;
  await db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, sources, tools, usage, created_at) VALUES ($1,$2,$3,$4,'[]','[]',$5,$6)`, [threadId, role, author, text, JSON.stringify({ via: 'phone' }), now]);
  await db.query(`UPDATE hq_chat_threads SET updated_at=$2 WHERE id=$1`, [threadId, now]);
}
async function todo(db: Db, r: CallRow, agent: AgentName, n: number, what: string): Promise<void> {
  await addAsk(db, {
    agent, title: `From your call: ${what}`.slice(0, 160), priority: 'high', audience: 'owner', dedupeKey: `phone-call:${r.id}:${n}`,
    why: 'You asked for this on the phone. A phone call never acts: do it here with your own tap (or tell the agent in chat).',
    actionUrl: /^[A-Za-z0-9_\-./%?=&]{1,200}$/.test(r.link) ? r.link : (r.talk_thread ? `chat/${r.talk_thread}` : ''), actionLabel: 'Open',
  }).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'phone To-do not saved', err: scrub((e as Error).message ?? e) })));
}

let defaultAt: HqAirtable | undefined | null = null;
function chatAt(cfg: Config, deps: UrgentDeps): HqAirtable | undefined {
  if (deps.chatAt) return deps.chatAt;
  if (defaultAt === null) defaultAt = cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) as unknown as HqAirtable : undefined;
  return defaultAt;
}

/** The agent answers one question (read-only chat turn) and the answer is made into speech within what is left of the budget. */
async function runTurn(db: Db, cfg: Config, deps: UrgentDeps, r: CallRow, agent: AgentName, owner: HqUser, threadId: number, n: number, speech: string, final: boolean, actionTodo: string, started: number): Promise<TurnOut> {
  const budget = deps.talkBudgetMs ?? TALK_LIMITS.turnBudgetMs;
  let text = '';
  try {
    const out = await chatTurn({ db, cfg, at: chatAt(cfg, deps), model: deps.chatModel, user: owner }, { agent, message: speech, threadId, phone: phoneGuide(alertOf(r, agent), actionTodo) });
    const split = splitTodo(out.reply.text);
    if (split.todo && !actionTodo) await todo(db, r, agent, n, split.todo);
    text = spokenText(split.text);
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'phone turn failed', err: scrub((e as Error).message ?? e) }));
  }
  const words = `${text || TALK_WORDS.failed}${final ? '' : ` ${TALK_WORDS.more}`}`;
  let url: string | null = null;
  try {
    const left = Math.max(TALK_LIMITS.ttsMinMs, started + budget - Date.now());
    const mp3 = await within((deps.tts ?? defaultTts(cfg))(words, agent), left);
    if (mp3?.v?.length) url = await saveAudio(db, cfg, r.id, mp3.v, new Date());
  } catch { /* Twilio's voice reads it */ }
  return { answer: { url, text: words }, final };
}

/** Wait for a turn's answer (at most ms); the TwiML for it, or null while it is still coming. */
async function answerFor(cfg: Config, p: Pending, r: CallRow, n: number, exp: number, ms: number): Promise<string | null> {
  const got = p.value ? { v: p.value } : await within(p.p, ms);
  if (!got) return null;
  const c = clips(cfg, r.talk_clips);
  return answerTwiml({ answer: got.v.answer, next: got.v.final ? null : talkUrl(cfg, r.id, exp, n + 1), bye: c.bye });
}

function twiml(res: http.ServerResponse, body: string) {
  res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
const plain = (res: http.ServerResponse, status: number, text: string) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };

/**
 * POST /twilio/talk/<id>?e=&s=&n= (Alex said something: SpeechResult) and POST /twilio/talk/<id>/wait?…&w= (come back
 * for a slow answer). Engine host only (http.ts), only while urgent calls are on (handleTwilio). Returns false when
 * the path is not one of these.
 */
export async function handleTalk(db: Db, cfg: Config, deps: UrgentDeps, req: http.IncomingMessage, res: http.ServerResponse, url: URL, nowMs = Date.now()): Promise<boolean> {
  const m = /^\/twilio\/talk\/(\d{1,12})(\/wait)?$/.exec(url.pathname);
  if (!m || req.method !== 'POST') return false;
  const params = new URLSearchParams(await readForm(req));
  const sig = String(req.headers['x-twilio-signature'] ?? '');
  // Twilio's signature on every request (the full URL with its query + the posted fields), the auth token's account.
  if (!cfg.twilioAuthToken || !sig || !same(twilioSignature(cfg.twilioAuthToken, `${cfg.enginePublicUrl}${url.pathname}${url.search}`, params), sig)) { plain(res, 403, 'bad signature'); return true; }
  if (params.get('AccountSid') !== cfg.twilioAccountSid) { plain(res, 403, 'wrong account'); return true; }
  const id = Number(m[1]);
  const e = url.searchParams.get('e'), exp = Number(e);
  const n = Number(url.searchParams.get('n'));
  // The conversation link: signed, not expired; only Alex's number; this call's own CallSid; the call not finished.
  if (!talkLinkOk(cfg, id, e, url.searchParams.get('s'), nowMs) || !Number.isInteger(n) || n < 1 || n > TALK_LIMITS.turns || !isAlexNumber(cfg, params.get('To')) || !talkState(cfg, deps).on) { twiml(res, hangupTwiml()); return true; }
  const r = (await db.query(`SELECT id, type, agent, what, need, link, call_sid, call_status, talk_clips, talk_thread, talk_turns, talk_started_at, talk_ended_at FROM hq_urgent_calls WHERE id=$1`, [id])).rows[0] as CallRow | undefined;
  if (!r || !r.call_sid || r.call_sid !== params.get('CallSid') || (r.call_status && FINAL_CALL.has(r.call_status)) || r.talk_ended_at) { twiml(res, hangupTwiml()); return true; }
  const agent: AgentName = agentByName(r.agent) ?? 'Ada';
  const c = clips(cfg, r.talk_clips);
  const now = new Date(nowMs);
  const key = `${id}:${r.call_sid}:${n}`;

  // Coming back for a slow answer.
  if (m[2]) {
    const w = Math.max(1, Math.min(TALK_LIMITS.waits, Number(url.searchParams.get('w')) || 1));
    const p = pending.get(key);
    const ready = p ? await answerFor(cfg, p, r, n, exp, deps.talkWaitMs ?? TALK_LIMITS.waitMs) : null;
    if (ready) { twiml(res, ready); return true; }
    if (p && w < TALK_LIMITS.waits) { twiml(res, waitTwiml(c.wait, talkUrl(cfg, id, exp, n, w + 1))); return true; }
    // Too slow (or lost): the answer lands in the HQ chat when it is ready; listen for the next question.
    if (n >= TALK_LIMITS.turns) { twiml(res, endTwiml({ text: `${TALK_WORDS.slow} ${TALK_WORDS.bye}` })); return true; }
    twiml(res, doc(`${gatherTag(talkUrl(cfg, id, exp, n + 1), `<Say voice="Polly.Joanna-Neural" language="en-US">${xml(`${TALK_WORDS.slow} ${TALK_WORDS.more}`)}</Say>`)}${clipTag(c.bye)}<Hangup/>`));
    return true;
  }

  const speech = String(params.get('SpeechResult') ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
  // A repeat of a turn already taken (Twilio retried): the same answer.
  const same_ = pending.get(key);
  if (same_ || n <= r.talk_turns) {
    const ready = same_ ? await answerFor(cfg, same_, r, n, exp, deps.talkBudgetMs ?? TALK_LIMITS.turnBudgetMs) : null;
    twiml(res, ready ?? (same_ ? waitTwiml(c.wait, talkUrl(cfg, id, exp, n, 1)) : doc(`${gatherTag(talkUrl(cfg, id, exp, r.talk_turns + 1), clipTag({ text: TALK_WORDS.again }))}${clipTag(c.bye)}<Hangup/>`)));
    return true;
  }
  if (n !== r.talk_turns + 1) { twiml(res, hangupTwiml()); return true; }
  if (!speech) { twiml(res, doc(`${gatherTag(talkUrl(cfg, id, exp, n), clipTag({ text: TALK_WORDS.again }))}${clipTag(c.bye)}<Hangup/>`)); return true; }

  const owner = await ownerUser(db);
  if (!owner) { twiml(res, endTwiml({ text: TALK_WORDS.failed })); return true; }
  // Bye: the call ends (saved in the call's chat if there is one).
  if (isGoodbye(speech)) {
    await db.query(`UPDATE hq_urgent_calls SET talk_ended_at=$2 WHERE id=$1`, [id, now]);
    await note(db, r.talk_thread, 'user', owner.name, speech, now);
    await note(db, r.talk_thread, 'assistant', agent, TALK_WORDS.bye, now);
    twiml(res, endTwiml(c.bye));
    return true;
  }
  const startedAt = r.talk_started_at ? new Date(r.talk_started_at).getTime() : nowMs;
  if (nowMs - startedAt >= TALK_LIMITS.talkMs) {
    await db.query(`UPDATE hq_urgent_calls SET talk_ended_at=$2 WHERE id=$1`, [id, now]);
    twiml(res, endTwiml({ text: TALK_WORDS.late }));
    return true;
  }
  // Take the turn (once: a second request for the same turn finds it taken).
  const claim = await db.query(`UPDATE hq_urgent_calls SET talk_turns=$2, talk_started_at=COALESCE(talk_started_at,$3) WHERE id=$1 AND talk_turns=$2-1 AND talk_ended_at IS NULL RETURNING id`, [id, n, now]);
  if (!claim.rowCount) { twiml(res, hangupTwiml()); return true; }
  const threadId = await callThread(db, r, owner, agent, now);
  // An action asked for by voice: a To-do in HQ for Alex's tap, never done.
  const action = phoneAction(speech);
  if (action) await todo(db, r, agent, n, action);
  const final = n >= TALK_LIMITS.turns || nowMs - startedAt >= TALK_LIMITS.talkMs - 30_000;
  const entry: Pending = { p: runTurn(db, cfg, deps, r, agent, owner, threadId, n, speech, final, action, nowMs) };
  entry.p.then((v) => { entry.value = v; }, () => undefined);
  pending.set(key, entry);
  const drop = setTimeout(() => pending.delete(key), 3 * 60_000); drop.unref?.();
  const ready = await answerFor(cfg, entry, r, n, exp, deps.talkBudgetMs ?? TALK_LIMITS.turnBudgetMs);
  if (ready && final) await db.query(`UPDATE hq_urgent_calls SET talk_ended_at=$2 WHERE id=$1`, [id, new Date()]);
  twiml(res, ready ?? waitTwiml(c.wait, talkUrl(cfg, id, exp, n, 1)));
  return true;
}
