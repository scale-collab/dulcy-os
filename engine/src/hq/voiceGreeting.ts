// The call greeting (Alex, iPhone 2026-11-29: "When I call any agent, have them greet me: good morning /
// good afternoon / good evening, Alexander, what can I do to help, or variations of that, not exactly
// the same every time, like a natural human conversation").
// When a call opens, the agent says a short greeting at once, before anyone talks: the time of day in
// New York (morning before 12, afternoon before 17, evening after), the person's first name (the owner
// is "Alexander"; Josh and other members get their own first name), and a natural opener. No model call:
// a phrase is picked from a pool (GREETING_POOL: ~11 phrasings per time of day plus each agent's own
// lines), never one of the last 3 that agent said to that person (hq_voice_greetings). It is spoken in
// the agent's voice with the same speaking instructions as its answers, saved in the chat as the agent's
// message, and said once per call (the call's id is kept: a reconnect in the same call is not greeted
// again). Fast: the sound of the next greeting is made ahead (`prepare`, when a Talk / Call button
// shows) and kept in memory, so a call normally starts speaking from memory.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { agentByName, type AgentName } from './agents.js';
import { canTalkTo, latestThread } from './chat.js';
import type { HqUser } from './auth.js';
import { PCM_RATE, voiceFor, voiceStyle, type VoiceProvider } from './voice.js';

export type TimeOfDay = 'morning' | 'afternoon' | 'evening';

/** Morning before 12:00, afternoon before 17:00, evening after, on the New York clock. Pure. */
export function timeOfDay(now: Date = new Date()): TimeOfDay {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now)) % 24;
  return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
}

/** The name the agent greets with: the owner wants "Alexander"; everyone else their own first name. Pure. */
export function greetingName(user: Pick<HqUser, 'name' | 'email'>): string {
  const first = String(user.name || '').trim().split(/\s+/)[0] || String(user.email || '').split('@')[0].split(/[._-]/)[0] || '';
  if (/^alex(ander)?$/i.test(first)) return 'Alexander';
  return first ? first[0].toUpperCase() + first.slice(1) : 'there';
}

const SAY: Record<TimeOfDay, [string, string, string]> = {
  // The usual, a shorter one, a warmer one.
  morning: ['Good morning', 'Morning', 'Hey, good morning'],
  afternoon: ['Good afternoon', 'Afternoon', 'Hey, good afternoon'],
  evening: ['Good evening', 'Evening', 'Hey, good evening'],
};
/** {S} = the time-of-day greeting (SAY[0..2] by the number after it), {s} = the same in lower case, {N} = the name. */
const COMMON = [
  '{S0}, {N}. What can I do to help?',
  '{S0}, {N}. What can I help with?',
  '{S2}, {N}! How can I help?',
  '{S1}, {N}. What\'s on your mind?',
  '{S0}, {N}. What are we working on?',
  'Hi {N}, {s0}. What can I do for you?',
  '{S1}, {N}. I\'m here, what do you need?',
  'Hey {N}, {s0}. What can I help you with?',
  '{S2}, {N}. Good to hear from you. What can I do?',
  '{S0}, {N}. What would you like to go over?',
];
const BY_TIME: Record<TimeOfDay, string> = {
  morning: '{S0}, {N}. Ready when you are, what\'s first today?',
  afternoon: '{S0}, {N}. How\'s the day going? What can I do?',
  evening: '{S2}, {N}. Still at it? What can I help with?',
};
/** Each agent's own openers (its job, in a few words). */
const BY_AGENT: Record<AgentName, string[]> = {
  Ada: ['{S0}, {N}. Want a quick rundown of the day?', '{S1}, {N}. Anything you want me to pass on to the team?'],
  Atlas: ['{S0}, {N}. Want a quick read on the campaigns?', '{S1}, {N}. Which client should we look at?'],
  Scribe: ['{S0}, {N}. Got some copy for me?', '{S1}, {N}. What are we writing today?'],
  Scout: ['{S0}, {N}. Looking for some new leads?', '{S1}, {N}. Which list are we building?'],
  Echo: ['{S0}, {N}. Want a quick look at the replies?', '{S1}, {N}. Anything in the inbox you want to go over?'],
  Riley: ['{S0}, {N}. Anything broken I should look at?', '{S1}, {N}. Which system is acting up?'],
  Cole: ['{S0}, {N}. Got a call to prep for?', '{S1}, {N}. Want to go over the pipeline?'],
  Ledger: ['{S0}, {N}. Want a quick look at the numbers?', '{S1}, {N}. Any invoice or purchase to check?'],
  Sienna: ['{S0}, {N}. What are we making today?', '{S1}, {N}. Want some content ideas?'],
};

