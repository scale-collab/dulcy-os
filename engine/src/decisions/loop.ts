// Decisions loop. An agent (or a person) adds a row to Airtable "Decisions" with Status New.
// Every tick the engine:
//  1. posts New rows to Slack (short: issue / checked / fix, details in the thread) → Waiting;
//  2. reads ✅/❌ reactions from the approvers on Waiting rows → Approved / Rejected;
//  3. starts the action of Approved rows (Status can also be set to Approved in Airtable by hand);
//  4. writes the action's result back (Done / Failed) and replies in the Slack thread.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import type { SlackClient } from '../providers/slack.js';
import { enqueue } from '../queue.js';
import { STAGES } from '../stages/index.js';
import { DECISIONS, DF } from './fields.js';
import { EMAILS } from '../agents/emailsFields.js';
import { RA } from '../agents/emailsFields.js';
import { fireAgent } from '../agents/fire.js';
import { chatHandoff, handoffText } from '../hq/cardChat.js';
import { CONTRACT_CARD_ACTION_NAMES } from '../hq/contractGuard.js';
import { agentByName } from '../hq/agents.js';
// The owning agent remembers what happened to its card (shared memory, Alex 2026-12-11).
import { addMemorySafe } from '../hq/agentMemory.js';


const YES = new Set(['white_check_mark', 'heavy_check_mark', 'ballot_box_with_check', '+1']);
const NO = new Set(['x', 'negative_squared_cross_mark', 'no_entry', 'no_entry_sign', '-1']);
const NAMES: Record<string, string> = { U070Z26377C: 'Alex', U0ADSEJ9SDR: 'Josh' };
const ALEX = 'U070Z26377C';
/** Cards only Alex's own ✅ approves (Josh's ❌ still stops them). */
// Contracts (Alex 2026-12-03): resend / void / change and resend a Dulcy Sign contract need Alex's own ✅.
const ALEX_ONLY = new Set(['Approve Story Week', 'Email Free Campaign', 'Approve Onboarding Purchase', 'Switch Off n8n Workflows', 'Send PPC Invoice', 'Mark PPC Invoice Paid', 'Start List Only', 'Apply Make Change', ...CONTRACT_CARD_ACTION_NAMES]);
/** Every card action and the engine job its ✅ starts (exported for the Request changes registry guard test: hq/cardReplan.ts). */
export const ACTIONS: Record<string, string> = { 'Send Reply': 'decision.send_reply', 'Resume Campaign': 'bounce.fix', 'Remove Inboxes and Resume': 'bounce.fix', 'Approve Purchase': 'account.approve_purchase', 'Approve Campaign Plan': 'campaign.plan_approved', 'Approve Contact Sample': 'campaign.contacts_approved', 'Approve List Size': 'campaign.ladder_approved', 'Approve Campaign Copy': 'campaign.copy_approved', 'Email Free Campaign': 'campaign.free_email_approved', 'Apply Riley Fix': 'riley.apply', 'Switch Off n8n Workflows': 'riley.n8n_switch_off', 'Apply Reply Settings': 'atlas.replier_apply', 'Approve Onboarding Purchase': 'atlas.onboard_approve', 'Start No Show Sequence': 'cole.noshow', 'Send PPC Invoice': 'ledger.ppc_send', 'Mark PPC Invoice Paid': 'ledger.ppc_send', 'Start List Only': 'campaign.list_only_start', 'Run Change': 'agent.run_change', 'Approve Story Week': 'sienna.story_week_approve', 'Apply Make Change': 'riley.make_apply',
  'Resend Contract': 'cole.contract_action', 'Void Contract': 'cole.contract_action', 'Change and Resend Contract': 'cole.contract_action' };
const ALL = Object.values(DF);

const text = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
/** One `did` memory line for the card's agent (Ada when the card names none). Best effort. */
const cardMemory = (db: Db, r: AirtableRecord, title: string, detail = '') =>
  addMemorySafe(db, { agent: agentByName(text(r.fields[DF.agent])) ?? 'Ada', source: 'engine', kind: 'did', title: `${title}: ${text(r.fields[DF.title]) || r.id}`, detail: detail.slice(0, 600), refs: { decision: r.id } });

