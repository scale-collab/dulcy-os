// Google Chat with Alex's own Google account (Alex 2026-12-02: The Marketing Cartel talks to us in Google Chat, space
// "Dulcy Outbound", and agents should post there like a client Slack channel). Read: googlechat_read (every agent, the
// owner's chats). Post: only from an approved Run Change card (system "googlechat"), as Alex. Uses the Gmail
// connection's token: the Chat scopes are added to it, so Alex reconnects Google once in HQ.
import type { Db } from '../db/pool.js';
import { accessToken, type GCfg } from './gmail.js';

const CHAT_API = 'https://chat.googleapis.com/v1';
/** Clients that talk to us in Google Chat, and their space's name (clients/the-marketing-cartel.md). */
export const GOOGLE_CHAT_SPACES: Record<string, string> = { 'marketing cartel': 'Dulcy Outbound' };

let chatFetch: typeof fetch | undefined;
export function _setGoogleChatFetch(f: typeof fetch | undefined): void { chatFetch = f; }

async function call(db: Db, cfg: GCfg, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const res = await (chatFetch ?? fetch)(`${CHAT_API}${path}`, {
    method, headers: { authorization: `Bearer ${await accessToken(db, cfg)}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 403 || res.status === 401) throw new Error('Google Chat refused: reconnect Google in HQ (Notifications & settings → Connect Gmail) so the Chat permission is added, and check the Google Chat API is turned on for HQ\'s Google project');
  if (!res.ok) throw new Error(`Google Chat ${path.split('?')[0]}: HTTP ${res.status}`);
  return res.json();
}

/** "Dulcy Outbound", "Marketing Cartel" or "spaces/AAA…" → the space. */
export async function findSpace(db: Db, cfg: GCfg, want: string): Promise<{ name: string; displayName: string }> {
  const w = want.trim();
  if (/^spaces\/[\w-]+$/.test(w)) return { name: w, displayName: w };
  const mapped = Object.entries(GOOGLE_CHAT_SPACES).find(([k]) => w.toLowerCase().includes(k))?.[1] ?? w;
  const spaces: { name: string; displayName: string }[] = [];
  let token = '';
  for (let i = 0; i < 10; i++) {
    const r = await call(db, cfg, 'GET', `/spaces?pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
    for (const s of r.spaces ?? []) spaces.push({ name: String(s.name), displayName: String(s.displayName ?? '') });
    token = String(r.nextPageToken ?? ''); if (!token) break;
  }
  const hit = spaces.find((s) => s.displayName.toLowerCase() === mapped.toLowerCase()) ?? spaces.find((s) => s.displayName.toLowerCase().includes(mapped.toLowerCase()));
  if (!hit) throw new Error(`no Google Chat space called "${mapped}" in Alex's account (spaces: ${spaces.map((s) => s.displayName).filter(Boolean).slice(0, 20).join(', ') || 'none'})`);
  return hit;
}

export async function googleChatRead(db: Db, cfg: GCfg, input: { space?: unknown; client?: unknown; days?: unknown; limit?: unknown }) {
  const sp = await findSpace(db, cfg, String(input.space ?? input.client ?? ''));
  const days = Math.min(365, Math.max(1, Math.trunc(Number(input.days) || 14)));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const limit = Math.min(1000, Math.max(1, Math.trunc(Number(input.limit) || 200)));
  const out: { when: string; who: string; text: string; thread?: string }[] = [];
  let token = '';
  while (out.length < limit) {
    const r = await call(db, cfg, 'GET', `/${sp.name}/messages?pageSize=100&orderBy=${encodeURIComponent('createTime desc')}&filter=${encodeURIComponent(`createTime > "${since}"`)}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
    for (const m of r.messages ?? []) out.push({ when: String(m.createTime ?? ''), who: String(m.sender?.displayName ?? m.sender?.name ?? ''), text: String(m.text ?? m.formattedText ?? '').slice(0, 1500), ...(m.thread?.name ? { thread: String(m.thread.name) } : {}) });
    token = String(r.nextPageToken ?? ''); if (!token) break;
  }
  return { source: `Google Chat (${sp.displayName})`, note: `${Math.min(out.length, limit)} message(s) in ${days} days`, data: { space: sp.displayName, messages: out.slice(0, limit).reverse() } };
}

/** Post one message as Alex (only from an approved Run Change card). */
export async function googleChatPost(db: Db, cfg: GCfg, space: string, text: string, thread?: string): Promise<{ id: string; space: string }> {
  const sp = await findSpace(db, cfg, space);
  const body: Record<string, unknown> = { text };
  if (thread) body.thread = { name: thread };
  const r = await call(db, cfg, 'POST', `/${sp.name}/messages${thread ? '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' : ''}`, body);
  return { id: String(r.name ?? ''), space: sp.displayName };
}

export const GOOGLE_CHAT_READ_TOOL = {
  name: 'googlechat_read',
  description: "Read Google Chat (read-only, Alex's account): a space by name, or a client that talks to us in Google Chat (The Marketing Cartel → \"Dulcy Outbound\"), up to 365 days back. To post there, use propose_change with a googlechat step (it posts as Alex on his ✅).",
  input_schema: { type: 'object', properties: { client: { type: 'string' }, space: { type: 'string' }, days: { type: 'integer', minimum: 1, maximum: 365 }, limit: { type: 'integer', minimum: 1, maximum: 1000 } }, additionalProperties: false },
} as const;
