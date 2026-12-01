// HQ Inbox → Stats (Alex 2026-11-30: "where inside the inbox can I see our reply statistics? Human replies vs AI
// replies, positive replies, awaiting first reply, how long it takes to reply, how many we respond to within 15
// minutes, how many touches per meeting"). Read only, real data only; what the data cannot say is UNKNOWN.
//
// Fixed the same day after Alex's live test ("Meetings booked 0" with 20 meetings lower on the same page, "Touches
// per meeting UNKNOWN", "Median to first reply 5.5 days", "0% answered within 15 min": "that's so not true… is this
// real or not filtered in properly?"). What was wrong, and what it is now:
//   • Meetings: the page read only "Meeting Booked At", which is empty on every Emails row (checked live 2026-11-30:
//     0 rows). Now the one booking rule HQ uses everywhere (atlas.bookedAt: Meeting Booked At, else Date of Call
//     Booked, else the last reply on a WON / booked row), on the same New York days and the same clients as the
//     "Emails per meeting" breakdown, so the two numbers are the same number (meetingsIn, tested).
//   • The read: one Airtable read capped at 8,000 conversations, while the last 120 days hold 16,035, so half the
//     window was missing. Now a Postgres copy of only these columns (hq_stats_convs), synced by Last Modified.
//   • Speed and touches: they came from the engine's send log only (it starts 2026-11-2x and never sees a reply
//     typed in EmailBison). Now each conversation's real message times from EmailBison (replyThreads.ts), backfilled;
//     the send log only says WHO pressed send.
//   • Load: the numbers are computed every 5 minutes in the background (statsWarm.ts) and the page reads the copy.
// Sources:
//   • Airtable Emails (copied into hq_stats_convs): Latest Reply Time, Last Email Sent, Lead Status / Reply Agent
//     Intent, Pipeline Stage, Opportunity Status, Meeting Booked At, Date of Call Booked, workspace, reply id.
//   • hq_reply_threads: each conversation's prospect and our message times (EmailBison).
//   • sean_drafts: every prospect reply Echo looked at (record + reply time): earlier replies on the same conversation.
//   • jobs: every reply the engine sent (reply.send, succeeded, a real EmailBison id). `input.via` says how it was
//     approved (auto-send / Slack / Airtable) and `request_id` the button. hq_draft_events: who pressed it in HQ.
//   • The live Inbox read (cachedInbox) for what waits right now.
//   • Emails per interested lead / per meeting: EmailBison's campaign emails sent in the same days (Clients custom-range
//     read, read only) ÷ its interested count / the meetings booked counted here.
import { canonAgent } from '../activity.js';
import type { Db } from '../db/pool.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { EMAILS, EF, RA, BK, val, wsRecordOf } from '../agents/emailsFields.js';
import { shortClient } from '../agents/ada.js';
import { bookedAt as atlasBookedAt } from '../agents/atlas.js';
import { clientKey } from './clients.js';
import type { HqAirtable } from './decisions.js';
import { XF, cachedInbox, workspaceNames, type InboxRow } from './inbox.js';
import { bookedDayOf, customResults, type BisonStatsFn, type CustomResults } from './clientProfit.js';
import { addDays, nyDate } from './tasks.js';
import { loadThreads, threadSig, type StoredThread } from './replyThreads.js';

export const STATS_PERIODS = [7, 30, 90] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];
export const STATS_LIMITS = {
  readDays: 120, read: 30_000, cacheMs: 5 * 60_000, bookedSendGraceMs: 3_600_000,
  /** A full re-read of the 120 days (catches rows that left the window) this often; in between, only changed rows. */
  fullEveryMs: 6 * 3_600_000,
  /** An incremental read looks back this much further than the last sync (clock skew, slow writes). */
  overlapMs: 3 * 60_000,
  /** One of our messages this close to an engine send is that send (EmailBison's time vs the job's). */
  sameSendMs: 5 * 60_000,
} as const;
const DAY = 86_400_000;
const POSITIVE_INTENT = ['Interested', 'Meeting Request', 'Info Request'];
const POSITIVE_STATUS = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
/** The reply types someone must answer (Echo drafts these for every client): the speed numbers count only these. */
const ANSWER_INTENT = [...POSITIVE_INTENT, 'Cost Objection', 'Process Objection'];
const BOOKED = ['Booked Meeting', 'Completed Meeting', 'Closed Deal'];