function fill(t: string, tod: TimeOfDay, name: string): string {
  return t.replace(/\{([Ss])([012])\}/g, (_m, c: string, i: string) => { const s = SAY[tod][Number(i)]; return c === 's' ? s.toLowerCase() : s; }).replace(/\{N\}/g, name);
}

/** Every greeting this agent may say at this time of day to this name (13 per agent). Pure. */
export function greetingPool(agent: AgentName, tod: TimeOfDay, name: string): string[] {
  return [...COMMON, BY_TIME[tod], ...BY_AGENT[agent]].map((t) => fill(t, tod, name));
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
/** How many of the agent's last greetings to this person are never said again. */
export const NO_REPEAT = 3;

/**
 * Pick a greeting: from greetingPool, never one of `recent` (the last NO_REPEAT, newest first; the
 * comparison ignores case and punctuation), at random (`rng`, for tests). Pure.
 */
export function pickGreeting(o: { agent: AgentName; name: string; now?: Date; recent?: string[]; rng?: () => number }): { text: string; tod: TimeOfDay } {
  const tod = timeOfDay(o.now);
  const pool = greetingPool(o.agent, tod, o.name);
  const avoid = new Set((o.recent ?? []).slice(0, NO_REPEAT).map(norm));
  const fresh = pool.filter((t) => !avoid.has(norm(t)));
  const from = fresh.length ? fresh : pool;
  const r = o.rng ?? Math.random;
  return { text: from[Math.min(from.length - 1, Math.floor(r() * from.length))], tod };
}

/** The agent's last greetings to this person, newest first. */
export async function recentGreetings(db: Db, userId: number, agent: AgentName, n = NO_REPEAT): Promise<string[]> {
  return (await db.query(`SELECT text FROM hq_voice_greetings WHERE user_id=$1 AND agent=$2 ORDER BY id DESC LIMIT $3`, [userId, agent, n])).rows.map((r) => String(r.text));
}

// ---------- the sound, made ahead ----------
/** Greeting sounds kept in memory (raw PCM, ~3 s ≈ 150 KB each), oldest dropped first. */
const SOUND_MAX = 48;
const sounds = new Map<string, Uint8Array>();
/** The next greeting per person and agent, picked (and its sound made) ahead by `prepare`. */
const prepared = new Map<string, { text: string; tod: TimeOfDay; name: string; at: number }>();
const PREPARED_MS = 30 * 60_000;
/** Sounds being made now (one request per text, also when prepare and the call ask at once). */
const making = new Map<string, Promise<Uint8Array | null>>();

/** For tests: forget the sounds and the prepared greetings. */
export function _resetGreetings() { sounds.clear(); prepared.clear(); making.clear(); }

/** The speaking instructions for a greeting: the agent's own, plus how to answer a call. Pure. */
export function greetingStyle(agent: AgentName): string {
  return `${voiceStyle(agent)}\nThis is you picking up a call from someone you work with every day: friendly and easy, a little upbeat, short.`;
}

function soundKey(cfg: Config, agent: AgentName, text: string) {
  return `${cfg.openAiTtsModel}|${voiceFor(cfg, agent)}|${agent}|${text}`;
}
function keep(key: string, pcm: Uint8Array) {
  sounds.delete(key); sounds.set(key, pcm);
  while (sounds.size > SOUND_MAX) sounds.delete(sounds.keys().next().value as string);
}

export interface GreetDeps { db: Db; cfg: Config; user: HqUser; voice: VoiceProvider }
async function speakUsesLastHour(db: Db, userId: number): Promise<number> {
  return Number((await db.query(`SELECT count(*)::int AS n FROM hq_voice_uses WHERE user_id=$1 AND kind='speak' AND created_at > now() - interval '1 hour'`, [userId])).rows[0].n);
}

/**
 * The greeting's sound: from memory, or made now (onBytes gets it as it arrives, so a call never waits
 * for the whole sound). A sound made is kept and counted as one read-aloud. Null = not spoken (the
 * read-aloud limit, or text to speech failed).
 */
async function greetingSound(d: GreetDeps, agent: AgentName, text: string, onBytes?: (b: Uint8Array) => void): Promise<Uint8Array | null> {
  const key = soundKey(d.cfg, agent, text);
  const have = sounds.get(key);
  if (have) { keep(key, have); onBytes?.(have); return have; }
  const busy = making.get(key);
  if (busy) { const pcm = await busy; if (pcm) onBytes?.(pcm); return pcm; }
  if (await speakUsesLastHour(d.db, d.user.id) >= d.cfg.voiceTurnsPerHour * 2) return null;
  const job = (async () => {
    const parts: Uint8Array[] = []; let n = 0;
    try {
      await d.voice.speechStream(text, d.cfg.openAiTtsModel, voiceFor(d.cfg, agent), greetingStyle(agent), (b) => { parts.push(b); n += b.length; onBytes?.(b); });
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'voice greeting sound failed', err: String((e as Error)?.message ?? e).slice(0, 200) }));
      return null;
    }
    const pcm = new Uint8Array(Buffer.concat(parts, n));
    if (!pcm.length) return null;
    keep(key, pcm);
    await d.db.query(`INSERT INTO hq_voice_uses (user_id, kind, seconds, chars) VALUES ($1,'speak',NULL,$2)`, [d.user.id, text.length]);
    return pcm;
  })();
  making.set(key, job);
  try { return await job; } finally { making.delete(key); }
}

