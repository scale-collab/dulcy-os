// One conversation per agent (Alex 2026-12-01): "Cole has about 7 separate chats, one per email (meeting recap, email,
// etc.), and Ledger has several too. Proactive agent messages must go into ONE ongoing conversation per agent, like
// Riley's." agentMessage() now always writes to the agent's main ("inbox") chat with the person. This one-time merge moves
// the chats an AGENT started for one item (its first message is the agent's own, not the person's question) into that
// main chat, message by message (with their Send cards, card links, files and agreed lines), and archives the emptied
// chats. Chats the person started are never touched. The owner runs it on the server:
//   docker compose exec engine node dist/src/cli.js merge-agent-threads            (dry run: what would move)
//   docker compose exec engine node dist/src/cli.js merge-agent-threads --apply    (merge, then archive the emptied chats)
//   ... --apply --archive-only                                                    (archive them, no messages moved)
import type { Db } from '../db/pool.js';

export interface MergeGroup { userId: number; agent: string; mainId: number | null; threads: { id: number; title: string; messages: number }[] }
export interface MergeResult { groups: MergeGroup[]; threads: number; messages: number; applied: boolean; archiveOnly: boolean }

/** The agent-started item chats per person and agent (not the main chat, not one the person started). */
export async function planMerge(db: Db, agent?: string): Promise<MergeGroup[]> {
  const rows = (await db.query(
    `SELECT t.id, t.user_id, t.agent, t.title, (SELECT count(*)::int FROM hq_chat_messages m WHERE m.thread_id=t.id) AS n
       FROM hq_chat_threads t
      WHERE t.asked_by='user' AND NOT t.inbox AND t.user_id IS NOT NULL AND t.archived_at IS NULL AND ($1::text IS NULL OR t.agent=$1)
        AND EXISTS (SELECT 1 FROM hq_chat_messages m WHERE m.thread_id=t.id)
        AND (SELECT m.proactive FROM hq_chat_messages m WHERE m.thread_id=t.id ORDER BY m.id LIMIT 1) = true
      ORDER BY t.user_id, t.agent, t.id`, [agent ?? null])).rows;
  const groups = new Map<string, MergeGroup>();
  for (const r of rows) {
    const k = `${r.user_id}|${r.agent}`;
    const g = groups.get(k) ?? { userId: Number(r.user_id), agent: String(r.agent), mainId: null, threads: [] };
    g.threads.push({ id: Number(r.id), title: String(r.title), messages: Number(r.n) });
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    const m = await db.query(`SELECT id FROM hq_chat_threads WHERE user_id=$1 AND agent=$2 AND inbox AND asked_by='user' AND archived_at IS NULL ORDER BY id DESC LIMIT 1`, [g.userId, g.agent]);
    g.mainId = m.rows[0] ? Number(m.rows[0].id) : null;
  }
  return [...groups.values()];
}

/** Dry run unless apply. Each person+agent in one transaction. */
export async function mergeAgentThreads(db: Db, opts: { apply?: boolean; archiveOnly?: boolean; agent?: string } = {}, now = new Date()): Promise<MergeResult> {
  const groups = await planMerge(db, opts.agent);
  const out: MergeResult = { groups, threads: groups.reduce((a, g) => a + g.threads.length, 0), messages: groups.reduce((a, g) => a + g.threads.reduce((b, t) => b + t.messages, 0), 0), applied: !!opts.apply, archiveOnly: !!opts.archiveOnly };
  if (!opts.apply) return out;
  for (const g of groups) {
    const ids = g.threads.map((t) => t.id);
    const c = await db.connect();
    await c.query('BEGIN');
    try {
      if (!opts.archiveOnly) {
        let main = g.mainId;
        if (!main) {
          main = Number((await c.query(`INSERT INTO hq_chat_threads (user_id, agent, asked_by, title, inbox, created_at, updated_at) VALUES ($1,$2,'user',$3,true,$4,$4) RETURNING id`,
            [g.userId, g.agent, `Messages from ${g.agent}`, now])).rows[0].id);
          g.mainId = main;
        }
        await c.query(`UPDATE hq_chat_messages SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        await c.query(`UPDATE hq_chat_sends SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        await c.query(`UPDATE hq_chat_files SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        await c.query(`UPDATE hq_card_agreed SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        await c.query(`UPDATE hq_agent_writes SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        await c.query(`UPDATE hq_voice_greetings SET thread_id=$1 WHERE thread_id = ANY($2::bigint[])`, [main, ids]);
        // A card linked to both chats keeps one link (decision_rec + thread_id is unique).
        await c.query(`INSERT INTO hq_card_links (decision_rec, thread_id, agent, linked_by, created_at)
          SELECT decision_rec, $1, agent, linked_by, created_at FROM hq_card_links WHERE thread_id = ANY($2::bigint[]) ON CONFLICT (decision_rec, thread_id) DO NOTHING`, [main, ids]);
        await c.query(`DELETE FROM hq_card_links WHERE thread_id = ANY($1::bigint[])`, [ids]);
        await c.query(`UPDATE hq_chat_threads SET updated_at=GREATEST(updated_at, (SELECT max(created_at) FROM hq_chat_messages WHERE thread_id=$1)) WHERE id=$1`, [main]);
      }
      await c.query(`UPDATE hq_chat_threads SET archived_at=$2 WHERE id = ANY($1::bigint[])`, [ids, now]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  return out;
}

/** The CLI's report. Pure. */
export function mergeReport(r: MergeResult): string {
  if (!r.groups.length) return 'No per-item agent chats: every agent already writes into one conversation.';
  const lines = r.groups.map((g) => `  ${g.agent} (user ${g.userId}): ${g.threads.length} chat${g.threads.length === 1 ? '' : 's'}, ${g.threads.reduce((a, t) => a + t.messages, 0)} messages → ${g.mainId ? `main chat #${g.mainId}` : 'a new main chat'}${r.applied && r.archiveOnly ? ' (archived only)' : ''}`);
  const verb = !r.applied ? 'Would merge' : r.archiveOnly ? 'Archived' : 'Merged';
  return [...lines, `${verb} ${r.threads} chat${r.threads === 1 ? '' : 's'} (${r.messages} messages).${r.applied ? '' : ' Nothing changed. Run again with --apply to merge them (or --apply --archive-only to archive them without moving messages).'}`].join('\n');
}