export interface StatsConv {
  id: string; clientKey: string; client: string;
  /** EmailBison workspace id ('' = unknown) and the prospect's latest reply id (for the thread read). */
  ws?: string; replyId?: string;
  /** The prospect's newest message (ISO, '' = none). */
  at: string;
  positive: boolean; needsAnswer: boolean; lastSentByUs: boolean; handedToClient: boolean;
  /** When the meeting was booked by HQ's one rule (atlas.bookedAt: an ISO time or a plain date; '' = not booked). */
  bookedAt: string;
  /** Booked (WON / booked stage) but no date anywhere: not counted as a meeting. */
  bookedNoDate: boolean;
}
export type SendWho = 'auto' | 'approved' | 'person';
export interface StatsSend { record: string; at: string; who: SendWho; by: string }
export interface StatsSource {
  convs: StatsConv[];
  /** Every prospect reply time Echo saw, per conversation (ISO). */
  replyTimes: Map<string, string[]>;
  sends: StatsSend[];
  /** The oldest send in the engine's log (ISO, '' = none): before it, who sent is UNKNOWN. */
  sendLogFrom: string;
  /** Each conversation's real message times from EmailBison (absent = not read yet). */
  threads?: Map<string, { prospect: string[]; ours: string[] }>;
  readAt: string; truncated: boolean;
}
/**
 * Which conversations a view counts. One client: its EmailBison workspaces (every number). All clients (`all`): every
 * conversation, but the meetings only in the active clients' workspaces, the same clients the Emails-per breakdown reads.
 */
export interface StatsScope { ws?: Set<string>; all?: boolean }

export const STATS_READ = [...new Set([EF.latestReplyAt, EF.lastSent, EF.leadStatus, RA.intent, EF.stage, EF.workspace, RA.clients, RA.wsRecord, XF.meetingBookedAt, BK.callDate, BK.opportunity, EF.clientHandling, RA.ownership, EF.dnc, EF.replyId])];
export function statsFormula(days: number = STATS_LIMITS.readDays): string {
  const recent = (f: string) => `IS_AFTER({${f}},DATEADD(NOW(),-${days},'days'))`;
  return `OR(${recent('Latest Reply Time')},${recent('Meeting Booked At')},${recent('Date of Call Booked')})`;
}

/** atlas.bookedAt reads fields by name; the stats copy keeps field ids. Pure. */
export function bookedAtOf(f: Record<string, unknown>): string {
  return atlasBookedAt({ fields: {
    'Meeting Booked At': val(f[XF.meetingBookedAt]), 'Date of Call Booked': val(f[BK.callDate]), 'Opportunity Status': val(f[BK.opportunity]),
    'Pipeline Stage': val(f[EF.stage]), 'Latest Reply Time': val(f[EF.latestReplyAt]),
  } } as any);
}

/** One Emails row → a conversation for the numbers. Pure. */
export function toConv(id: string, f: Record<string, unknown>, names: { rec: Map<string, string>; bison: Map<string, string> }): StatsConv {
  const ws = names.rec.get(wsRecordOf(f)) || names.bison.get(val(f[EF.workspace])) || '';
  const intent = val(f[RA.intent]), status = val(f[EF.leadStatus]);
  const bookedAt = bookedAtOf(f);
  const won = val(f[BK.opportunity]) === 'WON' || BOOKED.includes(val(f[EF.stage]));
  return {
    id, clientKey: ws ? clientKey(ws) : '', client: ws ? shortClient(ws) : 'No client', ws: val(f[EF.workspace]), replyId: val(f[EF.replyId]), at: val(f[EF.latestReplyAt]),
    positive: POSITIVE_INTENT.includes(intent) || (!intent && POSITIVE_STATUS.includes(status)) || (POSITIVE_STATUS.includes(status) && !['Not Interested', 'Do Not Contact', 'Out of Office', 'Automatic Reply'].includes(intent)),
    needsAnswer: ANSWER_INTENT.includes(intent) || POSITIVE_STATUS.includes(status),
    lastSentByUs: val(f[EF.lastSent]) === 'Last Email Sent By Dulcy',
    handedToClient: f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff',
    bookedAt, bookedNoDate: !bookedAt && won,
  };
}

