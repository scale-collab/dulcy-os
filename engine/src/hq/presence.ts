// Chat presence (Alex 2026-11-28: "I don't need notifications of the chat while I'm on the call or have
// the chat open. It should only come if I don't have it open.").
//   • Each open HQ tab reports what chat it shows: POST /hq/api/presence {tab, visible, views:[{agent,
//     conversationId, voice}]}, at once when that changes (page opened or left, tab shown or hidden, call
//     started or ended) and every 20 s while it matters. Same session and same-site Origin as every HQ write.
//   • Kept in memory only, per person and per tab, for 45 s (a tab that stops reporting is forgotten).
//   • Before an agent's chat answer is pushed (push.ts notifyChatReply), watchingChat() asks: is this person
//     looking at that same conversation in a visible tab, or in a voice call with that agent (any tab, shown
//     or not)? Then no push. Every other push (decisions, asks, tasks, step updates, urgent, good news) is
//     unaffected. Owner and members alike, each for themselves.
//   • Every visible HQ tab reports too, with or without a chat (2026-11-30): inHq() says the person is in HQ, so an
//     agent's own message in chat (agentMessages.ts) is not pushed to the phone; the Chat badge shows it.
import { agentByName } from './agents.js';

export const PRESENCE_LIMITS = {
  /** A tab that has not reported for this long no longer counts (the page reports every 20 s). */
  ttlMs: 45_000,
  /** Tabs kept per person (the one that reported longest ago goes). */
  maxTabs: 8,
  /** Views one tab may report (a chat page plus a call on top is two). */
  maxViews: 4,
} as const;

export interface ChatView { agent: string; conversationId: number | null; voice: boolean }
interface TabPresence { visible: boolean; views: ChatView[]; at: number }

const byUser = new Map<number, Map<string, TabPresence>>();
/** Tests: forget everything. */
export function _resetPresence(): void { byUser.clear(); }

const TAB = /^[A-Za-z0-9_-]{8,64}$/;

/** A page's report → what is kept, or the error text. Pure. */
export function parsePresence(body: any): { tab: string; visible: boolean; views: ChatView[] } | string {
  const tab = String(body?.tab ?? '');
  if (!TAB.test(tab)) return 'tab: 8 to 64 letters, digits, - or _';
  if (typeof body?.visible !== 'boolean') return 'visible: true or false';
  const raw = body?.views ?? [];
  if (!Array.isArray(raw) || raw.length > PRESENCE_LIMITS.maxViews) return `views: a list of at most ${PRESENCE_LIMITS.maxViews}`;
  const views: ChatView[] = [];
  for (const v of raw) {
    const a = agentByName(String(v?.agent ?? ''));
    if (!a) return 'views: unknown agent';
    const c = v?.conversationId;
    if (c !== null && c !== undefined && !(Number.isInteger(c) && c > 0 && c < 1e15)) return 'views: conversationId is a chat id or null';
    views.push({ agent: a, conversationId: c ?? null, voice: v?.voice === true });
  }
  return { tab, visible: body.visible, views };
}

const sweep = (tabs: Map<string, TabPresence>, now: number) => {
  for (const [k, t] of tabs) if (now - t.at > PRESENCE_LIMITS.ttlMs) tabs.delete(k);
};

/**
 * Keep one tab's report. A hidden tab with nothing to report (no chat, no call) is dropped. A visible tab is kept
 * with no views too (Alex 2026-11-30: no agent-message push while he is in HQ; inHq() asks). Returns the error text, or null.
 */
export function reportPresence(userId: number, body: unknown, now = Date.now()): string | null {
  const p = parsePresence(body);
  if (typeof p === 'string') return p;
  let tabs = byUser.get(userId);
  if (!tabs) { tabs = new Map(); byUser.set(userId, tabs); }
  sweep(tabs, now);
  tabs.delete(p.tab);
  if (p.views.length || p.visible) {
    tabs.set(p.tab, { visible: p.visible, views: p.views, at: now });
    // Oldest report first in a Map (we delete before set): drop the oldest past the limit.
    while (tabs.size > PRESENCE_LIMITS.maxTabs) tabs.delete(tabs.keys().next().value as string);
  }
  if (!tabs.size) byUser.delete(userId);
  return null;
}

/**
 * Is this person in HQ right now: an HQ tab they are looking at (visible) reported in the last 45 s? (Agent messages
 * in chat are not pushed then: the Chat badge shows them. Alex 2026-11-30.)
 */
export function inHq(userId: number, now = Date.now()): boolean {
  const tabs = byUser.get(userId);
  if (!tabs) return false;
  for (const t of tabs.values()) if (t.visible && now - t.at <= PRESENCE_LIMITS.ttlMs) return true;
  return false;
}

/**
 * Is this person on this chat right now? True when, in a report from the last 45 s:
 *   • a voice call with this agent is on (shown or not: a call keeps going in a background tab), or
 *   • a visible tab shows this conversation, or shows a new chat with this agent and the answer started a
 *     new chat (newChat: the question was asked without a chat id).
 * A different agent, a different conversation of the same agent, a hidden tab or an old report: false.
 */
export function watchingChat(userId: number, agent: string, conversationId: number, opts: { newChat?: boolean } = {}, now = Date.now()): boolean {
  const tabs = byUser.get(userId);
  if (!tabs) return false;
  const a = String(agent).toLowerCase();
  for (const t of tabs.values()) {
    if (now - t.at > PRESENCE_LIMITS.ttlMs) continue;
    for (const v of t.views) {
      if (v.agent.toLowerCase() !== a) continue;
      if (v.voice) return true;
      if (!t.visible) continue;
      if (v.conversationId === conversationId) return true;
      if (v.conversationId === null && opts.newChat === true) return true;
    }
  }
  return false;
}
