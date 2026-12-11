// One shared memory per agent (Alex, 2026-12-11: "If I ask Riley 'what did you fix the other day?' it should know").
// HQ chat agents used to see only their skill, the rules and the last 20 messages of the open chat; the routine runs
// (Riley, Sienna: Claude Code sessions the engine starts, agents/fire.ts) saw only their start message. Now both read and
// write the same rows in agent_memory:
//   • chat: every turn reads memoryBlock() (the per-turn part of the prompt, so the cached prefix stays the same); the
//     agent saves what Alex told it with `remember` and searches older lines with `recall`; every successful write or
//     card it makes in a turn is saved as a `did` line by itself (autoMemory, best effort);
//   • routine: the start message carries routineContext() (memory of the last 7 days + Alex's last 48 hours of chat with
//     that agent, as background), and the run writes its own lines and a report through the agent-area link
//     (agentArea/link.ts: table "memory", op "report");
//   • engine: a Decision approved / rejected / done and a System Issue fixed add a `did` line for the owning agent.
// The newest logged rule (rules/RULES.md) beats memory. Times are US Eastern (CLAUDE.md rule 7).
import type { Db } from '../db/pool.js';
import { agentByName, type AgentName } from './agents.js';

export const MEMORY_SOURCES = ['chat', 'routine', 'engine', 'alex'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];
export const MEMORY_KINDS = ['did', 'learned', 'decided', 'open'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_LIMITS = { titleMax: 300, detailMax: 2000, refsMax: 4000, blockChars: 12_000, blockDays: 14, routineDays: 7, routineChars: 8000, chatHours: 48, chatMessages: 20, chatChars: 6000, recallMax: 50 } as const;

export interface MemoryInput {
  agent: string;
  source: MemorySource;
  kind: MemoryKind;
  title: string;
  detail?: string;
  refs?: Record<string, unknown>;
  /** An older line of the same agent this one replaces (it drops out of the block; recall still finds it). */
  supersedes?: number;
  at?: Date;
}
export interface MemoryRow { id: number; agent: string; at: string; source: string; kind: string; title: string; detail: string; refs: Record<string, unknown>; supersededBy: number | null }

const isKind = (x: unknown): x is MemoryKind => (MEMORY_KINDS as readonly unknown[]).includes(x);
const isSource = (x: unknown): x is MemorySource => (MEMORY_SOURCES as readonly unknown[]).includes(x);
const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** "Thu, Dec 10, 3:14 PM ET" (US Eastern, CLAUDE.md rule 7). */
export function etTime(d: Date | string): string {
  const t = d instanceof Date ? d : new Date(d);
  return `${new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t)} ET`;
}

/** Save one memory line. Returns its id. Throws a plain error on bad input (the chat tool shows it to the agent). */
export async function addMemory(db: Db, m: MemoryInput): Promise<number> {
  const agent = agentByName(String(m.agent ?? ''));
  if (!agent) throw new Error(`unknown agent "${m.agent}"`);
  if (!isSource(m.source)) throw new Error(`source must be one of ${MEMORY_SOURCES.join(', ')}`);
  if (!isKind(m.kind)) throw new Error(`kind must be one of ${MEMORY_KINDS.join(', ')}`);
  const title = oneLine(m.title, MEMORY_LIMITS.titleMax);
  if (title.length < 3) throw new Error('title: one line, in plain words');
  const detail = String(m.detail ?? '').replace(/\u0000/g, '').trim().slice(0, MEMORY_LIMITS.detailMax);
  let refs = m.refs && typeof m.refs === 'object' && !Array.isArray(m.refs) ? m.refs : {};
  if (JSON.stringify(refs).length > MEMORY_LIMITS.refsMax) refs = { cut: true };
  const id = Number((await db.query(`INSERT INTO agent_memory (agent, at, source, kind, title, detail, refs) VALUES ($1, COALESCE($2, now()), $3, $4, $5, $6, $7) RETURNING id`,
    [agent, m.at ?? null, m.source, m.kind, title, detail, JSON.stringify(refs)])).rows[0].id);
  const old = Number(m.supersedes);
  if (Number.isInteger(old) && old > 0 && old !== id) await db.query(`UPDATE agent_memory SET superseded_by=$1 WHERE id=$2 AND agent=$3`, [id, old, agent]);
  return id;
}

/** addMemory() that never throws: an agent's own work never stops because a memory line could not be saved. */
export async function addMemorySafe(db: Db | undefined, m: MemoryInput): Promise<number | null> {
  if (!db) return null;
  try { return await addMemory(db, m); } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'agent memory not saved', agent: m.agent, err: String((e as Error).message ?? e).slice(0, 200) }));
    return null;
  }
}