/** The Slack message: one fact per line, the long part goes in the thread. */
export function decisionMessage(r: AirtableRecord): string {
  const f = r.fields;
  const reply = text(f[DF.action]) === 'Approve Reply';
  const client = text(f[DF.client]).replace(/^Client:\s*/i, '');
  const quote = (t: string) => t.split('\n').map((l) => `> ${l}`).join('\n');
  // One block per fact with a blank line between, so it reads at a glance on a phone.
  const blocks = [`*${text(f[DF.agent]) || 'Agent'}${client ? ` · ${client}` : ''}*\n${text(f[DF.title])}`];
  if (text(f[DF.issue])) blocks.push(`*${reply ? 'They said' : 'Issue'}:* ${text(f[DF.issue])}`);
  if (text(f[DF.checked])) blocks.push(`*${reply ? 'Why' : 'Checked'}:* ${text(f[DF.checked])}`);
  if (text(f[DF.fix])) blocks.push(reply || text(f[DF.fix]).includes('\n') ? `*${reply ? 'Draft reply' : 'Proposed'}:*\n${quote(text(f[DF.fix]))}` : `*Proposed:* ${text(f[DF.fix])}`);
  // Reply drafts: no "✅ send it · ❌ skip it" line; the pre-added reactions say it (Alex, 2026-11-25).
  if (!reply && text(f[DF.action]) && text(f[DF.action]) !== 'None') blocks.push(`*On ✅:* ${text(f[DF.action])}`);
  return blocks.join('\n\n');
}

/** Reactions polling budget and schedule: fresh decisions every tick, older ones less often. */
const REACTION_BUDGET = 20;
const lastRead = new Map<string, number>();
let slackBackoffUntil = 0;
/** Seconds-since-epoch Slack ts → ms timestamp (0 if missing). */
const tsAge = (ts: string) => (Number(ts) > 0 ? Number(ts) * 1000 : 0);
export function reactionDue(id: string, postedAt: number, now = Date.now(), seen = lastRead.get(id)): boolean {
  if (seen === undefined) return true;
  const age = now - (postedAt || now);
  const every = age < 2 * 3_600_000 ? 0 : age < 24 * 3_600_000 ? 2 * 60_000 : 10 * 60_000;
  return now - seen >= every;
}
export function _resetReactionPolling() { lastRead.clear(); slackBackoffUntil = 0; priority.clear(); }
/** Slack messages an approver just reacted on (Slack Events, 2026-11-28): read first on the next tick, whatever their age. */
const priority = new Set<string>();
export function wantReactions(ts: string): void { if (ts) priority.add(ts); }

/**
 * opts.reactions: 'all' (default; the old poll and the backup sweep) reads reactions on Waiting rows by age;
 * 'priority' (an instant kick once Slack Events are on) reads only the messages Slack said were reacted on.
 */
