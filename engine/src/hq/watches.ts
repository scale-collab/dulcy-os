// Agents watch everything (Alex 2026-11-30): "All these agents should be watching for everything because they're like
// employees. Employees don't just work because I talk to them... I shouldn't have to keep saying all these things."
// And (same day): "IMPORTANT things only, never noise."
//
// This file is the one place that says, for every agent, WHAT it watches, HOW FAST, WHERE Alex hears it, and the
// IMPORTANCE RULES that decide whether something is worth a chat message. HQ shows it on each agent's page
// (Team → <agent> → "<agent> watches"). Every watch: scheduled or event-driven, deduped, idempotent across restarts
// (state in Postgres: hq_watch_state, hq_push_seen, hq_chat_messages.dedupe_key), and it never sends anything itself:
// a reply is a draft card that only Alex's tap sends (chatSend.ts). The one exception: Ada's texts to Alex's own number
// (adaTexts.ts, 2026-12-11), through the urgent-call Twilio setup.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AgentName } from './agents.js';
import { accountHealthIsOn, atlasTasksOn, bounceIsOn, campaignsAreOn, coleIsOn, ledgerCheckIsOn, onboardingIsOn, reconcileIsOn, seanIsOn } from '../instant/jobs.js';
import { adaTextsState } from './urgentQueue.js';

// ---------- importance (the threshold) ----------
/** "Alex is already talking with them": someone from Dulcy wrote in that conversation within this window → stay quiet. */
export const MID_CONVERSATION_MS = 30 * 60_000;

/** The rule list, per agent, in plain words (shown on the agent's page and in engine/GUIDE.md). */
export const IMPORTANCE_RULES: Record<AgentName, string[]> = {
  Ada: [
    'Morning brief on weekdays only; no chat message per event.',
    'Texts you first (SMS) only when something needs you: a card that holds up a send or launch (30 minutes), any other card waiting over 4 working hours, a high-priority, client-facing or money To-do due today, a client message unread for an hour, a task stuck on you over 24 hours, an engine job failing 3+ times in 2 hours.',
    'Never in quiet hours, at most 3 texts a day (ADA_TEXTS_PER_DAY), at most one every 30 minutes (items that come together share one text), each item once, never what an urgent call already covered.',
  ],
  Atlas: [
    'Slack client channels: message Alex only when a client asks something, raises a problem, makes a request, or needs him.',
    'Never for chit-chat, "thanks", FYIs, emoji, the Dulcy team\'s own messages, or internal Dulcy channels.',
    'Stay quiet while Alex (or anyone at Dulcy) is already talking with that client: a Dulcy reply in the thread (or the channel) in the last 30 minutes.',
    'A data question ("how many meetings have we booked this week?"): Atlas looks up the real numbers and drafts the answer with them; when not sure, he says what is unknown.',
    'Urgent call: a SERIOUS client-negative message (upset, a billing dispute, wants to leave, cancel or pause) in a client Slack channel or a client\'s email. Routine notes ("today\'s call no-showed") never call.',
  ],
  Scribe: ['No watch of its own: works on Atlas\'s hand-offs.'],
  Scout: ['No watch of its own: works on Atlas\'s hand-offs.'],
  Echo: ['EmailBison prospect replies stay in Decisions (no chat message per reply).'],
  Riley: ['System errors only: n8n and Make errors (once per error group), the error check itself running late.'],
  Cole: [
    'Gmail: only real sales emails that need Alex: a prospect\'s question, a reply on a proposal or contract, a meeting invite or change; with a drafted reply.',
    'Never for FYIs, "thanks", newsletters, receipts, notifications, automated mail or our own sends.',
    'Stay quiet while Alex is mid-conversation: he wrote in that thread in the last 30 minutes.',
    'Close: a new incoming email, SMS or call on an open deal.',
  ],
  Ledger: ['Money only: a new invoice, a payment received, a client not paying or overdue, a failed charge.', 'Payroll: one Wise Pay card on the pay date; nothing is paid before Alex taps Pay.'],
  Sienna: ['Friday ideas and scripts on approval; no chat message per event.'],
};

export interface Importance { post: boolean; why: string }
/** Dulcy wrote in the conversation within the last 30 minutes. Pure. */
export const midConversation = (lastDulcyAt: number | null | undefined, now: number) => !!lastDulcyAt && now - lastDulcyAt >= -60_000 && now - lastDulcyAt < MID_CONVERSATION_MS;

