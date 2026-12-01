// HQ round 9 (Alex 2026-11-29): Sales history, 3-4 years back. "Backfill … meetings booked, show rate,
// close rate, days to close", and make the periods (quarter vs last, year vs last, custom) work on it.
//   Source: Close (Dulcy's own CRM), the only place with the history. Every booked call is a Close
//   opportunity (Make "1.0 Booked Meeting" creates one per booking), so:
//     meetings booked = opportunities created in the period
//     showed          = the opportunity reached Call Done / Follow Up Call / Contract Sent / Won
//     no-show         = it reached No Show and never a held stage · canceled = it reached Canceled
//     no outcome      = none of those (left out of the show rate, counted on screen)
//     show rate       = showed ÷ (showed + no-show) · close rate = won ÷ showed (same cohort)
//     days to close   = created → won, for the deals WON in the period (middle value and average)
//   Calendly: the engine never reads Calendly's event history (the calendar service only reads open
//   times), so anything Calendly-only is UNKNOWN. Airtable Sales Data stays HQ's live source and is
//   shown next to Close as a check (its own booked count for the same dates).
//   The backfill is an engine job (sales.history): paged (100 a page), paced (one Close call every
//   SALES_HISTORY.paceMs), at most SALES_HISTORY.pagesPerRun pages per run, resumable from its saved
//   cursor; it continues in a new run (at most maxRuns) until everything is read. Never on page load.
//   It only READS Close and writes HQ's own tables (hq_sales_history*). Nothing is sent or changed in Close.
//   Since 2026-11-29 (Alex: "I don't need a button, just fix it") the engine starts it by itself: the scheduler's
//   minute tick (autoBackfill) queues one run while the backfill has never finished, one at a time, never on page
//   load, and the next run after each partial one, until done. A failed read is tried again by itself after an
//   hour, at most SALES_HISTORY_AUTO.failedRetries times (it resumes from its cursor); then HQ shows "Try again".
// Bulk "Mark Won" (Cole, owner-confirmed): since 2026-11-29 the catch-up that makes Close and Sales Data
// match (signed = Won on both sides): the mismatches either way; on confirm, Won on the missing side: the same
// four Won fields of Sales Data the Close → Airtable sync writes (wonPatch), or the Close opportunity's status
// (re-checked live), only on the deals the owner ticked, at most 25 a press, each with an Activity row.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { createCloseClient, type CloseClient, type CloseOpportunity, type CloseStatusChange } from '../providers/close.js';
import { logActivity } from '../activity.js';
import { PermanentError } from '../errors.js';
import { enqueue } from '../queue.js';
import type { Stage } from '../stages/index.js';
import { companyKey, nyDay, SALES_T, type Deal } from './sales.js';
import { matchSalesRow, salesRowOf, wonPatch, WON_FIELDS, type SalesRow, type WonChange } from './wonSync.js';
import type { PeriodPick, Window } from './salesPeriods.js';

