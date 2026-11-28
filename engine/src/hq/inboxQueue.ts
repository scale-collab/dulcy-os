// The VA queue (Inbox redevelopment, Alex 2026-11-28: "very usable for a VA based in the Philippines").
// One conversation at a time, biggest first: wants to talk → has a question → has a concern → other;
// inside each, the longest waiting first. A draft someone already answered from our inbox goes last
// (it most likely needs Skip). "No draft yet" threads are listed apart (nothing to press until Echo's
// draft lands), so nothing is lost. "All caught up" only when there is truly nothing: no draft to
// send, no reply waiting for a draft, and the Airtable read was complete. Read only.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { cachedInbox, clientCounts, inClient, withEchoNotes, type InboxRow } from './inbox.js';

/** Queue order: priority, then answered-by-us last, then the longest waiting first. Pure. */
export function queueOrder(a: InboxRow, b: InboxRow): number {
  const late = (r: InboxRow) => Number(r.kind === 'reply' && r.lastSentByUs);
  return a.priority - b.priority || late(a) - late(b) || (a.at || '9').localeCompare(b.at || '9') || a.id.localeCompare(b.id);
}

/** Is everything done? Only when nothing waits for a person or for Echo, and the read was complete. Pure. */
export function caughtUpOf(ready: number, noDraft: number, truncated: boolean): boolean {
  return ready === 0 && noDraft === 0 && !truncated;
}

/** GET /inbox/queue: the drafts to send, in order, and the replies still waiting for Echo's draft. */
export async function inboxQueue(at: HqAirtable, db: Db | undefined, q: { client?: string; refresh?: boolean } = {}) {
  const src = await cachedInbox(at, q.refresh);
  const client = String(q.client ?? '').trim().slice(0, 80);
  const every = await withEchoNotes(db, src.rows);
  const rows = every.filter((r) => inClient(r, client));
  const ready = rows.filter((r) => r.tab === 'approve' && !r.pressed).sort(queueOrder);
  const noDraft = rows.filter((r) => r.tab === 'nodraft').sort((a, b) => (a.at || '9').localeCompare(b.at || '9'));
  const sending = rows.filter((r) => r.tab === 'approve' && r.pressed).length;
  const byPriority = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<1 | 2 | 3 | 4, number>;
  for (const r of ready) byPriority[r.priority]++;
  return {
    client, items: ready, noDraft, sending, byPriority,
    caughtUp: caughtUpOf(ready.length, noDraft.length, src.truncated),
    // Clients with something to do (the queue's client dropdown), with "No client".
    clients: clientCounts(every.filter((r) => (r.tab === 'approve' && !r.pressed) || r.tab === 'nodraft')),
    unsorted: ready.filter((r) => r.home).length + noDraft.filter((r) => r.home).length,
    truncated: src.truncated, readAt: src.readAt,
  };
}
