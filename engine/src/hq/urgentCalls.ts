// Urgent phone calls (Alex 2026-11-29: "Is it possible for the agent to call me when there is something urgent,
// like 'hey, this client said they're ready to sign and want to be onboarded'? I already have a Twilio number.").
// An addition next to the HQ in-app voice call (voice.ts), which stays exactly as it is.
//
// What calls (each type can be switched off in HQ; urgentQueue.ts has the list):
//   ready_to_sign   (Cole calls) Echo reads a reply that says they're ready to sign / start / onboard / "send the contract"
//                   (sean.ts hands it over with queueUrgent; conservative: urgentQueue.readyToSign)
//   meeting_today   a meeting booked for later today (calendar.book, or an Emails row with Meeting Booked At)
//   campaign_alert  a campaign auto-paused for bounces (bounce.check) or a launch refused (campaign.launch)
//   client_negative (Atlas calls, 2026-12-11) a client is upset, disputes a bill or wants to leave/cancel/pause: a client
//                   Slack channel message (slackWatch.ts) or a client's email (gmailWatch.ts); routine notes never call
//   system_down     Riley: the engine queue is stuck, a core job keeps failing, or a Riley "system_down" report
// How: once a minute (urgentTick) the detectors hand new items over (each item once: dedupe_key), then each
// item is called: the message is spoken in that agent's own voice (OpenAI text to speech, voice.ts AGENT_VOICES),
// kept as an mp3 behind a signed link on the engine host that expires in 15 minutes, and Twilio plays it
// (inline TwiML <Play>; Twilio's own <Say> when the audio could not be made). Then one text with the HQ link.
// Safety: the ONLY number ever called or texted here is URGENT_CALL_TO (createTwilio refuses any other, in code);
// never a prospect or client. (Client notification texts, Alex 2026-12-01, are a separate path: portalSms.ts, texts
// only, only to a client login's own saved mobile; nothing ever CALLS a client.) At most 3 calls an hour and 10 a day; no retries: an unanswered call is not
// called again (the text still goes and the item stays in HQ). Quiet hours (default 22:00-07:00 New York): no
// call and no text, only the phone notification (push); the call comes when quiet hours end if it is still not
// handled. System down calls in quiet hours too. Keys and numbers are read from the server .env only and are never
// logged, stored, returned or committed. Off unless URGENT_CALLS=on and every Twilio value is set.
import http from 'node:http';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { AGENTS, agentByName, type AgentName } from './agents.js';
import { AGENT_VOICES, voiceFor, voiceProvider } from './voice.js';
import { notifySafe } from './push.js';
import { firstSeen, watchDue } from './pushWatch.js';
import { createAirtableClient } from '../providers/airtable.js';
import { EMAILS, EF, BK, val } from '../agents/emailsFields.js';
import { URGENT_INFO, URGENT_TYPES, insertUrgent, isUrgentType, queueUrgent, sentence, urgentState, type UrgentItem, type UrgentType } from './urgentQueue.js';
import type { ChatModel } from './chat.js';
import { phoneText } from './smsFormat.js';
import { adaTextsView } from './adaTexts.js';
// Talk back on urgent calls (Alex 2026-11-30): the conversation after the message (only functions cross the import cycle).
import { clipTag, gatherTag, handleTalk, talkSetup, type TalkSetup } from './urgentTalk.js';

export { urgentState, queueUrgent, URGENT_TYPES, URGENT_INFO };

export const URGENT_LIMITS = {
  /** Real calls (tests not counted): per rolling hour and per New York day. */
  perHour: 3,
  perDay: 10,
  /** Texts per New York day (one per call). */
  smsPerDay: 20,
  /** A text with a full list (paused campaigns) stops adding lines here, then "+N more in HQ". */
  listTextMax: 1500,
  /** The signed audio link lives this long. */
  audioTtlMs: 15 * 60_000,
  /** Test calls: one a minute, five an hour. */
  testGapMs: 60_000,
  testsPerHour: 5,
  /** An item not called within this long is dropped (old news). */
  staleMs: 18 * 3_600_000,
  /** A call Twilio has not reported back on after this long is read from Twilio (at most 5 a minute). */
  pollAfterMs: 3 * 60_000,
  /** Ring this long (seconds) before Twilio gives up: no answer. */
  ringSeconds: 30,
} as const;
export const URGENT_EVERY = { fast: 60_000, emails: 10 * 60_000 } as const;
const TZ = 'America/New_York';
const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
/** Twilio's final call statuses (the call is over). */
export const FINAL_CALL: ReadonlySet<string> = FINAL;
const CALL_STATUSES = new Set(['queued', 'initiated', 'ringing', 'in-progress', ...FINAL]);
/** Jobs whose repeated failure means the system is down for Alex (replies, sending, the bounce guard, bookings). */
export const CORE_KINDS = ['reply.send', 'sean.draft', 'inbox.reconcile', 'bounce.check', 'calendar.book'] as const;
export const TEST_TEXT = 'This is a test call from Ada.';

