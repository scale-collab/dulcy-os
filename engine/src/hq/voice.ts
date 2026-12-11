// HQ voice (Alex, 2026-11-28: "call and talk to the agents, like how GPT does it"). Voice mode is
// HQ Chat with a microphone: the clip is turned into text (OpenAI speech to text), that text goes
// into the SAME chat thread as a typed message, the agent answers through the normal chat path
// (chatTurn, same tools and rules as typed chat, told to keep it to 1-3 spoken sentences), and the answer
// is read aloud (OpenAI text to speech).
// Streaming (Alex 2026-11-28, after his iPhone test: "As soon as it gets the answer back it should continue
// to talk through the sentence as it's being written instead of me sitting here waiting"): the agent's
// answer is streamed from Claude, cut into sentences as they finish (SentenceChunker), each piece is
// turned into speech at once (SpeechQueue: in order, the next piece is made while this one plays) and the
// sound goes to the browser in the same NDJSON answer as the text, as base64 PCM frames. No extra calls:
// the same one Claude answer and the same text to speech, only split into pieces.
//
// Safety: owner/member logins only (clients are refused by the server's guard), members only in their
// own chats, owner-only agents stay owner-only (chatTurn's checks). Voice only calls chatTurn, exactly
// like typed chat; anything that needs approval stays a card in Decisions. A clip is at most VOICE_MAX_SECONDS (60) and is never stored: it lives in
// memory for the one transcription call. Per person: at most VOICE_TURNS_PER_HOUR turns an hour (and
// twice that many read-alouds). VOICE=on switches it on; off, every voice route says why.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createOpenAIClient } from '../providers/openai.js';
import { AGENTS, agentByName, type AgentName } from './agents.js';
import { canTalkTo, chatTurn, type ChatModel, type TurnLive } from './chat.js';
import type { HqAirtable } from './decisions.js';
import type { HqUser } from './auth.js';

/** The two OpenAI calls voice needs (tests pass a fake fetch through the real client). */
export interface VoiceProvider {
  transcribe(audio: Uint8Array, fileName: string, mime: string, model: string, language?: string): Promise<{ text: string; seconds: number | null }>;
  speech(text: string, model: string, voice: string, instructions?: string): Promise<Uint8Array>;
  /** One piece of an answer as raw PCM (24 kHz 16-bit mono), handed over as it arrives; `signal` stops it. */
  speechStream(text: string, model: string, voice: string, instructions: string | undefined, onBytes: (b: Uint8Array) => void, signal?: AbortSignal): Promise<void>;
}

export function voiceProvider(cfg: Config, fetchImpl?: typeof fetch, job = 'HQ talk'): VoiceProvider {
  // AI spend (2026-12-11): voice calls are recorded too (seconds heard, characters spoken).
  return createOpenAIClient({ tag: { agent: 'HQ voice', job }, apiKey: cfg.openAiApiKey, model: cfg.openAiModel, baseUrl: cfg.openAiBaseUrl, fetchImpl, timeoutMs: 60_000 });
}

/**
 * Clip formats → the file name OpenAI reads. HQ web sends WAV (16 kHz, 16-bit mono: 32 KB a second) since
 * 2026-11-28 (round 7 fix: one open mic per call on iPhone, no recorder per turn); the recorder formats
 * (Chrome/Firefox: webm or ogg with Opus; iPhone Safari: mp4/AAC) stay accepted.
 */
export const CLIP_TYPES: Record<string, string> = {
  'audio/wav': 'clip.wav', 'audio/x-wav': 'clip.wav', 'audio/wave': 'clip.wav',
  'audio/webm': 'clip.webm', 'audio/ogg': 'clip.ogg', 'audio/mp4': 'clip.mp4', 'audio/x-m4a': 'clip.m4a', 'audio/m4a': 'clip.m4a', 'audio/mpeg': 'clip.mp3',
};
/** Bytes per second a clip may use (generous: 320 kbps), so a 60 s clip is at most ~2.4 MB. */
const BYTES_PER_SECOND = 40_000;
export const clipByteLimit = (cfg: Pick<Config, 'voiceMaxSeconds'>) => cfg.voiceMaxSeconds * BYTES_PER_SECOND + 50_000;
/** The JSON body limit for a turn: the clip as base64 plus a little. */
export const turnBodyLimit = (cfg: Pick<Config, 'voiceMaxSeconds'>) => Math.ceil(clipByteLimit(cfg) * 1.37) + 4_000;
/** The longest answer read aloud (characters). Voice answers are 1-3 sentences; this is a guard. */
export const SPEAK_MAX_CHARS = 1_500;