/** Who sent one engine reply, from the job and the HQ press (if any). Pure. */
export function sendWho(job: { via: string; requestId: string }, press?: { kind: string; by: string; role: string }): { who: SendWho; by: string } {
  if (/auto/i.test(job.via)) return { who: 'auto', by: 'Echo (auto-send)' };
  const action = job.requestId.startsWith('send:') ? job.requestId.split(':')[2] ?? '' : '';
  // The old agent name (Sean) reads as Echo everywhere a user looks (2026-12-01).
  if (press) return { who: press.kind === 'edit_sent' ? 'person' : 'approved', by: canonAgent(press.by || 'HQ') };
  const where = /slack/i.test(job.via) ? 'Slack' : /airtable/i.test(job.via) ? 'outside HQ' : 'UNKNOWN';
  return { who: action === 'Send Edited Reply' ? 'person' : 'approved', by: where };
}

// ---------- the Postgres copy of the Emails columns (hq_stats_convs) ----------
const state = async (db: Db, k: string) => String((await db.query(`SELECT v FROM hq_stats_state WHERE k=$1`, [k])).rows[0]?.v ?? '');
const setState = (db: Db, k: string, v: string) => db.query(`INSERT INTO hq_stats_state (k, v, at) VALUES ($1,$2,now()) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=now()`, [k, v]);
async function upsertConvs(db: Db, recs: AirtableRecord[]): Promise<void> {
  for (let i = 0; i < recs.length; i += 1000) {
    const part = recs.slice(i, i + 1000);
    await db.query(
      `INSERT INTO hq_stats_convs (record_id, fields, latest_at, synced_at)
       SELECT r, f, CASE WHEN l = '' THEN NULL ELSE l::timestamptz END, now() FROM unnest($1::text[], $2::jsonb[], $3::text[]) AS x(r, f, l)
       ON CONFLICT (record_id) DO UPDATE SET fields=EXCLUDED.fields, latest_at=EXCLUDED.latest_at, synced_at=now()`,
      [part.map((r) => r.id), part.map((r) => JSON.stringify(r.fields)), part.map((r) => { const t = Date.parse(val(r.fields[EF.latestReplyAt])); return Number.isFinite(t) ? new Date(t).toISOString() : ''; })]);
  }
}
/**
 * Bring the copy up to date: the whole 120 days when it is empty or every 6 hours (rows that left the window go),
 * else only the rows Airtable changed since the last sync (a page or two). Returns what was read.
 */
export async function syncStatsConvs(at: Pick<HqAirtable, 'list'>, db: Db, now = Date.now(), force = false): Promise<{ mode: 'full' | 'changed'; rows: number; truncated: boolean }> {
  const fullAt = Date.parse(await state(db, 'convs_full_at'));
  const lastAt = Date.parse(await state(db, 'convs_sync_at'));
  const started = new Date(now).toISOString();
  if (force || !Number.isFinite(fullAt) || now - fullAt > STATS_LIMITS.fullEveryMs || !Number.isFinite(lastAt)) {
    const recs = await at.list(EMAILS, statsFormula(), STATS_READ, STATS_LIMITS.read);
    await upsertConvs(db, recs);
    // Rows no longer in the window (or deleted in Airtable) leave the copy; a truncated read deletes nothing.
    const truncated = recs.length >= STATS_LIMITS.read;
    if (!truncated) await db.query(`DELETE FROM hq_stats_convs WHERE NOT (record_id = ANY($1::text[]))`, [recs.map((r) => r.id)]);
    await setState(db, 'convs_full_at', started); await setState(db, 'convs_sync_at', started); await setState(db, 'convs_truncated', truncated ? '1' : '');
    return { mode: 'full', rows: recs.length, truncated };
  }
  const since = new Date(lastAt - STATS_LIMITS.overlapMs).toISOString();
  const recs = await at.list(EMAILS, `AND(${statsFormula()},IS_AFTER(LAST_MODIFIED_TIME(),'${since}'))`, STATS_READ, STATS_LIMITS.read);
  await upsertConvs(db, recs);
  await setState(db, 'convs_sync_at', started);
  return { mode: 'changed', rows: recs.length, truncated: (await state(db, 'convs_truncated')) === '1' };
}