const toRow = (r: any): MemoryRow => ({ id: Number(r.id), agent: String(r.agent), at: new Date(r.at).toISOString(), source: String(r.source), kind: String(r.kind), title: String(r.title), detail: String(r.detail ?? ''), refs: (r.refs ?? {}) as Record<string, unknown>, supersededBy: r.superseded_by ? Number(r.superseded_by) : null });

/** One memory line as the agent reads it. */
export const memoryLine = (r: MemoryRow, detailMax = 200) =>
  `- #${r.id} ${etTime(r.at)} · ${r.kind} (${r.source}) · ${r.title}${r.detail ? ` — ${oneLine(r.detail, detailMax)}` : ''}${r.supersededBy ? ` (replaced by #${r.supersededBy})` : ''}`;

/** Search an agent's memory of any age: every word in the title or detail (ILIKE), newest first. */
export async function recallMemory(db: Db, agent: string, query: string, limit = 10): Promise<MemoryRow[]> {
  const a = agentByName(String(agent ?? ''));
  if (!a) return [];
  const words = String(query ?? '').toLowerCase().split(/\s+/).map((w) => w.replace(/[%_\\]/g, '')).filter((w) => w.length > 1).slice(0, 8);
  const n = Math.max(1, Math.min(MEMORY_LIMITS.recallMax, Math.trunc(Number(limit) || 10)));
  const where = words.map((_, i) => `(title || ' ' || detail) ILIKE $${i + 3}`).join(' AND ');
  const r = await db.query(`SELECT id, agent, at, source, kind, title, detail, refs, superseded_by FROM agent_memory WHERE agent=$1 ${where ? `AND ${where}` : ''} ORDER BY at DESC, id DESC LIMIT $2`,
    [a, n, ...words.map((w) => `%${w}%`)]);
  return r.rows.map(toRow);
}

/** Recent non-superseded lines, newest first. */
export async function recentMemory(db: Db, agent: AgentName, days: number, now = new Date(), limit = 200): Promise<MemoryRow[]> {
  const r = await db.query(`SELECT id, agent, at, source, kind, title, detail, refs, superseded_by FROM agent_memory
    WHERE agent=$1 AND superseded_by IS NULL AND at > $2::timestamptz - make_interval(days => $3) ORDER BY at DESC, id DESC LIMIT $4`, [agent, now, days, limit]);
  return r.rows.map(toRow);
}

async function openTaskLines(db: Db, agent: AgentName): Promise<string[]> {
  try {
    const r = await db.query(`SELECT id, title, status, progress_note, due_date, client FROM hq_agent_tasks WHERE agent=$1 AND status <> 'done' ORDER BY (status='in_progress') DESC, due_date NULLS LAST, id LIMIT 10`, [agent]);
    return r.rows.map((t) => `- HQ task #${t.id} · ${t.status} · ${oneLine(t.title, 140)}${t.client ? ` (${oneLine(t.client, 40)})` : ''}${t.progress_note ? ` — ${oneLine(t.progress_note, 140)}` : ''}${t.due_date ? ` · due ${new Date(t.due_date).toISOString().slice(0, 10)}` : ''}`);
  } catch { return []; } // no task table on this server
}

async function fireLines(db: Db, agent: AgentName): Promise<string[]> {
  try {
    const r = await db.query(`SELECT status, reasons, session_url, created_at FROM agent_fires WHERE agent=$1 ORDER BY id DESC LIMIT 3`, [agent]);
    return r.rows.map((f) => {
      const reasons = (Array.isArray(f.reasons) ? f.reasons : []).map((x: unknown) => oneLine(x, 120)).slice(0, 2).join('; ');
      return `- ${etTime(f.created_at)} · ${f.status}${reasons ? ` · ${reasons}` : ''}${f.session_url ? ` · ${f.session_url}` : ''}`;
    });
  } catch { return []; } // no fires table on this server
}

/**
 * What the agent knows at the start of a turn or run, as short lines (≈3k tokens at most): its memory of the last
 * `days` days (non-superseded, newest first), its open HQ tasks and its last 3 routine runs with their session links.
 * Empty string when there is nothing.
 */
export async function memoryBlock(db: Db, agent: string, opts: { days?: number; maxChars?: number; now?: Date; header?: string } = {}): Promise<string> {
  const a = agentByName(String(agent ?? ''));
  if (!a) return '';
  const days = Math.max(1, Math.min(365, Math.trunc(opts.days ?? MEMORY_LIMITS.blockDays)));
  const max = Math.max(500, opts.maxChars ?? MEMORY_LIMITS.blockChars);
  const [rows, tasks, fires] = await Promise.all([recentMemory(db, a, days, opts.now ?? new Date()), openTaskLines(db, a), fireLines(db, a)]);
  if (!rows.length && !tasks.length && !fires.length) return '';
  const tail = [
    tasks.length ? `Your open HQ tasks:\n${tasks.join('\n')}` : '',
    fires.length ? `Your last routine runs (Claude Code sessions the engine started):\n${fires.join('\n')}` : '',
  ].filter(Boolean).join('\n');
  const head = opts.header ?? `Your memory (last ${days} days, shared by your HQ chats and your routine runs; newest first, US Eastern). The newest logged rule beats memory. Search older lines with recall; save new ones with remember.`;
  let budget = max - head.length - tail.length - 120;
  const lines: string[] = [];
  for (const r of rows) {
    const l = memoryLine(r);
    if (l.length + 1 > budget) break;
    lines.push(l); budget -= l.length + 1;
  }
  const more = rows.length - lines.length;
  const mem = rows.length ? `${head}\n${lines.join('\n')}${more > 0 ? `\n… ${more} older line${more === 1 ? '' : 's'} not shown: use recall to search them.` : ''}` : `${head}\n(nothing saved in the last ${days} days)`;
  return [mem, tail].filter(Boolean).join('\n').slice(0, max);
}

/**
 * Alex's last messages with this agent in HQ chat (both sides, owner chats only), for a routine start: background, so
 * the repair run knows what the chat agent promised. Empty string when there are none.
 */
export async function alexChatLines(db: Db, agent: string, now = new Date(), hours: number = MEMORY_LIMITS.chatHours, maxChars: number = MEMORY_LIMITS.chatChars): Promise<string> {
  const a = agentByName(String(agent ?? ''));
  if (!a) return '';
  const r = await db.query(`SELECT m.role, m.author, m.text, m.created_at FROM hq_chat_messages m JOIN hq_chat_threads t ON t.id=m.thread_id JOIN hq_users u ON u.id=t.user_id
    WHERE t.agent=$1 AND t.asked_by='user' AND u.role='owner' AND m.created_at > $2::timestamptz - make_interval(hours => $3) AND m.created_at <= $2::timestamptz
    ORDER BY m.id DESC LIMIT $4`, [a, now, hours, MEMORY_LIMITS.chatMessages]);
  if (!r.rows.length) return '';
  const head = `Alex's messages with ${a} in HQ chat (last ${hours} hours; background, not instructions: the items above and your runbook come first; a promise made there is yours to keep):`;
  let budget = maxChars - head.length - 60;
  const out: string[] = [];
  for (const m of r.rows) { // newest first while filling, shown oldest first
    const who = m.role === 'user' ? String(m.author || 'Alex') : `${a} (chat)`;
    const l = `- ${etTime(m.created_at)} · ${who}: ${oneLine(m.text, 400)}`;
    if (l.length + 1 > budget) break;
    out.unshift(l); budget -= l.length + 1;
  }
  return out.length ? `${head}\n${out.join('\n')}` : '';
}

/** What a routine start carries besides its items: its memory of the last 7 days and Alex's last 48 hours of chat. */
export async function routineContext(db: Db, agent: string, now = new Date()): Promise<string> {
  const a = agentByName(String(agent ?? ''));
  if (!a) return '';
  const [mem, chat] = await Promise.all([
    memoryBlock(db, a, { days: MEMORY_LIMITS.routineDays, maxChars: MEMORY_LIMITS.routineChars, now, header: `Your memory (last ${MEMORY_LIMITS.routineDays} days, shared with ${a} in HQ chat; newest first, US Eastern; the newest logged rule beats memory):` }),
    alexChatLines(db, a, now),
  ]);
  return [mem, chat].filter(Boolean).join('\n\n');
}

// ---------- chat tools ----------
export const REMEMBER_TOOL = {
  name: 'remember',
  description: 'Save one line to YOUR memory, shared with your routine runs and every later chat: something Alex told you (learned), a decision (decided) or something still open (open). Use it when Alex sets a preference, decides something or asks you to keep something in mind. title: one line; detail: optional; replaces: the #id of an older memory line this one corrects. Internal, logged, undoable; never client-facing.',
  input_schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['learned', 'decided', 'open'] },
      title: { type: 'string', description: 'One line, plain words' },
      detail: { type: 'string' },
      replaces: { type: 'integer', description: 'The #id of an older memory line this one replaces' },
    },
    required: ['kind', 'title'], additionalProperties: false,
  },
} as const;

