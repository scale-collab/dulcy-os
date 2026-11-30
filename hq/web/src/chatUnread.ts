// Unread agent messages (Alex 2026-11-30: "Agents messaging me in chat, not only through Decisions"). An agent's own
// message in chat is unread until you open that chat. The counts live in the badge store: "chat" (the Chat tab) and
// "chat:<Agent>" (each agent in Chat). Read from GET /hq/api/chat/unread on start, on a "chat" live event and after
// a chat is opened.
import { api, type ChatUnread } from './api';
import { setCount } from './ui';

const AGENTS = ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'];

/** The unread counts into the badge store. */
export function setChatUnread(u: ChatUnread): void {
  setCount('chat', u.total);
  for (const a of AGENTS) setCount(`chat:${a}`, u.byAgent[a] ?? 0);
}

/** Read the counts again (never throws). */
export function refreshChatUnread(): Promise<void> {
  return api<ChatUnread>('/chat/unread').then(setChatUnread).catch(() => undefined);
}
