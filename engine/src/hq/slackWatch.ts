// Atlas watches the Slack client channels (Alex 2026-11-30): "Atlas watches Slack because he's the client success
// manager… I shouldn't have to keep saying all these things." And: "IMPORTANT things only, never noise": message Alex
// only when a client asks something, raises a problem, makes a request or needs him; never chit-chat or "thanks"; never
// while Alex (anyone at Dulcy) is already talking with that client (a Dulcy reply in the last 30 minutes). A data
// question ("how many meetings have we booked this week?") is answered from the real numbers (Airtable); when Atlas is
// not sure, the message says what is unknown.
//
// Which channels: Airtable Workspace IDs, Status Active, the "Slack Channel" field (a channel ID), Dulcy's own workspace
// excluded (internal channels are never watched). How it hears: every Slack "message" event (POST /hooks/slack, the
// app's message.channels / message.groups subscription) is kept in hook_events and kicks this watch at once; a poll of
// each client channel's history (ATLAS_SLACK_POLL_MIN, default 3; 15 once Slack events are on) catches dropped events.
// Each message is handled once ever (hq_push_seen "slackin:<channel>:<ts>"), cursors in hq_watch_state, the first look
// only records. The reply is a draft card (hq_chat_sends 'slack'): only Alex's tap posts it (by the Dulcy bot, in the
// client's thread). Nothing is posted, sent or changed here.
// Urgent call (Alex 2026-12-11): the same model call also says whether the message is a SERIOUS client-negative one
// (upset, a billing dispute like "you billed me for 5 booked calls, 2 didn't show, can you relook?", or wants to leave,
// cancel or pause). If so Atlas calls Alex (urgentQueue.clientNegativeItem, once per message), on top of the chat
// message. Routine notes ("today's call no-showed") never call. A message that arrives while Dulcy is already talking
// with the client (a Dulcy reply in the last 30 minutes) is skipped before the model, so it does not call either.
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { agentMessageSafe, type PostedMessage } from './agentMessages.js';
import { CLIENT_NEGATIVE_KINDS, clientNegativeItem, queueUrgent, seriousNegative, type ClientNegativeKind } from './urgentQueue.js';
import { SLACK_CATEGORIES, claimItem, getWatchState, isSeen, setWatchState, slackImportance, type SlackCategory } from './watches.js';
import { pushText } from './push.js';
import { redactText } from './chatEngine.js';
import { readKnowledge } from '../agents/knowledge.js';
import { createSlackClient, type SlackMessage, type SlackUser } from '../providers/slack.js';
import { alexVoice } from '../agents/alexVoice.js';
import { defaultChangeBrain, defaultChangeWriter, slackChangeRequest, type ChangeBrain, type ChangeWriter } from './slackChanges.js';

export const SLACK_WATCH = { perRun: 10, eventsPerRun: 300, historyLimit: 50, judgePerDay: 200, channelsCacheMs: 10 * 60_000, contextMs: 6 * 3_600_000 } as const;
export const EVENTS_STATE = 'atlas-slack-events';

export interface ClientChannel { channel: string; client: string; wsRec: string; wsId: number }
export interface SlackReader {
  channels(): Promise<ClientChannel[]>;
  history(channel: string, oldest: string, limit: number): Promise<SlackMessage[]>;
  /** The message at ts with its thread (conversations.replies works for any message). */
  replies(channel: string, ts: string, limit: number): Promise<SlackMessage[]>;
  user(id: string): Promise<SlackUser | null>;
  team(): Promise<string>;
}
export interface JudgeIn { client: string; who: string; text: string; context: string; facts: string; clientFile: string }
export interface JudgeOut {
  category: SlackCategory; said: string[]; needs: string; reply: string; confident: boolean; unknown: string[];
  /** Serious client-negative (2026-12-11): none | upset | billing_dispute | leaving, and their words in a few words. */
  negative?: ClientNegativeKind; negativeSaid?: string;
}
export interface SlackBrain { judge(x: JudgeIn): Promise<JudgeOut> }
/** The client's real numbers for a data question (campaigns, meetings, interested replies), as plain lines. */
export type ClientFacts = (c: ClientChannel) => Promise<string>;