export async function decisionsTick(db: Db, cfg: Config, at: Pick<AirtableClient, 'list' | 'update'> & Partial<Pick<AirtableClient, 'get'>>, slack: Pick<SlackClient, 'post' | 'reactions' | 'react'>, opts: { reactions?: 'all' | 'priority' } = {}): Promise<{ posted: number; decided: number; started: number; finished: number }> {
  let posted = 0, decided = 0, started = 0, finished = 0;
  const now = () => new Date().toISOString();

  // 1. Post New rows. A row that already has a Slack TS was posted (the status write was lost): never post twice.
  for (const r of await at.list(DECISIONS, `{Status}='New'`, ALL, 20)) {
    if (text(r.fields[DF.slackTs])) { await at.update(DECISIONS, r.id, { [DF.status]: 'Waiting' }); continue; }
    // SLACK_DECISIONS=off: decided in HQ (or Airtable) only; nothing is posted (rows without a Slack TS skip the reactions read).
    if (cfg.slackDecisionsOn === false) { await at.update(DECISIONS, r.id, { [DF.status]: 'Waiting' }); continue; }
    const m = await slack.post(cfg.slackDecisionsChannel, decisionMessage(r));
    await at.update(DECISIONS, r.id, { [DF.slackChannel]: m.channel, [DF.slackTs]: m.ts, [DF.status]: 'Waiting' });
    if (text(r.fields[DF.details])) await slack.post(m.channel, text(r.fields[DF.details]), m.ts);
    // Pre-add ✅ and ❌ so a decision is one tap. Only approvers' taps count (the bot's own never do).
    // Without the reactions:write scope this is skipped; reacting by hand still works.
    for (const name of ['white_check_mark', 'x']) {
      try { await slack.react(m.channel, m.ts, name); } catch (e) { console.error(JSON.stringify({ level: 'warn', message: 'could not pre-add reaction (add reactions:write to the Slack app)', err: String(e) })); break; }
    }
    posted++;
  }

  // 1b. Auto-approve (Alex 2026-11-30): an agent with its HQ toggle on gets its Waiting cards (also older ones) approved, the same
  // path as Approve in HQ (decided by "Auto-approve (Alex)"); purchases, payments and deletes still wait. Step 3 below
  // then starts the approved actions in this same tick. A failure here never stops the loop.
  if (at.get) {
    try {
      const { autoApproveTick } = await import('../hq/autoApprove.js');
      decided += (await autoApproveTick(db, cfg, at as Pick<AirtableClient, 'list' | 'update' | 'get'>)).approved;
    } catch (e) { console.error(JSON.stringify({ level: 'error', message: 'auto-approve failed', err: String((e as Error).message ?? e).slice(0, 300) })); }
  }

  // 1c. A Run Change card that carries out a card Alex already approved with nothing to run is approved by that
  // approval (agents/runChange.followsApproval; deletes and money still wait). Alex 2026-12-02: no double approvals.
  if (at.get) {
    try {
      const { followsApproval, RUN_CHANGE_ACTION } = await import('../agents/runChange.js');
      const { holdReason } = await import('../hq/autoApprove.js');
      for (const r of await at.list(DECISIONS, `AND({Status}='Waiting',{Action}='${RUN_CHANGE_ACTION}')`, ALL, 20)) {
        let follows = '';
        try { follows = String(JSON.parse(text(r.fields[DF.actionInput]) || '{}')?.follows ?? ''); } catch { follows = ''; }
        if (!/^rec[A-Za-z0-9]{14}$/.test(follows)) continue;
        const p = await at.get(DECISIONS, follows, ALL).catch(() => null);
        const prior = p ? { id: follows, agent: text(p.fields[DF.agent]), status: text(p.fields[DF.status]), result: text(p.fields[DF.result]), decidedAt: text(p.fields[DF.decidedAt]), decidedBy: text(p.fields[DF.decidedBy]) } : null;
        const hold = holdReason({ action: RUN_CHANGE_ACTION, pile: 'Fixes' as any, title: text(r.fields[DF.title]), fix: text(r.fields[DF.fix]), isReply: false });
        const by = followsApproval({ agent: text(r.fields[DF.agent]), actionInput: text(r.fields[DF.actionInput]), holdReason: hold }, prior);
        if (!by) continue;
        await at.update(DECISIONS, r.id, { [DF.status]: 'Approved', [DF.decidedBy]: by, [DF.decidedAt]: now() });
        decided++;
      }
    } catch (e) { console.error(JSON.stringify({ level: 'error', message: 'follows-approval failed', err: String((e as Error).message ?? e).slice(0, 300) })); }
  }

  // 2. Read reactions on Waiting rows. ❌ wins if an approver put both.
  // Slack allows ~50 reactions.get a minute: read at most REACTION_BUDGET rows a tick, recent ones most
  // often, and stop (not fail) on a rate limit so approved actions below still start (Alex, 2026-11-25).
  const waiting = await at.list(DECISIONS, `{Status}='Waiting'`, ALL, 100);
  const pri = new Set(priority); priority.clear();
  const isPri = (r: AirtableRecord) => pri.has(text(r.fields[DF.slackTs]));
  const due = waiting.filter((r) => isPri(r) || (opts.reactions !== 'priority' && reactionDue(r.id, tsAge(text(r.fields[DF.slackTs])))))
    .sort((a, b) => Number(isPri(b)) - Number(isPri(a)) || (lastRead.get(a.id) ?? 0) - (lastRead.get(b.id) ?? 0)).slice(0, REACTION_BUDGET);
  // A card Alex sent back with Request changes is locked until its revised card comes back (2026-12-02): a ✅/❌ on it waits.
  const locked = due.length ? await (await import('../hq/cardLock.js')).lockedRecs(db) : new Set<string>();
  for (const r of due) {
    const ch = text(r.fields[DF.slackChannel]), ts = text(r.fields[DF.slackTs]);
    if (!ch || !ts) continue;
    if (locked.has(r.id)) continue;
    if (Date.now() < slackBackoffUntil) break;
    let reacts;
    try { reacts = await slack.reactions(ch, ts); } catch (e) {
      if (/429|rate limit/i.test(String(e))) { slackBackoffUntil = Date.now() + 60_000; break; }
      throw e;
    }
    lastRead.set(r.id, Date.now());
    const by = (set: Set<string>) => reacts.filter((x) => set.has(x.name)).flatMap((x) => x.users).find((u) => cfg.slackApprovers.includes(u));
    const no = by(NO);
    // An email to a prospect (free campaign, 2026-11-29) needs Alex's own ✅; another approver's ✅ does not count.
    const yes = ALEX_ONLY.has(text(r.fields[DF.action])) ? reacts.filter((x) => YES.has(x.name)).flatMap((x) => x.users).find((u) => u === ALEX && cfg.slackApprovers.includes(u)) : by(YES);
    const who = no ?? yes;
    if (!who) continue;
    await at.update(DECISIONS, r.id, { [DF.status]: no ? 'Rejected' : 'Approved', [DF.decidedBy]: NAMES[who] ?? who, [DF.decidedAt]: now() });
    await cardMemory(db, r, `${NAMES[who] ?? who} ${no ? 'rejected' : 'approved'} my card in Slack`, text(r.fields[DF.fix]));
    decided++;
    // Echo's replies: Slack presses the same button as Airtable (one sender, sends once).
    const emailsRecord = text(r.fields[DF.emailsRecord]);
    if (text(r.fields[DF.action]) === 'Approve Reply' && emailsRecord) {
      await at.update(EMAILS, emailsRecord, { [RA.humanAction]: no ? 'Skip' : 'Approve Draft' });
      if (!no) await at.update(DECISIONS, r.id, { [DF.result]: `Approved in Slack by ${NAMES[who] ?? who}: sending` });
    }
    if (no) await slack.post(ch, `Stopped. Nothing done (${NAMES[who] ?? who}).`, ts);
  }

  // 3 + 4. Approved rows: start the action once, then write its result.
  for (const r of await at.list(DECISIONS, `{Status}='Approved'`, ALL, 50)) {
    const action = text(r.fields[DF.action]);
    if (action === 'Approve Reply') continue; // the reply sender sends and closes it
    const kind = ACTIONS[action];
    const ch = text(r.fields[DF.slackChannel]), ts = text(r.fields[DF.slackTs]);
    const say = async (msg: string) => { if (ch && ts) await slack.post(ch, msg, ts); };
    if (!kind) {
      await at.update(DECISIONS, r.id, { [DF.status]: 'Done', [DF.result]: action && action !== 'None' ? `Unknown action "${action}": nothing done` : 'Approved (no automatic action)' });
      // Agents start instantly (Alex 2026-11-28): a ✅ on a card that runs nothing (e.g. Riley's
      // "Manual (Alex)" fixes) starts that agent's routine now, when it has one.
      if (!action || action === 'None') {
        const agent = text(r.fields[DF.agent]); const title = text(r.fields[DF.title]);
        const card = [text(r.fields[DF.issue]) && `Issue: ${text(r.fields[DF.issue])}`, text(r.fields[DF.fix]) && `Approved fix: ${text(r.fields[DF.fix])}`, text(r.fields[DF.details]) && `Details: ${text(r.fields[DF.details])}`];
        // Alex 2026-12-02: an approved card must never sit with nothing to run. If the work needs a change the agent cannot
        // make itself, it posts the exact steps as a Run Change card that follows this one (it runs on this approval).
        const followUp = `If doing this needs a change in Airtable, EmailBison or an engine job, post it now as ONE "Run Change" card with "follows": "${r.id}" in its Action Input (agents/run-change.md): it runs on this approval, no second tap. Never leave this approved card with nothing done.`;
        const step = agent === 'Riley' ? `Do step 1 of agents/riley-session.md for this now (a manual fix: check whether Alex has done his part, then verify), then the rest of the runbook. ${followUp}` : `Do this now, then the rest of your runbook. ${followUp}`;
        // Talk about a card in chat (2026-11-30): the Agreed line (THE instruction) and its chat go first; none = as before.
        const h = await chatHandoff(db, r.id).catch(() => null);
        await fireAgent(db, cfg, agent, `${text(r.fields[DF.decidedBy]) || 'Alex'} approved: ${title} (Decision ${r.id})`,
          (h ? [handoffText(h), step, ...card] : [...card, step]).filter(Boolean).join('\n'), `decision:${r.id}`);
      }
      finished++;
      continue;
    }
    // A card an agent reopened for a new round (the Onboard card, 2026-11-29: same record, a new quote) has a round in its
    // Action Input: each round is its own run. Every other card: one run per Decision, as before.
    let round = 0;
    try { round = Number(JSON.parse(text(r.fields[DF.actionInput]) || '{}')?.round) || 0; } catch { round = 0; }
    const base = round > 1 ? `decision:${r.id}:r${round}` : `decision:${r.id}`;
    // A card that came back after a clear failure (nothing changed) runs fresh on the next approval (Alex 2026-12-07).
    const tries = Number((await db.query(`SELECT count(*)::int AS n FROM decision_retries WHERE base=$1`, [base]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0]?.n ?? 0);
    const requestId = tries ? `${base}:try${tries + 1}` : base;
    const job = (await db.query(`SELECT id, status, result, error FROM jobs WHERE request_id=$1`, [requestId])).rows[0];
    if (!job) {
      let input: Record<string, unknown>;
      try { input = JSON.parse(text(r.fields[DF.actionInput]) || '{}'); } catch {
        await at.update(DECISIONS, r.id, { [DF.status]: 'Failed', [DF.result]: 'Action Input is not valid JSON: nothing done' });
        await say(':x: Action Input is not valid JSON: nothing done.');
        finished++;
        continue;
      }
      const def = STAGES[kind];
      await enqueue(db, { kind, recordId: r.id, input, requestId, dryRun: cfg.dryRun && !cfg.liveStages.includes(kind), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      await at.update(DECISIONS, r.id, { [DF.result]: 'Queued' });
      started++;
      continue;
    }
    if (!['succeeded', 'failed', 'needs_review'].includes(job.status)) continue;
    const ok = job.status === 'succeeded';
    const msg = ok ? String(job.result?.message ?? 'Done') : `${job.status === 'needs_review' ? 'Needs review' : 'Failed'}: ${job.error ?? 'unknown error'}`;
    // Alex 2026-12-07: "I'm sitting here clicking approve under the impression it's working." A clear failure (the tool
    // said no, nothing changed) puts the card back in his queue with the reason on it; approving again runs it fresh.
    // A failure that may have gone through stays Failed and says to check first: never repeated by itself.
    if (job.status === 'failed' && retrySafe(String(job.error ?? ''))) {
      const why = String(job.error ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 400);
      await db.query(`INSERT INTO decision_retries (request_id, base, decision_rec, error) VALUES ($1,$2,$3,$4) ON CONFLICT (request_id) DO NOTHING`, [requestId, base, r.id, why]);
      const issue = text(r.fields[DF.issue]).replace(/^⚠️ Last try failed[^\n]*\n\n/, '');
      await at.update(DECISIONS, r.id, { [DF.status]: 'Waiting', [DF.result]: `Failed, nothing changed: ${why}. Back in your queue: approve again to retry.`, [DF.issue]: `⚠️ Last try failed, nothing changed: ${why}. Approve again to retry (once it is fixed), or reject.\n\n${issue}` });
      await say(`:x: Failed, nothing changed: ${why}\nThe card is back in your queue: approve again to retry, or reject.`);
      finished++;
      continue;
    }
    const unsure = !ok && !retrySafe(String(job.error ?? ''));
    await at.update(DECISIONS, r.id, { [DF.status]: ok ? 'Done' : 'Failed', [DF.result]: unsure ? `${msg}\nMay have partly gone through: check before trying again. Not retried by itself.` : msg });
    await cardMemory(db, r, ok ? 'Done (approved card ran)' : 'Failed (approved card)', msg);
    await say(`${ok ? ':white_check_mark:' : ':x:'} ${msg}${unsure ? '\n:warning: This may have partly gone through: check it before trying again. It is not retried by itself.' : ''}`);
    finished++;
  }
  return { posted, decided, started, finished };
}

/**
 * A failure that is safe to run again on the next approval: the tool clearly said no and nothing was written. Not safe:
 * an unclear outcome (timeout, network error, server error on a write) or a run that already did some steps ("Done:").
 */
export function retrySafe(error: string): boolean {
  if (!error.trim()) return false;
  if (/^Done:/m.test(error)) return false;
  if (/outcome unknown|may have|not sure|unclear|timed? ?out|timeout|deadline/i.test(error)) return false;
  return true;
}
