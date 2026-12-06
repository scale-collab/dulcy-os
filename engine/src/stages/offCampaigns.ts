// Alex 2026-12-06: "we don't have an automation that removes it from campaigns. Atlas should know that when we update
// accounts." When Atlas marks inboxes inactive (their domain is cancelled), Atlas also takes them off every EmailBison
// campaign that still has them. The n8n flow only removes accounts from the workspace; campaigns kept sending from them
// (44 cancelled .info inboxes sat on 2 live Dulcy campaigns until they were removed by hand on 2026-12-06).
//  - inbox.off_campaigns, one job per EmailBison workspace: reads that workspace's campaigns that are draft, paused or
//    live, and for each one with an inbox on a cancelled domain runs the campaign.senders steps with the rest of its
//    inboxes (a live campaign is paused, the inboxes removed, it is checked and resumed; every write has a receipt).
//  - A campaign whose inboxes are ALL on cancelled domains is left alone (it would have no inbox); named for a person only
//    if it is sending (queued, launching, active). Paused ones were flagged on every run (Alex 2026-12-06: only live).
//  - Standing OK from Alex (logged in rules/RULES.md 2026-12-06): no card per removal.
import type { Stage } from './index.js';
import { JobContext } from '../context.js';
import { PermanentError } from '../errors.js';
import { bisonForTeam, ownKeyName, type BisonClient } from '../providers/emailbison.js';
import { createAirtableClient } from '../providers/airtable.js';
import { enqueue, type EnqueueResult } from '../queue.js';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { cancelledDomains, domainOfEmail } from './accountHealth.js';
import { campaignSendersStage, LIVE_STATUSES, type ControlTarget } from './campaignControl.js';
import { logActivity } from '../activity.js';

/** Campaign statuses whose inboxes are cleaned: anything that can still send (not completed / archived). */
export const CLEAN_STATUSES = ['draft', 'paused', 'queued', 'launching', 'active'];

export interface OffPlan {
  targets: (ControlTarget & { removing: string[] })[];
  /** Live campaigns whose every inbox is on a cancelled domain: left alone, a person looks (paused/draft ones: left alone, not named). */
  allCancelled: { campaignId: number; name: string; inboxes: number }[];
}

/** Which campaigns of this workspace have inboxes on cancelled domains, and the inboxes each keeps. Reads only. */
export async function offCampaignPlan(bison: Pick<BisonClient, 'listCampaigns' | 'campaignSenders'>, cancelled: Set<string>): Promise<OffPlan> {
  const plan: OffPlan = { targets: [], allCancelled: [] };
  if (!cancelled.size) return plan;
  for (const c of await bison.listCampaigns()) {
    const id = Number(c.id), status = String(c.status ?? '').toLowerCase(), name = String(c.name ?? `Campaign ${id}`);
    if (!Number.isSafeInteger(id) || id < 1 || !CLEAN_STATUSES.includes(status)) continue;
    const senders = await bison.campaignSenders(id);
    const gone = senders.filter((s) => cancelled.has(domainOfEmail(s.email ?? '')));
    if (!gone.length) continue;
    const keep = senders.filter((s) => !gone.includes(s));
    // Every inbox cancelled: left as is. Named for Alex only if it is sending; a paused or draft one is not (Alex 2026-12-06).
    if (!keep.length) { if (LIVE_STATUSES.includes(status)) plan.allCancelled.push({ campaignId: id, name, inboxes: senders.length }); continue; }
    plan.targets.push({ campaignId: id, name, senderEmailIds: keep.map((s) => s.id), removing: gone.map((s) => s.email ?? s.id) });
  }
  return plan;
}

export const inboxOffCampaignsStage: Stage = async (ctx) => {
  const workspaceId = Number(ctx.job.input.workspaceId);
  if (!Number.isSafeInteger(workspaceId) || workspaceId < 1) throw new PermanentError('input.workspaceId (the EmailBison workspace) is required');
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const plan = await ctx.step('off-plan', async () => offCampaignPlan(bisonForTeam(cfg, '', workspaceId), await cancelledDomains(at)));
  const stuck = plan.allCancelled.map((c) => `${c.name}: all ${c.inboxes} inboxes are on cancelled domains; left as is, add new inboxes or pause it`);
  if (!plan.targets.length) {
    return { dryRun: ctx.dryRun, campaigns: [], allCancelled: plan.allCancelled, message: stuck.length ? stuck.map((s) => `Needs you: ${s}`).join('\n') : 'No campaign has an inbox on a cancelled domain.' };
  }
  // The campaign.senders steps, on this same job (its receipts and checks), with the inboxes each campaign keeps.
  const inner = new JobContext(ctx.db, cfg, { ...ctx.job, input: { workspace: ownKeyName(workspaceId), workspaceId, targets: plan.targets.map(({ removing: _r, ...t }) => t) } });
  const r = await campaignSendersStage(inner) as { message?: string };
  const lines = plan.targets.map((t) => `${t.name}: ${ctx.dryRun ? 'would take off' : 'took off'} ${t.removing.length} cancelled inbox${t.removing.length === 1 ? '' : 'es'} (${t.senderEmailIds!.length} left)`);
  if (!ctx.dryRun) await logActivity(cfg, { event: 'Cancelled inboxes taken off campaigns', type: 'Fixed', agent: 'Atlas', details: lines.join('\n').slice(0, 2000), jobId: ctx.job.id }).catch(() => undefined);
  return { ...r, dryRun: ctx.dryRun, removed: plan.targets.map((t) => ({ campaignId: t.campaignId, name: t.name, inboxes: t.removing })), allCancelled: plan.allCancelled, message: [...lines, ...stuck.map((s) => `Needs you: ${s}`)].join('\n') };
};

/** Queue inbox.off_campaigns for each workspace (one active job per workspace). */
export async function queueOffCampaigns(db: Db, cfg: Pick<Config, 'dryRun' | 'liveStages'>, workspaceIds: number[]): Promise<EnqueueResult[]> {
  const out: EnqueueResult[] = [];
  for (const ws of [...new Set(workspaceIds.filter((w) => Number.isSafeInteger(w) && w > 0))]) {
    out.push(await enqueue(db, { kind: 'inbox.off_campaigns', recordId: `off-campaigns-ws${ws}`, input: { workspaceId: ws }, dryRun: cfg.dryRun && !cfg.liveStages.includes('inbox.off_campaigns'), maxAttempts: 3, deadlineMs: 60 * 60_000 }));
  }
  return out;
}
