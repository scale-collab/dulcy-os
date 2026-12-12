import type { JobContext } from '../context.js';
import { verifyStage } from './verify.js';
import { campaignBuildStage } from './campaignBuild.js';
import { campaignTopupStage } from './campaignTopup.js';
import { bounceCheckStage } from './bounceCheck.js';
import { campaignLaunchStage, campaignPauseStage, campaignPruneStage, campaignSendersStage } from './campaignControl.js';
import { inboxOffCampaignsStage } from './offCampaigns.js';
import { companySampleStage } from './companySample.js';
import { companyExpandStage } from './companyExpand.js';
import { companyRefitStage } from './companyRefit.js';
import { contactsFindStage } from './contactsFind.js';
import { filterGenerateStage } from './filterGenerate.js';
import { deepReviewStage } from './deepReview.js';
import { deepContactsStage } from './deepContacts.js';
import { automatedQaStage } from './automatedQa.js';
import { enrichPromptStage, enrichRunStage } from './enrichment.js';
import { restartStage, restartContactsStage, skipEnrichStage } from './listControl.js';
import { sendReplyStage } from './decisionAct.js';
import { seanDraftStage } from '../agents/sean.js';
import { seanFollowupStage } from '../agents/followups.js';
import { bounceInvestigateStage, bounceFixStage } from './bounceAgent.js';
import { accountHealthStage, approvePurchaseStage } from './accountHealth.js';
import { adaBriefStage } from '../agents/ada.js';
import { ledgerReportStage, ledgerCheckStage } from '../agents/ledger.js';
import { ledgerPrepStage } from '../agents/ledgerPrep.js';
import { atlasHealthStage } from '../agents/atlas.js';
// Loaded on use: campaignPlan imports the Lead List bridge, which imports this file (import loop).
const plan = () => import('../agents/campaignPlan.js');
import { coleReviewStage } from '../agents/cole.js';
import { siennaIdeasStage, siennaPrepStage } from '../agents/sienna.js';
import { replySendStage } from '../agents/replies.js';

/** A stage = one Airtable action. It returns a small result for the Airtable record. */
export type Stage = (ctx: JobContext) => Promise<Record<string, unknown>>;

export interface StageDef {
  run: Stage;
  /** Whole-job time limit. */
  deadlineMs: number;
  /**
   * A sweep that only reads the current state (campaign.pipeline, atlas.tasks, ledger.check): if it waited in the
   * queue past its time limit (long Claude jobs ahead of it), it still runs, with its time limit counted from its
   * start, instead of failing unrun (Riley 2026-12-03: jobs 11638, 11641, 11643).
   */
  lateStartOk?: boolean;
  maxAttempts: number;
  description: string;
}

/**
 * Skeleton test stage: proves checkpoints, paid receipts, caps and dry-run end to end.
 * Real stages (verify, campaign build, top-up, ...) are added one at a time (PLAN step 2+).
 */
const selfTest: Stage = async (ctx) => {
  const a = await ctx.step('load-input', async () => ({ rows: Number(ctx.job.input.rows ?? 10) }));
  const charged = await ctx.step('paid-call', () =>
    ctx.paid({
      callKey: 'only',
      provider: 'selftest',
      units: a.rows,
      run: async () => ({ ok: true, rows: a.rows }),
      dryRunResult: () => ({ ok: true, rows: a.rows, dryRun: true }),
    }),
  );
  const done = await ctx.step('summarize', async () => ({ processed: charged.rows }));
  return { ...done, dryRun: ctx.dryRun };
};

