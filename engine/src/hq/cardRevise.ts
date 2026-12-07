// Every card works the same on Request changes (Alex, 2026-12-02): "if you request changes, it takes away the ability
// to approve or reject… they should all just work the same because they're the same type of thing, a card."
//
// Sending notes (decisionFeedback.ts requestChanges) starts ONE revision (hq_card_revisions) and locks the card:
// Approve / Reject / Later are off on Decisions and in the chat card, and the server refuses them (cardLock.ts). The card
// shows "<agent> is making the changes…" with a bar and a time left, estimated from how long that kind of revision took
// before (DEFAULT_MS until there is history). When the revised card is ready, the old card closes (Rejected, Result
// "Changes requested by Alex: …") and the new card replaces it: revised_to links old → new, Decisions shows the new one
// and the chat card follows the link.
//
// The revisers, by kind:
//   plan / copy / email   the existing paths (Atlas re-plans, Scribe rewrites, Atlas redrafts the prospect email); they
//                         close the old card at once, so Decisions shows it from its snapshot until the new card is on
//                         the plan (decision_rec / decision2_rec moves on). No timeout unlock: there is nothing to approve.
//   settings              Atlas's AI reply settings: the new card is made at once (done immediately, linked).
//   list                  "Start List Only": one small Claude call rewrites client / name / brief / leads from the notes
//                         (same limits as start_list), then the card is rebuilt exactly as start_list makes it, ON THE SAME
//                         record (Alex 2026-12-07: update the card, never reject and ask again).
//   contract              Cole's "Resend / Void / Change and Resend Contract" (Alex 2026-12-03): one small Claude call reads
//                         the notes as a mode (resend / void / change) and term changes; the card is rebuilt exactly as
//                         Cole's tool makes it (same checks, "Changed: old → new" lines), for the same contract, same record.
//   change / bounce / ladder / purchase / onboard   cardReplan.ts (Alex 2026-12-07): what approving RUNS is re-planned
//                         from the notes and fresh data, checked like at creation, and written on the same card.
//   generic               every other card: one Claude call rewrites the text AND the Action Input (cardReplan.ts
//                         genericInputProblem checks it); the same card is updated.
//   routine               an agent with its own routine and an action that must be redone (Riley's n8n patch): the task
//                         + routine start as before; the card stays locked until that agent posts its next card for the
//                         same issue ("Revises: rec…" in Details, or the same title), or edits this one in place.
//   inplace               Atlas's onboarding package: the re-quote updates the same card; locked until it changes.
// Every revised card says what changed (Alex 2026-12-02): its Issue starts with "Changed: …" (the reviser's `changed`) and,
// when a requested change cannot be done, "Can't do: … (why)" (the reviser's `cant`, empty when none).
// Open cards (list / generic / routine / inplace) unlock after WAIT_MS with "No revision came back — approve, reject or
// ask again"; a reviser that fails MAX_ATTEMPTS times unlocks too, with the reason. Echo's reply cards are not here.
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { createAirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { FIELDS, pendingDecisions, toCard, type DecisionCard, type HqAirtable } from './decisions.js';
import { pileFor } from './agents.js';
import { planBrief } from './centerActions.js';
import { DEFAULT_LEADS_PER_COMPANY, LIST_LEADS_DEFAULT, LIST_LEADS_MAX, leadsFromCompanies, leadsGoal } from './listSize.js';
import { PHONES_KINDS, phonesKind, wantsBusiness, wantsMobile, type PhonesKind } from '../leadlist/phones.js';

export type RevKind = 'plan' | 'copy' | 'email' | 'settings' | 'list' | 'contract' | 'generic' | 'routine' | 'inplace' | 'change' | 'bounce' | 'ladder' | 'purchase' | 'onboard';
/** The estimate before a kind has any history (Alex: "the bar need not be exact"). */
export const DEFAULT_MS: Record<RevKind, number> = { plan: 2 * 60_000, copy: 3 * 60_000, email: 60_000, settings: 60_000, list: 60_000, contract: 60_000, generic: 60_000, routine: 10 * 60_000, inplace: 60_000, change: 60_000, bounce: 60_000, ladder: 60_000, purchase: 60_000, onboard: 60_000 };
/** Kinds whose old card is closed at once (a new card comes from the plan's own pipeline). */
export const CLOSED_KINDS: RevKind[] = ['plan', 'copy', 'email', 'settings'];
/** Kinds the engine revises itself with one Claude call. */
export const CLAUDE_KINDS: RevKind[] = ['list', 'contract', 'generic', 'change', 'bounce', 'ladder', 'purchase', 'onboard'];
/** An open card unlocks when nothing came back in this time. */
export const WAIT_MS = 30 * 60_000;
/** A closed card's revision stops showing after this (the plan's own screens say what went wrong). */
export const CLOSED_GIVE_UP_MS = 6 * 3_600_000;
export const MAX_ATTEMPTS = 3;
/** A Claude reviser that started this long ago without finishing may be retried. */
const RECLAIM_MS = 2 * 60_000;
export const NO_REVISION = 'No revision came back — approve, reject or ask again.';

export type CardSnap = Pick<DecisionCard, 'title' | 'agent' | 'client' | 'pile' | 'issue' | 'checked' | 'fix' | 'details' | 'action' | 'created'>;
export interface RevisionRow {
  id: number; decision_rec: string; kind: RevKind; agent: string; notes: string; by_name: string; state: 'working' | 'done' | 'timeout' | 'failed';
  card: CardSnap | null; ref: Record<string, unknown> | null; revised_to: string | null; changes?: string | null; error: string | null; attempts: number; started_at: Date; finished_at: Date | null;
}
export interface RevisionView { id: number; kind: string; state: string; agent: string; startedAt: string; expectedMs: number; note: string; notes: string }

const isRec = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);
const PENDING = ['New', 'Waiting'];
const clip = (x: unknown, n: number) => { const t = String(x ?? '').trim(); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };
const oneLine = (x: unknown, n: number) => clip(String(x ?? '').replace(/\s+/g, ' '), n);
const textOf = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();

