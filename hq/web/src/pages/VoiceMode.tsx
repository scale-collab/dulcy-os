// Voice mode (Alex, 2026-11-28: "call and talk to the agents, like how GPT does it"). A big Talk
// button opens a full-screen voice screen for one agent: an orb that shows listening / thinking /
// speaking, the live transcript, and End. It talks into the SAME chat as HQ Chat (what you say is a
// normal message there; the answers stay in the chat). Hands-free: it hears when you stop talking,
// and talking while the agent speaks interrupts it. Same as typed chat: voice never approves
// a decision or sends anything.
// Speaker / Phone (round 7, 2026-11-28): Alex picks loudspeaker or earpiece (held to the ear like a call).
// Remembered on this device; how it works and why these values: voiceSession.ts, "Where the sound plays".
// After Alex's first iPhone test (2026-11-28): one mic and one audio setting per call (voiceSession.ts);
// the page under the call screen is put back exactly as it was on close (holdPage below).
// The first Call Ada tap on a phone closed at once (Alex, iPhone 2026-11-29: "the first time it just
// closes out instantly, and then I have to click Call again"). Cause: the call screen lived inside the
// button, and on a first visit Today's data was still loading: when it arrived, Today swapped its
// loading layout for the full one, React re-made the page header (and the button in it), and the call
// went with it. Second tap: Today was loaded, nothing was re-made. Fix: a call no longer belongs to the
// button that started it. openCall() hands it to the one <VoiceHost/> in App (outside the pages), so
// nothing the page does (loading, re-render, moving to another page) ends a call; only End / Close /
// Escape do. Today also keeps its header in the same place while loading. Check: hq/web/scripts/
// voice-call-check.mjs (iPhone 13, slow Today, the microphone prompt up for 1.5 s, then allowed or denied).
// The greeting (2026-11-29): the agent greets first ("Good afternoon, Alexander. What can I do for you?"),
// see voiceSession.ts and engine/src/hq/voiceGreeting.ts; prepareGreeting() makes its sound ahead.
import { scrollEl, scrollToY, scrollY, viewH } from '../scroller';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { api, viewingAsMember } from '../api';
import { useChatPresence } from '../presence';
import { AGENT_COLOR, Avatar, cx, Icon } from '../ui';
import { applyAudioRoute, audioRouteSupported, saveAudioRoute, savedAudioRoute, unlockAudio, voiceSupported, VoiceSession, type AudioRoute, type VoiceStatus } from './voiceSession';

interface Status { on: boolean; reason: string; maxSeconds: number; turnsPerHour: number }
interface Line { who: 'you' | 'agent'; text: string; key: number }

const LABEL: Record<VoiceStatus, string> = {
  starting: 'Starting…', listening: 'Listening', hearing: 'Listening', thinking: 'Thinking…', speaking: 'Speaking', stopped: 'Ended',
};

/**
 * The Talk / Call tap: close the keyboard first, then set the call's audio and unlock sound (in the tap).
 * Keyboard first (layout bug, Alex's iPhone 2026-11-28: after hanging up, Chat's message box and the bottom
 * bar sat in the middle of the screen with an empty band below): tapping Talk with the keyboard up left
 * the message box focused, so the keyboard went away only while the call screen locked the page; iPhone
 * then kept the page sized and shifted for a keyboard that was gone.
 */
function startCall(): AudioContext | null {
  const el = document.activeElement as HTMLElement | null;
  if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) el.blur();
  return unlockAudio(savedAudioRoute());
}

/**
 * Lock the page under the call screen, and on close put it back: the body's own overflow value, the scroll
 * position, and a nudge that makes iPhone re-measure the screen (its visual viewport can stay shifted
 * after the keyboard or the call; window.innerHeight / 100dvh then stay too short until the next scroll).
 */
