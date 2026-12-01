// Inbox → Stats load instantly (Alex 2026-11-30: "make stats load fast: precompute in the background every few
// minutes into Postgres and serve instantly"). Every STATS_WARM.everyMs, one run:
//   1. syncs the Emails columns the numbers need into hq_stats_convs (only the rows Airtable changed; the whole
//      120 days every 6 hours),
//   2. reads up to THREAD_LIMITS.perRun conversations' threads from EmailBison (new or changed rows, newest first:
//      this is also the history backfill),
//   3. computes every period (7 / 30 / 90) for all clients and each active client, and the Emails-per numbers
//      (EmailBison's campaign totals, every 3rd run), into hq_stats_snapshots.
// The page reads the snapshot (one small database read). Only a Refresh press, or a page asked for before the first
// run finished, waits for a run. One run at a time; it never throws.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { bisonFor } from '../providers/emailbison.js';
import { oneAtATime, type BisonStatsFn, type CustomResults } from './clientProfit.js';
import { resultsOf } from './clientDeals.js';
import { buildAll, cachedSource } from './clients.js';
import { cachedInbox, workspaceNames } from './inbox.js';
import { STATS_PERIODS, _resetStatsCache, computeStats, emailsPerOf, meetingsIn, periodDays, statsSource, type EmailsPer, type InboxStats, type StatsPeriod, type StatsScope } from './inboxStats.js';
import { loadThreads, needsRead, refreshThreads, threadSig, THREAD_LIMITS, type ThreadFetch } from './replyThreads.js';

export const STATS_WARM = { everyMs: 5 * 60_000, emailsEvery: 3, firstDelayMs: 15_000 } as const;

export interface ActiveClient { key: string; name: string; ws: string[] }
export interface WarmDeps { db: Db; at: HqAirtable; thread?: ThreadFetch; bisonStats?: BisonStatsFn; active?: () => Promise<ActiveClient[]>; now?: () => number; threadsPerRun?: number }

/** The active clients and their EmailBison workspaces (the Clients screen's grouping, so keys match its rows). */
export async function activeClients(at: HqAirtable, db: Db): Promise<ActiveClient[]> {
  const src = await cachedSource(at, db);
  return buildAll(src, false, new Date()).map((b) => b.row).filter((r) => r.active)
    .map((r) => ({ key: r.key, name: r.name, ws: r.workspaces.map((w) => w.bisonId).filter(Boolean) }));
}

/** The thread reader with each workspace's own EmailBison key (env or Airtable; never switched, 2026-12-01), one call at a time. */
export function threadFetchFrom(cfg: Pick<Config, 'emailBisonKeys' | 'emailBisonTeams' | 'emailBisonBaseUrl' | 'bounceCheckKey'> & Partial<Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>>): ThreadFetch {
  return (ws, replyId) => oneAtATime(() => bisonFor(cfg, cfg.bounceCheckKey, ws).conversationThread(replyId));
}

export const snapKey = (kind: 'stats' | 'emails', period: number, client: string) => `${kind}:${period}:${client || 'all'}`;
export async function readSnapshot<T>(db: Db, key: string): Promise<(T & { computedAt: string }) | null> {
  const r = await db.query(`SELECT data, computed_at FROM hq_stats_snapshots WHERE snap_key=$1`, [key]);
  return r.rows[0] ? { ...(r.rows[0].data as T), computedAt: new Date(r.rows[0].computed_at).toISOString() } : null;
}
async function saveSnapshots(db: Db, snaps: [string, unknown][]): Promise<void> {
  if (!snaps.length) return;
  await db.query(
    `INSERT INTO hq_stats_snapshots (snap_key, data, computed_at) SELECT k, d, now() FROM unnest($1::text[], $2::jsonb[]) AS x(k, d)
     ON CONFLICT (snap_key) DO UPDATE SET data=EXCLUDED.data, computed_at=now()`,
    [snaps.map((s) => s[0]), snaps.map((s) => JSON.stringify(s[1]))]);
}

/** The scopes for every view: '' = all clients (meetings in the active clients' workspaces), else one client. Pure. */
export function scopesOf(active: ActiveClient[]): Map<string, StatsScope> {
  const m = new Map<string, StatsScope>([['', { ws: new Set(active.flatMap((c) => c.ws)), all: true }]]);
  for (const c of active) m.set(c.key, { ws: new Set(c.ws) });
  return m;
}

/**
 * EmailBison's campaign totals for these New York days, per active client (its workspaces added up), read only. The
 * same call the Clients custom range makes, without its own meetings read (the meetings come from meetingsIn).
 */
export async function emailTotals(active: ActiveClient[], stats: BisonStatsFn, fromDay: string, toDay: string): Promise<CustomResults> {
  const errors: string[] = [];
  const rows: CustomResults['rows'] = [];
  for (const c of active) {
    const t = { sent: 0, replies: 0, interested: 0, contacted: 0, meetings: 0 };
    let got = 0; const failed: string[] = [];
    for (const id of c.ws) {
      try { const x = await stats(Number(id), fromDay, toDay); t.sent += x.sent; t.replies += x.replies; t.interested += x.interested; t.contacted += x.contacted; got++; }
      catch (e) { failed.push(id); errors.push(`${c.name} (EmailBison ${id}): not read: ${String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 140)}`); }
    }
    rows.push({ id: c.key, key: c.key, name: c.name, results: got ? resultsOf('custom', t) : null, note: !c.ws.length ? 'No EmailBison workspace on record' : failed.length && got ? `Part only: ${failed.length} of ${c.ws.length} workspaces not read` : '' });
  }
  return { from: fromDay, to: toDay, label: `${fromDay} to ${toDay}`, rows, errors, readAt: new Date().toISOString() };
}

