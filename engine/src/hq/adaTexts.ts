// Ada texts Alex first (Alex 2026-12-11: "Ada hasn't texted me at all this week ... otherwise I just go straight to
// Atlas ... then what's the point of Ada?"). Ada comes to Alex by SMS when something needs him, not only in the
// morning brief. Important things only, never noise (RULES 2026-11-30).
//
// What Ada texts about (concrete signals already in the engine; each item once, ever):
//   (a) Time-sensitive work waiting on Alex:
//       • a Decisions card that blocks a send or launch (Launch / Build / Resume / Top Up Campaign, Send PPC Invoice)
//         waiting 30 minutes or more;
//       • any other Decisions card (not Echo's reply drafts: those are Josh's inbox job) waiting over 4 working hours
//         (Mon-Fri 9:00-18:00 ET);
//       • a To-do ask that is high priority, client-facing or money, and due today or overdue.
//   (b) A client problem an agent reported that is not urgent-call level: Atlas's "needs you" client message (a client's
//       Slack message or email) still unread in HQ after an hour.
//   (c) Something stuck: an agent task waiting on Alex for over 24 hours; an engine job (not a core one: Riley's
//       urgent call covers those) failing 3+ times in 2 hours with no success.
// Only items that became due in the last 24 hours (an old backlog is not texted on day one; it stays in HQ).
// Guards: the urgent-call quiet hours (ET); at most ADA_TEXTS_PER_DAY texts a day (default 3); at most one text every
// 30 minutes (items that come together go in one text, up to 5 lines, then "+N more"); never an item an urgent call
// already covered (same ref, key or link) in the last 24 hours. Same Twilio number, same one number (URGENT_CALL_TO)
// as urgent calls: createTwilio refuses any other. Switch: HQ → Notifications → "Ada texts me first" (on by default),
// ADA_TEXTS=off forces it off. Replies to the text are not routed to Ada's chat (the inbound SMS hook only handles a
// client's STOP); Alex answers in HQ.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { DecisionCard, HqAirtable } from './decisions.js';
import { adaTextsState } from './urgentQueue.js';
import { CORE_KINDS, createTwilio, getUrgentSettings, hqLink, inQuiet, nyDay, nyWallToUtc, scrub } from './urgentCalls.js';
import { needsFocus, runsRoute, taskRoute } from './pushWatch.js';
import { setWatchState } from './watches.js';
import { textLine } from './smsFormat.js';

export const ADA_TEXTS = {
  everyMs: 2 * 60_000, gapMs: 30 * 60_000, maxLines: 5, freshMs: 24 * 3_600_000, overlapMs: 24 * 3_600_000,
  blockingMs: 30 * 60_000, cardWorkMs: 4 * 3_600_000, unreadMs: 60 * 60_000, taskMs: 24 * 3_600_000, jobFails: 3,
} as const;
export const ADA_TEXTS_STATE = 'ada-texts';
/** Decisions actions that hold up a send or a launch until Alex taps. */
export const BLOCKING_ACTIONS = ['Launch Campaign', 'Build Campaign', 'Resume Campaign', 'Top Up Campaign', 'Send PPC Invoice'];

export interface AdaItem {
  /** Texted once, ever. */
  key: string;
  /** What it is about (a Decisions rec, a message's dedupe key): the urgent-call overlap check. */
  ref: string;
  /** One short line: what needs Alex. */
  what: string;
  /** The HQ route. */
  link: string;
  /** Lower first: blocking work, client problems, waiting cards, asks, stuck tasks, failing jobs. */
  rank: number;
  /** When it became due (ms): only the last 24 hours are texted. */
  dueAt: number;
}

// ---------- rules (pure) ----------
const DAY_MS = 86_400_000;
const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (day: string) => { const d = new Date(`${day}T12:00:00Z`).getUTCDay(); return d >= 1 && d <= 5; };
/**
 * When `workMs` of working time (Mon-Fri 9:00-18:00 New York) has passed since `fromMs`, as ms; null if that is more
 * than 3 weeks away. Pure.
 */
export function workingDeadline(fromMs: number, workMs: number): number | null {
  let left = workMs;
  let day = nyDay(new Date(fromMs));
  for (let i = 0; i < 21; i++, day = addDay(day, 1)) {
    if (!weekday(day)) continue;
    const start = Math.max(nyWallToUtc(day, '09:00').getTime(), fromMs), end = nyWallToUtc(day, '18:00').getTime();
    if (end <= start) continue;
    if (end - start >= left) return start + left;
    left -= end - start;
  }
  return null;
}
/** "40 min", "5 h", "2 d". Pure. */
export function ageLabel(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
}