function holdPage(): () => void {
  const body = document.body.style;
  const prev = body.overflow; const y = scrollY();
  body.overflow = 'hidden';
  return () => {
    body.overflow = prev;
    // A 1 px nudge and back: a real scroll, so iPhone re-measures (the phone scrolls #scroller, a computer the window).
    const settle = (want: number) => {
      const el = scrollEl();
      const to = Math.min(want, Math.max(0, el.scrollHeight - viewH()));
      scrollToY(to > 0 ? to - 1 : to + 1); scrollToY(to);
    };
    settle(y); // where the page was
    // Again after iPhone's own keyboard / toolbar animation, where the page is then (Chat may have
    // scrolled to the new answers meanwhile).
    requestAnimationFrame(() => settle(scrollY()));
    window.setTimeout(() => settle(scrollY()), 350);
  };
}

// ---------- the one call (see the top of this file) ----------
interface Call { key: number; agent: string; threadId: number | null; latest?: boolean; ctx: AudioContext | null; onClosed?: (threadId: number | null) => void }
let call: Call | null = null;
let callKey = 0;
const callSubs = new Set<() => void>();
const setCall = (c: Call | null) => { call = c; for (const f of callSubs) f(); };
const subscribeCall = (f: () => void) => { callSubs.add(f); return () => { callSubs.delete(f); }; };

/** Start a call (from a tap: `ctx` is startCall()'s). One call at a time: a second tap while one is open does nothing. */
export function openCall(c: Omit<Call, 'key'>) {
  if (call) { void c.ctx?.close().catch(() => undefined); return; }
  setCall({ ...c, key: ++callKey });
}

/** The call screen, mounted once in App outside the pages: a call lives until End / Close / Escape. */
export function VoiceHost() {
  const c = useSyncExternalStore(subscribeCall, () => call, () => null);
  if (!c) return null;
  const close = (id: number | null) => {
    void c.ctx?.close().catch(() => undefined);
    if (call === c) setCall(null);
    c.onClosed?.(id);
    prepared.delete(c.agent); prepareGreeting(c.agent); // that greeting was said: make the next call's ahead
  };
  return createPortal(<VoiceMode key={c.key} agent={c.agent} threadId={c.threadId} latest={c.latest} ctx={c.ctx} onClose={close} />, document.body);
}

const prepared = new Map<string, number>();
/**
 * Make the next greeting's sound ahead (a Talk / Call button showed), so a call starts speaking from
 * memory. At most once per agent per 10 minutes per tab; never while viewing as a member (read only).
 */
export function prepareGreeting(agent: string) {
  if (viewingAsMember()) return;
  const now = Date.now();
  if ((prepared.get(agent) ?? 0) > now - 10 * 60_000) return;
  prepared.set(agent, now);
  void api('/voice/greet', { body: { agent, prepare: true } }).catch(() => undefined);
}

/** The Talk button. `onClosed` gets the chat the voice turns went into (to reload it). */
export function TalkButton({ agent, threadId, onClosed, size = 'md', className, disabled }: {
  agent: string; threadId: number | null; onClosed?: (threadId: number | null) => void; size?: 'md' | 'sm' | 'auto'; className?: string; disabled?: boolean;
}) {
  const closed = useRef(onClosed); closed.current = onClosed;
  useEffect(() => { if (!disabled) prepareGreeting(agent); }, [agent, disabled]); // voice off: the server says so, nothing is made
  // Inside the tap: keyboard down, audio set, sound unlocked. The call itself lives in VoiceHost.
  const open = () => openCall({ agent, threadId, ctx: startCall(), onClosed: (id) => closed.current?.(id) });
  return (
    <>
      <button type="button" onClick={open} disabled={disabled} aria-label={`Talk to ${agent}`} title={`Talk to ${agent} by voice`}
        className={cx('inline-flex shrink-0 items-center justify-center gap-2 rounded-xl font-semibold text-white shadow-card transition active:scale-95 disabled:opacity-40',
          size === 'md' ? 'h-11 px-4 text-sm' : size === 'auto' ? 'h-11 w-11 text-sm sm:w-auto sm:px-4' : 'h-11 w-11 sm:w-auto sm:px-3 text-xs', className)}
        style={{ background: AGENT_COLOR[agent] ?? 'var(--accent)' }}>
        <Icon name="waves" size={size === 'sm' ? 16 : 17} strokeWidth={2.2} />
        <span className={size === 'md' ? '' : 'hidden sm:inline'}>Talk</span>
      </button>
    </>
  );
}