// ---------- the estimate ----------
/** The median of past durations (10 s to 3 h), or the kind's default. Pure. */
export function estimateFrom(durationsMs: number[], kind: RevKind): number {
  const xs = durationsMs.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!xs.length) return DEFAULT_MS[kind] ?? 60_000;
  const m = xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2;
  return Math.min(3 * 3_600_000, Math.max(10_000, Math.round(m)));
}
/** How long this kind of revision took the last 10 times (median), or its default. */
export async function estimateMs(db: Db, kind: RevKind): Promise<number> {
  const r = await db.query(`SELECT EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000 AS ms FROM hq_card_revisions WHERE kind=$1 AND state='done' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 10`, [kind]);
  return estimateFrom(r.rows.map((x) => Number(x.ms)), kind);
}

// ---------- start / read ----------
export const snapOf = (c: DecisionCard): CardSnap => ({ title: c.title, agent: c.agent, client: c.client, pile: c.pile, issue: clip(c.issue, 1_500), checked: clip(c.checked, 1_500), fix: clip(c.fix, 2_000), details: clip(c.details, 2_000), action: c.action, created: c.created });

/** Start one revision (the card is locked from now on). null = one is already working for this card. `done` = the new card exists already. */
export async function startRevision(db: Db, x: { rec: string; kind: RevKind; agent: string; notes: string; by: string; card: DecisionCard; ref?: Record<string, unknown>; done?: string | null }): Promise<RevisionRow | null> {
  const r = await db.query(`INSERT INTO hq_card_revisions (decision_rec, kind, agent, notes, by_name, state, card, ref, revised_to, finished_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (decision_rec) WHERE state='working' DO NOTHING RETURNING *`,
  [x.rec, x.kind, x.agent || 'Ada', x.notes, x.by, x.done ? 'done' : 'working', JSON.stringify(snapOf(x.card)), JSON.stringify(x.ref ?? {}), x.done ?? null, x.done ? new Date() : null]);
  return (r.rows[0] as RevisionRow) ?? null;
}

/** The working revision of a card, if any. */
export async function workingRevision(db: Db, rec: string): Promise<RevisionRow | null> {
  return ((await db.query(`SELECT * FROM hq_card_revisions WHERE decision_rec=$1 AND state='working' LIMIT 1`, [rec])).rows[0] as RevisionRow) ?? null;
}

/** The line under the bar. Pure. */
export function revisionNote(r: Pick<RevisionRow, 'state' | 'agent' | 'error' | 'kind'>): string {
  if (r.state === 'working') return `${r.agent || 'The agent'} is making the changes…`;
  if (r.state === 'failed') return `The revision failed${r.error ? ` (${oneLine(r.error, 160)})` : ''} — approve, reject or ask again.`;
  if (r.state === 'timeout') return NO_REVISION;
  return 'Revised.';
}
export function viewOf(r: RevisionRow, expectedMs: number): RevisionView {
  return { id: Number(r.id), kind: r.kind, state: r.state, agent: r.agent, startedAt: new Date(r.started_at).toISOString(), expectedMs, note: revisionNote(r), notes: r.notes };
}

/** The newest card a chain of revisions leads to (old → new → newer), at most 10 steps. */
export async function followRevised(db: Db, rec: string): Promise<string> {
  let cur = rec;
  for (let i = 0; i < 10; i++) {
    const n = (await db.query(`SELECT revised_to FROM hq_card_revisions WHERE decision_rec=$1 AND state='done' AND revised_to IS NOT NULL AND revised_to <> decision_rec ORDER BY id DESC LIMIT 1`, [cur])).rows[0]?.revised_to;
    if (!isRec(n) || n === cur) break;
    cur = n;
  }
  return cur;
}

/** The latest revision of each card (any state), by card. */
export async function latestRevisions(db: Db, recs: string[]): Promise<Map<string, RevisionRow>> {
  const ids = recs.filter(isRec);
  if (!ids.length) return new Map();
  const rows = (await db.query(`SELECT DISTINCT ON (decision_rec) * FROM hq_card_revisions WHERE decision_rec = ANY($1) ORDER BY decision_rec, id DESC`, [ids])).rows as RevisionRow[];
  return new Map(rows.map((r) => [r.decision_rec, r]));
}

/**
 * Decisions: each card's revision (locked while working; "No revision came back" / failed after), the "revised from"
 * line on a card that replaced one, and the cards being revised whose old card is closed already (plan / copy / email),
 * shown from their snapshot (status "Revising", locked) until the new card is there.
 */