let cache: { at: number; data: Promise<StatsSource> } | null = null;
export function _resetStatsCache() { cache = null; }

/** Everything the numbers need, from the copy and the database (the copy is synced first), kept 5 minutes. */
export function statsSource(at: Pick<HqAirtable, 'list'>, db: Db, refresh = false, now = Date.now()): Promise<StatsSource> {
  if (cache && now - cache.at < (refresh ? 15_000 : STATS_LIMITS.cacheMs)) return cache.data;
  const data = (async (): Promise<StatsSource> => {
    const since = new Date(now - STATS_LIMITS.readDays * DAY);
    const sync = await syncStatsConvs(at, db, now, false);
    const [rows, names, jobs, presses, seen, first, threads] = await Promise.all([
      db.query(`SELECT record_id, fields FROM hq_stats_convs`),
      workspaceNames(at),
      db.query(`SELECT record_id, request_id, input->>'via' AS via, updated_at FROM jobs
                WHERE kind='reply.send' AND status='succeeded' AND NOT dry_run AND (result->>'sentReplyId') IS NOT NULL AND updated_at >= $1`, [since]),
      db.query(`SELECT email_record, kind, by_name, by_role, created_at FROM hq_draft_events WHERE kind IN ('sent','edit_sent') AND created_at >= $1 ORDER BY id`, [new Date(since.getTime() - DAY)]),
      db.query(`SELECT email_record, reply_at FROM sean_drafts WHERE created_at >= $1`, [new Date(since.getTime() - 30 * DAY)]),
      db.query(`SELECT min(updated_at) AS t FROM jobs WHERE kind='reply.send' AND status='succeeded' AND NOT dry_run AND (result->>'sentReplyId') IS NOT NULL`),
      loadThreads(db),
    ]);
    const convs = (rows.rows as any[]).map((r) => toConv(String(r.record_id), r.fields ?? {}, names));
    const pressBy = new Map<string, { kind: string; by: string; role: string; at: number }[]>();
    for (const p of presses.rows as any[]) {
      const l = pressBy.get(p.email_record) ?? [];
      l.push({ kind: p.kind, by: String(p.by_name || ''), role: String(p.by_role || ''), at: new Date(p.created_at).getTime() });
      pressBy.set(p.email_record, l);
    }
    const sends: StatsSend[] = (jobs.rows as any[]).map((j) => {
      const t = new Date(j.updated_at).getTime();
      // The HQ press that queued this send: on the same conversation, within the 30 minutes before it went out.
      const press = (pressBy.get(j.record_id) ?? []).filter((p) => p.at <= t + 60_000 && p.at >= t - 30 * 60_000).pop();
      return { record: String(j.record_id), at: new Date(t).toISOString(), ...sendWho({ via: String(j.via ?? ''), requestId: String(j.request_id ?? '') }, press) };
    });
    const replyTimes = new Map<string, string[]>();
    for (const s of seen.rows as any[]) {
      const t = Date.parse(String(s.reply_at));
      if (!Number.isFinite(t)) continue;
      const l = replyTimes.get(s.email_record) ?? [];
      l.push(new Date(t).toISOString()); replyTimes.set(s.email_record, l);
    }
    // A thread counts only while it matches the row (a row that changed since is read again on the next run).
    const byId = new Map(convs.map((c) => [c.id, c]));
    const fresh = new Map<string, { prospect: string[]; ours: string[] }>();
    for (const [rec, t] of threads as Map<string, StoredThread>) {
      const c = byId.get(rec);
      if (c && !t.error && t.sig === threadSig({ replyId: c.replyId ?? '', at: c.at, lastSentByUs: c.lastSentByUs })) fresh.set(rec, { prospect: t.prospect, ours: t.ours });
    }
    const t0 = (first.rows[0] as any)?.t;
    return { convs, replyTimes, sends, threads: fresh, sendLogFrom: t0 ? new Date(t0).toISOString() : '', readAt: new Date().toISOString(), truncated: sync.truncated };
  })();
  cache = { at: now, data };
  data.catch(() => { if (cache?.data === data) cache = null; });
  return data;
}

