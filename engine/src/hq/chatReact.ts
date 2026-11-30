// Reactions and reply threads in HQ chat (Alex 2026-11-30: "an option to react to chats with emojis and to reply in
// threads, so we could keep things more organized, and I could react to things: yes, no, maybe so").
// - A reaction is one person's emoji on one message of their own chat; tapping it again removes it. The agent sees
//   the reactions in its chat as feedback on its next turn (👍 / ✅ = yes, go ahead; 👎 = no; 🤔 = maybe).
//   A reaction is NEVER approval of a send, launch or spend: that stays the owner's own tap on the card.
// - A reply in a thread is a message in the same chat with reply_to = the top-level message it hangs under. The agent
//   answers inside the thread with that message (and a few messages before it) as its context.
import type { Db } from '../db/pool.js';
import type { HqUser } from './auth.js';

/** The quick bar under a message (hover on a computer, long-press on a phone). */
export const QUICK_REACTIONS = ['❤️', '👍', '👎', '‼️', '😂', '✅'] as const;
/** What a reaction tells the agent. Anything else is shown as itself. */
export const REACTION_MEANING: Record<string, string> = {
  '👍': 'yes / go ahead', '✅': 'yes / go ahead', '👎': 'no', '🤔': 'maybe / not sure', '❤️': 'loves it', '‼️': 'important',
  '😂': 'funny', '🙏': 'thanks', '🔥': 'great', '👀': 'looking at it', '❓': 'has a question', '🎉': 'celebrates',
};
/** At most this many different emojis per person per message. */
export const MAX_PER_PERSON = 12;

/** The agent's rule (added to its instructions in every chat the owner or a member types in). */
export const REACTION_RULE = [
  'Reactions and threads:',
  '- People can react to chat messages with an emoji. You see them under "Reactions in this chat". Treat them as feedback: 👍 or ✅ on your message means "yes / go ahead" with what you proposed, 👎 means "no", 🤔 means "maybe / not sure". Act on that in your next answer (e.g. a 👎 on a draft = do not keep it; ask what to change).',
  '- A reaction is NEVER approval of a send, launch, pause, spend, delete or any change. Those are approved only by the owner\'s own tap on the card (Send, Approve) or in Decisions. If a 👍 sits on something that needs that tap, say it still waits for the tap and point to the card.',
  '- A message may be a reply in a thread under one earlier message: answer about that message, in the thread.',
].join('\n');

const PICTO = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const ONLY_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[‍️⃣])+$/u;
/** One emoji (with its skin tone / variation / joiner parts) or null. Pure. */
export function cleanEmoji(x: unknown): string | null {
  const s = String(x ?? '').trim();
  if (!s || s.length > 16 || !ONLY_EMOJI.test(s) || !PICTO.test(s)) return null;
  return s;
}

export interface Reaction { emoji: string; count: number; mine: boolean; by: string[] }

/** Reactions per message, grouped by emoji in the order they were first used. */
export async function reactionsFor(db: Db, userId: number, messageIds: number[]): Promise<Map<number, Reaction[]>> {
  const out = new Map<number, Reaction[]>();
  if (!messageIds.length) return out;
  const r = await db.query(`SELECT r.message_id, r.emoji, r.user_id, COALESCE(u.name, '') AS name FROM hq_chat_reactions r LEFT JOIN hq_users u ON u.id=r.user_id
    WHERE r.message_id = ANY($1::bigint[]) ORDER BY r.created_at, r.user_id`, [messageIds]);
  for (const x of r.rows) {
    const id = Number(x.message_id);
    const list = out.get(id) ?? [];
    let e = list.find((y) => y.emoji === x.emoji);
    if (!e) { e = { emoji: x.emoji, count: 0, mine: false, by: [] }; list.push(e); }
    e.count++; if (Number(x.user_id) === userId) e.mine = true; if (x.name) e.by.push(x.name);
    out.set(id, list);
  }
  return out;
}

/**
 * Add or remove (tap again) one person's emoji on a message of their own chat. Only in a chat the person types in
 * (not someone else's chat, not Ada's saved asks).
 */
