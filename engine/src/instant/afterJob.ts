// Engine-internal events: when a job ends, the jobs waiting on it start now instead of on the next timer.
//   • a job fails (or needs review)          → Riley logs it (riley.collect)
//   • a reply or booking was sent            → Echo's follow-ups are re-checked (sean.followup)
//   • a list / campaign / plan step finishes → the campaign pipeline moves the plan on (campaign.pipeline),
//                                              and Atlas / Scribe start the plan or copy it made ready
//   • a bounce check wrote new numbers       → Atlas's to-do list (atlas.tasks) and the pipeline's 60% trigger
//   • any job ended                          → its queued rerun (an event that came in while it ran)
// The bridge and the Decisions loop are kicked after every job (always, webhooks set up or not), so a
// job's result shows in Airtable and its new decision card goes to Slack right away; open HQ pages are
// told at the same time (instant/live.ts).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Job } from '../queue.js';
import { enqueue } from '../queue.js';
import { STAGES } from '../stages/index.js';
import { consumeRerun, trigger } from './trigger.js';
import { kick } from './kick.js';
import { atlasTasksOn, campaignsAreOn, seanIsOn } from './jobs.js';
import { publishJob } from './live.js';
import { ownerOf, recordHandoff } from '../hq/handoffs.js';

export type JobOutcome = 'succeeded' | 'failed' | 'needs_review' | 'retrying' | 'waiting';

/** Jobs the Airtable bridge writes back (progress and result on the Lead List / Campaign record). */
export const BRIDGE_KINDS = /^(leadlist\.|campaign\.(build|topup|launch|pause|senders)$)/;
/** Steps the campaign pipeline waits on. */
export const PIPELINE_FEEDERS = /^(leadlist\.|campaign\.(build|topup|launch|plan_approved|contacts_approved|copy_approved)$|atlas\.plan$|scribe\.copy$|bounce\.check$)/;
const SENT = new Set(['reply.send', 'decision.send_reply', 'calendar.book']);
/** Plan steps that press an Engine button in Airtable (the bridge picks the press up, so it is kicked right after). */
export const PRESSES = /^(campaign\.(pipeline|plan_approved|contacts_approved|copy_approved)|atlas\.plan)$/;

/** Atlas plans and Scribe copy that are ready to write (one of each at a time, one Claude call each). */
export async function planWork(db: Db, cfg: Config): Promise<number> {
  if (!campaignsAreOn(cfg)) return 0;
  const live = (k: string) => !(cfg.dryRun && !cfg.liveStages.includes(k));
  let n = 0;
  // A plan whose planning job for this round already ended but left it at 'planning' (failed, needs review, cut off, a
  // dry run) is set aside as stuck with the job's reason, so it can never hold up the plans after it. 2026-12-02: plans
  // 19-24 sat at 'planning' and plan 25 (XLR8) never got a turn, even after campaign-plan-retry 25 (Alex).
  // `campaign-plan-retry <id>` starts a set-aside plan again in a new round.
  await db.query(`UPDATE campaign_plans p SET state='stuck', updated_at=now(),
      plan_error = 'planning job ' || j.id || ' ended ' || j.status || COALESCE(': ' || left(COALESCE(j.error, j.result->>'message'), 300), '')
    FROM jobs j WHERE p.state='planning' AND j.request_id = 'atlas-plan:' || p.id || ':' || p.plan_round
      AND j.status IN ('succeeded','needs_review','failed','cancelled')`);
  for (const { id, plan_round: round } of (await db.query(`SELECT id, plan_round FROM campaign_plans WHERE state='planning' ORDER BY id LIMIT 1`)).rows as { id: number; plan_round: number }[]) {
    const d = STAGES['atlas.plan'];
    const r = await enqueue(db, { kind: 'atlas.plan', recordId: `atlas-plan-${id}`, input: { planId: Number(id) }, requestId: `atlas-plan:${id}:${round}`, dryRun: !live('atlas.plan'), maxAttempts: d.maxAttempts, deadlineMs: d.deadlineMs });
    if (r.status === 'queued') n++;
  }
  // A plan whose copy job for this round ended without copy (needs review / failed / cancelled) is skipped, so it can
  // never hold up the plans after it (2026-11-30: plan 5's Scribe job sat in needs review and 6 plans waited behind it).
  // `campaign-plan-continue <id>` (cli.ts) starts that plan's copy again in a new round.
  for (const p of (await db.query(`SELECT p.id, p.copy_round, COALESCE(p.plan->>'campaign_name','') AS campaign_name, p.client FROM campaign_plans p
      WHERE p.copy_state='queued' AND NOT p.list_only AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.request_id = 'scribe-copy:' || p.id || ':' || p.copy_round AND j.status IN ('needs_review','failed','cancelled'))
      ORDER BY p.id LIMIT 1`)).rows) {
    const d = STAGES['scribe.copy'];
    const r = await enqueue(db, { kind: 'scribe.copy', recordId: `scribe-copy-${p.id}`, input: { planId: Number(p.id) }, requestId: `scribe-copy:${p.id}:${p.copy_round}`, dryRun: !live('scribe.copy'), maxAttempts: d.maxAttempts, deadlineMs: d.deadlineMs });
    if (r.status === 'queued') {
      n++;
      // Atlas → Scribe: the plan is ready, Scribe writes the copy (HQ Team → Agent conversations).
      await recordHandoff(db, { from: 'Atlas', to: 'Scribe', title: `Write the copy for ${p.campaign_name || `campaign plan ${p.id}`}${Number(p.copy_round) > 1 ? ` (round ${p.copy_round})` : ''}`,
        detail: `Plan ${p.id}${p.client ? ` for ${p.client}` : ''} is approved for copy. Scribe writes the sequence from the plan's offer and angles.`, jobKind: 'scribe.copy', jobId: r.job.id, dryRun: r.job.dry_run, key: `scribe-copy:${p.id}:${p.copy_round}` });
    }
  }
  return n;
}

