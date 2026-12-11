// Agent to-do generators. Atlas:
//  - a running campaign at 60%+ sent gets "Plan next campaign for <client>", due in 3 days, unless
//    a campaign plan already exists for it (campaign_plans, the same trigger Atlas's campaign
//    creation uses). When the plan exists later, the task closes itself;
//  - every campaign plan is one task "New campaign for <client>" that moves with the plan's state
//    (in progress / waiting on Alex / done), due a week after it started (syncPlanTasks).
// Tasks waiting on a Decision follow it (syncDecisionTasks). Riley's tasks (bounce checks, account
// rests) are opened and closed by those stages themselves. Writes only HQ's own Postgres table.
import type { Db } from '../db/pool.js';
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { CP } from '../agents/campaignPlan.js';
import { agencyPerf, readInterest } from '../campaign/perfText.js';
import { val } from '../agents/emailsFields.js';
import { addDays, clientNames, nyDate } from './tasks.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { shortClient } from '../agents/ada.js';
import { CLEARED, alertTaskState, closeAgentTask, markCleared, trackClose, trackTask, upsertAgentTask, type TaskJob, type TaskStatus } from './agentTasks.js';
import { createHash } from 'node:crypto';
import { TASKS, TF } from './tasks.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
export interface CampaignRow { id: string; name: string; client: string; status: string; progress: number }
export interface PlanRef { trigger_key: string; ws_rec: string; state: string; created_at: string }
export interface NewAgentTask { agent: 'Atlas'; title: string; due: string; client: string; notes: string; sourceKey: string }
const ENDED = new Set(['rejected', 'stuck', 'copy_rejected', 'list_ready']);

/** Which "plan next campaign" tasks to create. Pure. */
export function planNextTasks(campaigns: CampaignRow[], plans: PlanRef[], names: Map<string, string>, now = new Date()): NewAgentTask[] {
  const out: NewAgentTask[] = [];
  const seen = new Set<string>();
  for (const c of campaigns) {
    if (!/active/i.test(c.status) || c.progress < 0.6 || c.progress >= 1) continue;
    if (hasPlan(c, plans, now)) continue;
    if (seen.has(c.client)) continue; // one task per client at a time
    seen.add(c.client);
    const client = names.get(c.client) || 'unknown client';
    out.push({ agent: 'Atlas', title: `Plan next campaign for ${client}`, due: addDays(nyDate(now), 3), client, notes: `${c.name} is at ${Math.round(c.progress * 100)}% sent.`, sourceKey: `plan-next:${c.id}` });
  }
  return out;
}

/** A plan exists for this campaign (its 60% trigger) or a live plan for the same client from the last 30 days. */
export function hasPlan(c: Pick<CampaignRow, 'id' | 'client'>, plans: PlanRef[], now = new Date()): boolean {
  return plans.some((p) => p.trigger_key === `next:${c.id}` || (p.ws_rec === c.client && !ENDED.has(p.state) && now.getTime() - Date.parse(p.created_at) < 30 * 86_400_000));
}

const prog = (x: unknown) => { const n = Number(val(x)); return !Number.isFinite(n) ? 0 : n > 1 ? n / 100 : n; };

export async function generateAtlasTasks(db: Db, at: Pick<AirtableClient, 'list'>, now = new Date()): Promise<{ created: string[]; closed: number; live: Set<string>; stats: CampaignStatsRow[]; names: Map<string, string> }> {
  const [rows, names, plans] = await Promise.all([
    at.list(CAMPAIGNS, `{Campaign Status}='Active'`, [CP.name, CP.client, CP.status, CP.progress, CP.sent, CP.replies, CP.interested, CP.bounced, CONTACTED, SKIP_BOUNCE_NOTE], 1000),
    clientNames(at),
    db.query(`SELECT trigger_key, ws_rec, state, created_at FROM campaign_plans WHERE NOT list_only`).then((r) => r.rows.map((x) => ({ ...x, created_at: new Date(x.created_at).toISOString() })) as PlanRef[]),
  ]);
  const campaigns: CampaignRow[] = rows.map((r) => ({ id: r.id, name: val(r.fields[CP.name]), client: val(r.fields[CP.client]), status: val(r.fields[CP.status]), progress: prog(r.fields[CP.progress]) }));
  // Close open plan-next tasks whose plan now exists.
  let closed = 0;
  const open = (await db.query(`SELECT id, source_key FROM hq_agent_tasks WHERE status<>'done' AND source_key LIKE 'plan-next:%'`)).rows;
  for (const t of open) {
    const id = String(t.source_key).slice('plan-next:'.length);
    const c = campaigns.find((x) => x.id === id);
    const ws = c?.client ?? '';
    if (plans.some((p) => p.trigger_key === `next:${id}` || (ws && p.ws_rec === ws && !ENDED.has(p.state)))) {
      await db.query(`UPDATE hq_agent_tasks SET status='done', done_at=now(), done_note='Plan started', progress_note='Plan started', updated_at=now() WHERE id=$1`, [t.id]); closed++;
    }
  }
  const created: string[] = [];
  for (const t of planNextTasks(campaigns, plans, names, now)) {
    // A client already has an open plan-next task: don't add a second one.
    const dup = (await db.query(`SELECT 1 FROM hq_agent_tasks WHERE status<>'done' AND agent='Atlas' AND title=$1`, [t.title])).rows.length;
    if (dup) continue;
    // "open" until the campaign-creation pipeline starts the plan (then it closes and plan:<id> takes over).
    const r = await db.query(`INSERT INTO hq_agent_tasks (agent, title, due_date, client, notes, source_key, progress_note) VALUES ($1,$2,$3,$4,$5,$6,$5) ON CONFLICT (source_key) DO NOTHING RETURNING id`,
      [t.agent, t.title, t.due, t.client, t.notes, t.sourceKey]);
    if (r.rows.length) created.push(t.title);
  }
  // The campaigns still running (Active, under 100% sent): a plan-next task for any other campaign is done (taskCleanup).
  const live = new Set(campaigns.filter((c) => /active/i.test(c.status) && c.progress < 1).map((c) => c.id));
  const stats: CampaignStatsRow[] = rows.map((r) => ({ id: r.id, name: val(r.fields[CP.name]), client: val(r.fields[CP.client]), status: val(r.fields[CP.status]), progress: prog(r.fields[CP.progress]), sent: numOrNull(r.fields[CP.sent]) ?? 0, contacted: numOrNull(r.fields[CONTACTED]) ?? 0, replies: numOrNull(r.fields[CP.replies]), interested: numOrNull(r.fields[CP.interested]), bounced: numOrNull(r.fields[CP.bounced]), skipBounce: r.fields[SKIP_BOUNCE_NOTE] === true }));
  return { created, closed, live, stats, names };
}