/**
 * Today's "Call Ada" (round 6, 2026-11-28): a light-green phone button that starts a voice talk with
 * Ada straight away (the same as Chat → Ada → Talk, in her latest chat or a new one). When voice is
 * off on the server it says so (and how to switch it on) instead of opening a dead call screen.
 */
export function CallButton({ agent = 'Ada', className }: { agent?: string; className?: string }) {
  const [off, setOff] = useState('');
  const [note, setNote] = useState(false);
  // Ada's latest chat, so the call carries on there (the same chat Chat → Ada opens). Not known yet
  // (a first visit): the server finds it (latest).
  const thread = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api<Status>('/voice/status').then((st) => { if (!live) return; setOff(st.on ? '' : st.reason); if (st.on) prepareGreeting(agent); }).catch(() => undefined);
    api<{ threadId: number | null }>(`/chat/latest?agent=${encodeURIComponent(agent)}`).then((r) => { if (live) thread.current = r.threadId ?? null; }).catch(() => undefined);
    return () => { live = false; };
  }, [agent]);
  const call = () => {
    if (off) { setNote((v) => !v); return; }
    // Inside the tap: keyboard down, audio set, sound unlocked. The call itself lives in VoiceHost.
    openCall({ agent, threadId: thread.current ?? null, latest: thread.current === undefined, ctx: startCall(), onClosed: (id) => { if (id) thread.current = id; } });
  };
  return (
    <span className="relative inline-flex">
      <button type="button" onClick={call} aria-label={`Call ${agent} (voice)`} title={off ? 'Voice is off on the server' : `Talk to ${agent} by voice`} aria-expanded={off ? note : undefined}
        className={cx('inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-good/25 bg-good-soft px-4 text-[15px] font-semibold text-good transition duration-150 hover:brightness-95 active:scale-[0.98]', className)}>
        <Icon name="phone" size={17} strokeWidth={2.1} />Call {agent}
      </button>
      {note && off && (
        <div role="status" className="absolute right-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-3 text-sm text-fg-2 shadow-pop anim-fade">
          <div className="mb-1 font-semibold text-fg">Voice is off</div>{off}
          <button type="button" onClick={() => setNote(false)} className="mt-2 block min-h-9 text-sm font-semibold text-accent-ink">OK</button>
        </div>
      )}
    </span>
  );
}