export const SALES_HISTORY_STAGE = 'sales.history';
export const SALES_HISTORY = { years: 4, pageSize: 100, pagesPerRun: 40, paceMs: 350, maxRuns: 10, leadReads: 60, markMax: 25, markPaceMs: 250 } as const;
const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- storage (HQ's own tables, created on first use) ----------
let tables: Promise<void> | null = null;
export function _resetSalesHistoryTables() { tables = null; }
export function ensureSalesHistory(db: Db): Promise<void> {
  tables ??= db.query(`
    CREATE TABLE IF NOT EXISTS hq_sales_history (
      opp_id TEXT PRIMARY KEY, lead_id TEXT NOT NULL DEFAULT '', lead_name TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL, status TEXT NOT NULL DEFAULT '', status_type TEXT NOT NULL DEFAULT '', won TEXT NOT NULL DEFAULT '',
      value NUMERIC, value_period TEXT NOT NULL DEFAULT '', emails JSONB NOT NULL DEFAULT '[]', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hq_sales_history_changes (
      id TEXT PRIMARY KEY, opp_id TEXT NOT NULL, at TEXT NOT NULL, old_status TEXT NOT NULL DEFAULT '', new_status TEXT NOT NULL DEFAULT '',
      old_type TEXT NOT NULL DEFAULT '', new_type TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS hq_sales_history_changes_opp ON hq_sales_history_changes (opp_id);
    CREATE TABLE IF NOT EXISTS hq_sales_won_marks (
      record_id TEXT PRIMARY KEY, opp_id TEXT NOT NULL DEFAULT '', won_day TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '', changes JSONB NOT NULL DEFAULT '[]', marked_by TEXT NOT NULL DEFAULT '', marked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hq_sales_history_state (
      key TEXT PRIMARY KEY, value JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`).then(() => undefined);
  tables.catch(() => { tables = null; });
  return tables;
}
export interface BackfillState {
  status: 'never' | 'running' | 'partial' | 'done' | 'failed'; from: string; phase: 'opps' | 'changes' | 'leads' | 'done';
  oppSkip: number; chgSkip: number; runs: number; opps: number; changes: number; pages: number; startedAt: string; finishedAt: string; error: string; jobId: number | null;
  /** How many times the engine itself started again after a failed read (autoBackfill; a fresh start resets it). */
  autoTries: number;
}
const EMPTY: BackfillState = { status: 'never', from: '', phase: 'opps', oppSkip: 0, chgSkip: 0, runs: 0, opps: 0, changes: 0, pages: 0, startedAt: '', finishedAt: '', error: '', jobId: null, autoTries: 0 };
export async function readBackfill(db: Db): Promise<BackfillState> {
  await ensureSalesHistory(db);
  const r = (await db.query(`SELECT value FROM hq_sales_history_state WHERE key='backfill'`)).rows[0];
  return { ...EMPTY, ...(r?.value ?? {}) };
}
/** The saved state and when it was last written (ms; 0 = never written). */
async function readBackfillAt(db: Db): Promise<{ state: BackfillState; at: number }> {
  await ensureSalesHistory(db);
  const r = (await db.query(`SELECT value, updated_at FROM hq_sales_history_state WHERE key='backfill'`)).rows[0];
  return { state: { ...EMPTY, ...(r?.value ?? {}) }, at: r ? new Date(r.updated_at).getTime() : 0 };
}
async function saveBackfill(db: Db, s: BackfillState) {
  await db.query(`INSERT INTO hq_sales_history_state (key, value) VALUES ('backfill', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(s)]);
}

// ---------- pure parts ----------
export type Outcome = 'showed' | 'no_show' | 'canceled' | 'none';
export interface HistoryRow { oppId: string; leadId: string; leadName: string; contact: string; created: string; status: string; statusType: string; won: string; value: number | null; valuePeriod: string; emails: string[]; statuses: { label: string; type: string }[] }
const HELD = /call done|follow ?up|contract sent|proposal|agreement/i;
/** What happened to the booked call, from every Close status the opportunity was ever in. Pure. */
export function outcomeOf(statuses: { label: string; type: string }[]): Outcome {
  if (statuses.some((s) => s.type === 'won' || HELD.test(s.label))) return 'showed';
  if (statuses.some((s) => /no.?show/i.test(s.label))) return 'no_show';
  if (statuses.some((s) => /cancel/i.test(s.label))) return 'canceled';
  return 'none';
}
const dayOf = (iso: string) => (iso ? (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : Number.isFinite(Date.parse(iso)) ? nyDay(iso) : '') : '');
const inWin = (d: string, w: { from: string; to: string }) => !!d && d >= w.from && d <= w.to;
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 10) / 10; };
const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : null);
export interface HistRate { n: number; of: number; pct: number | null }
export interface HistSide {
  label: string; from: string; to: string;
  booked: number; showed: number; noShow: number; canceled: number; noOutcome: number; won: number;
  showRate: HistRate; closeRate: HistRate;
  /** Deals won in the period (by the won day): created → won, in days. */
  wonInPeriod: number; daysToClose: { median: number | null; avg: number | null; n: number };
}
/** The numbers for one window. Opportunities by their created day; days to close by the won day. markedWon = opp ids the owner marked Won in HQ (won day). Pure. */
export function historySide(rows: HistoryRow[], w: Window, marks: Map<string, string> = new Map()): HistSide {
  const wonDay = (r: HistoryRow) => (r.statusType === 'won' ? dayOf(r.won) || dayOf(r.created) : marks.get(r.oppId) ?? '');
  const cohort = rows.filter((r) => inWin(dayOf(r.created), w));
  const o = cohort.map((r) => outcomeOf([...r.statuses, { label: r.status, type: r.statusType }, ...(marks.has(r.oppId) ? [{ label: 'Won', type: 'won' }] : [])]));
  const showed = o.filter((x) => x === 'showed').length, noShow = o.filter((x) => x === 'no_show').length;
  const won = cohort.filter((r) => wonDay(r)).length;
  const wonHere = rows.filter((r) => inWin(wonDay(r), w));
  const days = wonHere.map((r) => (Date.parse(`${wonDay(r)}T12:00:00Z`) - Date.parse(`${dayOf(r.created)}T12:00:00Z`)) / DAY).filter((x) => Number.isFinite(x) && x >= 0).map(Math.round);
  return {
    label: w.label, from: w.from, to: w.to, booked: cohort.length, showed, noShow, canceled: o.filter((x) => x === 'canceled').length, noOutcome: o.filter((x) => x === 'none').length, won,
    showRate: { n: showed, of: showed + noShow, pct: pct(showed, showed + noShow) }, closeRate: { n: Math.min(won, showed), of: showed, pct: pct(Math.min(won, showed), showed) },
    wonInPeriod: wonHere.length, daysToClose: { median: median(days), avg: days.length ? Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10 : null, n: days.length },
  };
}
/** Each calendar year that has data (oldest first), for the "every year" table. Pure. */
export function historyYears(rows: HistoryRow[], today: string, marks?: Map<string, string>): HistSide[] {
  const years = [...new Set(rows.map((r) => dayOf(r.created).slice(0, 4)).filter(Boolean))].sort();
  return years.map((y) => historySide(rows, { from: `${y}-01-01`, to: y === today.slice(0, 4) ? today : `${y}-12-31`, label: y === today.slice(0, 4) ? `${y} so far` : y }, marks));
}
/** Days to close over the last `days` (deals won in it), for the Capacity tile when Sales Data has none. Pure. */
export function recentDaysToClose(rows: HistoryRow[], today: string, days = 365, marks?: Map<string, string>) {
  const from = nyDay(Date.parse(`${today}T12:00:00Z`) - days * DAY);
  return historySide(rows, { from, to: today, label: '' }, marks).daysToClose;
}

// ---------- reading what was stored ----------
export async function historyRows(db: Db): Promise<HistoryRow[]> {
  await ensureSalesHistory(db);
  const [opps, changes] = await Promise.all([
    db.query(`SELECT * FROM hq_sales_history ORDER BY created`),
    db.query(`SELECT opp_id, old_status, new_status, old_type, new_type FROM hq_sales_history_changes`),
  ]);
  const by = new Map<string, { label: string; type: string }[]>();
  for (const c of changes.rows) {
    const xs = by.get(c.opp_id) ?? [];
    if (c.old_status) xs.push({ label: c.old_status, type: c.old_type });
    if (c.new_status) xs.push({ label: c.new_status, type: c.new_type });
    by.set(c.opp_id, xs);
  }
  return opps.rows.map((r): HistoryRow => ({
    oppId: r.opp_id, leadId: r.lead_id, leadName: r.lead_name, contact: r.contact, created: r.created, status: r.status, statusType: r.status_type, won: r.won,
    value: r.value === null ? null : Number(r.value), valuePeriod: r.value_period, emails: Array.isArray(r.emails) ? r.emails : [], statuses: by.get(r.opp_id) ?? [],
  }));
}
/** Opp ids the owner marked Won in HQ → the won day. */
export async function wonMarks(db: Db): Promise<Map<string, string>> {
  await ensureSalesHistory(db);
  return new Map((await db.query(`SELECT opp_id, won_day FROM hq_sales_won_marks WHERE opp_id <> ''`)).rows.map((r) => [r.opp_id, r.won_day]));
}

/** The one line HQ shows about the read (Alex 2026-11-29: no button to press; progress instead). Pure. */
export function historyText(state: BackfillState, connected: boolean, topup?: TopupState): string {
  const n = (x: number) => x.toLocaleString('en-US');
  const deals = (x: number) => `${n(x)} deal${x === 1 ? '' : 's'}`;
  if (!connected) return 'Close is not connected on this server, so the history cannot be read.';
  if (state.status === 'never') return 'Reading Close history starts by itself within a minute (it only reads).';
  if (state.status === 'running' || state.status === 'partial') return `Reading Close history: ${deals(state.opps)} so far${state.changes ? `, ${n(state.changes)} status changes` : ''}. It goes on by itself.`;
  if (state.status === 'failed') return state.autoTries >= SALES_HISTORY_AUTO.failedRetries
    ? `Reading Close history stopped after ${deals(state.opps)}: ${state.error}. It tried again ${state.autoTries} times by itself.`
    : `Reading Close history paused after ${deals(state.opps)}: ${state.error}. It tries again by itself within an hour.`;
  const kept = !topup || topup.status === 'never' ? ' It is topped up with new and changed deals once a day.'
    : topup.status === 'failed' ? ` The daily top-up stopped: ${topup.error}.`
      : topup.lastDoneAt ? ` Topped up with new and changed deals once a day (last ${nyDay(topup.lastDoneAt)}).` : ' Topping up with new and changed deals now.';
  return `Read ${deals(state.opps)} and ${n(state.changes)} status changes from Close, since ${state.from}.${kept}`;
}

export interface HistoryView {
  state: BackfillState; source: { close: 'read' | 'not_read' | 'not_connected'; calendly: 'UNKNOWN'; airtable: 'live' };
  period: PeriodPick | null; now: HistSide | null; prev: HistSide | null; years: HistSide[];
  /** Airtable Sales Data's own booked count for the same dates, as a check. */
  airtableBooked: { now: number; prev: number } | null;
  text: string;
}
/** GET /sales/history: the backfilled numbers for a period and the one before, and every year. */
export async function historyView(db: Db, pick: PeriodPick | null, deals: Pick<Deal, 'salesRec' | 'callDate'>[], connected: boolean, today: string): Promise<HistoryView> {
  const state = await readBackfill(db);
  const [rows, marks, topup] = await Promise.all([historyRows(db), wonMarks(db), readTopup(db)]);
  const booked = (w: Window) => deals.filter((d) => d.salesRec && inWin(d.callDate, w)).length;
  const has = rows.length > 0;
  const text = historyText(state, connected, topup.state);
  return {
    state, source: { close: !connected ? 'not_connected' : has ? 'read' : 'not_read', calendly: 'UNKNOWN', airtable: 'live' },
    period: pick, now: pick && has ? historySide(rows, pick.now, marks) : null, prev: pick && has ? historySide(rows, pick.prev, marks) : null,
    years: has ? historyYears(rows, today, marks) : [], airtableBooked: pick ? { now: booked(pick.now), prev: booked(pick.prev) } : null, text,
  };
}

// ---------- the backfill job ----------
export interface BackfillDeps {
  db: Db; close: Pick<CloseClient, 'opportunitiesPage' | 'statusChangesPage' | 'leadDetail'>; now?: number; jobId?: number;
  pacing?: (ms: number) => Promise<void>; limits?: Partial<Record<keyof typeof SALES_HISTORY, number>>;
}
async function upsertOpps(db: Db, opps: CloseOpportunity[]) {
  for (const o of opps) {
    await db.query(`INSERT INTO hq_sales_history (opp_id, lead_id, lead_name, contact, created, status, status_type, won, value, value_period)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (opp_id) DO UPDATE SET lead_id=EXCLUDED.lead_id, lead_name=EXCLUDED.lead_name, contact=EXCLUDED.contact, created=EXCLUDED.created, status=EXCLUDED.status,
        status_type=EXCLUDED.status_type, won=EXCLUDED.won, value=EXCLUDED.value, value_period=EXCLUDED.value_period, updated_at=now()`,
      [o.id, o.leadId, o.leadName.slice(0, 200), o.contactName.slice(0, 200), o.created, o.status.slice(0, 120), o.statusType, o.won, o.value, o.valuePeriod]);
  }
}
async function upsertChanges(db: Db, xs: CloseStatusChange[]) {
  for (const c of xs.filter((x) => x.id)) {
    await db.query(`INSERT INTO hq_sales_history_changes (id, opp_id, at, old_status, new_status, old_type, new_type) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO NOTHING`, [c.id, c.oppId, c.at, c.oldStatus.slice(0, 120), c.newStatus.slice(0, 120), c.oldType, c.newType]);
  }
}
/**
 * One run: opportunities, then status changes, then the contact emails of won deals (for the bulk Mark Won
 * match), at most pagesPerRun Close pages, one every paceMs. Returns whether everything has been read.
 */
export async function backfillRun(x: BackfillDeps, opts: { restart?: boolean } = {}): Promise<BackfillState> {
  await ensureSalesHistory(x.db);
  const L = { ...SALES_HISTORY, ...(x.limits ?? {}) };
  const now = x.now ?? Date.now();
  const pace = x.pacing ?? sleep;
  let s = await readBackfill(x.db);
  if (opts.restart || s.status === 'never' || s.status === 'done' || !s.from) {
    s = { ...EMPTY, status: 'running', from: nyDay(now - L.years * 365.25 * DAY), startedAt: new Date(now).toISOString(), jobId: x.jobId ?? null };
  } else if (s.status === 'failed') {
    // A failed read goes on from where it stopped (its cursor) with a fresh run budget; it never re-reads what it has.
    s = { ...s, runs: 0 };
  }
  s = { ...s, status: 'running', runs: s.runs + 1, jobId: x.jobId ?? s.jobId, error: '' };
  await saveBackfill(x.db, s);
  const fromIso = `${s.from}T00:00:00.000Z`;
  let pages = 0;
  try {
    while (s.phase === 'opps' && pages < L.pagesPerRun) {
      if (pages) await pace(L.paceMs);
      const r = await x.close.opportunitiesPage(fromIso, s.oppSkip, L.pageSize); pages++;
      await upsertOpps(x.db, r.opps);
      s = { ...s, oppSkip: s.oppSkip + L.pageSize, opps: s.opps + r.opps.length, pages: s.pages + 1, phase: r.hasMore ? 'opps' : 'changes' };
      await saveBackfill(x.db, s);
    }
    while (s.phase === 'changes' && pages < L.pagesPerRun) {
      if (pages) await pace(L.paceMs);
      const r = await x.close.statusChangesPage(fromIso, s.chgSkip, L.pageSize); pages++;
      await upsertChanges(x.db, r.changes);
      s = { ...s, chgSkip: s.chgSkip + L.pageSize, changes: s.changes + r.changes.length, pages: s.pages + 1, phase: r.hasMore ? 'changes' : 'leads' };
      await saveBackfill(x.db, s);
    }
    if (s.phase === 'leads') {
      // The contact emails of won deals only (one small read each, bounded), so Mark Won can match the Sales Data row.
      const won = (await x.db.query(`SELECT opp_id, lead_id FROM hq_sales_history WHERE status_type='won' AND emails='[]'::jsonb ORDER BY won DESC LIMIT $1`, [L.leadReads])).rows;
      for (const r of won) {
        if (pages >= L.pagesPerRun) break;
        if (pages) await pace(L.paceMs);
        const lead = await x.close.leadDetail(r.lead_id).catch(() => null); pages++;
        const emails = [...new Set((lead?.contacts ?? []).flatMap((c) => c.emails))].slice(0, 20);
        await x.db.query(`UPDATE hq_sales_history SET emails=$2 WHERE lead_id=$1`, [r.lead_id, JSON.stringify(emails.length ? emails : ['-'])]);
      }
      const left = (await x.db.query(`SELECT count(*)::int AS n FROM hq_sales_history WHERE status_type='won' AND emails='[]'::jsonb`)).rows[0].n;
      if (!left) s = { ...s, phase: 'done' };
    }
    // finishedAt on the run's own clock (x.now), never the wall clock: the top-up reads "changed since" from it.
    s = { ...s, status: s.phase === 'done' ? 'done' : s.runs >= L.maxRuns ? 'failed' : 'partial', finishedAt: s.phase === 'done' ? new Date(now).toISOString() : s.finishedAt,
      error: s.phase !== 'done' && s.runs >= L.maxRuns ? `stopped after ${L.maxRuns} runs (Close has more than expected)` : '' };
  } catch (e) {
    s = { ...s, status: 'failed', error: String((e as Error).message ?? e).slice(0, 300) };
  }
  await saveBackfill(x.db, s);
  return s;
}
/** Queue the backfill (the engine by itself, or the owner's quiet "Read again" / "Try again"). One at a time. */
export async function queueBackfill(db: Db, opts: { restart?: boolean; runAfterMs?: number; run?: number; auto?: boolean } = {}) {
  const def = { deadlineMs: 15 * 60_000, maxAttempts: 2 };
  return enqueue(db, { kind: SALES_HISTORY_STAGE, recordId: 'sales-history', input: { restart: opts.restart === true, ...(opts.auto ? { auto: true } : {}) }, requestId: `sales-history:${opts.auto ? 'auto:' : ''}${Date.now()}:${opts.run ?? 0}`, dryRun: false, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs, runAfterMs: opts.runAfterMs });
}

/**
 * The engine starts the history by itself (Alex 2026-11-29). staleMs: a state that says "running" with no job behind
 * it (the engine restarted mid-run) is picked up again after this long. failedRetryMs / failedRetries: a failed read
 * is tried again after an hour, at most 3 times; then it waits for the owner's "Try again".
 */
export const SALES_HISTORY_AUTO = { staleMs: 5 * 60_000, failedRetryMs: 60 * 60_000, failedRetries: 3 } as const;
export type AutoBackfill = { queued: true; jobId: number } | { queued: false; why: 'no_close' | 'done' | 'active' | 'running' | 'retry_later' | 'stopped' | 'race' };
/**
 * One look (the scheduler's minute tick, the first one at boot): queue ONE sales.history run while the backfill has
 * never finished. Reads one row of HQ's own table and the jobs table, never Close. Never a second job (one active per record).
 */
export async function autoBackfill(db: Db, opts: { closeConnected: boolean; now?: number }): Promise<AutoBackfill> {
  if (!opts.closeConnected) return { queued: false, why: 'no_close' };
  const now = opts.now ?? Date.now();
  const { state: s, at } = await readBackfillAt(db);
  if (s.status === 'done') return { queued: false, why: 'done' };
  const active = (await db.query(`SELECT 1 FROM jobs WHERE kind=$1 AND status IN ('queued','running') LIMIT 1`, [SALES_HISTORY_STAGE])).rows[0];
  if (active) return { queued: false, why: 'active' };
  if (s.status === 'running' && now - at < SALES_HISTORY_AUTO.staleMs) return { queued: false, why: 'running' };
  if (s.status === 'failed') {
    if (s.autoTries >= SALES_HISTORY_AUTO.failedRetries) return { queued: false, why: 'stopped' };
    if (now - at < SALES_HISTORY_AUTO.failedRetryMs) return { queued: false, why: 'retry_later' };
  }
  const q = await queueBackfill(db, { auto: true, run: s.runs });
  if (q.status !== 'queued') return { queued: false, why: 'race' };
  if (s.status === 'failed') await saveBackfill(db, { ...s, autoTries: s.autoTries + 1 });
  return { queued: true, jobId: Number(q.job.id) };
}

// ---------- The daily top-up: the history stays current (2026-11-30) ----------
// After the backfill is done, once a day (the first minute tick after SALES_TOPUP.hourNy, New York time) ONE small
// run reads what changed in Close since the last top-up (minus a day of overlap): opportunities updated since then
// (new deals, new statuses, values, won dates) and the new status changes, at most SALES_TOPUP.pagesPerRun pages,
// one every SALES_HISTORY.paceMs. A day with more than that goes on from its cursor in the next run (the next minute).
// Read only on Close; writes only HQ's own hq_sales_history* tables. Same job (sales.history, input.topup) and record
// as the backfill, so the two never run at once. A failed top-up is tried again after an hour, at most 3 times a day.
export const SALES_TOPUP = { hourNy: 5, overlapDays: 1, pagesPerRun: 20, leadReads: 10, failedRetryMs: 60 * 60_000, failedRetries: 3 } as const;
export interface TopupState {
  status: 'never' | 'running' | 'partial' | 'done' | 'failed'; day: string; since: string; phase: 'opps' | 'changes' | 'leads' | 'done';
  oppSkip: number; chgSkip: number; opps: number; changes: number; startedAt: string; finishedAt: string; lastDoneAt: string; error: string; tries: number;
}
const EMPTY_TOPUP: TopupState = { status: 'never', day: '', since: '', phase: 'opps', oppSkip: 0, chgSkip: 0, opps: 0, changes: 0, startedAt: '', finishedAt: '', lastDoneAt: '', error: '', tries: 0 };
export async function readTopup(db: Db): Promise<{ state: TopupState; at: number }> {
  await ensureSalesHistory(db);
  const r = (await db.query(`SELECT value, updated_at FROM hq_sales_history_state WHERE key='topup'`)).rows[0];
  return { state: { ...EMPTY_TOPUP, ...(r?.value ?? {}) }, at: r ? new Date(r.updated_at).getTime() : 0 };
}
async function saveTopup(db: Db, s: TopupState) {
  await db.query(`INSERT INTO hq_sales_history_state (key, value) VALUES ('topup', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(s)]);
}
const nyHour = (t: number) => Number(new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })) % 24;