export async function withRevisions<T extends DecisionCard>(db: Db, cards: T[]): Promise<(T | DecisionCard)[]> {
  const ids = cards.map((c) => c.id).filter(isRec);
  const est = new Map<string, number>();
  const expected = async (k: RevKind) => { if (!est.has(k)) est.set(k, await estimateMs(db, k).catch(() => DEFAULT_MS[k] ?? 60_000)); return est.get(k)!; };
  const latest = await latestRevisions(db, ids);
  const out: (T | DecisionCard)[] = [];
  for (const c of cards) {
    const r = latest.get(c.id);
    const open = r && (r.state === 'working' || ((r.state === 'timeout' || r.state === 'failed') && !CLOSED_KINDS.includes(r.kind)));
    out.push(open ? { ...c, revision: viewOf(r!, await expected(r!.kind)) } : c);
  }
  if (ids.length) {
    const from = (await db.query(`SELECT DISTINCT ON (revised_to) revised_to, decision_rec, notes, changes FROM hq_card_revisions WHERE revised_to = ANY($1) AND state='done' ORDER BY revised_to, id DESC`, [ids])).rows;
    const by = new Map(from.map((x) => [String(x.revised_to), { id: String(x.decision_rec), notes: String(x.notes), changes: String(x.changes ?? '') }]));
    for (let i = 0; i < out.length; i++) { const f = by.get(out[i].id); if (f) out[i] = { ...out[i], revisedFrom: f }; }
  }
  // The old card is closed (or about to be) but its revision is still working: shown from its snapshot, locked.
  const gone = (await db.query(`SELECT * FROM hq_card_revisions WHERE state='working' AND card IS NOT NULL AND NOT (decision_rec = ANY($1)) ORDER BY id`, [ids])).rows as RevisionRow[];
  for (const r of gone) {
    const s = r.card!;
    out.push({
      id: r.decision_rec, title: s.title, agent: s.agent, client: s.client, pile: s.pile ?? pileFor(s.agent), status: 'Revising', isReply: false,
      issue: s.issue, checked: s.checked, fix: s.fix, details: s.details, action: s.action, created: s.created, threadUrl: '', latestMessage: '', canEdit: false, placeholders: [],
      revision: viewOf(r, await expected(r.kind)),
    });
  }
  return out;
}

