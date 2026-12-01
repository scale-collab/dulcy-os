// Real reply times from EmailBison (Alex 2026-11-30: "Median to first reply 5.5 days … 0% answered within 15 min:
// that's so not true"). The HQ send log only started recently and misses every reply typed in EmailBison, so the speed
// numbers come from each conversation's own thread in EmailBison (GET /api/replies/{id}/conversation-thread, read
// only): when the prospect wrote and when we wrote back, whoever pressed send.
//   • One read per conversation, kept in Postgres (hq_reply_threads) and read again only when its Emails row changes
//     (sig = reply id + Latest Reply Time + who wrote last). The history is backfilled a bounded batch per run
//     (THREAD_LIMITS.perRun), newest conversations first, so the first runs cover the last 7 / 30 days first.
//   • Every call goes through one queue (clientProfit.oneAtATime), each with the workspace's own key (never switched).
//   • A thread that cannot be read is kept with its error and tried again after THREAD_LIMITS.retryMs.
// Pure helpers (threadTimes, needsRead) are tested with fixtures; the reads and writes are small.
import type { Db } from '../db/pool.js';

export const THREAD_LIMITS = { perRun: 60, retryMs: 6 * 3_600_000, maxMessages: 200 } as const;

/** One EmailBison message as the thread endpoint returns it (only what is read). */
export interface BisonMsg { id?: number | string; folder?: string; type?: string; from_email_address?: string; date_received?: string; created_at?: string }
export interface BisonThread { current_reply: BisonMsg | null; older_messages?: BisonMsg[]; newer_messages?: BisonMsg[] }
export type ThreadFetch = (workspace: number, replyId: number) => Promise<BisonThread>;
export interface ThreadTimes { prospect: string[]; ours: string[] }

const iso = (m: BisonMsg): string => { const t = Date.parse(String(m.date_received || m.created_at || '')); return Number.isFinite(t) ? new Date(t).toISOString() : ''; };
const addr = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * The prospect's and our message times in one thread, oldest first. The current reply is the prospect's (the Emails
 * row points at their latest reply), so their address is its sender. Ours = the Sent folder / an "Outgoing Email", or any
 * sender that is not the prospect's own domain (a colleague of theirs on the same domain counts as them). Pure.
 */
export function threadTimes(t: BisonThread): ThreadTimes {
  const all = [...(t.older_messages ?? []), ...(t.current_reply ? [t.current_reply] : []), ...(t.newer_messages ?? [])].slice(0, THREAD_LIMITS.maxMessages);
  const them = addr(t.current_reply?.from_email_address);
  const theirDomain = them.split('@')[1] ?? '';
  const prospect: string[] = [], ours: string[] = [];
  for (const m of all) {
    const at = iso(m);
    if (!at) continue;
    const from = addr(m.from_email_address);
    const sent = /sent/i.test(String(m.folder ?? '')) || /outgoing/i.test(String(m.type ?? ''));
    if (!sent && from && (from === them || (theirDomain && from.endsWith(`@${theirDomain}`)))) prospect.push(at);
    else if (sent || (from && from !== them)) ours.push(at);
  }
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  return { prospect: uniq(prospect), ours: uniq(ours) };
}

/** What identifies a row's state: when it changes, the thread is read again. Pure. */
export const threadSig = (c: { replyId: string; at: string; lastSentByUs: boolean }) => `${c.replyId}|${c.at}|${c.lastSentByUs ? 'us' : 'them'}`;

export interface StoredThread { sig: string; prospect: string[]; ours: string[]; error: string; fetchedAt: string }
export async function loadThreads(db: Db, records?: string[]): Promise<Map<string, StoredThread>> {
  const r = await db.query(
    `SELECT email_record, sig, prospect_at, ours_at, error, fetched_at FROM hq_reply_threads ${records ? 'WHERE email_record = ANY($1)' : ''}`,
    records ? [records] : []);
  const out = new Map<string, StoredThread>();
  const isos = (xs: unknown) => (Array.isArray(xs) ? xs : []).map((x) => new Date(x as string).toISOString()).sort();
  for (const x of r.rows) out.set(String(x.email_record), { sig: String(x.sig ?? ''), prospect: isos(x.prospect_at), ours: isos(x.ours_at), error: String(x.error ?? ''), fetchedAt: new Date(x.fetched_at).toISOString() });
  return out;
}

export interface ThreadCandidate { record: string; workspace: string; replyId: string; sig: string; at: string }
/**
 * Which conversations to read this run: no copy yet, or the row changed since (sig), or the last read failed long
 * enough ago. Newest first, at most `max`. Pure.
 */
export function needsRead(cands: ThreadCandidate[], have: Map<string, StoredThread>, now = Date.now(), max: number = THREAD_LIMITS.perRun): ThreadCandidate[] {
  return cands
    .filter((c) => Number(c.workspace) > 0 && Number(c.replyId) > 0)
    .filter((c) => {
      const h = have.get(c.record);
      if (!h) return true;
      if (h.error) return now - Date.parse(h.fetchedAt) > THREAD_LIMITS.retryMs || h.sig !== c.sig;
      return h.sig !== c.sig;
    })
    .sort((a, b) => b.at.localeCompare(a.at) || a.record.localeCompare(b.record))
    .slice(0, Math.max(0, max));
}

/** Read these threads (one after another) and keep them. Never throws: a failed read is kept with its error. */
export async function refreshThreads(db: Db, fetch: ThreadFetch, todo: ThreadCandidate[]): Promise<{ read: number; failed: number }> {
  let read = 0, failed = 0;
  for (const c of todo) {
    let times: ThreadTimes = { prospect: [], ours: [] }, error = '';
    try { times = threadTimes(await fetch(Number(c.workspace), Number(c.replyId))); read++; } catch (e) { error = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 200) || 'read failed'; failed++; }
    await db.query(
      `INSERT INTO hq_reply_threads (email_record, workspace, reply_id, sig, prospect_at, ours_at, error, fetched_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (email_record) DO UPDATE SET workspace=EXCLUDED.workspace, reply_id=EXCLUDED.reply_id, sig=EXCLUDED.sig,
         prospect_at=CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.prospect_at ELSE hq_reply_threads.prospect_at END,
         ours_at=CASE WHEN EXCLUDED.error IS NULL THEN EXCLUDED.ours_at ELSE hq_reply_threads.ours_at END,
         error=EXCLUDED.error, fetched_at=now()`,
      [c.record, Number(c.workspace), Number(c.replyId), c.sig, times.prospect, times.ours, error || null]);
  }
  return { read, failed };
}
