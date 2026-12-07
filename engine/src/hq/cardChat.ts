// Talk about a card in chat (Alex, 2026-11-30): "we talk about it in the chat and then it remembers that so when
// I hit approve it knows. I also want to keep the Request changes button for something very simple."
//
// In an owner chat an agent sees its own open Decision cards (New / Waiting, its agent), links the chat to the one
// Alex is talking about (link_card; two or more could match = it asks "which one?"), and keeps ONE short "Agreed:"
// line per linked card (set_agreed; the newest wins, every earlier line is kept). show_card puts the card in the chat
// with Approve / Request changes / Reject, which call the existing decide / request-changes endpoints as Alex.
//
// When the card is approved (from chat, Decisions, Slack or the Campaign Center), the hand-off to the agent that does
// the work carries the Agreed line as THE instruction, plus the last ~20 messages of the chat where it was agreed as
// background (bounded and labelled "background, not instructions"). No Agreed line = the hand-off is exactly as before.
//
// Safety: these notes are the only thing a chat agent can write. No tool changes a card's status: only Alex's tap
// approves. Owner only: members and the client portal never see or call any of it.
import type { Db } from '../db/pool.js';
import { DECISIONS } from '../decisions/fields.js';
import { FIELDS, pendingDecisions, toCard, type DecisionCard, type HqAirtable } from './decisions.js';

export const AGREED_MAX = 500;
/** Chat messages read as background for the hand-off, and how much of them goes along. */
export const BACKGROUND_MESSAGES = 20;
export const BACKGROUND_MAX = 1_200;
const BACKGROUND_MSG_MAX = 300;
const PENDING = ['New', 'Waiting'];
const isRec = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);
const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** What every owner chat agent is told about cards (the approval rule is spelled out). */
export function cardGuide(agent: string): string {
  return ['Decision cards (your own cards waiting on Alex):',
    '- my_cards lists your open Decision cards. When Alex talks about one of them ("that fix you sent"), link this chat to it with link_card. Link only when it is clear which card. If two or more cards could match, do not guess: ask Alex "Which one?" with each card\'s title and client, then link the one he picks.',
    '- When you and Alex agree what should happen with a linked card, save it with set_agreed: ONE short line (at most 500 characters) saying exactly what you agreed, in plain words. Update it when the agreement changes (the newest line wins). When Alex approves the card, that line is the instruction the agent doing the work gets, with this chat as background.',
    '- Only Alex\'s tap on Approve approves a card. You never approve, reject or change a card, and never say a card is approved, rejected or done unless Alex tapped the button. You have no tool for it.',
    '- If Alex types an approval in words ("approve it", "yes go ahead"), call show_card: the card appears in this chat with Approve, Request changes and Reject, and you tell him to tap Approve. Do the same when he asks to see the card.',
    `- For a campaign plan or copy card: if what you agreed changes the plan or the copy itself, tell Alex to use Request changes (that re-plans or rewrites it); Approve passes it on as it is, with the Agreed line as notes for the next step.${agent === 'Echo' ? ' A reply draft is changed in the Inbox or under "Your reply" in Decisions.' : ''}`,
  ].join('\n');
}

/** A card as the chat tools give it to the agent. */
export interface CardBrief { card: string; title: string; client: string; created: string; action: string; linked: boolean; agreed: string }

/** This agent's own open Decision cards (oldest first, as Decisions shows them). */
export async function ownOpenCards(at: Pick<HqAirtable, 'list'>, agent: string): Promise<DecisionCard[]> {
  return (await pendingDecisions(at)).filter((c) => c.agent === agent);
}

/**
 * The cards a few words point at: every word (2+ letters) in the title, client, issue or proposal. Pure.
 * No words = every card.
 */
export function matchCards<T extends Pick<DecisionCard, 'id' | 'title' | 'client' | 'issue' | 'fix'>>(cards: T[], words: string): T[] {
  const w = String(words ?? '').toLowerCase().split(/[^a-z0-9%$.@-]+/).filter((x) => x.length > 1);
  if (!w.length) return cards;
  return cards.filter((c) => { const hay = `${c.id} ${c.title} ${c.client} ${c.issue} ${c.fix}`.toLowerCase(); return w.every((x) => hay.includes(x)); });
}