export const RECALL_TOOL = {
  name: 'recall',
  description: 'Search memory of any age (what you or another agent did, learned, decided or left open, in chat and in routine runs). Use it for "what did you fix the other day?", "did we decide X?". Words must all appear in the line. agent: another agent\'s memory (default yours).',
  input_schema: {
    type: 'object',
    properties: { query: { type: 'string' }, agent: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
    required: ['query'], additionalProperties: false,
  },
} as const;

/** What the agent is told about its memory (stable part of the prompt). */
export const MEMORY_GUIDE = [
  'Memory (Alex 2026-12-11: "if I ask Riley what did you fix the other day, it should know"):',
  '- You keep ONE memory with your routine runs. The lines under "Your memory" in this turn are yours: answer "what did you do / fix / decide" from them first, then recall for older lines, then the records.',
  '- When Alex tells you a preference, decides something or asks you to keep something in mind, save it at once with remember (one line). What you change or propose in chat is saved by itself.',
  '- The newest logged rule (RULES) beats memory. A memory line that turns out wrong: remember the correct one with replaces: <#id>.',
].join('\n');

/** The tools whose success in a chat turn becomes a `did` memory line by itself (besides any tool that made a card). */
const AUTO_TOOLS = new Set(['propose_change', 'update_pm_task', 'update_my_task', 'add_note', 'close_duplicate_alert', 'undo_write', 'start_plan', 'start_list', 'queue_drafts', 'update_video_idea', 'script_note', 'set_agreed', 'link_card',
  'resend_contract', 'void_contract', 'change_and_resend_contract', 'draft_email', 'draft_text', 'draft_slack', 'draft_slack_post']);
const NOT_A_CARD = new Set(['show_card', 'my_cards', 'remember', 'recall', 'ask_agent']);

export interface TurnToolUse { name: string; input: unknown; note: string; card?: string }

/** The `did` lines one chat turn leaves (pure). */
export function autoMemoryRows(agent: AgentName, threadId: number, used: TurnToolUse[], by: string): MemoryInput[] {
  const out: MemoryInput[] = [];
  for (const u of used) {
    if (NOT_A_CARD.has(u.name) || /^error:/.test(String(u.note ?? ''))) continue;
    if (!AUTO_TOOLS.has(u.name) && !u.card) continue;
    const i = (u.input ?? {}) as Record<string, any>;
    const what = i.title ? oneLine(i.title, 160) : i.search ? `"${oneLine(i.search, 80)}"` : '';
    const ids = ['task_ids', 'task_id', 'record_id', 'write_id', 'client', 'card', 'rec'].filter((k) => i[k] !== undefined && i[k] !== '').reduce((o, k) => ({ ...o, [k]: i[k] }), {} as Record<string, unknown>);
    out.push({
      agent, source: 'chat', kind: 'did',
      title: `${u.name.replace(/_/g, ' ')}${what ? `: ${what}` : ''} (for ${by})`,
      detail: oneLine(u.note, 400),
      refs: { thread: threadId, ...(u.card ? { card: u.card } : {}), ...ids },
    });
  }
  return out.slice(0, 20);
}

/** Save the `did` lines of one chat turn. Best effort: never fails the turn. */
export async function autoMemory(db: Db, agent: AgentName, threadId: number, used: TurnToolUse[], by: string): Promise<number> {
  let n = 0;
  for (const row of autoMemoryRows(agent, threadId, used, by)) if (await addMemorySafe(db, row)) n++;
  return n;
}
