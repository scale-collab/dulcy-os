// Agents message Alex in chat (Alex 2026-11-30): "Agents messaging me in chat, not only through Decisions — I agree.
// Decisions are for bigger things. Chat for everything else: agents' questions, updates. ... with ChatGPT, anytime
// something important came into my email I got a notification saying 'hey, they said this, I drafted a reply for you',
// or 'this happened but it needs you'."
//
// agentMessage(agent, text, {kind, link?, card?}) appends the agent's message to its chat with a person: the agent's
// "inbox" chat (one per person and agent, made on the first message) or a new chat (thread: 'new', e.g. one per
// prospect). It is UNREAD until that person opens the chat; the Chat tab and the agent show unread badges. The person
// answers in the same chat and the agent carries on there: it is the normal chat (chat.ts), with the same read-only
// tools and approval rules. Nothing is ever sent outside HQ from here.
//
// Phone push (flushAgentPushes): at most ONE push per agent per person per 10 minutes; what waits is grouped
// ("Cole: 3 new"). No push while the person is in HQ (presence.ts inHq: the badge shows it), none in quiet hours
// (the Urgent calls quiet hours, default 22:00-07:00 New York: held, then one push per agent when they end), and
// each kind follows the person's Notifications switch (agent / client / error). The push itself goes through
// push.ts notify() and its limits (one a minute per person, 60 a day).
import type { Db } from '../db/pool.js';
import type { HqUser } from './auth.js';
import { AGENTS, OWNER_ONLY, agentByName, type AgentName } from './agents.js';
import { notifySafe, pushText, type PushType } from './push.js';
import { inHq } from './presence.js';
import { publish } from '../instant/live.js';

export const AGENT_MSG_KINDS = ['question', 'update', 'needs_you'] as const;
export type AgentMsgKind = (typeof AGENT_MSG_KINDS)[number];
export const isAgentMsgKind = (x: unknown): x is AgentMsgKind => (AGENT_MSG_KINDS as readonly unknown[]).includes(x);
/** The Notifications switch an agent message belongs to. */
export type AgentPushKind = Extract<PushType, 'agent' | 'client' | 'error'>;

export const AGENT_MSG_LIMITS = {
  /** At most one push per agent per person in this window (what waits is grouped). */
  batchMs: 10 * 60_000,
  /** Message text kept (characters). */
  textMax: 6_000,
  /** A pending push older than this is not pushed any more (the message stays unread in HQ). */
  staleMs: 14 * 3_600_000,
} as const;

export interface AgentMessageOpts {
  kind: AgentMsgKind;
  /** An HQ route the message is about (thread/rec…, decisions/rec…, agents/Riley): an "Open" link under it. */
  link?: string;
  /** A Decision card (rec…): shown in the chat with Approve / Request changes / Reject (owner only), and linked. */
  card?: string;
  /** Who gets it: the owner(s) (default) or one person's HQ user id. */
  to?: 'owner' | number;
  /**
   * Kept for old callers and ignored (Alex 2026-12-01: "proactive agent messages go into ONE ongoing conversation per agent,
   * like Riley's"; Cole had about 7 chats, one per email). Every message goes into the agent's main chat with the person.
   * The one-time merge of the old per-item chats: cli.js merge-agent-threads (agentThreadsMerge.ts).
   */
  thread?: 'inbox' | 'new';
  /** Ignored (see thread). */
  threadKey?: string;
  /** Ignored for the chat's title (the main chat is "Messages from <agent>"); kept for old callers. */
  title?: string;
  /** The Notifications switch: agent (default), client (a client / prospect needs you), error (Riley). */
  push?: AgentPushKind;
  /** The same key is posted once, ever (a second call with it does nothing). */
  dedupeKey?: string;
  /**
   * Post into this exact chat instead of the agent's main chat (deep work, Alex 2026-12-11: the answer lands in the chat
   * where Alex asked). It must be this agent's own chat with a person (not an agent-to-agent chat); otherwise nothing is
   * posted. `to` is ignored: the chat's person gets it.
   */
  threadId?: number;
  /**
   * A draft shown under the message as a Send card (owners only; agents watch everything, 2026-11-30): an email (Gmail /
   * Close) or a Slack reply. Saved as a DRAFT in hq_chat_sends; only the owner's tap on Send sends it (chatSend.ts).
   */
  send?: { channel: 'gmail' | 'close' | 'slack' | 'wise'; payload: Record<string, unknown> };
}
export interface PostedMessage { messageId: number; threadId: number; userId: number }

