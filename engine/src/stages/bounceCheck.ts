// Stage: bounce.check — check every active campaign in one EmailBison workspace and apply
// Alex's bounce rule each time (pause over 4% at 35%+ progress, watch over 2.5%).
// Pausing goes through the engine's paid-call path, so in dry-run (report-only) nothing is
// paused; switch it live per stage with LIVE_STAGES=bounce.check. It never resumes anything.
// input.skipPauseCampaignIds: EmailBison IDs of Campaigns records with "Skip Bounce Pause" ticked
// (Alex, 2026-11-23: a just-launched campaign where 1 early bounce looks like 10%). Those are
// never paused here; they still show under watch, with a note.
import type { Stage } from './index.js';
import { NeedsReviewError, PermanentError } from '../errors.js';
import { bisonFor, bisonForTeam, bisonKeyFor, createBisonClient, ownKeysFor, skippedNoKeyLine } from '../providers/emailbison.js';
import { bounceAction, bounceRate, statsFrom } from '../campaign/bounce.js';
import { syncCampaignStats } from '../campaign/statsSync.js';
import { createAirtableClient } from '../providers/airtable.js';
import { alert, alertUrl } from '../log.js';
import { saveReport, slackReports } from '../hq/reports.js';
import { enqueue } from '../queue.js';
import { logActivity } from '../activity.js';
import { STAGES } from './index.js';
import { bounceTaskQueued } from './bounceAgent.js';

type Row = { id: number; name: string; bounce: number; progress: number; note?: string; workspace?: string; teamId?: number; contacted?: number; bounced?: number };

/** One workspace: pause over 4% at 35%+ progress (unless Skip Bounce Pause), list 2.5%+ to watch. */
async function checkWorkspace(ctx: Parameters<Stage>[0], bison: ReturnType<typeof bisonFor>, label: string, skip: Set<number>, teamId?: number) {
  const all = await bison.listCampaigns();
  const active = all.map(statsFrom).filter((c) => c.status === 'active');
  const paused: Row[] = [], watch: Row[] = [], skippedPause: Row[] = [];
  for (const c of active) {
    const action = bounceAction(c);
    const row: Row = { id: c.id, name: c.name, bounce: bounceRate(c), progress: c.progress, workspace: label, teamId, contacted: c.contacted, bounced: c.bounced };
    if (action === 'watch') watch.push(row);
    if (action !== 'pause') continue;
    if (skip.has(c.id)) {
      const kept = { ...row, note: 'Skip Bounce Pause is ticked: not paused' };
      watch.push(kept);
      skippedPause.push(kept);
      continue;
    }
    await ctx.paid({
      // One pause call per campaign per job; a later job re-checks and pauses again if needed.
      callKey: `pause:${c.id}`, provider: 'emailbison', units: 0,
      run: async () => { await bison.pauseCampaign(c.id); return { paused: c.id }; },
      dryRunResult: () => ({ paused: 0 }),
    });
    paused.push(row);
    if (!ctx.dryRun) await logActivity(ctx.cfg, { event: `Paused: bounce ${row.bounce}% at ${row.progress}% progress`, type: 'Detected', agent: 'Atlas', details: `Over 4% at 35%+ progress = pause and investigate. ${c.bounced} bounced of ${c.contacted} contacted.`, bisonCampaignId: c.id, jobId: ctx.job.id });
  }
  // Live: confirm each pause took effect (the Airtable script never checked its pause call).
  if (!ctx.dryRun && paused.length) {
    const after = new Map((await bison.listCampaigns()).map(statsFrom).map((c) => [c.id, c.status]));
    const still = paused.filter((p) => after.get(p.id) === 'active');
    if (still.length) throw new NeedsReviewError(`pause did not take effect for campaign(s) ${still.map((p) => p.id).join(', ')} (${label}); pause them by hand and investigate`);
  }
  // Campaigns already paused (by hand or earlier) with bounce over 4% at 35%+: investigated once, ever.
  const pausedHigh: Row[] = all.map(statsFrom).filter((c) => c.status === 'paused' && bounceAction(c) === 'pause')
    .map((c) => ({ id: c.id, name: c.name, bounce: bounceRate(c), progress: c.progress, workspace: label, teamId, contacted: c.contacted, bounced: c.bounced }));
  return { checked: active.length, paused, watch, skippedPause, all, pausedHigh };
}