/** Decisions cards → items (a). Echo's reply drafts are left out (Josh's inbox job, not Alex's). Pure. */
export function cardItems(cards: Pick<DecisionCard, 'id' | 'title' | 'agent' | 'client' | 'pile' | 'action' | 'created' | 'isReply'>[], now: number): AdaItem[] {
  const out: AdaItem[] = [];
  for (const c of cards) {
    if (c.pile === 'Replies' || c.isReply || !/^rec[A-Za-z0-9]{14}$/.test(c.id)) continue;
    const created = Date.parse(c.created);
    if (!Number.isFinite(created)) continue;
    const title = textLine(c.title || c.action || 'A card', 90);
    const blocking = BLOCKING_ACTIONS.includes(c.action);
    const dueAt = blocking ? created + ADA_TEXTS.blockingMs : workingDeadline(created, ADA_TEXTS.cardWorkMs);
    if (dueAt === null || dueAt > now) continue;
    out.push({
      key: `card:${c.id}`, ref: c.id, link: `decisions/${c.id}`, rank: blocking ? 0 : 2, dueAt,
      what: blocking ? `Your OK holds up "${title}" (${ageLabel(now - created)})` : `Card waiting ${ageLabel(now - created)}: ${title}`,
    });
  }
  return out;
}

/** The items to text: due in the last 24 hours, not texted before, not covered by an urgent call; by rank, oldest due first. Pure. */
export function pickItems(items: AdaItem[], o: { texted: Set<string>; covered: { refs: Set<string>; keys: Set<string>; links: Set<string> }; now: number }): AdaItem[] {
  const seen = new Set<string>();
  return items
    .filter((i) => i.dueAt <= o.now && i.dueAt > o.now - ADA_TEXTS.freshMs)
    .filter((i) => !o.texted.has(i.key))
    .filter((i) => !(o.covered.refs.has(i.ref) || o.covered.keys.has(i.ref) || o.covered.keys.has(i.key) || o.covered.links.has(i.link)))
    .filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true)))
    .sort((a, b) => a.rank - b.rank || a.dueAt - b.dueAt);
}

/** The text: one item = "Ada: <what> → <link>"; several = a heading, then one "• <what> → <link>" line each. Pure. */
export function adaText(cfg: Pick<Config, 'hqPublicUrl'>, items: AdaItem[]): string {
  const shown = items.slice(0, ADA_TEXTS.maxLines);
  const line = (i: AdaItem) => `${textLine(i.what, 110)} → ${hqLink(cfg, i.link)}`;
  if (shown.length === 1) return `Ada: ${line(shown[0])}`;
  const more = items.length - shown.length;
  return [`Ada: ${items.length} things need you`, '', ...shown.map((i) => `• ${line(i)}`), ...(more > 0 ? [`+${more} more → ${hqLink(cfg, 'needs')}`] : [])].join('\n');
}