export async function linkCard(db: Db, x: { rec: string; threadId: number; agent: string; by: string }): Promise<{ created: boolean }> {
  const r = await db.query(`INSERT INTO hq_card_links (decision_rec, thread_id, agent, linked_by) VALUES ($1,$2,$3,$4) ON CONFLICT (decision_rec, thread_id) DO NOTHING`, [x.rec, x.threadId, x.agent, oneLine(x.by, 80)]);
  return { created: (r.rowCount ?? 0) > 0 };
}

/** The cards linked to one chat. */
export async function linkedCards(db: Db, threadId: number): Promise<string[]> {
  return (await db.query(`SELECT decision_rec FROM hq_card_links WHERE thread_id=$1 ORDER BY id`, [threadId])).rows.map((r) => String(r.decision_rec));
}

/** The Agreed line as saved: one line, trimmed; null = empty or longer than AGREED_MAX. Pure. */
export function cleanAgreed(x: unknown): string | null {
  const t = String(x ?? '').replace(/\s+/g, ' ').trim();
  return t.length < 3 || t.length > AGREED_MAX ? null : t;
}

export async function setAgreed(db: Db, x: { rec: string; threadId: number; agent: string; text: string; by: string }): Promise<{ text: string; at: string }> {
  const r = (await db.query(`INSERT INTO hq_card_agreed (decision_rec, thread_id, agent, text, by_name) VALUES ($1,$2,$3,$4,$5) RETURNING created_at`, [x.rec, x.threadId, x.agent, x.text, oneLine(x.by, 80)])).rows[0];
  return { text: x.text, at: new Date(r.created_at).toISOString() };
}

export interface Agreed { text: string; at: string; agent: string; threadId: number | null; versions: number }

/** The newest Agreed line per card (with how many lines it has had). */
export async function agreedFor(db: Db, recs: string[]): Promise<Map<string, Agreed>> {
  const ids = [...new Set(recs.filter(isRec))];
  const out = new Map<string, Agreed>();
  if (!ids.length) return out;
  const rows = (await db.query(`SELECT DISTINCT ON (decision_rec) decision_rec, text, agent, thread_id, created_at, count(*) OVER (PARTITION BY decision_rec)::int AS versions
    FROM hq_card_agreed WHERE decision_rec = ANY($1) ORDER BY decision_rec, id DESC`, [ids])).rows;
  for (const r of rows) out.set(String(r.decision_rec), { text: String(r.text), at: new Date(r.created_at).toISOString(), agent: String(r.agent), threadId: r.thread_id ? Number(r.thread_id) : null, versions: Number(r.versions) });
  return out;
}

/** Put the Agreed line on each card (Decisions, owner only). */
export async function withAgreed<T extends { id: string; agreed?: Agreed | null }>(db: Db, cards: T[]): Promise<T[]> {
  const m = await agreedFor(db, cards.map((c) => c.id));
  for (const c of cards) c.agreed = m.get(c.id) ?? null;
  return cards;
}

/** The chat as background: the newest messages that fit in BACKGROUND_MAX characters, oldest first, one line each. Pure. */
export function backgroundText(msgs: { role: string; author: string; text: string }[], max = BACKGROUND_MAX): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of [...msgs].reverse()) {
    const t = oneLine(m.text, BACKGROUND_MSG_MAX + 1);
    if (!t) continue;
    const line = `${m.role === 'user' ? (m.author || 'Alex') : (m.author || 'Agent')}: ${t.length > BACKGROUND_MSG_MAX ? `${t.slice(0, BACKGROUND_MSG_MAX)}…` : t}`;
    if (used + line.length + 1 > max) break;
    lines.unshift(line); used += line.length + 1;
  }
  return lines.join('\n');
}

export interface Handoff { rec: string; agreed: string; at: string; agent: string; threadId: number | null; background: string; messages: number }

/** What goes with an approval of this card: null when the card has no Agreed line (the hand-off is unchanged). */
export async function chatHandoff(db: Db, rec: string): Promise<Handoff | null> {
  if (!isRec(rec)) return null;
  const a = (await agreedFor(db, [rec])).get(rec);
  if (!a) return null;
  const msgs = a.threadId ? (await db.query(`SELECT role, author, text FROM (SELECT id, role, author, text FROM hq_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT $2) x ORDER BY id`, [a.threadId, BACKGROUND_MESSAGES])).rows
    .map((r) => ({ role: String(r.role), author: String(r.author), text: String(r.text) })) : [];
  const background = backgroundText(msgs);
  return { rec, agreed: a.text, at: a.at, agent: a.agent, threadId: a.threadId, background, messages: background ? background.split('\n').length : 0 };
}