// ---------- New York time (pure) ----------
function nyParts(d: Date): { day: string; minute: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
export const nyDay = (d: Date) => nyParts(d).day;
const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** A New York wall time ("2026-11-30", "07:00") → the instant. Pure. */
export function nyWallToUtc(day: string, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const want = Date.parse(`${day}T00:00:00Z`) + (h * 60 + m) * 60_000;
  let t = want;
  for (let i = 0; i < 4; i++) {
    const p = nyParts(new Date(t));
    const wall = Date.parse(`${p.day}T00:00:00Z`) + p.minute * 60_000;
    if (wall === want) break;
    t += want - wall;
  }
  return new Date(t);
}
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export interface Quiet { quietStart: string; quietEnd: string }
/** Is it quiet hours now (New York)? A start after the end wraps midnight (22:00-07:00); start = end: never quiet. Pure. */
export function inQuiet(now: Date, q: Quiet): boolean {
  if (!HHMM.test(q.quietStart) || !HHMM.test(q.quietEnd)) return false;
  const s = toMin(q.quietStart), e = toMin(q.quietEnd), m = nyParts(now).minute;
  if (s === e) return false;
  return s > e ? m >= s || m < e : m >= s && m < e;
}
/** When the current quiet hours end (now, if it is not quiet hours). Pure. */
export function quietEndsAt(now: Date, q: Quiet): Date {
  if (!inQuiet(now, q)) return now;
  const { day, minute } = nyParts(now);
  const s = toMin(q.quietStart), e = toMin(q.quietEnd);
  return nyWallToUtc(s > e && minute >= s ? addDay(day, 1) : day, q.quietEnd);
}

// ---------- words (pure) ----------
/** "Hey Alexander, it's Echo. <what happened>. <what's needed>. I've put the details in HQ." Pure. */
export function callText(agent: string, what: string, need: string): string {
  return ['Hey Alexander, it\'s ' + (agentByName(agent) ?? 'Ada') + '.', sentence(what, 180), sentence(need, 160), "I've put the details in HQ."].filter(Boolean).join(' ');
}
/** The HQ link for a route ("thread/rec…" → https://hq.dulcy.io/#/thread/rec…). */
export const hqLink = (cfg: Pick<Config, 'hqPublicUrl'>, route: string) => `${cfg.hqPublicUrl}/#/${/^[A-Za-z0-9_\-./%?=&]{1,200}$/.test(route) ? route : 'today'}`;
/** The first line of Alex's text per type ("Echo: Ready to sign"). */
export const TEXT_HEAD: Record<string, string> = { ready_to_sign: 'Ready to sign', meeting_today: 'Meeting booked for today', campaign_alert: 'Campaign alert', client_negative: 'Client upset', system_down: 'System down' };
/**
 * Alex's text for one item (Alex 2026-12-01, "this goes for any text"): "Echo: Ready to sign", a blank line, "• what
 * happened", "• what is needed", a blank line, "Details in HQ: https://hq.dulcy.io/#/thread/rec…". Pure.
 */
export function smsText(agent: string, what: string, link: string, o: { head?: string; need?: string } = {}): string {
  const name = agentByName(agent) ?? 'Ada';
  return phoneText({ head: `${name}: ${o.head || 'Urgent'}`, items: [what, o.need ?? ''], link, linkLabel: 'Details in HQ', max: 480 });
}
/**
 * A text with a full list (Alex 2026-12-01: the call said "14 campaigns … and 12 more" and he could not see which):
 * "<Agent>: <heading>", a blank line, one item per line, a blank line, "Details in HQ: <link>". Items that would take
 * it past `max` characters are left out and counted: "+N more in HQ". Pure.
 */
export function listText(agent: string, stored: string, link: string, max = URGENT_LIMITS.listTextMax): string {
  const name = agentByName(agent) ?? 'Ada';
  const [head = '', ...items] = String(stored ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return phoneText({ head: `${name}: ${head}`, items, link, linkLabel: 'Details in HQ', more: 'more in HQ', max });
}
export const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
/** The call: a 3-second pause (Alex 2026-11-29: by the time he had the phone at his ear the message was nearly over),
 *  then the agent's own voice (<Play>), or Twilio's voice reading the text (<Say>), said twice with a pause between.
 *  With `talk` (Alex 2026-11-30, urgentTalk.ts): the second time and "Anything you want to know?" are inside a speech
 *  <Gather> (he can cut in with a question); silence → "bye for now" and hang up. Pure. */
export function callTwiml(o: { audioUrl?: string | null; text: string; talk?: TalkSetup | null }): string {
  const msg = o.audioUrl ? `<Play>${xml(o.audioUrl)}</Play>` : `<Say voice="Polly.Joanna-Neural" language="en-US">${xml(o.text.slice(0, 600))}</Say>`;
  if (o.talk) return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="3"/>${msg}${gatherTag(o.talk.action, `<Pause length="2"/>${msg}${clipTag(o.talk.ask)}`)}${clipTag(o.talk.bye)}<Hangup/></Response>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="3"/>${msg}<Pause length="2"/>${msg}</Response>`;
}
/** How the agent speaks on the phone (the text-to-speech speaking instructions). Pure. */
export function callStyle(agent: AgentName): string {
  return [
    `Voice: you are ${agent}, Dulcy's ${AGENTS[agent].role}: ${AGENT_VOICES[agent].style}.`,
    'You are phoning Alexander, your boss, because something needs him now. Calm, clear and friendly, a little brisk, like a colleague calling with news. Never alarming, never an announcer or a robot.',
    'Natural pace with small pauses between sentences. Say numbers the way people say them out loud.',
  ].join('\n');
}
/** No phone number, SID or token in a text kept or shown (Twilio's error messages can contain the number). Pure. */
export function scrub(s: unknown): string {
  return String(s ?? '').replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]').replace(/\b(AC|SK|CA|SM)[0-9a-f]{32}\b/gi, '[id]').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export type Outcome = 'answered' | 'no_answer' | 'failed' | 'calling' | 'waiting' | 'limited' | 'off' | 'handled' | 'expired';
/** The row's outcome for HQ's list. Pure. */
export function outcomeOf(status: string, callStatus: string | null): Outcome {
  if (callStatus === 'completed' || callStatus === 'in-progress') return 'answered';
  if (callStatus === 'busy' || callStatus === 'no-answer' || callStatus === 'canceled') return 'no_answer';
  if (callStatus === 'failed' || status === 'failed') return 'failed';
  if (status === 'called' || status === 'calling') return 'calling';
  if (status === 'new' || status === 'held') return 'waiting';
  if (status === 'limited') return 'limited';
  if (status === 'off') return 'off';
  if (status === 'resolved') return 'handled';
  return 'expired';
}

// ---------- Riley: is the system down? (pure) ----------
export interface QueueFacts { waiting: number; oldestWaitMin: number; finished15: number; runningLive: number }
export interface KindFacts { kind: string; failed: number; succeeded: number; error: string }
/**
 * Conservative: the queue is stuck (jobs waiting 15+ minutes, nothing finished in 15 minutes and no job running),
 * or a core job failed 3+ times in the last hour without one success. One item per kind per New York day. Pure.
 */
export function systemDownItems(q: QueueFacts, kinds: KindFacts[], day: string): UrgentItem[] {
  const out: UrgentItem[] = [];
  if (q.waiting > 0 && q.oldestWaitMin >= 15 && q.finished15 === 0 && q.runningLive === 0) {
    out.push({ type: 'system_down', agent: 'Riley', key: `system-down:queue:${day}`, link: 'agents/Riley',
      what: `The engine is stuck: ${q.waiting} job${q.waiting === 1 ? ' has' : 's have'} been waiting ${q.oldestWaitMin} minutes and nothing has run`,
      need: 'Replies and sending are on hold until it is restarted' });
  }
  for (const k of kinds) {
    if (!(CORE_KINDS as readonly string[]).includes(k.kind) || k.failed < 3 || k.succeeded > 0) continue;
    out.push({ type: 'system_down', agent: 'Riley', key: `system-down:${k.kind}:${day}`, link: 'agents/Riley',
      what: `${KIND_WORDS[k.kind] ?? k.kind} failed ${k.failed} times in the last hour`, need: 'It needs a look now; the error is in HQ' });
  }
  return out;
}
const KIND_WORDS: Record<string, string> = {
  'reply.send': 'Sending replies', 'sean.draft': "Echo's reply drafting", 'inbox.reconcile': 'The reply check', 'bounce.check': 'The bounce check', 'calendar.book': 'Meeting booking',
};

// ---------- Twilio (REST through fetch; only ever Alex's number) ----------
export interface TwilioApi {
  call(to: string, twiml: string, statusCallback: string): Promise<{ sid: string; status: string }>;
  sms(to: string, body: string): Promise<{ sid: string; status: string }>;
  fetchCall(sid: string): Promise<{ status: string; seconds: number | null }>;
}
/** Is this exactly URGENT_CALL_TO (and the feature on)? The one check every call and text goes through. Pure. */
export function isAlexNumber(cfg: Parameters<typeof urgentState>[0], to: unknown): boolean {
  return urgentState(cfg).on && typeof to === 'string' && to === cfg.urgentCallTo;
}
export class UrgentRefused extends Error {}
const TWILIO = 'https://api.twilio.com/2010-04-01';

/**
 * One request to Twilio's REST API for this account (the API key or the auth token), through fetch. Errors are
 * scrubbed of numbers and IDs. No number check here: createTwilio (Alex's urgent calls and texts, only URGENT_CALL_TO)
 * and portalSms.ts (client notification texts, only a client login's own saved mobile) each guard their own.
 */
export function twilioRequest(cfg: Config, fetchImpl: typeof fetch = fetch): (method: 'GET' | 'POST', path: string, form?: URLSearchParams) => Promise<any> {
  const user = cfg.twilioApiKeySid && cfg.twilioApiKeySecret ? cfg.twilioApiKeySid : cfg.twilioAccountSid ?? '';
  const pass = cfg.twilioApiKeySid && cfg.twilioApiKeySecret ? cfg.twilioApiKeySecret : cfg.twilioAuthToken ?? '';
  const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const base = `${TWILIO}/Accounts/${encodeURIComponent(cfg.twilioAccountSid ?? '')}`;
  return async (method, path, form) => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: { authorization: auth, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: form?.toString(), signal: AbortSignal.timeout(20_000) });
    } catch { throw new Error('Twilio: network error or timeout'); }
    const text = await res.text().catch(() => '');
    let j: any = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new Error(`Twilio refused (HTTP ${res.status}${j?.code ? `, code ${j.code}` : ''}): ${scrub(j?.message ?? text)}`);
    return j ?? {};
  };
}