/** What a sales email is (the classifier's answer). */
export const GMAIL_CATEGORIES = ['prospect_question', 'proposal_reply', 'contract_reply', 'meeting', 'client_request', 'fyi', 'thanks', 'not_sales'] as const;
export type GmailCategory = (typeof GMAIL_CATEGORIES)[number];
const GMAIL_IMPORTANT: GmailCategory[] = ['prospect_question', 'proposal_reply', 'contract_reply', 'meeting', 'client_request'];
/** Cole's Gmail threshold. Pure. */
export function gmailImportance(x: { category: GmailCategory; needsAlex: boolean; lastAlexAt?: number | null; now: number }): Importance {
  if (!GMAIL_IMPORTANT.includes(x.category)) return { post: false, why: `not important: ${x.category.replace('_', ' ')}` };
  if (midConversation(x.lastAlexAt, x.now)) return { post: false, why: 'Alex replied in this thread in the last 30 minutes' };
  if (!x.needsAlex && x.category !== 'meeting') return { post: false, why: 'does not need Alex' };
  return { post: true, why: x.category.replace('_', ' ') };
}

/** What a client's Slack message is (the classifier's answer). */
export const SLACK_CATEGORIES = ['question', 'data_question', 'problem', 'request', 'needs_alex', 'fyi', 'chit_chat', 'thanks'] as const;
export type SlackCategory = (typeof SLACK_CATEGORIES)[number];
const SLACK_IMPORTANT: SlackCategory[] = ['question', 'data_question', 'problem', 'request', 'needs_alex'];
/** Atlas's Slack threshold. Pure. */
export function slackImportance(x: { category: SlackCategory; lastDulcyAt?: number | null; now: number }): Importance {
  if (!SLACK_IMPORTANT.includes(x.category)) return { post: false, why: `not important: ${x.category.replace('_', ' ')}` };
  if (midConversation(x.lastDulcyAt, x.now)) return { post: false, why: 'Dulcy is already talking with them (a reply in the last 30 minutes)' };
  return { post: true, why: x.category.replace('_', ' ') };
}

/** Money events Ledger tells Alex about. Anything else: nothing. */
export const LEDGER_EVENTS = ['invoice_new', 'payment_received', 'overdue', 'charge_failed'] as const;
export type LedgerEvent = (typeof LEDGER_EVENTS)[number];
export function ledgerImportance(kind: string): Importance {
  return (LEDGER_EVENTS as readonly string[]).includes(kind) ? { post: true, why: kind.replace('_', ' ') } : { post: false, why: `not a money event Alex wants: ${kind}` };
}

// ---------- state (Postgres) ----------
export interface WatchState { cursor: string; lastCheckAt: string | null; lastOkAt: string | null; lastError: string }
export async function getWatchState(db: Db, name: string): Promise<WatchState | null> {
  const r = (await db.query(`SELECT cursor, last_check_at, last_ok_at, last_error FROM hq_watch_state WHERE name=$1`, [name])).rows[0];
  return r ? { cursor: String(r.cursor ?? ''), lastCheckAt: r.last_check_at ? new Date(r.last_check_at).toISOString() : null, lastOkAt: r.last_ok_at ? new Date(r.last_ok_at).toISOString() : null, lastError: String(r.last_error ?? '') } : null;
}
/** Record a look: the new cursor (unchanged when undefined), and ok or the error (short, never a secret). */
export async function setWatchState(db: Db, name: string, x: { cursor?: string; error?: string }, now = new Date()): Promise<void> {
  const err = x.error ? String(x.error).replace(/(bearer|token|key|secret)[=:\s]+\S+/gi, '$1 ***').slice(0, 300) : '';
  await db.query(
    `INSERT INTO hq_watch_state (name, cursor, last_check_at, last_ok_at, last_error, updated_at)
     VALUES ($1, COALESCE($2::text,''), $3::timestamptz, CASE WHEN $4::text='' THEN $3::timestamptz END, $4::text, $3::timestamptz)
     ON CONFLICT (name) DO UPDATE SET cursor=COALESCE($2::text, hq_watch_state.cursor), last_check_at=$3::timestamptz,
       last_ok_at=CASE WHEN $4::text='' THEN $3::timestamptz ELSE hq_watch_state.last_ok_at END, last_error=$4::text, updated_at=$3::timestamptz`,
    [name, x.cursor ?? null, now, err]);
}
/** Claim one item for a watch: true the first time ever (then it is never handled again, across restarts). */
export async function claimItem(db: Db, key: string, now = new Date()): Promise<boolean> {
  const r = await db.query(`INSERT INTO hq_push_seen (key, seen_at) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING key`, [String(key).slice(0, 300), now]);
  return (r.rowCount ?? 0) > 0;
}
/** Mark items seen without handling them (a watch's first look: what was already there is never messaged). */
export async function markSeen(db: Db, keys: string[], now = new Date()): Promise<void> {
  if (!keys.length) return;
  await db.query(`INSERT INTO hq_push_seen (key, seen_at) SELECT x, $2 FROM unnest($1::text[]) AS x ON CONFLICT (key) DO NOTHING`, [keys.map((k) => String(k).slice(0, 300)), now]);
}
export async function isSeen(db: Db, key: string): Promise<boolean> {
  return ((await db.query(`SELECT 1 FROM hq_push_seen WHERE key=$1`, [String(key).slice(0, 300)])).rowCount ?? 0) > 0;
}

