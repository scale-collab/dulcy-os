// HQ Today, round 2 (Alex, 2026-11-27 evening): the blocks under the founder's to-do.
//   - Campaigns, grouped by how they are doing: Performing well / On pace / Needs more time / Needs a
//     look. Judged on interested replies and meetings against emails sent and progress; bounce is one
//     signal, not the headline (RULES "HQ round 2 rules"). Over 4% bounce still means a look (RULES #4).
//   - The weekly scorecard: interested, meetings booked and emails sent, this week so far vs the same
//     days last week (labelled with the dates). Round 6 (Alex 2026-11-28, "This week: 0 emails sent" is
//     wrong): emails sent come from EmailBison itself (each active client's workspace totals, the same
//     call as Clients → Custom range). The Airtable "Email Analytics" table it read before stopped
//     getting rows on 2026-08-14 (its n8n flow no longer writes), so every week added up to 0.
//   - What each agent did in the last 24 hours, in plain words (the Activity Log), for the team check.
// Read only. Airtable reads are cached (one copy for everyone); the page itself is served by todayView.ts.
import type { Db } from '../db/pool.js';
import type { HqAirtable } from './decisions.js';
import { buildRows, cachedCampaigns, CAMPAIGN_LIMITS, type CampaignRow } from './campaigns.js';
import { agencyPerf, perfText, pool, type AgencyPerf } from '../campaign/perfText.js';
import { ACTIVITY, canonAgent } from '../activity.js';
import type { AgentName } from './agents.js';
import type { BisonStatsFn } from './clientProfit.js';
import { buildAll, cachedSource } from './clients.js';

// ---------- campaigns: how each live campaign is doing ----------
export type How = 'well' | 'pace' | 'time' | 'look';
export const HOW_ORDER: How[] = ['look', 'well', 'pace', 'time'];
export const HOW_LABEL: Record<How, string> = { well: 'Performing well', pace: 'On pace', time: 'Needs more time', look: 'Needs a look' };
export const HOW_SUB: Record<How, string> = {
  well: 'More interested replies than the agency average, meetings keeping up',
  pace: 'Close to the agency average',
  time: `Under ${CAMPAIGN_LIMITS.minSentToJudge} emails sent: too early to judge`,
  look: 'Few interested replies for what was sent, a failed step, or bounce over 4%',
};
/**
 * The limits. Judge only from 500 sent (CAMPAIGN_LIMITS.minSentToJudge). Interested ÷ sent vs the
 * agency average (compared, never shown: the line shows emails per interested, per meeting and interested
 * % of replies, Alex 2026-11-30): 1.25× or more = well, under 0.6× = a look (the "low interest" rule). Meetings keep
 * up = booked is at least 20% of interested (the Campaigns "Pace?" formula in Airtable).
 */
export const HOW_LIMITS = { minSent: CAMPAIGN_LIMITS.minSentToJudge, well: 1.25, low: CAMPAIGN_LIMITS.lowShare, booked: 0.2, emptySent: 1000 } as const;

export type HowRow = Pick<CampaignRow, 'id' | 'name' | 'client' | 'sent' | 'interested' | 'booked' | 'progress' | 'bounce' | 'needs'> & Partial<Pick<CampaignRow, 'replies' | 'bookedKnown'>>;
export interface HowCampaign { id: string; name: string; client: string; how: How; why: string; signals: string[]; sent: number; interested: number; booked: number; progress: number }
const num = (x: number) => x.toLocaleString('en-US');
const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;

/** Interested ÷ sent across campaigns with enough sent (the agency average; compared, never shown). Pure. */
export function agencyRate(rows: Pick<CampaignRow, 'sent' | 'interested'>[]): number | undefined {
  const judged = rows.filter((r) => r.sent >= HOW_LIMITS.minSent);
  const sent = judged.reduce((a, r) => a + r.sent, 0);
  return sent > 0 ? judged.reduce((a, r) => a + r.interested, 0) / sent : undefined;
}