/** Twilio's REST API through fetch (tests pass a fake fetch). Calls and texts to any number but URGENT_CALL_TO are refused before anything is sent. */
export function createTwilio(cfg: Config, fetchImpl: typeof fetch = fetch): TwilioApi {
  const req = twilioRequest(cfg, fetchImpl);
  const guard = (to: string) => { if (!isAlexNumber(cfg, to)) throw new UrgentRefused('refused: urgent calls and texts only ever go to URGENT_CALL_TO'); };
  return {
    async call(to, twiml, statusCallback) {
      guard(to);
      // TimeLimit: a talk-back call (urgentTalk.ts) ends by itself after 10 minutes, whatever happens.
      const f = new URLSearchParams({ To: to, From: cfg.twilioFrom ?? '', Twiml: twiml, Timeout: String(URGENT_LIMITS.ringSeconds), TimeLimit: '600', StatusCallback: statusCallback, StatusCallbackMethod: 'POST' });
      for (const e of ['initiated', 'ringing', 'answered', 'completed']) f.append('StatusCallbackEvent', e);
      const j = await req('POST', '/Calls.json', f);
      return { sid: String(j.sid ?? ''), status: String(j.status ?? 'queued') };
    },
    async sms(to, body) {
      guard(to);
      const j = await req('POST', '/Messages.json', new URLSearchParams({ To: to, From: cfg.twilioFrom ?? '', Body: body.slice(0, 1600) }));
      return { sid: String(j.sid ?? ''), status: String(j.status ?? 'queued') };
    },
    async fetchCall(sid) {
      if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new Error('not a call id');
      const j = await req('GET', `/Calls/${sid}.json`);
      const secs = Number(j.duration);
      return { status: String(j.status ?? ''), seconds: Number.isFinite(secs) ? secs : null };
    },
  };
}

/** Twilio's webhook signature: base64 HMAC-SHA1 of the full URL + each POST parameter (sorted by name) as name+value. Pure. */
export function twilioSignature(authToken: string, url: string, params: URLSearchParams | Record<string, string>): string {
  const entries = (params instanceof URLSearchParams ? [...params.entries()] : Object.entries(params)).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  return createHmac('sha1', authToken).update(url + entries.map(([k, v]) => k + v).join(''), 'utf8').digest('base64');
}
export const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

// ---------- the spoken message (signed, 15-minute link) ----------
/** Text to speech for one call (default: OpenAI, the agent's voice and phone-call instructions; tests pass a fake). */
export type CallTts = (text: string, agent: AgentName) => Promise<Uint8Array>;
export function defaultTts(cfg: Config, fetchImpl?: typeof fetch): CallTts {
  const v = voiceProvider(cfg, fetchImpl, 'urgent calls');
  return (text, agent) => v.speech(text, cfg.openAiTtsModel, voiceFor(cfg, agent), callStyle(agent));
}
const audioKey = (cfg: Pick<Config, 'engineSecret'>) => createHash('sha256').update(`urgent-audio:${cfg.engineSecret}`).digest();
export function audioSig(cfg: Pick<Config, 'engineSecret'>, id: string, exp: number): string {
  return createHmac('sha256', audioKey(cfg)).update(`${id}.${exp}`).digest('base64url');
}
export function audioUrl(cfg: Pick<Config, 'engineSecret' | 'enginePublicUrl'>, id: string, exp: number): string {
  return `${cfg.enginePublicUrl}/twilio/audio/${id}.mp3?e=${exp}&s=${audioSig(cfg, id, exp)}`;
}
/** Is this audio link valid now: a 32-hex id, not expired, at most 15 minutes ahead, the right signature? Pure. */
export function audioLinkOk(cfg: Pick<Config, 'engineSecret'>, id: string, e: string | null, s: string | null, now = Date.now()): boolean {
  const exp = Number(e);
  if (!/^[0-9a-f]{32}$/.test(id) || !Number.isInteger(exp) || !s || s.length > 100) return false;
  const nowSec = Math.floor(now / 1000);
  if (exp < nowSec || exp > nowSec + URGENT_LIMITS.audioTtlMs / 1000 + 60) return false;
  return same(audioSig(cfg, id, exp), s);
}
export async function saveAudio(db: Db, cfg: Config, callId: number, mp3: Uint8Array, now: Date): Promise<string> {
  const id = randomBytes(16).toString('hex');
  const exp = Math.floor((now.getTime() + URGENT_LIMITS.audioTtlMs) / 1000);
  await db.query(`INSERT INTO hq_urgent_audio (id, call_id, mp3, expires_at) VALUES ($1,$2,$3,$4)`, [id, callId, Buffer.from(mp3), new Date(exp * 1000)]);
  return audioUrl(cfg, id, exp);
}