export const STAGES: Record<string, StageDef> = {
  // Batch 3 (HQ inbox limits + the new-client ramp). Loaded on use: the module reads STAGES itself.
  'inbox.limits': { run: async (ctx) => (await import('../hq/inboxLimits.js')).inboxLimitsStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 3, description: 'HQ: set the cold daily limit and/or warm-up limit of the chosen inboxes in EmailBison (owner-approved in HQ; receipts first, never twice), mirror them on Email Accounts, log it.' },
  'atlas.ramp': { run: async (ctx) => (await import('../hq/inboxLimits.js')).atlasRampStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 1, description: 'Atlas: daily new-client inbox ramp check (5/10 → 10/20 → 15/30 by weeks of sending). Proposes each step as a task waiting for Alex; never applies.' },
  // Alex 2026-12-06: Echo reviews every reply of a client at once, then queues a whole bucket. Loaded on use (HQ module).
  'echo.review_all': { run: async (ctx) => (await import('../hq/replyReview.js')).reviewAllStage(ctx), deadlineMs: 2 * 60 * 60_000, maxAttempts: 3, description: 'Echo: read every reply thread of one client (one per prospect, at most 1,000), sort each into a bucket (rules first, then one light-model read each), save the totals as an HQ report and message the person who asked. Read only: sends nothing, changes no Emails row. Dry run (rule buckets only, no AI) unless echo.review_all is in LIVE_STAGES.' },
  'echo.queue_bucket': { run: async (ctx) => (await import('../hq/replyReview.js')).queueBucketStage(ctx), deadlineMs: 2 * 60 * 60_000, maxAttempts: 2, description: 'Echo: queue drafts for every thread of one bucket of a reply review, 100 at a time (the queue_drafts rules). Drafts wait in the Inbox for a person\'s Send; nothing is sent. Dry run (report only) unless echo.queue_bucket is in LIVE_STAGES.' },
  'calendar.book': { run: async (ctx) => (await import('../agents/booking.js')).calendarBookStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 3, description: 'Echo: book the time the prospect agreed on the thread\'s own client calendar (live free/busy re-check, never twice), record it like any booked meeting, close the follow-ups, then queue the confirmation reply. Taken or failed = nothing sent.' },
  // Alex 2026-11-28: "we don't lose any conversations". Loaded on use (it starts Echo through the trigger, which imports this file).
  'inbox.bounce_write': { run: async (ctx) => (await import('../agents/bounceWrite.js')).bounceWriteStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 3, description: 'Echo: one EmailBison bounce into the Emails table (Lead Status Bounced, Bounce Code and Type from the notice), the engine copy of n8n\'s Bounce Data Tracker. Only with ENGINE_BOUNCE_WRITES=on; dry run (says what it would write) unless inbox.bounce_write is in LIVE_STAGES.' },
  'inbox.manual_sent_write': { run: async (ctx) => (await import('../agents/manualSentWrite.js')).manualSentWriteStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Echo: one EmailBison manual send into the Emails table and its history event (Reply Agent Events), the engine copy of n8n\'s Manual Emails Sent and DulcyCanonicalHistoryAdmissionV2. Only with ENGINE_MANUAL_SENT_WRITES=on; dry run (reads only, says what it would write) unless inbox.manual_sent_write is in LIVE_STAGES.' },
  'inbox.untracked_write': { run: async (ctx) => (await import('../agents/untrackedWrite.js')).untrackedWriteStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Echo: one EmailBison untracked reply into the Emails table the way n8n\'s Bison Untracked Replies does (active client only, never twice, n8n\'s two classifiers; Interested: #bison-replies, EmailBison mark-as-interested, the client\'s Slack if wanted). Only with ENGINE_UNTRACKED_WRITES=on; dry run (no AI call, nothing written or posted) unless inbox.untracked_write is in LIVE_STAGES.' },
  'inbox.reconcile': { run: async (ctx) => (await import('../agents/reconcile.js')).reconcileStage(ctx), deadlineMs: 30 * 60_000, maxAttempts: 2, description: 'Echo: check every recent EmailBison reply (7 days, all workspaces or the one a webhook named) has its Airtable Emails row; create the missing ones the way the n8n intake does, add a newest reply a row missed, list replies whose client or campaign is unknown. Writes only our own Emails table; dry run (report only) unless inbox.reconcile is in LIVE_STAGES.' },
  // Alex 2026-11-28: "Atlas can do this when we start a new client". Loaded on use (they read HQ modules).
  'atlas.replier_draft': { run: async (ctx) => (await import('../agents/replierSetup.js')).replierDraftStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Atlas: draft a new client\'s AI reply settings (client file + onboarding answers + the default template; safe defaults: Approval Required, every type reviewed) and post one Decision card. Writes no settings.' },
  'atlas.replier_apply': { run: async (ctx) => (await import('../agents/replierSetup.js')).replierApplyStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'AI reply settings ✅: write the approved settings to the client\'s Reply Agent settings row (a field changed since the draft is kept). Never switches on automatic sending. Dry run unless atlas.replier_apply is in LIVE_STAGES.' },
  // Alex 2026-11-29: Atlas runs new-client onboarding (Phase 1). Loaded on use (they read HQ modules).
  'atlas.onboard_prepare': { run: async (ctx) => (await import('../agents/onboarding.js')).onboardPrepareStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Atlas: new-client onboarding. One checklist per client read from the real sources (signed, paid, form, call, package, quote, purchase, inboxes, warm-up end, AI reply card, first plan); a duplicate client = Riley issue; when payment + form are in: one random mailbox password on the Onboarding record, a Draft purchase request through HQ Buy + the free quote; ONE "Onboard <client>" card. Buys nothing. Dry run (checklist only) unless in LIVE_STAGES.' },
  'atlas.onboard_approve': { run: async (ctx) => (await import('../agents/onboarding.js')).onboardApproveStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Onboard card ✅: tick Approve Purchase for exactly the quote on the card (same as HQ Approve; the request and total must match, quote under 24 h). n8n then buys. Dry run unless atlas.onboard_approve is in LIVE_STAGES.' },
  // lateStartOk (Riley 2026-12-04, jobs 14433/14434): an approved send that only waited in the queue still goes out; the
  // stage re-reads the row and the EmailBison thread first (already sent, newer messages, prospect wrote again = no send).
  'reply.send': { run: replySendStage, deadlineMs: 10 * 60_000, lateStartOk: true, maxAttempts: 3, description: 'Send one approved reply from its Airtable row (every workspace, client CC/BCC), then update the row, Reply Learning and Slack. Never sends twice.' },
  'ada.brief': { run: adaBriefStage, deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Ada: weekday morning brief in Slack (waiting on Alex, overnight replies and meetings, campaign and account health, agent activity, top 3). Fridays add the weekly scorecard. Read only.' },
  'ledger.report': { run: ledgerReportStage, deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Ledger: Saturday money report from Xero (buckets vs 40/30/15/10/5, spend vs the OPEX cap, late invoices, bills due, books health, next payout). Read only.' },
  'ledger.check': { run: ledgerCheckStage, deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 2, description: 'Ledger: answer purchase or invoice questions in the check channel with yes / yes-but / no and the OPEX room. Read only; never pays.' },
  'ledger.prep': { run: ledgerPrepStage, deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Ledger: prepare Xero reconciliation from Mercury (bucket transfers, processor payouts, invoice payments, spend coded like before); asks in Slack about the rest. Never deletes or moves money.' },
  'atlas.health': { run: atlasHealthStage, deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Atlas: Monday client health in Slack (retainer, months, LTV, interested and booked vs KPI, interested → meeting rate, campaign health, 🟢/🟡/🔴 with reasons). Read only.' },
  'atlas.plan': { run: async (ctx) => (await plan()).atlasPlanStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Atlas: plan a client\'s next campaign (move from the SOP, thesis, 2 angles), create the Lead List + Campaign records, press Generate Filters. Nothing sent.' },
  'campaign.pipeline': { run: async (ctx) => (await plan()).campaignPipelineStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 1, description: 'Campaign creation: start plans (campaign past 60%, new client), Check TAM (free count) after the filters, then press Run Company Sample, post approval 1 after the sample.' },
  // Alex 2026-11-28: TAM after the filters, before the 100 companies. Loaded on use (it imports the bridge, which imports this file).
  // Alex 2026-12-02: requirements are filters; the rest are checked per company before contacts. Loaded on use.
  'leadlist.requirements': { run: async (ctx) => (await import('./requirementsCheck.js')).requirementsCheckStage(ctx), deadlineMs: 8 * 60 * 60_000, maxAttempts: 5, description: 'Requirements check: the plan\'s requirements per usable company (DiscoLike vendor data for a technology, DiscoGen for one DiscoLike cannot filter, e.g. 1,000+ reviews); hard fails cut, soft signals preferred (Tier 1) and cut only when the list stays at its goal; unknown kept and marked; company counts updated. Pipeline: before contacts. requirements-recheck: on a built list (Final tabs → "Removed (requirements)"). Each company checked once (prepaid credits). Dry run unless in LIVE_STAGES.' },
  // lateStartOk (Riley 2026-12-04, job 13605): a free count that writes only TAM Check; running late changes nothing else.
  'leadlist.tam': { run: async (ctx) => (await import('./tamCheck.js')).tamCheckStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 3, description: 'Check TAM: DiscoLike\'s free count of the list\'s saved filters, written to TAM Check JSON in the Check TAM button\'s shape, with a note when it is small for the size goal. Free; never blocks (a failed count is written as an error and the pipeline goes on to the sample).' },
  // More than one list source (Alex 2026-12-11): a plan whose list is past replies already in EmailBison. Loaded on use.
  'leadlist.import_source': { run: async (ctx) => (await import('./importSource.js')).importSourceStage(ctx), deadlineMs: 20 * 60_000, maxAttempts: 2, description: 'Import a campaign plan\'s list from another source than DiscoLike (past_replies: leads already in the client\'s EmailBison workspaces, read from the Emails table). Same exclusions (do not contact, unsubscribed, bounced, the client\'s Do Not Contact domains, booked / closed, client handling, people in another list of the client in progress, a reply newer than the quiet days), saved as Tier 1 contacts in the engine sheet\'s Contacts tab, then Verify and Finalize as usual. Never falls back to DiscoLike. Free (Airtable reads, Google Sheets). Dry run unless leadlist.import_source is in LIVE_STAGES.' },
  // List only (Alex 2026-12-02): ✅ on a "Start List Only" card from Ada's / Atlas's chat (hq/chatPlan.ts). Loaded on use.
  'campaign.list_only_start': { run: async (ctx) => (await import('../hq/chatPlan.js')).listOnlyStartStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 1, description: 'Start List Only card ✅: makes the list-only plan (Atlas plans the audience, Scout pulls up to the cap, contacts, MillionVerifier, then, when the card asked, business numbers (DiscoGen) and / or mobile numbers (LeadMagic), and it stops at list_ready; Ada messages Alex the counts). No copy, no campaign, nothing sent. Dry run unless campaign.list_only_start is in LIVE_STAGES.' },
  'campaign.plan_approved': { run: async (ctx) => (await plan()).planApprovedStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 2, description: 'Approval 1 ✅: approve the company sample, press Expand Companies, start the copy.' },
  'campaign.ladder_approved': { run: async (ctx) => (await plan()).ladderApprovedStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 2, description: 'List size ✅ (SOP ladder, a test campaign past 4,000 companies): press Expand Companies to the asked rung; only new companies are searched and paid for.' },
  'campaign.contacts_approved': { run: async (ctx) => (await plan()).contactsApprovedStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 2, description: 'Low contact sample ✅: approve it and find all contacts.' },
  'campaign.copy_approved': { run: async (ctx) => (await plan()).copyApprovedStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 2, description: 'Approval 2 ✅: a client = the client portal (Client Review, 48 business hours); Dulcy\'s own = no client review, straight to spintax (Alex 2026-11-29); Dulcy Free Campaigns = Atlas drafts the email to the prospect and posts it for Alex\'s OK. Sends nothing.' },
  'campaign.free_email_approved': { run: async (ctx) => (await import('../agents/freeCampaign.js')).freeEmailApprovedStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Free campaign email ✅: sends the card\'s email from Alex\'s Gmail (hq/sendAlexEmail.ts: a reply in his latest thread with the prospect when there is one, else a new email; his signature added; never twice: the plan\'s record and his sent mail are checked first), records it sent and the plan waits for the prospect\'s answer (no auto-approve). Gmail not connected or a send error = fails, nothing marked sent. Dry run unless in LIVE_STAGES.' },
  'atlas.tasks': { run: async (ctx) => (await import('../hq/generators.js')).atlasTasksStage(ctx), deadlineMs: 5 * 60_000, lateStartOk: true, maxAttempts: 1, description: 'Atlas to-do list (HQ): a running campaign past 60% gets "Plan next campaign for <client>", due in 3 days, unless a plan exists. Writes only the HQ to-do table.' },
  // Alex 2026-11-28: "marked Won in Close, then it feeds back to Airtable". Loaded on use (it imports HQ Sales).
  'sales.won_sync': { run: async (ctx) => (await import('../hq/wonSync.js')).wonSyncStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Cole: Close → Airtable Won sync. Won opportunities in Close → their Sales Data row (contact email, else company; ambiguous = skipped) gets Stage Won, Deal Closed?, Deal Closed Date (and Offer Amount if empty), so the Sales Goals rollups count it. First (Alex 2026-11-29: signed contract = Won everywhere): each signed contract (HQ contract status) gets its Close opportunity set to Won (status only; never guessed) and its Sales Data row the Won fields, in one step (hq/signedWon.ts). Dry run unless sales.won_sync is in LIVE_STAGES. Never sends.' },
  // HQ round 9 (Alex 2026-11-29): 3-4 years of sales history from Close, read in bounded, paced pages. Reads Close only; writes HQ's own tables.
  'sales.history': { run: async (ctx) => (await import('../hq/salesHistory.js')).salesHistoryStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Cole: read Dulcy\'s sales history from Close (opportunities and their status changes, the last 4 years) into HQ, 100 a page, paced, at most 40 pages a run; the engine starts it by itself while it has never finished and queues the next run until done (scheduler salesHistoryTick). Read only: nothing is changed in Close or sent.' },
  'riley.collect': { run: async (ctx) => (await import('../agents/riley.js')).rileyCollectStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 1, description: 'Riley: log failed, stuck and needs-review engine jobs (and n8n errors) to System Issues. Changes nothing.' },
  // Alex 2026-11-29: Apify scrapers off for now; the n8n workflows the engine already replaces off too. One card each.
  'riley.n8n_switch_off': { run: async (ctx) => (await import('../agents/rileyN8nOff.js')).n8nSwitchOffStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Riley ✅ "Switch Off n8n Workflows": deactivates the card\'s list of n8n workflows (the duplicates the engine replaces, or the 35 Apify scrapers) one by one through the n8n API, never deletes; reports which were switched off, already off or failed. Dry run (reads only) until in LIVE_STAGES.' },
  'cole.contract_action': { run: async (ctx) => (await import('../hq/contractActions.js')).contractActionStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Contract card ✅ (Alex 2026-12-03): Alex approved "Resend Contract", "Void Contract" or "Change and Resend Contract". Re-reads the contract (status changed or an action waiting = nothing done), then writes exactly what the card said: Action "Resend invitation" / "Issue invitation" / "Void" (+ Review "Approved to send"), or for an expired or changed contract: Void the old one, a new Contracts row (Create draft) and the cole.contract_issue job. Never Status, Contract ID or PDF. Dry run unless in LIVE_STAGES.' },
  'cole.contract_issue': { run: async (ctx) => (await import('../hq/contractActions.js')).contractIssueStage(ctx), deadlineMs: 6 * 3_600_000, maxAttempts: 3, description: 'After a resend-as-new or change card: waits until the old contract is voided (or can no longer be signed) and Dulcy Sign has prepared the new draft, then sets Action "Issue invitation" on the new row. Old one signed meanwhile, void or preparation failed = nothing sent. Dry run unless in LIVE_STAGES.' },
  'sienna.story_week_approve': { run: async (ctx) => (await import('../hq/storyWeek.js')).storyWeekApproveStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 1, description: 'Weekly stories card ✅ (Alex 2026-12-11): approves every story sequence of the week at once (all ready, else nothing); Sienna then posts each frame at its time. Runs when CONTENT_ENGINE=on.' },
  'agent.run_change': { run: async (ctx) => (await import('../agents/runChange.js')).runChangeStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 1, description: 'Run Change ✅ (Alex 2026-12-02): runs the exact steps an agent put on the card (Airtable create / update / delete, any EmailBison write in one workspace with its own key, start an engine job), in order, stopping at the first failure. One attempt: an unclear write is never repeated.' },
  'riley.make_apply': { run: async (ctx) => (await import('../agents/rileyMake.js')).makeApplyStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Riley ✅ "Apply Make Change" (Alex 2026-12-11): reads the Make scenario again, refuses if an old value changed ("it changed"), saves the full previous blueprint (riley_make_rollbacks), makes the minimal edit and saves it (PATCH /scenarios/{id}), or switches the scenario on / off. Never deletes; never touches connections, keys or webhooks. Undo: riley-make-rollback <id> --yes. Dry run (reads and checks only) until in LIVE_STAGES.' },
  'riley.apply': { run: async (ctx) => (await import('../agents/riley.js')).rileyApplyStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Riley fix ✅: re-run the failed engine job (Retry), apply an exact n8nPatch through the n8n API (live with riley.n8n_apply in LIVE_STAGES; full rollback saved), or mark the fix Approved for the Riley session to make live.' },
  'scribe.copy': { run: async (ctx) => (await import('../agents/scribe.js')).scribeCopyStage(ctx), deadlineMs: 20 * 60_000, maxAttempts: 2, description: 'Scribe: write the campaign copy (draft + Alex-style review), into the Campaign (Review) and sequence fields. Nothing sent.' },
  'cole.noshow': { run: async (ctx) => (await import('../hq/noShowWatch.js')).coleNoShowStage(ctx), deadlineMs: 5 * 60_000, maxAttempts: 2, description: 'Cole No-show card ✅ ("Start No Show Sequence"): the Close opportunity of that lead → its pipeline\'s No Show status, and the contact → Close sequence seq_4mQuPNZFYoTR9otsBtTWy9 (sender CLOSE_NOSHOW_SENDER_*, else the sequence\'s newest enrollment). Once per Sales Data row (cole_noshows receipt; each write checked first). Dry run (reads only) until cole.noshow is in LIVE_STAGES.' },
  // Alex 2026-12-01: Ledger bills pay-per-qualified-call clients (replaces the unfinished n8n DulcyPPCInvoice01).
  'ledger.ppc_bill': { run: async (ctx) => (await import('../agents/ppcBilling.js')).ppcBillStage(ctx), deadlineMs: 20 * 60_000, maxAttempts: 1, description: 'Ledger: one pay-per-qualified-call client\'s billing period (only clients whose current agreement is Pay Per Qualified Call): each booked meeting once ever, no-shows never, "unqualified" with a recording → Cole decides. Makes a Xero DRAFT + a hidden Client Invoices row + ONE card. Only with PPC_BILLING=on; sends nothing.' },
  'ledger.ppc_send': { run: async (ctx) => (await import('../agents/ppcBilling.js')).ppcSendStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 1, description: 'Pay-per-call card ✅ ("Send PPC Invoice" / "Mark PPC Invoice Paid"): approve the Xero invoice and email it from Alex\'s Gmail (Wise / bank), or record the Commas payment Alex took and send it, or approve it for the Ramp upload. Claimed once, never retried by itself. Dry run until ledger.ppc_send is in LIVE_STAGES.' },
  'cole.review': { run: coleReviewStage, deadlineMs: 30 * 60_000, maxAttempts: 2, description: 'Cole: review new Fathom sales calls (pacing, stages, objections vs Closers.io, 3 fixes with better lines) + a follow-up email draft in Slack. Draft only.' },
  'sienna.ideas': { run: siennaIdeasStage, deadlineMs: 20 * 60_000, maxAttempts: 2, description: 'Sienna: Friday-morning web research for the next video ideas with real demand → Content Center (Status Review). Nothing posted.' },
  // Content Center in the engine (Alex 2026-12-07, hq/contentJobs.ts): replaces the n8n Frame.io Sync and OpusClip Submit and Refresh
  // workflows once CONTENT_ENGINE=on. Started by HQ's buttons (live: the press is the approval) and the 10-minute clip check.
  'content.frame_sync': { run: async (ctx) => (await import('../hq/contentJobs.js')).contentFrameSyncStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 3, description: 'Content: Sync Frame.io for one video (record id = the video): make the channel / video / Raw / Final folders when missing, find the recording and the finished video, write the folder links, the final video, the next step and the stage (forward only). Never deletes.' },
  'content.opus_submit': { run: async (ctx) => (await import('../hq/contentJobs.js')).contentOpusSubmitStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Content: send one video to OpusClip (input.pass long = the full-video edit at 16:9, no captions, filler removed; short = short clips from the finished video). A public Frame.io share link of the source file, one OpusClip project per video pass and file (prepaid credits; never paid twice), the project id on the video. Nothing posted.' },
  'content.opus_refresh': { run: async (ctx) => (await import('../hq/contentJobs.js')).contentOpusRefreshStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 3, description: 'Content: pull one video\'s finished short clips from OpusClip into Content Clips (score at least the video\'s Minimum Clip Score, up to its Requested Clip Count, status Needs Review). Imports once; nothing posted.' },
  'content.thumbnail': { run: async (ctx) => (await import('../hq/contentThumb.js')).contentThumbnailStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Content: make one video\'s YouTube thumbnail (input.mode new, or revise with input.requestId = Alex\'s change request): OpenAI image (1536x864 PNG) from the title, the portrait library and the style references in Frame.io, uploaded to the Final folder, status Needs Review. One paid image per press; a failure sets Thumbnail Status Failed. Nothing published.' },
  'content.youtube_details': { run: async (ctx) => (await import('../hq/contentThumb.js')).contentYoutubeDetailsStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Content: write one video\'s YouTube title and channel description (OpenAI with web search; the channel template when no OpenAI key). Nothing uploaded.' },
  'content.distribution': { run: async (ctx) => (await import('../hq/contentPosts.js')).contentDistributionStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Content: write one video\'s post drafts (record id = the video) for its Distribution Channels from its approved clips and transcript (OpenAI, one paid call per press), as Content Distribution rows with Needs Review / Draft; never duplicated (Deduplication Key). Nothing posted or scheduled.' },
  'content.story': { run: async (ctx) => (await import('../hq/contentStoryJob.js')).contentStoryStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 2, description: 'Content: write one Instagram Story sequence (record id = the Content Story Sequences row, input.video = the video): OpenAI plans the frames (one paid call per press), each frame gets an approved Frame.io photo not used that Monday-Sunday week, frames are created as Draft and the sequence goes to Needs Review; a failure sets it Failed with the reason. Nothing posted.' },
  'content.story_layout': { run: async (ctx) => (await import('../hq/contentStoryJob.js')).storyLayoutStage(ctx), deadlineMs: 10 * 60_000, maxAttempts: 2, description: 'Content: place the words again on every frame of one story sequence (Alex 2026-12-11: around the picture, never over faces, a different spot slide to slide). Same words and photos; a photo checked before faces were looked at is checked once more (one small OpenAI call per photo). Nothing posted.' },
  'content.schedule': { run: async (ctx) => (await import('../hq/contentPosts.js')).contentScheduleStage(ctx), deadlineMs: 15 * 60_000, maxAttempts: 1, description: 'Content: send every approved Instagram / YouTube Shorts post that has a time to OpusClip\'s scheduler (record id opusclip). Each post is marked Publishing before it is sent, so it is never sent twice; refused while n8n\'s own scheduler is still on.' },
  'sienna.prep': { run: siennaPrepStage, deadlineMs: 30 * 60_000, maxAttempts: 2, description: 'Sienna: script, titles, hooks, thumbnail idea and Gamma outline for one video, when Alex presses Generate script in HQ (record id = the video). Nothing posted.' },
  'account.health': { run: accountHealthStage, deadlineMs: 30 * 60_000, maxAttempts: 3, description: 'Account health loop: placement under 60% → rest 7 days at 0/day; retest → restore, or queue a replacement (1 .com + 2 Google accounts) for approval.' },
  'account.approve_purchase': { run: approvePurchaseStage, deadlineMs: 5 * 60_000, maxAttempts: 3, description: 'On ✅ of a replacement: tick Approve Purchase on the Spam Remediation Queue record.' },
  'bounce.investigate': { run: bounceInvestigateStage, deadlineMs: 2 * 60 * 60_000, maxAttempts: 3, description: 'Bounce agent: read a flagged campaign\'s bounce notices and inboxes, name the cause and one fix, post it as a Slack decision. Changes nothing.' },
  'bounce.fix': { run: bounceFixStage, deadlineMs: 15 * 60_000, maxAttempts: 3, description: 'Bounce agent fix on ✅: remove the named inboxes (if any) and resume the campaign, then tick Skip Bounce Pause.' },
  'sean.followup': { run: seanFollowupStage, deadlineMs: 30 * 60_000, maxAttempts: 3, description: 'Echo: draft due follow-ups (no answer, back from out of office, check back later) and post each as a Slack decision. Sends nothing.' },
  'sean.draft': { run: seanDraftStage, deadlineMs: 30 * 60_000, maxAttempts: 3, description: 'Echo: draft answers to interested replies waiting on Dulcy and post each as a Slack decision. Sends nothing.' },
  'decision.send_reply': { run: sendReplyStage, deadlineMs: 10 * 60_000, maxAttempts: 3, description: 'Send an approved reply in an EmailBison thread (from the Decisions table). Never sends twice; stops if the prospect wrote again.' },
  // "Get phone numbers" (Alex 2026-11-30, leadlist/phones.ts). Loaded on use.
  'leadlist.phones': { run: async (ctx) => (await import('./phones.js')).phonesStage(ctx), deadlineMs: 3 * 60 * 60_000, maxAttempts: 3, description: 'Get phone numbers: LeadMagic Mobile Finder for the people in the Final tabs (only people never looked up before; receipts first, never paid twice), Phone + Phone Verified columns in the Final tabs and the contact store. Engine Message "Phones found: N of M (X%)". Dry run unless leadlist.phones is in LIVE_STAGES.' },
  'engine.selftest': { run: selfTest, deadlineMs: 5 * 60_000, maxAttempts: 3, description: 'End-to-end check of the engine itself. Spends nothing.' },
  'leadlist.verify': {
    run: verifyStage,
    // MillionVerifier can take hours on big lists; waiting checks are free and don't use attempts.
    deadlineMs: 24 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Verify a lead list with MillionVerifier (upload once, wait, download, split Good/Risky/Bad). Shadow mode: writes nothing to Airtable yet.',
  },
  'campaign.build': {
    run: campaignBuildStage,
    // Imports and attaches can take a while; waiting checks don't use attempts.
    deadlineMs: 6 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Build one EmailBison campaign (find-or-create, sequence, leads with import checks, senders). Never launches.',
  },
  'campaign.spintax': {
    // Loaded on use: it imports Scribe's copy helpers, which import the Campaign Center bridge (import loop).
    run: async (ctx) => (await import('./campaignSpintax.js')).campaignSpintaxStage(ctx),
    deadlineMs: 2 * 60 * 60_000,
    maxAttempts: 2,
    description: 'Spintax + spam QA of the client-approved copy (moved from n8n, Alex 2026-12-09): Claude adds the spintax and audits it, tough spam words are reworded (click → press, sale → order, ad → creative, purchase → order/buy), EmailGuard checks each variant (up to 6 checks with rewrites; pass at score ≤ 2, the last check at ≤ 3). Passed = Spintax Generated + the sequence fields; else Internal Review with the reason. Sends nothing.',
  },
  'campaign.topup': {
    run: campaignTopupStage,
    deadlineMs: 6 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Add a Ready lead list to a running EmailBison campaign (KPI rule, import checks, added vs skipped). Never re-uploads, never launches.',
  },
  'campaign.launch': {
    run: campaignLaunchStage,
    // Checks are reads; the launch is confirmed within a few status reads.
    deadlineMs: 30 * 60_000,
    maxAttempts: 3,
    description: 'Launch Campaign (Campaign Center): every launch check first (copy approved, lead list Ready + QA Passed, EmailBison campaign has leads, steps and connected senders, client active); any fail = nothing launched. Then resume (launches a draft) once per campaign and confirm it is live.',
  },
  'campaign.pause': {
    run: campaignPauseStage,
    deadlineMs: 30 * 60_000,
    maxAttempts: 3,
    description: 'Pause Campaign (Campaign Center): pause each running EmailBison campaign of the record right away and confirm it is paused. Never resumes.',
  },
  'campaign.prune': {
    run: campaignPruneStage,
    deadlineMs: 60 * 60_000,
    maxAttempts: 3,
    description: 'Remove Bad Fits (Campaign Center): stop the campaign\'s future emails to leads at companies its lead list now cuts (after a Refit). A live campaign is paused, cleaned and resumed. History kept; leads who replied are left alone.',
  },
  'campaign.senders': {
    run: campaignSendersStage,
    deadlineMs: 60 * 60_000,
    maxAttempts: 3,
    description: "Update Senders (Campaign Center): make each EmailBison campaign's inboxes equal the record's Email Accounts (add missing, remove extra). A live campaign is paused, changed and resumed. Inboxes not connected are warnings only.",
  },
  'inbox.off_campaigns': {
    run: inboxOffCampaignsStage,
    deadlineMs: 60 * 60_000,
    maxAttempts: 3,
    description: "Atlas (Alex 2026-12-06): take inboxes on cancelled domains off every EmailBison campaign of one workspace that still has them (a live campaign is paused, changed and resumed). A campaign that would be left with no inbox is left alone and named.",
  },
  'leadlist.sample': {
    run: companySampleStage,
    deadlineMs: 30 * 60_000,
    maxAttempts: 3,
    description: 'Company sample for a lead list: free DiscoLike count, one paid search of up to 100 companies, the AI fit check (hard facts in code + the AI on each company vs the client and thesis, 2026-12-09), sample gate. Shadow mode: writes nothing yet.',
  },
  'leadlist.expand': {
    run: companyExpandStage,
    deadlineMs: 12 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Expand an approved company sample to the target number of usable (Tier 1 + Tier 2) companies, 2,500 per batch with a rolling exclusion list; saved in the engine, written to the list sheet once per batch. Lookalikes first; when they run out below the target and the filters match more, the plain filter search continues (2026-11-30). "Exhausted" only when both are used up.',
  },
  'leadlist.tune': {
    run: async (ctx) => (await import('./filterTuneStage.js')).filterTuneStage(ctx),
    deadlineMs: 15 * 60_000,
    maxAttempts: 3,
    description: 'Auto-tune a list\'s saved filters for volume vs quality (leadlist-expand-more): a few variants, free counts, up to 3 small company samples with receipts; writes the winning variant as the list\'s filters (the Generate Filters fields only). Dry run: nothing counted, sampled or written.',
  },
  'leadlist.refit': {
    run: companyRefitStage,
    deadlineMs: 90 * 60_000,
    maxAttempts: 3,
    description: 'Re-check every saved company of a list with the AI fit check (no DiscoLike search; answers already kept for this client + thesis are reused, only unchecked companies are asked); the sheet is rewritten in place. Dry run: no AI calls, shows how many would be asked.',
  },
  'leadlist.enrichprompt': {
    run: enrichPromptStage,
    deadlineMs: 20 * 60_000,
    maxAttempts: 3,
    description: 'Prepare Enrichment Prompt: the old n8n 04 builder run unchanged (one AI call turns Custom Variables Requested into a structured DiscoGen prompt, saved back for review).',
  },
  'leadlist.enrich': {
    run: enrichRunStage,
    deadlineMs: 8 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Run Enrichment: the old n8n 05 (live copy) run unchanged: one DiscoGen task for the rows missing a requested value, empty cells filled only, Final tabs rewritten after a stale-data check.',
  },
  'leadlist.deepreview': {
    run: deepReviewStage,
    deadlineMs: 8 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Deep review companies (DiscoGen, optional, paid): the old n8n company review run unchanged on the usable companies, for lists with Use DiscoGen Deep Review ticked. Fail cuts the company; each company is reviewed once; AI Company Review tab.',
  },
  'leadlist.deepcontacts': {
    run: deepContactsStage,
    deadlineMs: 8 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Deep review contacts (DiscoGen persona review, optional, paid): the old n8n contact review run unchanged on the usable contacts, for lists with Use DiscoGen Deep Review ticked. Only a clear yes stays; cut contacts leave the Contacts tab; each contact is reviewed once.',
  },
  'leadlist.qa': {
    run: automatedQaStage,
    deadlineMs: 20 * 60_000,
    maxAttempts: 3,
    description: 'Run Automated QA: the old n8n 06 QA code run unchanged on Final Direct / Final Generic against the linked campaign copy; QA Review tab; QA Status Passed/Failed (Ready on pass). No paid calls.',
  },
  'leadlist.filters': {
    run: filterGenerateStage,
    deadlineMs: 20 * 60_000,
    maxAttempts: 3,
    description: 'Generate filters: the old n8n search-plan branch run unchanged (DiscoLike ICP analysis of 20 companies, one AI keyword review, plan built in code); writes the same Airtable fields n8n did.',
  },
  'leadlist.contacts': {
    run: contactsFindStage,
    deadlineMs: 12 * 60 * 60_000,
    maxAttempts: 5,
    description: 'Find people at the Tier 1/2 companies (500 companies per DiscoLike call), contact profile from one AI call, fit in code; Contacts tab ready for Verify.',
  },
  'leadlist.restart': {
    run: restartStage,
    deadlineMs: 20 * 60_000,
    maxAttempts: 3,
    description: 'Restart Companies: back up every working row of the list (companies, contacts, reviews, profiles), clear it and the sheet tabs, and reset counts, approvals, verify and QA. Spends nothing; earlier paid results stay reusable.',
  },
  'leadlist.restartcontacts': {
    run: restartContactsStage,
    deadlineMs: 20 * 60_000,
    maxAttempts: 3,
    description: 'Restart Contacts: back up and clear only the contact rows (contacts, searched domains, persona reviews, contact profile) and the contact sheet tabs; keep companies, deep reviews and the company approval; reset contact, verify, final and QA fields; stage back to Source Imported. Spends nothing.',
  },
  'leadlist.skipenrich': {
    run: skipEnrichStage,
    deadlineMs: 5 * 60_000,
    maxAttempts: 2,
    description: 'Skip Enrichment: a verified list moves to QA (stage QA, progress 5/6). Spends nothing.',
  },
  'bounce.check': {
    run: bounceCheckStage,
    deadlineMs: 15 * 60_000,
    maxAttempts: 3,
    description: 'Check active campaigns in a workspace: pause over 4% bounce at 35%+ progress, watch over 2.5%. Report-only until switched live.',
  },
};