type Fail = { status: number; error: string };
const CALL_ID = /^[A-Za-z0-9-]{8,80}$/;

/** The next greeting for this person and agent (the one made ahead, if it still fits). */
async function nextGreeting(d: GreetDeps, agent: AgentName, now: Date): Promise<{ text: string; tod: TimeOfDay }> {
  const name = greetingName(d.user);
  const recent = await recentGreetings(d.db, d.user.id, agent);
  const k = `${d.user.id}:${agent}`;
  const p = prepared.get(k);
  const tod = timeOfDay(now);
  if (p && p.tod === tod && p.name === name && Date.now() - p.at < PREPARED_MS && !recent.map(norm).includes(norm(p.text))) return { text: p.text, tod };
  const picked = pickGreeting({ agent, name, now, recent });
  prepared.set(k, { ...picked, name, at: Date.now() });
  return picked;
}

/** Check a greet request: the agent, and that this person may talk to it. */
function agentOf(user: HqUser, b: any): AgentName | Fail {
  const agent = agentByName(String(b?.agent ?? 'Ada'));
  if (!agent) return { status: 400, error: 'unknown agent' };
  if (!canTalkTo(user, agent)) return { status: 403, error: `${agent} is owner-only` };
  return agent;
}

/** `prepare`: pick the next greeting and make its sound now, so the call starts speaking from memory. */
export async function prepareGreeting(d: GreetDeps, b: any, now = new Date()): Promise<{ prepared: boolean } | Fail> {
  const agent = agentOf(d.user, b);
  if (typeof agent !== 'string') return agent;
  const g = await nextGreeting(d, agent, now);
  return { prepared: Boolean(await greetingSound(d, agent, g.text)) };
}

export type GreetLine =
  | { greet: string; threadId: number; messageId: number }
  | { greet: null; again: true; threadId: number | null }
  | { part: number; audio: string }
  | { part: number; end: true }
  | { audioEnd: true; parts: number; rate: number };

/** 0.1 s of sound per line, like a streamed answer. */
const FRAME_BYTES = 4_800;

/**
 * Greet one call: once per call id. The chat is the one given (checked like a voice turn), else with
 * `latest` the person's latest chat with this agent, else a new one; the greeting is saved there as the
 * agent's message. Lines: `{greet, threadId, messageId}` at once, then the sound as `{part: 0, audio}`
 * PCM lines (from memory, or as text to speech makes it), `{part: 0, end}`, `{audioEnd}`. A call that
 * was greeted already gets `{greet: null, again: true}`. Timing (numbers only) is logged.
 */