// ---------- settings (the owner's switches) ----------
/** adaTexts: Ada texts Alex first (hq/adaTexts.ts, 2026-12-11); its own switch, independent of the call switch. */
export interface UrgentSettings extends Quiet { on: boolean; types: Record<UrgentType, boolean>; adaTexts: boolean }
export const DEFAULT_URGENT: UrgentSettings = { on: true, quietStart: '22:00', quietEnd: '07:00', types: Object.fromEntries(URGENT_TYPES.map((t) => [t, true])) as Record<UrgentType, boolean>, adaTexts: true };
export async function getUrgentSettings(db: Db): Promise<UrgentSettings> {
  const r = (await db.query(`SELECT calls_on, quiet_start, quiet_end, types, ada_texts FROM hq_urgent_settings WHERE id=1`)).rows[0];
  if (!r) return { ...DEFAULT_URGENT, types: { ...DEFAULT_URGENT.types } };
  const types = { ...DEFAULT_URGENT.types };
  for (const t of URGENT_TYPES) if (typeof r.types?.[t] === 'boolean') types[t] = r.types[t];
  return { on: r.calls_on, quietStart: HHMM.test(r.quiet_start) ? r.quiet_start : DEFAULT_URGENT.quietStart, quietEnd: HHMM.test(r.quiet_end) ? r.quiet_end : DEFAULT_URGENT.quietEnd, types, adaTexts: r.ada_texts !== false };
}
/** Change some switches: on, quietStart / quietEnd ("HH:MM", New York), types {type: true/false}, adaTexts. Returns the settings or the error text. */
export async function saveUrgentSettings(db: Db, body: any): Promise<UrgentSettings | string> {
  const next = await getUrgentSettings(db);
  let changed = false;
  if (body?.on !== undefined) { if (typeof body.on !== 'boolean') return 'on is true or false.'; next.on = body.on; changed = true; }
  if (body?.adaTexts !== undefined) { if (typeof body.adaTexts !== 'boolean') return 'adaTexts is true or false.'; next.adaTexts = body.adaTexts; changed = true; }
  for (const k of ['quietStart', 'quietEnd'] as const) {
    if (body?.[k] === undefined) continue;
    if (typeof body[k] !== 'string' || !HHMM.test(body[k])) return 'Quiet hours are times like 22:00 and 07:00.';
    next[k] = body[k]; changed = true;
  }
  if (body?.types !== undefined) {
    if (!body.types || typeof body.types !== 'object' || Array.isArray(body.types)) return 'types is an object of true/false.';
    for (const [k, v] of Object.entries(body.types)) {
      if (!isUrgentType(k) || typeof v !== 'boolean') return `Unknown type or value: ${String(k).slice(0, 40)}.`;
      next.types[k] = v; changed = true;
    }
  }
  if (!changed) return 'Send on, quietStart, quietEnd, types or adaTexts.';
  await db.query(
    `INSERT INTO hq_urgent_settings (id, calls_on, quiet_start, quiet_end, types, ada_texts, updated_at) VALUES (1,$1,$2,$3,$4,$5,now())
     ON CONFLICT (id) DO UPDATE SET calls_on=$1, quiet_start=$2, quiet_end=$3, types=$4, ada_texts=$5, updated_at=now()`,
    [next.on, next.quietStart, next.quietEnd, JSON.stringify(next.types), next.adaTexts]);
  return next;
}

// ---------- detectors (each bounded; first run only records what is there) ----------
type At = Pick<HqAirtable, 'list'>;

/**
 * The paused campaigns listed in a bounce report body ("• <name> (<id>) [ws]: bounce 5.1% at 97% progress"): only the
 * "Paused" section. The saved report has real emoji (reports.ts turns ":eyes:" into 👀), so the watch and "could not
 * check" sections start with either form, or their words; a line that says "not paused" (Skip Bounce Pause) is never
 * counted (2026-12-01: a call said 14 paused when 1 was). Pure.
 */
export function pausedCampaigns(body: string): { client: string; name: string; id: string; bounce: string }[] {
  const sec = String(body ?? '').split(/\n(?=[^\S\n]*(?::eyes:|:grey_question:|\u{1F440}|\u2754|\u2753|Watch, bounce|Could not check))/u)[0] ?? '';
  if (!/Paused|would pause/i.test(sec)) return [];
  const out: { client: string; name: string; id: string; bounce: string }[] = [];
  for (const line of sec.split('\n')) {
    if (/not paused/i.test(line)) continue;
    const m = /^•\s*(.+?)\s*\((\d+)\)(?:\s*\[[^\]]*\])?:\s*bounce\s*([\d.]+)%/.exec(line.trim());
    if (!m) continue;
    const full = m[1];
    const c = /^\[([^\]]+)\]\s*(.*)$/.exec(full);
    out.push({ client: c ? c[1].replace(/\s*\(Internal\)\s*/i, ' ').trim() : '', name: (c ? c[2] : full).trim(), id: m[2], bounce: m[3] });
  }
  return out;
}

/** The text's list: "<n> campaign(s) auto-paused for bounces over 4%:" then "• Client — Name (id): 6.61%" per campaign. Pure. */
export function pausedList(named: { client: string; name: string; id: string; bounce: string }[]): string {
  const head = `${named.length} campaign${named.length === 1 ? '' : 's'} auto-paused for bounces over 4%:`;
  const line = (c: (typeof named)[number]) => `• ${c.client ? `${c.client} · ` : ''}${c.name.replace(/\s+/g, ' ').slice(0, 90).trim()} (${c.id}): ${c.bounce}%`;
  return [head, ...named.map(line)].join('\n');
}

/** One paused campaign said out loud: client, a short name, the number and the bounce. Pure. */
export function spokenCampaign(c: { client: string; name: string; id: string; bounce: string }): string {
  const short = c.name.replace(/,?\s*(USA|US\/UK\/CA|US|DiscoLike|Discolike)\b/g, '').replace(/\s{2,}/g, ' ').slice(0, 70).trim();
  return `${c.client ? `${c.client} · ` : ''}${short}, campaign ${c.id}, at ${c.bounce} percent`;
}

