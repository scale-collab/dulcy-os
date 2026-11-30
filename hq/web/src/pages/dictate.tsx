// Dictation (Alex 2026-11-30: "can we add an option between Talk and Send like a microphone that is for
// dictating, so I can just speak what I want, like Claude / ChatGPT have it"). Tap 🎤 → it records (a
// MediaRecorder clip: Chrome gives webm, iPhone Safari mp4) with a live timer, ✓ to stop and ✕ to cancel.
// ✓ (or the time limit, default 2 minutes, set on the server) sends the clip once to
// POST /hq/api/voice/dictate (the same speech to text as voice mode) and the words are put into the
// message box at the cursor (after any text already there). Never sent: Alex edits, then presses Send.
// The button hides when the server has no speech to text (no OPENAI_API_KEY, or DICTATE=off).
// Used by HQ Chat. Decisions "Request changes" and the Inbox reply editor have their own text boxes (no
// shared composer), so they do not have it yet.
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../api';
import { cx, Icon } from '../ui';

export interface DictateConf { on: boolean; reason: string; maxSeconds: number; perHour: number }

let confAsk: Promise<DictateConf | null> | null = null;
let confAt = 0;
/** The server's dictation settings, asked at most once every 5 minutes per tab. null = off / unknown. */
function dictateConf(): Promise<DictateConf | null> {
  if (!confAsk || Date.now() - confAt > 5 * 60_000) {
    confAt = Date.now();
    confAsk = api<{ dictate?: DictateConf }>('/voice/status').then((s) => (s?.dictate?.on ? s.dictate : null)).catch(() => null);
  }
  return confAsk;
}

/** Put dictated words into a box's text at [start, end), with a space either side where needed. Pure. */
export function insertDictation(value: string, start: number, end: number, words: string, max = 4000): { value: string; caret: number; cut: boolean } {
  const s = Math.max(0, Math.min(start, value.length));
  const e = Math.max(s, Math.min(end, value.length));
  const before = value.slice(0, s); const after = value.slice(e);
  const pre = before && !/\s$/.test(before) ? ' ' : '';
  const post = after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
  let add = `${pre}${words.trim()}${post}`;
  const room = max - before.length - after.length;
  const cut = add.length > room;
  if (cut) add = add.slice(0, Math.max(0, room));
  return { value: before + add + after, caret: before.length + add.length - (cut ? 0 : post.length), cut };
}

