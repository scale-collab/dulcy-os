// "Something changed" (Alex 2026-11-28: "as soon as something finishes it should write back
// automatically. It shouldn't have to wait for something to check it."). One in-process channel:
//   • a job starts or ends (worker / afterJob), the Airtable bridge writes a result back, the Decisions
//     loop posts or closes a card, an HQ button is pressed;
//   • the HQ caches that hold that data are dropped at once (the next read is fresh), and
//   • every open HQ page that shows it is told (GET /hq/api/events, Server-Sent Events) and reloads.
// An event is only a topic and, at most, an Airtable record id: never data, never a key.
// Topics a member may not see (content, sales, finance) and events from owner-only agents (Ledger,
// Sienna) go to owners only (hq/live.ts filters per connection).
import { agentForJob, OWNER_ONLY } from '../hq/agents.js';

export const LIVE_TOPICS = ['leadlist', 'campaign', 'decisions', 'inbox', 'today', 'needs', 'team', 'deliverability', 'clients', 'content', 'sales', 'finance', 'chat'] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];
/** Topics only an owner gets (the pages are owner only: Content, Sales, Finances). */
export const OWNER_TOPICS: ReadonlySet<LiveTopic> = new Set<LiveTopic>(['content', 'sales', 'finance']);

export interface LiveEvent { topic: LiveTopic; id?: string; ownerOnly?: boolean }
type Listener = (e: LiveEvent) => void;
const listeners = new Set<Listener>();
const caches = new Map<LiveTopic, Set<() => void>>();

/** Listen to every event (the SSE route). Returns the unsubscribe. */
export function subscribeLive(fn: Listener): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
export const liveListeners = () => listeners.size;

/** Drop this cache whenever its topic changes (hq/live.ts registers HQ's caches once). */
export function registerLiveCache(topic: LiveTopic, reset: () => void): () => void {
  const s = caches.get(topic) ?? new Set(); s.add(reset); caches.set(topic, s);
  return () => { s.delete(reset); };
}

/** Only Airtable record ids travel with an event (anything else is dropped). */
const recId = (x: unknown) => (typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x) ? x : undefined);

/**
 * Something changed: drop the caches of these topics now, then tell the open pages. Never throws
 * (a write-back or a job must not fail because a page could not be told).
 * notifyOnly (HQ Today, 2026-11-29): only tell the pages, drop no cache. A cache that has just read itself
 * fresh in the background says so this way, so the open pages reload from it (no loop: it is not reset again).
 */
export function publish(topics: readonly LiveTopic[], opts: { ids?: readonly unknown[]; ownerOnly?: boolean; notifyOnly?: boolean } = {}): void {
  const uniq = [...new Set(topics)];
  const ids = [...new Set((opts.ids ?? []).map(recId).filter((x): x is string => !!x))].slice(0, 20);
  const reset = new Set<() => void>();
  if (!opts.notifyOnly) for (const t of uniq) for (const f of caches.get(t) ?? []) reset.add(f);
  for (const f of reset) { try { f(); } catch { /* a cache reset never fails the caller */ } }
  if (!listeners.size) return;
  for (const topic of uniq) {
    const events: LiveEvent[] = ids.length ? ids.map((id) => ({ topic, id })) : [{ topic }];
    for (const e of events) for (const fn of listeners) { try { fn(opts.ownerOnly ? { ...e, ownerOnly: true } : e); } catch { /* one closed page never stops the others */ } }
  }
}

/** What a job of this kind changes in HQ (the pages that show it). */
export function topicsForJob(kind: string): LiveTopic[] {
  const t: LiveTopic[] = ['team', 'needs'];
  if (/^leadlist\./.test(kind)) t.push('leadlist', 'campaign');
  if (/^campaign\.(build|topup|launch|pause|senders)$/.test(kind)) t.push('campaign', 'leadlist', 'clients', 'today');
  if (/^(campaign\.(pipeline|plan_approved|contacts_approved|copy_approved)|atlas\.plan|scribe\.copy)$/.test(kind)) t.push('campaign', 'leadlist', 'decisions');
  if (/^bounce\./.test(kind)) t.push('campaign', 'deliverability', 'decisions', 'clients');
  if (/^(account\.|inbox\.limits$|atlas\.ramp$)/.test(kind)) t.push('deliverability', 'decisions');
  if (/^(sean\.|reply\.send$|decision\.send_reply$|calendar\.book$)/.test(kind)) t.push('inbox', 'decisions', 'today');
  if (/^riley\./.test(kind)) t.push('decisions');
  if (/^atlas\.(tasks|health)$/.test(kind)) t.push('campaign', 'decisions');
  if (/^sienna\./.test(kind)) t.push('content');
  if (/^cole\./.test(kind)) t.push('sales', 'decisions');
  if (/^ledger\./.test(kind)) t.push('finance', 'decisions');
  if (kind === 'sales.won_sync') t.push('sales', 'clients');
  if (kind === 'ada.brief') t.push('today');
  return [...new Set(t)];
}

/** Events about a job of an owner-only agent (Ledger, Sienna) go to owners only. */
export const ownerOnlyJob = (kind: string) => OWNER_ONLY.includes(agentForJob(kind) ?? '');

/**
 * A job started or ended: drop its caches and tell the pages (record id when it is an Airtable record). A start
 * only changes the Team page (the record's "Running" comes with the bridge's write); an end changes everything
 * the job touches, and Today (its activity line).
 */
export function publishJob(job: { kind: string; record_id?: string | null }, phase: 'start' | 'end' = 'end'): void {
  const topics: LiveTopic[] = phase === 'start' ? ['team'] : [...topicsForJob(job.kind), 'today'];
  publish(topics, { ids: [job.record_id], ownerOnly: ownerOnlyJob(job.kind) });
}

/** Tests only: forget every listener (the cache registrations stay). */
export function _resetLive(): void { listeners.clear(); }
