// Agent hand-offs (Round 6, Alex 2026-11-28: "Agent conversations is empty: prove the feed works").
// The feed showed only Ada's chat asks and Ada re-queuing a stalled task, and nothing wrote the real
// passes between agents, so it stayed empty. recordHandoff() writes one row each time one agent passes
// work to another; HQ Team → Agent conversations lists them (agentTalk.ts). Writers:
//   - a job fails or needs review           → Riley picks it up (instant/afterJob.ts)
//   - Atlas's campaign plan / pipeline       → Scribe writes the copy (planWork) or Scout runs the next
//                                              list step (agents/campaignPlan.ts presses on the Lead List)
//   - Riley re-runs a failed job on Alex's ✅ → back to that job's agent (agents/riley.ts)
// A job handing to the same agent (Atlas → Atlas) is not a hand-off and is not written.
// Never throws: a feed problem must never stop the real work.
import type { Db } from '../db/pool.js';
import { agentForJob } from './agents.js';

export interface Handoff {
  from: string; to: string; title: string; detail?: string;
  jobKind?: string | null; jobId?: number | string | null; dryRun?: boolean;
  /** One row per key (the same hand-off seen twice is written once). */
  key?: string | null;
}
const oneLine = (x: unknown, max: number) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Write one hand-off. Returns true when a row was written. */
export async function recordHandoff(db: Db, h: Handoff): Promise<boolean> {
  try {
    const from = oneLine(h.from, 40); const to = oneLine(h.to, 40); const title = oneLine(h.title, 200);
    if (!from || !to || !title || from === to) return false;
    const id = h.jobId === undefined || h.jobId === null || !Number.isFinite(Number(h.jobId)) ? null : Number(h.jobId);
    const r = await db.query(
      `INSERT INTO hq_agent_handoffs (from_agent, to_agent, title, detail, job_kind, job_id, dry_run, dedupe_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [from, to, title, String(h.detail ?? '').slice(0, 2000), h.jobKind ? oneLine(h.jobKind, 80) : null, id, h.dryRun === true, h.key ? oneLine(h.key, 200) : null]);
    return r.rows.length > 0;
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'hand-off not recorded', err: String((e as Error).message ?? e).slice(0, 200) }));
    return false;
  }
}

/** Who owns a job kind, for a hand-off line ("Engine" when no agent owns it). */
export const ownerOf = (kind: string): string => agentForJob(kind) ?? 'Engine';
