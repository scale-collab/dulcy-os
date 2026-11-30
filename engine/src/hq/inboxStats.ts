// HQ Inbox → Stats (Alex 2026-11-30: "where inside the inbox can I see our reply statistics? Human replies vs AI
// replies, positive replies, awaiting first reply, how long it takes to reply, how many we respond to within 15
// minutes, how many touches per meeting"). Read only, real data only; what the data cannot say is UNKNOWN.
// Sources (no new outside calls; EmailBison is not called live here):
//   • Airtable Emails: one row per conversation. Latest Reply Time (the prospect's newest message), Last Email Sent
//     (who wrote last), Lead Status / Reply Agent Intent, Pipeline Stage, Meeting Booked At, client. One read of the
//     last 120 days, kept 5 minutes, shared by every period and client.
//   • sean_drafts: every prospect reply Echo looked at (record + reply time): earlier replies on the same conversation.
//   • jobs: every reply the engine sent (reply.send, succeeded, a real EmailBison id). `input.via` says how it was
//     approved (auto-send / Slack / Airtable) and `request_id` the button (Approve Draft = Echo's draft as it was,
//     Send Edited Reply = a person's own words). Echo's replies AND follow-ups go out this way.
//   • hq_draft_events: who pressed Send / Send edited in HQ (Alex, Josh).
//   • The live Inbox read (cachedInbox) for what waits right now.
//   • Emails sent per interested lead / per meeting booked (Alex 2026-11-30): the campaign emails EmailBison sent in
//     the same days ÷ its interested count / the meetings booked (Emails, Meeting Booked At), per active client: the
//     Clients custom-range read (clientProfit.customResults, cached 5 minutes per range; read only).
// Not in any source: replies typed by hand in EmailBison (only that the conversation was answered, not when), and
// messages before the engine's send log starts. Both are shown as UNKNOWN with a count where one can be given.
import type { Db } from '../db/pool.js';
import { EMAILS, EF, RA, val, wsRecordOf } from '../agents/emailsFields.js';
import { shortClient } from '../agents/ada.js';
import { clientKey } from './clients.js';
import type { HqAirtable } from './decisions.js';
import { XF, cachedInbox, workspaceNames, type InboxRow } from './inbox.js';
import { customResults, type BisonStatsFn, type CustomResults } from './clientProfit.js';
import { addDays, nyDate } from './tasks.js';

export const STATS_PERIODS = [7, 30, 90] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];
export const STATS_LIMITS = { readDays: 120, read: 8000, cacheMs: 5 * 60_000, bookedSendGraceMs: 3_600_000 } as const;
const DAY = 86_400_000;
const POSITIVE_INTENT = ['Interested', 'Meeting Request', 'Info Request'];
const POSITIVE_STATUS = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
/** The reply types someone must answer (Echo drafts these for every client): the speed numbers count only these. */
const ANSWER_INTENT = [...POSITIVE_INTENT, 'Cost Objection', 'Process Objection'];
const BOOKED = ['Booked Meeting', 'Completed Meeting', 'Closed Deal'];

export interface StatsConv {
  id: string; clientKey: string; client: string;
  /** The prospect's newest message (ISO, '' = none). */
  at: string;
  positive: boolean; needsAnswer: boolean; lastSentByUs: boolean; handedToClient: boolean;
  /** When the meeting was booked ('' = not booked or no date). */
  bookedAt: string; bookedNoDate: boolean;
}
export type SendWho = 'auto' | 'approved' | 'person';
export interface StatsSend { record: string; at: string; who: SendWho; by: string }
export interface StatsSource {
  convs: StatsConv[];
  /** Every prospect reply time Echo saw, per conversation (ISO). */
  replyTimes: Map<string, string[]>;
  sends: StatsSend[];
  /** The oldest send in the engine's log (ISO, '' = none): before it, sends are UNKNOWN. */
  sendLogFrom: string;
  readAt: string; truncated: boolean;
}