export interface Speed { measured: number; answered: number; waiting: number; medianMin: number | null; avgMin: number | null; within15: number; within60: number; pct15: number | null; pct60: number | null; byHand: number; fromBison: number }
export interface InboxStats {
  period: StatsPeriod; client: string; from: string; to: string;
  received: { messages: number; conversations: number };
  positive: { conversations: number; pctOfConversations: number | null };
  sent: { total: number; person: number; auto: number; approved: number; byWho: { by: string; who: SendWho; count: number }[]; byHand: number; inBison: number };
  awaiting: { first: number; next: number; oldestFirstAt: string; oldestFirstMin: number | null; oldestProspect: string; oldestClient: string };
  speed: Speed;
  meetings: { booked: number; noDate: number; touches: number; touchesPerMeeting: number | null; withoutSends: number; fromDay: string; toDay: string };
  /** EmailBison threads read for this view's conversations (the speed numbers' base). */
  threads: { read: number; of: number };
  unknown: string[];
  clients: { key: string; name: string }[];
  readAt: string;
  /** When the background run computed this copy ('' = computed for this request). */
  computedAt?: string;
}

const median = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

/** The New York days of a period: the last `period` days, today included (the same days EmailBison's numbers use). Pure. */
export function periodDays(period: number, now = Date.now()): { fromDay: string; toDay: string } {
  const toDay = nyDate(new Date(now));
  return { fromDay: addDays(toDay, -(period - 1)), toDay };
}
/** The meeting's moment for "touches before it": a plain date counts to the end of that New York day. Pure. */
const bookedMoment = (b: string) => (/^\d{4}-\d{2}-\d{2}$/.test(b) ? Date.parse(`${b}T23:59:59-05:00`) : Date.parse(b));

/**
 * Meetings booked on these New York days in these conversations: ONE rule for the top number and the breakdown
 * (Alex 2026-11-30). In a scope, only its EmailBison workspaces count. Pure.
 */
export function meetingsIn(convs: Pick<StatsConv, 'id' | 'ws' | 'clientKey' | 'bookedAt'>[], fromDay: string, toDay: string, scope?: StatsScope, client = ''): typeof convs {
  return convs.filter((c) => {
    if (scope?.ws) { if (!scope.ws.has(String(c.ws ?? ''))) return false; } else if (client && c.clientKey !== client) return false;
    const d = bookedDayOf(c.bookedAt);
    return !!d && d >= fromDay && d <= toDay;
  });
}

/**
 * The numbers for one period (the last 7 / 30 / 90 days up to now) and one client ('' = all). Pure: everything comes
 * in `src` and `waitingNow` (the live Inbox rows that need a reply now). `scope` = the EmailBison workspaces that make
 * up this view's clients (the meetings count only those, the same as the Emails-per breakdown).
 */
