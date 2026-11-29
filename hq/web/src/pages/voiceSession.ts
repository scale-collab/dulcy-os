// Voice mode's engine (2026-11-28), no React: the microphone, a simple voice-activity check (talking
// starts when the level stays over the room's noise for ~150 ms; a turn ends after ~0.8 s of quiet),
// the recording, the upload (POST /hq/api/voice/turn, answered line by line: what was heard, then the
// agent's answer as it is written AND its voice, sentence by sentence, as raw PCM: see "Streamed
// answers" below), played through Web Audio so iPhone allows it after the first tap. Talking while
// the agent speaks stops the playback and cancels the rest of the answer's speech (barge-in).
// Streamed answers (Alex 2026-11-28, after his iPhone test: "Can the responses be quicker? As soon as it
// gets the answer back it should continue to talk through the sentence as it's being written"): the
// server speaks each sentence as soon as the agent has written it; PcmPlayer queues the pieces back to
// back on the AudioContext's clock (no gaps, no decoding), through the same level meter and Phone/Speaker
// volume as before. Time to first audio (from the end of Alex's words) is logged in the console and sent
// with the next turn for the server log.
// One call = one of everything (round 7 fix, Alex's iPhone test 2026-11-28: "it kept showing up as if
// I'm doing a voice recording … I kept hearing a beep", and Phone mode "auto-switched back to speaker"):
// the microphone is opened ONCE (one getUserMedia) and never paused, re-opened or switched off until End;
// the audio session type is set ONCE (in the Talk tap) and changed again only when Alex taps Speaker /
// Phone or ends the call; one AudioContext for the whole call. Before, every clip was a new MediaRecorder
// (after every answer, after every 5 s of quiet, on mute / unmute), Mute switched the mic track off and
// on, and the session type was set again before every answer: each of these makes iOS re-set the
// page's audio (the recording sign and a click/beep each time) and can re-pick the loudspeaker.
// Now the words are taken straight from the open mic inside Web Audio (16 kHz WAV, with ~0.5 s from
// just before the talking started so the first word is kept); nothing about the mic changes per turn.
// Mute (round 6, "noisy places"): the sound from the mic is ignored (not recorded, not measured, never
// sent); the mic itself stays open so iOS does not re-set the audio. The agent can still finish speaking.
// Speaker / Phone (round 7, 2026-11-28): see "Where the sound plays" below.
// The greeting (2026-11-29, Alex: "have them greet me: good morning / good afternoon / good evening,
// Alexander, what can I do to help"): the moment a call starts, POST /hq/api/voice/greet is asked (at the
// same time as the microphone), and its sound plays as soon as the mic is open, before Alex says
// anything. Once per call (the call's id goes with it; the server greets a call id once). Talking over
// it stops it like any answer; if Alex talks before it plays, it is not played.
// The first tap (fix 2026-11-29, Alex: "the first time it just closes out instantly"): while iPhone asks
// for the microphone, getUserMedia waits; nothing here ends the call on the prompt's blur / hidden page,
// a first failure that is not "denied" is tried once more, and "denied" is a message on the call screen.
import { viewingAsMember } from '../api';

export type VoiceStatus = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'stopped';
export interface VoiceEvents {
  status(s: VoiceStatus): void;
  /** 0..1, about 20 times a second: the mic while listening, the agent's voice while speaking. */
  level(v: number): void;
  heard(text: string): void;
  /** The agent's answer so far, while it is being written (streamed turns). */
  streaming?(text: string): void;
  answer(text: string, threadId: number): void;
  /** fatal = voice mode cannot go on (off, limit, no mic). An empty message clears a non-fatal one. */
  problem(message: string, fatal: boolean): void;
  /** Headphones / AirPods seem to be connected (then the phone itself decides where sound plays). */
  headphones?(on: boolean): void;
  /** The call's greeting (said by the agent, saved as its message in `threadId`). */
  greeting?(text: string, threadId: number): void;
}
/**
 * greet: say the call greeting (default true). latest: no chat given, use this person's latest chat with
 * the agent (Call Ada). callId: this call's id (made here when not given).
 */
export interface VoiceOptions { agent: string; threadId: number | null; maxSeconds: number; route?: AudioRoute; greet?: boolean; latest?: boolean; callId?: string }