// ---------- Atlas: one task per new campaign in progress (campaign_plans) ----------
export interface PlanState { id: number; client: string; state: string; copy_state: string | null; plan_error: string | null; campaign_name: string; created_at: string; updated_at: string; launch_not_before?: string | null;
  /** A list-only plan (Alex 2026-12-02): its own short steps, ends at list_ready. */
  list_only?: boolean; list_cap?: number | null }
export interface PlanTaskView {
  status: TaskStatus; note: string; link: string | null; job: TaskJob | null; waitingUntil: string | null;
  /** The pipeline step the plan is on (PLAN_STEPS); undefined = keep the last one (stuck, copy ❌). */
  progress?: { step: number; total: number; label: string } | null;
}
/**
 * The campaign pipeline's real steps, in order (Alex 2026-11-29: the bar fills from real steps). Each
 * plan state belongs to one step. A skipped step (no enrichment needed, Dulcy's own campaign skips
 * client review) is simply passed; a new ladder rung goes back to "Expand companies", as it really does.
 */
export const PLAN_STEPS: { label: string; states: string[] }[] = [
  { label: 'Writing the plan', states: ['planning'] },
  { label: 'List filters', states: ['filters'] },
  { label: 'TAM check', states: ['tam'] },
  { label: 'First-100 sample', states: ['sample'] },
  { label: 'Approval 1', states: ['approval1'] },
  { label: 'Expanding companies', states: ['expand', 'requirements', 'approval_ladder'] },
  { label: 'Contact sample', states: ['contacts_sample', 'approval_contacts'] },
  { label: 'All contacts', states: ['contacts'] },
  { label: 'Verifying emails', states: ['verify'] },
  { label: 'Enrichment', states: ['enrich', 'enrich_prompt', 'enrich_run'] },
  { label: 'Automated QA', states: ['qa'] },
  { label: 'Approval 2', states: ['approval2', 'approval2_wait'] },
  { label: 'Client review', states: ['client_review', 'prospect_draft', 'prospect_email', 'prospect_review'] },
  { label: 'Spintax', states: ['client_approved', 'spintax'] },
  { label: 'Inboxes', states: ['warmup_wait', 'need_inboxes'] },
  { label: 'Building in EmailBison', states: ['building'] },
  { label: 'Launching', states: ['launching'] },
];
/** A list-only plan's steps (Alex 2026-12-02): no approvals, no copy, no campaign; it ends when the emails are verified. */
export const LIST_ONLY_STEPS: { label: string; states: string[] }[] = [
  { label: 'Planning the list', states: ['planning'] },
  { label: 'List filters', states: ['filters'] },
  { label: 'TAM check', states: ['tam'] },
  { label: 'First companies', states: ['sample'] },
  { label: 'Pulling the companies', states: ['expand', 'requirements'] },
  { label: 'Finding the contacts', states: ['contacts'] },
  { label: 'Verifying emails', states: ['verify'] },
  // Only when the list card asked for phone numbers (Alex 2026-12-02): business (DiscoGen), then mobile (LeadMagic).
  { label: 'Phone numbers', states: ['enrich_run', 'phones'] },
  { label: 'List ready', states: ['list_ready'] },
];
/** The step for a plan state: {step (1-based), total, label}; undefined for a state with no step (stuck…). Pure. */
export function planStep(state: string, listOnly = false): { step: number; total: number; label: string } | undefined {
  const steps = listOnly ? LIST_ONLY_STEPS : PLAN_STEPS;
  // An imported list (past replies, 2026-12-11) takes the place of the filters / TAM / first-100 steps.
  if (state === 'import' && !listOnly) { const i = steps.findIndex((s) => s.states.includes('sample')); return { step: i + 1, total: steps.length, label: 'Importing past leads' }; }
  const i = steps.findIndex((s) => s.states.includes(state));
  return i < 0 ? undefined : { step: i + 1, total: steps.length, label: steps[i].label };
}
/** A new campaign should be live (or stopped) within a week of the plan starting. */
export const PLAN_DUE_DAYS = 7;