export function computeStats(src: StatsSource, waitingNow: Pick<InboxRow, 'id' | 'clientKey' | 'client' | 'prospect' | 'at' | 'tab' | 'kind'>[], period: StatsPeriod, client: string, now = Date.now(), scope?: StatsScope): InboxStats {
  const from = now - period * DAY;
  const inP = (iso: string) => { const t = Date.parse(iso); return Number.isFinite(t) && t >= from && t <= now; };
  const byId = new Map(src.convs.map((c) => [c.id, c]));
  const inView = (c: StatsConv) => (scope?.ws && !scope.all ? scope.ws.has(String(c.ws ?? '')) : !client || c.clientKey === client);
  const convs = src.convs.filter(inView);
  const ids = new Set(convs.map((c) => c.id));
  const threads = src.threads ?? new Map<string, { prospect: string[]; ours: string[] }>();
  // A send on a conversation outside the read (older than 120 days) has no known client: all-clients view only.
  const sends = src.sends.filter((s) => (client ? ids.has(s.record) : true));
  const sendsBy = new Map<string, StatsSend[]>();
  for (const s of src.sends) { const l = sendsBy.get(s.record) ?? []; l.push(s); sendsBy.set(s.record, l); }
  for (const l of sendsBy.values()) l.sort((a, b) => a.at.localeCompare(b.at));
  const unknown: string[] = [];

  // Every prospect message we know of: EmailBison's thread, Echo's log and the newest one on the row.
  const times = (c: StatsConv) => [...new Set([...(threads.get(c.id)?.prospect ?? []), ...(src.replyTimes.get(c.id) ?? []), ...(c.at ? [new Date(Date.parse(c.at)).toISOString()] : [])].filter((t) => Number.isFinite(Date.parse(t))))].sort();
  /** Our messages: the thread when read (it holds every send, from HQ or typed in EmailBison), else the engine's log. */
  const ours = (c: StatsConv): string[] => threads.get(c.id)?.ours ?? (sendsBy.get(c.id) ?? []).map((s) => s.at);
  let messages = 0;
  const repliedIn = convs.filter((c) => { const n = times(c).filter(inP).length; messages += n; return n > 0; });
  const positive = repliedIn.filter((c) => c.positive).length;

  // Sent through HQ: engine sends in the period, by who. Sent in EmailBison: thread messages of ours no engine send matches.
  const sentIn = sends.filter((s) => inP(s.at));
  const whoMap = new Map<string, { by: string; who: SendWho; count: number }>();
  for (const s of sentIn) { const k = `${s.who}|${s.by}`; const x = whoMap.get(k) ?? { by: s.by, who: s.who, count: 0 }; x.count++; whoMap.set(k, x); }
  let inBison = 0;
  for (const c of convs) {
    const t = threads.get(c.id);
    if (!t) continue;
    const engine = (sendsBy.get(c.id) ?? []).map((s) => Date.parse(s.at));
    inBison += t.ours.filter((o) => inP(o) && !engine.some((e) => Math.abs(e - Date.parse(o)) <= STATS_LIMITS.sameSendMs)).length;
  }
  // Answered outside the engine, with no thread read yet: the prospect wrote in the period, we wrote last, no engine send after.
  const byHandConvs = repliedIn.filter((c) => !threads.has(c.id) && !c.handedToClient && c.lastSentByUs && !(sendsBy.get(c.id) ?? []).some((s) => s.at >= new Date(Date.parse(c.at)).toISOString()));

  // Speed to our first reply: conversations whose FIRST known prospect message is in the period and needs an answer.
  const answerTimes: number[] = [];
  let waiting = 0, byHand = 0, fromBison = 0;
  for (const c of convs) {
    if (!c.needsAnswer || c.handedToClient) continue;
    const first = times(c)[0];
    if (!first || !inP(first)) continue;
    const reply = ours(c).find((o) => o > first);
    if (reply) { answerTimes.push((Date.parse(reply) - Date.parse(first)) / 60_000); if (threads.has(c.id)) fromBison++; }
    else if (c.lastSentByUs) byHand++;
    else waiting++;
  }
  const within15 = answerTimes.filter((m) => m <= 15).length, within60 = answerTimes.filter((m) => m <= 60).length;
  const measured = answerTimes.length + waiting;
  const speed: Speed = {
    measured, answered: answerTimes.length, waiting, byHand, fromBison,
    medianMin: r1(median(answerTimes)), avgMin: r1(answerTimes.length ? answerTimes.reduce((a, b) => a + b, 0) / answerTimes.length : null),
    within15, within60, pct15: pct(within15, measured), pct60: pct(within60, measured),
  };

  // Waiting right now (not period-bound): needs a reply; "first" = we never sent anything on it.
  const needNow = waitingNow.filter((r) => (r.tab === 'nodraft' || (r.tab === 'approve' && r.kind === 'reply')) && (byId.has(r.id) ? ids.has(r.id) : !client || r.clientKey === client));
  const firstNow = needNow.filter((r) => { const c = byId.get(r.id); return !(c ? ours(c).length : sendsBy.get(r.id)?.length) && !c?.lastSentByUs; });
  const firstAt = (r: (typeof firstNow)[number]) => { const c = byId.get(r.id); return (c ? times(c)[0] : '') || r.at; };
  const oldest = [...firstNow].sort((a, b) => firstAt(a).localeCompare(firstAt(b)))[0];

  // Meetings booked on the period's New York days (HQ's one booking rule), and our touches on them up to the booking.
  const { fromDay, toDay } = periodDays(period, now);
  const booked = meetingsIn(src.convs, fromDay, toDay, scope, client) as StatsConv[];
  let touches = 0, withoutSends = 0;
  for (const c of booked) {
    const until = bookedMoment(c.bookedAt) + STATS_LIMITS.bookedSendGraceMs;
    const n = ours(c).filter((o) => Date.parse(o) <= until).length;
    touches += n; if (!n) withoutSends++;
  }
  const noDate = convs.filter((c) => c.bookedNoDate && inP(c.at)).length;
  // Threads read for this view's conversations of the period (answer types and meetings).
  const base = convs.filter((c) => (c.needsAnswer && times(c).some(inP)) || booked.includes(c));
  const read = base.filter((c) => threads.has(c.id)).length, of = base.length;

  if (!src.sendLogFrom) unknown.push('No reply sent by the engine yet: who pressed send is UNKNOWN (the times come from EmailBison).');
  else if (Date.parse(src.sendLogFrom) > from) unknown.push(`HQ's send log starts ${src.sendLogFrom.slice(0, 10)}: who pressed send before that is UNKNOWN (when we replied still comes from EmailBison).`);
  if (of > read) unknown.push(`${of - read} of ${of} conversations are not read from EmailBison yet (the history is read ${60} at a time, every 5 minutes): their speed uses HQ's send log until then.`);
  if (byHandConvs.length) unknown.push(`${byHandConvs.length} conversation${byHandConvs.length === 1 ? ' was' : 's were'} answered in EmailBison and not read yet: when is UNKNOWN until the read.`);
  if (withoutSends) unknown.push(`${withoutSends} of ${booked.length} meeting${booked.length === 1 ? '' : 's'} had no reply of ours before the booking (booked by the client or on a call): they count 0 touches.`);
  if (noDate) unknown.push(`${noDate} conversation${noDate === 1 ? ' is' : 's are'} marked booked with no date anywhere: not counted as meetings.`);
  if (src.truncated) unknown.push(`The records returned ${STATS_LIMITS.read.toLocaleString('en-US')} conversations, the most one read takes: the numbers may be low.`);

  const clientMap = new Map<string, string>();
  for (const c of src.convs) if (c.clientKey && !clientMap.has(c.clientKey)) clientMap.set(c.clientKey, c.client);
  return {
    period, client, from: new Date(from).toISOString(), to: new Date(now).toISOString(),
    received: { messages, conversations: repliedIn.length },
    positive: { conversations: positive, pctOfConversations: pct(positive, repliedIn.length) },
    sent: {
      total: sentIn.length, person: sentIn.filter((s) => s.who === 'person').length, auto: sentIn.filter((s) => s.who === 'auto').length, approved: sentIn.filter((s) => s.who === 'approved').length,
      byWho: [...whoMap.values()].sort((a, b) => b.count - a.count || a.by.localeCompare(b.by)), byHand: byHandConvs.length, inBison,
    },
    awaiting: {
      first: firstNow.length, next: needNow.length - firstNow.length,
      oldestFirstAt: oldest ? firstAt(oldest) : '', oldestFirstMin: oldest && Number.isFinite(Date.parse(firstAt(oldest))) ? Math.round((now - Date.parse(firstAt(oldest))) / 60_000) : null,
      oldestProspect: oldest?.prospect ?? '', oldestClient: oldest?.client ?? '',
    },
    speed,
    meetings: { booked: booked.length, noDate, touches, touchesPerMeeting: booked.length ? Math.round((touches / booked.length) * 10) / 10 : null, withoutSends, fromDay, toDay },
    threads: { read, of },
    unknown,
    clients: [...clientMap].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name)),
    readAt: src.readAt,
  };
}