export interface TopupDeps { db: Db; close: Pick<CloseClient, 'opportunitiesUpdatedPage' | 'statusChangesPage' | 'leadDetail'>; now?: number; pacing?: (ms: number) => Promise<void>; limits?: Partial<{ pageSize: number; pagesPerRun: number; paceMs: number; leadReads: number }> }
/** One top-up run: what changed in Close since the last one, bounded and paced; goes on from its cursor. */
export async function topupRun(x: TopupDeps): Promise<TopupState> {
  await ensureSalesHistory(x.db);
  const L = { pageSize: SALES_HISTORY.pageSize, pagesPerRun: SALES_TOPUP.pagesPerRun, paceMs: SALES_HISTORY.paceMs, leadReads: SALES_TOPUP.leadReads, ...(x.limits ?? {}) };
  const now = x.now ?? Date.now();
  const pace = x.pacing ?? sleep;
  const back = await readBackfill(x.db);
  if (back.status !== 'done') throw new PermanentError('the sales history backfill is not done yet: the top-up starts after it');
  let { state: s } = await readTopup(x.db);
  if (s.status !== 'partial' && s.status !== 'running') {
    // A new top-up: everything changed since the last good one (or the backfill's end), with a day of overlap.
    const base = Date.parse(s.lastDoneAt || back.finishedAt || back.startedAt) || now - DAY;
    s = { ...EMPTY_TOPUP, lastDoneAt: s.lastDoneAt, tries: s.day === nyDay(now) ? s.tries : 0, status: 'running', day: nyDay(now), since: new Date(base - SALES_TOPUP.overlapDays * DAY).toISOString(), startedAt: new Date(now).toISOString() };
  }
  s = { ...s, status: 'running', error: '' };
  await saveTopup(x.db, s);
  const fromCreated = Date.parse(`${back.from}T00:00:00.000Z`);
  let pages = 0;
  try {
    while (s.phase === 'opps' && pages < L.pagesPerRun) {
      if (pages) await pace(L.paceMs);
      const r = await x.close.opportunitiesUpdatedPage(s.since, s.oppSkip, L.pageSize); pages++;
      // Only deals inside the history's own window (created since the backfill's start day).
      await upsertOpps(x.db, r.opps.filter((o) => !(Date.parse(o.created) < fromCreated)));
      s = { ...s, oppSkip: s.oppSkip + L.pageSize, opps: s.opps + r.opps.length, phase: r.hasMore ? 'opps' : 'changes' };
      await saveTopup(x.db, s);
    }
    while (s.phase === 'changes' && pages < L.pagesPerRun) {
      if (pages) await pace(L.paceMs);
      const r = await x.close.statusChangesPage(s.since, s.chgSkip, L.pageSize); pages++;
      await upsertChanges(x.db, r.changes);
      s = { ...s, chgSkip: s.chgSkip + L.pageSize, changes: s.changes + r.changes.length, phase: r.hasMore ? 'changes' : 'leads' };
      await saveTopup(x.db, s);
    }
    if (s.phase === 'leads') {
      // Newly won deals: their contact emails (a few small reads), as the backfill does.
      const won = (await x.db.query(`SELECT opp_id, lead_id FROM hq_sales_history WHERE status_type='won' AND emails='[]'::jsonb ORDER BY won DESC LIMIT $1`, [L.leadReads])).rows;
      for (const r of won) {
        if (pages >= L.pagesPerRun) break;
        if (pages) await pace(L.paceMs);
        const lead = await x.close.leadDetail(r.lead_id).catch(() => null); pages++;
        const emails = [...new Set((lead?.contacts ?? []).flatMap((c) => c.emails))].slice(0, 20);
        await x.db.query(`UPDATE hq_sales_history SET emails=$2 WHERE lead_id=$1`, [r.lead_id, JSON.stringify(emails.length ? emails : ['-'])]);
      }
      s = { ...s, phase: 'done' };
    }
    s = s.phase === 'done' ? { ...s, status: 'done', finishedAt: new Date(now).toISOString(), lastDoneAt: s.startedAt } : { ...s, status: 'partial' };
  } catch (e) {
    s = { ...s, status: 'failed', error: String((e as Error).message ?? e).slice(0, 300) };
  }
  await saveTopup(x.db, s);
  return s;
}
export type AutoTopup = { queued: true; jobId: number } | { queued: false; why: 'no_close' | 'backfill' | 'active' | 'today' | 'too_early' | 'retry_later' | 'stopped' | 'running' | 'race' };
/**
 * One look (the scheduler's minute tick): queue ONE top-up once a day after the backfill is done; the next run of a
 * partial one at once; a failed one after an hour (3 a day at most). Reads HQ's own tables and jobs, never Close.
 */
