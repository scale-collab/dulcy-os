// HQ Decisions: the pending Airtable Decisions (Status New or Waiting) in the Daily Run piles, and
// Approve / Reject exactly as the Daily Run deck does it: Status Approved/Rejected, Decided By,
// Decided At; for "Approve Reply" with an Emails record, Emails Dulcy Reply Agent Human Action is
// set first ("Approve Draft" / "Skip") so the engine's reply sender sends exactly once. The engine's
// decisions loop then runs the approved action, the same as a ✅ in Slack.
import type { AirtableClient, AirtableRecord } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { EMAILS, RA } from '../agents/emailsFields.js';
import { MEMBER_PILES, OWNER_ONLY, OWNER_PILES, PILES, pileFor, type Pile } from './agents.js';
import { findPlaceholders, placeholderProblem } from '../agents/placeholders.js';
import { canonAgent } from '../activity.js';
import type { Db } from '../db/pool.js';
import { lockRefusal } from './cardLock.js';
import { CONTRACT_CARD_ACTION_NAMES } from './contractGuard.js';
import { agentByName } from './agents.js';
// The owning agent remembers what happened to its card (shared memory, Alex 2026-12-11).
import { addMemorySafe } from './agentMemory.js';

export type HqAirtable = Pick<AirtableClient, 'list' | 'get' | 'create' | 'update'>;

export interface DecisionCard {
  id: string; title: string; agent: string; client: string; pile: Pile; status: string;
  isReply: boolean; issue: string; checked: string; fix: string; details: string; action: string; created: string;
  /** Ledger's pay-per-call card for a Wise client (2026-12-02): ✅ needs this invoice's Wise payment link. */
  needsWiseLink?: boolean;
  /** Echo reply cards: the EmailBison thread link and the prospect's latest message (from Details). */
  threadUrl: string; latestMessage: string; canEdit: boolean;
  /** Unfilled placeholders in the reply draft ("[link]", "{{first_name}}"): Send stays off until they are replaced. */
  placeholders: string[];
  /** Alex's "Request changes" notes on this card (HQ round 6), oldest first; filled by withFeedback. */
  feedback?: { text: string; by: string; at: string; routed: string; note: string }[];
  /** Request changes in progress or just ended (Alex 2026-12-02; cardRevise.ts withRevisions): locked while state is 'working'. */
  revision?: { id: number; kind: string; state: string; agent: string; startedAt: string; expectedMs: number; note: string; notes: string };
  /** This card replaces one Alex sent back with notes (cardRevise.ts withRevisions). */
  revisedFrom?: { id: string; notes: string; changes?: string };
}

/** "Thread: <url>" and "Latest message:" / "Their last message:" from a Echo decision's Details. Pure. */
export function replyContext(details: string): { threadUrl: string; latestMessage: string } {
  const url = /^Thread:\s*(https:\/\/\S+)/m.exec(details)?.[1] ?? '';
  const latest = /(?:^|\n)(?:Latest message|Their last message):\s*\n([\s\S]*)$/.exec(details)?.[1]?.trim() ?? '';
  return { threadUrl: url, latestMessage: latest };
}