export async function greetCall(d: GreetDeps, b: any, emit: (l: GreetLine) => void, opts: { signal?: AbortSignal; now?: Date } = {}): Promise<Fail | null> {
  const t0 = Date.now();
  const agent = agentOf(d.user, b);
  if (typeof agent !== 'string') return agent;
  const callId = String(b?.callId ?? '');
  if (!CALL_ID.test(callId)) return { status: 400, error: 'call id missing' };
  let threadId: number | null = null;
  if (b?.threadId !== undefined && b?.threadId !== null && b?.threadId !== '') {
    threadId = Number(b.threadId);
    if (!Number.isInteger(threadId) || threadId <= 0) return { status: 400, error: 'bad chat id' };
    const th = (await d.db.query(`SELECT user_id, agent FROM hq_chat_threads WHERE id=$1`, [threadId])).rows[0];
    if (!th || (d.user.role !== 'owner' && Number(th.user_id) !== d.user.id)) return { status: 404, error: 'thread not found' };
    if (th.agent !== agent) return { status: 409, error: `This chat is with ${th.agent}, not ${agent}.` };
  } else if (b?.latest === true) threadId = await latestThread(d.db, d.user, agent);
  const again = (await d.db.query(`SELECT thread_id FROM hq_voice_greetings WHERE user_id=$1 AND call_id=$2`, [d.user.id, callId])).rows[0];
  if (again) { emit({ greet: null, again: true, threadId: again.thread_id ? Number(again.thread_id) : threadId }); return null; }

  const g = await nextGreeting(d, agent, opts.now ?? new Date());
  // The sound starts now (from memory: at once), while the greeting is saved.
  const early: Uint8Array[] = []; let send: ((b: Uint8Array) => void) | null = null;
  const sound = greetingSound(d, agent, g.text, (bytes) => { if (send) send(bytes); else early.push(bytes); }).catch(() => null);
  // The call is claimed first (the same call asked twice at once: one greeting, no empty chat).
  const ins = await d.db.query(`INSERT INTO hq_voice_greetings (user_id, agent, call_id, thread_id, text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, call_id) DO NOTHING RETURNING id`, [d.user.id, agent, callId, threadId, g.text]);
  if (!ins.rows[0]) { emit({ greet: null, again: true, threadId }); return null; }
  if (threadId) await d.db.query(`UPDATE hq_chat_threads SET archived_at=NULL, opened_at=now() WHERE id=$1`, [threadId]);
  else {
    threadId = Number((await d.db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title) VALUES ($1,$2,'user','') RETURNING id`, [d.user.id, agent])).rows[0].id);
    await d.db.query(`UPDATE hq_voice_greetings SET thread_id=$2 WHERE id=$1`, [ins.rows[0].id, threadId]);
  }
  const msg = await d.db.query(`INSERT INTO hq_chat_messages (thread_id, role, author, text, usage) VALUES ($1,'assistant',$2,$3,$4) RETURNING id`, [threadId, agent, g.text, JSON.stringify({ via: 'voice', greeting: true })]);
  await d.db.query(`UPDATE hq_chat_threads SET updated_at=now() WHERE id=$1`, [threadId]);
  prepared.delete(`${d.user.id}:${agent}`); // said: the next call picks a new one
  emit({ greet: g.text, threadId, messageId: Number(msg.rows[0].id) });

  let carry: Uint8Array[] = []; let carryN = 0; let firstAudioMs: number | null = null;
  const flush = (all = false) => {
    while (carryN >= FRAME_BYTES || (all && carryN)) {
      const buf = Buffer.concat(carry, carryN); const n = all ? Math.min(buf.length, FRAME_BYTES) : FRAME_BYTES;
      if (firstAudioMs === null) firstAudioMs = Date.now() - t0;
      emit({ part: 0, audio: buf.subarray(0, n).toString('base64') });
      const rest = buf.subarray(n); carry = rest.length ? [rest] : []; carryN = rest.length;
    }
  };
  send = (bytes) => { if (opts.signal?.aborted) return; carry.push(bytes); carryN += bytes.length; flush(); };
  for (const bytes of early.splice(0)) send(bytes);
  const pcm = await sound;
  flush(true);
  if (pcm) emit({ part: 0, end: true });
  emit({ audioEnd: true, parts: pcm ? 1 : 0, rate: PCM_RATE });
  console.log(JSON.stringify({ level: 'info', message: 'voice greeting timing', agent, spoken: Boolean(pcm), firstAudioMs, totalMs: Date.now() - t0 }));
  return null;
}

/** For the GUIDE and tests: how many greetings each agent has per time of day. */
export const GREETINGS_PER_AGENT = COMMON.length + 1 + Math.min(...Object.values(BY_AGENT).map((x) => x.length));
