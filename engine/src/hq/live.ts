// HQ live updates (Alex 2026-11-28: "as soon as something finishes it should write back automatically";
// pages should not need a manual refresh).
//   • GET /hq/api/events: one Server-Sent Events stream per open HQ tab. Same session as every HQ route
//     (sign-in required, clients refused before this runs); the session is checked again every minute
//     and the stream ends when it is gone. An event is a topic and at most an Airtable record id
//     ({"topic":"leadlist","id":"rec…"}): never data, never a key. Members never get the owner-only
//     topics (content, sales, finance) nor events from owner-only agents (Ledger, Sienna), and their
//     decision events carry no record id. Bursts are sent as one event per topic + id every 250 ms.
//   • The HQ caches are registered here once, so a change drops the cached copy at once (instant/live.ts).
//   • A successful HQ write tells the open pages of what it changed (topicsForPath).
import type http from 'node:http';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import { sessionUser } from './auth.js';
import { OWNER_TOPICS, publish, registerLiveCache, subscribeLive, type LiveEvent, type LiveTopic } from '../instant/live.js';
import { _resetCampaignsCache } from './campaigns.js';
import { _resetInboxCache } from './inbox.js';
import { invalidateToday } from './today.js';
import { _resetContentCache } from './content.js';
import { _resetClientsCache } from './clients.js';
import { _resetDelivCache } from './deliverability.js';
import { _resetSalesCache } from './sales.js';
import { _resetFinanceCache } from './finance.js';
import { invalidatePortalCache } from './portal.js';
import { _resetDecisionsCache } from './decisions.js';

// ---------- caches dropped on a change ----------
let registered = false;
/** Register HQ's caches with the live channel (once per process; createHqHandler calls it). */
export function registerHqCaches(): void {
  if (registered) return;
  registered = true;
  // Campaigns + lead lists + their Activity Log rows (60 s); the client portal shows the same campaigns.
  for (const t of ['campaign', 'leadlist'] as const) { registerLiveCache(t, _resetCampaignsCache); registerLiveCache(t, invalidatePortalCache); }
  registerLiveCache('inbox', _resetInboxCache);
  registerLiveCache('today', invalidateToday);
  // The pending decisions (15 s; Today, Clients, Deliverability).
  registerLiveCache('decisions', _resetDecisionsCache);
  registerLiveCache('content', _resetContentCache);
  registerLiveCache('clients', _resetClientsCache);
  registerLiveCache('deliverability', _resetDelivCache);
  registerLiveCache('sales', _resetSalesCache);
  registerLiveCache('finance', _resetFinanceCache);
}

// ---------- what an HQ write changed ----------
/** The topics an HQ write on this path changes (none for sign-in, push, chat, voice and users). */
export function topicsForPath(p: string): LiveTopic[] {
  const s = (pre: string) => p === pre || p.startsWith(`${pre}/`);
  if (s('/hq/api/decisions')) return ['decisions', 'needs', 'today', 'inbox'];
  if (s('/hq/api/inbox')) return ['inbox', 'decisions', 'needs', 'today'];
  if (s('/hq/api/campaigns')) return ['campaign', 'leadlist', 'needs', 'decisions'];
  if (s('/hq/api/content')) return ['content'];
  if (s('/hq/api/tasks') || s('/hq/api/needs') || s('/hq/api/asks') || s('/hq/api/fix-it') || s('/hq/api/agents') || s('/hq/api/agent-tasks')) return ['needs', 'team', 'today'];
  if (s('/hq/api/deliverability')) return ['deliverability'];
  if (s('/hq/api/clients')) return ['clients'];
  if (s('/hq/api/sales')) return ['sales'];
  if (s('/hq/api/finances')) return ['finance'];
  return [];
}

/** After a successful HQ write: drop the caches it touched and tell the open pages (the record id in the path, if any). */
export function publishWrite(p: string): void {
  const topics = topicsForPath(p);
  if (topics.length) publish(topics, { ids: [p.match(/rec[A-Za-z0-9]{14}/)?.[0]] });
}

// ---------- who gets what ----------
/** The event as this person may see it (null = not for them). */
export function eventFor(user: Pick<HqUser, 'role'>, e: LiveEvent): { topic: LiveTopic; id?: string } | null {
  if (user.role === 'owner') return e.id ? { topic: e.topic, id: e.id } : { topic: e.topic };
  if (user.role !== 'member') return null;
  if (e.ownerOnly || OWNER_TOPICS.has(e.topic)) return null;
  // A decision's id says nothing a member needs (their page reloads all the cards it may show).
  return e.id && e.topic !== 'decisions' ? { topic: e.topic, id: e.id } : { topic: e.topic };
}

// ---------- the stream ----------
export const LIVE_LIMITS = { perUser: 8, total: 300, flushMs: 250, pingMs: 25_000, recheckMs: 60_000, maxMs: 30 * 60_000 } as const;
const open = new Map<number, number>();
let total = 0;
export const openStreams = () => total;

/**
 * GET /hq/api/events. `user` is the signed-in person as HQ treats this request (a "view as member" owner is a
 * member). Answers 429 past the per-person / total limit. Ends itself after 30 minutes (the browser reconnects
 * and its pages reload, so nothing is missed), when the session ends, or when the person leaves.
 */
export function eventsRoute(db: Db, cfg: Config, req: http.IncomingMessage, res: http.ServerResponse, user: HqUser, headers: Record<string, string>, limits: Partial<typeof LIVE_LIMITS> = {}): void {
  const L = { ...LIVE_LIMITS, ...limits };
  const mine = open.get(user.id) ?? 0;
  if (mine >= L.perUser || total >= L.total) {
    res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '30', ...headers });
    res.end(JSON.stringify({ error: 'too many live connections; close a few HQ tabs' }));
    return;
  }
  open.set(user.id, mine + 1); total++;
  res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive' });
  res.write(`retry: 3000\n\nevent: ready\ndata: {}\n\n`);
  const role = user.role;
  const waiting = new Map<string, { topic: LiveTopic; id?: string }>();
  let flushT: NodeJS.Timeout | null = null;
  let closed = false;
  const write = (chunk: string) => { if (!closed && !res.writableEnded && !res.destroyed) res.write(chunk); };
  const flush = () => {
    flushT = null;
    for (const e of waiting.values()) write(`event: change\ndata: ${JSON.stringify(e)}\n\n`);
    waiting.clear();
  };
  const off = subscribeLive((e) => {
    const x = eventFor({ role }, e);
    if (!x) return;
    waiting.set(`${x.topic}|${x.id ?? ''}`, x);
    if (!flushT) flushT = setTimeout(flush, L.flushMs);
  });
  const ping = setInterval(() => write(`: ping\n\n`), L.pingMs);
  // The session can end (sign-out elsewhere, disabled, expired): look again every minute.
  const recheck = setInterval(() => {
    void sessionUser(db, cfg, req.headers.cookie).then((u) => { if (!u || u.id !== user.id || (u.role !== 'owner' && u.role !== role)) end(); }).catch(() => undefined);
  }, L.recheckMs);
  const maxT = setTimeout(() => end(), L.maxMs);
  function end() {
    if (closed) return;
    closed = true;
    off(); clearInterval(ping); clearInterval(recheck); clearTimeout(maxT); if (flushT) clearTimeout(flushT);
    const n = (open.get(user.id) ?? 1) - 1; if (n > 0) open.set(user.id, n); else open.delete(user.id); total = Math.max(0, total - 1);
    if (!res.writableEnded) res.end();
  }
  // The person left (tab closed, network gone) or the response ended.
  res.on('close', end);
}
