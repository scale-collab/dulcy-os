// Voice mode's engine (2026-11-28), no React: the microphone, a simple voice-activity check (talking
// starts when the level stays over the room's noise for ~150 ms; a turn ends after ~1 s of quiet),
// the recorder (MediaRecorder; webm/Opus on Chrome and Firefox, mp4/AAC on iPhone Safari), the upload
// (POST /hq/api/voice/turn, answered line by line: what was heard, then the agent's answer) and the
// read-aloud (POST /hq/api/voice/speak → one mp3, played through Web Audio so iPhone allows it after
// the first tap). Talking while the agent speaks stops the playback (barge-in).
// Mute (round 6, 2026-11-28: "noisy places"): the microphone track is switched off (the browser sends
// silence, so nothing around Alex is picked up or sent); the agent can still finish speaking; unmute
// starts a fresh clip.
// Speaker / Phone (round 7, 2026-11-28): see "Where the sound plays" below.
import { viewingAsMember } from '../api';

export type VoiceStatus = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'stopped';
export interface VoiceEvents {
  status(s: VoiceStatus): void;
  /** 0..1, about 20 times a second: the mic while listening, the agent's voice while speaking. */
  level(v: number): void;
  heard(text: string): void;
  answer(text: string, threadId: number): void;
  /** fatal = voice mode cannot go on (off, limit, no mic). */
  problem(message: string, fatal: boolean): void;
  /** Headphones / AirPods seem to be connected (then the phone itself decides where sound plays). */
  headphones?(on: boolean): void;
}
export interface VoiceOptions { agent: string; threadId: number | null; maxSeconds: number; route?: AudioRoute }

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
 * Not checked on a real iPhone from here: WebKit bug reports differ by iOS version. If Phone stays loud,
 * the next thing to try is opening the mic without echo cancellation in Phone mode (reports say iOS then
 * moves the sound to the earpiece); see the testing note in engine/GUIDE.md.
 * Why not 'playback' for Speaker: 'playback' (and 'ambient' / 'transient*') are playback-only types. iOS
 * may refuse or interrupt microphone capture under them, so the mic (and hands-free talking, barge-in)
 * could stop mid-call. 'auto' keeps the mic and still plays out loud.
 * The agent's voice is played through Web Audio (one AudioContext made in the Talk tap, so iPhone lets it
 * play), not an <audio> element: both follow the page's audio session the same way, and Web Audio is what
 * the barge-in level meter needs, so it stays.
 * The type is set before the mic opens, again right after (iOS re-routes when the type is set while the
 * mic is live), before each answer plays, and whenever Alex taps the toggle mid-call (the mic and the
 * call keep running: only the type changes). On End it goes back to 'auto' so nothing stays in "call" mode.
 * Headphones / AirPods: iOS always prefers them in both modes; we only show a note.
 * No `navigator.audioSession` (computers, Chrome / Firefox, older iOS): nothing is set; the browser
 * decides, and the screen says so.
 */
export type AudioRoute = 'speaker' | 'phone';
interface AudioSessionLike { type: string }
function audioSession(): AudioSessionLike | null {
  const s = typeof navigator !== 'undefined' ? (navigator as unknown as { audioSession?: AudioSessionLike }).audioSession : undefined;
  return s && typeof s.type === 'string' ? s : null;
}
export const audioRouteSupported = () => !!audioSession();
const SESSION_TYPE: Record<AudioRoute, string> = { phone: 'play-and-record', speaker: 'auto' };
/** Tell iOS where to play (see above). Returns false when the browser has no Audio Session API. */
export function applyAudioRoute(route: AudioRoute): boolean {
  const s = audioSession();
  if (!s) return false;
  try { if (s.type !== SESSION_TYPE[route]) s.type = SESSION_TYPE[route]; return true; } catch { return false; }
}
const ROUTE_KEY = 'hq.voice.route';
/** The last choice on this device (default Speaker, the old behaviour). */
export function savedAudioRoute(): AudioRoute { try { return localStorage.getItem(ROUTE_KEY) === 'phone' ? 'phone' : 'speaker'; } catch { return 'speaker'; } }
export function saveAudioRoute(r: AudioRoute) { try { localStorage.setItem(ROUTE_KEY, r); } catch { /* private window: still used for this call */ } }
const HEADPHONES = /airpods|bluetooth|headset|headphone|earpods|earphone|beats|buds|hands-?free/i;

const FRAME_MS = 50;
const START_FRAMES = 3;          // ~150 ms over the threshold = talking
const BARGE_FRAMES = 6;          // ~300 ms (louder) while the agent speaks
const END_SILENCE_MS = 1000;     // ~1 s of quiet ends the turn
const MIN_SPEECH_MS = 400;       // shorter = a click or a cough: dropped
const IDLE_RESTART_MS = 5000;    // no talking: start a fresh clip (so clips start near the words)

/** The best recording format this browser has. */
export function pickMime(): string {
  const MR = (globalThis as any).MediaRecorder as typeof MediaRecorder | undefined;
  if (!MR?.isTypeSupported) return '';
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2']) if (MR.isTypeSupported(t)) return t;
  return '';
}
export const voiceSupported = () => typeof window !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof (window as any).MediaRecorder === 'function'
  && !!((window as any).AudioContext || (window as any).webkitAudioContext);