const STATS_READ = [...new Set([EF.latestReplyAt, EF.lastSent, EF.leadStatus, RA.intent, EF.stage, EF.workspace, RA.clients, RA.wsRecord, XF.meetingBookedAt, EF.clientHandling, RA.ownership, EF.dnc])];
export function statsFormula(days: number = STATS_LIMITS.readDays): string {
  return `OR(IS_AFTER({Latest Reply Time},DATEADD(NOW(),-${days},'days')),IS_AFTER({Meeting Booked At},DATEADD(NOW(),-${days},'days')))`;
}

/** One Emails row → a conversation for the numbers. Pure. */
export function toConv(id: string, f: Record<string, unknown>, names: { rec: Map<string, string>; bison: Map<string, string> }): StatsConv {
  const ws = names.rec.get(wsRecordOf(f)) || names.bison.get(val(f[EF.workspace])) || '';
  const intent = val(f[RA.intent]), status = val(f[EF.leadStatus]);
  const bookedAt = val(f[XF.meetingBookedAt]);
  return {
    id, clientKey: ws ? clientKey(ws) : '', client: ws ? shortClient(ws) : 'No client', at: val(f[EF.latestReplyAt]),
    positive: POSITIVE_INTENT.includes(intent) || (!intent && POSITIVE_STATUS.includes(status)) || (POSITIVE_STATUS.includes(status) && !['Not Interested', 'Do Not Contact', 'Out of Office', 'Automatic Reply'].includes(intent)),
    needsAnswer: ANSWER_INTENT.includes(intent) || POSITIVE_STATUS.includes(status),
    lastSentByUs: val(f[EF.lastSent]) === 'Last Email Sent By Dulcy',
    handedToClient: f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff',
    bookedAt, bookedNoDate: !bookedAt && BOOKED.includes(val(f[EF.stage])),
  };
}

/** Who sent one engine reply, from the job and the HQ press (if any). Pure. */
export function sendWho(job: { via: string; requestId: string }, press?: { kind: string; by: string; role: string }): { who: SendWho; by: string } {
  if (/auto/i.test(job.via)) return { who: 'auto', by: 'Echo (auto-send)' };
  const action = job.requestId.startsWith('send:') ? job.requestId.split(':')[2] ?? '' : '';
  if (press) return { who: press.kind === 'edit_sent' ? 'person' : 'approved', by: press.by || 'HQ' };
  const where = /slack/i.test(job.via) ? 'Slack' : /airtable/i.test(job.via) ? 'Airtable' : 'UNKNOWN';
  return { who: action === 'Send Edited Reply' ? 'person' : 'approved', by: where };
}

let cache: { at: number; data: Promise<StatsSource> } | null = null;
export function _resetStatsCache() { cache = null; }

/** Read everything once (Airtable + database), kept 5 minutes. */
export function statsSource(at: Pick<HqAirtable, 'list'>, db: Db, refresh = false, now = Date.now()): Promise<StatsSource> {
  if (cache && now - cache.at < (refresh ? 15_000 : STATS_LIMITS.cacheMs)) return cache.data;
  const data = (async (): Promise<StatsSource> => {
    const since = new Date(now - STATS_LIMITS.readDays * DAY);
    const [recs, names, jobs, presses, seen, first] = await Promise.all([
      at.list(EMAILS, statsFormula(), STATS_READ, STATS_LIMITS.read),
      workspaceNames(at),
      db.query(`SELECT record_id, request_id, input->>'via' AS via, updated_at FROM jobs
                WHERE kind='reply.send' AND status='succeeded' AND NOT dry_run AND (result->>'sentReplyId') IS NOT NULL AND updated_at >= $1`, [since]),
      db.query(`SELECT email_record, kind, by_name, by_role, created_at FROM hq_draft_events WHERE kind IN ('sent','edit_sent') AND created_at >= $1 ORDER BY id`, [new Date(since.getTime() - DAY)]),
      db.query(`SELECT email_record, reply_at FROM sean_drafts WHERE created_at >= $1`, [new Date(since.getTime() - 30 * DAY)]),
      db.query(`SELECT min(updated_at) AS t FROM jobs WHERE kind='reply.send' AND status='succeeded' AND NOT dry_run AND (result->>'sentReplyId') IS NOT NULL`),
    ]);
    const convs = recs.map((r) => toConv(r.id, r.fields, names));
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
    const t0 = (first.rows[0] as any)?.t;
    return { convs, replyTimes, sends, sendLogFrom: t0 ? new Date(t0).toISOString() : '', readAt: new Date().toISOString(), truncated: recs.length >= STATS_LIMITS.read };
  })();
  cache = { at: now, data };
  data.catch(() => { if (cache?.data === data) cache = null; });
  return data;
}