export interface EmailsPer {
  period: StatsPeriod; client: string; from: string; to: string;
  sent: number | null; interested: number | null; meetings: number | null;
  perInterested: number | null; perMeeting: number | null;
  /** Clients counted, and what could not be read (UNKNOWN). */
  clients: number; unknown: string[]; readAt: string;
  computedAt?: string;
}
/**
 * Emails sent ÷ interested and ÷ meetings for the clients asked ('' = every active client). `meetings` (per client
 * key) = the meetings the top of the page counts (meetingsIn), so both say the same number. Pure.
 */
export function emailsPerOf(r: Pick<CustomResults, 'rows' | 'errors' | 'from' | 'to' | 'readAt'>, period: StatsPeriod, client: string, meetings?: Map<string, number>): EmailsPer {
  const rows = r.rows.filter((x) => !client || x.key === client);
  const got = rows.filter((x) => x.results);
  const unknown: string[] = [];
  if (client && !rows.length) unknown.push('This client has no EmailBison results on record: UNKNOWN.');
  const missing = rows.filter((x) => !x.results);
  if (missing.length) unknown.push(`${missing.length} client${missing.length === 1 ? '' : 's'} not read (${missing.slice(0, 3).map((x) => x.name).join(', ')}${missing.length > 3 ? ', …' : ''}): not counted.`);
  for (const x of rows.filter((x) => x.results && x.note)) unknown.push(`${x.name}: ${x.note}.`);
  if (r.errors.length && !missing.length) unknown.push(`Some EmailBison reads failed: ${r.errors[0]}`);
  const sum = (k: 'sent' | 'interested') => (got.length ? got.reduce((a, x) => a + (x.results![k] || 0), 0) : null);
  const sent = sum('sent'), interested = sum('interested');
  const meet = meetings ? (got.length ? got.reduce((a, x) => a + (meetings.get(x.key) ?? 0), 0) : null) : (got.length ? got.reduce((a, x) => a + (x.results!.meetings || 0), 0) : null);
  const per = (a: number | null, b: number | null) => (a !== null && b ? Math.round(a / b) : null);
  return { period, client, from: r.from, to: r.to, sent, interested, meetings: meet, perInterested: per(sent, interested), perMeeting: per(sent, meet), clients: got.length, unknown, readAt: r.readAt };
}