/** A new id for one call (the server greets a call id once). */
export function newCallId(): string {
  try { if (crypto.randomUUID) return crypto.randomUUID(); } catch { /* older browser */ }
  return `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
/** getUserMedia errors that mean "no" (the person or the settings refused): never tried again. */
const DENIED = new Set(['NotAllowedError', 'SecurityError', 'PermissionDeniedError']);
/** No microphone at all. */
const NO_MIC = new Set(['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError']);

/*
 * Where the sound plays (round 7, Alex 2026-11-28: "Speaker or Phone, like a normal call").
 *
 * Web pages cannot pick an output device on iPhone (no setSinkId), but Safari 17+ has the Audio
 * Session API: `navigator.audioSession.type` tells iOS what kind of audio the page makes, and iOS picks
 * the route from that. While the microphone is open:
 *   - Phone   → 'play-and-record' (the type for calls). iOS treats the page like a phone call and plays
 *               through the receiver (the earpiece at the top), like the Phone app before you tap Speaker.
 *               MDN notes this type can route audio to the earpiece on phones.
 *   - Speaker → 'auto' (the default, what HQ did before this toggle). With the mic open WebKit itself picks
 *               its own record-and-play setup (with echo cancellation on, as we ask), which plays on the
 *               loudspeaker: what Alex heard in rounds 5-6.
 * Why not 'playback' for Speaker: 'playback' (and 'ambient' / 'transient*') are playback-only types. iOS
 * may refuse or interrupt microphone capture under them, so the mic (and hands-free talking, barge-in)
 * could stop mid-call. 'auto' keeps the mic and still plays out loud.
 * WHEN it is set (fix after Alex's first iPhone test, 2026-11-28: in Phone mode the sound jumped back to
 * the loudspeaker the first time he held the phone to his ear): only at these moments, never per turn.
 *   1. In the Talk / Call tap, BEFORE the AudioContext is made (unlockAudio), so the call's audio starts
 *      in the right mode and iOS never has to move a running sound from one route to another.
 *   2. When Alex taps Speaker or Phone (the mic and the call keep running: only the type changes).
 *   3. On End (or closing the screen): back to 'auto' so nothing stays in "call" mode.
 * It used to be set again after the mic opened and before every answer, and the mic was re-armed per
 * clip; each of those makes WebKit re-work the page's audio, and it can fall back to its own default
 * (the loudspeaker) mid-call. Now nothing about the audio changes between turns while Phone is selected.
 * Safety net (Phone mode only): the agent's voice plays at ROUTE_GAIN.phone (0.35, a GainNode after the
 * level meter), so if iOS ever does put a Phone-mode call on the loudspeaker it is quiet, not ear-
 * splitting. At the earpiece 0.35 is still clear (Alex can turn the volume up with the side buttons).
 * Speaker mode plays at full volume (1.0). Switching mid-call changes the volume with the route.
 * The agent's voice is played through Web Audio (the one AudioContext made in the Talk tap, so iPhone lets
 * it play), not an <audio> element: both follow the page's audio session the same way, and Web Audio is
 * what the barge-in level meter and the Phone-mode volume need.
 * Headphones / AirPods: iOS always prefers them in both modes; we only show a note.
 * No `navigator.audioSession` (computers, Chrome / Firefox, older iOS): nothing is set; the browser
 * decides, and the screen says so. Not checked on a real iPhone from here: see the testing note in
 * engine/GUIDE.md ("Talk to the agents").
 */
export type AudioRoute = 'speaker' | 'phone';
interface AudioSessionLike { type: string }
function audioSession(): AudioSessionLike | null {
  const s = typeof navigator !== 'undefined' ? (navigator as unknown as { audioSession?: AudioSessionLike }).audioSession : undefined;
  return s && typeof s.type === 'string' ? s : null;
}
export const audioRouteSupported = () => !!audioSession();
const SESSION_TYPE: Record<AudioRoute, string> = { phone: 'play-and-record', speaker: 'auto' };
/** The volume of the agent's voice per route (see "Safety net" above). */
export const ROUTE_GAIN: Record<AudioRoute, number> = { phone: 0.35, speaker: 1 };
/** Tell iOS where to play (see above). Returns false when the browser has no Audio Session API. */
export function applyAudioRoute(route: AudioRoute): boolean {
  const s = audioSession();
  if (!s) return false;
  try { if (s.type !== SESSION_TYPE[route]) s.type = SESSION_TYPE[route]; return true; } catch { return false; }
}
/** Set the route again even when the type already reads right. Alex 2026-11-29: the call showed Phone but
 *  started on the loudspeaker; tapping Speaker, then Phone, fixed it. Opening the mic makes iOS rebuild the
 *  page's audio on its loudspeaker default while `type` still reads 'play-and-record', so a plain set changes
 *  nothing, and two sets in the same instant were not enough either (2nd test, same evening): iOS acts on
 *  the type a moment later and sees no change. So this does what his two taps did, a moment apart:
 *  'auto', a pause, then 'play-and-record'. Used after the mic opens and before the first sound. */
export async function reapplyAudioRoute(route: AudioRoute, gapMs = ROUTE_FLIP_GAP_MS): Promise<boolean> {
  const s = audioSession();
  if (!s) return false;
  if (route !== 'phone') return applyAudioRoute(route);
  try {
    s.type = SESSION_TYPE.speaker;
    await new Promise((r) => setTimeout(r, gapMs));
    s.type = SESSION_TYPE.phone;
    return true;
  } catch { return applyAudioRoute(route); }
}
const ROUTE_FLIP_GAP_MS = 400;
/** The pause between the mic opening and the greeting (Alex 2026-11-29: "wait a second before speaking"). */
const GREET_DELAY_MS = 1500;
const ROUTE_KEY = 'hq.voice.route';
/** Every call starts on Phone (the earpiece), like a real phone call (Alex 2026-11-29). Speaker is one tap
 *  during the call and lasts for that call only. Where the browser cannot pick a route, this changes nothing. */
export function savedAudioRoute(): AudioRoute { return 'phone'; }
export function saveAudioRoute(_r: AudioRoute) { try { localStorage.removeItem(ROUTE_KEY); } catch { /* nothing saved */ } }
const HEADPHONES = /airpods|bluetooth|headset|headphone|earpods|earphone|beats|buds|hands-?free/i;

const FRAME_MS = 50;
const START_FRAMES = 3;          // ~150 ms over the threshold = talking
const BARGE_FRAMES = 6;          // ~300 ms (louder) while the agent speaks
const END_SILENCE_MS = 800;      // ~0.8 s of quiet ends the turn (was 1 s; 2026-11-28 "responses quicker")
const MIN_SPEECH_MS = 400;       // shorter = a click or a cough: dropped
const PREROLL_MS = 500;          // kept from just before talking was noticed (the first word)
const CLIP_RATE = 16_000;        // the clip's sample rate: speech to text needs no more (32 KB a second)

export const voiceSupported = () => typeof window !== 'undefined' && !!navigator.mediaDevices?.getUserMedia
  && !!((window as any).AudioContext || (window as any).webkitAudioContext);

/**
 * Made inside the Talk / Call tap: sets the audio session for the call FIRST (see "Where the sound plays"),
 * then makes the one AudioContext of the call and unlocks it with a silent sound in the tap (iPhone only
 * lets a page play sound from an audio context started by a tap).
 */
export function unlockAudio(route: AudioRoute = savedAudioRoute()): AudioContext | null {
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
  if (!AC) return null;
  applyAudioRoute(route);
  let ctx: AudioContext;
  try { ctx = new AC({ latencyHint: 'interactive' }); } catch { try { ctx = new AC(); } catch { return null; } }
  try {
    void ctx.resume().catch(() => undefined);
    const b = ctx.createBuffer(1, 1, 22050); const s = ctx.createBufferSource(); s.buffer = b; s.connect(ctx.destination); s.start(0);
  } catch { /* nothing to unlock */ }
  return ctx;
}

export class VoiceError extends Error { constructor(public status: number, message: string) { super(message); } }

/** The answer's text as it is being written, for the screen: no "Sources:" line (also not half-written), no markdown marks. */
export function liveText(raw: string): string {
  const lines = raw.split('\n');
  const last = (lines[lines.length - 1] ?? '').replace(/\*/g, '').trim().toLowerCase();
  if (last && 'sources:'.startsWith(last.slice(0, 8))) lines.pop();
  return lines.filter((l) => !/^\s*\**\s*sources?\s*\**\s*:/i.test(l)).join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]/g, '').replace(/\s{2,}/g, ' ').trim();
}

/** Raw PCM from the server (24 kHz 16-bit little-endian mono) → samples (a byte left over is kept for the next piece). */
function pcmSamples(bytes: Uint8Array, carry: number | null): { samples: Float32Array; carry: number | null } {
  let b = bytes;
  if (carry !== null) { const j = new Uint8Array(b.length + 1); j[0] = carry; j.set(b, 1); b = j; }
  const n = b.length >> 1;
  const out = new Float32Array(n);
  const v = new DataView(b.buffer, b.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = v.getInt16(i * 2, true) / 32768;
  return { samples: out, carry: b.length & 1 ? b[b.length - 1] : null };
}

/**
 * Plays a streamed answer: PCM pieces are put back to back on the AudioContext's clock (each starts
 * exactly where the one before ends, so there are no gaps), batched to ~0.15 s so the clock is never
 * starved. stop() (barge-in, End) silences everything at once. Plays into `dest` (the level meter → the
 * Phone/Speaker volume), so it is as loud as the route says.
 */
export class PcmPlayer {
  private next = 0;
  private carry: number | null = null;
  private pend: Float32Array[] = [];
  private pendN = 0;
  private live = new Set<AudioBufferSourceNode>();
  private started = false;
  private finished = false;
  private stopped = false;
  constructor(private ctx: AudioContext, private dest: AudioNode, private on: { start(atCtxTime: number): void; idle(): void }, private rate = 24_000) {}

  get playing() { return this.live.size > 0; }
  push(bytes: Uint8Array) {
    if (this.stopped || !bytes.length) return;
    const { samples, carry } = pcmSamples(bytes, this.carry);
    this.carry = carry;
    if (samples.length) { this.pend.push(samples); this.pendN += samples.length; }
    if (this.pendN >= this.rate * 0.15) this.schedule();
  }
  /** The end of one piece: play what is left of it now. */
  endPart() { this.carry = null; this.schedule(); }
  /** No more sound is coming: idle() when the last piece has played. */
  finish() {
    this.schedule();
    this.finished = true;
    if (!this.live.size && !this.stopped) this.on.idle();
  }
  stop() {
    this.stopped = true; this.pend = []; this.pendN = 0;
    for (const s of this.live) { try { s.stop(); } catch { /* already done */ } try { s.disconnect(); } catch { /* gone */ } }
    this.live.clear();
  }
  private schedule() {
    if (this.stopped || !this.pendN) return;
    const buf = this.ctx.createBuffer(1, this.pendN, this.rate);
    const ch = buf.getChannelData(0); let o = 0;
    for (const p of this.pend) { ch.set(p, o); o += p.length; }
    this.pend = []; this.pendN = 0;
    const src = this.ctx.createBufferSource();
    src.buffer = buf; src.connect(this.dest);
    const now = this.ctx.currentTime;
    // Back to back with the piece before; after a gap in the stream (or at the start), a little ahead of now.
    const when = this.next > now + 0.01 ? this.next : now + (this.started ? 0.03 : 0.06);
    src.onended = () => { this.live.delete(src); if (!this.stopped && this.finished && !this.live.size) this.on.idle(); };
    this.live.add(src);
    src.start(when);
    this.next = when + buf.duration;
    if (!this.started) { this.started = true; this.on.start(when); }
  }
}

/** Samples (16-bit mono) collected for one turn. */
interface Clip { chunks: Int16Array[]; samples: number }

/** A WAV file (16-bit mono PCM) of the clip. */
export function wavBlob(chunks: Int16Array[], samples: number, rate: number): Blob {
  const b = new ArrayBuffer(44 + samples * 2); const v = new DataView(b);
  const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples * 2, true);
  const out = new Int16Array(b, 44, samples); let o = 0;
  for (const c of chunks) { const n = Math.min(c.length, samples - o); out.set(n === c.length ? c : c.subarray(0, n), o); o += n; if (o >= samples) break; }
  return new Blob([b], { type: 'audio/wav' });
}

function unb64(s: string): Uint8Array {
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const headers = () => ({ 'content-type': 'application/json', ...(viewingAsMember() ? { 'x-hq-view': 'member' } : {}) });
async function failure(res: Response): Promise<VoiceError> {
  let msg = '';
  try { msg = (await res.json())?.error ?? ''; } catch { /* not JSON */ }
  if (res.status === 401) window.dispatchEvent(new Event('hq:signed-out'));
  return new VoiceError(res.status, msg || `Request failed (${res.status})`);
}

export class VoiceSession {
  private stream: MediaStream | null = null;
  private src: MediaStreamAudioSourceNode | null = null;
  private mic: AnalyserNode | null = null;
  private tap: ScriptProcessorNode | null = null;
  private sink: GainNode | null = null;
  private out: AnalyserNode | null = null;
  private vol: GainNode | null = null;
  private buf = new Uint8Array(1024);
  private timer: number | null = null;
  // The words: `clip` while a turn is being heard; `pre` is always the last PREROLL_MS (unless muted).
  private clip: Clip | null = null;
  private pre: Int16Array[] = [];
  private preSamples = 0;
  private rate = CLIP_RATE;
  private step = 1; private acc = 0; private accN = 0; private pos = 0;
  private st: VoiceStatus = 'starting';
  private floor = 0.01;
  private loud = 0;
  private inSpeech = false;
  private speechAt = 0;
  private lastLoud = 0;
  private playing: AudioBufferSourceNode | null = null;
  private player: PcmPlayer | null = null;
  private abort: AbortController | null = null;
  /** When Alex's last words ended (performance.now()), and the last time to first audio (ms, sent with the next turn). */
  private spokeEnd = 0;
  private lastTtfa: number | null = null;
  private ended = false;
  private isMuted = false;
  private tapToHear = false;
  private route: AudioRoute;
  private micOpenAt = 0;
  private routeFixed: Promise<boolean> = Promise.resolve(false);
  private onDevices = () => { void this.checkHeadphones(); };
  /** The greeting being fetched (asked with the call), and its playing. */
  private greetRes: Promise<Response | null> | null = null;
  private greetCtrl: AbortController | null = null;
  /** Resolved once the greeting said which chat this call is in (or there is no greeting). */
  private greetChat: Promise<void> | null = null;
  private greetChatDone: () => void = () => undefined;
  private onState = () => {
    if (this.ended) return;
    if (this.ctx.state === 'running') { if (this.tapToHear) { this.tapToHear = false; this.ev.problem('', false); } return; }
    void this.ctx.resume().catch(() => undefined); // iOS 'interrupted' (a phone call, Siri): back when allowed
  };
  threadId: number | null;

  readonly callId: string;
  constructor(private ctx: AudioContext, private o: VoiceOptions, private ev: VoiceEvents) { this.threadId = o.threadId; this.route = o.route ?? 'speaker'; this.callId = o.callId ?? newCallId(); }

  get status() { return this.st; }
  get muted() { return this.isMuted; }

  /**
   * Mute or unmute. Muted: what the mic hears is ignored (no level, no talking detected, no barge-in,
   * nothing recorded or sent) and a clip being heard is dropped. The mic itself stays open (see the top
   * of this file). The agent's answer still plays.
   */
  setMuted(on: boolean) {
    if (this.ended || on === this.isMuted) return;
    this.isMuted = on;
    this.loud = 0; this.clip = null; this.pre = []; this.preSamples = 0;
    if (this.inSpeech) { this.inSpeech = false; if (this.st === 'hearing') this.set('listening'); }
  }
  /** Speaker or Phone, now (mid-call too): the mic, the clip and the playing answer carry on. */
  setRoute(r: AudioRoute) {
    this.route = r;
    if (this.ended) return;
    applyAudioRoute(r);
    if (this.vol) this.vol.gain.value = ROUTE_GAIN[r];
  }
  /** A tap on the call screen: lets iPhone play sound if it had not allowed it yet. */
  wake() { if (!this.ended && this.ctx.state !== 'running') void this.ctx.resume().catch(() => undefined); }
  /** Headphones / AirPods: the mic in use, or any connected input or output, named like headphones. */
  private async checkHeadphones() {
    if (this.ended || !this.ev.headphones) return;
    let on = this.stream?.getAudioTracks().some((t) => HEADPHONES.test(t.label)) ?? false;
    try {
      if (!on) on = (await navigator.mediaDevices.enumerateDevices()).some((d) => d.kind !== 'videoinput' && d.deviceId !== 'default' && HEADPHONES.test(d.label));
    } catch { /* unknown: say nothing */ }
    if (!this.ended) this.ev.headphones(on);
  }
  private set(s: VoiceStatus) { if (this.st !== s) { this.st = s; this.ev.status(s); } }
  /** ctx.resume(), but never waits more than a moment (on iPhone it can stay pending until a tap). */
  private async resumeSoon() {
    if (this.ctx.state === 'running') return;
    try { await Promise.race([this.ctx.resume(), new Promise((r) => setTimeout(r, 400))]); } catch { /* the next tap */ }
  }

  /**
   * Open the microphone. The first time, iPhone shows its permission prompt and this waits for the answer
   * (the page is blurred / hidden meanwhile: that never ends the call). A failure that is not a refusal
   * (iOS can throw AbortError / NotReadableError once while its audio is being set up) is tried once more.
   */
  private async openMic(): Promise<MediaStream> {
    const ask = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    try { return await ask(); } catch (e) {
      const name = (e as Error)?.name ?? '';
      if (DENIED.has(name) || NO_MIC.has(name) || this.ended) throw e;
      await new Promise((r) => setTimeout(r, 400));
      if (this.ended) throw e;
      return ask();
    }
  }

  async start() {
    applyAudioRoute(this.route); // already set in the Talk tap (unlockAudio): normally nothing changes here
    // An interruption while iPhone asks for the mic: back to running when allowed.
    this.ctx.addEventListener?.('statechange', this.onState);
    // The greeting is asked for now, while the mic opens; it plays once the mic is open.
    if (this.o.greet !== false) { this.greetChat = new Promise<void>((r) => { this.greetChatDone = r; }); this.greetRes = this.askGreeting(); }
    try {
      this.stream = await this.openMic();
    } catch (e) {
      if (this.ended) return;
      const name = (e as Error)?.name ?? '';
      this.greetCtrl?.abort();
      this.ev.problem(DENIED.has(name)
        ? 'HQ may not use the microphone. Allow it when asked. iPhone: Settings → Apps → Safari → Microphone → Ask, then open HQ again. Computer: the lock icon by the address → Microphone → Allow.'
        : NO_MIC.has(name) ? 'No microphone found on this device.' : 'The microphone did not start. Close and call again.', true);
      this.end(); return;
    }
    if (this.ended) { this.stopTracks(); return; }
    // The mic just opened: iOS may have put the call back on the loudspeaker. Set Phone again, before any sound.
    this.micOpenAt = Date.now();
    navigator.mediaDevices.addEventListener?.('devicechange', this.onDevices);
    void this.checkHeadphones();
    await this.resumeSoon();
    if (this.ended) return;
    // The mic's one path through Web Audio, built once: the level meter and the recorder tap. Never to the speakers.
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.mic = this.ctx.createAnalyser(); this.mic.fftSize = 1024; this.src.connect(this.mic);
    this.rate = Math.min(CLIP_RATE, Math.round(this.ctx.sampleRate)); this.step = this.ctx.sampleRate / this.rate;
    this.tap = this.ctx.createScriptProcessor(4096, 1, 1);
    this.tap.onaudioprocess = (e) => this.take(e.inputBuffer.getChannelData(0));
    this.sink = this.ctx.createGain(); this.sink.gain.value = 0; // a processor only runs when connected: silent
    this.src.connect(this.tap); this.tap.connect(this.sink); this.sink.connect(this.ctx.destination);
    // The agent's voice: level meter, then the route's volume (Phone 0.35, Speaker 1), then out.
    this.out = this.ctx.createAnalyser(); this.out.fftSize = 1024;
    this.vol = this.ctx.createGain(); this.vol.gain.value = ROUTE_GAIN[this.route];
    this.out.connect(this.vol); this.vol.connect(this.ctx.destination);
    this.set('listening');
    this.timer = window.setInterval(() => this.tick(), FRAME_MS);
    // iPhone did not let the call's audio start (it then hears and plays nothing): one tap fixes it.
    if (this.ctx.state !== 'running') { this.tapToHear = true; this.ev.problem('Tap the screen to start the call.', false); }
    // Everything audio is built now: set Phone again the way Alex's two taps did (see reapplyAudioRoute),
    // during the greeting's wait, before any sound.
    this.routeFixed = reapplyAudioRoute(this.route).then((ok) => { if (!this.ended) applyAudioRoute(this.route); return ok; });
    if (this.greetRes) void this.playGreeting(this.greetRes).finally(() => this.greetChatDone());
  }

  /** POST /voice/greet for this call (null: no greeting, e.g. an older server or the voice limits). */
  private askGreeting(): Promise<Response | null> {
    const ctrl = new AbortController(); this.greetCtrl = ctrl;
    return fetch('/hq/api/voice/greet', {
      method: 'POST', credentials: 'same-origin', headers: headers(), signal: ctrl.signal,
      body: JSON.stringify({ agent: this.o.agent, threadId: this.threadId ?? undefined, latest: !this.threadId && this.o.latest ? true : undefined, callId: this.callId }),
    }).then((r) => (r.ok && r.body ? r : null), () => null);
  }

  /**
   * The greeting: its text (shown; the chat it is saved in becomes this call's chat), then its sound
   * through the same player, level meter and Phone/Speaker volume as an answer. Not played when Alex is
   * already talking; talking over it stops it (barge-in, like an answer). Never fails the call.
   */
  private async playGreeting(resP: Promise<Response | null>) {
    // Alex 2026-11-29: wait a moment before speaking (the phone is still on its way to the ear), and set
    // Phone again right before the first sound: building the mic's audio path can put iOS back on the
    // loudspeaker after the re-set in start(). Nothing is playing yet, so no sound is moved.
    const waitMs = GREET_DELAY_MS - (Date.now() - this.micOpenAt);
    const [res] = await Promise.all([resP, this.routeFixed, waitMs > 0 ? new Promise((r) => setTimeout(r, waitMs)) : null]);
    if (!res?.body || this.ended) return;
    const ctrl = this.greetCtrl;
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let rest = ''; let player: PcmPlayer | null = null; let skip = false;
    const busy = () => this.st !== 'listening' || this.inSpeech; // Alex is talking, or a turn is on its way
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) rest += dec.decode(value, { stream: true });
        let i: number;
        while ((i = rest.indexOf('\n')) >= 0) {
          const line = rest.slice(0, i).trim(); rest = rest.slice(i + 1);
          if (!line) continue;
          const l = JSON.parse(line);
          if ('greet' in l) {
            if (Number(l.threadId) > 0) this.threadId = Number(l.threadId);
            this.greetChatDone();
            if (typeof l.greet !== 'string') { skip = true; continue; } // this call was greeted already
            skip = busy();
            this.ev.greeting?.(l.greet, this.threadId ?? 0);
          } else if (typeof l.audio === 'string' && !skip && !this.ended) {
            if (!player) {
              if (busy()) { skip = true; continue; }
              const p: PcmPlayer = new PcmPlayer(this.ctx, this.out ?? this.ctx.destination, {
                start: () => {
                  if (this.player !== p || this.ended) return;
                  this.inSpeech = false; this.loud = 0;
                  this.set('speaking');
                  if (this.ctx.state !== 'running') { this.tapToHear = true; this.ev.problem(`Tap the screen to hear ${this.o.agent}.`, false); }
                },
                idle: () => { if (this.player === p) { this.player = null; if (!this.inSpeech) this.listen(); } },
              });
              player = p;
              this.stopPlayback(); this.player = p; this.abort = ctrl; // barge-in stops it and cancels the rest
              void this.resumeSoon();
            }
            if (this.player === player) player.push(unb64(l.audio));
          } else if (l.end && player && this.player === player) player.endPart();
        }
        if (done) break;
      }
    } catch { /* no greeting: the call goes on */ }
    if (player && this.player === player && !this.ended) player.finish();
  }

  /** End: mic off, playback off, request cancelled. Safe to call twice. */
  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.abort?.abort(); this.greetCtrl?.abort();
    this.stopPlayback();
    this.clip = null; this.pre = [];
    if (this.tap) this.tap.onaudioprocess = null;
    for (const n of [this.src, this.tap, this.sink, this.mic, this.out, this.vol]) { try { n?.disconnect(); } catch { /* gone */ } }
    this.stopTracks();
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDevices);
    this.ctx.removeEventListener?.('statechange', this.onState);
    applyAudioRoute('speaker'); // back to 'auto': the page is not a call any more
    void this.ctx.close().catch(() => undefined);
    this.set('stopped');
  }
  private stopTracks() { this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null; }

  /** The open mic's sound, ~10 times a second: down to `rate`, kept as pre-roll and in the clip being heard. */
  private take(data: Float32Array) {
    if (this.ended || this.isMuted) return; // muted: ignored, never kept
    const out = new Int16Array(Math.ceil(data.length / this.step) + 1); let n = 0;
    for (let i = 0; i < data.length; i++) {
      this.acc += data[i]; this.accN++; this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        const v = Math.max(-1, Math.min(1, this.acc / this.accN)); out[n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.acc = 0; this.accN = 0;
      }
    }
    if (!n) return;
    const c = out.subarray(0, n);
    if (this.clip) { this.clip.chunks.push(c); this.clip.samples += n; }
    this.pre.push(c); this.preSamples += n;
    const keep = (this.rate * PREROLL_MS) / 1000;
    while (this.pre.length > 1 && this.preSamples - this.pre[0].length >= keep) this.preSamples -= this.pre.shift()!.length;
  }
  /** Talking started: the clip begins with the pre-roll (so the first word is in it). */
  private beginClip() { this.clip = { chunks: [...this.pre], samples: this.preSamples }; }

  private level(a: AnalyserNode | null): number {
    if (!a) return 0;
    a.getByteTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) { const v = (this.buf[i] - 128) / 128; sum += v * v; }
    return Math.sqrt(sum / this.buf.length);
  }
  private threshold() { return Math.min(0.08, Math.max(0.012, this.floor * 3)); }

  private tick() {
    if (this.ended) return;
    const now = performance.now();
    const rms = this.isMuted ? 0 : this.level(this.mic);
    const speaking = this.st === 'speaking';
    this.ev.level(Math.min(1, (speaking ? this.level(this.out) : rms) * 7));
    if (this.st === 'thinking' || this.st === 'starting' || this.isMuted) return; // nothing is heard
    const th = speaking ? Math.max(0.05, this.threshold() * 2.5) : this.threshold();
    const loud = rms > th;
    if (!this.inSpeech) {
      if (loud) this.loud++;
      else { this.loud = 0; if (!speaking) this.floor = this.floor * 0.95 + rms * 0.05; }
      if (this.loud >= (speaking ? BARGE_FRAMES : START_FRAMES)) {
        this.inSpeech = true; this.speechAt = now - this.loud * FRAME_MS; this.lastLoud = now; this.loud = 0;
        this.beginClip();
        if (speaking) { this.stopPlayback(); this.abort?.abort(); } // talk to interrupt: the rest is not spoken
        this.set('hearing');
      }
      return;
    }
    if (loud) this.lastLoud = now;
    const long = this.clip ? this.clip.samples >= (this.o.maxSeconds - 0.5) * this.rate : false;
    if (now - this.lastLoud >= END_SILENCE_MS || long) { this.inSpeech = false; this.spokeEnd = this.lastLoud; void this.finish(); }
  }

  private async finish() {
    const clip = this.clip;
    this.clip = null;
    if (!clip || this.lastLoud - this.speechAt < MIN_SPEECH_MS || clip.samples < this.rate * 0.3) { this.listen(); return; }
    this.set('thinking');
    const samples = Math.min(clip.samples, this.o.maxSeconds * this.rate);
    const seconds = Math.max(0.5, samples / this.rate);
    const blob = wavBlob(clip.chunks, samples, this.rate);
    try { await this.send(blob, seconds); } catch (e) {
      if (this.ended || (e as Error)?.name === 'AbortError') return;
      const st = e instanceof VoiceError ? e.status : 0;
      const fatal = st === 503 || st === 429 || st === 403 || st === 401;
      this.ev.problem(st ? (e as Error).message : 'No connection. Check the network and talk again.', fatal);
      if (fatal) { this.end(); return; }
      this.listen();
    }
  }

  private listen() { if (this.ended) return; this.inSpeech = false; this.loud = 0; this.set('listening'); }

  private async send(blob: Blob, seconds: number) {
    // The greeting says which chat this call is in: the first turn waits for it (at most 3 s).
    if (this.greetChat && this.threadId === null) await Promise.race([this.greetChat, new Promise((r) => setTimeout(r, 3000))]);
    if (this.ended) return;
    const audio = b64(new Uint8Array(await blob.arrayBuffer()));
    const ctrl = new AbortController();
    this.abort = ctrl;
    const res = await fetch('/hq/api/voice/turn', {
      method: 'POST', credentials: 'same-origin', headers: headers(), signal: ctrl.signal,
      body: JSON.stringify({ agent: this.o.agent, threadId: this.threadId ?? undefined, audio, mime: blob.type, seconds: Math.round(seconds * 10) / 10, speak: 'stream', ...(this.lastTtfa ? { ttfa: this.lastTtfa } : {}) }),
    });
    if (!res.ok || !res.body) throw await failure(res);
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let rest = ''; let empty = false; let text = ''; let sound = false; let audioEnd = false;
    let said: { id: number; speak: string } | null = null;
    const endedAt = this.spokeEnd;
    // This turn's player: its sound goes through the level meter and the Phone/Speaker volume.
    const player = new PcmPlayer(this.ctx, this.out ?? this.ctx.destination, {
      start: (when) => {
        if (this.player !== player || this.ended) return;
        const ttfa = Math.round(performance.now() + Math.max(0, when - this.ctx.currentTime) * 1000 - endedAt);
        if (endedAt > 0) { this.lastTtfa = ttfa; console.info(`[voice] time to first audio: ${ttfa} ms after you stopped talking`); }
        this.inSpeech = false; this.loud = 0;
        this.set('speaking');
        // iPhone has not allowed sound yet (it waits for a tap): the answer starts the moment Alex taps.
        if (this.ctx.state !== 'running') { this.tapToHear = true; this.ev.problem(`Tap the screen to hear ${this.o.agent}.`, false); }
      },
      idle: () => { if (this.player === player) { this.player = null; if (!this.inSpeech) this.listen(); } },
    });
    this.stopPlayback();
    this.player = player;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) rest += dec.decode(value, { stream: true });
        let i: number;
        while ((i = rest.indexOf('\n')) >= 0) {
          const line = rest.slice(0, i).trim(); rest = rest.slice(i + 1);
          if (!line) continue;
          const l = JSON.parse(line);
          if (l.error) throw new VoiceError(Number(l.status) || 500, l.error);
          if ('heard' in l) { if (l.empty) empty = true; else this.ev.heard(l.heard); }
          else if (typeof l.text === 'string') { text += l.text; const t = liveText(text); if (t) this.ev.streaming?.(t); }
          else if (typeof l.audio === 'string') {
            if (!sound) { sound = true; await this.resumeSoon(); }
            if (this.player === player) player.push(unb64(l.audio));
          }
          else if (l.end || l.failed) { if (this.player === player) player.endPart(); }
          else if (l.speakError) this.ev.problem(l.speakError, false);
          else if (l.done) { this.threadId = l.threadId; this.ev.answer(l.speak || liveText(l.reply.text) || l.reply.text, l.threadId); said = { id: l.reply.id, speak: l.speak }; }
          else if (l.audioEnd) audioEnd = true;
        }
        if (done) break;
      }
    } catch (e) {
      if (this.player === player) { player.stop(); this.player = null; }
      throw e;
    }
    if (this.player !== player || this.ended) return; // talked over (barge-in) or ended: the next turn has it
    // An older server (no streamed sound): read the answer out the old way, as one mp3.
    if (!audioEnd && !empty && said?.speak) { this.player = null; await this.speak(said.id); return; }
    player.finish(); // → idle() → listening again, once the last piece has played (at once if there was none)
  }

  private async speak(messageId: number) {
    const res = await fetch('/hq/api/voice/speak', { method: 'POST', credentials: 'same-origin', headers: headers(), signal: this.abort?.signal, body: JSON.stringify({ messageId }) });
    if (!res.ok) throw await failure(res);
    const data = await res.arrayBuffer();
    if (this.ended) return;
    const audio = await this.ctx.decodeAudioData(data);
    if (this.ended) return;
    // No audio-session change here (see "Where the sound plays"): the route stays what the call was set to.
    await this.resumeSoon();
    if (this.ended) return;
    const src = this.ctx.createBufferSource();
    src.buffer = audio; src.connect(this.out ?? this.ctx.destination);
    src.onended = () => { if (this.playing === src) { this.playing = null; if (!this.inSpeech) this.listen(); } };
    this.playing = src;
    this.inSpeech = false; this.loud = 0;
    this.set('speaking');
    src.start();
    // iPhone has not allowed sound yet (it waits for a tap): the answer starts the moment Alex taps.
    if (this.ctx.state !== 'running') { this.tapToHear = true; this.ev.problem(`Tap the screen to hear ${this.o.agent}.`, false); }
  }

  private stopPlayback() {
    const p = this.playing; this.playing = null;
    if (p) { try { p.stop(); } catch { /* already done */ } }
    const q = this.player; this.player = null;
    q?.stop();
  }
}
