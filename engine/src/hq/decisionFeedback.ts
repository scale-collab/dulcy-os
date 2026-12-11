// HQ Decisions "Request changes" (Alex, 2026-11-28, round 6): "a way to answer a card with feedback
// that goes back to the agent, besides Approve / Later / Reject".
//
// Where Alex's text is kept: the Airtable Decisions table has no notes/feedback field (checked
// 2026-11-28: Title, Agent, Status, Client, Issue, Checked, Fix, Details, Action, Action Input, Slack
// Channel/TS, Decided By/At, Result, Emails Record; Status = New, Waiting, Approved, Rejected, Done,
// Failed: no "Changes requested"). So the text lives in Postgres (hq_decision_feedback) by Decision
// record and shows on the card; no Airtable field is invented.
//
// Where it goes (the instant way the engine already uses for that agent):
//   - Atlas's approval 1 (campaign plan): the plan goes back to "planning" with the notes; atlas.plan
//     re-plans at once (same Campaign record, a new lead list for the new targeting). The old card is
//     closed (Rejected, Result "Changes requested: …"); the revised plan comes back as a new card.
//   - Scribe's approval 2 (copy + list): the same as the plan's "Rewrite copy with notes": Scribe
//     rewrites, approval 2 comes back as a new card (the old one is closed).
//   - Atlas's free campaign email to the prospect (Alex 2026-11-29): Atlas redrafts it with the notes (an email
//     address in them is the recipient; the rest rewrites the note and the ask). The old card is closed; the
//     new draft comes back as a new card. Nothing is sent.
//   - "Start List Only" (Alex 2026-12-02): one small Claude call revises client / name / brief / leads from the notes
//     and a new card is made the way start_list makes it (cardRevise.ts).
//   - An agent with its own routine and a card whose action must be redone (Riley's n8n patch): a task on its HQ list
//     with the notes, which starts the routine at once; the card stays locked until that agent posts the revised card.
//   - Every other card: one Claude call rewrites the card's text; Action and Action Input are kept unchanged.
//   - Echo's reply cards: not here; the reply is edited under "Your reply" and sent.
// Every card works the same since 2026-12-02 (Alex: "they should all just work the same"): the card is LOCKED from the
// moment the notes are sent (no Approve / Reject, server-side too: cardLock.ts) and shows "<agent> is making the
// changes…" with a time left; the revised card then replaces it (old → new link, hq_card_revisions; cardRevise.ts).
// Since 2026-12-07 (Alex: "why can't it just update the card … make sure the card change is universal") every card
// action has a revise path that re-plans what approving RUNS (cardReplan.ts ACTION_REVISE); the engine revisers update
// the SAME card (text and Action Input); only the plan / copy / email / settings pipelines and the routines that must
// re-read live systems (Riley's n8n, Ledger's Xero billing) come back as a new card.
// Nothing is sent, launched or spent by pressing it, beyond the re-plan / rewrite AI calls.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqUser } from './auth.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { FIELDS, toCard, type DecisionCard, type HqAirtable } from './decisions.js';
import { OWNER_ONLY } from './agents.js';
import { pressPlanAction } from './centerActions.js';
import { fixIt } from './fixIt.js';
import { SETUP_ACTION, replierChanges } from '../agents/replierSetup.js';
import { fireConfigured } from '../agents/fire.js';
import { lockedText } from './cardLock.js';
import { DEFAULT_MS, defaultAsk, estimateMs, startRevision, viewOf, workingRevision, type RevKind, type RevisionView } from './cardRevise.js';
import { ACTION_REVISE as ACTION_WAYS, reviseWayFor } from './cardReplan.js';

export const FEEDBACK_MIN = 3;
export const FEEDBACK_MAX = 4_000;
const PENDING = ['New', 'Waiting'];
const isRec = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);

export type Routed = 'plan' | 'copy' | 'task' | 'settings' | 'email' | 'revise';
export interface ChangesResult {
  status: number; error?: string;
  /** Where the notes went, in plain words for the toast and the card. */
  routed?: Routed; note?: string;
  /** true = the card is closed in Airtable already (the plan's own path); false = it stays open (locked) until the revised card replaces it. */
  closed?: boolean;
  /** Every card since 2026-12-02: locked (no Approve / Reject) until the revised card comes back. */
  locked?: boolean;
  revision?: RevisionView;
  feedback?: { text: string; by: string; at: string; routed: string; note: string };
}