/** Campaign auto-paused for bounces, or a launch refused (live urgent reports of the last 2 hours). */
async function reportItems(db: Db, now: Date): Promise<number> {
  const rows = (await db.query(
    `SELECT id, kind, title, body FROM hq_reports WHERE urgent AND NOT dry_run AND kind IN ('bounce_check','launch_refused','system_down') AND created_at > $1 ORDER BY id DESC LIMIT 20`,
    [new Date(now.getTime() - 2 * 3_600_000)])).rows;
  const fresh = new Set(await firstSeen(db, 'urgent-reports', 'urgent-report', rows.map((r) => String(r.id)), now));
  let n = 0;
  for (const r of rows) {
    if (!fresh.has(String(r.id))) continue;
    const title = String(r.title ?? '');
    let it: UrgentItem;
    if (r.kind === 'bounce_check') {
      const count = Number(/(\d+)\s+paused/.exec(title)?.[1]) || 1;
      // Say WHICH campaign (Alex 2026-11-30: "it called and texted me a campaign was paused for bounce, but which campaign?").
      const named = pausedCampaigns(String(r.body ?? ''));
      const list = named.slice(0, 2).map(spokenCampaign).join('; and ');
      const more = named.length > 2 ? `, and ${named.length - 2} more` : '';
      it = { type: 'campaign_alert', agent: 'Atlas', key: `report:${r.id}`, ref: String(r.id), link: `report/${r.id}`,
        // The call says the first 2; the text lists every one (Alex 2026-12-01).
        text: named.length ? pausedList(named) : undefined,
        what: named.length
          ? `${named.length === 1 ? 'A campaign was' : `${named.length} campaigns were`} auto-paused for bounces over 4 percent: ${list}${more}`
          : count === 1 ? 'A campaign was auto-paused for bounces over 4 percent' : `${count} campaigns were auto-paused for bounces over 4 percent`,
        need: 'It needs a look before it goes back on' };
    } else if (r.kind === 'launch_refused') {
      const name = /^Launch refused:\s*(.+?)\s*\(nothing launched\)/.exec(title)?.[1] ?? 'a campaign';
      it = { type: 'campaign_alert', agent: 'Atlas', key: `report:${r.id}`, ref: String(r.id), link: `report/${r.id}`,
        what: `The launch of ${name.slice(0, 80)} was refused by the launch checks, so nothing went out`, need: 'A check needs fixing before it can launch',
        text: ['Launch refused', `${name.slice(0, 120)}: nothing went out`, 'A launch check needs fixing first'].join('\n') };
    } else {
      it = { type: 'system_down', agent: 'Riley', key: `report:${r.id}`, ref: String(r.id), link: `report/${r.id}`, what: title.replace(/^Riley:\s*/i, '') || 'A system is down', need: 'It needs a look now' };
    }
    if (await insertUrgent(db, it, now)) n++;
  }
  return n;
}

/** Meetings Echo booked (calendar.book, live, last 2 hours) that start later today (New York). */
async function bookedJobItems(db: Db, now: Date): Promise<number> {
  const rows = (await db.query(
    `SELECT record_id, result FROM jobs WHERE kind='calendar.book' AND status='succeeded' AND NOT dry_run AND updated_at > $1 ORDER BY id DESC LIMIT 20`,
    [new Date(now.getTime() - 2 * 3_600_000)])).rows;
  let n = 0;
  for (const r of rows) {
    const start = Date.parse(String(r.result?.start ?? ''));
    if (r.result?.booked !== true || !Number.isFinite(start) || start <= now.getTime() || nyDay(new Date(start)) !== nyDay(now) || !/^rec[A-Za-z0-9]{14}$/.test(String(r.record_id))) continue;
    const w = sentence(r.result?.who, 80).replace(/\.$/, '');
    const who = w ? w[0].toUpperCase() + w.slice(1) : 'A prospect';
    const at = new Date(start).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
    if (await insertUrgent(db, {
      type: 'meeting_today', agent: 'Echo', key: `meeting:${r.record_id}:${nyDay(new Date(start))}`, ref: String(r.record_id), link: `thread/${r.record_id}`, meetingAt: new Date(start),
      what: `${who} just booked a meeting for today at ${at} Eastern`, need: 'Check the time works and get ready for the call',
    }, now)) n++;
  }
  return n;
}

/** Meetings booked by any route (Emails rows with Meeting Booked At in the last day) whose call day is today. */
async function bookedEmailItems(db: Db, at: At, now: Date): Promise<number> {
  const today = nyDay(now);
  const rows = (await at.list(EMAILS, `IS_AFTER({Meeting Booked At},DATEADD(NOW(),-1,'days'))`, [BK.meetingBookedAt, BK.callDate, EF.leadName, EF.company], 100))
    .filter((r) => val(r.fields[BK.callDate]).slice(0, 10) === today);
  const fresh = new Set(await firstSeen(db, 'urgent-emails', 'urgent-meeting', rows.map((r) => `${r.id}:${today}`), now));
  let n = 0;
  for (const r of rows) {
    if (!fresh.has(`${r.id}:${today}`)) continue;
    const name = sentence(val(r.fields[EF.leadName]), 60).replace(/\.$/, ''), co = sentence(val(r.fields[EF.company]), 60).replace(/\.$/, '');
    const who = name && co ? `${name} at ${co}` : name || co || 'A prospect';
    if (await insertUrgent(db, {
      type: 'meeting_today', agent: 'Echo', key: `meeting:${r.id}:${today}`, ref: r.id, link: `thread/${r.id}`,
      what: `${who} booked a meeting for today`, need: 'Check the time and get ready for the call',
    }, now)) n++;
  }
  return n;
}

/** Riley: the queue stuck, or a core job failing again and again (Postgres only). */
async function systemItems(db: Db, now: Date): Promise<number> {
  const q = (await db.query(
    `SELECT (SELECT count(*)::int FROM jobs WHERE status='queued' AND run_after < $1) AS waiting,
            (SELECT COALESCE(EXTRACT(EPOCH FROM ($2::timestamptz - min(run_after)))/60, 0)::int FROM jobs WHERE status='queued' AND run_after < $1) AS oldest,
            (SELECT count(*)::int FROM jobs WHERE status IN ('succeeded','failed','needs_review') AND updated_at > $1) AS finished,
            (SELECT count(*)::int FROM jobs WHERE status='running' AND (lease_until IS NULL OR lease_until > $2)) AS running`,
    [new Date(now.getTime() - 15 * 60_000), now])).rows[0];
  const kinds = (await db.query(
    `SELECT kind, count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status='succeeded')::int AS succeeded,
            (array_agg(left(COALESCE(error,''),200) ORDER BY id DESC))[1] AS error
     FROM jobs WHERE NOT dry_run AND kind = ANY($1) AND updated_at > $2 AND status IN ('failed','succeeded') GROUP BY kind`,
    [CORE_KINDS, new Date(now.getTime() - 3_600_000)])).rows;
  const items = systemDownItems({ waiting: Number(q.waiting), oldestWaitMin: Number(q.oldest), finished15: Number(q.finished), runningLive: Number(q.running) },
    kinds.map((k) => ({ kind: String(k.kind), failed: Number(k.failed), succeeded: Number(k.succeeded), error: String(k.error ?? '') })), nyDay(now));
  let n = 0;
  for (const it of items) if (await insertUrgent(db, it, now)) n++;
  return n;
}

// ---------- calling ----------
export interface UrgentDeps {
  /** Twilio's REST API is reached through this (tests pass a fake: nothing goes out from tests). */
  twilioFetch?: typeof fetch;
  tts?: CallTts;
  at?: At;
  /** Talk back (urgentTalk.ts): the chat model and Airtable for the agent's answers (default: Claude, AIRTABLE_API_KEY). */
  chatModel?: ChatModel;
  chatAt?: HqAirtable;
  /** Tests: the per-turn budget and the wait for a slow answer (default 12 s / 10 s). */
  talkBudgetMs?: number;
  talkWaitMs?: number;
}
interface Row { id: number; type: string; agent: string; dedupe_key: string; what: string; need: string; link: string; ref: string | null; meeting_at: Date | null; status: string; created_at: Date; sms_text?: string | null }