export const bounceCheckStage: Stage = async (ctx) => {
  const workspace = String(ctx.job.input.workspace ?? '').toLowerCase();
  if (!workspace) throw new PermanentError('input.workspace is required');
  // A check started by a webhook (input.readSkipList) reads the Skip Bounce Pause list itself, at run time; if Airtable
  // cannot be read it waits and retries (a check without the list could pause a campaign Alex said not to).
  let skipIds: unknown[] = Array.isArray(ctx.job.input.skipPauseCampaignIds) ? ctx.job.input.skipPauseCampaignIds : [];
  if (ctx.job.input.readSkipList === true && !Array.isArray(ctx.job.input.skipPauseCampaignIds) && ctx.cfg.airtableApiKey) {
    const { skipBouncePauseIds } = await import('../airtable/campaignActions.js');
    const at = createAirtableClient({ apiKey: ctx.cfg.airtableApiKey, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl });
    skipIds = await ctx.step('skip-list', () => skipBouncePauseIds(at));
  }
  const skip = new Set(skipIds.map(Number));

  // "all" (Alex, 2026-11-24): one key reaches every client workspace; check each in turn.
  let targets: { label: string; bison: ReturnType<typeof bisonFor>; teamId?: number; name?: string }[];
  let noKeySkipped = 0;
  if (workspace === 'all') {
    const keyName = ctx.cfg.bounceCheckKey;
    const apiKey = ctx.cfg.emailBisonKeys[keyName];
    if (!apiKey) throw new PermanentError(`no EmailBison key on the server named EMAILBISON_KEY_${keyName.toUpperCase()} (BOUNCE_CHECK_KEY)`);
    const listed = await ctx.step('workspaces', () => createBisonClient({ apiKey, baseUrl: ctx.cfg.emailBisonBaseUrl }).listWorkspaces());
    // A bounce webhook names its workspace: only that one is checked (input.onlyTeamId), right away.
    const only = Number(ctx.job.input.onlyTeamId) || 0;
    const teams = only ? listed.filter((t) => Number(t.id) === only) : listed;
    // Only workspaces with their own key (EMAILBISON_KEY_WS<ID>, or Airtable's "EmailBison API" at runtime) are checked,
    // each with that key. The engine never switches workspaces (Alex 2026-12-01: a switch moved Alex out of the workspace
    // he was viewing); the rest, old inactive ones included, are skipped and counted once in the report.
    const { ready, skipped } = await ownKeysFor(ctx.cfg, teams.map((t) => Number(t.id)));
    noKeySkipped = skipped.length;
    targets = teams.filter((t) => ready.includes(Number(t.id))).map((t) => ({ label: `${t.name} (${t.id})`, teamId: t.id, name: t.name, bison: bisonForTeam(ctx.cfg, keyName, t.id) }));
  } else {
    if (!await bisonKeyFor(ctx.cfg, workspace, Number(ctx.job.input.workspaceId) || undefined)) throw new PermanentError(`no EmailBison key on the server for workspace "${workspace}"`);
    targets = [{ label: workspace, teamId: Number(ctx.job.input.workspaceId) || undefined, name: workspace, bison: bisonFor(ctx.cfg, workspace, Number(ctx.job.input.workspaceId) || undefined) }];
  }

  let checked = 0;
  const paused: Row[] = [], watch: Row[] = [], skippedPause: Row[] = [], pausedHigh: Row[] = [], failed: string[] = [];
  const allRows: any[] = [];
  // Which workspaces' lists showed each campaign. EmailBison keeps one current workspace per key and other
  // tools (n8n, Airtable) switch the same key, so a list can come back from another workspace without any error
  // (live 2026-11-30/12-01: campaign 607 of Twenty West Media (Internal) was filed under LuckyDiem 34, then Fivenson 16).
  const seenIn = new Map<number, number[]>();
  for (const t of targets) {
    try {
      const r = await checkWorkspace(ctx, t.bison, t.label, skip, t.teamId);
      if (t.teamId) for (const c of r.all) { const id = Number(c.id); const l = seenIn.get(id) ?? []; if (!l.includes(t.teamId)) l.push(t.teamId); seenIn.set(id, l); }
      checked += r.checked; pausedHigh.push(...r.pausedHigh); paused.push(...r.paused); watch.push(...r.watch); skippedPause.push(...r.skippedPause); allRows.push(...r.all);
    } catch (e) {
      // One workspace that cannot be read must not stop the others (a pause that did not hold still goes to review).
      // A single named workspace (or a webhook's one workspace) fails the job so it is retried; a sweep of all goes on.
      if (e instanceof NeedsReviewError || workspace !== 'all' || Number(ctx.job.input.onlyTeamId) > 0) throw e;
      failed.push(`${t.label}: ${String((e as Error).message ?? e).slice(0, 120)}`);
    }
  }

  // The bounce agent (Atlas): investigate each paused or over-4% campaign once every 3 days and post the cause + fix to Slack.
  // The 3-day key rolls over at 00:00 UTC, so a campaign still over 4% is looked at again then; the investigation itself
  // keeps it to one card per campaign part (bounceAgent.ts bounceCardVerdict, 2026-11-30).
  let investigating = 0;
  const window = Math.floor(Date.now() / (3 * 86_400_000));
  const justPaused = new Set(paused.map((r) => r.id));
  // Only campaigns this check pauses or flags (sending, over 4%). Old paused campaigns are not swept up:
  // on 2026-11-25 that sent 47 long-finished campaigns from 35 workspaces to Slack at once.
  void justPaused; void pausedHigh;
  const toInvestigate = [...paused.map((r) => ({ r, key: String(window) })), ...skippedPause.map((r) => ({ r, key: String(window) }))];
  const sent = new Set<number>(), unsure: string[] = [];
  for (const { r: r0, key } of toInvestigate) {
    if (!r0.teamId || sent.has(r0.id)) continue;
    // Confirm the campaign's workspace before sending it to the bounce agent: a fresh list (own key) of each
    // workspace that showed it (ours first). First one whose own list has it wins; none = left out, said in the report.
    const candidates = [r0.teamId, ...(seenIn.get(r0.id) ?? []).filter((x) => x !== r0.teamId)];
    let home: number | undefined;
    for (const teamId of candidates) {
      const t = targets.find((x) => x.teamId === teamId);
      if (!t) continue;
      try { await t.bison.confirmCampaignHere(r0.id); home = teamId; break; } catch { /* not here (or the key moved again): try the next */ }
    }
    if (!home) { unsure.push(`${r0.name} (${r0.id})`); continue; }
    sent.add(r0.id);
    const r = home === r0.teamId ? r0 : { ...r0, teamId: home, workspace: targets.find((x) => x.teamId === home)?.label };
    const def = STAGES['bounce.investigate'];
    // Plain on the card (2026-11-30): paused only when this check really paused it (live); else why it is still sending.
    const wasPaused = !r.note && !ctx.dryRun;
    const pauseWhy = wasPaused ? '' : r.note ? 'Skip Bounce Pause is ticked on it' : 'the bounce check is report-only here (bounce.check is not in LIVE_STAGES, so the engine does not pause)';
    const input = { teamId: r.teamId, campaignId: r.id, name: r.name, workspaceName: targets.find((t) => t.teamId === r.teamId)?.name ?? '', bounce: r.bounce, progress: r.progress, contacted: r.contacted, bounced: r.bounced, paused: wasPaused, pauseWhy };
    const q = await enqueue(ctx.db, {
      kind: 'bounce.investigate', recordId: `bounce-investigate:${r.id}`, requestId: `bounce-investigate:${r.teamId}:${r.id}:${key}`,
      input, dryRun: ctx.cfg.dryRun && !ctx.cfg.liveStages.includes('bounce.investigate'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs,
    });
    if (q.status === 'queued') investigating++;
    // HQ: the bounce investigation is Riley's task until it is fixed or waits on Alex (live runs only).
    if (q.status === 'queued' && !q.job.dry_run) await bounceTaskQueued(ctx.db, input, `bounce-investigate:${r.id}`);
  }

  // Fresh numbers into Airtable Campaigns (all campaigns, paused too). A failed write never stops the check.
  let stats = { updated: 0, matched: 0 }, statsError = '';
  if (ctx.cfg.airtableApiKey && allRows.length) {
    try {
      const at = createAirtableClient({ apiKey: ctx.cfg.airtableApiKey, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl });
      stats = await syncCampaignStats(at, allRows);
    } catch (e) { statsError = String((e as Error).message ?? e).slice(0, 200); }
  }

  if (paused.length || watch.length || failed.length) {
    const fmt = (r: Row) => `• ${r.name} (${r.id})${targets.length > 1 ? ` [${r.workspace}]` : ''}: bounce ${r.bounce}% at ${r.progress}% progress${r.note ? ` (${r.note})` : ''}`;
    const lines = [
      paused.length ? `${ctx.dryRun ? ':warning: STILL SENDING, would pause (report-only: bounce.check is not in LIVE_STAGES)' : ':octagonal_sign: Paused'} for bounce over 4%:\n${paused.map(fmt).join('\n')}` : '',
      watch.length ? `:eyes: Watch, bounce over 2.5%:\n${watch.map(fmt).join('\n')}` : '',
      failed.length ? `:grey_question: Could not check:\n${failed.map((f) => `• ${f}`).join('\n')}` : '',
    ].filter(Boolean);
    const head = `Bounce check, ${workspace === 'all' ? `${targets.length} workspaces` : `workspace ${workspace}`}`;
    // Urgent: a campaign paused for bounces (Slack only while the engine alerts are on: SLACK_ALERTS / SLACK_OFF, off by
    // default since 2026-11-30: HQ pushes it). Watch lists only while SLACK_REPORTS=on too.
    const urgent = paused.length > 0 && !ctx.dryRun;
    if (paused.length) await saveReport(ctx.db, { agent: 'Atlas', kind: 'bounce_check', title: `${head}: ${paused.length} ${ctx.dryRun ? 'would be paused' : 'paused'}`, body: lines.join('\n'), urgent, dryRun: ctx.dryRun, jobId: ctx.job.id, dedupeKey: `bounce:${ctx.job.id}` });
    if (urgent || failed.length || slackReports(ctx.cfg)) await alert(alertUrl(ctx.cfg), `${head}:\n${lines.join('\n')}`);
  }
  return {
    dryRun: ctx.dryRun, workspace, workspaces: targets.length, noKeySkipped, checked,
    paused: ctx.dryRun ? [] : paused, wouldPause: ctx.dryRun ? paused : [], watch, skippedPause, failed, statsUpdated: stats.updated, statsMatched: stats.matched, statsError,
    message: `${checked} active campaigns checked${targets.length > 1 ? ` in ${targets.length} workspaces` : ''}: ${paused.length} ${ctx.dryRun ? 'would be paused' : 'paused'}, ${watch.length} to watch${skippedPause.length ? ` (${skippedPause.length} not paused: Skip Bounce Pause ticked)` : ''}${failed.length ? `; ${failed.length} workspace(s) could not be checked` : ''}${stats.updated ? `; Airtable numbers updated on ${stats.updated} campaigns` : ''}${statsError ? `; Airtable numbers not written: ${statsError}` : ''}${investigating ? `; ${investigating} sent to the bounce agent` : ''}${unsure.length ? `; workspace not confirmed, not sent to the bounce agent: ${unsure.join(', ')}` : ''}${noKeySkipped ? `; ${skippedNoKeyLine(noKeySkipped)}` : ''}`,
  };
};