/** Made inside the Talk tap (iPhone only lets sound play from an audio context started by a tap). */
export function unlockAudio(): AudioContext | null {
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
  if (!AC) return null;
  const ctx: AudioContext = new AC();
  try {
    void ctx.resume();
    const b = ctx.createBuffer(1, 1, 22050); const s = ctx.createBufferSource(); s.buffer = b; s.connect(ctx.destination); s.start(0);
  } catch { /* nothing to unlock */ }
  return ctx;
}

export class VoiceError extends Error { constructor(public status: number, message: string) { super(message); } }

interface Clip { rec: MediaRecorder; startedAt: number; done: Promise<Blob> }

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
  private mic: AnalyserNode | null = null;
  private out: AnalyserNode | null = null;
  private buf = new Uint8Array(1024);
  private timer: number | null = null;
  private clip: Clip | null = null;
  private mime = '';
  private st: VoiceStatus = 'starting';
  private floor = 0.01;
  private loud = 0;
  private inSpeech = false;
  private speechAt = 0;
  private lastLoud = 0;
  private playing: AudioBufferSourceNode | null = null;
  private abort: AbortController | null = null;
  private ended = false;
  private isMuted = false;
  private route: AudioRoute;
  private onDevices = () => { void this.checkHeadphones(); };
  threadId: number | null;

  constructor(private ctx: AudioContext, private o: VoiceOptions, private ev: VoiceEvents) { this.threadId = o.threadId; this.route = o.route ?? 'speaker'; }

  get status() { return this.st; }
  get muted() { return this.isMuted; }

  /**
   * Mute or unmute the microphone. Muted: the track is disabled (silence; no level, no talking detected,
   * no barge-in) and a clip being heard is dropped, never sent. The agent's answer still plays.
   */
  setMuted(on: boolean) {
    if (this.ended || on === this.isMuted) return;
    this.isMuted = on;
    this.stream?.getAudioTracks().forEach((t) => { t.enabled = !on; });
    this.loud = 0;
    if (on && this.inSpeech) { this.inSpeech = false; if (this.st === 'hearing') this.set('listening'); }
    if (this.st === 'listening' || this.st === 'hearing' || this.st === 'speaking') this.newClip(); // the next clip starts clean
  }
  /** Speaker or Phone, now (mid-call too): the mic, the clip and the playing answer carry on. */
  setRoute(r: AudioRoute) {
    this.route = r;
    if (!this.ended) applyAudioRoute(r);
  }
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

  async start() {
    applyAudioRoute(this.route); // before the mic opens (the order the Audio Session spec uses)
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      const denied = (e as Error)?.name === 'NotAllowedError' || (e as Error)?.name === 'SecurityError';
      this.ev.problem(denied
        ? 'HQ may not use the microphone. Allow it when asked. iPhone: Settings → Apps → Safari → Microphone → Ask, then open HQ again. Computer: the lock icon by the address → Microphone → Allow.'
        : 'No microphone found on this device.', true);
      this.end(); return;
    }
    if (this.ended) { this.stopTracks(); return; }
    applyAudioRoute(this.route); // again with the mic live: iOS re-routes now
    navigator.mediaDevices.addEventListener?.('devicechange', this.onDevices);
    void this.checkHeadphones();
    try { await this.ctx.resume(); } catch { /* resumed on the next tap */ }
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.mic = this.ctx.createAnalyser(); this.mic.fftSize = 1024; src.connect(this.mic); // never to the speakers (no echo)
    this.out = this.ctx.createAnalyser(); this.out.fftSize = 1024; this.out.connect(this.ctx.destination);
    this.mime = pickMime();
    if (this.isMuted) this.stream.getAudioTracks().forEach((t) => { t.enabled = false; }); // muted before the mic was ready
    this.newClip();
    this.set('listening');
    this.timer = window.setInterval(() => this.tick(), FRAME_MS);
  }

  /** End: mic off, playback off, request cancelled. Safe to call twice. */
  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.abort?.abort();
    this.stopPlayback();
    try { if (this.clip && this.clip.rec.state !== 'inactive') this.clip.rec.stop(); } catch { /* already stopped */ }
    this.clip = null;
    this.stopTracks();
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDevices);
    applyAudioRoute('speaker'); // back to 'auto': the page is not a call any more
    void this.ctx.close().catch(() => undefined);
    this.set('stopped');
  }
  private stopTracks() { this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null; }

  private level(a: AnalyserNode | null): number {
    if (!a) return 0;
    a.getByteTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) { const v = (this.buf[i] - 128) / 128; sum += v * v; }
    return Math.sqrt(sum / this.buf.length);
  }
  private threshold() { return Math.min(0.08, Math.max(0.012, this.floor * 3)); }

  private newClip() {
    if (!this.stream || this.ended) return;
    try { if (this.clip && this.clip.rec.state !== 'inactive') this.clip.rec.stop(); } catch { /* old clip dropped */ }
    const rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime, audioBitsPerSecond: 64_000 } : { audioBitsPerSecond: 64_000 });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const done = new Promise<Blob>((res) => { rec.onstop = () => res(new Blob(chunks, { type: (rec.mimeType || this.mime || 'audio/webm').split(';')[0] })); });
    rec.start();
    this.clip = { rec, startedAt: performance.now(), done };
  }

  private tick() {
    if (this.ended) return;
    const now = performance.now();
    const rms = this.isMuted ? 0 : this.level(this.mic);
    const speaking = this.st === 'speaking';
    this.ev.level(Math.min(1, (speaking ? this.level(this.out) : rms) * 7));
    if (this.st === 'thinking' || this.st === 'starting') return;
    if (this.isMuted) { // nothing is heard while muted; keep the waiting clip short
      if (!speaking && this.clip && now - this.clip.startedAt > IDLE_RESTART_MS) this.newClip();
      return;
    }
    const th = speaking ? Math.max(0.05, this.threshold() * 2.5) : this.threshold();
    const loud = rms > th;
    if (!this.inSpeech) {
      if (loud) this.loud++;
      else { this.loud = 0; if (!speaking) this.floor = this.floor * 0.95 + rms * 0.05; }
      if (this.loud >= (speaking ? BARGE_FRAMES : START_FRAMES)) {
        this.inSpeech = true; this.speechAt = now - this.loud * FRAME_MS; this.lastLoud = now; this.loud = 0;
        if (speaking) this.stopPlayback(); // talk to interrupt
        this.set('hearing');
      } else if (!this.loud && this.clip && now - this.clip.startedAt > (speaking ? IDLE_RESTART_MS * 2 : IDLE_RESTART_MS)) {
        this.newClip();
      }
      return;
    }
    if (loud) this.lastLoud = now;
    const long = this.clip ? now - this.clip.startedAt >= (this.o.maxSeconds - 0.5) * 1000 : false;
    if (now - this.lastLoud >= END_SILENCE_MS || long) { this.inSpeech = false; void this.finish(now); }
  }

  private async finish(now: number) {
    const clip = this.clip;
    if (!clip) return;
    if (this.lastLoud - this.speechAt < MIN_SPEECH_MS) { this.newClip(); this.set('listening'); return; }
    this.set('thinking');
    this.clip = null;
    const seconds = Math.min(this.o.maxSeconds, Math.max(0.5, (now - clip.startedAt) / 1000));
    try { clip.rec.stop(); } catch { /* stopped */ }
    const blob = await clip.done;
    if (this.ended) return;
    try { await this.send(blob, seconds); } catch (e) {
      if (this.ended || (e as Error)?.name === 'AbortError') return;
      const st = e instanceof VoiceError ? e.status : 0;
      const fatal = st === 503 || st === 429 || st === 403 || st === 401;
      this.ev.problem(st ? (e as Error).message : 'No connection. Check the network and talk again.', fatal);
      if (fatal) { this.end(); return; }
      this.listen();
    }
  }

  private listen() { if (this.ended) return; this.newClip(); this.set('listening'); }

  private async send(blob: Blob, seconds: number) {
    const audio = b64(new Uint8Array(await blob.arrayBuffer()));
    this.abort = new AbortController();
    const res = await fetch('/hq/api/voice/turn', {
      method: 'POST', credentials: 'same-origin', headers: headers(), signal: this.abort.signal,
      body: JSON.stringify({ agent: this.o.agent, threadId: this.threadId ?? undefined, audio, mime: blob.type, seconds: Math.round(seconds * 10) / 10 }),
    });
    if (!res.ok || !res.body) throw await failure(res);
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let rest = ''; let said: { id: number; speak: string } | null = null; let empty = false;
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
        if (l.done) { this.threadId = l.threadId; this.ev.answer(l.speak || l.reply.text, l.threadId); said = { id: l.reply.id, speak: l.speak }; }
      }
      if (done) break;
    }
    if (empty || !said || !said.speak) { this.listen(); return; }
    await this.speak(said.id);
  }

  private async speak(messageId: number) {
    const res = await fetch('/hq/api/voice/speak', { method: 'POST', credentials: 'same-origin', headers: headers(), signal: this.abort?.signal, body: JSON.stringify({ messageId }) });
    if (!res.ok) throw await failure(res);
    const data = await res.arrayBuffer();
    if (this.ended) return;
    const audio = await this.ctx.decodeAudioData(data);
    if (this.ended) return;
    applyAudioRoute(this.route); // before the answer plays
    try { await this.ctx.resume(); } catch { /* best effort */ }
    const src = this.ctx.createBufferSource();
    src.buffer = audio; src.connect(this.out ?? this.ctx.destination);
    src.onended = () => { if (this.playing === src) { this.playing = null; if (!this.inSpeech) this.listen(); } };
    this.playing = src;
    this.newClip(); // listen for an interruption while it speaks
    this.inSpeech = false; this.loud = 0;
    this.set('speaking');
    src.start();
  }

  private stopPlayback() {
    const p = this.playing; this.playing = null;
    if (p) { try { p.stop(); } catch { /* already done */ } }
  }
}
