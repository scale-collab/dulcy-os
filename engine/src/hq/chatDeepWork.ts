// Deep work (Alex 2026-12-11): when an HQ chat agent gets a job too big for a chat turn (audit every automation,
// rebuild a campaign plan, investigate across many systems), it hands the job to its OWN full Claude Code routine
// session (every connector, code, long edits). The answer comes back into the SAME HQ chat and the agent's memory.
// Alex talks to one agent; the agent decides when to use the bigger tool.
//
// hand_to_session (typed chat, the owner's own chat, agents that read the engine):
//   1. opens an HQ task for the agent ("Deep work: …", key deep:<thread>:<hash>:<ms>, linked to the chat);
//   2. starts the agent's routine through fire.ts (its limits: one start per 2 minutes per agent, 20 an hour; a start
//      inside the window waits and goes out with the next one). The start names the job, "HQ task #N" (so it carries the
//      task's signed update link) and the thread to answer in, and asks the routine to finish with
//      {"op":"report","thread":N,...} through its agent-area link (agentArea/link.ts), which posts into this chat;
//   3. returns the one line the agent says in chat.
// Not configured (<AGENT>_FIRE_URL/_TOKEN missing): one line saying what Alex must add. Never throws for that.
// Nothing is sent, launched or spent here: the routine follows the same approval rules (cards for Alex).
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { AGENT_RUNBOOK, agentKey, fireAgent, fireConfigured, type FireCfg, type FireResult } from '../agents/fire.js';
import { upsertAgentTask } from './agentTasks.js';
import { etTime } from './agentMemory.js';

export const DEEP_WORK = {
  /** The job as Alex said it (characters). The start's details hold 4,000 in all. */
  jobMax: 2500,
  /** What "done" looks like (characters). */
  doneMax: 600,
} as const;

export const DEEP_WORK_TOOL = {
  name: 'hand_to_session',
  description: 'Hand a job too big for this chat to your own full work session (Claude Code, every connector, code and long edits). It opens an HQ task for you, starts the session, and the session posts the answer back into THIS chat and your memory (usually 5 to 20 minutes). Use it once per answer, only for big jobs; then reply with the one line it gives you.',
  input_schema: {
    type: 'object',
    properties: {
      job: { type: 'string', description: 'The job in plain words, with every detail Alex gave (clients, campaigns, systems, dates). The session sees only this, your memory and Alex\'s recent chat.' },
      done_when: { type: 'string', description: 'What "done" looks like: the answer or result Alex expects back (e.g. "a list of every automation still calling gpt-5, active or not, with a card to fix each").' },
      client: { type: 'string', description: 'The client it is about, if one.' },
    },
    required: ['job', 'done_when'],
    additionalProperties: false,
  },
} as const;

/** What the agents with hand_to_session are told (the owner's own typed chat). */
export const DEEP_WORK_GUIDE = [
  '- Deep work (Alex 2026-12-11): you can hand a big job to your own full work session with hand_to_session. Use it when the job needs more than about 40 look-ups, many systems at once, long edits or code (e.g. "audit every automation", "rebuild the campaign plan", "investigate across EmailBison, n8n, Make and the records"). Otherwise answer directly: never hand off a question you can answer here.',
  '- Give it the job in plain words with every detail Alex gave and what done looks like. Then reply with the one line it returns, nothing more. The answer lands in this chat by itself. The session follows the same approval rules: it proposes cards, it never sends, launches, spends or deletes.',
].join('\n');

export interface DeepWorkCtx { db: Db; cfg: FireCfg; agent: string; threadId: number; by: string; now?: Date }
export interface DeepWorkOut { source: string; note: string; data: Record<string, unknown> }

const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const block = (x: unknown) => String(x ?? '').replace(/\u0000/g, '').trim();

/** The line the agent says when its routine is not set up. Pure. */
export const notSetUpLine = (agent: string) => {
  const a = agentKey(agent); const A = a.toUpperCase();
  return `${a}'s deep-work routine isn't set up yet: Alex adds ${A}_FIRE_URL and ${A}_FIRE_TOKEN on the server (engine/deploy/ROUTINES.md) and deploys. I'll answer what I can here.`;
};

/** The item details the routine gets under its "Deep work from HQ chat" line. Pure. */
export function deepDetails(x: { agent: string; job: string; done: string; threadId: number; taskId: number; by: string; at: Date; client?: string }): string {
  const runbook = AGENT_RUNBOOK[x.agent] ?? 'your runbook';
  return [
    `${x.by} asked ${x.agent} in HQ chat (thread ${x.threadId}, ${etTime(x.at)})${x.client ? ` about ${x.client}` : ''}. The job:`,
    x.job,
    `Done looks like: ${x.done}`,
    `Answer in HQ thread: ${x.threadId}`,
    `How to finish (${runbook}, "Deep work from HQ chat"):`,
    `1. HQ task #${x.taskId}: in_progress with eta_minutes at the start, real steps as you go, done (or waiting_alex with "Decision rec…" in the note) at the end, through its update link below.`,
    `2. One memory line per finding (agent-area link, table memory).`,
    `3. The answer: {"op":"report","thread":${x.threadId},"task":${x.taskId},"summary":"<result first, short lines>"} through your agent-area link. It lands in this exact chat.`,
    'Never send, launch, spend, delete or change a client-facing record: propose a Decisions card instead.',
  ].join('\n');
}