export interface Speed { measured: number; answered: number; waiting: number; medianMin: number | null; avgMin: number | null; within15: number; within60: number; pct15: number | null; pct60: number | null; byHand: number }
export interface InboxStats {
  period: StatsPeriod; client: string; from: string; to: string;
  received: { messages: number; conversations: number };
  positive: { conversations: number; pctOfConversations: number | null };
  sent: { total: number; person: number; auto: number; approved: number; byWho: { by: string; who: SendWho; count: number }[]; byHand: number };
  awaiting: { first: number; next: number; oldestFirstAt: string; oldestFirstMin: number | null; oldestProspect: string; oldestClient: string };
  speed: Speed;
  meetings: { booked: number; noDate: number; touches: number; touchesPerMeeting: number | null; withoutSends: number };
  unknown: string[];
  clients: { key: string; name: string }[];
  readAt: string;
}

const median = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

/**
 * The numbers for one period (the last 7 / 30 / 90 days up to now) and one client ('' = all). Pure: everything comes
 * in `src` and `waitingNow` (the live Inbox rows that need a reply now).
 */
export function computeStats(src: StatsSource, waitingNow: Pick<InboxRow, 'id' | 'clientKey' | 'client' | 'prospect' | 'at' | 'tab' | 'kind'>[], period: StatsPeriod, client: string, now = Date.now()): InboxStats {
  const from = now - period * DAY;
  const inP = (iso: string) => { const t = Date.parse(iso); return Number.isFinite(t) && t >= from && t <= now; };
  const byId = new Map(src.convs.map((c) => [c.id, c]));
  const convs = src.convs.filter((c) => !client || c.clientKey === client);
  const ids = new Set(convs.map((c) => c.id));
  // A send on a conversation outside the read (older than 120 days) has no known client: all-clients view only.
  const sends = src.sends.filter((s) => (client ? ids.has(s.record) : true));
  const sendsBy = new Map<string, StatsSend[]>();
  for (const s of src.sends) { const l = sendsBy.get(s.record) ?? []; l.push(s); sendsBy.set(s.record, l); }
  for (const l of sendsBy.values()) l.sort((a, b) => a.at.localeCompare(b.at));
  const unknown: string[] = [];

  // Replies received: every prospect message we know of (Echo's log + the newest one), and the conversations.
  const times = (c: StatsConv) => [...new Set([...(src.replyTimes.get(c.id) ?? []), ...(c.at ? [new Date(Date.parse(c.at)).toISOString()] : [])].filter((t) => Number.isFinite(Date.parse(t))))].sort();
  let messages = 0;
  const repliedIn = convs.filter((c) => { const n = times(c).filter(inP).length; messages += n; return n > 0; });
  const positive = repliedIn.filter((c) => c.positive).length;

  // Sent: engine sends in the period, by who.
  const sentIn = sends.filter((s) => inP(s.at));
  const whoMap = new Map<string, { by: string; who: SendWho; count: number }>();
  for (const s of sentIn) { const k = `${s.who}|${s.by}`; const x = whoMap.get(k) ?? { by: s.by, who: s.who, count: 0 }; x.count++; whoMap.set(k, x); }
  // Answered outside the engine: the prospect wrote in the period, we wrote last, and no engine send came after their message.
  const byHandConvs = repliedIn.filter((c) => !c.handedToClient && c.lastSentByUs && !(sendsBy.get(c.id) ?? []).some((s) => s.at >= new Date(Date.parse(c.at)).toISOString()));

  // Speed to our first reply: conversations whose FIRST known prospect message is in the period and needs an answer.
  const answerTimes: number[] = [];
  let waiting = 0, byHand = 0;
  for (const c of convs) {
    if (!c.needsAnswer || c.handedToClient) continue;
    const first = times(c)[0];
    if (!first || !inP(first)) continue;
    const ours = (sendsBy.get(c.id) ?? []).find((s) => s.at > first);
    if (ours) answerTimes.push((Date.parse(ours.at) - Date.parse(first)) / 60_000);
    else if (c.lastSentByUs) byHand++;
    else waiting++;
  }
  const within15 = answerTimes.filter((m) => m <= 15).length, within60 = answerTimes.filter((m) => m <= 60).length;
  const measured = answerTimes.length + waiting;
  const speed: Speed = {
    measured, answered: answerTimes.length, waiting, byHand,
    medianMin: r1(median(answerTimes)), avgMin: r1(answerTimes.length ? answerTimes.reduce((a, b) => a + b, 0) / answerTimes.length : null),
    within15, within60, pct15: pct(within15, measured), pct60: pct(within60, measured),
  };

  // Waiting right now (not period-bound): needs a reply; "first" = we never sent anything on it.
  const needNow = waitingNow.filter((r) => (r.tab === 'nodraft' || (r.tab === 'approve' && r.kind === 'reply')) && (!client || r.clientKey === client));
  const firstNow = needNow.filter((r) => !(sendsBy.get(r.id)?.length) && !byId.get(r.id)?.lastSentByUs);
  const firstAt = (r: (typeof firstNow)[number]) => { const c = byId.get(r.id); return (c ? times(c)[0] : '') || r.at; };
  const oldest = [...firstNow].sort((a, b) => firstAt(a).localeCompare(firstAt(b)))[0];

  // Meetings booked in the period and the touches (our replies + follow-ups) on those conversations up to the booking.
  const booked = convs.filter((c) => c.bookedAt && inP(c.bookedAt));
  let touches = 0, withoutSends = 0;
  for (const c of booked) {
    const n = (sendsBy.get(c.id) ?? []).filter((s) => Date.parse(s.at) <= Date.parse(c.bookedAt) + STATS_LIMITS.bookedSendGraceMs).length;
    touches += n; if (!n) withoutSends++;
  }
  const noDate = convs.filter((c) => c.bookedNoDate && inP(c.at)).length;

  if (src.sendLogFrom && Date.parse(src.sendLogFrom) > from) unknown.push(`The engine's send log starts ${src.sendLogFrom.slice(0, 10)}: replies sent before that are UNKNOWN.`);
  if (!src.sendLogFrom) unknown.push('No reply sent by the engine yet: who sent and how fast are UNKNOWN.');
  if (byHandConvs.length) unknown.push(`${byHandConvs.length} conversation${byHandConvs.length === 1 ? ' was' : 's were'} answered outside HQ (typed in EmailBison): who and when is UNKNOWN.`);
  if (withoutSends) unknown.push(`${withoutSends} of ${booked.length} meeting${booked.length === 1 ? '' : 's'} had no reply sent through HQ (answered in EmailBison or by the client): their touches are UNKNOWN and count as 0.`);
  if (noDate) unknown.push(`${noDate} conversation${noDate === 1 ? ' is' : 's are'} marked booked with no booking date: not counted as meetings.`);
  if (src.truncated) unknown.push(`Airtable returned ${STATS_LIMITS.read} conversations, the most one read takes: the numbers may be low.`);

  const clientMap = new Map<string, string>();
  for (const c of src.convs) if (c.clientKey && !clientMap.has(c.clientKey)) clientMap.set(c.clientKey, c.client);
  return {
    period, client, from: new Date(from).toISOString(), to: new Date(now).toISOString(),
    received: { messages, conversations: repliedIn.length },
    positive: { conversations: positive, pctOfConversations: pct(positive, repliedIn.length) },
    sent: {
      total: sentIn.length, person: sentIn.filter((s) => s.who === 'person').length, auto: sentIn.filter((s) => s.who === 'auto').length, approved: sentIn.filter((s) => s.who === 'approved').length,
      byWho: [...whoMap.values()].sort((a, b) => b.count - a.count || a.by.localeCompare(b.by)), byHand: byHandConvs.length,
    },
    awaiting: {
      first: firstNow.length, next: needNow.length - firstNow.length,
      oldestFirstAt: oldest ? firstAt(oldest) : '', oldestFirstMin: oldest && Number.isFinite(Date.parse(firstAt(oldest))) ? Math.round((now - Date.parse(firstAt(oldest))) / 60_000) : null,
      oldestProspect: oldest?.prospect ?? '', oldestClient: oldest?.client ?? '',
    },
    speed,
    meetings: { booked: booked.length, noDate, touches, touchesPerMeeting: booked.length ? Math.round((touches / booked.length) * 10) / 10 : null, withoutSends },
    unknown,
    clients: [...clientMap].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name)),
    readAt: src.readAt,
  };
}