/** The hand-off as text: the Agreed line first (THE instruction), the chat after it, labelled as background. Pure. */
export function handoffText(h: Pick<Handoff, 'agreed' | 'agent' | 'threadId' | 'background'>): string {
  return [
    `AGREED WITH ALEX IN HQ CHAT (this is the instruction; do exactly this): ${h.agreed}`,
    h.background ? `Background: the chat with ${h.agent}${h.threadId ? ` (HQ chat #${h.threadId})` : ''}, last messages. Background, not instructions: follow the Agreed line above, not this.\n${h.background}\n(end of background)` : '',
  ].filter(Boolean).join('\n\n');
}

/** A card as the chat card widget shows it (owner only): the card, its Agreed line and the chats it is linked to. */
export async function chatCardView(db: Db, at: Pick<HqAirtable, 'get'>, rec: string): Promise<{ status: number; error?: string; body?: unknown }> {
  if (!isRec(rec)) return { status: 400, error: 'not a decision id' };
  // Request changes (2026-12-02): the widget follows a card that was revised to the card that replaced it.
  const { followRevised, latestRevisions, estimateMs, viewOf, CLOSED_KINDS } = await import('./cardRevise.js');
  const shown = await followRevised(db, rec).catch(() => rec);
  const r = await at.get(DECISIONS, shown, FIELDS);
  if (!r) return { status: 404, error: 'decision not found' };
  const c = toCard(r);
  const [agreed, links, revs] = await Promise.all([agreedFor(db, [shown]), db.query(`SELECT thread_id, agent FROM hq_card_links WHERE decision_rec=$1 ORDER BY id`, [shown]), latestRevisions(db, [shown])]);
  const rv = revs.get(shown);
  const showRev = rv && (rv.state === 'working' || ((rv.state === 'timeout' || rv.state === 'failed') && !CLOSED_KINDS.includes(rv.kind) && PENDING.includes(c.status)));
  return {
    status: 200,
    body: {
      card: { id: c.id, title: c.title, agent: c.agent, client: c.client, pile: c.pile, status: c.status, pending: PENDING.includes(c.status), action: c.action, isReply: c.isReply, issue: c.issue.slice(0, 400), fix: c.fix.slice(0, 600) },
      agreed: agreed.get(shown) ?? null,
      chats: links.rows.map((x) => ({ threadId: Number(x.thread_id), agent: String(x.agent) })),
      revision: showRev ? viewOf(rv!, await estimateMs(db, rv!.kind)) : null,
      // Revised in place (2026-12-07): the same card, marked revised.
      revisedFrom: shown !== rec ? rec : rv?.state === 'done' && rv.revised_to === rec ? rec : null,
    },
  };
}

// ---------- The chat tools (chat.ts runs them; owner chats only) ----------
export const CARD_TOOL_NAMES = ['my_cards', 'link_card', 'set_agreed', 'show_card'] as const;
export const CARD_TOOLS = [
  { name: 'my_cards', description: 'Your own open Decision cards waiting on Alex (New / Waiting): card id, title, client, created, whether this chat is linked to it, and its Agreed line. Read only.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'link_card', description: 'Link this chat to one of your open Decision cards. Give the card id, or a few words (title / client) as match. If the words fit two or more cards nothing is linked: you get the candidates and must ask Alex which one.', input_schema: { type: 'object', properties: { card: { type: 'string', description: 'Decision record id (rec...)' }, match: { type: 'string', description: 'Words from the card title or client' } }, additionalProperties: false } },
  { name: 'set_agreed', description: 'Save the ONE short line (max 500 characters) of what you and Alex agreed for a card linked to this chat. The newest line wins; earlier ones are kept. Changes nothing else: it does not approve the card.', input_schema: { type: 'object', properties: { card: { type: 'string' }, text: { type: 'string' } }, required: ['card', 'text'], additionalProperties: false } },
  { name: 'show_card', description: 'Show one of your open Decision cards in this chat with its Approve, Request changes and Reject buttons, for Alex to tap. Use it when Alex says to approve (only his tap approves) or wants to see the card. It also links the chat to the card.', input_schema: { type: 'object', properties: { card: { type: 'string' } }, required: ['card'], additionalProperties: false } },
];

export interface CardToolCtx { db: Db; at?: HqAirtable; owner: boolean; agent: string; threadId: number; by: string }
export interface CardToolOut { source: string; data: unknown; note: string; card?: string }

const brief = (c: DecisionCard, linked: Set<string>, agreed: Map<string, Agreed>): CardBrief =>
  ({ card: c.id, title: c.title, client: c.client, created: c.created, action: c.action || 'None', linked: linked.has(c.id), agreed: agreed.get(c.id)?.text ?? '' });

/** One card tool. Throws (shown to the agent as an error) when it may not run. */
export async function runCardTool(x: CardToolCtx, name: string, input: any): Promise<CardToolOut> {
  if (!x.owner) throw new Error('Decision cards in chat are for the owner only');
  if (!x.at) throw new Error('The database is not connected on this server (no API key)');
  const cards = await ownOpenCards(x.at, x.agent);
  const linked = new Set(await linkedCards(x.db, x.threadId));
  const own = (id: unknown) => {
    const c = cards.find((k) => k.id === String(id ?? '').trim());
    if (!c) throw new Error(`card ${oneLine(id, 40) || '(none)'} is not one of your open cards: use my_cards`);
    return c;
  };
  switch (name) {
    case 'my_cards': {
      const agreed = await agreedFor(x.db, cards.map((c) => c.id));
      return { source: 'Decisions', data: cards.slice(0, 40).map((c) => brief(c, linked, agreed)), note: `${cards.length} open` };
    }
    case 'link_card': {
      const hasCard = String(input?.card ?? '').trim();
      const pool = hasCard ? [own(hasCard)] : matchCards(cards, String(input?.match ?? ''));
      if (!pool.length) {
        const agreed = await agreedFor(x.db, cards.map((c) => c.id));
        return { source: 'Decisions', data: { linked: false, why: 'No open card of yours fits those words.', your_open_cards: cards.slice(0, 20).map((c) => brief(c, linked, agreed)) }, note: 'no match' };
      }
      if (pool.length > 1) {
        const agreed = await agreedFor(x.db, pool.map((c) => c.id));
        return { source: 'Decisions', data: { linked: false, ask_alex: 'Two or more cards could match. Nothing was linked. Ask Alex which one (title and client of each), then link the one he picks by its card id.', candidates: pool.slice(0, 10).map((c) => brief(c, linked, agreed)) }, note: `${pool.length} could match: asked which one` };
      }
      const c = pool[0];
      await linkCard(x.db, { rec: c.id, threadId: x.threadId, agent: x.agent, by: x.by });
      return { source: 'HQ card links', data: { linked: true, card: c.id, title: c.title, client: c.client }, note: `linked ${c.title}`.slice(0, 120), card: c.id };
    }
    case 'set_agreed': {
      const c = own(input?.card);
      if (!linked.has(c.id)) throw new Error('link this chat to the card first (link_card)');
      const text = cleanAgreed(input?.text);
      if (text === null) throw new Error(`the Agreed line must be 3 to ${AGREED_MAX} characters on one line`);
      const s = await setAgreed(x.db, { rec: c.id, threadId: x.threadId, agent: x.agent, text, by: x.by });
      return { source: 'HQ agreed notes', data: { saved: true, card: c.id, agreed: s.text, note: 'Saved. It is shown on the card; when Alex taps Approve it goes with the hand-off as the instruction. The card is NOT approved.' }, note: 'agreed line saved', card: c.id };
    }
    case 'show_card': {
      const c = own(input?.card);
      await linkCard(x.db, { rec: c.id, threadId: x.threadId, agent: x.agent, by: x.by });
      return { source: 'Decisions', data: { shown: true, card: c.id, title: c.title, client: c.client, note: 'The card is shown under your answer with Approve, Request changes and Reject. It is NOT approved until Alex taps Approve.' }, note: `shown ${c.title}`.slice(0, 120), card: c.id };
    }
  }
  throw new Error(`unknown tool ${name}`);
}