/** Which group one live campaign is in, with one plain line why. Pure. */
export function campaignHow(r: HowRow, rate: number | undefined, agencyPerMeeting?: number): HowCampaign {
  const L = HOW_LIMITS;
  const base = { id: r.id, name: r.name, client: r.client, sent: r.sent, interested: r.interested, booked: r.booked, progress: r.progress };
  const signals: string[] = [];
  if (r.bounce > CAMPAIGN_LIMITS.watch && r.bounce <= CAMPAIGN_LIMITS.pause) signals.push(`Bounce ${pct(r.bounce)} (watch)`);
  if (r.needs.some((n) => n.kind === 'next')) signals.push(`${Math.round(r.progress * 100)}% sent: plan the next one`);
  const meetings = r.interested ? `${r.booked} meeting${r.booked === 1 ? '' : 's'} from ${r.interested} interested` : '';
  const agency: AgencyPerf = { perInterested: rate ? Math.max(1, Math.round(1 / rate)) : undefined, perMeeting: agencyPerMeeting };
  const vsAgency = perfText(pool([{ sent: r.sent, interested: r.interested, replies: r.replies ?? null, meetings: r.bookedKnown === false ? null : r.booked }]), agency, ' · ');
  const out = (how: How, why: string): HowCampaign => ({ ...base, how, why, signals });
  if (r.bounce > CAMPAIGN_LIMITS.pause) return out('look', `Bounce ${pct(r.bounce)}: over 4%, pause and check`);
  const failed = r.needs.find((n) => n.kind === 'failed' || n.kind === 'stuck');
  if (failed) return out('look', failed.text);
  if (r.sent < L.minSent) return out('time', `${num(r.sent)} sent so far (${Math.round(r.progress * 100)}% of the list)`);
  if (!r.interested && r.sent >= L.emptySent) return out('look', `${num(r.sent)} sent, no interested reply yet`);
  const share = rate ? r.interested / r.sent / rate : 1;
  if (share < L.low) return out('look', vsAgency);
  const keepsUp = r.interested > 0 && r.booked >= L.booked * r.interested;
  if (share >= L.well && (keepsUp || r.interested < 5)) return out('well', [vsAgency, meetings].filter(Boolean).join(' · '));
  if (share >= L.well && !keepsUp) signals.push(`Meetings behind: ${meetings}`);
  return out('pace', [vsAgency, keepsUp ? meetings : ''].filter(Boolean).join(' · '));
}

export interface CampaignGroups {
  live: number; agencyPerInterested: number | null; agencyPerMeeting: number | null; readAt: string;
  groups: { key: How; label: string; sub: string; count: number; campaigns: HowCampaign[] }[];
}
/** Live campaigns of active clients, grouped. Pure. */
export function campaignGroups(rows: CampaignRow[], readAt = '', max = 6): CampaignGroups {
  const rate = agencyRate(rows);
  const agency = agencyPerf(rows.map((r) => ({ sent: r.sent, interested: r.interested, replies: r.replies, meetings: r.bookedKnown === false ? null : r.booked })), HOW_LIMITS.minSent);
  const live = rows.filter((r) => r.group === 'live' && r.clientActive !== false).map((r) => campaignHow(r, rate, agency.perMeeting));
  const sorters: Record<How, (a: HowCampaign, b: HowCampaign) => number> = {
    look: (a, b) => b.sent - a.sent, well: (a, b) => b.interested / Math.max(1, b.sent) - a.interested / Math.max(1, a.sent),
    pace: (a, b) => b.interested - a.interested, time: (a, b) => b.sent - a.sent,
  };
  return {
    live: live.length, agencyPerInterested: agency.perInterested ?? null, agencyPerMeeting: agency.perMeeting ?? null, readAt,
    groups: HOW_ORDER.map((key) => {
      const list = live.filter((c) => c.how === key).sort(sorters[key]);
      return { key, label: HOW_LABEL[key], sub: HOW_SUB[key], count: list.length, campaigns: list.slice(0, max) };
    }),
  };
}