// ---------- rules (pure) ----------
const ACK = /^(?:thanks?(?: (?:so much|a lot|again|guys|team|alex))?|thank you(?: (?:so much|guys|team|alex))?|thx|ty|tysm|ok(?:ay)?|k|cool|great|awesome|perfect|sounds good|got it|will do|nice|love it|amazing|noted|yes|yep|yup|sure|no worries|np|lol|haha|good morning|morning|hi|hello|hey)(?:\s*[!.]*\s*)$/i;
/** A message too small to matter (emoji, "thanks", "ok"), or nothing at all. Pure. */
export function slackChitChat(text: string): boolean {
  const t = String(text ?? '').replace(/<@[A-Z0-9]+>/g, '').replace(/:[a-z0-9_+-]+:/gi, '').replace(/\p{Extended_Pictographic}|️|‍/gu, '').replace(/\s+/g, ' ').trim();
  if (!t) return true;
  return ACK.test(t);
}
/** A Slack channel ID inside the Workspace IDs "Slack Channel" cell (an ID, a link or "#name (C…)"). Pure. */
export const channelIdOf = (x: unknown) => /\b([CG][A-Z0-9]{8,})\b/.exec(String(x ?? ''))?.[1] ?? '';
const tsMs = (ts: string) => Math.round(Number(ts) * 1000) || 0;

// ---------- defaults ----------
let channelsCache: { at: number; list: ClientChannel[] } | null = null;
export const _resetSlackWatchCache = () => { channelsCache = null; };
export function defaultSlackReader(cfg: Config, at: Pick<HqAirtable, 'list'> | undefined): SlackReader | null {
  if (!cfg.slackBotToken || !at) return null;
  const slack = createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl, timeoutMs: 15_000 });
  const users = new Map<string, SlackUser | null>();
  let team = '';
  return {
    async channels() {
      if (channelsCache && Date.now() - channelsCache.at < SLACK_WATCH.channelsCacheMs) return channelsCache.list;
      const { DULCY_WS } = await import('./salesInsights.js');
      const rows = await at.list('tblcjRBGJEWh5KgOt', `AND({Status}='Active',{Slack Channel}!='')`, ['Name', 'ID', 'Slack Channel'], 200, { byName: true });
      const list = rows.filter((r) => r.id !== DULCY_WS).map((r) => ({ channel: channelIdOf(r.fields['Slack Channel']), client: String(r.fields.Name ?? '').trim(), wsRec: r.id, wsId: Number(r.fields.ID) || 0 })).filter((c) => c.channel && c.client);
      channelsCache = { at: Date.now(), list };
      return list;
    },
    history: (ch, oldest, limit) => slack.history(ch, oldest, limit),
    replies: (ch, ts, limit) => slack.replies(ch, ts, limit),
    async user(id) {
      if (!users.has(id)) users.set(id, await slack.user(id).catch(() => null));
      return users.get(id) ?? null;
    },
    async team() { if (!team) team = await slack.team().catch(() => ''); return team; },
  };
}

const JudgeSchema = z.object({ category: z.enum(SLACK_CATEGORIES), said: z.array(z.string()), needs: z.string(), reply: z.string(), confident: z.boolean(), unknown: z.array(z.string()),
  client_negative: z.enum(CLIENT_NEGATIVE_KINDS), negative_said: z.string() });