/** GET /inbox/stats?period=7|30|90&client=<key>. */
export async function inboxStats(at: HqAirtable, db: Db, q: { period?: string | null; client?: string | null; refresh?: boolean }, now = Date.now()): Promise<InboxStats> {
  const period = (STATS_PERIODS as readonly number[]).includes(Number(q.period)) ? (Number(q.period) as StatsPeriod) : 30;
  const client = String(q.client ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
  const [src, inbox, names] = await Promise.all([statsSource(at, db, q.refresh, now), cachedInbox(at, q.refresh, now), workspaceNames(at)]);
  const out = computeStats(src, inbox.rows, period, client, now);
  // The client dropdown: active clients only (RULES 2026-11-27).
  if (names.active) out.clients = out.clients.filter((c) => names.active!.has(c.key));
  return out;
}

export interface EmailsPer {
  period: StatsPeriod; client: string; from: string; to: string;
  sent: number | null; interested: number | null; meetings: number | null;
  perInterested: number | null; perMeeting: number | null;
  /** Clients counted, and what could not be read (UNKNOWN). */
  clients: number; unknown: string[]; readAt: string;
}
/** Emails sent ÷ interested and ÷ meetings for the clients asked ('' = every active client). Pure. */
export function emailsPerOf(r: Pick<CustomResults, 'rows' | 'errors' | 'from' | 'to' | 'readAt'>, period: StatsPeriod, client: string): EmailsPer {
  const rows = r.rows.filter((x) => !client || x.key === client);
  const got = rows.filter((x) => x.results);
  const unknown: string[] = [];
  if (client && !rows.length) unknown.push('This client has no EmailBison results on record: UNKNOWN.');
  const missing = rows.filter((x) => !x.results);
  if (missing.length) unknown.push(`${missing.length} client${missing.length === 1 ? '' : 's'} not read (${missing.slice(0, 3).map((x) => x.name).join(', ')}${missing.length > 3 ? ', …' : ''}): not counted.`);
  for (const x of rows.filter((x) => x.results && x.note)) unknown.push(`${x.name}: ${x.note}.`);
  if (r.errors.length && !missing.length) unknown.push(`Some EmailBison reads failed: ${r.errors[0]}`);
  const sum = (k: 'sent' | 'interested' | 'meetings') => (got.length ? got.reduce((a, x) => a + (x.results![k] || 0), 0) : null);
  const sent = sum('sent'), interested = sum('interested'), meetings = sum('meetings');
  const per = (a: number | null, b: number | null) => (a !== null && b ? Math.round(a / b) : null);
  return { period, client, from: r.from, to: r.to, sent, interested, meetings, perInterested: per(sent, interested), perMeeting: per(sent, meetings), clients: got.length, unknown, readAt: r.readAt };
}

/** GET /inbox/stats/emails?period&client: the last 7 / 30 / 90 days (New York, today included). */
export async function inboxEmailsPer(at: HqAirtable, db: Db, stats: BisonStatsFn, q: { period?: string | null; client?: string | null; refresh?: boolean }, now = new Date()): Promise<EmailsPer> {
  const period = (STATS_PERIODS as readonly number[]).includes(Number(q.period)) ? (Number(q.period) as StatsPeriod) : 30;
  const client = String(q.client ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
  const to = nyDate(now), from = addDays(to, -(period - 1));
  return emailsPerOf(await customResults(at, db, stats, from, to, q.refresh), period, client);
}