// ---------- the registry ----------
export interface WatchCtx { cfg: Config; gmailConnected: boolean }
export interface WatchDef {
  id: string;
  agent: AgentName;
  /** What it watches ("Gmail (sales)"). */
  source: string;
  /** What it does with it, in one line. */
  does: string;
  /** How fast Alex hears it. */
  speed: string;
  /** Where Alex hears it. */
  where: 'Chat' | 'Decisions' | 'Chat + Decisions' | 'Today' | 'Team page' | 'Slack (check channel)' | 'Text (SMS)' | 'Chat + phone call';
  /** The state row(s) that say when it last looked (hq_watch_state name, or a hq_push_watch name prefixed "push:"). */
  stateName?: string;
  /** Only the owner sees this line (Alex's own mailbox, money). */
  ownerOnly?: boolean;
  /** On, or off and why (the setting or connection that is missing). */
  status: (c: WatchCtx) => { on: boolean; why: string };
}
const on = (ok: boolean, why: string) => ({ on: ok, why: ok ? '' : why });

export const WATCHES: WatchDef[] = [
  { id: 'ada-brief', agent: 'Ada', source: 'Every agent\'s work, Decisions and campaigns', does: 'The morning brief: what moved, what waits on you.', speed: `weekdays at the brief hour`, where: 'Today', status: ({ cfg }) => on(cfg.adaBriefOn, 'ADA_BRIEF=on is not set') },
  { id: 'ada-texts', agent: 'Ada', source: 'Cards, To-do, client messages, stuck tasks and failing jobs', does: 'Texts you first when something needs you: a card holding up a send or launch, a card waiting over 4 working hours, a client message unread for an hour, something stuck. One line per item with the HQ link.', speed: 'every 2 minutes; quiet hours, 3 a day, one text per 30 minutes', where: 'Text (SMS)', stateName: 'ada-texts', ownerOnly: true,
    status: ({ cfg }) => { const s = adaTextsState(cfg); return on(s.on, s.reason); } },

  { id: 'atlas-slack', agent: 'Atlas', source: 'Slack client channels', does: 'A client asks, has a problem, a request or needs you → who, what they said, what is needed, a suggested reply (posted only on your tap). A client upset, disputing a bill or wanting to leave also calls you (urgent call).', speed: 'within seconds with Slack events, else every few minutes', where: 'Chat + phone call', stateName: 'atlas-slack-events',
    status: ({ cfg }) => on(cfg.atlasSlackOn && !!cfg.slackBotToken && !!cfg.airtableApiKey, !cfg.slackBotToken ? 'no SLACK_BOT_TOKEN' : !cfg.airtableApiKey ? 'no database connection (the client channels are on the client records → Slack Channel)' : 'ATLAS_SLACK=off') },
  { id: 'atlas-60', agent: 'Atlas', source: 'Campaigns past 60% sent', does: 'Plans the next campaign for the client (Campaign Center).', speed: 'on every campaign change, plus a sweep', where: 'Decisions', status: ({ cfg }) => on(campaignsAreOn(cfg) || atlasTasksOn(cfg), 'ATLAS_CAMPAIGNS=on is not set') },
  { id: 'atlas-bounce', agent: 'Atlas', source: 'Bounces (EmailBison)', does: 'Over 2.5% = watch; over 4% = the campaign is paused and you get an urgent alert.', speed: 'on every bounce webhook', where: 'Decisions', status: ({ cfg }) => on(bounceIsOn(cfg), 'the bounce check is off (BOUNCE_CHECK)') },
  { id: 'atlas-health', agent: 'Atlas', source: 'Inbox health and placement', does: 'Inboxes in spam, warm-up off: the fix card.', speed: 'on every placement result', where: 'Decisions', status: ({ cfg }) => on(accountHealthIsOn(cfg), 'ACCOUNT_HEALTH is off') },
  { id: 'atlas-onboarding', agent: 'Atlas', source: 'New clients (signed, paid, form)', does: 'Prepares onboarding.', speed: 'on the event', where: 'Today', status: ({ cfg }) => on(onboardingIsOn(cfg), 'ATLAS_ONBOARDING=on is not set') },

  { id: 'echo-replies', agent: 'Echo', source: 'EmailBison prospect replies', does: 'Drafts every reply for approval (Decisions / Inbox). No chat message per reply.', speed: 'on every reply webhook', where: 'Decisions', status: ({ cfg }) => on(seanIsOn(cfg), 'Echo is off (SEAN)') },
  { id: 'echo-reconcile', agent: 'Echo', source: 'The reply check (no lost replies)', does: 'Finds replies the intake missed.', speed: 'after each reply', where: 'Decisions', status: ({ cfg }) => on(reconcileIsOn(cfg), 'the reply check is off') },

  { id: 'riley-errors', agent: 'Riley', source: 'n8n and Make errors', does: 'One message per new error group, then the fix in Decisions → Fixes.', speed: 'on every error webhook, and at least every 15 minutes', where: 'Chat + Decisions', stateName: 'push:riley-n8n',
    status: ({ cfg }) => on(cfg.rileyOn && (!!cfg.n8nApiKey || !!cfg.hookSecrets?.n8n || !!cfg.hookSecrets?.make), !cfg.rileyOn ? 'RILEY=on is not set' : 'n8n is not connected (N8N_API_KEY or the n8n webhook secret)') },
  { id: 'riley-engine', agent: 'Riley', source: 'Failed engine runs', does: 'Shows on the agent\'s Team page; a "System errors" push.', speed: 'as it happens', where: 'Team page', status: () => on(true, '') },

  { id: 'cole-gmail', agent: 'Cole', source: 'Your Gmail (sales)', does: 'A real sales email that needs you → who, what they said, what they need, a drafted reply in the same Gmail thread (sent only on your tap); meeting invites with prep. A client\'s email that is upset, disputes a bill or wants to leave goes to Atlas and calls you (urgent call).', speed: 'every 2 minutes', where: 'Chat', stateName: 'cole-gmail', ownerOnly: true,
    status: ({ cfg, gmailConnected }) => on(cfg.coleGmailOn && gmailConnected && !!cfg.hqSessionSecret, !cfg.coleGmailOn ? 'COLE_GMAIL=off' : !gmailConnected ? 'Gmail is not connected (Notifications & settings → Connect Gmail)' : 'HQ is off') },
  { id: 'cole-close', agent: 'Cole', source: 'Close (incoming email, SMS, calls on open deals)', does: 'Who, what they said, the deal, a suggested reply.', speed: 'every 10 minutes', where: 'Chat', stateName: 'push:agent-close-inbound',
    status: ({ cfg }) => on(!!cfg.closeApiKey && cfg.coleInboundOn, !cfg.closeApiKey ? 'no CLOSE_API_KEY' : 'COLE_INBOUND=off') },
  { id: 'cole-calls', agent: 'Cole', source: 'Sales calls (Fathom)', does: 'Reviews each call: score, fixes, a follow-up draft.', speed: 'when the recording is ready', where: 'Chat + Decisions', status: ({ cfg }) => on(coleIsOn(cfg), 'COLE=on and FATHOM_API_KEY are needed') },

  { id: 'ledger-money', agent: 'Ledger', source: 'Xero invoices and payments', does: 'Money only: a new invoice, a payment received, an invoice overdue (one message per look). Failed charges: not visible yet (no payment processor connected).', speed: 'every 15 minutes', where: 'Chat', stateName: 'ledger-money', ownerOnly: true,
    status: ({ cfg }) => on(cfg.ledgerOn && !!cfg.xeroClientId, !cfg.ledgerOn ? 'LEDGER=on is not set' : 'Xero is not set up (XERO_CLIENT_ID, then xero-connect)') },
  { id: 'ledger-payroll', agent: 'Ledger', source: 'Payroll (the PM payroll task, or every 14 days)', does: 'On the pay date: one Wise Pay card (amount, who, date). Only your tap pays, once; then the PM task is marked done.', speed: 'hourly from 7 AM New York', where: 'Chat', ownerOnly: true,
    status: ({ cfg }) => on(cfg.payrollOn && !!cfg.wiseApiToken && !!cfg.wisePayrollRecipientId, !cfg.payrollOn ? 'PAYROLL=off' : !cfg.wiseApiToken ? 'no WISE_API_TOKEN (the card still comes, and says what is missing)' : 'no WISE_PAYROLL_RECIPIENT_ID') },
  { id: 'ledger-ppc', agent: 'Ledger', source: 'Pay-per-call clients\' booked meetings and call feedback', does: 'On each client\'s billing day (from the agreement): a Xero draft and one card with the calls, the no-shows and the unqualified ones. Nothing is sent before your ✅.', speed: 'hourly', where: 'Decisions', ownerOnly: true,
    status: ({ cfg }) => on(cfg.ppcBillingOn && !!cfg.xeroClientId, !cfg.ppcBillingOn ? 'PPC_BILLING is off (ppc-billing still prints a dry run)' : 'Xero is not set up (XERO_CLIENT_ID, then xero-connect)') },
  { id: 'ledger-report', agent: 'Ledger', source: 'Xero, Mercury and the finance tables', does: 'The weekly money report and the daily prep.', speed: 'Saturdays; prep daily', where: 'Today', ownerOnly: true, status: ({ cfg }) => on(cfg.ledgerOn, 'LEDGER=on is not set') },
  { id: 'ledger-check', agent: 'Ledger', source: 'Purchase questions (Slack check channel)', does: 'Yes / no on a purchase.', speed: 'on the Slack message', where: 'Slack (check channel)', ownerOnly: true, status: ({ cfg }) => on(ledgerCheckIsOn(cfg), 'LEDGER_CHECK is off') },

  { id: 'sienna-content', agent: 'Sienna', source: 'Content ideas and approvals', does: 'Friday ideas; a script as soon as you approve one.', speed: 'Fridays; on approval', where: 'Decisions', ownerOnly: true, status: ({ cfg }) => on(cfg.siennaOn, 'SIENNA=on is not set') },
];