const ROUTE = /^[A-Za-z0-9_\-./%?=&]{1,200}$/;
const cleanRoute = (x: unknown) => { const r = String(x ?? '').trim().replace(/^#?\/?/, ''); return ROUTE.test(r) && !/^https?:/i.test(r) ? r : ''; };
const isRec = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);

/** The people a message goes to: the owners, or one owner / member (an owner-only agent never reaches a member). */
async function recipients(db: Db, agent: AgentName, to: AgentMessageOpts['to']): Promise<{ id: number; role: string }[]> {
  const rows = (await db.query(
    `SELECT id, role FROM hq_users WHERE NOT disabled AND NOT pending AND ${typeof to === 'number' ? `id=$1 AND role IN ('owner','member')` : `role='owner'`} ORDER BY id`,
    typeof to === 'number' ? [to] : [])).rows as { id: number; role: string }[];
  return rows.filter((u) => u.role === 'owner' || !AGENTS[agent].ownerOnly);
}

/** The agent's inbox chat with this person (not archived), or a new one. */
async function inboxThread(db: Db, userId: number, agent: AgentName, title: string): Promise<number> {
  const r = await db.query(`SELECT id FROM hq_chat_threads WHERE user_id=$1 AND agent=$2 AND inbox AND asked_by='user' AND archived_at IS NULL ORDER BY id DESC LIMIT 1`, [userId, agent]);
  if (r.rows[0]) return Number(r.rows[0].id);
  return Number((await db.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title, inbox) VALUES ($1,$2,'user',$3,true) RETURNING id`, [userId, agent, title])).rows[0].id);
}

/**
 * An agent tells a person something in chat. Returns one row per person it went to (none: the same dedupeKey was
 * posted before, the agent is unknown, the text is empty, or nobody may get it). Never sends anything outside HQ.
 */
export async function agentMessage(db: Db, agentName: string, text: string, opts: AgentMessageOpts, now = new Date()): Promise<PostedMessage[]> {
  const agent = agentByName(agentName);
  const body = String(text ?? '').replace(/\u0000/g, '').trim().slice(0, AGENT_MSG_LIMITS.textMax);
  if (!agent || !body || !isAgentMsgKind(opts?.kind)) return [];
  const link = cleanRoute(opts.link);
  const card = isRec(opts.card) ? opts.card : '';
  const pushKind: AgentPushKind = opts.push === 'client' || opts.push === 'error' ? opts.push : 'agent';
  const title = `Messages from ${agent}`;
  const out: PostedMessage[] = [];
  let people: { id: number; role: string; threadId?: number }[];
  if (opts.threadId !== undefined) {
    const th = (await db.query(`SELECT t.id, t.user_id, t.agent, t.asked_by, u.role, u.disabled, u.pending FROM hq_chat_threads t JOIN hq_users u ON u.id=t.user_id WHERE t.id=$1`, [opts.threadId])).rows[0];
    if (!th || th.agent !== agent || th.asked_by !== 'user' || th.disabled || th.pending || !['owner', 'member'].includes(th.role) || (AGENTS[agent].ownerOnly && th.role !== 'owner')) return [];
    people = [{ id: Number(th.user_id), role: String(th.role), threadId: Number(th.id) }];
  } else people = await recipients(db, agent, opts.to ?? 'owner');
  for (const u of people) {
    // One dedupe key per person (a key posted to the owner is not posted to them again).
    const key = opts.dedupeKey ? `${String(opts.dedupeKey).slice(0, 180)}:u${u.id}` : null;
    if (key && (await db.query(`SELECT 1 FROM hq_chat_messages WHERE dedupe_key=$1`, [key])).rowCount) continue;
    // One ongoing conversation per agent and person (2026-12-01): never a new chat per item.
    const threadId = u.threadId ?? await inboxThread(db, u.id, agent, title);
    const tools: { name: string; input: unknown; note: string; card: string }[] = card && u.role === 'owner' ? [{ name: 'show_card', input: {}, note: 'card shown', card }] : [];
    let draftId = 0;
    if (opts.send && u.role === 'owner' && ['gmail', 'close', 'slack', 'wise'].includes(opts.send.channel)) {
      // A draft, never sent from here: the card's Send (the owner's tap) is the only way out.
      const d = draftId = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [threadId, agent, opts.send.channel, JSON.stringify(opts.send.payload), u.id])).rows[0].id);
      tools.push({ name: opts.send.channel === 'slack' ? 'draft_slack' : opts.send.channel === 'wise' ? 'payroll_wise' : 'draft_email', input: {}, note: opts.send.channel === 'wise' ? `payroll card #${d}: Alex taps Pay` : `draft #${d} ready: Alex taps Send`, card: `send:${d}` });
    }
    const r = await db.query(
      `INSERT INTO hq_chat_messages (thread_id, role, author, text, sources, tools, proactive, kind, link, dedupe_key, push_kind, push_state, created_at)
       VALUES ($1,'assistant',$2,$3,'[]',$4,true,$5,$6,$7,$8,'pending',$9) ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
      [threadId, agent, body, JSON.stringify(tools), opts.kind, link || null, key, pushKind, now]);
    if (!r.rows[0]) { if (draftId) await db.query(`DELETE FROM hq_chat_sends WHERE id=$1 AND status='draft'`, [draftId]); continue; }
    // A message in an archived chat brings it back; it becomes the chat that opens next for this agent.
    await db.query(`UPDATE hq_chat_threads SET updated_at=$2, archived_at=NULL WHERE id=$1`, [threadId, now]);
    if (card && u.role === 'owner') await db.query(`INSERT INTO hq_card_links (decision_rec, thread_id, agent, linked_by) VALUES ($1,$2,$3,$4) ON CONFLICT (decision_rec, thread_id) DO NOTHING`, [card, threadId, agent, agent]).catch(() => undefined);
    out.push({ messageId: Number(r.rows[0].id), threadId, userId: u.id });
  }
  if (out.length) {
    publish(['chat'], { ownerOnly: OWNER_ONLY.includes(agent) });
    kickAgentFlush();
  }
  return out;
}

/** agentMessage() that never throws (an agent's own work never stops because a chat message failed). */
export async function agentMessageSafe(db: Db, agent: string, text: string, opts: AgentMessageOpts, now = new Date()): Promise<PostedMessage[]> {
  try { return await agentMessage(db, agent, text, opts, now); } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'agent chat message not posted', agent, err: String((e as Error).message ?? e).slice(0, 200) }));
    return [];
  }
}

// ---------- unread ----------
/** Unread agent messages per agent for this person (their own chats, not archived; owner-only agents for owners only). */
export async function unreadCounts(db: Db, user: Pick<HqUser, 'id' | 'role'>): Promise<{ total: number; byAgent: Record<string, number> }> {
  const r = await db.query(
    `SELECT t.agent, count(*)::int AS n FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id
     WHERE t.user_id=$1 AND m.proactive AND m.read_at IS NULL AND t.archived_at IS NULL GROUP BY t.agent`, [user.id]);
  const byAgent: Record<string, number> = {};
  for (const x of r.rows) if (user.role === 'owner' || !OWNER_ONLY.includes(x.agent)) byAgent[x.agent] = Number(x.n);
  return { total: Object.values(byAgent).reduce((a, b) => a + b, 0), byAgent };
}
/** Unread agent messages per chat (for the chat list). */
export async function unreadByThread(db: Db, threadIds: number[]): Promise<Map<number, number>> {
  if (!threadIds.length) return new Map();
  const r = await db.query(`SELECT thread_id, count(*)::int AS n FROM hq_chat_messages WHERE thread_id = ANY($1::bigint[]) AND proactive AND read_at IS NULL GROUP BY thread_id`, [threadIds]);
  return new Map(r.rows.map((x) => [Number(x.thread_id), Number(x.n)]));
}
/** The person opened (or answered in) their own chat: its agent messages are read, and no longer pushed. */
export async function markThreadRead(db: Db, userId: number, threadId: number, now = new Date()): Promise<number> {
  const r = await db.query(
    `UPDATE hq_chat_messages m SET read_at=$3, push_state=CASE WHEN m.push_state='pending' THEN 'read' ELSE m.push_state END
     FROM hq_chat_threads t WHERE t.id=m.thread_id AND m.thread_id=$2 AND t.user_id=$1 AND m.proactive AND m.read_at IS NULL`, [userId, threadId, now]);
  const n = r.rowCount ?? 0;
  if (n) publish(['chat']);
  return n;
}

// ---------- pushes ----------
/** "Cole: 3 new" for several messages, else the agent and the first line. Pure. */
export function agentPushText(agent: string, texts: string[]): { title: string; body: string } {
  const clean = (t: string) => pushText(String(t ?? '').replace(/[*_`#>]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'), 200);
  if (texts.length <= 1) return { title: agent, body: clean(texts[0] ?? '') };
  return { title: `${agent}: ${texts.length} new`, body: clean(texts[texts.length - 1]) };
}

export interface AgentFlushResult { pushed: number; present: number; held: number; quiet: boolean }
/**
 * Push what waits, within the rules: per person and agent at most one push per 10 minutes (the rest grouped), none
 * while the person is in HQ (those are marked "present": the badge shows them), none in quiet hours (held). One
 * push per (person, agent, switch) group. Called every minute by the push loop and right after a message.
 */
export async function flushAgentPushes(db: Db, now = new Date(), deps: { quiet?: (now: Date) => Promise<boolean>; present?: (userId: number, now: number) => boolean } = {}): Promise<AgentFlushResult> {
  const out: AgentFlushResult = { pushed: 0, present: 0, held: 0, quiet: false };
  const rows = (await db.query(
    `SELECT m.id, m.text, m.push_kind, m.link, m.created_at, t.user_id, t.agent, t.id AS thread_id
     FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id
     WHERE m.push_state='pending' AND m.proactive ORDER BY m.id LIMIT 500`)).rows;
  if (!rows.length) return out;
  // Old news (e.g. pending through a long quiet stretch): left unread in HQ, not pushed.
  const stale = rows.filter((r) => now.getTime() - new Date(r.created_at).getTime() > AGENT_MSG_LIMITS.staleMs).map((r) => Number(r.id));
  if (stale.length) await db.query(`UPDATE hq_chat_messages SET push_state='off' WHERE id = ANY($1::bigint[]) AND push_state='pending'`, [stale]);
  const live = rows.filter((r) => !stale.includes(Number(r.id)));
  if (!live.length) return out;
  // No quiet hours for agent pushes (Alex 2026-11-30: "I don't care about quiet hours, I have that on my phone already").
  // AGENT_PUSH_QUIET=on brings them back (the Urgent-calls quiet hours).
  out.quiet = deps.quiet ? await deps.quiet(now) : (process.env.AGENT_PUSH_QUIET === 'on' ? await quietAt(db, now) : false);
  if (out.quiet) { out.held = live.length; return out; }
  const present = deps.present ?? inHq;
  const groups = new Map<string, typeof live>();
  for (const r of live) { const k = `${r.user_id}|${r.agent}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  for (const [k, list] of groups) {
    const [uid, agent] = [Number(k.split('|')[0]), k.split('|')[1]];
    const ids = list.map((r) => Number(r.id));
    if (present(uid, now.getTime())) {
      out.present += (await db.query(`UPDATE hq_chat_messages SET push_state='present' WHERE id = ANY($1::bigint[]) AND push_state='pending'`, [ids])).rowCount ?? 0;
      continue;
    }
    // The 10-minute window per person and agent: reserve it in one statement (two flushes never push the same group).
    const slot = await db.query(
      `INSERT INTO hq_agent_msg_push (user_id, agent, last_push_at) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, agent) DO UPDATE SET last_push_at=EXCLUDED.last_push_at WHERE hq_agent_msg_push.last_push_at <= $4 RETURNING user_id`,
      [uid, agent, now, new Date(now.getTime() - AGENT_MSG_LIMITS.batchMs)]);
    if (!slot.rowCount) { out.held += list.length; continue; }
    const claimed = (await db.query(`UPDATE hq_chat_messages SET push_state='pushed' WHERE id = ANY($1::bigint[]) AND push_state='pending' RETURNING id, text, push_kind, link, thread_id`, [ids])).rows;
    if (!claimed.length) continue;
    // One push per switch kind in the group (a person may have "client messages" on and "agent messages" off).
    const byKind = new Map<string, typeof claimed>();
    for (const c of claimed) byKind.set(String(c.push_kind || 'agent'), [...(byKind.get(String(c.push_kind || 'agent')) ?? []), c]);
    for (const [kind, cs] of byKind) {
      const { title, body } = agentPushText(agent, cs.map((c) => String(c.text)));
      const threads = [...new Set(cs.map((c) => Number(c.thread_id)))];
      const n = await notifySafe(db, {
        type: kind as AgentPushKind, audience: { userId: uid }, agent, money: agent === 'Ledger', title, body,
        url: threads.length === 1 ? `chat/${agent}/${threads[0]}` : `chat/${agent}`, dedupeKey: `agentmsg:${cs.map((c) => c.id).join(',')}`.slice(0, 200),
      }, now);
      out.pushed += n ? 1 : 0;
    }
  }
  return out;
}

/** Quiet hours for agent pushes: the Urgent calls quiet hours (HQ → Notifications; default 22:00-07:00 New York). */
export async function quietAt(db: Db, now: Date): Promise<boolean> {
  const { getUrgentSettings, inQuiet } = await import('./urgentCalls.js');
  return inQuiet(now, await getUrgentSettings(db));
}

// The push loop registers the real flush (it then sends the push at once) here; agentMessage kicks it.
let flusher: (() => Promise<unknown>) | null = null;
let chain: Promise<unknown> = Promise.resolve();
export function registerAgentFlusher(fn: (() => Promise<unknown>) | null): void { flusher = fn; }
function kickAgentFlush(): void {
  if (!flusher) return;
  const f = flusher;
  chain = chain.then(f).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'agent push flush failed', err: String((e as Error).message ?? e).slice(0, 200) })));
}
/** Resolves when the kicked flushes so far are done (tests). */
export const agentFlushIdle = () => chain;

/** The flush the push loop registers: agent pushes, then (when one was queued) the push sending itself. */
export function agentFlusher(db: Db, after: () => Promise<unknown>): () => Promise<unknown> {
  return async () => {
    const r = await flushAgentPushes(db, new Date());
    if (r.pushed) await after();
    return r;
  };
}