// ---------- live answers (the background copy is the normal path: statsWarm.ts) ----------
/** GET /inbox/stats when there is no copy yet: computed now. */
export async function inboxStats(at: HqAirtable, db: Db, q: { period?: string | null; client?: string | null; refresh?: boolean }, now = Date.now(), scopes?: Map<string, StatsScope>): Promise<InboxStats> {
  const period = parsePeriod(q.period);
  const client = parseClient(q.client);
  const [src, inbox, names] = await Promise.all([statsSource(at, db, q.refresh, now), cachedInbox(at, q.refresh, now), workspaceNames(at)]);
  const out = computeStats(src, inbox.rows, period, client, now, scopes?.get(client));
  // The client dropdown: active clients only (RULES 2026-11-27).
  if (names.active) out.clients = out.clients.filter((c) => names.active!.has(c.key));
  return out;
}
export const parsePeriod = (p: unknown): StatsPeriod => ((STATS_PERIODS as readonly number[]).includes(Number(p)) ? (Number(p) as StatsPeriod) : 30);
export const parseClient = (c: unknown) => String(c ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);

/** GET /inbox/stats/emails when there is no copy yet: the last 7 / 30 / 90 days (New York, today included). */
export async function inboxEmailsPer(at: HqAirtable, db: Db, stats: BisonStatsFn, q: { period?: string | null; client?: string | null; refresh?: boolean }, now = new Date(), meetings?: Map<string, number>): Promise<EmailsPer> {
  const period = parsePeriod(q.period);
  const client = parseClient(q.client);
  const { fromDay, toDay } = periodDays(period, now.getTime());
  return emailsPerOf(await customResults(at, db, stats, fromDay, toDay, q.refresh), period, client, meetings);
}
