// Chat presence (Alex 2026-11-28: "I don't need notifications of the chat while I'm on the call or have
// the chat open. It should only come if I don't have it open."). The chat screens say which conversation
// they show (useChatPresence): Chat, the chat box beside a page (Finances → Ledger) and a voice call.
// This tab reports them to the server (POST /hq/api/presence): at once when that changes, when the tab is
// shown or hidden, when the page is left, and every 20 s while it matters (a visible chat, or a call that
// keeps going in a background tab). The server forgets a tab after 45 s without a report, and does not
// push an agent's answer the person is looking at (or hearing on a call).
// In HQ (Alex 2026-11-30): every signed-in tab also reports while it is visible, with or without a chat (useHqPresence),
// so an agent's own chat message is not pushed to the phone while the person is in HQ (the Chat badge shows it).
// Nothing else is reported: which tab, visible or not, and the chats above.
import { useEffect } from 'react';

export interface ChatPresence { agent: string; conversationId: number | null; voice?: boolean }

const HEARTBEAT_MS = 20_000;
const views = new Map<number, ChatPresence>();
let seq = 0;
let tab = '';
let queued = false;
let beat: number | undefined;
let listening = false;
/** This tab is a signed-in HQ tab (useHqPresence): it reports while visible even with no chat open. */
let inApp = false;

function tabId(): string {
  if (tab) return tab;
  try { const b = new Uint8Array(12); crypto.getRandomValues(b); tab = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
  catch { tab = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`; }
  return tab;
}

const visibleNow = () => document.visibilityState === 'visible';
const list = () => [...views.values()].slice(-4).map((v) => ({ agent: v.agent, conversationId: v.conversationId, voice: v.voice === true }));
/** Worth a heartbeat: a visible HQ tab, a chat on a visible tab, or a call (it keeps going in a background tab). */
const matters = () => [...views.values()].some((v) => v.voice) || ((views.size > 0 || inApp) && visibleNow());

function post(visible: boolean, report: ReturnType<typeof list>) {
  try {
    void fetch('/hq/api/presence', {
      method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tab: tabId(), visible, views: report }),
    }).catch(() => undefined);
  } catch { /* offline: the server forgets this tab in 45 s */ }
}

function sendNow() {
  queued = false;
  post(visibleNow(), list());
  window.clearInterval(beat); beat = undefined;
  if (matters()) beat = window.setInterval(() => { if (matters()) post(visibleNow(), list()); else { window.clearInterval(beat); beat = undefined; } }, HEARTBEAT_MS);
}
/** One report for several changes in the same moment (a page swapping chats). */
function soon() { if (!queued) { queued = true; queueMicrotask(sendNow); } }

function listen() {
  if (listening) return;
  listening = true;
  document.addEventListener('visibilitychange', () => { if (views.size || inApp) sendNow(); });
  // Leaving the page (tab closed, reload, another site) ends this tab's chats and calls.
  window.addEventListener('pagehide', () => { if (views.size || inApp) post(false, []); });
}

/** While mounted (and not null): this tab shows this chat, or is on a call with this agent. */
export function useChatPresence(v: ChatPresence | null): void {
  const on = v !== null && !!v.agent;
  const agent = v?.agent ?? '', conversationId = v?.conversationId ?? null, voice = v?.voice === true;
  useEffect(() => {
    if (!on) return;
    listen();
    const id = ++seq;
    views.set(id, { agent, conversationId, voice });
    soon();
    return () => { views.delete(id); soon(); };
  }, [on, agent, conversationId, voice]);
}

/** App-wide, while signed in (staff): this tab says "I'm in HQ" while visible (2026-11-30). Off = it stops reporting. */
export function useHqPresence(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    listen();
    inApp = true;
    soon();
    return () => { inApp = false; if (!views.size) post(false, []); window.clearInterval(beat); beat = undefined; };
  }, [on]);
}