async function callCounts(db: Db, now: Date): Promise<{ hour: number; day: number; sms: number }> {
  const dayStart = nyWallToUtc(nyDay(now), '00:00');
  const r = (await db.query(
    `SELECT count(*) FILTER (WHERE called_at > $1)::int AS hour, count(*) FILTER (WHERE called_at >= $2)::int AS day,
            count(*) FILTER (WHERE sms_status='sent' AND updated_at >= $2)::int AS sms
     FROM hq_urgent_calls WHERE type <> 'test' AND (called_at IS NOT NULL OR sms_status='sent')`, [new Date(now.getTime() - 3_600_000), dayStart])).rows[0];
  return { hour: Number(r.hour), day: Number(r.day), sms: Number(r.sms) };
}

/** Has this item been handled since it came in (so a call after quiet hours is not needed)? */
async function handled(db: Db, row: Row, now: Date): Promise<string> {
  if (row.type === 'meeting_today' && row.meeting_at && new Date(row.meeting_at).getTime() <= now.getTime()) return 'the meeting time has passed';
  if (row.type === 'ready_to_sign' && row.ref) {
    const sent = (await db.query(`SELECT 1 FROM hq_draft_events WHERE email_record=$1 AND kind IN ('sent','edit_sent') AND created_at > $2 LIMIT 1`, [row.ref, row.created_at])).rows[0];
    if (sent) return 'a reply was sent on the thread';
  }
  return '';
}

/**
 * Call Alex for one row (claimed first, so it is never called twice), then text him (not for a test). The only
 * number is cfg.urgentCallTo. Limits: 3 calls an hour, 10 a day (over: the text only), 20 texts a day.
 */
export async function placeCall(db: Db, cfg: Config, deps: UrgentDeps, row: Pick<Row, 'id' | 'type' | 'agent' | 'what' | 'need' | 'link'> & { sms_text?: string | null }, now = new Date()): Promise<{ status: string; callStatus?: string; audio?: string; sms?: string; error?: string }> {
  const test = row.type === 'test';
  const claim = await db.query(`UPDATE hq_urgent_calls SET status='calling', updated_at=$2 WHERE id=$1 AND status IN ('new','held') RETURNING id`, [row.id, now]);
  if (!claim.rowCount) return { status: 'skipped' };
  const twilio = createTwilio(cfg, deps.twilioFetch);
  const to = cfg.urgentCallTo ?? '';
  const agent: AgentName = agentByName(row.agent) ?? 'Ada';
  const counts = test ? { hour: 0, day: 0, sms: 0 } : await callCounts(db, now);
  const out: { status: string; callStatus?: string; audio?: string; sms?: string; error?: string } = { status: 'called' };
  if (!test && (counts.hour >= URGENT_LIMITS.perHour || counts.day >= URGENT_LIMITS.perDay)) {
    out.status = 'limited';
    out.error = counts.day >= URGENT_LIMITS.perDay ? `${URGENT_LIMITS.perDay} calls today already: text only` : `${URGENT_LIMITS.perHour} calls this hour already: text only`;
    await db.query(`UPDATE hq_urgent_calls SET status='limited', error=$2, updated_at=$3 WHERE id=$1`, [row.id, out.error, now]);
  } else {
    const text = test ? TEST_TEXT : callText(agent, row.what, row.need);
    let url: string | null = null;
    try {
      const mp3 = await (deps.tts ?? defaultTts(cfg))(text, agent);
      if (!mp3?.length) throw new Error('no audio');
      url = await saveAudio(db, cfg, row.id, mp3, now);
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'urgent call audio not made; Twilio reads the text', err: scrub((e as Error).message ?? e) }));
    }
    out.audio = url ? 'agent' : 'say';
    // Talk back (Alex 2026-11-30): after the message the agent asks "Anything you want to know?" and listens.
    let talk: TalkSetup | null = null;
    try { talk = await talkSetup(db, cfg, deps, row.id, agent, now); } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'urgent call talk-back not set up; one-way call', err: scrub((e as Error).message ?? e) }));
    }
    try {
      const r = await twilio.call(to, callTwiml({ audioUrl: url, text, talk }), `${cfg.enginePublicUrl}/twilio/status`);
      out.callStatus = CALL_STATUSES.has(r.status) ? r.status : 'queued';
      await db.query(`UPDATE hq_urgent_calls SET status='called', call_sid=$2, call_status=$3, called_at=$4, audio=$5, error=NULL, updated_at=$4 WHERE id=$1`,
        [row.id, /^CA[0-9a-f]{32}$/i.test(r.sid) ? r.sid : null, out.callStatus, now, out.audio]);
    } catch (e) {
      out.status = 'failed'; out.error = scrub((e as Error).message ?? e);
      await db.query(`UPDATE hq_urgent_calls SET status='failed', audio=$2, error=$3, updated_at=$4 WHERE id=$1`, [row.id, out.audio, out.error, now]);
      console.error(JSON.stringify({ level: 'warn', message: 'urgent call not placed', type: row.type, err: out.error }));
    }
  }
  if (!test) {
    if (counts.sms >= URGENT_LIMITS.smsPerDay) out.sms = 'skipped';
    else {
      const body = row.sms_text ? listText(agent, row.sms_text, hqLink(cfg, row.link)) : smsText(agent, row.what, hqLink(cfg, row.link), { head: TEXT_HEAD[row.type], need: row.need });
      try { await twilio.sms(to, body); out.sms = 'sent'; } catch (e) {
        out.sms = 'failed';
        console.error(JSON.stringify({ level: 'warn', message: 'urgent text not sent', type: row.type, err: scrub((e as Error).message ?? e) }));
      }
    }
    await db.query(`UPDATE hq_urgent_calls SET sms_status=$2, updated_at=$3 WHERE id=$1`, [row.id, out.sms, now]);
  }
  return out;
}

/** The push's key: the same as the push the watch loop sends for that thing (a meeting, a report), so it is pushed once. */
const pushKey = (r: Row) => (r.type === 'meeting_today' && r.ref ? `booked:${r.ref}` : r.dedupe_key.startsWith('report:') ? r.dedupe_key : `urgent-call:${r.dedupe_key}`).slice(0, 200);