/** Start what this job's end made ready. Never throws (a follow-up problem must not fail the job). Returns what it started. */
export async function afterJob(db: Db, cfg: Config, job: Pick<Job, 'id' | 'kind' | 'record_id'>, outcome: JobOutcome): Promise<string[]> {
  const out: string[] = [];
  const go = async (kind: string, recordId: string, reason: string, input: Record<string, unknown> = {}) => {
    const r = await trigger(db, cfg, { kind, recordId, input, reason });
    out.push(`${kind}:${r}`);
    // One agent's job starting another agent's work is a hand-off (HQ Team → Agent conversations).
    const from = ownerOf(job.kind), to = ownerOf(kind);
    if (r !== 'unknown_kind' && from !== to) {
      const title = kind === 'riley.collect' ? `${job.kind} ${outcome === 'needs_review' ? 'needs a review' : 'failed'} (job ${job.id}): find the cause` : `${job.kind} done: start ${kind}`;
      await recordHandoff(db, { from, to, title, detail: reason, jobKind: kind, jobId: job.id, dryRun: cfg.dryRun && !cfg.liveStages.includes(kind), key: `after:${job.id}:${kind}` });
    }
  };
  let bridgeKicked = false;
  try {
    const ended = outcome === 'succeeded' || outcome === 'failed' || outcome === 'needs_review';
    if (ended) { const r = await consumeRerun(db, cfg, job); if (r) out.push(`${job.kind}:rerun-${r}`); }
    if ((outcome === 'failed' || outcome === 'needs_review') && !job.kind.startsWith('riley.') && cfg.rileyOn) await go('riley.collect', 'riley-collect', `job ${job.id} (${job.kind}) ${outcome}`);
    if (outcome === 'succeeded' && SENT.has(job.kind) && seanIsOn(cfg) && cfg.seanFollowupsOn) await go('sean.followup', 'sean-followup', `${job.kind} ${job.id} sent`);
    if (outcome === 'succeeded' && job.kind === 'bounce.check' && atlasTasksOn(cfg)) await go('atlas.tasks', 'atlas-tasks', `bounce check ${job.id} wrote campaign numbers`);
    if (ended && campaignsAreOn(cfg)) {
      if (outcome === 'succeeded' && (job.kind === 'campaign.pipeline' || job.kind === 'campaign.plan_approved' || job.kind === 'atlas.plan' || job.kind === 'campaign.list_only_start')) { const n = await planWork(db, cfg); if (n) out.push(`plan-work:${n}`); }
      // A failed step too (2026-11-28): the pipeline marks that plan stuck now, so it shows in HQ at once.
      if (PIPELINE_FEEDERS.test(job.kind)) {
        // A list / campaign step: let the bridge write its result to Airtable first (the pipeline reads it there).
        // Always (Alex 2026-11-28, "did this really take nine minutes?"): the bridge's own timer is 30 s, but
        // the pipeline read the step before the bridge wrote it and then waited for its next sweep.
        if (BRIDGE_KINDS.test(job.kind)) {
          void kick('airtable.bridge').then(() => trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: `${job.kind} ${job.id} done` })).catch(() => undefined);
          out.push('campaign.pipeline:after-bridge'); bridgeKicked = true;
        } else await go('campaign.pipeline', 'campaign-pipeline', `${job.kind} ${job.id} done`);
      }
    }
    // Write-backs, always (Alex 2026-11-28: "as soon as something finishes it writes back"). Both are
    // in-process loops, so a kick is always safe, whether or not their webhook source is set up:
    //   - the bridge: this job's progress / result on its Lead List or Campaign record, and the button a
    //     plan step just pressed (Generate Filters, Run Company Sample, Expand, Find Contacts, Build, Launch);
    //   - the Decisions loop: the result line of the card that started this job, and the new cards it made.
    if (!bridgeKicked && (BRIDGE_KINDS.test(job.kind) || (outcome === 'succeeded' && PRESSES.test(job.kind)))) { void kick('airtable.bridge'); out.push('kick:airtable.bridge'); }
    if (ended) { void kick('decisions.loop'); out.push('kick:decisions.loop'); }
    // Open HQ pages that show this job reload now (GET /hq/api/events); its caches are dropped first.
    if (outcome !== 'retrying') publishJob(job);
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', message: 'after-job triggers failed', job: job.id, kind: job.kind, err: String(e) }));
  }
  return out;
}
