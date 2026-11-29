// "Ask Echo to rewrite" (Inbox redevelopment, Alex 2026-11-28: "if you don't like one you can
// tweak/change it"). A person picks a quick change ("Shorter", "Offer times", …) or types one; HQ
// queues Echo's normal drafting stage for that one thread (sean.draft for replies, sean.followup for
// follow-ups) with input { redo, ask }: the same path as "Have Echo redo it", so the client's settings,
// calendar, placeholder guard and "a redo always waits for a person" all apply. Nothing is sent: the
// new draft waits for Send like every other. Dry run unless that stage is in LIVE_STAGES.
// Each rewrite is one Claude call, so it is bounded: 5 per conversation per day, 30 per person per hour
// (Alex confirmed 2026-11-28; members such as Josh may rewrite).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import type { HqAirtable } from './decisions.js';
import { enqueue } from '../queue.js';
import { EMAILS, EF, RA, val, wsRecordOf } from '../agents/emailsFields.js';
import { recordLesson } from '../agents/echoLessons.js';
import { askOf, redoProblem } from '../agents/redo.js';
import { recentAsks, recordDraftEvent } from './draftHistory.js';

/** The one-tap changes (the button label and what Echo is asked). */
export const QUICK_ASKS: Record<string, { label: string; ask: string }> = {
  shorter: { label: 'Shorter', ask: 'Make it shorter: under 40 words, same next step.' },
  warmer: { label: 'Friendlier', ask: 'Make it warmer and friendlier, still short and plain.' },
  direct: { label: 'More direct', ask: 'Make it more direct: answer first, then one clear next step.' },
  times: { label: 'Offer two times', ask: 'Offer two specific times from the calendar list instead of a link or a vague ask.' },
  answer: { label: 'Answer the question first', ask: 'Answer exactly what they asked first, in one or two sentences, then the next step.' },
};
/** Confirmed by Alex 2026-11-28: 5 per conversation per day, 30 per person per HOUR (a rolling hour); Josh may rewrite. */
export const REWRITE_LIMITS = { perThreadPerDay: 5, perPersonPerHour: 30 } as const;
export const REWRITE_HOUR_MS = 3_600_000;

const policyOf = (f: Record<string, unknown>): Record<string, any> => { try { const j = JSON.parse(val(f[RA.policy]) || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };

/** POST /inbox/:id/rewrite { quick } or { ask }: queue one Echo rewrite of this draft. */
export async function askRewrite(at: HqAirtable, db: Db, cfg: Pick<Config, 'dryRun' | 'liveStages'>, user: HqUser, id: string, body: any): Promise<{ status: number; error?: string; jobId?: number; dryRun?: boolean; ask?: string }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a thread id' };
  const quick = typeof body?.quick === 'string' ? QUICK_ASKS[body.quick] : undefined;
  const ask = quick ? quick.ask : askOf({ ask: body?.ask });
  if (!ask) return { status: 400, error: 'Say what Echo should change (for example "shorter" or "offer Tuesday").' };
  const r = await at.get(EMAILS, id, [RA.state, RA.humanAction, RA.policy, RA.draft, RA.ownership, EF.lastSent, EF.clientHandling, RA.clients, RA.wsRecord]);
  if (!r) return { status: 404, error: 'thread not found' };
  const followup = policyOf(r.fields).kind === 'followup';
  const why = redoProblem(r.fields, followup ? 'followup' : 'reply');
  if (why) return { status: 409, error: `Echo can't rewrite this one: ${why}.` };
  if (await recentAsks(db, { rec: id, ms: 86_400_000 }) >= REWRITE_LIMITS.perThreadPerDay) return { status: 429, error: `This conversation was rewritten ${REWRITE_LIMITS.perThreadPerDay} times today (the limit is ${REWRITE_LIMITS.perThreadPerDay} per conversation per day): edit it by hand instead.` };
  if (await recentAsks(db, { by: user.name, ms: REWRITE_HOUR_MS }) >= REWRITE_LIMITS.perPersonPerHour) return { status: 429, error: `You asked for ${REWRITE_LIMITS.perPersonPerHour} rewrites in the last hour (the limit is ${REWRITE_LIMITS.perPersonPerHour} per person per hour): edit by hand, or try again later.` };
  const { STAGES } = await import('../stages/index.js'); // loaded on use: the stages import HQ files
  const kind = followup ? 'sean.followup' : 'sean.draft';
  const def = STAGES[kind];
  const dryRun = cfg.dryRun && !cfg.liveStages.includes(kind);
  const q = await enqueue(db, { kind, recordId: id, input: { redo: id, ask }, requestId: `echo-rewrite:${id}:${Date.now()}`, dryRun, maxAttempts: def?.maxAttempts, deadlineMs: def?.deadlineMs });
  if (q.status === 'already_active') return { status: 409, error: 'Echo is already working on this draft: the new version shows here in a moment.' };
  const jobId = Number(q.job.id);
  await recordDraftEvent(db, { rec: id, kind: 'rewrite_ask', by: user.name, role: user.role, ask, text: val(r.fields[RA.draft]), jobId });
  // Echo learns from the note (round 9): this client's next drafts see what people asked to change.
  await recordLesson(db, { wsRec: wsRecordOf(r.fields), rec: id, kind: 'rewrite', echoDraft: val(r.fields[RA.draft]), note: ask, by: user.name });
  return { status: 200, jobId, dryRun: q.job.dry_run, ask };
}