/** Work the waiting items: push each new one; type off / switched off; quiet hours → held; else call. */
async function processItems(db: Db, cfg: Config, deps: UrgentDeps, st: UrgentSettings, now: Date): Promise<{ called: number; held: number }> {
  const out = { called: 0, held: 0 };
  await db.query(`UPDATE hq_urgent_calls SET status='expired', updated_at=$2 WHERE status IN ('new','held') AND type <> 'test' AND created_at < $1`, [new Date(now.getTime() - URGENT_LIMITS.staleMs), now]);
  const rows = (await db.query(
    `SELECT id, type, agent, dedupe_key, what, need, link, ref, meeting_at, status, created_at, sms_text FROM hq_urgent_calls
     WHERE type <> 'test' AND (status='new' OR (status='held' AND call_after <= $1)) ORDER BY id LIMIT 20`, [now])).rows as Row[];
  const quiet = inQuiet(now, st);
  for (const r of rows) {
    if (r.status === 'new') {
      // The phone notification always goes (quiet hours too); the same key is never pushed twice.
      await notifySafe(db, { type: 'urgent', audience: 'owner', agent: r.agent, money: r.agent === 'Ledger', title: `${r.agent}: ${r.what.replace(/\.$/, '')}`, body: r.need, url: r.link, dedupeKey: pushKey(r) }, now);
    }
    if (!st.on || !isUrgentType(r.type) || !st.types[r.type]) {
      await db.query(`UPDATE hq_urgent_calls SET status='off', error=$2, updated_at=$3 WHERE id=$1 AND status IN ('new','held')`, [r.id, !st.on ? 'urgent calls are switched off in HQ' : 'this type does not call (HQ setting)', now]);
      continue;
    }
    if (quiet && r.type !== 'system_down') {
      if (r.status === 'new') { await db.query(`UPDATE hq_urgent_calls SET status='held', call_after=$2, updated_at=$3 WHERE id=$1 AND status='new'`, [r.id, quietEndsAt(now, st), now]); out.held++; }
      continue;
    }
    const why = await handled(db, r, now);
    if (why) { await db.query(`UPDATE hq_urgent_calls SET status='resolved', error=$2, updated_at=$3 WHERE id=$1 AND status IN ('new','held')`, [r.id, why, now]); continue; }
    const res = await placeCall(db, cfg, deps, r, now);
    if (res.status === 'called') out.called++;
  }
  return out;
}

/** Calls Twilio has not reported back on: read them (at most 5 a run). Works with an API key too. */
async function refreshStatuses(db: Db, cfg: Config, deps: UrgentDeps, now: Date): Promise<number> {
  const rows = (await db.query(
    `SELECT id, call_sid FROM hq_urgent_calls WHERE call_sid IS NOT NULL AND (call_status IS NULL OR NOT (call_status = ANY($1))) AND called_at < $2 AND called_at > $3 ORDER BY id LIMIT 5`,
    [[...FINAL], new Date(now.getTime() - URGENT_LIMITS.pollAfterMs), new Date(now.getTime() - 3 * 3_600_000)])).rows;
  if (!rows.length) return 0;
  const twilio = createTwilio(cfg, deps.twilioFetch);
  let n = 0;
  for (const r of rows) {
    try {
      const c = await twilio.fetchCall(String(r.call_sid));
      if (!CALL_STATUSES.has(c.status)) continue;
      await db.query(`UPDATE hq_urgent_calls SET call_status=$2, call_seconds=COALESCE($3, call_seconds), updated_at=$4 WHERE id=$1`, [r.id, c.status, c.seconds, now]);
      n++;
    } catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'urgent call status not read', err: scrub((e as Error).message ?? e) })); }
  }
  return n;
}

export interface UrgentTickResult { ran: string[]; queued: number; called: number; held: number; skipped?: string }
/** One minute of urgent calls: detectors (while switched on), then the waiting items, then statuses, then old audio. */
export async function urgentTick(db: Db, cfg: Config, deps: UrgentDeps = {}, now = new Date()): Promise<UrgentTickResult> {
  const out: UrgentTickResult = { ran: [], queued: 0, called: 0, held: 0 };
  const state = urgentState(cfg);
  if (!state.on) { out.skipped = state.reason; return out; }
  const st = await getUrgentSettings(db);
  const run = async (name: string, everyMs: number, fn: () => Promise<number>) => {
    if (!(await watchDue(db, name, everyMs, now))) return;
    try { out.queued += await fn(); out.ran.push(name); } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'urgent watch failed', watch: name, err: scrub((e as Error).message ?? e) }));
    }
  };
  if (st.on) {
    await run('urgent-fast', URGENT_EVERY.fast, async () => (await reportItems(db, now)) + (await bookedJobItems(db, now)) + (await systemItems(db, now)));
    if (deps.at && st.types.meeting_today) { const at = deps.at; await run('urgent-emails', URGENT_EVERY.emails, () => bookedEmailItems(db, at, now)); }
  }
  const p = await processItems(db, cfg, deps, st, now);
  out.called = p.called; out.held = p.held;
  await refreshStatuses(db, cfg, deps, now).catch(() => 0);
  await db.query(`DELETE FROM hq_urgent_audio WHERE expires_at < $1`, [new Date(now.getTime() - 60_000)]);
  return out;
}

/** Start the loop (every minute). Off unless URGENT_CALLS=on and every Twilio value is set. */
export function startUrgentLoop(db: Db, cfg: Config, signal: AbortSignal, deps: UrgentDeps = {}): void {
  const state = urgentState(cfg);
  if (!state.on) { if (cfg.urgentCallsOn) console.warn(JSON.stringify({ level: 'warn', message: 'urgent calls not started', reason: state.reason })); return; }
  const at = deps.at ?? (cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : undefined);
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await urgentTick(db, cfg, { ...deps, at });
      if (r.queued || r.called || r.held) console.log(JSON.stringify({ level: 'info', message: 'urgent calls', ran: r.ran, queued: r.queued, called: r.called, held: r.held }));
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', message: 'urgent tick failed', err: scrub((e as Error).message ?? e) }));
    } finally { busy = false; }
  };
  const t = setInterval(() => { void tick(); }, 60_000);
  signal.addEventListener('abort', () => clearInterval(t));
}

// ---------- test call (owner only) ----------
export async function testCall(db: Db, cfg: Config, deps: UrgentDeps, user: Pick<HqUser, 'role'>, now = new Date()): Promise<{ status: number; body: unknown }> {
  if (user.role !== 'owner') return { status: 403, body: { error: 'Only the owner can place a test call.' } };
  const state = urgentState(cfg);
  if (!state.on) return { status: 400, body: { error: state.reason } };
  const last = (await db.query(`SELECT max(created_at) AS at, count(*) FILTER (WHERE created_at > $1)::int AS n FROM hq_urgent_calls WHERE type='test'`, [new Date(now.getTime() - 3_600_000)])).rows[0];
  if (last?.at && now.getTime() - new Date(last.at).getTime() < URGENT_LIMITS.testGapMs) return { status: 429, body: { error: 'One test call a minute: wait a moment.' } };
  if (Number(last?.n) >= URGENT_LIMITS.testsPerHour) return { status: 429, body: { error: `${URGENT_LIMITS.testsPerHour} test calls this hour already. Try again later.` } };
  const id = Number((await db.query(
    `INSERT INTO hq_urgent_calls (type, agent, dedupe_key, what, need, link, created_at, updated_at) VALUES ('test','Ada',$1,$2,'','notifications',$3,$3) RETURNING id`,
    [`test:${now.getTime()}:${randomBytes(4).toString('hex')}`, TEST_TEXT, now])).rows[0].id);
  const r = await placeCall(db, cfg, deps, { id, type: 'test', agent: 'Ada', what: TEST_TEXT, need: '', link: 'notifications' }, now);
  if (r.status !== 'called') return { status: 502, body: { error: `The test call was not placed: ${r.error ?? r.status}` } };
  return { status: 200, body: { ok: true, audio: r.audio, callStatus: r.callStatus } };
}