/** The one line the chat says for a start result. Pure. */
export function startLine(r: FireResult, stillPending: boolean): string {
  switch (r.status) {
    case 'started': return 'Running the full check now; the answer will land here (usually 5 to 20 min).';
    case 'queued': return `Queued: the full check starts by ${etTime(r.dueAt)} (${r.why}); the answer will land here.`;
    case 'uncertain': return 'Sent to my full session, but it did not confirm the start. If nothing lands here in 20 min, open Team, then my page, then Instant starts.';
    case 'waiting': return 'My full session asked to wait a moment; it starts by itself and the answer will land here.';
    case 'failed': return stillPending ? `Could not start my full session yet (${r.error}); the engine tries again by itself and the answer will land here.` : `Could not start my full session: ${r.error}.`;
    default: return 'Could not start my full session.';
  }
}

/** hand_to_session. Never throws for a missing routine; throws a plain error for bad input (the chat shows it to the agent). */
export async function handToSession(c: DeepWorkCtx, input: { job?: unknown; done_when?: unknown; client?: unknown } | undefined): Promise<DeepWorkOut> {
  const a = agentKey(c.agent);
  const job = block(input?.job);
  const done = block(input?.done_when);
  if (job.length < 10) throw new Error('job: the job in plain words, with the details Alex gave');
  if (job.length > DEEP_WORK.jobMax) throw new Error(`job too long (${job.length} characters, max ${DEEP_WORK.jobMax}): say it shorter and point to the records instead of pasting them`);
  if (done.length < 3) throw new Error('done_when: what done looks like');
  if (done.length > DEEP_WORK.doneMax) throw new Error(`done_when too long (max ${DEEP_WORK.doneMax} characters)`);
  if (!fireConfigured(c.cfg, a)) {
    return { source: 'Deep work', note: 'routine not set up', data: { started: false, said: notSetUpLine(a) } };
  }
  if (!c.cfg.engineSecret || !c.cfg.enginePublicUrl) {
    return { source: 'Deep work', note: 'no way back', data: { started: false, said: 'Can\'t hand it over: the engine has no public address (ENGINE_PUBLIC_URL), so the answer could not come back here. I\'ll answer what I can here.' } };
  }
  const now = c.now ?? new Date();
  const client = oneLine(input?.client, 120);
  const hash = createHash('sha256').update(job.toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 12);
  // The same job asked again in the same chat while the first is still open: that one, not a second session.
  const dup = (await c.db.query(`SELECT id FROM hq_agent_tasks WHERE agent=$1 AND source_key LIKE $2 AND status<>'done' ORDER BY id DESC LIMIT 1`,
    [a, `deep:${c.threadId}:${hash}:%`])).rows[0];
  if (dup) {
    return { source: 'Deep work', note: `HQ task #${dup.id}: already running`, data: { started: false, task: Number(dup.id), said: `Already on it (HQ task #${dup.id}); the answer will land here.` } };
  }
  const t = await upsertAgentTask(c.db, {
    agent: a, key: `deep:${c.threadId}:${hash}:${now.getTime()}`, title: `Deep work: ${oneLine(job, 160)}`, status: 'open',
    note: 'Handed to the full session from HQ chat', link: `chat/${a}/${c.threadId}`, client, priority: 'high',
    details: `${job}\n\nDone looks like: ${done}\nAsked by ${c.by} in HQ chat (thread ${c.threadId}).`,
  });
  if ('error' in t) throw new Error(t.error);
  const reason = `Deep work from HQ chat: ${oneLine(job, 220)} (HQ task #${t.id}, HQ thread ${c.threadId})`;
  const details = deepDetails({ agent: a, job, done, threadId: c.threadId, taskId: t.id, by: c.by, at: now, client });
  const key = `deep:${t.id}`;
  const r = await fireAgent(c.db, c.cfg, a, reason, details, key);
  // A start the routine API did not take (429, 5xx) leaves its reason waiting for the next one; a refusal (4xx) does not.
  const stillPending = r.status === 'failed' || r.status === 'waiting'
    ? Boolean((await c.db.query(`SELECT 1 FROM agent_fire_pending WHERE agent=$1 AND dedupe_key=$2 AND fire_id IS NULL`, [a, key])).rowCount)
    : false;
  if (r.status === 'failed' && !stillPending) {
    await upsertAgentTask(c.db, { agent: a, key: `deep:${c.threadId}:${hash}:${now.getTime()}`, title: `Deep work: ${oneLine(job, 160)}`, status: 'open', note: oneLine(`Could not start the full session: ${r.error}`, 300), waitingOn: { kind: 'failed', label: 'Start failed' } });
  }
  const said = startLine(r, stillPending);
  return {
    source: 'Deep work',
    note: `HQ task #${t.id}: ${r.status}`,
    data: { started: r.status === 'started' || r.status === 'queued' || r.status === 'uncertain' || stillPending, task: t.id, status: r.status, said },
  };
}