/** Where a campaign plan is, as an Atlas task: status, one-line note, link, and the job that moves it. Pure. */
export function planTaskView(p: PlanState): PlanTaskView {
  const v = p.list_only ? listTaskStatus(p) : planTaskStatus(p);
  const step = planStep(p.state, !!p.list_only);
  return step ? { ...v, progress: step } : v;
}
/** Where a list-only plan is (Alex 2026-12-02): it never waits for Alex (his chat ✅ started it) until stuck. Pure. */
function listTaskStatus(p: PlanState): PlanTaskView {
  const cap = Number(p.list_cap) || 0;
  const go = (note: string, job: TaskJob | null = { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', input: {} }): PlanTaskView => ({ status: 'in_progress', note, link: null, job, waitingUntil: null });
  switch (p.state) {
    case 'planning': return go('Planning the list: who to pull and who to contact', { kind: 'atlas.plan', recordId: `atlas-plan-${p.id}`, input: { planId: p.id } });
    case 'filters': return go('Generating the list filters');
    case 'tam': return go('Check TAM: counting the companies the filters match (free)');
    case 'sample': return go('Pulling the first companies');
    case 'expand': return go(`Pulling up to ${cap ? cap.toLocaleString('en-US') : 'the cap of'} companies`);
    case 'requirements': return go('Checking the requirements per company before contacts');
    case 'contacts': return go('Finding the owner / decision maker at each company');
    case 'verify': return go('Verifying the emails (MillionVerifier)');
    case 'enrich_run': return go('Business numbers: DiscoGen reads each company\'s website');
    case 'phones': return go('Mobile numbers: LeadMagic Mobile Finder for the verified people');
    case 'list_ready': return { status: 'done', note: 'List ready (list only): Ada sent you the counts and the sheet', link: null, job: null, waitingUntil: null };
    case 'stuck': return { status: 'waiting_alex', note: `Stuck: ${String(p.plan_error ?? '').replace(/\s+/g, ' ').slice(0, 140) || 'see campaign-plans'}. Retry: campaign-plan-retry ${p.id}`, link: null, job: null, waitingUntil: null };
    default: return go(`Step: ${p.state}`);
  }
}
function planTaskStatus(p: PlanState): PlanTaskView {
  const pipeline: TaskJob = { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', input: {} };
  const go = (note: string, job: TaskJob | null = pipeline): PlanTaskView => ({ status: 'in_progress', note, link: null, job, waitingUntil: null });
  const ask = (note: string, link: string | null = 'decisions/Campaigns'): PlanTaskView => ({ status: 'waiting_alex', note, link, job: null, waitingUntil: null });
  switch (p.state) {
    case 'planning': return go('Writing the plan: thesis, ICP, 2 Email-1 angles', { kind: 'atlas.plan', recordId: `atlas-plan-${p.id}`, input: { planId: p.id } });
    case 'filters': return go('Generating the list filters');
    case 'tam': return go('Check TAM: counting the companies the filters match (free)');
    case 'sample': return go('Running the first-100 company sample');
    case 'import': return go('Importing the past replies from EmailBison (no company search)');
    case 'approval1': return ask('Plan + sample waiting for your OK (approval 1)');
    case 'expand': return go('Plan approved: expanding the companies');
    case 'requirements': return go('Checking the requirements per company before contacts');
    case 'contacts_sample': return go('Finding a contact sample');
    case 'approval_contacts': return ask('Contact sample is low: waiting for your OK');
    case 'approval_ladder': return ask('List short of the goal: a bigger list (next rung) is waiting for your OK');
    case 'contacts': return go('Finding all contacts');
    case 'verify': return go(p.copy_state === 'ready' ? 'Verifying the emails' : 'Verifying the emails; Scribe is writing the copy');
    case 'enrich': case 'enrich_prompt': case 'enrich_run': return go('Enriching the list for the copy');
    case 'qa': return go('Automated QA on the list');
    case 'approval2': return ask('Copy + list waiting for your OK (approval 2)');
    case 'approval2_wait': return go('Scribe is rewriting the copy', p.copy_state === 'queued' ? { kind: 'scribe.copy', recordId: `scribe-copy-${p.id}`, input: { planId: p.id } } : pipeline);
    case 'client_review': return { ...go('With the client for approval (48 business hours)'), waitingUntil: new Date(Date.parse(p.updated_at) + 4 * 86_400_000).toISOString() };
    case 'prospect_draft': return go('Free campaign: drafting the email to the prospect');
    case 'prospect_email': return ask('Free campaign: the email to the prospect is waiting for your OK');
    case 'prospect_review': return ask("Free campaign: waiting for the prospect's answer to your email (mark it in HQ: Prospect said OK, or Rewrite copy with their notes)", 'campaigns');
    case 'client_approved': case 'spintax': case 'building': case 'launching': return go('Client approved: spintax, inboxes, build, launch');
    case 'warmup_wait': return { ...go('Ready to build: waiting for the new inboxes to finish warm-up (launch that day)'), waitingUntil: p.launch_not_before ? `${String(p.launch_not_before).slice(0, 10)}T13:00:00Z` : null };
    case 'need_inboxes': return ask('No free healthy inboxes: pick them in Campaign Center');
    case 'copy_rejected': return ask('Copy ❌: waiting for your notes (campaign-copy)', null);
    case 'stuck': return ask(`Stuck: ${String(p.plan_error ?? '').replace(/\s+/g, ' ').slice(0, 140) || 'see campaign-plans'}. Retry: campaign-plan-retry ${p.id}`, null);
    case 'rejected': return { status: 'done', note: 'Stopped: you said no to the plan', link: null, job: null, waitingUntil: null };
    case 'live': return { status: 'done', note: 'Live', link: null, job: null, waitingUntil: null };
    default: return go(`Step: ${p.state}`);
  }
}

/** Open, move and close one Atlas task per campaign plan ("New campaign for <client>"). Only changes bump the task's last update. */
export async function syncPlanTasks(db: Db): Promise<{ synced: number; changed: number }> {
  const rows = (await db.query(`SELECT id, client, state, copy_state, plan_error, COALESCE(NULLIF(list_name,''), plan->>'campaign_name','') AS campaign_name, created_at, updated_at, to_char(launch_not_before,'YYYY-MM-DD') AS launch_not_before, list_only, list_cap, copy_round FROM campaign_plans ORDER BY id`)).rows;
  let changed = 0;
  for (const r of rows) {
    const p: PlanState = { ...r, id: Number(r.id), created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString() };
    const v = planTaskView(p);
    const key = `plan:${p.id}`;
    const exists = (await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0];
    if (!exists && v.status === 'done') continue; // an old finished plan: no task to open
    const res = await upsertAgentTask(db, {
      agent: 'Atlas', key, title: p.list_only ? `List only for ${shortClient(p.client) || 'a client'}` : `New campaign for ${shortClient(p.client) || 'a client'}`, client: p.client, status: v.status, note: v.note, link: v.link,
      due: addDays(nyDate(new Date(p.created_at)), PLAN_DUE_DAYS), job: v.job, waitingUntil: v.waitingUntil, details: p.campaign_name ? `Plan ${p.id}: ${p.campaign_name}` : `Plan ${p.id}`,
      priority: 'high', ...(v.progress !== undefined ? { progress: v.progress } : {}),
    });
    if (!('error' in res) && res.changed) changed++;
    // Scout's and Scribe's parts of the same plan (opened when their part starts, closed when it ends).
    const who = shortClient(p.client) || 'a client';
    const parts: { agent: 'Scout' | 'Scribe'; key: string; title: string; v: ReturnType<typeof scoutTaskView> }[] = [
      { agent: 'Scout', key: `plan:${p.id}:scout`, title: `Building ${who}'s list`, v: scoutTaskView(p) },
      { agent: 'Scribe', key: `plan:${p.id}:scribe`, title: `Writing ${who}'s copy`, v: scribeTaskView(p as any) },
    ];
    for (const part of parts) {
      if (!part.v) continue;
      const had = (await db.query(`SELECT 1 FROM hq_agent_tasks WHERE source_key=$1`, [part.key])).rows[0];
      if (!had && part.v.status === 'done') continue;
      const r2 = await upsertAgentTask(db, {
        agent: part.agent, key: part.key, title: part.title, client: p.client, status: part.v.status, note: `${part.v.note} · for Atlas's plan ${p.id}`, link: null,
        due: addDays(nyDate(new Date(p.created_at)), PLAN_DUE_DAYS), job: null, details: p.campaign_name ? `Plan ${p.id}: ${p.campaign_name}` : `Plan ${p.id}`,
        priority: 'high', ...(part.v.progress ? { progress: part.v.progress } : {}),
      });
      if (!('error' in r2) && r2.changed) changed++;
    }
  }
  return { synced: rows.length, changed };
}

// ---------- Scout and Scribe show their own part of a campaign (Alex 2026-12-02) ----------
// "Atlas is the manager… while the lead list is being built, Scribe is writing the copy. So I can see Scribe is working
// on this client's copy, or Scout is building this client's lead list." Atlas keeps the campaign task; Scout gets
// "Building <client>'s list" while the list steps run, Scribe "Writing <client>'s copy" while the copy is being written.
/** The list steps, in order (Scout's part). */
export const SCOUT_STEPS: [string, string][] = [
  ['filters', 'Generating the list filters'], ['tam', 'Counting the market (free)'], ['sample', 'Pulling the first 100 companies'],
  ['expand', 'Pulling the companies'], ['requirements', 'Checking the requirements per company'], ['contacts_sample', 'Finding a contact sample'],
  ['contacts', 'Finding the decision makers'], ['verify', 'Verifying the emails'], ['enrich', 'Enriching the list'], ['enrich_prompt', 'Enriching the list'],
  ['enrich_run', 'Enriching the list'], ['qa', 'Checking the list (QA)'], ['phones', 'Adding phone numbers'],
];
const SCOUT_DONE = new Set(['approval2', 'approval2_wait', 'client_review', 'client_approved', 'prospect_draft', 'prospect_email', 'prospect_review', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching', 'live', 'list_ready', 'copy_rejected']);
/** Scout's task for a plan, or null when the list has not started. Pure. */
export function scoutTaskView(p: Pick<PlanState, 'state'>): { status: 'in_progress' | 'done' | 'waiting_alex'; note: string; progress?: { step: number; total: number; label: string } } | null {
  const i = SCOUT_STEPS.findIndex(([k]) => k === p.state);
  if (i >= 0) return { status: 'in_progress', note: SCOUT_STEPS[i][1], progress: { step: i + 1, total: SCOUT_STEPS.length, label: SCOUT_STEPS[i][1] } };
  if (p.state === 'approval1' || p.state === 'approval_contacts' || p.state === 'approval_ladder') return { status: 'waiting_alex', note: 'Waiting for your OK on the list (Atlas\'s card)' };
  if (SCOUT_DONE.has(p.state)) return { status: 'done', note: 'List built' };
  return null;
}
/** Scribe's task for a plan, or null when no copy has been asked for. Pure. */
export function scribeTaskView(p: Pick<PlanState, 'state' | 'copy_state'> & { copy_round?: number | null; list_only?: boolean | null }): { status: 'in_progress' | 'done'; note: string } | null {
  if (p.list_only || !p.copy_state) return null;
  const round = Number(p.copy_round ?? 1);
  if (p.copy_state === 'ready') return { status: 'done', note: `Copy written${round > 1 ? ` (round ${round})` : ''}` };
  return { status: 'in_progress', note: `Writing the copy${round > 1 ? ` (round ${round}, with your notes)` : ''}` };
}

/**
 * Tasks waiting on a Decision (bounce fixes, inbox replacements): ❌ → done ("you said no");
 * ✅ → in progress (the fix job closes it). Reads only those Decisions.
 */
export async function syncDecisionTasks(db: Db, at: Pick<AirtableClient, 'get'>): Promise<number> {
  const rows = (await db.query(`SELECT agent, title, source_key, decision_rec FROM hq_agent_tasks WHERE status='waiting_alex' AND decision_rec IS NOT NULL ORDER BY id LIMIT 50`)).rows;
  let n = 0;
  for (const t of rows) {
    const d = await at.get(DECISIONS, t.decision_rec, [DF.status, DF.decidedBy]).catch(() => null);
    const st = val(d?.fields[DF.status]);
    const by = val(d?.fields[DF.decidedBy]) || 'you';
    if (st === 'Rejected') { await upsertAgentTask(db, { agent: t.agent, key: t.source_key, title: t.title, status: 'done', note: `${by} said no in Decisions: nothing changed`, decision: null }); n++; }
    else if (st === 'Approved') { await upsertAgentTask(db, { agent: t.agent, key: t.source_key, title: t.title, status: 'in_progress', note: `${by} approved: the fix is running`, decision: null }); n++; }
  }
  return n;
}

// ---------- Atlas: campaign alert tasks (2026-12-01, replaces the old n8n / Airtable alert automations) ----------
/**
 * Alex 2026-12-01: "turn off the old alert-task automations tonight". Every run reads every Active campaign; each
 * condition below is ONE Atlas task per campaign (key alert:<code>:<campaign record>): opened once, closed by itself
 * when the condition clears ("Cleared: …"), never a duplicate. A task Atlas's worker closed stays closed while the same
 * condition holds; it opens again only after the condition cleared and came back. Over 4% bounce is not here: the
 * bounce check pauses and the bounce agent investigates (stages/bounceCheck.ts, bounceAgent.ts).
 */
export const ALERT_LIMITS = { bounceWatch: 2.5, bounceSick: 4, bounceMinContacted: 100, replyRate: 1, replyMinSent: 500, interestedPct: 10, interestedMinSent: 1500 } as const;
export type AlertCode = 'bounce' | 'reply' | 'interested';
export interface CampaignStatsRow { id: string; name: string; client: string; status: string; progress: number; sent: number; contacted: number; replies: number | null; interested: number | null; bounced: number | null; skipBounce?: boolean }
export interface AlertTask { code: AlertCode; key: string; title: string; note: string; details: string }

/**
 * Alex 2026-12-01: these are "keep an eye on it", not emergencies. Atlas looks, writes one short note, and the task
 * closes itself when the number recovers. No card, no escalation, no push.
 */
export const KEEP_EYE = 'What to do now: look into it and post ONE short note on this task (status in_progress, do not finish it): the numbers, your read of why (or "too early to say"), and "I\'ll keep an eye on it". No Decision card, no escalation, no message to Alex. The engine keeps the task as "Keeping an eye on it" and closes it itself when the number recovers.';
const pct1 = (a: number, b: number) => Math.round((a / b) * 1000) / 10;
const n0 = (x: number) => x.toLocaleString('en-US');

/**
 * The alert conditions one campaign meets now, each with what to check and the proposed next step. `agencyPerInterested`
 * = the agency's emails per interested reply: with a high reply rate (above 6%) and emails per interested at or better than
 * it, interested under 10% of replies is NOT an alert (Alex 2026-12-02: never weak on interested % alone). Pure.
 */
export function campaignAlerts(c: CampaignStatsRow, clientName = '', agencyPerInterested?: number): AlertTask[] {
  const out: AlertTask[] = [];
  const L = ALERT_LIMITS;
  const who = clientName ? `${clientName}: ` : '';
  const base = c.contacted > 0 ? c.contacted : c.sent;
  const sentLine = `${n0(c.sent)} emails sent, ${n0(c.contacted || 0)} leads contacted, ${Math.round(c.progress * 100)}% done.`;
  if (c.bounced !== null && c.contacted >= L.bounceMinContacted && !c.skipBounce) {
    const rate = pct1(c.bounced, c.contacted);
    if (rate > L.bounceWatch && rate <= L.bounceSick) out.push({
      code: 'bounce', key: `alert:bounce:${c.id}`, title: `Bounce 2.5 to 4%: ${who}${c.name}`,
      note: `Bounce ${rate}% (${n0(c.bounced)} of ${n0(c.contacted)} contacted): keeping an eye on it.`,
      details: [
        `Problem: bounce ${rate}% is over the 2.5% watch line (RULES non-negotiable 4).`, `Data: ${n0(c.bounced)} bounced of ${n0(c.contacted)} contacted. ${sentLine}`,
        'Check (RULES 2026-11-30, the breakdown first): the hard bounce codes, one per recipient. "Does not exist" (5.1.1) = a verification problem. Spam / blacklist (5.7.x) = which list and which of our sending domains, grouped by the recipient\'s mail system (Google, Microsoft 365, gateways, custom servers).',
        'What you might do later (not now): mostly 5.1.1 = re-verify the rest of the list; one mail system with 50%+ of the blacklist bounces = exclude it on the Lead List. Over 4% the bounce check pauses it and the bounce agent takes over.',
        KEEP_EYE,
        'Why: over 4% the campaign is paused and the sending domains lose reputation.',
      ].join('\n\n'),
    });
  }
  if (c.replies !== null && c.sent >= L.replyMinSent && base > 0) {
    const rate = pct1(c.replies, base);
    if (rate < L.replyRate) out.push({
      code: 'reply', key: `alert:reply:${c.id}`, title: `Reply rate under 1%: ${who}${c.name}`,
      note: `Reply rate ${rate}% (${n0(c.replies)} replies of ${n0(base)} contacted) after ${n0(c.sent)} emails.`,
      details: [
        `Problem: reply rate ${rate}% is under 1% after ${n0(c.sent)} emails.`, `Data: ${n0(c.replies)} unique replies of ${n0(base)} leads contacted. ${sentLine}`,
        'Check: 1) inbox placement of the campaign\'s sending accounts (HQ Deliverability: spam, resting, warm-up off); 2) the bounce rate; 3) the copy (subject, first line, the offer) against the client\'s better campaigns; 4) list fit on 20 contacts (right titles and companies).',
        'What you might do later (not now): placement low = rest the bad inboxes; copy = a new Email 1 angle; list = better targeting at the next top-up.',
        KEEP_EYE,
        'Why: under 1% the campaign spends the list without booking meetings.',
      ].join('\n\n'),
    });
  }
  if (c.replies !== null && c.replies > 0 && c.interested !== null && c.sent >= L.interestedMinSent) {
    const share = pct1(c.interested, c.replies);
    // Read next to the reply rate (Alex 2026-12-02): a high reply rate with good emails per interested is not weak.
    const read = readInterest({ sent: c.sent, interested: c.interested, replies: c.replies }, agencyPerInterested);
    const high = read.high ? ` ${read.text}.` : '';
    if (share < L.interestedPct && !read.okByEmails) out.push({
      code: 'interested', key: `alert:interested:${c.id}`, title: `Interested under 10% of replies: ${who}${c.name}`,
      note: `Interested ${share}% of replies (${n0(c.interested)} of ${n0(c.replies)}) after ${n0(c.sent)} emails.${high}`,
      details: [
        `Problem: only ${share}% of replies are interested (under 10%) after ${n0(c.sent)} emails.${high}`, `Data: ${n0(c.interested)} interested of ${n0(c.replies)} unique replies. ${sentLine}`,
        'Check: what the replies say (Echo\'s categories: not interested, wrong person, price, timing), and whether the interested ones share a title or industry.',
        'What you might do later (not now): many "wrong person" = fix the titles at the next top-up; offer objections = a new offer angle; mostly "not now" = nothing.',
        KEEP_EYE,
        'Why: replies that are not interested book no meetings; the offer or the audience is off.',
      ].join('\n\n'),
    });
  }
  return out;
}

const numOrNull = (x: unknown) => { const t = val(x); const v = Number(t); return t !== '' && Number.isFinite(v) ? v : null; };
const CONTACTED = 'fld8nKHhBCV8UFm0G'; // Campaigns: Total Leads Contacted
const SKIP_BOUNCE_NOTE = 'fldWNVUvrpLLDXITC'; // Campaigns: Skip Bounce Notifications

/**
 * Open / move / close the alert tasks for these Active campaigns. An open alert task of a campaign that is no longer
 * Active closes ("campaign no longer active"). Never throws for one task.
 */
export async function syncAlertTasks(db: Db, rows: CampaignStatsRow[], names: Map<string, string>, now = new Date()): Promise<{ opened: string[]; closed: number; open: number }> {
  const out = { opened: [] as string[], closed: 0, open: 0 };
  const want = new Map<string, { t: AlertTask; c: CampaignStatsRow; client: string }>();
  // The agency's emails per interested reply (500+ sent): the benchmark a high-reply campaign is read against.
  const agency = agencyPerf(rows.map((c) => ({ sent: c.sent, interested: c.interested ?? 0 }))).perInterested;
  for (const c of rows) {
    if (!/active/i.test(c.status)) continue;
    const client = names.get(c.client) || '';
    for (const t of campaignAlerts(c, shortClient(client) || client, agency)) want.set(t.key, { t, c, client });
  }
  for (const { t, client } of want.values()) {
    const st = await alertTaskState(db, t.key).catch(() => null);
    if (st?.status === 'done' && !st.cleared) continue; // Atlas closed it; the condition never cleared since
    // Once Atlas posted his note (in progress), the task waits on the numbers: "Keeping an eye on it", never a stall.
    const watching = st?.status === 'in_progress';
    const res = await trackTask(db, {
      agent: 'Atlas', key: t.key, title: t.title, client, details: t.details, link: 'campaigns', priority: 'normal',
      // A new or re-opened task starts "open" with the numbers (the agent worker picks it up, hq/taskWaits.ts); an open one keeps its status and Atlas's note.
      ...(st && st.status !== 'done' ? {} : { status: 'open' as const, note: t.note, due: addDays(nyDate(now), 2) }),
      ...(watching ? { due: null, waitingOn: { kind: 'other' as const, label: 'Keeping an eye on it' }, waitingUntil: new Date(now.getTime() + 3 * 86_400_000) } : {}),
    });
    if (res !== null) { out.open++; if (!st || st.status === 'done') out.opened.push(t.title); }
  }
  const live = new Set(rows.filter((c) => /active/i.test(c.status)).map((c) => c.id));
  const tasks = (await db.query(`SELECT source_key, status FROM hq_agent_tasks WHERE source_key LIKE 'alert:%'`)).rows as { source_key: string; status: string }[];
  for (const r of tasks) {
    if (want.has(r.source_key)) continue;
    const id = r.source_key.split(':')[2] ?? '';
    const why = live.has(id) ? 'the number is back inside the limit' : 'the campaign is no longer active';
    if (r.status !== 'done') { await trackClose(db, r.source_key, `${CLEARED} ${why}`); out.closed++; }
    await markCleared(db, r.source_key, why).catch(() => undefined);
  }
  return out;
}

// ---------- the PM alert tasks (Airtable Tasks) go to the agent worker (2026-12-01) ----------
/**
 * Alerts the old automations put in the Airtable Tasks table (bounce, reply rate, replenish … → Atlas; see myTasks.ts
 * agentFor) were only listed on the agent's HQ page: nothing worked them. Each open alert (copies with the same name
 * = one) now gets one HQ task for its agent (key pm-alert:<hash of agent + name>), so the always-on agent task worker
 * (hq/taskWaits.ts step 5: the agent's routine, else Riley's routine working it as that agent) picks it up. When the
 * HQ task is done, the Airtable alert (all its copies) is marked Done with a note; when the Airtable alert is closed
 * elsewhere, the HQ task closes. Old alerts (myTasks "old": untouched 60+ days or 30+ days overdue) are left alone.
 */
export const PM_ALERT_LIMITS = { newPerRun: 20 } as const;
export const pmAlertKey = (agent: string, name: string) => `pm-alert:${createHash('sha1').update(`${agent}|${name.toLowerCase().replace(/\s+/g, ' ').trim()}`).digest('hex').slice(0, 16)}`;

export async function syncPmAlerts(db: Db, at: Pick<AirtableClient, 'list' | 'update'>, now = new Date()): Promise<{ mirrored: number; closedHq: number; closedAirtable: number }> {
  const { agentAlerts, groupTask, openTaskRows, isAgentAlert, dropTaskCache } = await import('./myTasks.js');
  const { AGENT_NAMES } = await import('./agents.js');
  const out = { mirrored: 0, closedHq: 0, closedAirtable: 0 };
  const all = await openTaskRows(at as never, true);
  const fresh = all.filter((t) => isAgentAlert(t) && !groupTask(t, now).old);
  const alerts = AGENT_NAMES.flatMap((a) => agentAlerts(fresh, a).map((x) => ({ ...x, agent: a as string })));
  const byKey = new Map(alerts.map((x) => [pmAlertKey(x.agent, x.name), x]));
  // 1. HQ task done (the worker finished) → the Airtable alert and its copies: Done, with a note. Alert gone → HQ task done.
  const mine = (await db.query(`SELECT source_key, status, COALESCE(done_note,'') AS done_note, agent, notes FROM hq_agent_tasks WHERE source_key LIKE 'pm-alert:%'`)).rows;
  const known = new Set<string>();
  for (const t of mine) {
    known.add(t.source_key);
    const a = byKey.get(t.source_key);
    if (t.status === 'done' && a && !/^Closed (in Airtable|in the PM tasks)/.test(String(t.done_note))) {
      const note = `[${nyDate(now)}] Done by ${t.agent} in HQ: ${String(t.done_note || 'handled').slice(0, 300)}`;
      for (const id of a.ids) { await at.update(TASKS, id, { [TF.status]: 'Done', [TF.stage]: 'Completed', [TF.notes]: note }); out.closedAirtable++; }
      dropTaskCache();
    } else if (t.status !== 'done' && !a) {
      // Not in today's fresh list: closed in Airtable (or old). Close the HQ task.
      if (await closeAgentTask(db, t.source_key, 'Closed in the PM tasks (the alert is no longer open)')) out.closedHq++;
    }
  }
  // 2. A new alert → one open HQ task for its agent (the worker picks it up).
  for (const [key, a] of byKey) {
    if (known.has(key) || out.mirrored >= PM_ALERT_LIMITS.newPerRun) continue;
    const r = await trackTask(db, {
      agent: a.agent, key, title: a.name, client: a.client, status: 'open', due: a.due || addDays(nyDate(now), 1), link: TASKS_LINK,
      note: `Alert from the PM tasks${a.copies > 1 ? ` (${a.copies} copies)` : ''}: check it and act.`,
      details: [`This alert was made by the old automations in the PM tasks (${a.ids.join(', ')}).`,
        'Work it as the agent it belongs to: read the campaign / inbox / client it names, say what you found, and do the next step (or ONE Decision card for Alex when it sends, spends or changes something client-facing).',
        'When you finish the HQ task, the engine marks the alert Done with your note.'].join('\n'),
    });
    if (r !== null) out.mirrored++;
  }
  return out;
}
const TASKS_LINK = 'https://airtable.com/appxqINt5XKw7a76A/tblRBxm2N53331mIm';

/** atlas.tasks: runs every 30 minutes while HQ is on. Reads Airtable; writes only HQ's to-do table (dry run does not change that). */
export const atlasTasksStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = await generateAtlasTasks(ctx.db, at);
  const plans = await syncPlanTasks(ctx.db);
  const decided = await syncDecisionTasks(ctx.db, at);
  // 2026-11-30 (Alex: "why does Atlas show ~100 open tasks; close duplicates and done ones"): taskCleanup.ts.
  const { applyCleanup, cleanupPlan, openTasks } = await import('./taskCleanup.js');
  const cleaned = await applyCleanup(ctx.db, cleanupPlan(await openTasks(ctx.db), r.live));
  // 2026-12-01: the alert tasks (bounce watch, reply rate, interested %), warm-up off after a bounce pause, PM alerts.
  const alerts = await syncAlertTasks(ctx.db, r.stats, r.names);
  const warm = await warmupTaskRun(ctx.db, at).catch((e) => `failed: ${String((e as Error).message ?? e).slice(0, 120)}`);
  const pm = await syncPmAlerts(ctx.db, at).catch((e) => ({ error: String((e as Error).message ?? e).slice(0, 160) }));
  const { live: _live, stats: _stats, names: _names, ...rest } = r;
  return {
    message: `${r.created.length} new Atlas task${r.created.length === 1 ? '' : 's'}${r.created.length ? ` (${r.created.join('; ')})` : ''}, ${r.closed} closed (plan started), ${cleaned} closed (duplicate or campaign ended); ${plans.changed} campaign task${plans.changed === 1 ? '' : 's'} moved; ${decided} decided; alerts: ${alerts.opened.length} opened, ${alerts.closed} cleared, ${alerts.open} open; warm-up task: ${warm}; PM alerts: ${'error' in pm ? pm.error : `${pm.mirrored} to agents, ${pm.closedAirtable} closed in the PM tasks, ${pm.closedHq} closed in HQ`}`,
    ...rest, cleaned, plansChanged: plans.changed, decided, alerts, warmupTask: warm, pmAlerts: pm,
  };
};

/** Warm-up off for bounces 48 h+: read the Email Accounts with a disable status, record, and sync Atlas's one task. */
export async function warmupTaskRun(db: Db, at: Pick<AirtableClient, 'list'>, now = new Date()): Promise<string> {
  const { ACCOUNTS, EA, NOT_CANCELLED_INBOX } = await import('../stages/accountHealth.js');
  const { BOUNCE_OFF_FIELDS, bounceOffFromFields } = await import('./deliverability.js');
  const { recordBounceOff, bounceOffLate, syncWarmupTask } = await import('./warmupWatch.js');
  const [rows, names] = await Promise.all([at.list(ACCOUNTS, `AND({warmup_disable_status}!='',${NOT_CANCELLED_INBOX})`, BOUNCE_OFF_FIELDS, 6000), clientNames(at)]);
  const off = rows.filter((r) => bounceOffFromFields(r.fields));
  const seen = await recordBounceOff(db, off.map((r) => r.id), now);
  const late = off.filter((r) => bounceOffLate(seen.get(r.id), now)).map((r) => {
    const c = (Array.isArray(r.fields[EA.client]) ? (r.fields[EA.client] as unknown[]) : []).map((x) => names.get(typeof x === 'string' ? x : String((x as any)?.id ?? '')) ?? '').find(Boolean) ?? '';
    return { id: r.id, email: val(r.fields[EA.email]).toLowerCase(), client: shortClient(c) || c, seen: seen.get(r.id)! };
  });
  const s = await syncWarmupTask(db, late, now);
  return `${late.length} late of ${off.length} off for bounces (${s})`;
}
