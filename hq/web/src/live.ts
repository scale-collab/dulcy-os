// Live updates (Alex 2026-11-28: "as soon as something finishes it should write back automatically").
// One Server-Sent Events stream per tab (GET /hq/api/events, the same session cookie). The server sends
// only "this changed": a topic and at most a record id. A page that shows that topic reloads its data
// (quietly, after a short pause so a burst is one reload). Hidden tabs reload when they are shown again.
// The stream reconnects by itself (backoff up to 60 s); after a reconnect every page reloads once, in case
// it missed something. While the stream is down, pages fall back to a slow 60-second look.
import { useEffect, useRef, useSyncExternalStore } from 'react';

export type LiveTopic = 'leadlist' | 'campaign' | 'decisions' | 'inbox' | 'today' | 'needs' | 'team' | 'deliverability' | 'clients' | 'content' | 'sales' | 'finance' | 'chat';
export interface LiveChange { topic: LiveTopic; id?: string }
type Listener = (c: LiveChange | 'resync') => void;

const listeners = new Set<Listener>();
const upSubs = new Set<() => void>();
let es: EventSource | null = null;
let up = false;
let opened = false;
let wanted = false;
let viewMember = false;
let retryMs = 1_000;
let retryT: number | undefined;

function setUp(v: boolean) { if (up === v) return; up = v; upSubs.forEach((f) => f()); }
function emit(c: LiveChange | 'resync') { listeners.forEach((f) => { try { f(c); } catch { /* one page never stops the others */ } }); }

function connect() {
  if (!wanted || es || typeof EventSource === 'undefined') return;
  const s = new EventSource(`/hq/api/events${viewMember ? '?view=member' : ''}`, { withCredentials: true });
  es = s;
  s.addEventListener('ready', () => {
    retryMs = 1_000;
    setUp(true);
    // Reconnected (the server ends a stream every 30 minutes; a phone wakes up): reload once, something may have changed.
    if (opened) emit('resync');
    opened = true;
  });
  s.addEventListener('change', (ev) => {
    try {
      const d = JSON.parse((ev as MessageEvent).data);
      if (d && typeof d.topic === 'string') emit({ topic: d.topic, ...(typeof d.id === 'string' ? { id: d.id } : {}) });
    } catch { /* not ours */ }
  });
  s.onerror = () => {
    setUp(false);
    // The browser retries a dropped stream by itself; a refused one (signed out, 429) is closed: try again later.
    if (s.readyState === EventSource.CLOSED) {
      s.close(); if (es === s) es = null;
      window.clearTimeout(retryT);
      retryT = window.setTimeout(connect, retryMs);
      retryMs = Math.min(60_000, retryMs * 2);
    }
  };
}

/** Open the stream for this tab (staff only). Returns the stop. */
export function startLive(asMember: boolean): () => void {
  wanted = true; viewMember = asMember;
  connect();
  const onVis = () => { if (document.visibilityState === 'visible' && !es) { retryMs = 1_000; window.clearTimeout(retryT); connect(); } };
  document.addEventListener('visibilitychange', onVis);
  return () => {
    wanted = false; document.removeEventListener('visibilitychange', onVis);
    window.clearTimeout(retryT); es?.close(); es = null; opened = false; setUp(false);
  };
}

/** Listen to every change (badges). Returns the unsubscribe. */
export function onLive(fn: Listener): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }

/** true while the stream is open (pages then poll only slowly). */
export function useLiveUp(): boolean {
  return useSyncExternalStore((f) => { upSubs.add(f); return () => { upSubs.delete(f); }; }, () => up);
}

export interface LiveOpts {
  /** Only this record's events (events without an id always count). */
  id?: string;
  /** Topics the id applies to (default: all of them). Others reload on any record. */
  idTopics?: LiveTopic[];
  /** Pause before the reload, so a burst is one reload (default 800 ms). */
  delayMs?: number;
  /** false = do nothing (a page mid-edit, a deck being decided). */
  enabled?: boolean;
  /** While the stream is down, reload every this many ms (default 60 s; 0 = the page polls by itself). */
  fallbackMs?: number;
}

/** Reload this page's data when one of these topics changes. `reload` must be quiet (no skeleton). */
export function useLive(topics: LiveTopic[], reload: () => void, opts: LiveOpts = {}): void {
  const isUp = useLiveUp();
  const ref = useRef(reload); ref.current = reload;
  const o = useRef(opts); o.current = opts;
  const key = topics.join(',');
  const enabled = opts.enabled !== false;
  useEffect(() => {
    if (!enabled) return;
    const want = new Set(key.split(',') as LiveTopic[]);
    let t: number | undefined;
    let dirty = false;
    const fire = () => { t = undefined; if (document.visibilityState !== 'visible') { dirty = true; return; } dirty = false; ref.current(); };
    const off = onLive((c) => {
      if (c !== 'resync') {
        if (!want.has(c.topic)) return;
        const { id, idTopics } = o.current;
        if (id && c.id && c.id !== id && (!idTopics || idTopics.includes(c.topic))) return;
      }
      if (t === undefined) t = window.setTimeout(fire, o.current.delayMs ?? 800);
    });
    const onVis = () => { if (document.visibilityState === 'visible' && dirty) fire(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { off(); window.clearTimeout(t); document.removeEventListener('visibilitychange', onVis); };
  }, [key, enabled]);
  // The slow fallback while the stream is down.
  const fallback = opts.fallbackMs ?? 60_000;
  useEffect(() => {
    if (!enabled || isUp || !fallback) return;
    const h = window.setInterval(() => { if (document.visibilityState === 'visible') ref.current(); }, fallback);
    return () => window.clearInterval(h);
  }, [enabled, isUp, fallback]);
}