/** The recorder format this browser makes (iPhone Safari: mp4; Chrome / Firefox: webm or ogg). */
function pickMime(): string {
  const R = (window as any).MediaRecorder;
  if (!R?.isTypeSupported) return '';
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg']) if (R.isTypeSupported(t)) return t;
  return '';
}
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function toBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error ?? new Error('could not read the recording'));
    r.readAsDataURL(b);
  });
}
function micError(e: unknown): string {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The microphone is blocked. Allow it for HQ: on iPhone, Settings → Apps → Safari → Microphone; on a computer, the lock icon next to the address.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone found. Plug one in or type instead.';
  if (name === 'NotReadableError') return 'The microphone is busy (another app or call is using it).';
  return `Couldn't start the microphone: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
}

type Phase = 'idle' | 'starting' | 'recording' | 'working';

/**
 * The 🎤 button for a text box. `box` is the textarea, `value` / `onChange` its text. The words go in at the
 * cursor when the box had it (focused when 🎤 was tapped), else at the end. Nothing is sent.
 */
export function DictateButton({ box, value, onChange, disabled, className }: {
  box: RefObject<HTMLTextAreaElement | null>; value: string; onChange: (v: string) => void; disabled?: boolean; className?: string;
}) {
  const [conf, setConf] = useState<DictateConf | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [secs, setSecs] = useState(0);
  const [msg, setMsg] = useState('');
  const rec = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const keep = useRef(false);
  const startAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const sel = useRef<{ start: number; end: number } | null>(null);
  const selFresh = useRef(false);
  const live = useRef(true);
  const latest = useRef({ value, onChange }); latest.current = { value, onChange };

  useEffect(() => { live.current = true; let ok = true; void dictateConf().then((c) => { if (ok) setConf(c); }); return () => { ok = false; live.current = false; }; }, []);
  useEffect(() => { if (!msg) return; const t = window.setTimeout(() => setMsg(''), 9_000); return () => window.clearTimeout(t); }, [msg]);
  const release = () => {
    window.clearInterval(timer.current); timer.current = undefined;
    stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null; // the iPhone "recording" sign goes away
  };
  // Leaving the page while recording: the clip is dropped, the mic is closed.
  useEffect(() => () => { keep.current = false; const r = rec.current; rec.current = null; try { if (r && r.state !== 'inactive') r.stop(); } catch { /* gone */ } release(); }, []);
  // Escape cancels a recording.
  useEffect(() => {
    if (phase !== 'recording') return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); stop(false); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  if (!conf) return null;

  const insert = (words: string) => {
    const { value: v, onChange: set } = latest.current;
    const el = box.current;
    const at = el && document.activeElement === el ? { start: el.selectionStart, end: el.selectionEnd } : sel.current ?? { start: v.length, end: v.length };
    const r = insertDictation(v, at.start, at.end, words, el?.maxLength && el.maxLength > 0 ? el.maxLength : 4000);
    set(r.value);
    if (r.cut) setMsg('The message box is full: the end of what you said did not fit.');
    requestAnimationFrame(() => { const t = box.current; if (!t) return; try { t.focus({ preventScroll: true }); t.setSelectionRange(r.caret, r.caret); } catch { /* fine */ } });
  };

  const finish = async (r: MediaRecorder) => {
    const seconds = Math.max(0.1, Math.round((performance.now() - startAt.current) / 100) / 10);
    release();
    const parts = chunks.current; chunks.current = [];
    if (rec.current === r) rec.current = null;
    if (!keep.current) { if (live.current) setPhase('idle'); return; }
    const mime = (r.mimeType || parts[0]?.type || pickMime() || 'audio/webm').toLowerCase();
    const blob = new Blob(parts, { type: mime });
    if (blob.size < 200) { if (live.current) { setPhase('idle'); setMsg("I didn't hear anything. Check the microphone and try again."); } return; }
    if (live.current) setPhase('working');
    try {
      const audio = await toBase64(blob);
      const res = await api<{ text: string; empty?: boolean }>('/voice/dictate', { body: { audio, mime, seconds: Math.min(seconds, conf.maxSeconds) } });
      if (!live.current) return;
      if (res.empty || !res.text?.trim()) setMsg("I didn't catch any words. Try again a little closer to the mic.");
      else insert(res.text);
    } catch (e) {
      if (live.current) setMsg((e as Error).message || 'Dictation failed. Try again.');
    } finally {
      if (live.current) setPhase('idle');
    }
  };

  function stop(save: boolean) {
    const r = rec.current;
    keep.current = save;
    window.clearInterval(timer.current); timer.current = undefined;
    if (!r) { release(); setPhase('idle'); return; }
    if (r.state !== 'inactive') r.stop(); else void finish(r);
    if (!save) setPhase('idle');
  }

  const start = async () => {
    setMsg('');
    const el = box.current;
    // The cursor, if the box had it (read on pointer down, before the tap moved the focus; a key press reads it now).
    if (!selFresh.current) sel.current = el && document.activeElement === el ? { start: el.selectionStart, end: el.selectionEnd } : null;
    selFresh.current = false;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { setMsg("This browser can't record here. Type instead."); return; }
    setPhase('starting');
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) { if (live.current) { setPhase('idle'); setMsg(micError(e)); } return; }
    if (!live.current) { s.getTracks().forEach((t) => t.stop()); return; }
    stream.current = s;
    let r: MediaRecorder;
    try {
      const mime = pickMime();
      r = new MediaRecorder(s, mime ? { mimeType: mime } : undefined);
    } catch (e) { release(); setPhase('idle'); setMsg(`Couldn't record: ${String((e as Error)?.message ?? e).slice(0, 120)}`); return; }
    chunks.current = []; keep.current = false; rec.current = r;
    r.ondataavailable = (ev) => { if (ev.data && ev.data.size) chunks.current.push(ev.data); };
    r.onstop = () => { void finish(r); };
    r.start(1000);
    startAt.current = performance.now(); setSecs(0); setPhase('recording');
    timer.current = window.setInterval(() => {
      const t = (performance.now() - startAt.current) / 1000;
      setSecs(t);
      if (t >= conf.maxSeconds) stop(true); // the time limit: stop and write it down
    }, 250);
  };

  const recording = phase === 'recording';
  const working = phase === 'working' || phase === 'starting';
  return (
    <span className={cx('relative inline-flex shrink-0', className)}>
      {recording ? (
        <button type="button" onClick={() => stop(true)} aria-label="Stop and insert text" title="Stop: the words go in the message box (not sent)"
          className="grid h-11 w-11 place-items-center rounded-xl bg-bad text-white shadow-card ring-4 ring-bad-soft transition active:scale-95">
          <Icon name="check" size={19} strokeWidth={2.6} />
        </button>
      ) : (
        <button type="button" disabled={disabled || working}
          onPointerDown={() => { const el = box.current; sel.current = el && document.activeElement === el ? { start: el.selectionStart, end: el.selectionEnd } : null; selFresh.current = true; }}
          onClick={() => { void start(); }}
          aria-label={working ? (phase === 'starting' ? 'Starting the microphone' : 'Turning your words into text') : 'Dictate'}
          title="Dictate: speak, and the words go in the message box (not sent)"
          className="grid h-11 w-11 place-items-center rounded-xl text-fg-2 transition hover:bg-hover hover:text-fg disabled:opacity-40">
          <Icon name={phase === 'working' ? 'refresh' : 'mic'} size={18} className={cx(phase === 'working' && 'animate-spin', phase === 'starting' && 'animate-pulse')} />
        </button>
      )}
      {recording && (
        <span role="status" aria-label="Recording" data-testid="dictate-recording"
          className="absolute bottom-full right-0 z-20 mb-2 inline-flex items-center gap-2 whitespace-nowrap rounded-full border border-line bg-surface py-1 pl-3 pr-1 text-sm font-medium text-fg shadow-pop anim-fade">
          <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-bad" aria-hidden="true" />
          <span className="tabular-nums" data-testid="dictate-timer">{clock(secs)}</span>
          <span className="text-xs text-muted">/ {clock(conf.maxSeconds)}</span>
          <button type="button" onClick={() => stop(false)} aria-label="Cancel dictation" title="Cancel: nothing is kept"
            className="grid h-8 w-8 place-items-center rounded-full text-fg-2 transition hover:bg-hover hover:text-fg">
            <Icon name="x" size={16} strokeWidth={2.2} />
          </button>
        </span>
      )}
      {phase === 'working' && (
        <span role="status" className="absolute bottom-full right-0 z-20 mb-2 whitespace-nowrap rounded-full border border-line bg-surface px-3 py-1.5 text-sm text-fg-2 shadow-pop anim-fade">Writing it down…</span>
      )}
      {msg && phase === 'idle' && (
        <span role="alert" className="absolute bottom-full right-0 z-20 mb-2 flex w-72 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-xl border border-line bg-surface p-3 text-sm text-fg-2 shadow-pop anim-fade">
          <Icon name="mic" size={16} className="mt-0.5 shrink-0 text-muted" />
          <span className="min-w-0 flex-1">{msg}</span>
          <button type="button" onClick={() => setMsg('')} aria-label="Dismiss" className="-m-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-fg">
            <Icon name="x" size={14} />
          </button>
        </span>
      )}
    </span>
  );
}