export interface VoiceState { on: boolean; reason: string; maxSeconds: number; turnsPerHour: number }
/** Is voice on, and if not, why (in plain words for the Talk button). */
export function voiceState(cfg: Config, chatOn: boolean, sttOn: boolean): VoiceState {
  const base = { maxSeconds: cfg.voiceMaxSeconds, turnsPerHour: cfg.voiceTurnsPerHour };
  if (!cfg.voiceOn) return { on: false, reason: 'Voice is off on this server. To switch it on, add VOICE=on to the server settings and deploy (engine/GUIDE.md → "Talk to the agents").', ...base };
  if (!sttOn) return { on: false, reason: 'Voice needs the OpenAI key on the server (OPENAI_API_KEY).', ...base };
  if (!chatOn) return { on: false, reason: 'Voice needs chat on the server (ANTHROPIC_API_KEY).', ...base };
  return { on: true, reason: '', ...base };
}

export interface DictateState { on: boolean; reason: string; maxSeconds: number; perHour: number }
/**
 * Dictation (Alex 2026-11-30: "a microphone that is for dictating, so I can just speak what I want"): only
 * speech to text, so it needs only the OpenAI key (not VOICE=on, not chat). DICTATE=off hides the button.
 */
export function dictateState(cfg: Config, sttOn: boolean): DictateState {
  const base = { maxSeconds: cfg.dictateMaxSeconds, perHour: cfg.dictatePerHour };
  if (!cfg.dictateOn) return { on: false, reason: 'Dictation is off on this server (DICTATE=off).', ...base };
  if (!sttOn) return { on: false, reason: 'Dictation needs the OpenAI key on the server (OPENAI_API_KEY).', ...base };
  return { on: true, reason: '', ...base };
}
export const dictateByteLimit = (cfg: Pick<Config, 'dictateMaxSeconds'>) => cfg.dictateMaxSeconds * BYTES_PER_SECOND + 50_000;
/** The JSON body limit for a dictation clip: the clip as base64 plus a little. */
export const dictateBodyLimit = (cfg: Pick<Config, 'dictateMaxSeconds'>) => Math.ceil(dictateByteLimit(cfg) * 1.37) + 4_000;