// ---------- the weekly scorecard ----------
const INTERESTED = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
const TZ = 'America/New_York';
const nyDay = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
const addDays = (d: string, k: number) => new Date(Date.parse(`${d}T12:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
/** 2026-11-23 → 11/23 (dates in HQ use slashes). */
export const slashDay = (d: string) => (/^\d{4}-\d{2}-\d{2}/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : d);

export interface WeekSpan { from: string; to: string; label: string }
/** This week = Monday to today (New York); last week = the same days one week earlier. Pure. */
export function weekSpans(now: number): { thisWeek: WeekSpan; lastWeek: WeekSpan } {
  const today = nyDay(now);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  const from = addDays(today, -((dow + 6) % 7));
  const span = (f: string, t: string): WeekSpan => ({ from: f, to: t, label: f === t ? slashDay(f) : `${slashDay(f)}–${slashDay(t)}` });
  return { thisWeek: span(from, today), lastWeek: span(addDays(from, -7), addDays(today, -7)) };
}
export interface ReplyFact { status: string; repliedAt: string; bookedAt: string }
/** Emails sent this week and the same days last week (EmailBison totals); null = could not be read. */
export interface WeekSent { thisWeek: number | null; lastWeek: number | null; note: string }
export interface WeekNumbers { interested: number; booked: number; sent: number | null }
export interface Scorecard { thisWeek: WeekSpan & WeekNumbers; lastWeek: WeekSpan & WeekNumbers; sentNote: string }
/** Interested and booked from the Emails table (lead by lead), emails sent from EmailBison (weekSent). Pure. */
export function scorecard(replies: ReplyFact[], sent: WeekSent | null, now: number): Scorecard {
  const { thisWeek, lastWeek } = weekSpans(now);
  const dayOf = (iso: string) => { const t = Date.parse(iso); return iso && Number.isFinite(t) ? (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : nyDay(t)) : ''; };
  const inSpan = (d: string, s: WeekSpan) => !!d && d >= s.from && d <= s.to;
  const count = (s: WeekSpan, sentN: number | null): WeekNumbers => ({
    interested: replies.filter((r) => INTERESTED.includes(r.status) && inSpan(dayOf(r.repliedAt), s)).length,
    booked: replies.filter((r) => inSpan(dayOf(r.bookedAt), s)).length,
    sent: sentN,
  });
  return {
    thisWeek: { ...thisWeek, ...count(thisWeek, sent?.thisWeek ?? null) }, lastWeek: { ...lastWeek, ...count(lastWeek, sent?.lastWeek ?? null) },
    sentNote: sent?.note ?? 'Emails sent: could not be read (EmailBison).',
  };
}

/**
 * Emails sent Monday→today (New York) and the same days last week: EmailBison's own workspace totals
 * (GET /api/workspaces/v1.1/stats, both days included, today so far counts), summed over the given
 * workspaces, one after another (the shared key is switched per workspace). A workspace that fails is
 * left out and named in the note; all failing = null (shown as ?), never 0. Pure apart from `stats`.
 */
export async function weekSent(workspaces: number[], stats: BisonStatsFn, now: number): Promise<WeekSent> {
  const { thisWeek, lastWeek } = weekSpans(now);
  const ids = [...new Set(workspaces.filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) return { thisWeek: null, lastWeek: null, note: 'Emails sent: no EmailBison workspace on the active clients.' };
  const t = { now: 0, last: 0 }; const got = { now: 0, last: 0 }; const failed: number[] = [];
  for (const id of ids) {
    try { t.now += (await stats(id, thisWeek.from, thisWeek.to)).sent; got.now++; } catch { failed.push(id); continue; }
    try { t.last += (await stats(id, lastWeek.from, lastWeek.to)).sent; got.last++; } catch { if (!failed.includes(id)) failed.push(id); }
  }
  const part = failed.length ? ` ${failed.length} of ${ids.length} workspaces not read (${failed.slice(0, 5).join(', ')}): those are left out.` : '';
  return {
    thisWeek: got.now ? t.now : null, lastWeek: got.last ? t.last : null,
    note: got.now || got.last ? `Emails sent: EmailBison, ${ids.length - failed.length} workspace${ids.length - failed.length === 1 ? '' : 's'} of the active clients, today so far included.${part}` : 'Emails sent: could not be read (EmailBison).',
  };
}
let sentCache: { key: string; at: number; data: Promise<WeekSent> } | null = null;
/** weekSent for the active clients' workspaces, cached 5 minutes (one copy for everyone). */
export function cachedWeekSent(at: HqAirtable, db: Db, stats: BisonStatsFn, now = Date.now()): Promise<WeekSent> {
  const { thisWeek } = weekSpans(now);
  const key = `${thisWeek.from}|${thisWeek.to}`;
  if (sentCache && sentCache.key === key && now - sentCache.at < 5 * 60_000) return sentCache.data;
  const data = cachedSource(at, db).then((src) => {
    const ids = buildAll(src, false, new Date(now)).map((b) => b.row).filter((r) => r.active).flatMap((r) => r.workspaces.map((w) => Number(w.bisonId)));
    return weekSent(ids, stats, now);
  });
  sentCache = { key, at: now, data };
  data.catch(() => { if (sentCache?.data === data) sentCache = null; });
  return data;
}

// ---------- what each agent did in the last 24 hours ----------
export interface ActivityFact { agent: string; type: string; event: string }
export interface AgentDay { agent: AgentName; count: number; failed: number; line: string }
/** "Account rested 7 days: a@b.io" → "Account rested 7 days"; a status ending ("Launch: done") stays. Pure. */
export function eventKind(event: string): string {
  const e = String(event ?? '').replace(/\s+/g, ' ').trim();
  const i = e.lastIndexOf(': ');
  if (i < 0) return e.slice(0, 60);
  const tail = e.slice(i + 2);
  return /^(done|failed|started|skipped|paused|resumed|ok)\b/i.test(tail) ? e.slice(0, 60) : e.slice(0, i).slice(0, 60);
}
/**
 * One plain line per agent: "3× Account rested 7 days · 2× Launch: done · +4 more". Engine rows
 * (lead list and campaign steps) count for Atlas, who runs those stages. Pure.
 */
export function agentDay(rows: ActivityFact[], visible: readonly AgentName[]): AgentDay[] {
  const per = new Map<string, ActivityFact[]>();
  for (const r of rows) {
    const a = canonAgent(r.agent) === 'Engine' ? 'Atlas' : canonAgent(r.agent);
    per.set(a, [...(per.get(a) ?? []), r]);
  }
  return visible.map((agent) => {
    const mine = per.get(agent) ?? [];
    const kinds = new Map<string, number>();
    for (const r of mine) { const k = eventKind(r.event) || r.type || 'Step'; kinds.set(k, (kinds.get(k) ?? 0) + 1); }
    const top = [...kinds.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const shown = top.slice(0, 3).map(([k, n]) => (n > 1 ? `${n}× ${k}` : k));
    const rest = top.slice(3).reduce((a, [, n]) => a + n, 0);
    return {
      agent, count: mine.length, failed: mine.filter((r) => r.type === 'Step failed').length,
      line: mine.length ? `${shown.join(' · ')}${rest ? ` · +${rest} more` : ''}` : 'Nothing done in the last 24 hours',
    };
  });
}

// ---------- reads ----------
// 2026-11-29 (Alex: "Today takes 30-45 s to load"): every Airtable call is paced (220 ms per base, the whole
// process), so each 100-row page costs time. The scorecard used its own Emails read (the last ~15 days,
// ~13 pages) on top of the Clients source's 31-day Emails read that Today loads anyway (clients at risk, the
// workspaces for emails sent): it now counts from that one read. The Activity Log keeps its own small read.
const v = (x: unknown): string => (Array.isArray(x) ? v(x[0]) : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? (x as any).id ?? '') : String(x)).trim();
/** Emails rows (fields by name) → the scorecard's reply facts. Pure. */
export function repliesOf(rows: { fields: Record<string, unknown> }[]): ReplyFact[] {
  return rows.map((r) => ({ status: v(r.fields['Lead Status']), repliedAt: v(r.fields['Latest Reply Time']), bookedAt: v(r.fields['Meeting Booked At']) || v(r.fields['Date of Call Booked']) }));
}
export async function readActivity(at: Pick<HqAirtable, 'list'>, now = Date.now()): Promise<ActivityFact[]> {
  const rows = await at.list(ACTIVITY, `IS_AFTER({When},DATEADD(NOW(),-1,'days'))`, ['Agent', 'Type', 'Event', 'When'], 1000, { byName: true });
  const day = now - 86_400_000;
  // The fake and some views ignore the formula: keep only the last 24 h here too.
  return rows.filter((r) => { const t = Date.parse(v(r.fields.When)); return !Number.isFinite(t) || t >= day; }).map((r) => ({ agent: v(r.fields.Agent), type: v(r.fields.Type), event: v(r.fields.Event) }));
}
/**
 * The Activity Log is cached 60 seconds. Every job end says "today changed", so a change only marks it
 * old: it is read again when it is at least 15 seconds old (a burst of jobs is one read, not one per job).
 */
export const ACTIVITY_CACHE = { ttlMs: 60_000, minAgeMs: 15_000 } as const;
let cache: { at: number; old: boolean; data: Promise<ActivityFact[]> } | null = null;
export function _resetTodayCache() { cache = null; sentCache = null; }
/** The activity is read again on the next look once it is 15 seconds old (the EmailBison week totals keep their 5 minutes). */
export function invalidateToday() { if (cache) cache.old = true; }
export function cachedActivity(at: Pick<HqAirtable, 'list'>, now = Date.now()): Promise<ActivityFact[]> {
  if (cache && now - cache.at < (cache.old ? ACTIVITY_CACHE.minAgeMs : ACTIVITY_CACHE.ttlMs)) return cache.data;
  const data = readActivity(at, now);
  cache = { at: now, old: false, data };
  data.catch(() => { if (cache?.data === data) cache = null; });
  return data;
}

/** How long Today waits for the EmailBison totals; slower = "still reading" (the read goes on, cached). */
export const SENT_WAIT_MS = 4000;
const STILL_READING: WeekSent = { thisWeek: null, lastWeek: null, note: 'Emails sent: still being read from EmailBison. Refresh in a minute.' };
const waitFor = (p: Promise<WeekSent>, ms: number): Promise<WeekSent | null> =>
  Promise.race([p.catch(() => null), new Promise<WeekSent>((r) => { const t = setTimeout(() => r(STILL_READING), ms); t.unref?.(); })]);

/** Today's campaigns block (the Campaigns source, cached 60 s). */
export async function todayCampaigns(at: HqAirtable, db: Db, now = Date.now()): Promise<CampaignGroups> {
  const x = await cachedCampaigns(at, db, false, now);
  return campaignGroups(buildRows(x, now), x.readAt);
}
/** Today's scorecard: replies from the Clients source's Emails rows, emails sent from EmailBison (waits at most waitMs). */
export async function todayWeek(at: HqAirtable, db: Db, now = Date.now(), stats?: BisonStatsFn, waitMs = SENT_WAIT_MS): Promise<Scorecard> {
  const [src, sent] = await Promise.all([cachedSource(at, db, false, now), stats ? waitFor(cachedWeekSent(at, db, stats, now), waitMs) : Promise.resolve(null)]);
  return scorecard(repliesOf(src.emails), sent, now);
}
/** Today's team check lines (the Activity Log of the last 24 h). */
export async function todayActivity(at: HqAirtable, visible: readonly AgentName[], now = Date.now()): Promise<AgentDay[]> {
  return agentDay(await cachedActivity(at, now), visible);
}