let running: Promise<WarmResult> | null = null;
let runs = 0;
export interface WarmResult { convs: number; sync: string; threads: { read: number; failed: number; left: number }; snapshots: number; emails: boolean; ms: number; error?: string }

/** One run (shared: a second caller waits for the run in progress). Never throws. */
export function warmStats(d: WarmDeps, opts: { emails?: boolean; refresh?: boolean } = {}): Promise<WarmResult> {
  if (running) return running;
  running = runOnce(d, opts).finally(() => { running = null; });
  return running;
}

async function runOnce(d: WarmDeps, opts: { emails?: boolean; refresh?: boolean }): Promise<WarmResult> {
  const t0 = Date.now();
  const now = d.now?.() ?? Date.now();
  const res: WarmResult = { convs: 0, sync: '', threads: { read: 0, failed: 0, left: 0 }, snapshots: 0, emails: false, ms: 0 };
  try {
    _resetStatsCache();
    let src = await statsSource(d.at, d.db, opts.refresh, now);
    res.convs = src.convs.length;
    // 2. EmailBison threads: the conversations the numbers measure (answer types, meetings), new or changed first.
    if (d.thread) {
      const cands = src.convs.filter((c) => c.needsAnswer || c.bookedAt).map((c) => ({ record: c.id, workspace: String(c.ws ?? ''), replyId: String(c.replyId ?? ''), sig: threadSig({ replyId: c.replyId ?? '', at: c.at, lastSentByUs: c.lastSentByUs }), at: c.at || c.bookedAt }));
      const have = await loadThreads(d.db);
      const todo = needsRead(cands, have, now, d.threadsPerRun ?? THREAD_LIMITS.perRun);
      const r = await refreshThreads(d.db, d.thread, todo);
      res.threads = { ...r, left: needsRead(cands, await loadThreads(d.db), now, Number.MAX_SAFE_INTEGER).length };
      if (todo.length) { _resetStatsCache(); src = await statsSource(d.at, d.db, false, now); }
    }
    // 3. Every view.
    const [inbox, names, active] = await Promise.all([cachedInbox(d.at, false, now), workspaceNames(d.at), (d.active ?? (() => activeClients(d.at, d.db)))()]);
    const scopes = scopesOf(active);
    const snaps: [string, unknown][] = [];
    const meetingsBy = new Map<StatsPeriod, Map<string, number>>();
    for (const period of STATS_PERIODS) {
      const { fromDay, toDay } = periodDays(period, now);
      const per = new Map<string, number>();
      for (const c of active) per.set(c.key, meetingsIn(src.convs, fromDay, toDay, scopes.get(c.key)).length);
      meetingsBy.set(period, per);
      for (const [client, scope] of scopes) {
        const s: InboxStats = computeStats(src, inbox.rows, period, client, now, scope);
        s.clients = active.map((c) => ({ key: c.key, name: c.name })).sort((a, b) => a.name.localeCompare(b.name));
        if (!names.active && !active.length) s.clients = [];
        snaps.push([snapKey('stats', period, client), s]);
      }
    }
    // Emails per interested / meeting: EmailBison's campaign totals (slower), every emailsEvery-th run or when asked.
    const doEmails = opts.emails ?? (runs % STATS_WARM.emailsEvery === 0);
    if (doEmails && d.bisonStats) {
      for (const period of STATS_PERIODS) {
        const { fromDay, toDay } = periodDays(period, now);
        try {
          const r = await emailTotals(active, d.bisonStats, fromDay, toDay);
          for (const client of scopes.keys()) snaps.push([snapKey('emails', period, client), emailsPerOf(r, period, client, meetingsBy.get(period)) as EmailsPer]);
        } catch (e) { res.error = `EmailBison totals not read: ${String((e as Error).message ?? e).slice(0, 160)}`; }
      }
      res.emails = true;
    } else {
      // Between EmailBison reads, the meetings in the Emails-per copies still follow the top number.
      for (const period of STATS_PERIODS) for (const client of scopes.keys()) {
        const k = snapKey('emails', period, client);
        const old = await readSnapshot<EmailsPer>(d.db, k);
        if (!old) continue;
        const meetings = client ? meetingsBy.get(period)!.get(client) ?? 0 : [...meetingsBy.get(period)!.values()].reduce((a, b) => a + b, 0);
        const { computedAt: _c, ...rest } = old;
        snaps.push([k, { ...rest, meetings: rest.sent === null ? rest.meetings : meetings, perMeeting: rest.sent !== null && meetings ? Math.round(rest.sent / meetings) : null }]);
      }
    }
    await saveSnapshots(d.db, snaps);
    res.snapshots = snaps.length;
    runs++;
  } catch (e) {
    res.error = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 300);
  }
  res.ms = Date.now() - t0;
  return res;
}

/** Every STATS_WARM.everyMs while the engine runs (HQ on, real Airtable). Returns the stop. */
export function startStatsWarm(d: WarmDeps, everyMs: number = STATS_WARM.everyMs): () => void {
  if (!(everyMs > 0)) return () => undefined;
  const tick = () => { void warmStats(d).then((r) => {
    if (r.error || r.threads.read || r.threads.failed) console.log(JSON.stringify({ level: r.error ? 'warn' : 'info', message: 'inbox stats warm', convs: r.convs, threads: r.threads, snapshots: r.snapshots, ms: r.ms, ...(r.error ? { err: r.error } : {}) }));
  }); };
  const first = setTimeout(tick, STATS_WARM.firstDelayMs); first.unref?.();
  const t = setInterval(tick, everyMs); t.unref?.();
  return () => { clearTimeout(first); clearInterval(t); };
}

/** For tests. */
export function _resetStatsWarm() { running = null; runs = 0; }