export async function toggleReaction(db: Db, user: Pick<HqUser, 'id'>, messageId: number, emojiIn: unknown): Promise<{ status: number; error?: string; on?: boolean; reactions?: Reaction[] }> {
  const emoji = cleanEmoji(emojiIn);
  if (!emoji) return { status: 400, error: 'one emoji, please' };
  const m = (await db.query(`SELECT m.id FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id WHERE m.id=$1 AND t.user_id=$2 AND t.asked_by='user'`, [messageId, user.id])).rows[0];
  if (!m) return { status: 404, error: 'not found' };
  const gone = (await db.query(`DELETE FROM hq_chat_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3`, [messageId, user.id, emoji])).rowCount ?? 0;
  if (!gone) {
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_reactions WHERE message_id=$1 AND user_id=$2`, [messageId, user.id])).rows[0].n);
    if (n >= MAX_PER_PERSON) return { status: 400, error: `at most ${MAX_PER_PERSON} reactions on one message` };
    await db.query(`INSERT INTO hq_chat_reactions (message_id, user_id, emoji) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [messageId, user.id, emoji]);
  }
  return { status: 200, on: !gone, reactions: (await reactionsFor(db, user.id, [messageId])).get(messageId) ?? [] };
}

const snip = (t: string, n = 140) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/**
 * What the agent is told about reactions on these messages (its next turn): who reacted with what, what it means,
 * on which message, and which are new since its last answer. '' when there are none. At most the 30 newest.
 */
export async function reactionContext(db: Db, messageIds: number[], agent: string, since: Date | null): Promise<string> {
  if (!messageIds.length) return '';
  const r = await db.query(`SELECT r.emoji, r.created_at, COALESCE(u.name, 'Someone') AS who, m.role, m.author, m.text FROM hq_chat_reactions r
    JOIN hq_chat_messages m ON m.id=r.message_id LEFT JOIN hq_users u ON u.id=r.user_id
    WHERE r.message_id = ANY($1::bigint[]) ORDER BY r.created_at DESC LIMIT 30`, [messageIds]);
  if (!r.rows.length) return '';
  const lines = r.rows.reverse().map((x) => {
    const what = REACTION_MEANING[x.emoji] ? ` (${REACTION_MEANING[x.emoji]})` : '';
    const on = x.role === 'assistant' ? (x.author === agent ? 'your message' : `${x.author}'s message`) : `the message from ${x.author}`;
    const fresh = since && new Date(x.created_at) > since ? ' [new since your last answer]' : '';
    return `- ${x.who} reacted ${x.emoji}${what} to ${on}: "${snip(x.text)}"${fresh}`;
  });
  return `Reactions in this chat (feedback only, never approval of a send or spend):\n${lines.join('\n')}`;
}

/** The top-level message a thread reply hangs under (a reply to a reply goes under the same top message). */
export async function threadRoot(db: Db, threadId: number, messageId: number): Promise<{ id: number; role: string; author: string; text: string } | null> {
  const m = (await db.query(`SELECT id, reply_to FROM hq_chat_messages WHERE id=$1 AND thread_id=$2`, [messageId, threadId])).rows[0];
  if (!m) return null;
  const rootId = m.reply_to ? Number(m.reply_to) : Number(m.id);
  const r = (await db.query(`SELECT id, role, author, text FROM hq_chat_messages WHERE id=$1 AND thread_id=$2`, [rootId, threadId])).rows[0];
  return r ? { id: Number(r.id), role: String(r.role), author: String(r.author), text: String(r.text) } : null;
}

/** The context a thread starts with: up to `before` main messages before the root, then the root itself. */
export async function threadPreface(db: Db, threadId: number, root: { id: number; role: string; author: string; text: string }, before = 4): Promise<string> {
  const prev = (await db.query(`SELECT role, author, text FROM (SELECT id, role, author, text FROM hq_chat_messages WHERE thread_id=$1 AND reply_to IS NULL AND id < $2 ORDER BY id DESC LIMIT $3) x ORDER BY id`, [threadId, root.id, before])).rows;
  const earlier = prev.length ? `Earlier in the chat (for context):\n${prev.map((x) => `${x.author}: ${snip(x.text, 600)}`).join('\n')}\n\n` : '';
  return `${earlier}(This is a reply thread on one message. The thread is about this message from ${root.author}:)\n"""\n${String(root.text).slice(0, 6000)}\n"""\nAnswer in this thread, about that message.`;
}

/** Reply counts (and the newest reply's time) for top-level messages. */
export async function replyCounts(db: Db, messageIds: number[]): Promise<Map<number, { n: number; last: string }>> {
  const out = new Map<number, { n: number; last: string }>();
  if (!messageIds.length) return out;
  const r = await db.query(`SELECT reply_to, count(*)::int AS n, max(created_at) AS last FROM hq_chat_messages WHERE reply_to = ANY($1::bigint[]) GROUP BY reply_to`, [messageIds]);
  for (const x of r.rows) out.set(Number(x.reply_to), { n: x.n, last: new Date(x.last).toISOString() });
  return out;
}