/** Alex's notes as stored: line breaks kept, spaces tidied; null = too short or too long. Pure. */
export function cleanFeedback(x: unknown): string | null {
  const t = String(x ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return t.length < FEEDBACK_MIN || t.length > FEEDBACK_MAX ? null : t;
}

/** The task detail an agent gets: Alex's notes first, then the card as it stands (cut to fit). Pure. */
export function changesDetail(card: Pick<DecisionCard, 'id' | 'title' | 'issue' | 'checked' | 'fix'>, text: string): string {
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  return [
    `Alex requested changes on Decision ${card.id} ("${card.title}"):`,
    text,
    '',
    'The card as it stands:',
    card.issue && `Issue: ${cut(card.issue, 300)}`,
    card.checked && `Checked: ${cut(card.checked, 400)}`,
    card.fix && `Proposed: ${cut(card.fix, 400)}`,
    '',
    `Revise the proposal so it does what he asked, then post it as a NEW Decision card (same client, short lines, one fact per line, numbers as digits) with the line "Revises: ${card.id}" in its Details. Do not change or close the old card: HQ keeps it locked, closes it and shows yours in its place. Say in your report what you changed.`,
  ].filter((l): l is string => typeof l === 'string').join('\n').replace(/\n{3,}/g, '\n\n');
}

async function save(db: Db, rec: string, agent: string, text: string, by: string, routed: Routed, note: string) {
  const r = (await db.query(`INSERT INTO hq_decision_feedback (decision_rec, agent, text, by_name, routed, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at`, [rec, agent, text, by, routed, note])).rows[0];
  return { id: Number(r.id), feedback: { text, by, at: new Date(r.created_at).toISOString(), routed, note } };
}

/**
 * Request changes on one pending Decision. `user` decides who may: the same rules as Approve / Reject
 * (money and content are owner only); campaign plans and copy are owner only (their buttons are).
 */
export async function requestChanges(d: { at: HqAirtable; db: Db; cfg: Config; user: HqUser; owner: boolean }, id: string, body: any, now = new Date()): Promise<ChangesResult> {
  if (!isRec(id)) return { status: 400, error: 'not a decision id' };
  const text = cleanFeedback(body?.text);
  if (text === null) return { status: 400, error: `Write what should change (${FEEDBACK_MIN} to ${FEEDBACK_MAX.toLocaleString('en-US')} characters).` };
  const r = await d.at.get(DECISIONS, id, FIELDS);
  if (!r) return { status: 404, error: 'decision not found' };
  const card = toCard(r);
  if (!d.owner && (card.pile === 'Money' || OWNER_ONLY.includes(card.agent))) return { status: 403, error: 'only the owner decides money and content' };
  if (!PENDING.includes(card.status)) return { status: 409, error: `already ${card.status || 'decided'}` };
  if (card.isReply) return { status: 400, error: 'For a reply, change the text under "Your reply" and send it, or skip it.' };
  if (await workingRevision(d.db, id)) return { status: 409, error: lockedText(card.agent) };
  const by = d.user.name || 'Alex';
  const result = (s: string) => `Changes requested by ${by}: ${s}`.slice(0, 2000);
  /** Lock the card: one revision row (a second Request changes on it meanwhile is refused above). */
  const lock = async (kind: RevKind, agent: string, ref: Record<string, unknown> = {}, done?: string | null): Promise<{ locked: boolean; revision?: RevisionView }> => {
    const row = await startRevision(d.db, { rec: id, kind, agent, notes: text, by, card, ref, done: done ?? null });
    if (!row || row.state !== 'working') return { locked: false };
    return { locked: true, revision: viewOf(row, await estimateMs(d.db, kind).catch(() => DEFAULT_MS[kind])) };
  };

  // Atlas's plan (approval 1) or Scribe's copy (approval 2): the plan's own way back.
  const plan = (await d.db.query(`SELECT id, state, decision_rec, decision2_rec FROM campaign_plans WHERE (decision_rec=$1 AND state IN ('approval1','approval_contacts')) OR (decision2_rec=$1 AND state='approval2') ORDER BY id DESC LIMIT 1`, [id])).rows[0];
  if (plan) {
    if (!d.owner) return { status: 403, error: 'only the owner changes campaign plans and copy' };
    if (plan.state === 'approval1' || plan.state === 'approval_contacts') {
      // The plan first (so the pipeline never reads the closed card as a ❌), then the card.
      const u = await d.db.query(`UPDATE campaign_plans SET state='planning', plan_round=plan_round+1, plan_feedback=right(concat_ws(E'\n\n', NULLIF(plan_feedback, ''), 'Round ' || (plan_round + 1) || ': ' || $2), 8000), plan_error=NULL, updated_at=now() WHERE id=$1 AND state IN ('approval1','approval_contacts') AND decision_rec=$3 RETURNING plan_round`, [plan.id, text, id]);
      if (!u.rowCount) return { status: 409, error: 'The plan moved on meanwhile: reload.' };
      const note = `Atlas re-plans with your changes (round ${u.rows[0].plan_round}); the revised plan and a new first-100 sample come back as a new card.`;
      await d.at.update(DECISIONS, id, { [DF.status]: 'Rejected', [DF.decidedBy]: by, [DF.decidedAt]: now.toISOString(), [DF.result]: result(text) });
      const s = await save(d.db, id, card.agent || 'Atlas', text, by, 'plan', note);
      return { status: 200, routed: 'plan', note, closed: true, ...(await lock('plan', card.agent || 'Atlas', { planId: Number(plan.id) })), feedback: s.feedback };
    }
    // approval 2: Scribe's rewrite with notes (it closes the old card itself).
    const p = await pressPlanAction(d.at, d.db, d.cfg, Number(plan.id), { action: 'rewrite', notes: text, confirm: true }, by, d.owner);
    if (p.status !== 200) return { status: p.status, error: String((p.body as any).error ?? 'not saved') };
    await d.at.update(DECISIONS, id, { [DF.result]: result(text) }).catch(() => null);
    const note = String((p.body as any).message ?? 'Atlas has Scribe rewrite the copy with your notes; approval 2 comes back as a new card.');
    const s = await save(d.db, id, card.agent || 'Atlas', text, by, 'copy', note);
    return { status: 200, routed: 'copy', note, closed: true, ...(await lock('copy', card.agent || 'Scribe', { planId: Number(plan.id) })), feedback: s.feedback };
  }

  // Atlas's free campaign email to the prospect (Alex 2026-11-29): redrafted with the notes, a new card comes back.
  const free = (await d.db.query(`SELECT id FROM campaign_plans WHERE decision2_rec=$1 AND state='prospect_email' ORDER BY id DESC LIMIT 1`, [id])).rows[0];
  if (free) {
    if (!d.owner) return { status: 403, error: 'only the owner changes the email to a prospect' };
    // The plan first (so the pipeline never reads the closed card as a ❌), then the card.
    const u = await d.db.query(`UPDATE campaign_plans SET state='prospect_draft', prospect_feedback=$2, updated_at=now() WHERE id=$1 AND state='prospect_email' AND decision2_rec=$3`, [free.id, text, id]);
    if (!u.rowCount) return { status: 409, error: 'The plan moved on meanwhile: reload.' };
    const note = `Atlas redrafts the email with your changes; it comes back as a new card. Nothing is sent.`;
    await d.at.update(DECISIONS, id, { [DF.status]: 'Rejected', [DF.decidedBy]: by, [DF.decidedAt]: now.toISOString(), [DF.result]: result(text) });
    const s = await save(d.db, id, card.agent || 'Atlas', text, by, 'email', note);
    return { status: 200, routed: 'email', note, closed: true, ...(await lock('email', card.agent || 'Atlas', { planId: Number(free.id) })), feedback: s.feedback };
  }

  // Atlas's new-client AI reply settings (2026-11-28): the notes (and the HQ form's values) make the next round at once;
  // the old card is closed and the revised settings come back as a new card. Automatic sending stays off.
  if (card.action === SETUP_ACTION) {
    if (!d.owner) return { status: 403, error: 'only the owner changes a client\'s AI reply settings' };
    let draftId = 0; try { draftId = Number(JSON.parse(String((r.fields as any)[DF.actionInput] ?? '{}')).draftId) || 0; } catch { draftId = 0; }
    const own = (await d.db.query(`SELECT id FROM replier_drafts WHERE decision_rec=$1 AND state='posted' ORDER BY id DESC LIMIT 1`, [id])).rows[0];
    if (!own || (draftId && Number(own.id) !== draftId)) return { status: 409, error: 'This settings card moved on meanwhile: reload.' };
    const c = await replierChanges({ db: d.db, at: d.at }, Number(own.id), text, body?.values, by);
    if (c.status !== 200) return { status: c.status, error: c.error };
    await d.at.update(DECISIONS, id, { [DF.status]: 'Rejected', [DF.decidedBy]: by, [DF.decidedAt]: now.toISOString(), [DF.result]: result(text) });
    const s = await save(d.db, id, card.agent || 'Atlas', text, by, 'settings', c.note ?? '');
    // The new settings card exists already: the revision is done at once (old → new link).
    await lock('settings', card.agent || 'Atlas', { draftId: Number(own.id) }, /^rec[A-Za-z0-9]{14}$/.test(String(c.decision ?? '')) ? String(c.decision) : null);
    return { status: 200, routed: 'settings', note: c.note, closed: true, locked: false, feedback: s.feedback };
  }

  // The one "Replace N domains?" card (Alex 2026-12-06: "what if I want to replace 25"): a number narrows it to the N
  // worst at once (the same card updates, stays open; nothing is bought until ✅).
  if (card.action === 'Approve Purchase' && d.owner) {
    const rb = await import('../stages/replaceBatch.js');
    const k = rb.countFromNotes(text);
    if (k > 0 && rb.batchInput((r.fields as any)[DF.actionInput])) {
      const { createAirtableClient } = await import('../providers/airtable.js');
      const at = createAirtableClient({ apiKey: d.cfg.airtableApiKey, baseId: d.cfg.airtableBaseId, baseUrl: d.cfg.airtableBaseUrl });
      const x = await rb.syncReplaceCard(at, d.db, { count: k, cfg: d.cfg });
      const note = x.domains ? `The card now covers the ${x.take} worst of ${x.domains} domains. ✅ to replace those; the rest come back on a new card.` : 'Nothing is waiting to be replaced any more.';
      const s = await save(d.db, id, card.agent || 'Ledger', text, by, 'task', note);
      return { status: 200, routed: 'task', note, closed: !x.domains, locked: false, feedback: s.feedback };
    }
  }

  // Atlas's Onboard <client> card (2026-11-29): "Domains: 40" sets the package; Atlas re-quotes (free) and the SAME card
  // updates (it stays open). Any other note goes to Atlas's list like every other card (below).
  if (card.action === 'Approve Onboarding Purchase' && d.owner) {
    const { packageLine, onboardingAction } = await import('../agents/onboarding.js');
    const n = packageLine(text);
    let oid = 0; try { oid = Number(JSON.parse(String((r.fields as any)[DF.actionInput] ?? '{}')).onboardingId) || 0; } catch { oid = 0; }
    const row = n && oid ? (await d.db.query(`SELECT ws_rec FROM client_onboarding WHERE id=$1`, [oid])).rows[0] : null;
    if (n && row) {
      const a = await onboardingAction(d.db, d.cfg, String(row.ws_rec), { action: 'package', domains: n }, by);
      if (a.status !== 200) return { status: a.status, error: a.error };
      const note = `${a.message ?? 'Package changed; Atlas re-quotes and this card updates.'} The card is locked until the new quote is on it.`;
      const s = await save(d.db, id, card.agent || 'Atlas', text, by, 'task', note);
      return { status: 200, routed: 'task', note, closed: false, ...(await lock('inplace', card.agent || 'Atlas', { onboardingId: oid })), feedback: s.feedback };
    }
  }

  // Sienna's weekly stories card (Alex 2026-12-11: "if I say on Sunday… she comes back to me only editing Sunday's"): the
  // days the notes name are rewritten (none named = the whole week); this same card updates when they are back.
  if (card.action === 'Approve Story Week') {
    if (!d.owner) return { status: 403, error: 'only Alex changes the week\'s stories' };
    let input: Record<string, unknown> = {};
    try { input = JSON.parse(String((r.fields as any)[DF.actionInput] ?? '{}')); } catch { input = {}; }
    const { reviseWeek } = await import('./storyWeek.js');
    const { contentJobActive, startContentJob } = await import('./contentJobs.js');
    const engine = { start: (kind: any, vid: string, inp?: Record<string, unknown>) => startContentJob(d.db, kind, vid, inp ?? {}, 'Sienna (your notes)'), active: (vid: string) => contentJobActive(d.db, vid) };
    const rw = await reviseWeek({ at: d.at as any, db: d.db, cfg: d.cfg, engine }, input, text, by);
    if (!rw.started) return { status: 409, error: 'Nothing was rewritten (those days are posted or being written). Try again in a minute.' };
    const note = `Sienna is rewriting ${rw.days.join(', ')} with your notes; the other days stay as they are. This card updates when ${rw.started === 1 ? 'it is' : 'they are'} back (a few minutes).`;
    const s = await save(d.db, id, 'Sienna', text, by, 'revise', note);
    return { status: 200, routed: 'revise', note, closed: false, ...(await lock('inplace', 'Sienna', { monday: String(input.monday ?? '') })), feedback: s.feedback };
  }

  // Every other card (Alex 2026-12-07: universal): the registry says how its input is re-planned (cardReplan.ts).
  const agent = card.agent || 'Ada';
  const ask = defaultAsk(d.cfg);
  const way = reviseWayFor(card.action);
  if (way === 'list' && !d.owner) return { status: 403, error: 'only Alex changes a list asked for in chat' };
  if (way === 'contract' && !d.owner) return { status: 403, error: 'only Alex changes a contract card' };
  if (way === 'reply') return { status: 400, error: 'For a reply, change the text under "Your reply" and send it, or skip it.' };
  const ENGINE: Partial<Record<typeof way, { kind: RevKind; what: string }>> = {
    list: { kind: 'list', what: 'the list card (who, how many, phones)' }, contract: { kind: 'contract', what: 'the contract card (mode and terms)' },
    change: { kind: 'change', what: 'the card and the steps approving runs' }, bounce: { kind: 'bounce', what: 'the card and which inboxes are removed before the resume' },
    ladder: { kind: 'ladder', what: 'the list size approving asks for' }, purchase: { kind: 'purchase', what: 'how many domains approving buys' },
    onboard: { kind: 'onboard', what: 'the package approving buys' }, generic: { kind: 'generic', what: 'the card and what approving runs' },
  };
  const e = ENGINE[way];
  // A generic card whose agent has its own routine (a card added outside the registry): the routine redoes it, as before.
  const routineFirst = way === 'routine' || (way === 'generic' && !(card.action in ACTION_WAYS) && !!card.action && card.action !== 'None' && fireConfigured(d.cfg, agent));
  if (e && ask && !routineFirst) {
    const note = `${agent} updates ${e.what} from your notes, on this same card. Nothing runs until you approve it.`;
    const s = await save(d.db, id, agent, text, by, 'revise', note);
    return { status: 200, routed: 'revise', note, closed: false, ...(await lock(e.kind, agent)), feedback: s.feedback };
  }
  // The owning agent's HQ task list (and its routine starts now, when it has one).
  const prev = Number((await d.db.query(`SELECT count(*)::int AS n FROM hq_decision_feedback WHERE decision_rec=$1`, [id])).rows[0].n);
  const t = await fixIt(d.db, d.user, { agent, title: `Changes requested: ${card.title}`.slice(0, 200), detail: changesDetail(card, text), client: card.client, link: `decisions/${id}` },
    { cfg: d.cfg, how: 'changes', fireKey: `decision-changes:${id}:${prev + 1}` });
  if (t.status !== 200 || !t.task) return { status: t.status, error: t.error ?? 'not saved' };
  const note = `Sent to ${t.task.agent} (HQ task #${t.task.id}). The card is locked until ${t.task.agent} posts the revised card, which replaces it; if nothing comes back in 30 minutes it unlocks.`;
  const s = await save(d.db, id, t.task.agent, text, by, 'task', note);
  return { status: 200, routed: 'task', note, closed: false, ...(await lock('routine', t.task.agent, { taskId: t.task.id })), feedback: s.feedback };
}

/** Put each card's Request changes notes on it (oldest first). */
export async function withFeedback<T extends { id: string; feedback?: DecisionCard['feedback'] }>(db: Db, cards: T[]): Promise<T[]> {
  const ids = cards.map((c) => c.id).filter(isRec);
  if (!ids.length) return cards;
  const rows = (await db.query(`SELECT decision_rec, text, by_name, routed, note, created_at FROM hq_decision_feedback WHERE decision_rec = ANY($1) ORDER BY created_at, id`, [ids])).rows;
  const by = new Map<string, NonNullable<DecisionCard['feedback']>>();
  for (const x of rows) {
    const l = by.get(x.decision_rec) ?? [];
    l.push({ text: String(x.text), by: String(x.by_name), at: new Date(x.created_at).toISOString(), routed: String(x.routed), note: String(x.note) });
    by.set(x.decision_rec, l);
  }
  for (const c of cards) c.feedback = by.get(c.id) ?? [];
  return cards;
}