export default function VoiceMode({ agent, threadId, latest, ctx, onClose }: { agent: string; threadId: number | null; latest?: boolean; ctx: AudioContext | null; onClose: (threadId: number | null) => void }) {
  const [status, setStatus] = useState<VoiceStatus>('starting');
  const [off, setOff] = useState<string>('');
  const [problem, setProblem] = useState<{ text: string; fatal: boolean } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [muted, setMuted] = useState(false);
  const session = useRef<VoiceSession | null>(null);
  const orb = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const key = useRef(0);
  const writing = useRef<number | null>(null); // the agent line being written (streamed answer)
  const endBtn = useRef<HTMLButtonElement>(null);
  const mutedRef = useRef(false);
  const [route, setRouteState] = useState<AudioRoute>(savedAudioRoute);
  const routeRef = useRef(route);
  const [headphones, setHeadphones] = useState(false);
  const routeOk = audioRouteSupported();
  // Phones and tablets only: on a computer there is no earpiece, so the toggle is not shown.
  const [touch] = useState(() => { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } });
  /** Speaker / Phone (round 7): applied at once, mid-call too; the mic and the call keep going. */
  const pickRoute = (r: AudioRoute) => { if (!routeOk) return; routeRef.current = r; setRouteState(r); saveAudioRoute(r); session.current?.setRoute(r); };
  /** Mute (round 6): the mic is off, nothing is heard or sent; the agent can still finish speaking. */
  const toggleMute = () => { const on = !mutedRef.current; mutedRef.current = on; setMuted(on); session.current?.setMuted(on); };
  const color = AGENT_COLOR[agent] ?? '#4f46e5';
  // On a call with this agent: its answers are not pushed to the phone (presence.ts). Ends with the call.
  const [convId, setConvId] = useState<number | null>(threadId); // the call's chat (the greeting may start it)
  useChatPresence(off || problem?.fatal ? null : { agent, conversationId: convId, voice: true });

  useEffect(() => {
    let live = true;
    const release = holdPage();
    endBtn.current?.focus();
    (async () => {
      if (!voiceSupported() || !ctx) { setOff('This browser cannot record. Use Safari on iPhone or Chrome, Edge or Safari on a computer.'); return; }
      let st: Status;
      try { st = await api<Status>('/voice/status'); } catch (e) { if (live) setOff((e as Error).message); return; }
      if (!live) return;
      if (!st.on) { setOff(st.reason); return; }
      const s = new VoiceSession(ctx, { agent, threadId, latest, maxSeconds: st.maxSeconds, route: routeRef.current }, {
        status: (x) => { if (live) { setStatus(x); if (x === 'hearing') setProblem((p) => (p?.fatal ? p : null)); } },
        level: (v) => {
          // Straight to the DOM (20 times a second): no re-render.
          const k = 1 + v * 0.35;
          if (orb.current) orb.current.style.setProperty('--lvl', String(k));
          if (ring.current) ring.current.style.opacity = String(Math.min(0.6, v * 1.2));
        },
        heard: (text) => { if (live) { writing.current = null; setLines((ls) => [...ls, { who: 'you' as const, text, key: ++key.current }].slice(-12)); } },
        // The answer appears as it is written (streamed turns), then is replaced by the final spoken text.
        streaming: (text) => {
          if (!live) return;
          if (writing.current === null) { const k = ++key.current; writing.current = k; setLines((ls) => [...ls, { who: 'agent' as const, text, key: k }].slice(-12)); }
          else { const k = writing.current; setLines((ls) => ls.map((l) => (l.key === k ? { ...l, text } : l))); }
        },
        // The agent greets first: its line opens the transcript (it is saved in the chat as its message).
        greeting: (text, id) => { if (live) { if (id) setConvId(id); setLines((ls) => [...ls, { who: 'agent' as const, text, key: ++key.current }].slice(-12)); } },
        answer: (text, id) => {
          if (!live) return;
          if (id) setConvId(id);
          const k = writing.current; writing.current = null;
          setLines((ls) => (k !== null && ls.some((l) => l.key === k) ? ls.map((l) => (l.key === k ? { ...l, text } : l)) : [...ls, { who: 'agent' as const, text, key: ++key.current }].slice(-12)));
        },
        problem: (text, fatal) => { if (live) setProblem((p) => (text ? { text, fatal } : p?.fatal ? p : null)); },
        headphones: (on) => { if (live) setHeadphones(on); },
      });
      session.current = s;
      if (mutedRef.current) s.setMuted(true);
      await s.start();
    })();
    return () => {
      live = false; session.current?.end();
      applyAudioRoute('speaker'); // also when no call started (voice off, no mic): the tap set the audio
      release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight; }, [lines]);

  const end = () => { const id = session.current?.threadId ?? threadId; session.current?.end(); onClose(id); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') end();
      else if ((e.key === 'm' || e.key === 'M') && !e.metaKey && !e.ctrlKey && !e.altKey) toggleMute();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown: VoiceStatus = off || problem?.fatal ? 'stopped' : status;
  const live = !off && !problem?.fatal && shown !== 'stopped';
  const hint = off ? '' : problem?.fatal ? '' : muted && live ? (shown === 'speaking' ? `Your mic is off. ${agent} keeps talking; unmute to answer.` : shown === 'thinking' ? `${agent} is looking it up. Your mic is off.` : 'Your mic is off: nothing is heard or sent. Tap Unmute to talk.')
    : shown === 'speaking' ? 'Talk to interrupt' : shown === 'thinking' ? `${agent} is looking it up` : shown === 'listening' || shown === 'hearing' ? 'Go ahead, I stop when you pause' : '';

  return (
    <div role="dialog" aria-modal="true" aria-label={`Voice with ${agent}`} onPointerDown={() => session.current?.wake()} className="fixed inset-0 z-[70] flex flex-col bg-bg anim-fade"
      style={{ backgroundImage: `radial-gradient(120% 70% at 50% 38%, ${color}26 0%, transparent 62%)` }}>
      {/* Top: who, and close */}
      <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)] sm:px-6">
        <Avatar name={agent} size="sm" round />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-fg">{agent}</div>
          <div className="truncate text-xs text-muted">Voice · same chat as HQ Chat</div>
        </div>
        <button type="button" onClick={end} aria-label="Close voice" className="grid h-11 w-11 place-items-center rounded-full text-fg-2 transition hover:bg-hover"><Icon name="x" size={20} /></button>
      </div>

      {/* The orb */}
      <div className="flex flex-1 flex-col items-center justify-center px-6">
        <div className={cx('relative grid place-items-center', shown === 'listening' || shown === 'hearing' ? 'orb-listening' : '', shown === 'thinking' && 'orb-thinking')}>
          {(shown === 'listening' || shown === 'hearing' || shown === 'speaking') && <div aria-hidden="true" className="orb-ring absolute inset-0 rounded-full" style={{ border: `2px solid ${color}` }} />}
          <div ref={ring} aria-hidden="true" className="absolute -inset-6 rounded-full blur-2xl transition-opacity duration-150" style={{ background: color, opacity: 0 }} />
          <div ref={orb} aria-hidden="true"
            className={cx('relative h-40 w-40 overflow-hidden rounded-full shadow-pop transition-transform duration-100 ease-out sm:h-56 sm:w-56', shown === 'stopped' && 'opacity-40 grayscale')}
            style={{ transform: 'scale(var(--lvl, 1))', background: `radial-gradient(circle at 32% 28%, #ffffffcc 0%, ${color} 38%, ${color} 62%, #0b0b12 120%)` }}>
            <div className="orb-sheen absolute inset-0" style={{ background: `conic-gradient(from 0deg, transparent 0deg, #ffffff55 60deg, transparent 140deg, transparent 360deg)` }} />
          </div>
        </div>
        <div className="mt-8 text-center" aria-live="polite">
          <div className="text-lg font-semibold tracking-tight text-fg">{off ? 'Voice is off' : problem?.fatal ? 'Voice stopped' : muted && (shown === 'listening' || shown === 'hearing') ? 'Muted' : LABEL[shown]}</div>
          {hint && <div className="mt-1 text-sm text-muted">{hint}</div>}
          {(off || problem) && (
            <div className={cx('mx-auto mt-3 max-w-sm rounded-xl border px-3 py-2 text-sm', problem && !problem.fatal && !off ? 'border-line bg-surface text-fg-2' : 'border-bad-line bg-bad-soft text-bad')}>
              {off || problem?.text}
            </div>
          )}
        </div>
      </div>

      {/* Live transcript */}
      <div ref={list} className="no-scrollbar mx-auto max-h-[30dvh] w-full max-w-xl space-y-2 overflow-y-auto px-4 sm:px-6" aria-label="Transcript">
        {lines.map((l) => (
          <div key={l.key} className={cx('flex anim-fade', l.who === 'you' ? 'justify-end' : 'justify-start')}>
            <div className={cx('max-w-[85%] rounded-2xl px-3.5 py-2 text-[15px] leading-6', l.who === 'you' ? 'rounded-br-md bg-ink text-ink-fg' : 'rounded-bl-md border border-line bg-surface text-fg')}>{l.text}</div>
          </div>
        ))}
        {!lines.length && !off && <div className="pb-2 text-center text-sm text-muted">Ask {agent} anything. It answers in a sentence or two and the conversation is saved in Chat. Anything to approve stays a card in Decisions.</div>}
      </div>

      {/* Speaker / Phone (round 7): one pill, two big halves, above Mute and End (phones and tablets). */}
      {live && touch && (
        <div className="flex flex-col items-center gap-1.5 px-4 pt-5">
          <div role="radiogroup" aria-label="Where the sound plays"
            className={cx('inline-flex rounded-full border-2 border-line-strong bg-surface p-1 shadow-pop', !routeOk && 'opacity-50')}>
            {([['speaker', 'Speaker', 'speaker', 'Loudspeaker'], ['phone', 'Phone', 'phone', 'Earpiece: hold the phone to your ear']] as const).map(([r, label, icon, title]) => (
              <button key={r} type="button" role="radio" aria-checked={routeOk && route === r} disabled={!routeOk} onClick={() => pickRoute(r)} title={title}
                className={cx('inline-flex h-14 min-w-[8.25rem] items-center justify-center gap-2 rounded-full px-5 text-base font-semibold transition active:scale-95 disabled:active:scale-100',
                  routeOk && route === r ? 'bg-ink text-ink-fg' : 'text-fg-2 hover:bg-hover disabled:hover:bg-transparent')}>
                <Icon name={icon} size={20} strokeWidth={2.2} />{label}
              </button>
            ))}
          </div>
          <div className="flex min-h-5 items-center gap-1.5 text-center text-xs text-muted" aria-live="polite">
            {!routeOk ? 'Your browser decides where sound plays'
              : headphones ? <><Icon name="headphones" size={14} />Headphones in use: sound plays there</>
              : route === 'phone' ? 'Hold the phone to your ear' : 'Sound plays out loud'}
          </div>
        </div>
      )}

      {/* Mute and End (round 6): big round buttons, thumb-sized on a phone. */}
      <div className={cx('flex items-center justify-center gap-4 px-4 pb-[calc(env(safe-area-inset-bottom)+1.25rem)]', live && touch ? 'pt-3' : 'pt-5')}>
        {live && (
          <button type="button" onClick={toggleMute} aria-pressed={muted} aria-label={muted ? 'Unmute your microphone' : 'Mute your microphone'}
            title={muted ? 'Unmute (M)' : 'Mute: nothing around you is picked up (M)'}
            className={cx('inline-flex h-16 min-w-[8.5rem] items-center justify-center gap-2 rounded-full px-6 text-base font-semibold shadow-pop transition active:scale-95',
              muted ? 'bg-ink text-ink-fg ring-4 ring-warn/50' : 'border-2 border-line-strong bg-surface text-fg hover:bg-hover')}>
            <Icon name={muted ? 'micOff' : 'mic'} size={20} strokeWidth={2.2} />{muted ? 'Unmute' : 'Mute'}
          </button>
        )}
        <button ref={endBtn} type="button" onClick={end} className="inline-flex h-16 min-w-[8.5rem] items-center justify-center gap-2 rounded-full px-8 text-base font-semibold text-white shadow-pop transition hover:brightness-110 active:scale-95" style={{ background: "#dc2626" }}>
          <Icon name="x" size={20} strokeWidth={2.4} />{off || problem?.fatal ? 'Close' : 'End'}
        </button>
      </div>
    </div>
  );
}