const text = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
const PENDING = ['New', 'Waiting'];
export const FIELDS = [DF.title, DF.agent, DF.status, DF.client, DF.issue, DF.checked, DF.fix, DF.details, DF.action, DF.actionInput, DF.emailsRecord, DF.decidedBy, DF.decidedAt];
/** Actions that send a message to a prospect: approving them sends text, so the placeholder guard applies. */
const SENDS = ['Approve Reply', 'Send Reply'];
/** The free campaign's email to a prospect (agents/freeCampaign.ts FREE_EMAIL_ACTION; kept literal here to avoid an import loop): Alex's ✅ only (2026-11-29). */
const OWNER_EMAIL_ACTION = 'Email Free Campaign';
/** The Onboard <client> card (agents/onboarding.ts ONBOARD_ACTION): a purchase with its price. Owner only, like money (2026-11-29). */
const ONBOARD_PURCHASE_ACTION = 'Approve Onboarding Purchase';
/** Riley's "switch these n8n workflows off" cards (agents/rileyN8nOff.ts N8N_OFF_ACTION): Alex's ✅ only (2026-11-29). */
const N8N_OFF_ACTION = 'Switch Off n8n Workflows';
/** A list-only lead list an agent asked for in chat (hq/chatPlan.ts START_LIST_ACTION; literal to avoid an import loop): Alex's ✅ only (2026-12-02). */
const START_LIST_ACTION = 'Start List Only';
/** Ledger's PPC send card (agents/ppcBilling.ts PPC.sendAction; literal to avoid an import loop). */
const PPC_SEND_ACTION = 'Send PPC Invoice';
/** A Wise payment link (same rule as ppcBilling.wiseLinkOf), or ''. Pure. */
export function wiseLinkOf(x: unknown): string {
  const t = String(x ?? '').trim();
  return /^https:\/\/(?:www\.)?wise\.com\/pay\/[A-Za-z0-9/_.-]+$/.test(t) && t.length <= 300 ? t : '';
}
function actionInputOf(r: AirtableRecord): Record<string, unknown> {
  try { const j = JSON.parse(text(r.fields[DF.actionInput]) || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

export function toCard(r: AirtableRecord): DecisionCard {
  const f = r.fields;
  const agent = canonAgent(text(f[DF.agent]));
  const isReply = text(f[DF.action]) === 'Approve Reply';
  const ctx = isReply ? replyContext(text(f[DF.details])) : { threadUrl: '', latestMessage: '' };
  return {
    ...ctx, canEdit: isReply && /^rec[A-Za-z0-9]{14}$/.test(text(f[DF.emailsRecord])),
    placeholders: SENDS.includes(text(f[DF.action])) ? findPlaceholders(text(f[DF.fix])) : [],
    id: r.id, title: text(f[DF.title]) || 'Decision', agent, client: text(f[DF.client]).replace(/^Client:\s*/i, ''), pile: pileFor(agent), status: text(f[DF.status]),
    isReply, issue: text(f[DF.issue]), checked: text(f[DF.checked]), fix: text(f[DF.fix]), details: text(f[DF.details]),
    action: text(f[DF.action]), created: r.createdTime ?? '',
    ...(text(f[DF.action]) === PPC_SEND_ACTION && actionInputOf(r).needsWiseLink === true ? { needsWiseLink: true } : {}),
  };
}

/** Pending decisions, oldest first within the pile order (Replies, Campaigns, Fixes, Money, Sales, Content, Orchestrator). */
export async function pendingDecisions(at: Pick<HqAirtable, 'list'>): Promise<DecisionCard[]> {
  const rows = await at.list(DECISIONS, `OR({Status}='New',{Status}='Waiting')`, FIELDS, 300);
  return rows.map(toCard).filter((c) => PENDING.includes(c.status))
    .sort((a, b) => PILES.indexOf(a.pile) - PILES.indexOf(b.pile) || a.created.localeCompare(b.created));
}

/**
 * The pending cards, one shared read for the pages that only show them (Today, Clients, Deliverability, the
 * agents): 15 seconds, dropped at once on a decisions change (hq/live.ts). Today's load read them twice
 * (Today + the Clients source), each a paced Airtable call (2026-11-29). Deciding reads fresh (decide()).
 */
export const DECISIONS_CACHE_MS = 15_000;
let pendingCache: { at: number; data: Promise<DecisionCard[]> } | null = null;
export function cachedPendingDecisions(at: Pick<HqAirtable, 'list'>, now = Date.now()): Promise<DecisionCard[]> {
  if (pendingCache && now - pendingCache.at < DECISIONS_CACHE_MS) return pendingCache.data;
  const data = pendingDecisions(at);
  pendingCache = { at: now, data };
  data.catch(() => { if (pendingCache?.data === data) pendingCache = null; });
  return data;
}
export function _resetDecisionsCache(): void { pendingCache = null; }

export function groupByPile(cards: DecisionCard[], canSeeMoney: boolean): Record<Pile, DecisionCard[]> {
  const out = Object.fromEntries(PILES.map((p) => [p, [] as DecisionCard[]])) as Record<Pile, DecisionCard[]>;
  for (const c of cards) if (canSeeMoney || (MEMBER_PILES.includes(c.pile) && !OWNER_ONLY.includes(c.agent) && c.action !== ONBOARD_PURCHASE_ACTION && c.action !== START_LIST_ACTION && !CONTRACT_CARD_ACTION_NAMES.includes(c.action))) out[c.pile].push(c);
  if (!canSeeMoney) for (const p of PILES) if (!MEMBER_PILES.includes(p)) delete (out as Partial<Record<Pile, DecisionCard[]>>)[p];
  return out;
}

/** approve = ✅ (a reply: send the draft as is) · edited = send the edited reply text · reject = ❌ (a reply: Skip). */
export type Verdict = 'approve' | 'reject' | 'edited';

/** The Emails row's buttons for a reply verdict (the Reply Queue's own fields). HQ Decisions and HQ Inbox both use this. */
export function replyButtons(verdict: Verdict, edited = ''): Record<string, string> {
  return verdict === 'edited'
    ? { [RA.customReply]: edited, [RA.humanAction]: 'Send Edited Reply' }
    : { [RA.humanAction]: verdict === 'approve' ? 'Approve Draft' : 'Skip' };
}

/**
 * Approve or reject one decision. Refuses one that is no longer pending (decided elsewhere).
 * Echo's replies: only the Emails row's buttons are pressed (Approve Draft / Send Edited Reply with the
 * text in Custom Reply / Skip); the engine's reply sender sends and closes the decision.
 */
/** The checks decide() makes before any write (who may decide, still pending), without writing.
 *  The Inbox runs it BEFORE pressing an Emails button, so a refused decision never leaves a pressed
 *  (sending) row behind. null = it may be decided. */
export async function decideRefusal(at: Pick<HqAirtable, 'get'>, id: string, canSeeMoney: boolean, db?: Db): Promise<{ status: number; error: string } | null> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a decision id' };
  const r = await at.get(DECISIONS, id, FIELDS);
  if (!r) return { status: 404, error: 'decision not found' };
  const card = toCard(r);
  if (!canSeeMoney && (card.pile === 'Money' || OWNER_ONLY.includes(card.agent))) return { status: 403, error: 'only the owner decides money and content' };
  if (!canSeeMoney && card.action === OWNER_EMAIL_ACTION) return { status: 403, error: 'only Alex approves an email to a prospect' };
  if (!canSeeMoney && card.action === ONBOARD_PURCHASE_ACTION) return { status: 403, error: 'only Alex approves a purchase' };
  if (!canSeeMoney && card.action === N8N_OFF_ACTION) return { status: 403, error: 'only Alex switches n8n workflows off' };
  if (!canSeeMoney && card.action === START_LIST_ACTION) return { status: 403, error: 'only Alex starts a list from chat' };
  if (!canSeeMoney && CONTRACT_CARD_ACTION_NAMES.includes(card.action)) return { status: 403, error: 'only Alex resends, voids or changes a contract' };
  if (!canSeeMoney && !MEMBER_PILES.includes(card.pile)) return { status: 403, error: 'a member decides only Ada\'s and Echo\'s cards' };
  if (!PENDING.includes(card.status)) return { status: 409, error: `already ${card.status || 'decided'}` };
  // Request changes locks the card until the revised one comes back (Alex 2026-12-02).
  return lockRefusal(db, id);
}

export async function decide(at: Pick<HqAirtable, 'get' | 'update'>, id: string, verdict: Verdict, decidedBy: string, opts: { canSeeMoney: boolean; editedText?: string; wiseLink?: string; db?: Db }, now = new Date()): Promise<{ status: number; error?: string; result?: string; placeholders?: string[]; todo?: { agent: string; title: string; detail: string; client: string } }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a decision id' };
  const r = await at.get(DECISIONS, id, FIELDS);
  if (!r) return { status: 404, error: 'decision not found' };
  const card = toCard(r);
  if (!opts.canSeeMoney && (card.pile === 'Money' || OWNER_ONLY.includes(card.agent))) return { status: 403, error: 'only the owner decides money and content' };
  if (!opts.canSeeMoney && card.action === OWNER_EMAIL_ACTION) return { status: 403, error: 'only Alex approves an email to a prospect' };
  if (!opts.canSeeMoney && card.action === ONBOARD_PURCHASE_ACTION) return { status: 403, error: 'only Alex approves a purchase' };
  if (!opts.canSeeMoney && card.action === N8N_OFF_ACTION) return { status: 403, error: 'only Alex switches n8n workflows off' };
  if (!opts.canSeeMoney && card.action === START_LIST_ACTION) return { status: 403, error: 'only Alex starts a list from chat' };
  if (!opts.canSeeMoney && CONTRACT_CARD_ACTION_NAMES.includes(card.action)) return { status: 403, error: 'only Alex resends, voids or changes a contract' };
  if (!opts.canSeeMoney && !MEMBER_PILES.includes(card.pile)) return { status: 403, error: 'a member decides only Ada\'s and Echo\'s cards' };
  if (!PENDING.includes(card.status)) return { status: 409, error: `already ${card.status || 'decided'}` };
  // Request changes locks the card until the revised one comes back (Alex 2026-12-02): neither Approve nor Reject.
  const locked = await lockRefusal(opts.db, id);
  if (locked) return locked;
  const emailRec = text(r.fields[DF.emailsRecord]);
  let edited = verdict === 'edited' ? String(opts.editedText ?? '').replace(/\r\n/g, '\n').trim() : '';
  if (verdict === 'edited') {
    if (!card.canEdit) return { status: 400, error: 'only a reply draft can be edited' };
    if (!edited || edited.length > 20_000) return { status: 400, error: 'the edited reply is empty or too long' };
    if (edited === card.fix.trim()) { verdict = 'approve'; edited = ''; } // unchanged: send the draft
  }
  // Placeholder guard (Alex 2026-11-27): the exact text that would go out must have none.
  if (verdict !== 'reject' && SENDS.includes(card.action)) {
    let outgoing = edited;
    if (verdict === 'approve') {
      if (card.isReply && /^rec[A-Za-z0-9]{14}$/.test(emailRec)) {
        const row = await at.get(EMAILS, emailRec, [RA.draft]);
        outgoing = text(row?.fields[RA.draft]) || card.fix;
      } else if (card.action === 'Send Reply') {
        try { outgoing = String(JSON.parse(text(r.fields[DF.actionInput]) || '{}').message ?? ''); } catch { outgoing = ''; }
      } else outgoing = card.fix;
    }
    const problem = placeholderProblem(outgoing);
    if (problem) return { status: 422, error: problem[0].toUpperCase() + problem.slice(1) + '.', placeholders: findPlaceholders(outgoing) };
  }
  // Wise clients (Alex 2026-12-02): this invoice's Wise payment link rides on the card into the send step.
  let wiseInput: Record<string, unknown> | null = null;
  if (verdict === 'approve' && card.needsWiseLink) {
    const link = wiseLinkOf(opts.wiseLink);
    if (!link) return { status: 400, error: 'Paste the Wise payment link for this invoice first (https://wise.com/pay/…).' };
    wiseInput = { ...actionInputOf(r), wiseLink: link };
  }
  const status = verdict === 'reject' ? 'Rejected' : 'Approved';
  if (card.isReply && /^rec[A-Za-z0-9]{14}$/.test(emailRec)) {
    // Echo's reply drafts: the same buttons the Reply Queue uses, so the engine sends exactly once.
    await at.update(EMAILS, emailRec, replyButtons(verdict, edited));
  }
  await at.update(DECISIONS, id, { [DF.status]: status, [DF.decidedBy]: decidedBy, [DF.decidedAt]: now.toISOString(), ...(wiseInput ? { [DF.actionInput]: JSON.stringify(wiseInput) } : {}) });
  await addMemorySafe(opts.db, { agent: agentByName(card.agent) ?? 'Ada', source: 'engine', kind: 'did', title: `${decidedBy} ${verdict === 'reject' ? 'rejected' : verdict === 'edited' ? 'approved (edited)' : 'approved'} my card: ${card.title}`, detail: card.fix.slice(0, 400), refs: { decision: id }, at: now });
  // Alex 2026-11-27: approving a card that runs nothing means "go do it": it becomes a task on that agent's list.
  const runsNothing = !card.isReply && (!card.action || card.action === 'None');
  if (verdict === 'approve' && runsNothing && card.fix) {
    return { status: 200, result: status, todo: { agent: card.agent || 'Ada', title: card.title, detail: [card.issue, card.checked && `Checked: ${card.checked}`, `Approved fix: ${card.fix}`].filter(Boolean).join('\n\n'), client: card.client } };
  }
  return { status: 200, result: verdict === 'edited' ? 'Approved (edited)' : status };
}