const JUDGE = `You are Atlas, client success manager at Dulcy (an agency that books sales meetings for B2B service businesses with cold email; Alex owns it). A client just wrote in their shared Slack channel with Dulcy. Decide and draft.
category (ONE):
- question: they ask something.
- data_question: they ask for numbers about their campaigns (meetings booked, replies, leads, sends).
- problem: something is wrong or they are unhappy.
- request: they ask Dulcy to do or change something.
- needs_alex: they need Alex personally (a decision, a call, billing, contract).
- fyi: information only, nothing to answer.
- chit_chat: greetings, small talk, jokes.
- thanks: thanks / ok / acknowledgement only.
Be strict: when nothing needs an answer it is fyi, chit_chat or thanks.
said: 1 to 3 short bullets of what they said. needs: one line, what is needed from Dulcy.
reply: the Slack reply Alex could post (short, friendly, plain; no greeting fluff). Use ONLY the FACTS given: never invent numbers, results, dates, prices or promises. For a data question, answer with the exact numbers from FACTS and say where they come from in a few words. If FACTS do not answer it, do not guess: say Dulcy will check and come back.
confident: true only if every number and claim in the reply is in FACTS. unknown: what you could not find (empty if nothing).
client_negative (ONE), strict: is this a SERIOUS negative message from the client?
- billing_dispute: they dispute or question what they were billed or charged (e.g. "you billed me for 5 booked calls, 2 didn't show, can you relook?").
- leaving: they want to (or threaten to) leave, cancel, pause, stop or not renew.
- upset: they are clearly upset or unhappy with Dulcy or the results.
- none: everything else, including routine notes ("today's call no-showed"), scheduling, normal questions and requests.
negative_said: when not none, what they said in a few words (e.g. "2 of 5 billed calls didn't show"); else empty.`;
/** Atlas's Slack instructions with Alex's voice (Talk like Alex, 2026-11-30). */
export const slackJudgeSystem = (knowledgeDir: string) => `${JUDGE}\n\n${alexVoice(knowledgeDir)}`;
export function defaultSlackBrain(cfg: Config): SlackBrain | null {
  if (!cfg.anthropicApiKey) return null;
  return {
    async judge(x) {
      const { createClaude } = await import('../providers/claude.js');
      const c = createClaude({ tag: { agent: 'Atlas', job: 'Slack watch' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
      const r = await c.structured(JudgeSchema, [slackJudgeSystem(cfg.knowledgeDir)], `Now: ${new Date().toLocaleString('en-US', { timeZone: cfg.alexTimeZone })} (${cfg.alexTimeZone}).`,
        `Client: ${x.client}\n\nFACTS (the only facts you may use):\n${x.facts || '(none)'}\n\nCLIENT FILE:\n${x.clientFile || '(none)'}\n\nRECENT MESSAGES (oldest first):\n${x.context || '(none)'}\n\nTHE NEW MESSAGE from ${x.who}:\n${x.text}`, 'low');
      return { category: r.category, said: r.said.slice(0, 3), needs: r.needs, reply: r.reply.trim().slice(0, 3000), confident: !!r.confident, unknown: r.unknown.slice(0, 5), negative: r.client_negative, negativeSaid: r.negative_said.trim().slice(0, 200) };
    },
  };
}

/** Midnight at the start of a calendar day (YYYY-MM-DD) in a time zone, as UTC ms. Pure. */
export function tzMidnight(day: string, tz: string): number {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess));
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
  const wall = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'));
  return guess - (wall - guess);
}
/** Monday 00:00 of this week in a time zone, as UTC ms. Pure. */
export function weekStartMs(now: number, tz: string): number {
  const day = new Date(now).toLocaleDateString('en-CA', { timeZone: tz });
  const back = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
  return tzMidnight(new Date(Date.parse(`${day}T12:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10), tz);
}

/** The client's numbers from Airtable (Campaigns, Emails): live campaigns, meetings booked and interested replies. */
export function defaultClientFacts(cfg: Config, db: Db, at: Pick<HqAirtable, 'list'> | undefined): ClientFacts | null {
  if (!at) return null;
  return async (c) => {
    const now = Date.now();
    const lines: string[] = [];
    const { cachedCampaigns, factsOf, groupOf } = await import('./campaigns.js');
    try {
      const src = await cachedCampaigns(at, db);
      // Only campaigns that are really sending (Alex 2026-12-03: the bot told Joel an August draft with 0 sends,
      // "Vendors II", was "in the build"). Old draft records are left out; what is being built comes from the plans below.
      const camps = src.campaigns.map(factsOf).filter((x) => x.clientRec === c.wsRec && (groupOf(x.status) === 'live' || (groupOf(x.status) !== 'done' && x.sent > 0)));
      lines.push(camps.length
        ? `Campaigns now (campaign records): ${camps.map((x) => `"${x.name}" ${x.status}: ${x.sent.toLocaleString('en-US')} sent, ${x.replies} replies, ${x.interested} interested, ${x.bookedKnown ? `${x.booked} meetings booked` : 'meetings booked not recorded'}, ${Math.round(x.progress * 100)}% done`).join('; ')}.`
        : 'Campaigns now: none running.');
    } catch { lines.push('Campaigns: could not be read.'); }
    // Being built now: only the campaign plans in progress (never a stale draft record).
    try {
      const { ACTIVE } = await import('../agents/campaignPlan.js');
      const plans = (await db.query(`SELECT COALESCE(NULLIF(list_name,''), plan->>'campaign_name', '') AS name, state FROM campaign_plans WHERE ws_rec=$1 AND state = ANY($2) ORDER BY id`, [c.wsRec, ACTIVE])).rows;
      lines.push(plans.length ? `Being built now (campaign plans in progress): ${plans.map((p) => `"${p.name || 'a new campaign (name not set yet)'}" at step ${p.state}`).join('; ')}.` : 'Being built now: no campaign plans in progress. Never say a campaign is "in the build" unless it is listed here.');
    } catch { lines.push('Campaigns being built: could not be read.'); }
    if (c.wsId) {
      try {
        const rows = await at.list('tblADFhWhTcLrl1UY', `OR(IS_AFTER({Meeting Booked At},DATEADD(NOW(),-40,'days')),IS_AFTER({Latest Reply Time},DATEADD(NOW(),-40,'days')))`,
          ['Workspace ID (Bison)', 'Meeting Booked At', 'Latest Reply Time', 'Lead Status'], 5000, { byName: true });
        const v = (x: unknown) => String(Array.isArray(x) ? x[0] ?? '' : x ?? '').trim();
        const mine = rows.filter((r) => Number(v(r.fields['Workspace ID (Bison)'])) === c.wsId);
        const week = weekStartMs(now, cfg.alexTimeZone);
        const month = tzMidnight(`${new Date(now).toLocaleDateString('en-CA', { timeZone: cfg.alexTimeZone }).slice(0, 8)}01`, cfg.alexTimeZone);
        const count = (field: string, from: number, f: (r: any) => boolean = () => true) => mine.filter((r) => { const t = Date.parse(v(r.fields[field])); return Number.isFinite(t) && t >= from && t <= now && f(r); }).length;
        const weekLabel = new Date(week).toLocaleDateString('en-US', { timeZone: cfg.alexTimeZone, weekday: 'short', month: 'short', day: 'numeric' });
        lines.push(`Meetings booked (reply records, Meeting Booked At): this week since ${weekLabel}: ${count('Meeting Booked At', week)}; last 7 days: ${count('Meeting Booked At', now - 7 * 86_400_000)}; this month: ${count('Meeting Booked At', month)}.`);
        const interested = (r: any) => /interested/i.test(v(r.fields['Lead Status'])) && !/not interested/i.test(v(r.fields['Lead Status']));
        lines.push(`Interested replies (Lead Status Interested, by Latest Reply Time): this week: ${count('Latest Reply Time', week, interested)}; last 7 days: ${count('Latest Reply Time', now - 7 * 86_400_000, interested)}.`);
      } catch { lines.push('Meetings and replies: could not be read.'); }
    } else lines.push('Meetings and replies: UNKNOWN (no EmailBison workspace ID on the client).');
    return lines.join('\n');
  };
}

function clientFileText(cfg: Config, client: string): string {
  const slug = client.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const t = readKnowledge(cfg.knowledgeDir, `clients/${slug}.md`);
  return t ? t.split(/\n## 5\./)[0].slice(0, 6000) : '';
}

/** The chat message. Pure. */
export function slackWatchMessage(x: { c: ClientChannel; who: string; text: string; j: JudgeOut; canPost: boolean; inThread: boolean }): string {
  const said = x.j.said.length ? x.j.said.map((s) => `- ${s}`).join('\n') : x.text.split('\n').map((l) => `> ${l}`).join('\n');
  return [
    `**${x.who}** (${x.c.client}) wrote in your Slack channel${x.inThread ? ', in a thread' : ''}:`,
    said,
    x.j.needs ? `**What's needed:** ${x.j.needs}` : '',
    !x.j.confident || x.j.unknown.length ? `**Not sure:** ${x.j.unknown.length ? x.j.unknown.join('; ') : 'I could not confirm every fact in the draft'}. Check before you post it.` : '',
    x.j.reply ? (x.canPost
      ? 'My suggested reply is in the card below. Nothing is posted until you tap Send (it posts as the Dulcy bot, in their thread); or copy it and post it yourself. Tell me what to change and I\'ll redraft.'
      : `My suggested reply (copy and post it yourself; the Slack bot cannot post here):\n${x.j.reply.split('\n').map((l) => `> ${l}`).join('\n')}`) : 'No draft: tell me what to say and I\'ll write it.',
  ].filter(Boolean).join('\n\n');
}

export interface SlackWatchDeps {
  reader?: SlackReader | null; brain?: SlackBrain | null; facts?: ClientFacts | null; at?: Pick<HqAirtable, 'list'> & Partial<Pick<HqAirtable, 'create' | 'update'>>;
  /** A change request in Slack → Changes Requested (slackChanges.ts). Defaults from `at` and the light model. */
  changes?: { writer: ChangeWriter; brain: ChangeBrain } | null;
}
export interface SlackWatchResult { channels: number; candidates: number; messages: number; quiet: number; skipped: number; reasons: string[]; urgent?: number }
interface Candidate { channel: string; ts: string; threadTs?: string; evId?: number }

/** One look: new Slack event rows, and (poll) each client channel's history. Never posts anything. */
export async function slackClientWatch(db: Db, cfg: Config, deps: SlackWatchDeps = {}, now = new Date(), opts: { poll?: boolean } = {}): Promise<SlackWatchResult> {
  const out: SlackWatchResult = { channels: 0, candidates: 0, messages: 0, quiet: 0, skipped: 0, reasons: [] };
  const reader = deps.reader !== undefined ? deps.reader : defaultSlackReader(cfg, deps.at);
  if (!reader) return out;
  const chans = await reader.channels();
  out.channels = chans.length;
  const byChannel = new Map(chans.map((c) => [c.channel, c]));
  const cands: Candidate[] = [];
  let evCursor: number | null = null;
  // 1. Slack events already received (hook_events): the fast path.
  const ev = await getWatchState(db, EVENTS_STATE);
  if (!ev) {
    const max = Number((await db.query(`SELECT COALESCE(max(id),0) AS m FROM hook_events WHERE source='slack'`)).rows[0].m);
    await setWatchState(db, EVENTS_STATE, { cursor: String(max) }, now);
  } else {
    const rows = (await db.query(`SELECT id, info FROM hook_events WHERE source='slack' AND event='message' AND id > $1 ORDER BY id LIMIT $2`, [Number(ev.cursor) || 0, SLACK_WATCH.eventsPerRun])).rows;
    for (const r of rows) {
      const i = r.info ?? {};
      if (byChannel.has(String(i.channel)) && /^\d+\.\d+$/.test(String(i.ts))) cands.push({ channel: String(i.channel), ts: String(i.ts), evId: Number(r.id), ...(i.thread_ts ? { threadTs: String(i.thread_ts) } : {}) });
    }
    evCursor = rows.length ? Number(rows[rows.length - 1].id) : Number(ev.cursor) || 0;
  }
  // 2. The poll (backup, or the only path without Slack events): each channel's new top-level messages.
  if (opts.poll) {
    for (const c of chans) {
      const name = `atlas-slack:${c.channel}`;
      const st = await getWatchState(db, name);
      if (!st?.cursor) { await setWatchState(db, name, { cursor: (now.getTime() / 1000).toFixed(6) }, now); continue; }
      try {
        const msgs = await reader.history(c.channel, st.cursor, SLACK_WATCH.historyLimit);
        for (const m of msgs) if (!m.bot && Number(m.ts) > Number(st.cursor)) cands.push({ channel: c.channel, ts: m.ts });
        const newest = msgs.reduce((a, m) => (Number(m.ts) > Number(a) ? m.ts : a), st.cursor);
        await setWatchState(db, name, { cursor: newest }, now);
      } catch (e) { await setWatchState(db, name, { error: String((e as Error).message ?? e) }, now); out.reasons.push(`${c.client}: ${String((e as Error).message ?? e).slice(0, 80)}`); }
    }
  }
  const seenNow = new Set<string>();
  const todo: Candidate[] = [];
  for (const c of cands) { const k = `${c.channel}:${c.ts}`; if (!seenNow.has(k) && !(await isSeen(db, `slackin:${k}`))) { seenNow.add(k); todo.push(c); } }
  out.candidates = todo.length;
  // The events cursor moves past what this run handles; events left for the next run (over perRun) are read again.
  const left = todo.slice(SLACK_WATCH.perRun).filter((c) => c.evId).map((c) => c.evId!);
  if (evCursor !== null) await setWatchState(db, EVENTS_STATE, { cursor: String(left.length ? Math.min(...left) - 1 : evCursor) }, now);
  if (!todo.length) return out;
  const brain = deps.brain !== undefined ? deps.brain : defaultSlackBrain(cfg);
  const facts = deps.facts !== undefined ? deps.facts : defaultClientFacts(cfg, db, deps.at);
  const changes = deps.changes !== undefined ? deps.changes : (() => {
    if (!cfg.atlasSlackChangesOn || !deps.at?.create || !deps.at?.update) return null;
    const b = defaultChangeBrain(cfg);
    return b ? { writer: defaultChangeWriter(deps.at as Pick<HqAirtable, 'list' | 'create' | 'update'>), brain: b } : null;
  })();
  const dulcyIds = new Set([...cfg.slackApprovers, ...cfg.slackDulcyUsers]);
  const ourTeam = await reader.team().catch(() => '');
  const isDulcy = async (m: SlackMessage): Promise<boolean> => {
    if (m.bot) return true;
    if (!m.user) return false;
    if (dulcyIds.has(m.user)) return true;
    if (m.userTeam && ourTeam && m.userTeam !== ourTeam) return false;
    const u = await reader.user(m.user).catch(() => null);
    if (!u) return false;
    return u.bot || (!!ourTeam && u.teamId === ourTeam && !u.guest);
  };
  const judgedToday = Number((await db.query(`SELECT count(*)::int AS n FROM hq_push_seen WHERE key LIKE 'slackjudge:%' AND seen_at > $1`, [new Date(now.getTime() - 86_400_000)])).rows[0].n);
  let judged = 0;
  for (const cand of todo.slice(0, SLACK_WATCH.perRun)) {
    const c = byChannel.get(cand.channel)!;
    if (!(await claimItem(db, `slackin:${cand.channel}:${cand.ts}`, now))) continue;
    let thread: SlackMessage[] = [];
    try { thread = await reader.replies(cand.channel, cand.threadTs ?? cand.ts, 50); } catch (e) { out.reasons.push(`${c.client}: could not read the message (${String((e as Error).message ?? e).slice(0, 60)})`); continue; }
    const m = thread.find((x) => x.ts === cand.ts);
    if (!m) { out.skipped++; out.reasons.push(`${c.client}: message gone`); continue; }
    if (m.bot || (m.subtype && !['file_share', 'thread_broadcast'].includes(m.subtype))) { out.skipped++; continue; }
    if (await isDulcy(m)) { out.skipped++; out.reasons.push(`${c.client}: from the Dulcy team`); continue; }
    if (slackChitChat(m.text)) { out.quiet++; out.reasons.push(`${c.client}: chit-chat`); continue; }
    const inThread = !!m.threadTs && m.threadTs !== m.ts;
    // Context and "is Dulcy already talking with them": the thread, or the channel's last hours for a top-level message.
    let context: SlackMessage[] = inThread ? thread : [];
    if (!inThread) {
      try { context = (await reader.history(cand.channel, (Number(m.ts) - SLACK_WATCH.contextMs / 1000).toFixed(6), 20)).sort((a, b) => Number(a.ts) - Number(b.ts)); } catch { context = []; }
      context = [...context, ...thread.filter((x) => x.ts !== m.ts)];
    }
    let lastDulcyAt = 0;
    for (const x of context) if (x.ts !== m.ts && (await isDulcy(x))) lastDulcyAt = Math.max(lastDulcyAt, tsMs(x.ts));
    const who = (m.user ? (await reader.user(m.user).catch(() => null))?.name : '') || `Someone at ${c.client}`;
    // A change request for a campaign waiting on them (Alex 2026-12-09): recorded like the portal's Request changes, so
    // the 48-hour clock cannot approve the old copy. Runs even while Dulcy is mid-conversation with them.
    if (changes) {
      try {
        const ctxLines = context.filter((x) => x.ts !== m.ts).slice(-12).map((x) => `- ${dulcyIds.has(x.user) ? 'Dulcy' : x.user || 'someone'}: ${redactText(x.text.replace(/\s+/g, ' '), 400)}`).join('\n');
        const cr = await slackChangeRequest(changes.writer, changes.brain, { wsRec: c.wsRec, client: c.client, who, text: redactText(m.text, 3000), context: ctxLines, when: new Date(tsMs(m.ts) || now.getTime()) });
        if (cr) {
          const posted = await agentMessageSafe(db, 'Atlas', cr.message, { kind: 'needs_you', push: 'client', link: `clients/${c.wsRec}`, title: pushText(`${c.client}: ${cr.recorded ? `changes requested on ${cr.recorded}` : 'asked for changes in Slack'}`, 80), dedupeKey: `slack-changes:${cand.channel}:${m.ts}` }, now);
          if (posted.length) out.messages++;
          out.reasons.push(`${c.client}: change request${cr.recorded ? ` recorded on "${cr.recorded}"` : ' (campaign not clear)'}`);
        }
      } catch (e) { out.reasons.push(`${c.client}: change request check failed (${String((e as Error).message ?? e).slice(0, 80)})`); }
    }
    if (!brain) {
      // No model: the rules alone (a question mark = a question); never a guessed reply.
      const category: SlackCategory = /\?/.test(m.text) ? 'question' : 'fyi';
      const imp = slackImportance({ category, lastDulcyAt, now: now.getTime() });
      if (!imp.post) { out.quiet++; out.reasons.push(`${c.client}: ${imp.why}`); continue; }
      const posted = await agentMessageSafe(db, 'Atlas', `${slackWatchMessage({ c, who, text: m.text, j: { category, said: [], needs: '', reply: '', confident: true, unknown: [] }, canPost: false, inThread })}\n\n(No draft: the chat model is off on the server.)`, {
        kind: 'needs_you', push: 'client', link: `clients/${c.wsRec}`, dedupeKey: `slack-in:${cand.channel}:${m.ts}`,
      }, now);
      if (posted.length) out.messages++;
      continue;
    }
    // Before the model: a Dulcy reply in the last 30 minutes already means "stay quiet" whatever it is.
    if (slackImportance({ category: 'question', lastDulcyAt, now: now.getTime() }).post === false) { out.quiet++; out.reasons.push(`${c.client}: Dulcy is already talking with them`); continue; }
    if (judgedToday + judged >= SLACK_WATCH.judgePerDay) { out.reasons.push(`${c.client}: today's limit`); continue; }
    let j: JudgeOut;
    try {
      const f = facts ? await facts(c).catch(() => '') : '';
      const ctxText = context.filter((x) => x.ts !== m.ts).slice(-12).map((x) => `- ${new Date(tsMs(x.ts)).toISOString().slice(0, 16)} ${dulcyIds.has(x.user) ? 'Dulcy' : x.user || 'someone'}: ${redactText(x.text.replace(/\s+/g, ' '), 400)}`).join('\n');
      j = await brain.judge({ client: c.client, who, text: redactText(m.text, 3000), context: ctxText, facts: f, clientFile: clientFileText(cfg, c.client) });
      judged++;
      await claimItem(db, `slackjudge:${cand.channel}:${cand.ts}`, now);
    } catch { out.reasons.push(`${c.client}: the model did not answer`); continue; }
    const imp = slackImportance({ category: j.category, lastDulcyAt, now: now.getTime() });
    // A serious client-negative message always reaches Alex (chat message + Atlas's urgent call), whatever the category.
    const neg = seriousNegative(j.negative ?? 'none', m.text);
    if (!imp.post && neg === 'none') { out.quiet++; out.reasons.push(`${c.client}: ${imp.why}`); continue; }
    const canPost = !!cfg.slackBotToken;
    const posted: PostedMessage[] = await agentMessageSafe(db, 'Atlas', slackWatchMessage({ c, who, text: m.text, j, canPost, inThread }), {
      kind: 'needs_you', push: 'client', link: `clients/${c.wsRec}`,
      title: pushText(`${c.client}: ${j.said[0] ?? m.text}`, 80), dedupeKey: `slack-in:${cand.channel}:${m.ts}`,
      ...(j.reply && canPost ? { send: { channel: 'slack' as const, payload: { to: `${c.client} Slack channel`, subject: '', body: j.reply, channel: cand.channel, client: c.client, threadTs: m.threadTs ?? m.ts } } } : {}),
    }, now);
    if (posted.length) out.messages++;
    if (neg !== 'none') {
      const id = await queueUrgent(db, cfg, clientNegativeItem({
        source: 'slack', id: `${cand.channel}:${m.ts}`, client: c.client, kind: neg, said: j.negativeSaid || j.said[0] || m.text,
        link: posted[0] ? `chat/Atlas/${posted[0].threadId}` : `clients/${c.wsRec}`, ref: `slack-in:${cand.channel}:${m.ts}`,
      }), now);
      if (id) { out.urgent = (out.urgent ?? 0) + 1; out.reasons.push(`${c.client}: urgent call (${neg})`); }
    }
  }
  return out;
}