export interface WatchLine { id: string; agent: AgentName; source: string; does: string; speed: string; where: string; on: boolean; why: string; lastCheck: string | null; lastError: string }
/** The registry with each watch's state (for HQ). Members never see owner-only lines. */
export async function watchLines(db: Db, cfg: Config, opts: { agent?: AgentName; owner: boolean }): Promise<{ lines: WatchLine[]; rules: string[] }> {
  const gmailConnected = ((await db.query(`SELECT 1 FROM hq_gmail WHERE id=1`)).rowCount ?? 0) > 0;
  const defs = WATCHES.filter((w) => (!opts.agent || w.agent === opts.agent) && (opts.owner || !w.ownerOnly));
  const names = defs.map((d) => d.stateName).filter((n): n is string => !!n);
  const states = new Map<string, { at: string | null; err: string }>();
  const plain = names.filter((n) => !n.startsWith('push:'));
  const push = names.filter((n) => n.startsWith('push:')).map((n) => n.slice(5));
  if (plain.length) for (const r of (await db.query(`SELECT name, last_check_at, last_error FROM hq_watch_state WHERE name = ANY($1)`, [plain])).rows) states.set(String(r.name), { at: r.last_check_at ? new Date(r.last_check_at).toISOString() : null, err: String(r.last_error ?? '') });
  if (push.length) for (const r of (await db.query(`SELECT name, last_run_at FROM hq_push_watch WHERE name = ANY($1)`, [push])).rows) states.set(`push:${r.name}`, { at: r.last_run_at ? new Date(r.last_run_at).toISOString() : null, err: '' });
  const lines = defs.map((d) => {
    const s = d.status({ cfg, gmailConnected });
    const st = d.stateName ? states.get(d.stateName) : undefined;
    return { id: d.id, agent: d.agent, source: d.source, does: d.does, speed: d.speed, where: d.where, on: s.on, why: s.why, lastCheck: st?.at ?? null, lastError: st?.err ?? '' };
  });
  return { lines, rules: opts.agent ? IMPORTANCE_RULES[opts.agent] : Object.values(IMPORTANCE_RULES).flat() };
}

/** "Cole watches: Your Gmail (sales), Close (…), Sales calls (Fathom)." Pure. */
export function watchSummary(agent: AgentName, owner = true): string {
  const list = WATCHES.filter((w) => w.agent === agent && (owner || !w.ownerOnly)).map((w) => w.source);
  return list.length ? `${agent} watches: ${list.join(', ')}.` : `${agent} has no watch of its own.`;
}