export async function autoTopup(db: Db, opts: { closeConnected: boolean; now?: number }): Promise<AutoTopup> {
  if (!opts.closeConnected) return { queued: false, why: 'no_close' };
  const now = opts.now ?? Date.now();
  if ((await readBackfill(db)).status !== 'done') return { queued: false, why: 'backfill' };
  const active = (await db.query(`SELECT 1 FROM jobs WHERE kind=$1 AND status IN ('queued','running') LIMIT 1`, [SALES_HISTORY_STAGE])).rows[0];
  if (active) return { queued: false, why: 'active' };
  const { state: s, at } = await readTopup(db);
  const today = nyDay(now);
  if (s.status === 'running' && now - at < SALES_HISTORY_AUTO.staleMs) return { queued: false, why: 'running' };
  if (s.status === 'failed' && s.day === today) {
    if (s.tries >= SALES_TOPUP.failedRetries) return { queued: false, why: 'stopped' };
    if (now - at < SALES_TOPUP.failedRetryMs) return { queued: false, why: 'retry_later' };
  } else if (s.status !== 'partial' && s.status !== 'running') {
    if (s.day === today && s.status === 'done') return { queued: false, why: 'today' };
    if (nyHour(now) < SALES_TOPUP.hourNy) return { queued: false, why: 'too_early' };
  }
  const def = { deadlineMs: 15 * 60_000, maxAttempts: 2 };
  const q = await enqueue(db, { kind: SALES_HISTORY_STAGE, recordId: 'sales-history', input: { topup: true }, requestId: `sales-history:topup:${today}:${s.tries}:${s.status === 'partial' ? s.oppSkip + s.chgSkip : 0}:${now}`, dryRun: false, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
  if (q.status !== 'queued') return { queued: false, why: 'race' };
  if (s.status === 'failed') await saveTopup(db, { ...s, tries: s.tries + 1 });
  return { queued: true, jobId: Number(q.job.id) };
}

/** sales.history: one bounded run. While Close has more, the scheduler's next tick (within a minute) queues the next run. Reads Close only. */
export const salesHistoryStage: Stage = async (ctx) => {
  if (!ctx.cfg.closeApiKey) throw new PermanentError('no CLOSE_API_KEY on the server');
  const close = createCloseClient(ctx.cfg.closeApiKey)!;
  if (ctx.job.input?.topup === true) {
    const t = await topupRun({ db: ctx.db, close });
    await ctx.log('sales history top-up', { status: t.status, phase: t.phase, opps: t.opps, changes: t.changes });
    return { topup: true, status: t.status, opps: t.opps, changes: t.changes, since: t.since, ...(t.error ? { error: t.error } : {}) };
  }
  const s = await backfillRun({ db: ctx.db, close, jobId: ctx.job.id }, { restart: ctx.job.input?.restart === true });
  await ctx.log('sales history', { status: s.status, phase: s.phase, opps: s.opps, changes: s.changes, runs: s.runs });
  // (Queuing the next run from inside this job never worked: the job is still running, so the one-active-job rule refused it.)
  return { status: s.status, opps: s.opps, changes: s.changes, runs: s.runs, ...(s.error ? { error: s.error } : {}) };
};

// ---------- Mark past deals Won: the catch-up that makes Close and Sales Data match (Cole, owner-confirmed) ----------
// Round 9 marked Sales Data only. 2026-11-29 (Alex: signed contract = Won in Close and Airtable, always the same):
// the list now holds the mismatches EITHER way, and on the owner's confirm each ticked deal gets Won on whichever
// side is missing it:
//   side 'airtable': Won in Close (or signed in HQ), not Won in Sales Data → the four Won fields (wonPatch);
//   side 'close':    signed / Won in Sales Data, its Close opportunity still open → that opportunity to Won (its status only);
//   side 'both':     signed in HQ, Won on neither side.
// The Close side comes from the history read from Close (Read history from Close); it is re-checked live in Close
// before the write (signedWon.closeWonPlan: one open opportunity, one Won status; never guessed).
export type WonSide = 'airtable' | 'close' | 'both';
export interface WonCandidate {
  /** What the owner ticks: the Sales Data record id, or "opp:<Close opportunity>" when there is no row to change. */
  key: string;
  recordId: string; label: string; company: string; source: 'close' | 'signed' | 'airtable';
  /** Which side gets Won on confirm. */
  side: WonSide;
  /** The won day that would be written (Close's won date, else the signing day). */
  wonDay: string; why: string; changes: WonChange[]; oppId: string;
  /** The Close opportunity to set Won (side close / both) and its lead; '' otherwise. */
  closeOpp: string; closeLead: string;
  /** The exact Sales Data fields to write (wonPatch: Stage, Deal Closed?, Deal Closed Date, Offer Amount only). Never sent to the browser. */
  fields: Record<string, unknown>;
  /** Not selectable: no single Sales Data row, or no single open Close opportunity (Cole fixes it first). */
  blocked: string;
}
type CloseSide = { kind: 'none' } | { kind: 'ok' } | { kind: 'mark'; oppId: string; leadId: string; note: string } | { kind: 'blocked'; note: string };
/** The Close side of a deal that is Won (signed, or Won in Sales Data), from the history read from Close. Pure. */
export function closeSideOf(d: { closeLead?: string; email?: string; company?: string }, history: HistoryRow[], marked: Set<string>): CloseSide {
  if (!history.length) return { kind: 'none' };
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
  let leads: string[] = d.closeLead ? [d.closeLead] : [];
  const email = (d.email ?? '').trim().toLowerCase();
  if (!leads.length && email) leads = uniq(history.filter((h) => h.emails.includes(email)).map((h) => h.leadId));
  if (!leads.length) {
    const key = companyKey(d.company ?? '');
    if (key.length >= 3) leads = uniq(history.filter((h) => h.leadName && companyKey(h.leadName) === key).map((h) => h.leadId));
  }
  if (!leads.length) return { kind: 'none' };
  if (leads.length > 1) return { kind: 'blocked', note: `${leads.length} Close leads match "${d.company || email}": not guessed.` };
  const opps = history.filter((h) => h.leadId === leads[0]);
  if (!opps.length) return { kind: 'none' };
  if (opps.some((h) => h.statusType === 'won' || marked.has(`opp:${h.oppId}`))) return { kind: 'ok' };
  const open = opps.filter((h) => h.statusType === 'active');
  if (open.length === 1) return { kind: 'mark', oppId: open[0].oppId, leadId: leads[0], note: `Close: "${open[0].status || 'open'}" → Won.` };
  return { kind: 'blocked', note: open.length ? `${open.length} open opportunities on the Close lead: not guessed.` : `Close has it as ${opps.map((h) => `"${h.status || h.statusType}"`).join(', ')}: not changed (a person decides).` };
}
/**
 * Past deals that are Won on one side only. Close first: each won opportunity matched to its Sales Data row the
 * same way the sync does (contact email, then company; never guessed). Then deals signed in HQ (Dulcy Sign or an
 * old agreement): their Sales Data row and their Close opportunity. Then deals Won in Sales Data whose Close
 * opportunity is still open. Pure.
 */
export function wonCandidates(history: HistoryRow[], salesRecs: AirtableRecord[], deals: (Pick<Deal, 'salesRec' | 'name' | 'company' | 'stages' | 'signedDay' | 'money'> & Partial<Pick<Deal, 'email' | 'closeLead'>>)[], marked: Set<string>): WonCandidate[] {
  const rows: SalesRow[] = salesRecs.map(salesRowOf);
  const out: WonCandidate[] = []; const seen = new Set<string>();
  const base = { closeOpp: '', closeLead: '', side: 'airtable' as WonSide };
  for (const h of history.filter((x) => x.statusType === 'won').sort((a, b) => b.won.localeCompare(a.won))) {
    const name = h.leadName || h.contact || h.oppId;
    const m = matchSalesRow({ name, emails: h.emails.filter((e) => e !== '-') }, rows);
    const wonDay = dayOf(h.won) || dayOf(h.created);
    if (m.kind !== 'match') {
      if (!seen.has(`opp:${h.oppId}`)) { seen.add(`opp:${h.oppId}`); out.push({ ...base, key: `opp:${h.oppId}`, recordId: '', label: name, company: h.leadName, source: 'close', wonDay, why: `Won in Close ${wonDay}.`, changes: [], fields: {}, oppId: h.oppId, blocked: m.note }); }
      continue;
    }
    if (seen.has(m.row.id) || marked.has(m.row.id)) continue;
    const p = wonPatch(m.row, { won: wonDay, value: h.value, valuePeriod: h.valuePeriod });
    seen.add(m.row.id);
    if (!p.changes.length) continue;
    out.push({ ...base, key: m.row.id, recordId: m.row.id, label: m.row.label, company: m.row.company, source: 'close', wonDay, why: `Won in Close ${wonDay}. ${m.note}`, changes: p.changes, fields: p.fields, oppId: h.oppId, blocked: '' });
  }
  for (const d of deals) {
    if (!d.stages.signed) continue;
    const rec = d.salesRec ? salesRecs.find((r) => r.id === d.salesRec) : undefined;
    const row = rec ? salesRowOf(rec) : null;
    if (row && (seen.has(row.id) || marked.has(row.id))) continue;
    const p = row ? wonPatch(row, { won: d.signedDay, value: d.money?.monthly ?? null, valuePeriod: 'monthly' }) : null;
    const needsSales = !!p && p.changes.length > 0;
    const cs = closeSideOf(d, history, marked);
    const needsClose = cs.kind === 'mark';
    if (row) seen.add(row.id);
    if (!needsSales && !needsClose) {
      // Won in Sales Data, Close not clear: listed (cannot be ticked) so the mismatch is seen.
      if (cs.kind === 'blocked' && row && !seen.has(`blk:${row.id}`)) { seen.add(`blk:${row.id}`); out.push({ ...base, key: `blk:${row.id}`, recordId: row.id, label: row.label, company: row.company || d.company, source: 'airtable', side: 'close', wonDay: d.signedDay, why: `Won in ${d.signedDay ? `HQ (signed ${d.signedDay})` : 'Sales Data'}, not in Close.`, changes: [], fields: {}, oppId: '', blocked: cs.note }); }
      continue;
    }
    const signedText = d.signedDay ? `Signed ${d.signedDay}` : 'Won in Sales Data';
    const why = [needsSales ? `${signedText}; not Won in Sales Data.` : `${signedText}; Sales Data has it as Won.`,
      needsClose ? `Not Won in Close (${cs.note.replace(/^Close: /, '')})` : cs.kind === 'blocked' ? `Close: ${cs.note}` : cs.kind === 'none' ? 'Close: no lead found in the history read from Close.' : 'Already Won in Close.'].join(' ');
    const side: WonSide = needsSales && needsClose ? 'both' : needsClose ? 'close' : 'airtable';
    const key = row ? row.id : `opp:${(cs as { oppId: string }).oppId}`;
    if (seen.has(key) && !row) continue;
    seen.add(key);
    out.push({
      key, recordId: row?.id ?? '', label: row?.label ?? (d.company || d.name), company: row?.company || d.company, source: d.signedDay ? 'signed' : 'airtable', side,
      wonDay: d.signedDay, why, changes: needsSales ? p!.changes : [], fields: needsSales ? p!.fields : {}, oppId: '',
      closeOpp: needsClose ? cs.oppId : '', closeLead: needsClose ? cs.leadId : '', blocked: '',
    });
  }
  return out;
}
export async function markedRecords(db: Db): Promise<Set<string>> {
  await ensureSalesHistory(db);
  return new Set((await db.query(`SELECT record_id FROM hq_sales_won_marks`)).rows.map((r) => r.record_id));
}
export interface MarkResult { marked: { recordId: string; key: string; label: string; line: string }[]; refused: { recordId: string; why: string }[]; failed: { recordId: string; why: string }[] }
/**
 * Mark the owner's ticked deals Won on the side that is missing it. Only deals that are on the candidate list
 * right now (recomputed here, never trusted from the browser), only the Won fields wonPatch allows in Sales Data,
 * only the opportunity's status in Close (re-checked live first), at most markMax a press.
 */
export async function markWonBulk(x: {
  db: Db; cfg: Pick<Config, 'airtableApiKey' | 'airtableBaseId' | 'airtableBaseUrl'>; at: { update: (t: string, id: string, f: Record<string, unknown>) => Promise<unknown> };
  close?: Pick<CloseClient, 'leadOpportunities' | 'pipelines' | 'markOpportunityWon'> | null;
  candidates: WonCandidate[]; ids: string[]; by: string; pacing?: (ms: number) => Promise<void>; activityAt?: Parameters<typeof logActivity>[2];
}): Promise<MarkResult> {
  await ensureSalesHistory(x.db);
  const res: MarkResult = { marked: [], refused: [], failed: [] };
  const want = [...new Set(x.ids.filter((i) => /^rec[A-Za-z0-9]{14}$/.test(i) || /^opp:oppo_[A-Za-z0-9]+$/.test(i)))];
  const pace = x.pacing ?? sleep;
  let pipelines: Awaited<ReturnType<CloseClient['pipelines']>> | null = null;
  for (const id of want) {
    const c = x.candidates.find((k) => k.key === id && !k.blocked);
    if (!c) { res.refused.push({ recordId: id, why: 'not on the list of deals to mark Won (already Won on both sides, or not clear which record)' }); continue; }
    if (res.marked.length + res.failed.length >= SALES_HISTORY.markMax) { res.refused.push({ recordId: id, why: `at most ${SALES_HISTORY.markMax} a press: press again for the rest` }); continue; }
    if (res.marked.length + res.failed.length) await pace(SALES_HISTORY.markPaceMs);
    const lines: string[] = [];
    // Close first (re-checked live): only the opportunity's status, to its pipeline's Won status.
    if (c.side !== 'airtable') {
      if (!x.close) { res.failed.push({ recordId: id, why: 'Close is not connected on this server (CLOSE_API_KEY): Close was not changed' }); continue; }
      try {
        const { closeWonPlan } = await import('./signedWon.js');
        pipelines ??= await x.close.pipelines();
        const plan = closeWonPlan(await x.close.leadOpportunities(c.closeLead), pipelines, c.closeOpp);
        if (plan.kind === 'skip') { res.failed.push({ recordId: id, why: `Close not changed: ${plan.note}` }); continue; }
        if (plan.kind === 'mark') await x.close.markOpportunityWon(plan.opp.id, plan.statusId);
        lines.push(plan.kind === 'mark' ? `Close ${plan.note}` : `Close: ${plan.note}`);
        await x.db.query(`INSERT INTO hq_sales_won_marks (record_id, opp_id, won_day, source, label, changes, marked_by) VALUES ($1,$2,$3,'close',$4,'[]',$5) ON CONFLICT (record_id) DO UPDATE SET marked_by=EXCLUDED.marked_by, marked_at=now()`,
          [`opp:${c.closeOpp}`, c.closeOpp, c.wonDay, c.label.slice(0, 200), x.by.slice(0, 80)]);
      } catch (e) { res.failed.push({ recordId: id, why: `Close did not take the change: ${String((e as Error).message ?? e).slice(0, 200)}` }); continue; }
    }
    if (c.side !== 'close') {
      const fields = { ...c.fields };
      for (const k of Object.keys(fields)) if (!(Object.values(WON_FIELDS) as string[]).includes(k)) throw new Error(`mark won may not write ${k}`);
      try { await x.at.update(SALES_T, c.recordId, fields); }
      catch (e) { res.failed.push({ recordId: id, why: `${lines.length ? `${lines.join(' ')} But ` : ''}the record did not take the change: ${String((e as Error).message ?? e).slice(0, 200)}` }); continue; }
      lines.push(`Sales Data: ${c.changes.map((ch) => `${ch.field} ${ch.from || 'empty'} → ${ch.to}`).join(', ')}`);
      await x.db.query(`INSERT INTO hq_sales_won_marks (record_id, opp_id, won_day, source, label, changes, marked_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (record_id) DO UPDATE SET opp_id=EXCLUDED.opp_id, won_day=EXCLUDED.won_day, source=EXCLUDED.source, label=EXCLUDED.label, changes=EXCLUDED.changes, marked_by=EXCLUDED.marked_by, marked_at=now()`,
        [c.recordId, c.oppId, c.wonDay, c.source, c.label.slice(0, 200), JSON.stringify(c.changes), x.by.slice(0, 80)]);
    }
    const line = lines.join(' · ');
    res.marked.push({ recordId: c.recordId, key: c.key, label: c.label, line });
    const where = c.side === 'both' ? 'in Close and Sales Data' : c.side === 'close' ? 'in Close' : 'in Sales Data';
    await logActivity(x.cfg, { event: `Cole marked a past deal Won ${where} (confirmed by ${x.by}): ${c.label}`.slice(0, 250), type: 'Step done', agent: 'Cole', details: `${c.recordId ? `Sales Data "${c.label}" (${c.recordId})` : c.label}${c.closeOpp ? `, Close opportunity ${c.closeOpp}` : ''}: ${line}\n${c.why}` }, x.activityAt);
  }
  return res;
}