// ---------- the HQ API (/hq/api/urgent/*), owner only ----------
const OUTCOME_LABEL: Record<Outcome, string> = {
  answered: 'Answered', no_answer: 'No answer', failed: 'Failed', calling: 'Calling…', waiting: 'Waiting (quiet hours)', limited: 'Text only (limit)', off: 'Not called (off)', handled: 'Handled', expired: 'Expired',
};
export async function urgentView(db: Db, cfg: Config, now = new Date()) {
  const state = urgentState(cfg);
  const settings = await getUrgentSettings(db);
  const rows = (await db.query(
    `SELECT id, type, agent, what, status, call_status, call_seconds, called_at, call_after, audio, sms_status, error, created_at, talk_turns, talk_thread FROM hq_urgent_calls ORDER BY id DESC LIMIT 10`)).rows;
  return {
    state: { on: state.on, reason: state.reason, missing: state.missing },
    settings, quietNow: inQuiet(now, settings),
    types: URGENT_TYPES.map((t) => ({ key: t, ...URGENT_INFO[t] })),
    limits: { perHour: URGENT_LIMITS.perHour, perDay: URGENT_LIMITS.perDay, audioMinutes: URGENT_LIMITS.audioTtlMs / 60_000 },
    // Ada texts Alex first (2026-12-11): server state, the daily cap and today's count (hq/adaTexts.ts).
    ada: await adaTextsView(db, cfg, now),
    calls: rows.map((r) => {
      const o = outcomeOf(r.status, r.call_status);
      return {
        id: Number(r.id), type: r.type, typeLabel: r.type === 'test' ? 'Test call' : URGENT_INFO[r.type as UrgentType]?.label ?? r.type, agent: r.agent, what: r.what,
        at: new Date(r.called_at ?? r.created_at).toISOString(), outcome: o, outcomeLabel: OUTCOME_LABEL[o], seconds: r.call_seconds === null ? null : Number(r.call_seconds),
        waitingUntil: r.status === 'held' && r.call_after ? new Date(r.call_after).toISOString() : null, voice: r.audio, sms: r.sms_status, note: r.error ? scrub(r.error) : '',
        canHandle: r.status === 'new' || r.status === 'held',
        // Talk back (2026-11-30): questions Alex asked on the call, and its HQ chat ("Phone call <date>").
        talkTurns: Number(r.talk_turns ?? 0), talkThread: r.talk_thread ? Number(r.talk_thread) : null,
      };
    }),
  };
}
export async function urgentRoute(db: Db, cfg: Config, deps: UrgentDeps, user: HqUser, method: string, sub: string, body: any): Promise<{ status: number; body: unknown }> {
  if (user.role !== 'owner') return { status: 403, body: { error: 'Urgent phone calls are the owner\'s.' } };
  if ((sub === '' || sub === '/') && method === 'GET') return { status: 200, body: await urgentView(db, cfg) };
  if (sub === '/settings' && method === 'PUT') {
    const r = await saveUrgentSettings(db, body);
    return typeof r === 'string' ? { status: 400, body: { error: r } } : { status: 200, body: { ok: true, settings: r } };
  }
  if (sub === '/test' && method === 'POST') return testCall(db, cfg, deps, user);
  const m = /^\/calls\/(\d{1,12})\/handled$/.exec(sub);
  if (m && method === 'POST') {
    const ok = ((await db.query(`UPDATE hq_urgent_calls SET status='resolved', error='marked handled in HQ', updated_at=now() WHERE id=$1 AND status IN ('new','held')`, [Number(m[1])])).rowCount ?? 0) > 0;
    return ok ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'Nothing waiting with that id.' } };
  }
  return { status: 404, body: { error: 'not found' } };
}

// ---------- the engine host: the audio link and Twilio's status callback ----------
export async function readForm(req: http.IncomingMessage, limit = 20_000): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 }); chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}
const plain = (res: http.ServerResponse, status: number, text: string) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };

/**
 * GET /twilio/audio/<id>.mp3?e=&s= (the signed, 15-minute link Twilio plays) and POST /twilio/status (Twilio's
 * status callback, checked with the X-Twilio-Signature). Engine host only; 404 while urgent calls are off.
 * Returns false when the path is not one of these.
 */
export async function handleTwilio(db: Db, cfg: Config, req: http.IncomingMessage, res: http.ServerResponse, url: URL, now = Date.now(), deps: UrgentDeps = {}): Promise<boolean> {
  if (!url.pathname.startsWith('/twilio/')) return false;
  if (!urgentState(cfg).on) { plain(res, 404, 'not found'); return true; }
  // Talk back (2026-11-30): POST /twilio/talk/<id>[/wait] (Twilio's signature, the signed link, only Alex's call).
  if (url.pathname.startsWith('/twilio/talk/') && await handleTalk(db, cfg, deps, req, res, url, now)) return true;
  const am = /^\/twilio\/audio\/([0-9a-f]{32})\.mp3$/.exec(url.pathname);
  if (am && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!audioLinkOk(cfg, am[1], url.searchParams.get('e'), url.searchParams.get('s'), now)) { plain(res, 404, 'not found'); return true; }
    const row = (await db.query(`SELECT mp3 FROM hq_urgent_audio WHERE id=$1 AND expires_at > $2`, [am[1], new Date(now)])).rows[0];
    if (!row) { plain(res, 404, 'not found'); return true; }
    const buf = Buffer.from(row.mp3);
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(buf.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }
  if (url.pathname === '/twilio/status' && req.method === 'POST') {
    const raw = await readForm(req);
    const params = new URLSearchParams(raw);
    const sig = String(req.headers['x-twilio-signature'] ?? '');
    // Twilio signs with the account's auth token: without it (API key only) the callback is refused and the loop reads the status instead.
    if (!cfg.twilioAuthToken || !sig || !same(twilioSignature(cfg.twilioAuthToken, `${cfg.enginePublicUrl}${url.pathname}${url.search}`, params), sig)) { plain(res, 403, 'bad signature'); return true; }
    if (params.get('AccountSid') !== cfg.twilioAccountSid) { plain(res, 403, 'wrong account'); return true; }
    const sid = String(params.get('CallSid') ?? ''), status = String(params.get('CallStatus') ?? '');
    if (/^CA[0-9a-f]{32}$/i.test(sid) && CALL_STATUSES.has(status)) {
      const secs = Number(params.get('CallDuration'));
      await db.query(
        `UPDATE hq_urgent_calls SET call_status = CASE WHEN call_status = ANY($4) AND NOT ($2 = ANY($4)) THEN call_status ELSE $2 END,
           call_seconds = COALESCE($3, call_seconds), updated_at = now() WHERE call_sid=$1`,
        [sid, status, Number.isFinite(secs) && params.has('CallDuration') ? secs : null, [...FINAL]]);
    }
    res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    return true;
  }
  plain(res, 404, 'not found');
  return true;
}