// ---------- the signals (Postgres) ----------
/** (a) To-do asks: high priority, client-facing or money, due today or overdue, open and not snoozed. */
async function askItems(db: Db, now: Date): Promise<AdaItem[]> {
  const today = nyDay(now);
  const rows = (await db.query(
    `SELECT id, title, due_date::text AS due, created_at FROM hq_asks WHERE done_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= $1)
       AND due_date IS NOT NULL AND due_date <= $2::date AND (priority='high' OR client_facing OR money) AND created_at <= $3 ORDER BY id LIMIT 50`,
    [now, today, new Date(now.getTime() - ADA_TEXTS.blockingMs)])).rows;
  return rows.map((r) => {
    const due = String(r.due).slice(0, 10);
    // Due today: due since it was made (or this morning); overdue: since the start of today, so it is texted once today.
    const dueAt = Math.max(new Date(r.created_at).getTime() + ADA_TEXTS.blockingMs, nyWallToUtc(today, '08:00').getTime());
    return { key: `ask:${r.id}`, ref: `ask:${r.id}`, link: needsFocus([`ask:${r.id}`]), rank: 3, dueAt: Math.min(dueAt, now.getTime()), what: `${due < today ? 'Overdue' : 'Due today'}: ${textLine(r.title, 90)}` };
  });
}
/** (b) Atlas's client messages (a client's Slack message or email that needs Alex) unread in HQ for an hour. */
async function clientItems(db: Db, now: Date): Promise<AdaItem[]> {
  const rows = (await db.query(
    `SELECT m.id, m.thread_id, m.text, m.dedupe_key, m.created_at FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id JOIN hq_users u ON u.id=t.user_id
      WHERE m.proactive AND m.author='Atlas' AND m.kind='needs_you' AND m.read_at IS NULL AND u.role='owner'
        AND (m.dedupe_key LIKE 'slack-in:%' OR m.dedupe_key LIKE 'gmail-in:%' OR m.dedupe_key LIKE 'slack-changes:%')
        AND m.created_at > $1 AND m.created_at <= $2 ORDER BY m.id LIMIT 50`,
    [new Date(now.getTime() - ADA_TEXTS.freshMs), new Date(now.getTime() - ADA_TEXTS.unreadMs)])).rows;
  return rows.map((r) => {
    const ref = String(r.dedupe_key).replace(/:u\d+$/, '');
    const first = String(r.text ?? '').split('\n').find((l) => l.trim()) ?? '';
    const who = textLine(first.replace(/[*_`>]/g, '').replace(/\s*(wrote in your Slack channel|emailed you).*$/i, ''), 70);
    const at = new Date(r.created_at).getTime();
    return { key: `client:${ref}`, ref, link: `chat/Atlas/${r.thread_id}`, rank: 1, dueAt: at + ADA_TEXTS.unreadMs, what: `Client message unread ${ageLabel(now.getTime() - at)}: ${who || 'a client'}` };
  });
}
/** (c) Agent tasks waiting on Alex for over 24 hours; non-core engine jobs failing 3+ times in 2 hours, none succeeded. */
async function stuckItems(db: Db, now: Date): Promise<AdaItem[]> {
  const out: AdaItem[] = [];
  const tasks = (await db.query(
    `SELECT id, agent, title, decision_rec, COALESCE(updated_at, created_at) AS at FROM hq_agent_tasks WHERE status='waiting_alex' AND COALESCE(updated_at, created_at) <= $1 ORDER BY id LIMIT 50`,
    [new Date(now.getTime() - ADA_TEXTS.taskMs)])).rows;
  for (const t of tasks) {
    const at = new Date(t.at).getTime();
    const rec = /^rec[A-Za-z0-9]{14}$/.test(String(t.decision_rec ?? '')) ? String(t.decision_rec) : '';
    // A task on a Decisions card is the card: one key, so it is never texted twice.
    out.push({ key: rec ? `card:${rec}` : `task:${t.id}`, ref: rec || `task:${t.id}`, link: rec ? `decisions/${rec}` : taskRoute(String(t.agent), Number(t.id)), rank: 4, dueAt: at + ADA_TEXTS.taskMs,
      what: `Stuck on you ${ageLabel(now.getTime() - at)}: ${t.agent}, ${textLine(t.title, 80)}` });
  }
  const jobs = (await db.query(
    `SELECT kind, count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status='succeeded')::int AS ok, max(updated_at) FILTER (WHERE status='failed') AS at
       FROM jobs WHERE NOT dry_run AND updated_at > $1 AND NOT (kind = ANY($2)) GROUP BY kind ORDER BY kind LIMIT 50`,
    [new Date(now.getTime() - 2 * 3_600_000), CORE_KINDS])).rows;
  for (const j of jobs) {
    if (j.failed < ADA_TEXTS.jobFails || j.ok > 0) continue;
    out.push({ key: `job:${j.kind}:${nyDay(now)}`, ref: `job:${j.kind}`, link: runsRoute('Riley', String(j.kind)), rank: 5, dueAt: new Date(j.at).getTime(), what: `${j.kind} failed ${j.failed} times in 2 h` });
  }
  return out;
}

export interface AdaTextsDeps {
  /** Twilio's REST API is reached through this (tests pass a fake: nothing goes out from tests). */
  twilioFetch?: typeof fetch;
  /** The open Decisions cards (default: the cached read from Airtable / Postgres). */
  cards?: () => Promise<Pick<DecisionCard, 'id' | 'title' | 'agent' | 'client' | 'pile' | 'action' | 'created' | 'isReply'>[]>;
  at?: Pick<HqAirtable, 'list'> | null;
}
export interface AdaTextsResult { sent: number; items: number; skipped: string }

/** NY midnight today. */
const dayStart = (now: Date) => nyWallToUtc(nyDay(now), '00:00');

/** One look: maybe one text. Never throws for one bad source; never texts anyone but URGENT_CALL_TO. */
export async function adaTextsTick(db: Db, cfg: Config, deps: AdaTextsDeps = {}, now = new Date()): Promise<AdaTextsResult> {
  const res = (skipped: string, items = 0, sent = 0): AdaTextsResult => ({ sent, items, skipped });
  if (!adaTextsState(cfg).on) return res('off on the server');
  const st = await getUrgentSettings(db);
  if (!st.adaTexts) return res('off in HQ');
  if (inQuiet(now, st)) return res('quiet hours');
  const last = (await db.query(`SELECT max(sent_at) AS at FROM hq_ada_texts`)).rows[0]?.at;
  if (last && now.getTime() - new Date(last).getTime() < ADA_TEXTS.gapMs) return res('texted in the last 30 minutes');
  const today = Number((await db.query(`SELECT count(*)::int AS n FROM hq_ada_texts WHERE sent_at >= $1`, [dayStart(now)])).rows[0].n);
  if (today >= cfg.adaTextsPerDay) return res(`daily cap (${cfg.adaTextsPerDay}) reached`);

  const all: AdaItem[] = [];
  const errors: string[] = [];
  const cards = deps.cards ?? (deps.at ? async () => (await import('./decisions.js')).cachedPendingDecisions(deps.at!) : null);
  const sources: [string, () => Promise<AdaItem[]>][] = [
    ['cards', async () => (cards ? cardItems(await cards(), now.getTime()) : [])],
    ['asks', () => askItems(db, now)], ['client messages', () => clientItems(db, now)], ['stuck', () => stuckItems(db, now)],
  ];
  for (const [name, f] of sources) { try { all.push(...(await f())); } catch (e) { errors.push(`${name}: ${String((e as Error).message ?? e).slice(0, 80)}`); } }

  const texted = new Set<string>((await db.query(`SELECT unnest(item_keys) AS k FROM hq_ada_texts WHERE status='sent' AND sent_at > $1`, [new Date(now.getTime() - 30 * DAY_MS)])).rows.map((r) => String(r.k)));
  const calls = (await db.query(`SELECT ref, dedupe_key, link FROM hq_urgent_calls WHERE type <> 'test' AND created_at > $1`, [new Date(now.getTime() - ADA_TEXTS.overlapMs)])).rows;
  const covered = { refs: new Set(calls.map((c) => String(c.ref ?? '')).filter(Boolean)), keys: new Set(calls.map((c) => String(c.dedupe_key))), links: new Set(calls.map((c) => String(c.link ?? '')).filter((l) => l && l !== 'today')) };
  const items = pickItems(all, { texted, covered, now: now.getTime() });
  if (!items.length) { await setWatchState(db, ADA_TEXTS_STATE, { error: errors.join('; ') }, now); return res('nothing new', 0); }

  const body = adaText(cfg, items);
  const keys = items.map((i) => i.key);
  try {
    await createTwilio(cfg, deps.twilioFetch).sms(cfg.urgentCallTo ?? '', body);
    await db.query(`INSERT INTO hq_ada_texts (status, item_keys, body, sent_at) VALUES ('sent',$1,$2,$3)`, [keys, body, now]);
    await setWatchState(db, ADA_TEXTS_STATE, { error: errors.join('; ') }, now);
    return res('', items.length, 1);
  } catch (e) {
    const err = scrub(String((e as Error).message ?? e)).slice(0, 300);
    // A failed try still counts toward the cap and the 30-minute gap (no retry storm); its items stay un-texted.
    await db.query(`INSERT INTO hq_ada_texts (status, item_keys, body, error, sent_at) VALUES ('failed',$1,$2,$3,$4)`, [keys, body, err, now]);
    await setWatchState(db, ADA_TEXTS_STATE, { error: err }, now);
    return res(`text failed: ${err}`, items.length);
  }
}

/** For HQ → Notifications: on/off on the server and why, the cap, texts sent today. */
export async function adaTextsView(db: Db, cfg: Config, now = new Date()) {
  const s = adaTextsState(cfg);
  const r = (await db.query(`SELECT count(*) FILTER (WHERE status='sent')::int AS sent, max(sent_at) AS last FROM hq_ada_texts WHERE sent_at >= $1`, [dayStart(now)])).rows[0];
  return { on: s.on, reason: s.reason, perDay: cfg.adaTextsPerDay, sentToday: Number(r?.sent ?? 0), lastAt: r?.last ? new Date(r.last).toISOString() : null };
}
