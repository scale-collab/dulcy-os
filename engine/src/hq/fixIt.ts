// "Have <Agent> fix it" (Alex, 2026-11-27): every agent suggestion on an HQ screen gets a Fix it
// button. Pressing it puts the suggestion on that agent's own task list (hq_agent_tasks, the same
// list Team shows), so the agent picks it up and Ada's morning check chases it if it stalls.
// It only queues the work: nothing is sent, launched or changed by pressing it.
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { HqUser } from './auth.js';
import { agentByName } from './agents.js';
import { cleanActionUrl } from './asks.js';
import { upsertAgentTask } from './agentTasks.js';
import { canTalkTo } from './chat.js';
import type { Config } from '../config.js';
import { fireAgentSoon, fireRuntime, type FireCfg } from '../agents/fire.js';

/**
 * How the task came about, for the routine's start text (Alex 2026-11-28: agents start instantly):
 * 'fixit' = a Fix it / "Ask <agent> now" button, 'approved' = Alex approved a card that runs nothing,
 * 'changes' = Alex pressed Request changes on a final clip or video.
 */
export type FixItHow = 'fixit' | 'approved' | 'changes';
const HOW: Record<FixItHow, (who: string) => string> = { fixit: (w) => `${w} asked in HQ (Fix it)`, approved: (w) => `${w} approved`, changes: (w) => `${w} requested changes` };

/** A task's details with a chat hand-off (the Agreed line + background first, then the card). */
export const HANDOFF_DETAIL_MAX = 3_400;

/** Fix it on a still-open task starts its agent again only after this long (no spam from repeated taps). */
export const AGAIN_AFTER_MS = 10 * 60_000;

const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The task key for one suggestion: pressing Fix it twice keeps one task. */
export const fixItKey = (agent: string, title: string, client: string) =>
  `fixit:${agent}:${createHash('sha256').update(`${client.toLowerCase()}|${title.toLowerCase()}`).digest('hex').slice(0, 16)}`;

/**
 * Round 9 (Alex 2026-11-29: "Have Cole fix it" → after a refresh it looked un-clicked): which of these
 * suggestions already have an OPEN task on the agent's list, so a screen can show "On Cole's list"
 * instead of the button again. Same key as fixIt() (agent name as stored, title, client). A done task
 * shows the button again (pressing it reopens the task).
 */
export async function openFixIts(db: Db, items: { agent: string; title: string; client?: string }[]): Promise<Set<string>> {
  const keys = new Map<string, string>();
  for (const x of items) {
    const agent = agentByName(x.agent); const title = oneLine(x.title, 200);
    if (agent && title) keys.set(fixItKey(agent, title, oneLine(x.client ?? '', 120)), `${x.agent}|${x.client ?? ''}|${x.title}`);
  }
  if (!keys.size) return new Set();
  const rows = (await db.query(`SELECT source_key FROM hq_agent_tasks WHERE source_key = ANY($1) AND status='open'`, [[...keys.keys()]])).rows;
  return new Set(rows.map((r) => keys.get(r.source_key)!).filter(Boolean));
}

/** Turn a suggestion into a task on that agent's list. Returns the HTTP status and the task. */
export async function fixIt(db: Db, user: HqUser, body: any, opts: { cfg?: FireCfg; how?: FixItHow; fireKey?: string; handoff?: string } = {}): Promise<{ status: number; error?: string; task?: { id: number; agent: string; created: boolean; title: string } }> {
  const agent = agentByName(String(body?.agent ?? ''));
  if (!agent) return { status: 400, error: 'Which agent should fix it?' };
  // Members (Josh) may queue any agent's task except the owner-only ones (Ledger, Sienna: money and content stay
  // Alex's). Queuing a task changes nothing by itself; buying stays owner-only in its own route (2026-12-01).
  if (!canTalkTo(user, agent)) return { status: 403, error: `Only Alex can hand this to ${agent} (money and purchases stay with the owner).` };
  const title = oneLine(body?.title, 200);
  if (!title) return { status: 400, error: 'What should be fixed? (a title, please)' };
  // Talk about a card in chat (Alex 2026-11-30): an approved card's Agreed line (and its chat as background) goes first.
  const base = String(body?.detail ?? '').trim();
  const detail = opts.handoff ? `${opts.handoff.trim()}\n\nThe card:\n${base}`.slice(0, HANDOFF_DETAIL_MAX) : base.slice(0, 2000);
  const client = oneLine(body?.client, 120);
  const link = cleanActionUrl(body?.link);
  const key = fixItKey(agent, title, client);
  // A task already being worked keeps its status; a done one is reopened.
  const old = (await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0];
  const r = await upsertAgentTask(db, {
    agent, key, title, details: detail, client, priority: 'high', ...(link ? { link } : {}),
    ...(!old || old.status === 'done' ? { status: 'open' as const, note: `Asked in HQ by ${user.name}: fix it` } : {}),
  });
  if ('error' in r) return { status: 400, error: r.error };
  // A new (or reopened) task starts that agent's routine now, when it has one (Riley, Sienna). A new
  // approval or a new Request changes note always does (the 2-minute window merges repeats).
  // Pressing Fix it again on a task still "Not started" starts the agent again (Alex 2026-11-29: Riley's 5
  // open tasks sat for 14 h and pressing did nothing), at most once per 10 minutes per task.
  const again = !!old && old.status === 'open' && !(await db.query(
    `SELECT 1 FROM agent_fire_pending WHERE task_id=$1 AND created_at > $2 LIMIT 1`, [r.id, new Date(fireRuntime.now().getTime() - AGAIN_AFTER_MS)])).rows.length;
  if (opts.cfg && (!old || old.status === 'done' || again || opts.how === 'approved' || opts.how === 'changes')) {
    const how = HOW[opts.how ?? 'fixit'](oneLine(user.name, 60) || 'Alex');
    fireAgentSoon(db, opts.cfg, agent, `${how}: ${title} (HQ task #${r.id}${client ? `, ${client}` : ''})`,
      `${detail ? `${detail}\n` : ''}${link ? `HQ link: ${link}\n` : ''}Do this now and say in your report what you did and what is left (HQ task #${r.id}).`, opts.fireKey);
  }
  return { status: 200, task: { id: r.id, agent, created: r.created, title } };
}