/** Said once per answer instead of reading a web address out. */
export const LINK_NOTE = "I've put the link in the chat.";
const SOURCES_LINE = /^\s*\**\s*sources?\s*\**\s*:/i;
/** A web address, without the full stop or comma after it ("…the link: https://x.io/a." keeps its "."). */
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>()[\]]*[^\s<>()[\].,!?;:'"]/gi;

/**
 * One piece of an answer as it should be spoken: no markdown, list marks, code, emojis or symbols; a
 * markdown link keeps its words; a bare web address is dropped (`link` says one was, so LINK_NOTE is
 * said). Line by line: a "Sources: ..." line is never spoken. Pure.
 */
export function speakable(text: string): { text: string; link: boolean } {
  let link = false;
  const t = String(text ?? '')
    .split('\n').filter((l) => !SOURCES_LINE.test(l)).join('\n')
    .replace(/\(Answer cut short:[^)]*\)/g, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(BARE_URL, () => { link = true; return ''; })
    .replace(/\(\s*\)|<\s*>/g, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\s*(?:→|=>|->)\s*/g, ' to ')
    .replace(/\be\.g\.,?/gi, 'for example,')
    .replace(/\bi\.e\.,?/gi, 'that is,')
    .replace(/\p{Extended_Pictographic}️?/gu, '')
    .replace(/[*_`~>|#[\]]/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s*[:\-–—]\s*(?=[.!?]|$)/g, '') // "Here's the link: <url>." → "Here's the link."
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/([,;:])(?=[.!?])/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return { text: /\p{L}|\p{N}/u.test(t) ? t : '', link };
}

/**
 * The whole answer as it is spoken: speakable() (no "Sources: ..." line, shown on screen, not read out),
 * LINK_NOTE once if it had a bare link, at most SPEAK_MAX_CHARS, cut at a sentence end. Pure.
 */
export function spokenText(text: string): string {
  const sp = speakable(text);
  let t = sp.text;
  if (t && sp.link) t = `${t} ${LINK_NOTE}`;
  if (t.length > SPEAK_MAX_CHARS) {
    const cut = t.slice(0, SPEAK_MAX_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    t = end > SPEAK_MAX_CHARS / 2 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
  }
  return t;
}

/** Words before a "." that do not end a sentence (lower case, without the dot). */
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'sr', 'jr', 'vs', 'etc', 'inc', 'ltd', 'llc', 'co', 'corp', 'approx', 'dept', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'e.g', 'i.e', 'a.m', 'p.m', 'u.s', 'u.k', 'fig', 'no']);
/** Closing marks that may follow the end of a sentence ("…done.)" / "…done.”"). */
const CLOSERS = new Set([')', ']', '"', "'", '”', '’', '»', '*', '_']);

/**
 * Cuts a streamed answer into pieces to speak (Alex 2026-11-28: start talking as soon as the first
 * sentence is written). push() takes the text as it arrives and returns the pieces that are ready;
 * flush() returns the rest (the end of a model call, or of the answer). A piece is one or more whole
 * sentences, cleaned with speakable(): at least `min` characters (shorter sentences wait for the next
 * one; flush() lets a short one go), at most `max` (a longer sentence is cut at a comma, semicolon,
 * colon or dash, else at a space). Not a sentence end: "3.5", "dulcy.io", "e.g.", "Dr.", "J. Smith",
 * a list number "1." at the start of a line. A "Sources: ..." line is held back until its line ends and
 * never spoken. A bare web address is dropped and LINK_NOTE said once per answer.
 */
export class SentenceChunker {
  private buf = '';
  private pending = '';
  private linkSaid = false;
  constructor(private min = 40, private max = 250) {}

  push(delta: string): string[] {
    this.buf += String(delta ?? '');
    return this.take(false);
  }
  flush(): string[] {
    return this.take(true);
  }

  private take(final: boolean): string[] {
    const out: string[] = [];
    this.dropSources(final);
    const hold = final ? this.buf.length : this.holdFrom();
    let start = 0;
    for (;;) {
      const end = this.boundary(start, hold);
      if (end < 0) break;
      this.add(this.buf.slice(start, end), out);
      start = end;
    }
    let rest = this.buf.slice(start, hold);
    // A long sentence that has not ended yet: cut it so the voice does not wait for it.
    while (rest.length > this.max) {
      const cut = this.cutPoint(rest);
      this.add(rest.slice(0, cut), out);
      start += cut; rest = rest.slice(cut);
    }
    if (final) { this.add(rest, out); start = hold; }
    this.buf = this.buf.slice(start);
    if (this.pending && (final || this.pending.length >= this.min)) { out.push(this.pending); this.pending = ''; }
    return out;
  }

  /** Add one raw sentence: cleaned, joined to a short one waiting, sent on when long enough. */
  private add(raw: string, out: string[]) {
    const sp = speakable(raw);
    let t = sp.text;
    if (sp.link && !this.linkSaid) { this.linkSaid = true; t = t ? `${t} ${LINK_NOTE}` : LINK_NOTE; }
    if (!t) return;
    if (!this.pending) this.pending = t;
    else if (this.pending.length + 1 + t.length <= this.max) this.pending = `${this.pending} ${t}`;
    else { out.push(this.pending); this.pending = t; }
    if (this.pending.length >= this.min) { out.push(this.pending); this.pending = ''; }
  }

  /** Remove complete "Sources: ..." lines (and, at the end, an unfinished one). */
  private dropSources(final: boolean) {
    const re = /(^|\n|[.!?]\s+)([ \t]*\**[ \t]*sources?[ \t]*\**[ \t]*:[^\n]*)(\n|$)/i;
    for (;;) {
      const m = re.exec(this.buf);
      if (!m) return;
      if (!m[3] && !final) return; // its line is still being written: held back by holdFrom()
      const at = m.index + m[1].length;
      this.buf = this.buf.slice(0, at) + this.buf.slice(at + m[2].length + m[3].length);
    }
  }

  /** Where the text that may still become a "Sources:" line starts (it is not scanned yet). */
  private holdFrom(): number {
    const full = /(^|\n|[.!?]\s+)[ \t]*\**[ \t]*sources?[ \t]*\**[ \t]*:[^\n]*$/i.exec(this.buf);
    if (full) return full.index + full[1].length;
    const part = /(^|\n|[.!?]\s+)[ \t]*\**[ \t]*([A-Za-z]{1,7})$/.exec(this.buf);
    if (part && 'sources'.startsWith(part[2].toLowerCase())) return part.index + part[1].length;
    return this.buf.length;
  }

  /** The end (exclusive) of the next whole sentence in buf[from, to), or -1 if none is finished yet. */
  private boundary(from: number, to: number): number {
    const b = this.buf;
    for (let i = from; i < to; i++) {
      const c = b[i];
      if (c === '\n') { if (b.slice(from, i).trim()) return i + 1; continue; }
      if (c !== '.' && c !== '!' && c !== '?' && c !== '…') continue;
      let j = i + 1;
      while (j < to && (b[j] === '.' || b[j] === '!' || b[j] === '?' || b[j] === '…' || CLOSERS.has(b[j]))) j++;
      if (j >= to) return -1; // the next character decides: wait for it
      if (!/\s/.test(b[j])) { i = j - 1; continue; } // 3.5, dulcy.io, "?!" inside a word
      if (c === '.' && !this.endsSentence(from, i)) { i = j - 1; continue; }
      return j;
    }
    return -1;
  }

  /** Is the "." at buf[i] a sentence end (not an abbreviation, an initial or a list number)? */
  private endsSentence(from: number, i: number): boolean {
    const before = this.buf.slice(from, i);
    const word = /([A-Za-z.]+)$/.exec(before)?.[1] ?? '';
    if (word && ABBREVIATIONS.has(word.toLowerCase().replace(/^\.+/, ''))) return false;
    if (/^[A-Z]$/.test(word)) return false; // an initial: "J. Smith"
    if (/(^|\n)\s*\d{1,2}$/.test(before)) return false; // a list number at the start of a line
    return true;
  }

  /** Where to cut a long unfinished sentence: the last comma / semicolon / colon / dash, else a space. */
  private cutPoint(rest: string): number {
    const head = rest.slice(0, this.max);
    let best = -1;
    for (const m of head.matchAll(/[,;:]\s|\s[-–—]\s/g)) if ((m.index ?? 0) >= this.min) best = (m.index ?? 0) + m[0].length;
    if (best > 0) return best;
    const sp = head.lastIndexOf(' ');
    return sp > this.min ? sp + 1 : this.max;
  }
}

/** A transcript with no real words (silence, a cough, a click) is not posted. Pure. */
export function isEmptyTranscript(text: string): boolean {
  return (String(text ?? '').match(/\p{L}/gu) ?? []).length < 2;
}

/**
 * Each agent's own voice (Alex, 2026-11-28, round 6: "each agent its own voice matching the persona and
 * the picture"). ONE map, easy to change: the OpenAI text-to-speech voice, the speaking style it is told,
 * and a classic voice for the older tts-1 models (which do not have ballad, verse, marin or cedar). The
 * same agent always gets the same voice. Picked from the avatar (hq/web/public/agents/*.svg) and the role.
 * Re-picked 2026-11-28 evening (Alex: "It sounds very AI, like 'hi, I am a robot'"): the voices from the
 * first text-to-speech generation (fable, echo, onyx) sound the most read-out, so each man moved to a
 * newer, more natural voice; Ada (the voice Alex hears most) got marin, OpenAI's most natural voice, and
 * Sienna took Ada's coral. nova and shimmer stay: OpenAI has only three newer women's voices (marin,
 * coral, sage) for five women. With the speaking instructions below all of them sound conversational.
 *   Ada     woman, long dark hair; COO      → marin   (warm, natural, composed; tts-1 → coral)
 *   Atlas   man, curly hair, hoodie         → ash     (steady, grounded)
 *   Scribe  man, waving, expressive writer  → ballad  (warm, expressive storyteller; tts-1 → fable)
 *   Scout   woman, sunglasses and a bow     → nova    (bright, quick)
 *   Echo    man, open collar; the inbox     → verse   (friendly, easy, lively; tts-1 → echo)
 *   Riley   woman, glasses; systems fixer   → sage    (calm, precise)
 *   Cole    man, shirt and tie; closer      → cedar   (deep, confident, natural; tts-1 → onyx)
 *   Ledger  woman, bob cut, blazer; money   → shimmer (clear, measured)
 *   Sienna  woman, ponytail; content        → coral   (lively, warm)
 * OPENAI_TTS_VOICES="Agent:voice,…" on the server still wins for an agent (a quick swap without a deploy);
 * OPENAI_TTS_VOICE is only the voice for a speaker not in this map.
 */
export const AGENT_VOICES: Record<AgentName, { voice: string; style: string; classic: string }> = {
  Ada: { voice: 'marin', style: 'a warm, clear, composed woman who runs the team', classic: 'coral' },
  Atlas: { voice: 'ash', style: 'a steady, grounded man who runs the campaigns', classic: 'ash' },
  Scribe: { voice: 'ballad', style: 'an expressive man with a writer\'s ear', classic: 'fable' },
  Scout: { voice: 'nova', style: 'a bright, quick woman who finds the right companies', classic: 'nova' },
  Echo: { voice: 'verse', style: 'a friendly, easy-going man who handles the inbox', classic: 'echo' },
  Riley: { voice: 'sage', style: 'a calm, precise woman who fixes systems', classic: 'sage' },
  Cole: { voice: 'cedar', style: 'a confident man with a deep voice, a sales closer', classic: 'onyx' },
  Ledger: { voice: 'shimmer', style: 'a clear, measured woman who keeps the books', classic: 'shimmer' },
  Sienna: { voice: 'coral', style: 'a lively, natural woman who makes the content', classic: 'coral' },
};
/** Voices the older tts-1 / tts-1-hd models have (the gpt-4o TTS models have these and more). */
const CLASSIC_VOICES = new Set(['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']);

/** The voice an agent speaks with: OPENAI_TTS_VOICES for that agent, else AGENT_VOICES, else OPENAI_TTS_VOICE. Pure. */
export function voiceFor(cfg: Pick<Config, 'openAiTtsVoice' | 'openAiTtsVoices'> & Partial<Pick<Config, 'openAiTtsModel'>>, agent: string): string {
  const name = agentByName(agent);
  const set = cfg.openAiTtsVoices[agent] ?? (name ? cfg.openAiTtsVoices[name] : undefined);
  if (set) return set;
  const v = name ? AGENT_VOICES[name] : undefined;
  if (!v) return cfg.openAiTtsVoice;
  const classicOnly = /^tts-1/i.test(cfg.openAiTtsModel ?? '');
  return classicOnly && !CLASSIC_VOICES.has(v.voice) ? v.classic : v.voice;
}

/**
 * How the agent is told to speak (gpt-4o TTS `instructions`): its persona, and a natural, conversational
 * delivery instead of an announcer reading a script (Alex 2026-11-28: "It sounds very AI ... I want it
 * fluid, like how you can talk to ChatGPT"). The same words for every piece of one answer, so the pieces
 * sound like one person talking on. Pure.
 */
export function voiceStyle(agent: AgentName): string {
  return [
    `Voice: you are ${agent}, Dulcy's ${AGENTS[agent].role}: ${AGENT_VOICES[agent].style}.`,
    "Tone: warm, relaxed and friendly, like talking to a colleague you know well on a phone call. Not an announcer, not a narrator, not customer service; don't read it like a script.",
    'Delivery: conversational, at a natural speaking pace with natural rhythm and intonation. Small, natural pauses at commas and between sentences; the end of a sentence falls naturally. Light and easy, never sing-song or over-excited.',
    'This may be one sentence of a longer reply: keep the same easy energy as if you are carrying on talking.',
    'Say numbers the way people say them out loud. Never read out symbols, formatting or web addresses.',
  ].join('\n');
}

type UseKind = 'turn' | 'speak' | 'dictate';
async function usesLastHour(db: Db, userId: number, kind: UseKind): Promise<number> {
  return Number((await db.query(`SELECT count(*)::int AS n FROM hq_voice_uses WHERE user_id=$1 AND kind=$2 AND created_at > now() - interval '1 hour'`, [userId, kind])).rows[0].n);
}
async function logUse(db: Db, userId: number, kind: UseKind, seconds: number | null, chars: number | null) {
  // Counts only (for the hourly limit and the cost): never the clip, never the words.
  await db.query(`INSERT INTO hq_voice_uses (user_id, kind, seconds, chars) VALUES ($1,$2,$3,$4)`, [userId, kind, seconds, chars]);
}

type Fail = { status: number; error: string };
/** stream: the answer is spoken while it is written (HQ web sends speak: 'stream'); ttfa: the browser's time to first audio of its previous turn (ms, for the log). */
export interface TurnPlan { agent: AgentName; threadId?: number; audio: Uint8Array; mime: string; fileName: string; seconds: number; stream?: boolean; ttfa?: number }

/** Check one voice turn before anything is paid for: agent, chat, clip, limits. */
export async function planTurn(db: Db, cfg: Config, user: HqUser, b: any): Promise<TurnPlan | Fail> {
  const agent = agentByName(String(b?.agent ?? 'Ada'));
  if (!agent) return { status: 400, error: 'unknown agent' };
  if (!canTalkTo(user, agent)) return { status: 403, error: `${agent} is owner-only` };
  let threadId: number | undefined;
  if (b?.threadId !== undefined && b?.threadId !== null && b?.threadId !== '') {
    threadId = Number(b.threadId);
    if (!Number.isInteger(threadId) || threadId <= 0) return { status: 400, error: 'bad chat id' };
    const th = (await db.query(`SELECT user_id, agent FROM hq_chat_threads WHERE id=$1`, [threadId])).rows[0];
    if (!th || (user.role !== 'owner' && Number(th.user_id) !== user.id)) return { status: 404, error: 'thread not found' };
    if (th.agent !== agent) return { status: 409, error: `This chat is with ${th.agent}, not ${agent}. Open a chat with ${agent}.` };
  }
  const mime = String(b?.mime ?? '').split(';')[0].trim().toLowerCase();
  const fileName = CLIP_TYPES[mime];
  if (!fileName) return { status: 415, error: 'That recording format is not supported (wav, webm, ogg or mp4 audio).' };
  const seconds = Number(b?.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return { status: 400, error: 'clip length missing' };
  if (seconds > cfg.voiceMaxSeconds + 1) return { status: 413, error: `A clip can be at most ${cfg.voiceMaxSeconds} seconds.` };
  const b64 = typeof b?.audio === 'string' ? b.audio : '';
  if (!b64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) return { status: 400, error: 'no recording' };
  const audio = new Uint8Array(Buffer.from(b64, 'base64'));
  if (audio.length < 200) return { status: 400, error: 'The recording was empty.' };
  if (audio.length > clipByteLimit(cfg)) return { status: 413, error: `A clip can be at most ${cfg.voiceMaxSeconds} seconds.` };
  if (await usesLastHour(db, user.id, 'turn') >= cfg.voiceTurnsPerHour) return { status: 429, error: `That's ${cfg.voiceTurnsPerHour} voice turns this hour, the limit. Type in the chat, or try again later.` };
  const ttfa = Number(b?.ttfa);
  return { agent, threadId, audio, mime, fileName, seconds, stream: b?.speak === 'stream', ...(Number.isFinite(ttfa) && ttfa > 0 && ttfa < 120_000 ? { ttfa: Math.round(ttfa) } : {}) };
}

/** PCM from OpenAI (response_format pcm): 24,000 samples a second, 16-bit, mono. */
export const PCM_RATE = 24_000;
/** Bytes of sound per audio line (0.1 s): small enough to start quickly, big enough not to flood. */
const FRAME_BYTES = 4_800;

/**
 * Speaks the pieces of one answer in order (Alex 2026-11-28: "continue to talk through the sentence as
 * it's being written"). add() starts a piece's text to speech at once when it is the one playing or the
 * next one (at most `ahead` at a time, so piece N+1 is made while piece N plays, and no more is paid for
 * than is likely heard); its sound goes out as `{part, audio}` lines (base64 PCM, in order, as the bytes
 * arrive), then `{part, end: true}`. A piece that fails is skipped (`{part, failed: true}`, and the first
 * failure says why once). cancel() (Alex talked over the agent, or left) stops the running requests and
 * starts no more. done() waits until every piece added is out.
 */
export class SpeechQueue {
  private parts: { text: string; bytes: Uint8Array[]; started: boolean; finished: boolean; error: unknown; wake: (() => void) | null }[] = [];
  private at = 0;
  private ctrl = new AbortController();
  private closed = false;
  private pumping: Promise<void> | null = null;
  private idle: (() => void) | null = null;
  private failedOnce = false;
  /** Characters sent to text to speech (for the hourly count and the cost). */
  chars = 0;
  firstAudioAt: number | null = null;
  constructor(
    private synth: (text: string, onBytes: (b: Uint8Array) => void, signal: AbortSignal) => Promise<void>,
    private emit: (l: VoiceLine) => void,
    private opts: { ahead?: number; maxChars?: number } = {},
  ) {}

  get cancelled() { return this.ctrl.signal.aborted; }
  get count() { return this.parts.length; }

  add(text: string) {
    if (this.closed || this.cancelled || !text) return;
    const max = this.opts.maxChars ?? SPEAK_MAX_CHARS;
    if (this.chars + text.length > max) { this.closed = true; return; } // a guard: voice answers are short
    this.chars += text.length;
    this.parts.push({ text, bytes: [], started: false, finished: false, error: null, wake: null });
    this.startDue();
    if (!this.pumping) this.pumping = this.pump(); else this.nudge();
  }
  cancel() { this.closed = true; this.ctrl.abort(); for (const p of this.parts) p.wake?.(); this.idle?.(); }
  /** Every piece added so far is out (or cancelled). */
  async done(): Promise<void> {
    this.closed = true;
    this.nudge();
    while (this.pumping) await this.pumping;
  }

  private startDue() {
    const ahead = Math.max(1, this.opts.ahead ?? 2);
    for (let i = this.at; i < Math.min(this.parts.length, this.at + ahead); i++) {
      const p = this.parts[i];
      if (p.started) continue;
      p.started = true;
      const wake = () => { const w = p.wake; p.wake = null; w?.(); };
      this.synth(p.text, (b) => { if (!this.cancelled && b.length) { p.bytes.push(b); wake(); } }, this.ctrl.signal)
        .then(() => { p.finished = true; wake(); }, (e) => { p.error = e ?? new Error('failed'); p.finished = true; wake(); });
    }
  }

  private async pump() {
    try {
      while (this.at < this.parts.length && !this.cancelled) {
        const i = this.at; const p = this.parts[i];
        let carry: Uint8Array[] = []; let carryN = 0;
        const send = () => {
          if (!carryN) return;
          const all = Buffer.concat(carry, carryN);
          carry = []; carryN = 0;
          if (this.firstAudioAt === null) this.firstAudioAt = Date.now();
          this.emit({ part: i, audio: all.toString('base64') });
        };
        for (;;) {
          while (p.bytes.length) { const b = p.bytes.shift()!; carry.push(b); carryN += b.length; if (carryN >= FRAME_BYTES) send(); }
          if (this.cancelled) return;
          if (p.finished && !p.bytes.length) break;
          await new Promise<void>((r) => { p.wake = r; if (p.bytes.length || p.finished || this.cancelled) r(); });
        }
        if (this.cancelled) return;
        if (p.error) {
          if (carryN) send();
          this.emit({ part: i, failed: true });
          if (!this.failedOnce) {
            this.failedOnce = true;
            console.error(JSON.stringify({ level: 'warn', message: 'voice speech piece failed', err: String((p.error as Error)?.message ?? p.error).slice(0, 200) }));
            this.emit({ speakError: "I couldn't say that part out loud; it's on the screen." });
          }
        } else { send(); this.emit({ part: i, end: true }); }
        p.bytes = [];
        this.at++;
        this.startDue();
        // Wait for the next piece (or the end of the answer) before ending the pump.
        if (this.at >= this.parts.length && !this.closed) await new Promise<void>((r) => { this.idle = r; if (this.at < this.parts.length || this.closed) r(); });
        this.idle = null;
      }
    } finally { this.pumping = null; }
  }
  /** Wake the pump when a piece is added or the answer is over. */
  nudge() { this.idle?.(); }
}

export interface VoiceTurnDeps { db: Db; cfg: Config; at?: HqAirtable; chatModel?: ChatModel; user: HqUser; voice: VoiceProvider }
export type VoiceLine =
  | { heard: string; empty?: boolean }
  | { text: string }
  | { part: number; audio: string }
  | { part: number; end: true }
  | { part: number; failed: true }
  | { speakError: string }
  | { done: true; threadId: number; agent: AgentName; question: { id: number; text: string }; reply: { id: number; text: string; sources: string[] }; speak: string }
  | { audioEnd: true; parts: number; rate: number }
  | { error: string; status: number };

/**
 * One voice turn. Lines go out as they are ready (the server streams them as NDJSON): first what was
 * heard, then the agent's answer. Errors become a line (the response has already started).
 * plan.stream (HQ web since 2026-11-28 evening): the answer's text goes out as it is written
 * (`{text}` pieces), each finished sentence is spoken at once (`{part, audio}` PCM lines, see
 * SpeechQueue), `{done}` comes when the answer is saved and `{audioEnd}` after the last sound. Without
 * stream: `{heard}` then `{done}`, and the browser asks /voice/speak for one mp3 (older HQ web).
 * opts.signal: the browser went away or Alex talked over the agent: no more speech is made (the answer
 * itself still finishes and is saved in the chat). Timing (numbers only, never words) is logged.
 */
export async function runTurn(d: VoiceTurnDeps, plan: TurnPlan, emit: (l: VoiceLine) => void, opts: { signal?: AbortSignal } = {}): Promise<{ threadId: number; agent: AgentName; reply: { id: number; text: string } } | null> {
  const t0 = Date.now();
  const timing: Record<string, number | boolean> = { stream: Boolean(plan.stream), clipSeconds: plan.seconds, ...(plan.ttfa ? { browserTtfaMsLastTurn: plan.ttfa } : {}) };
  const logTiming = (extra: Record<string, number | boolean>) => console.log(JSON.stringify({ level: 'info', message: 'voice turn timing', ...timing, ...extra, totalMs: Date.now() - t0 }));
  let heard: { text: string; seconds: number | null };
  try {
    heard = await d.voice.transcribe(plan.audio, plan.fileName, plan.mime, d.cfg.openAiSttModel);
  } catch (e) {
    await logUse(d.db, d.user.id, 'turn', plan.seconds, null);
    emit({ error: `I couldn't hear that: ${String((e as Error).message ?? e).slice(0, 160)}`, status: 502 });
    return null;
  } finally {
    plan.audio.fill(0); // the clip is gone after the one call
  }
  timing.sttMs = Date.now() - t0;
  await logUse(d.db, d.user.id, 'turn', heard.seconds ?? plan.seconds, null);
  const text = heard.text.replace(/\s+/g, ' ').trim().slice(0, 4000);
  if (isEmptyTranscript(text)) { emit({ heard: '', empty: true }); return null; }
  emit({ heard: text });

  // Streaming: who speaks, and the queue that speaks the pieces while the agent writes.
  let queue: SpeechQueue | null = null;
  const chunker = new SentenceChunker();
  let live: TurnLive | undefined;
  if (plan.stream) {
    const speaker = plan.agent;
    const speakOk = await usesLastHour(d.db, d.user.id, 'speak') < d.cfg.voiceTurnsPerHour * 2;
    if (!speakOk) emit({ speakError: 'Too many read-alouds this hour: the answers show on the screen.' });
    else {
      const voice = voiceFor(d.cfg, speaker); const style = voiceStyle(speaker);
      queue = new SpeechQueue((piece, onBytes, signal) => d.voice.speechStream(piece, d.cfg.openAiTtsModel, voice, style, onBytes, signal), emit);
    }
    const onAbort = () => queue?.cancel();
    if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener('abort', onAbort, { once: true });
    let wrote = false; let gap = false;
    live = {
      onText: (delta) => {
        if (!delta) return;
        if (timing.firstTextMs === undefined) timing.firstTextMs = Date.now() - t0;
        emit({ text: gap && wrote ? `\n\n${delta}` : delta });
        gap = false; wrote = true;
        if (queue) for (const piece of chunker.push(delta)) queue.add(piece);
      },
      onRoundEnd: () => {
        gap = true;
        if (queue) { for (const piece of chunker.flush()) queue.add(piece); queue.nudge(); }
      },
    };
  }

  try {
    const r = await chatTurn({ db: d.db, cfg: d.cfg, at: d.at, model: d.chatModel, user: d.user }, { agent: plan.agent, message: text, threadId: plan.threadId, voice: true }, live);
    emit({ done: true, threadId: r.threadId, agent: r.agent, question: { id: r.question.id, text: r.question.text }, reply: { id: r.reply.id, text: r.reply.text, sources: r.reply.sources }, speak: spokenText(r.reply.text) });
    if (plan.stream) {
      if (queue) {
        for (const piece of chunker.flush()) queue.add(piece);
        await queue.done();
        if (queue.chars) await logUse(d.db, d.user.id, 'speak', null, queue.chars);
        if (queue.firstAudioAt) timing.firstAudioMs = queue.firstAudioAt - t0;
        timing.parts = queue.count; timing.cancelled = queue.cancelled;
      }
      emit({ audioEnd: true, parts: queue?.count ?? 0, rate: PCM_RATE });
      logTiming({ chars: queue?.chars ?? 0 });
    }
    return { threadId: r.threadId, agent: r.agent, reply: r.reply };
  } catch (e) {
    queue?.cancel();
    const status = Number((e as any)?.status) || 500;
    if (status >= 500) console.error(JSON.stringify({ level: 'error', message: 'voice chat turn failed', err: String((e as Error).message ?? e).slice(0, 300) }));
    emit({ error: status >= 500 ? 'The agent could not answer. Try again.' : String((e as Error).message ?? e), status });
    return null;
  }
}

/** Read one saved agent answer aloud: only an answer in a chat this person may read. */
export async function speakMessage(d: Pick<VoiceTurnDeps, 'db' | 'cfg' | 'user' | 'voice'>, messageId: number): Promise<{ audio: Uint8Array } | Fail> {
  if (!Number.isInteger(messageId) || messageId <= 0) return { status: 400, error: 'bad message id' };
  const m = (await d.db.query(`SELECT m.role, m.author, m.text, t.user_id, t.agent FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id WHERE m.id=$1`, [messageId])).rows[0];
  const agent = m ? agentByName(String(m.agent)) : null;
  if (!m || !agent || m.role !== 'assistant' || (d.user.role !== 'owner' && Number(m.user_id) !== d.user.id) || !canTalkTo(d.user, agent)) return { status: 404, error: 'not found' };
  const text = spokenText(m.text);
  if (!text) return { status: 400, error: 'Nothing to read out.' };
  if (await usesLastHour(d.db, d.user.id, 'speak') >= d.cfg.voiceTurnsPerHour * 2) return { status: 429, error: 'Too many read-alouds this hour. Try again later.' };
  const speaker = agentByName(String(m.author)) ?? agent;
  const audio = await d.voice.speech(text, d.cfg.openAiTtsModel, voiceFor(d.cfg, speaker), voiceStyle(speaker));
  await logUse(d.db, d.user.id, 'speak', null, text.length);
  return { audio };
}

/**
 * One dictation clip → text for the message box (Alex 2026-11-30). Nothing is posted, sent or stored: the
 * same speech to text as a voice turn (model, formats, size checks), its own hourly count (DICTATE_PER_HOUR,
 * kind 'dictate' in hq_voice_uses: time and length only). Silence → `{text: '', empty: true}`.
 */
export async function dictate(d: Pick<VoiceTurnDeps, 'db' | 'cfg' | 'user' | 'voice'>, b: any): Promise<{ text: string; empty?: true } | Fail> {
  const { cfg } = d;
  const mime = String(b?.mime ?? '').split(';')[0].trim().toLowerCase();
  const fileName = CLIP_TYPES[mime];
  if (!fileName) return { status: 415, error: 'That recording format is not supported (wav, webm, ogg or mp4 audio).' };
  const seconds = Number(b?.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return { status: 400, error: 'clip length missing' };
  if (seconds > cfg.dictateMaxSeconds + 1) return { status: 413, error: `A dictation can be at most ${Math.round(cfg.dictateMaxSeconds)} seconds.` };
  const b64 = typeof b?.audio === 'string' ? b.audio : '';
  if (!b64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64)) return { status: 400, error: 'The recording was empty.' };
  const audio = new Uint8Array(Buffer.from(b64, 'base64'));
  if (audio.length < 200) return { status: 400, error: 'The recording was empty.' };
  if (audio.length > dictateByteLimit(cfg)) return { status: 413, error: `A dictation can be at most ${Math.round(cfg.dictateMaxSeconds)} seconds.` };
  if (await usesLastHour(d.db, d.user.id, 'dictate') >= cfg.dictatePerHour) return { status: 429, error: `That's ${cfg.dictatePerHour} dictations this hour, the limit. Type it, or try again later.` };
  let heard: { text: string; seconds: number | null };
  try {
    heard = await d.voice.transcribe(audio, fileName, mime, cfg.openAiSttModel);
  } catch (e) {
    await logUse(d.db, d.user.id, 'dictate', seconds, null);
    return { status: 502, error: `I couldn't turn that into text: ${String((e as Error).message ?? e).slice(0, 160)}` };
  } finally {
    audio.fill(0); // the clip is gone after the one call
  }
  await logUse(d.db, d.user.id, 'dictate', heard.seconds ?? seconds, null);
  const text = heard.text.replace(/[ \t]+/g, ' ').trim().slice(0, 4000);
  return isEmptyTranscript(text) ? { text: '', empty: true } : { text };
}