// ---------- the Claude revisers ----------
export type ReviseAsk = <S extends z.ZodType>(schema: S, system: string, user: string) => Promise<z.infer<S>>;
export interface ReviseDeps {
  db: Db; cfg: Config; at: HqAirtable; ask?: ReviseAsk | null; now?: () => Date;
  /** A client's inboxes in one EmailBison workspace (default: the Email Accounts data the inbox limits edit reads). */
  inboxes?: import('./cardReplan.js').InboxLoader;
  /** Overrides for the Run Change step check (tests). */
  checkDeps?: Partial<import('../agents/runChange.js').CheckDeps>;
}
/** The chat model, one short structured answer. null = no ANTHROPIC_API_KEY on the server. */
export function defaultAsk(cfg: Config): ReviseAsk | null {
  if (!cfg.anthropicApiKey) return null;
  return async (schema, system, user) => {
    const { createClaude } = await import('../providers/claude.js');
    const c = createClaude({ tag: { agent: 'HQ', job: 'card rewrites' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
    return c.structured(schema, [system], `Today: ${new Date().toISOString().slice(0, 10)}.`, user, 'low');
  };
}
const askOf = (d: ReviseDeps) => (d.ask !== undefined ? d.ask : defaultAsk(d.cfg));

export const ListOut = z.object({
  client: z.string().describe('The client name (a prospect\'s list stays under Dulcy)'),
  name: z.string().describe('The list name in the campaign format "[CLIENT] ICP, FILTERS - SOURCE" (a prospect\'s company in the brackets), 2 to 200 characters'),
  brief: z.string().describe('Who / what to pull, in Alex\'s words'),
  leads: z.number().int().describe('Final VERIFIED leads wanted (not companies)'),
  phones: z.enum(PHONES_KINDS as [PhonesKind, ...PhonesKind[]]).describe('Phone numbers after the emails: mobile (LeadMagic, each person\'s mobile), business (DiscoGen, the company\'s main line from its own website), both, or none'),
  changed: z.string().describe('One short line: what you changed, e.g. "+ mobile numbers", "leads 100 → 500"'),
  cant: z.string().describe('Empty when every requested change was made. Else one short line: what could not be done and why, e.g. "LinkedIn messages (a list card builds the list only)"'),
});
export const LIST_SYSTEM = `You revise a "Start List Only" card for Alex (Dulcy). The card asks to build a lead list only (no campaign): companies → owner / decision maker → verified work emails. Alex sent it back with notes. Return the card's fields with his notes applied and everything else kept as it was.
Rules: sizes are FINAL VERIFIED leads (Alex 2026-12-02): "make it 500" or "500 leads" = leads 500; the engine works out the companies itself, so never put a company count in leads unless Alex says the number is leads. Keep the client unless the notes name another one (a prospect's list stays under Dulcy). Keep the list name unless the notes change who / what is pulled (then adjust it). The brief stays in Alex's words: add or change only what the notes say. Never invent facts.
Phone numbers (Alex 2026-12-02): keep the card's phones unless the notes change them. "phone numbers", "phones", "mobiles", "cell numbers" with no kind = mobile (each person's mobile, LeadMagic Mobile Finder). "business numbers", "office numbers", "main line", "company phone" = business (the company's main line from its own website, DiscoGen). Both kinds = both. "no phones" / "emails only" = none. Adding one kind to the other = both.
changed: one short line, e.g. "+ mobile numbers", "+ business numbers", "leads 100 → 500". cant: empty when every change was made; else what could not be done and why, in one line (e.g. a campaign, copy or sending: this card builds a list only).`;

export const CardOut = z.object({
  title: z.string(), issue: z.string(), checked: z.string(), fix: z.string(), details: z.string(),
  input: z.string().describe('The FULL new Action Input as a JSON object (same keys) when the notes change what approving runs; "" when they change only the text'),
  changed: z.string().describe('One short line: what you changed'),
  cant: z.string().describe('Empty when every requested change was made. Else one short line: what could not be done and why'),
});
export const CARD_SYSTEM = `You revise a Decision card for Alex (Dulcy, a cold email growth agency). Alex sent the card back with notes. Update the card so it does what his notes ask: its Title, Issue, Checked, Fix (what is proposed) and Details, AND its Action Input (what approving runs) when the notes change that; keep everything else from the original card.
Rules: short lines, one fact per line, numbers as digits. Never invent client results, prices, numbers, dates or promises; what you do not know is UNKNOWN. input: the full new Action Input JSON with the same keys; ids stay exactly as they are; a new number or email only when it is on the card or in his notes; "" when only the text changes. If his notes ask for something this card's action cannot do at all, put it in cant (one line: what, and why) and say in Fix what to do instead; cant is empty when every change was made. changed: one short line, what you changed. Do not repeat changed or cant in Issue: the engine puts them on top.`;

/** The card's Action Input as stored (a JSON object), or {}. Pure. */
export function inputOf(fields: Record<string, unknown>): Record<string, unknown> {
  try { const j = JSON.parse(textOf(fields[DF.actionInput]) || '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; }
}

async function reviseList(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  if (!ask) throw new Error('no ANTHROPIC_API_KEY on the server');
  const i = inputOf(fields);
  const oldCompanies = Number(i.companies) || 0;
  const oldLeads = leadsGoal(i.leads) !== null && i.leads !== undefined ? Number(i.leads) : oldCompanies ? leadsFromCompanies(oldCompanies, DEFAULT_LEADS_PER_COMPANY) : LIST_LEADS_DEFAULT;
  const oldPhones = phonesKind(i.phones);
  const user = [
    'The card as it stands:',
    `Client: ${String(i.clientName ?? card.client)}`,
    `List name: ${String(i.name ?? '')}`,
    `Brief: ${String(i.brief ?? card.issue)}`,
    i.leads !== undefined ? `Leads (final verified): ${oldLeads}` : `Leads (final verified): about ${oldLeads} (this older card asked for ${oldCompanies || 'UNKNOWN'} companies)`,
    `Phones: ${oldPhones}`,
    '',
    'Alex\'s notes:',
    row.notes,
  ].join('\n');
  const out = await ask(ListOut, LIST_SYSTEM, user);
  const { findClient, createListCard } = await import('./chatPlan.js');
  let leads = Math.round(Number(out.leads));
  if (!Number.isFinite(leads) || leads < 1) leads = oldLeads;
  leads = Math.min(LIST_LEADS_MAX, leads);
  const nm = String(out.name ?? '').replace(/\s+/g, ' ').trim();
  const name = nm.length >= 2 && nm.length <= 200 ? nm : String(i.name ?? card.title.replace(/^Start list only:\s*/, ''));
  const b = planBrief(out.brief);
  const brief = b && b.length >= 3 ? b : String(i.brief ?? card.issue);
  // The client: the one the notes name when exactly one active client matches; else the card's own.
  const want = await findClient(d.at, d.db, String(out.client ?? '')).catch(() => []);
  const own = await findClient(d.at, d.db, String(i.clientName ?? card.client)).catch(() => []);
  const client = want.length === 1 ? want[0] : own.find((c) => c.key === i.client) ?? own[0];
  if (!client) throw new Error(`no active client "${oneLine(out.client || i.clientName, 60)}"`);
  const threadId = Number(i.threadId) || null;
  const phones = out.phones === undefined ? oldPhones : phonesKind(out.phones);
  const changed = changedLine(String(out.changed ?? ''), { leads: [oldLeads, leads], phones: [oldPhones, phones], name: [String(i.name ?? ''), name], client: [String(i.clientName ?? card.client), client.name] });
  const { inPlaceAt } = await import('./cardReplan.js');
  const { rec } = await createListCard({ db: d.db, cfg: d.cfg, at: inPlaceAt(d.at, row.decision_rec), agent: card.agent || 'Atlas', client, name, brief, leads, phones, threadId,
    revises: { rec: row.decision_rec, notes: row.notes, changed, cant: String(out.cant ?? '') } });
  return rec;
}

// ---------- contract cards (Alex 2026-12-03) ----------
export const ContractOut = z.object({
  mode: z.enum(['resend', 'void', 'change']).describe('resend = same terms; void = take it out; change = new terms (then changes is not empty)'),
  changes: z.array(z.object({ field: z.string().describe('One of: dealType (retainer | per_call), monthly, perCall, initialFee, startDate (YYYY-MM-DD), signerName, signerEmail, legalName, company, address, serviceKey (cold_email | omnichannel), termKey (month_to_month | min_3 | min_6), scopeKeys (comma-separated keys), clientRespondsToLeads (true | false), specialTerms, service, scope, term, linkedin, aiCaller, directMail (true | false)'), value: z.string().describe('The new value as text; "" or "none" removes it') }))
    .describe('ALL the term changes the card should make (the ones already on the card that Alex keeps, plus his notes); empty for resend / void'),
  changed: z.string().describe('One short line: what you changed, e.g. "monthly $1,500 → $2,000", "void instead of resend"'),
  cant: z.string().describe('Empty when every requested change was made. Else one short line: what could not be done and why'),
});
export const CONTRACT_SYSTEM = `You revise a Dulcy Sign contract card for Alex (Dulcy). The card resends, voids or changes and resends ONE contract; approving it is the only thing that writes. Alex sent it back with notes. Return the card's mode and term changes with his notes applied; everything else stays as it was.
Rules: keep the same contract (another contract = cant: "ask Cole for a card on the other contract"). Keep the mode unless the notes change it ("just void it" = void; "resend as it is" = resend; any new term = change). changes lists EVERY term change the new card should make: the card's current changes that the notes keep, plus the new ones. Money as plain numbers in USD. Never invent terms, prices or dates; what the notes do not say stays as it is. A signed contract, sending to someone other than the contract's signer without a term change, or anything not about this contract = cant (one line, why).`;

/** The reviser's text values as the draft form's typed values (contractActions.cleanChanges checks the keys). Pure. */
export function contractChangesFrom(list: { field: string; value: string }[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const MONEY = ['monthly', 'perCall', 'initialFee'], BOOL = ['clientRespondsToLeads', 'linkedin', 'aiCaller', 'directMail'];
  for (const { field, value } of list ?? []) {
    const k = String(field ?? '').trim(); const v = String(value ?? '').trim();
    if (!k) continue;
    if (MONEY.includes(k)) { const n = Number(v.replace(/[$,\s]/g, '')); out[k] = !v || /^none$/i.test(v) ? null : Number.isFinite(n) ? n : v; }
    else if (BOOL.includes(k)) out[k] = /^(true|yes|on|1)$/i.test(v);
    else if (k === 'scopeKeys') out[k] = v.split(/[,\s]+/).filter(Boolean);
    else out[k] = /^none$/i.test(v) ? '' : v;
  }
  return out;
}

async function reviseContract(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  if (!ask) throw new Error('no ANTHROPIC_API_KEY on the server');
  const i = inputOf(fields);
  const C = await import('./contractActions.js');
  const contract = await C.readContract(d.at, String(i.contractRec ?? ''));
  if (!contract) throw new Error(`the contract ${oneLine(i.contractRec, 40) || 'on the card'} is gone`);
  const oldMode = (['resend', 'void', 'change'].includes(String(i.mode)) ? String(i.mode) : 'resend') as 'resend' | 'void' | 'change';
  const prior = i.changes && typeof i.changes === 'object' ? (i.changes as Record<string, unknown>) : {};
  const user = [
    'The card as it stands:',
    `Mode: ${oldMode}`,
    `Contract: ${contract.title} (${contract.id}), client ${contract.company || contract.legalName}, signer ${contract.signer} <${contract.email}>, status ${contract.status || 'not sent'}`,
    'Current terms:', ...C.termLines(C.draftFromRow(contract.fields)),
    `Changes already on the card: ${Object.keys(prior).length ? JSON.stringify(prior) : 'none'}`,
    '',
    'Alex\'s notes:',
    row.notes,
  ].join('\n');
  const out = await ask(ContractOut, CONTRACT_SYSTEM, user);
  const mode = out.mode === 'change' && !(out.changes ?? []).length ? oldMode : out.mode;
  const changes = mode === 'change' ? contractChangesFrom(out.changes ?? []) : undefined;
  const { nyDay } = await import('./sales.js');
  const { inPlaceAt } = await import('./cardReplan.js');
  const { rec } = await C.createContractCard({ db: d.db, at: inPlaceAt(d.at, row.decision_rec), agent: card.agent || 'Cole', mode, row: contract, changes, why: typeof i.why === 'string' ? i.why : undefined,
    threadId: Number(i.threadId) || null, by: row.by_name || 'Alex', today: nyDay(Date.now()), revises: { rec: row.decision_rec, notes: row.notes, changed: String(out.changed ?? ''), cant: String(out.cant ?? '') } });
  return rec;
}

/**
 * The "Changed:" line of a revised list card: the reviser's own line, plus what the engine can see changed that the
 * line does not mention (the phone numbers, the size, the client, the name). Never empty. Pure.
 */
export function changedLine(said: string, d: { leads: [number, number]; phones: [PhonesKind, PhonesKind]; name: [string, string]; client: [string, string] }): string {
  const t = said.replace(/\s+/g, ' ').trim();
  const has = (re: RegExp) => re.test(t);
  const add: string[] = [];
  const [p0, p1] = d.phones;
  if (p0 !== p1 && !has(/phone|mobile|business|cell|office/i)) {
    const on = [wantsBusiness(p1) && !wantsBusiness(p0) ? '+ business numbers' : '', wantsMobile(p1) && !wantsMobile(p0) ? '+ mobile numbers' : ''].filter(Boolean);
    const off = [wantsBusiness(p0) && !wantsBusiness(p1) ? '- business numbers' : '', wantsMobile(p0) && !wantsMobile(p1) ? '- mobile numbers' : ''].filter(Boolean);
    add.push(...on, ...off);
  }
  if (d.leads[0] !== d.leads[1] && !has(/lead|\d/i)) add.push(`leads ${d.leads[0].toLocaleString('en-US')} → ${d.leads[1].toLocaleString('en-US')}`);
  if (d.client[0] !== d.client[1] && !has(/client/i)) add.push(`client ${d.client[0]} → ${d.client[1]}`);
  if (d.name[0] && d.name[0] !== d.name[1] && !has(/name/i)) add.push(`name → ${d.name[1]}`);
  return [t, ...add].filter(Boolean).join('; ') || 'nothing (the card is the same)';
}

async function reviseGeneric(d: ReviseDeps, row: RevisionRow, card: DecisionCard, fields: Record<string, unknown>): Promise<string> {
  const ask = askOf(d);
  if (!ask) throw new Error('no ANTHROPIC_API_KEY on the server');
  const R = await import('./cardReplan.js');
  const action = card.action && card.action !== 'None' ? card.action : '';
  const rawInput = textOf(fields[DF.actionInput]);
  const old = inputOf(fields);
  const user = [
    `Agent: ${card.agent || 'Ada'}${card.client ? ` · Client: ${card.client}` : ''}`,
    `On approve: ${action ? `runs "${action}" with this Action Input: ${rawInput || '{}'}` : `${card.agent || 'Ada'} does what Fix says (it goes on their list)${rawInput ? `; Action Input: ${rawInput}` : ''}`}`,
    '', 'The card as it stands:',
    `Title: ${card.title}`, `Issue: ${clip(R.baseIssue(card.issue), 1_500)}`, `Checked: ${clip(card.checked, 1_500)}`, `Fix: ${clip(card.fix, 2_000)}`, `Details: ${clip(card.details, 2_000)}`,
    '', 'Alex\'s notes:', row.notes,
  ].join('\n');
  const out = await ask(CardOut, CARD_SYSTEM, user);
  // The new input: checked (same keys and types, ids kept, new numbers / emails only from the card or the notes).
  let input = rawInput, problem = '';
  const raw = String(out.input ?? '').trim();
  if (raw && rawInput) {
    let neu: unknown = null;
    try { neu = JSON.parse(raw); } catch { problem = 'the new input was not valid JSON'; }
    if (!problem) problem = R.genericInputProblem(old, neu, [row.notes, card.title, card.issue, card.checked, card.fix, card.details, rawInput].join('\n')) ?? '';
    if (!problem && JSON.stringify(neu) !== JSON.stringify(old)) input = JSON.stringify(neu);
  }
  const { revisedLines } = await import('./chatPlan.js');
  const cant = [String(out.cant ?? '').trim(), problem ? `the new input was refused (${problem}); approving runs the input as before` : ''].filter(Boolean).join('; ');
  const top = revisedLines({ changed: String(out.changed ?? '').trim() || 'the card text, from your notes', cant });
  const f: Record<string, unknown> = {
    [DF.title]: oneLine(out.title, 200) || card.title,
    [DF.issue]: [...top, clip(R.baseIssue(out.issue), 4_000) || R.baseIssue(card.issue)].join('\n'), [DF.checked]: clip(out.checked, 4_000), [DF.fix]: clip(out.fix, 6_000) || card.fix,
    [DF.details]: R.revisedDetails(clip(out.details, 4_000), row.notes),
  };
  if (input !== rawInput) f[DF.actionInput] = input;
  return R.writeInPlace(d, row.decision_rec, f);
}

// ---------- finishing ----------
async function publishSoon() {
  try { (await import('../instant/live.js')).publish(['decisions', 'needs', 'today']); } catch { /* no live clients */ }
}

/** The "Changed: / Can't do:" lines a Claude reviser puts on top of the new card's Issue (chatPlan revisedLines). Pure. */
export function changesFromIssue(issue: string): string {
  return String(issue ?? '').split('\n').map((l) => l.trim()).filter((l) => /^(Changed|Can't do):\s/.test(l)).join('\n');
}
const ChangesOut = z.object({ changes: z.array(z.string()).max(5).describe('2-5 short lines: what is different on the new card, e.g. "Email 2: added the dentist Google-ads example"') });
/**
 * What the agent changed, for the line under Alex's notes (Alex 2026-12-04). A Claude reviser already wrote it on the
 * card; otherwise (plan / copy / email / routine / in place) one short model call compares the old snapshot with the
 * new card. Empty when it cannot tell (no snapshot, no model). Never throws into the revision.
 */
export async function revisionChanges(d: Pick<ReviseDeps, 'at' | 'cfg' | 'ask'>, row: Pick<RevisionRow, 'card' | 'notes'>, to: string): Promise<string> {
  const r = await d.at.get(DECISIONS, to, FIELDS);
  if (!r) return '';
  const card = toCard(r);
  const own = changesFromIssue(card.issue);
  if (own) return own.slice(0, 1_000);
  const ask = d.ask !== undefined ? d.ask : d.cfg ? defaultAsk(d.cfg) : null;
  if (!ask || !row.card) return '';
  const side = (c: Pick<DecisionCard, 'title' | 'issue' | 'checked' | 'fix' | 'details'>) => `Title: ${c.title}\nIssue: ${clip(c.issue, 1_500)}\nChecked: ${clip(c.checked, 1_500)}\nProposed: ${clip(c.fix, 2_500)}\nDetails: ${clip(c.details, 2_500)}`;
  const out = await ask(ChangesOut,
    'You compare a decision card before and after an agent revised it with the owner\'s notes. List only what is actually different on the new card, in 2-5 short plain lines (one fact per line, numbers as digits, no bullets or markdown). If a note was not done, say so in one line ("Not done: …"). Never invent changes.',
    `Owner's notes:\n${clip(row.notes, 2_000)}\n\nBEFORE:\n${side(row.card)}\n\nAFTER:\n${side(card)}`);
  return (out.changes ?? []).map((l) => String(l).replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean).slice(0, 5).join('\n').slice(0, 1_000);
}

/**
 * The revised card is `to`: the chats linked to the old card see the new one, tasks waiting on the old card wait on
 * the new one, the old card closes (unless the revision was in place) and the revision is done.
 */
export async function finishRevision(d: Pick<ReviseDeps, 'db' | 'at' | 'now' | 'cfg' | 'ask'>, row: RevisionRow, to: string): Promise<void> {
  const now = d.now?.() ?? new Date();
  const changes = await revisionChanges(d, row, to).catch(() => '');
  await d.db.query(`UPDATE hq_card_revisions SET revised_to=$2 WHERE id=$1`, [row.id, to]);
  if (to !== row.decision_rec) {
    await d.db.query(`INSERT INTO hq_card_links (decision_rec, thread_id, agent, linked_by) SELECT $2, thread_id, agent, linked_by FROM hq_card_links WHERE decision_rec=$1 ON CONFLICT DO NOTHING`, [row.decision_rec, to]).catch(() => undefined);
    await d.db.query(`UPDATE hq_agent_tasks SET decision_rec=$2 WHERE decision_rec=$1 AND status<>'done'`, [row.decision_rec, to]).catch(() => undefined);
    await d.db.query(`UPDATE hq_task_cards SET decision_rec=$2 WHERE decision_rec=$1`, [row.decision_rec, to]).catch(() => undefined);
    if (!CLOSED_KINDS.includes(row.kind)) {
      const old = await d.at.get(DECISIONS, row.decision_rec, [DF.status]);
      if (old && PENDING.includes(textOf(old.fields[DF.status]))) {
        await d.at.update(DECISIONS, row.decision_rec, { [DF.status]: 'Rejected', [DF.decidedBy]: row.by_name || 'Alex', [DF.decidedAt]: now.toISOString(),
          [DF.result]: `Changes requested by ${row.by_name || 'Alex'}: ${row.notes}`.slice(0, 1_900) + ` (revised card: ${to})` });
      }
    }
  }
  await d.db.query(`UPDATE hq_card_revisions SET state='done', finished_at=$2, changes=COALESCE(NULLIF($3, ''), changes) WHERE id=$1 AND state='working'`, [row.id, now, changes]);
  await publishSoon();
}
async function endRevision(db: Db, id: number, state: 'timeout' | 'failed', error: string | null, now: Date) {
  await db.query(`UPDATE hq_card_revisions SET state=$2, error=$3, finished_at=$4 WHERE id=$1 AND state='working'`, [id, state, error ? error.slice(0, 500) : null, now]);
  await publishSoon();
}

/** One Claude revision (list / contract / change / … / generic): claim it, revise the card (in place), finish. Retried by the tick up to MAX_ATTEMPTS. */
export async function runRevision(d: ReviseDeps, id: number): Promise<'done' | 'busy' | 'retry' | 'failed'> {
  const now = d.now?.() ?? new Date();
  const row = (await d.db.query(`UPDATE hq_card_revisions SET claimed_at=$2, attempts=attempts+1 WHERE id=$1 AND state='working' AND kind = ANY($3)
    AND (claimed_at IS NULL OR claimed_at < $4) RETURNING *`, [id, now, CLAUDE_KINDS, new Date(now.getTime() - RECLAIM_MS)])).rows[0] as RevisionRow | undefined;
  if (!row) return 'busy';
  try {
    if (isRec(row.revised_to)) { await finishRevision(d, row, row.revised_to); return 'done'; } // made earlier, not finished
    const r = await d.at.get(DECISIONS, row.decision_rec, FIELDS);
    if (!r) { await endRevision(d.db, row.id, 'failed', 'the card is gone', now); return 'failed'; }
    const card = toCard(r);
    if (!PENDING.includes(card.status)) { await endRevision(d.db, row.id, 'failed', `the card was ${card.status || 'decided'} meanwhile`, now); return 'failed'; }
    const R = await import('./cardReplan.js');
    const to = row.kind === 'list' ? await reviseList(d, row, card, r.fields) : row.kind === 'contract' ? await reviseContract(d, row, card, r.fields)
      : row.kind === 'change' ? await R.reviseRunChange(d, row, card, r.fields) : row.kind === 'bounce' ? await R.reviseBounce(d, row, card, r.fields)
      : row.kind === 'ladder' ? await R.reviseLadder(d, row, card, r.fields) : row.kind === 'purchase' ? await R.revisePurchase(d, row, card)
      : row.kind === 'onboard' ? await R.reviseOnboard(d, row, card, r.fields) : await reviseGeneric(d, row, card, r.fields);
    if (to === null) return 'retry'; // handed over (onboarding: the re-quote updates the card; the in-place watch finishes it)
    await finishRevision(d, row, to);
    return 'done';
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (row.attempts >= MAX_ATTEMPTS) { await endRevision(d.db, row.id, 'failed', msg, now); return 'failed'; }
    await d.db.query(`UPDATE hq_card_revisions SET error=$2 WHERE id=$1`, [row.id, msg.slice(0, 500)]);
    return 'retry';
  }
}

const normTitle = (t: string) => String(t ?? '').toLowerCase().replace(/^(revised|updated|v\d+)\s*[:\-–]\s*/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** The card an agent posted for the same issue after the notes ("Revises: rec…" in Details, else the same agent, client and title). Pure. */
export function matchRevisedCard(row: Pick<RevisionRow, 'decision_rec' | 'agent' | 'card' | 'started_at'>, pending: DecisionCard[], locked: Set<string> = new Set()): DecisionCard | null {
  const others = pending.filter((c) => c.id !== row.decision_rec && !locked.has(c.id) && !c.isReply);
  const marked = others.find((c) => c.details.includes(`Revises: ${row.decision_rec}`));
  if (marked) return marked;
  const s = row.card; if (!s) return null;
  const since = new Date(row.started_at).getTime() - 5 * 60_000;
  return others.find((c) => c.agent === row.agent && c.client === s.client && normTitle(c.title) === normTitle(s.title) && Date.parse(c.created || '') >= since) ?? null;
}
/** Did the agent rewrite the card itself (Issue / Checked / Fix / Details differ from the snapshot)? Pure. */
export function changedInPlace(snap: CardSnap | null, now: Pick<DecisionCard, 'issue' | 'checked' | 'fix' | 'details'>): boolean {
  if (!snap) return false;
  const n = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim();
  return n(snap.fix) !== n(clip(now.fix, 2_000)) || n(snap.issue) !== n(clip(now.issue, 1_500)) || n(snap.checked) !== n(clip(now.checked, 1_500));
}

let ticking = false;
/**
 * Every working revision moves on: the Claude revisers run (or retry), the plan / copy / email ones notice their new
 * card on the plan, a routine's next card (or its in-place edit) is linked, and the waits that ran out unlock.
 */
export async function revisionTick(d: ReviseDeps): Promise<{ done: number; ended: number; waiting: number }> {
  if (ticking) return { done: 0, ended: 0, waiting: 0 };
  ticking = true;
  const out = { done: 0, ended: 0, waiting: 0 };
  try {
    const rows = (await d.db.query(`SELECT * FROM hq_card_revisions WHERE state='working' ORDER BY id LIMIT 50`)).rows as RevisionRow[];
    if (!rows.length) return out;
    let pending: DecisionCard[] | null = null;
    const pend = async () => (pending ??= await pendingDecisions(d.at));
    const locked = new Set(rows.map((r) => r.decision_rec));
    for (const row of rows) {
      const now = d.now?.() ?? new Date();
      const age = now.getTime() - new Date(row.started_at).getTime();
      try {
        if (CLAUDE_KINDS.includes(row.kind)) {
          if (age > WAIT_MS) { await endRevision(d.db, row.id, 'timeout', row.error, now); out.ended++; continue; }
          const r = await runRevision(d, Number(row.id));
          if (r === 'done') out.done++; else if (r === 'failed') out.ended++; else out.waiting++;
          continue;
        }
        if (row.kind === 'plan' || row.kind === 'copy' || row.kind === 'email' || row.kind === 'settings') {
          const planId = Number(row.ref?.planId) || 0;
          const p = planId ? (await d.db.query(`SELECT state, decision_rec, decision2_rec FROM campaign_plans WHERE id=$1`, [planId])).rows[0] : null;
          const next = row.kind === 'plan' ? p?.decision_rec : p?.decision2_rec;
          if (isRec(next) && next !== row.decision_rec) { await finishRevision(d, row, next); out.done++; continue; }
          if (age > CLOSED_GIVE_UP_MS) { await endRevision(d.db, row.id, 'timeout', null, now); out.ended++; continue; }
          out.waiting++; continue;
        }
        // routine / inplace: the agent's next card for the same issue, or the same card edited.
        const list = await pend();
        const cur = list.find((c) => c.id === row.decision_rec);
        const next = row.kind === 'routine' ? matchRevisedCard(row, list, locked) : null;
        if (next) { await finishRevision(d, row, next.id); out.done++; continue; }
        if (cur && changedInPlace(row.card, cur)) { await finishRevision(d, row, row.decision_rec); out.done++; continue; }
        if (!cur && age > 60_000) { await endRevision(d.db, row.id, 'failed', 'the card was decided or closed meanwhile', now); out.ended++; continue; }
        if (age > WAIT_MS) { await endRevision(d.db, row.id, 'timeout', null, now); out.ended++; continue; }
        out.waiting++;
      } catch (e) {
        console.error(JSON.stringify({ level: 'warn', message: 'card revision step failed', id: row.id, err: String((e as Error)?.message ?? e).slice(0, 300) }));
      }
    }
    return out;
  } finally { ticking = false; }
}

/** Right after Request changes: one tick now (the Claude reviser starts at once). Never throws. */
export function reviseSoon(d: ReviseDeps): void {
  void revisionTick(d).catch((e) => console.error(JSON.stringify({ level: 'error', message: 'card revisions failed', err: String((e as Error)?.message ?? e).slice(0, 300) })));
}

/** Every 20 s (with Airtable on): the revisions move on, also after a restart. */
export function startCardRevisions(db: Db, cfg: Config, signal: AbortSignal): void {
  if (!cfg.airtableApiKey) return;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const tick = () => reviseSoon({ db, cfg, at });
  const first = setTimeout(tick, 15_000);
  const t = setInterval(tick, 20_000);
  signal.addEventListener('abort', () => { clearTimeout(first); clearInterval(t); });
}
