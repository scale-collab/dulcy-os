// Cole resends, voids, or changes and resends a Dulcy Sign contract from HQ chat (Alex, 2026-12-03: "if something
// expires and I ask him to resend it he should, and make changes or take one out"). Each is ONE Decision card; nothing is
// written to the contract until Alex's own ✅ on that exact card (never auto-approved, never a member, Slack ✅ only from
// Alex). Reject and Request changes work like every other card (cardLock.ts / cardRevise.ts kind 'contract').
//
// How Dulcy Sign is driven (airtable/automations/contracts-run-requested-signing-action--wfl0AT5E1myewHAmt.json, unchanged):
// the automation runs when a Contracts row's Action is set; it supports Create draft, Issue invitation, Resend invitation
// and Void; Issue / Resend need Contract Review Status = "Approved to send"; it writes Status back and clears Action.
//
// The cards (Action → what the ✅ writes; hq/contractGuard.ts allows exactly these writes and nothing else):
//   Resend Contract              sent / viewed (in_progress): Review Status "Approved to send" + Action "Resend invitation".
//                                expired / declined / voided: "Resend invitation" is not known to work on a contract that
//                                can no longer be signed (Dulcy Sign's backend is not in this repo: UNKNOWN), so the
//                                replace path: Void the old one (skipped when already voided) → a NEW Contracts row with
//                                the same terms (Review "Approved to send" + Action "Create draft") → Issue invitation
//                                once Dulcy Sign has prepared the draft and the old one can no longer be signed.
//                                Never sent (draft): Review "Approved to send" + Action "Issue invitation" (first send).
//   Void Contract                Action "Void".
//   Change and Resend Contract   Cole's changed terms (the draft form's fields and validateDraft): Void the old one → a
//                                NEW row with the changed terms → Issue invitation once prepared (same as replace).
// The new row's Issue invitation is a job (cole.contract_issue) that waits for the draft. Test contracts work the same and
// say "Test" on the card. Dry run until cole.contract_action / cole.contract_issue are in LIVE_STAGES.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { JobContext } from '../context.js';
import { createAirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { FIELDS as DECISION_FIELDS, toCard, type HqAirtable } from './decisions.js';
import { PermanentError, WaitError } from '../errors.js';
import {
  ACTION_F, APPROVED_TO_SEND, CONTRACT_CARD_ACTIONS, CONTRACT_CARD_ACTION_NAMES, CONTRACTS_TABLE, CONTRACT_ID_F, HQ_NEVER_WRITE, PDF_F, REVIEW_F, STATUS_F, contractWriteProblem, type ContractActionValue,
} from './contractGuard.js';
import { CLIENT_RESPONDS_CLAUSE, DRAFT_F, contractFields, validateDraft, type DraftInput } from './contracts.js';
import { linkCard } from './cardChat.js';

export type Mode = 'resend' | 'void' | 'change';
/** The Decisions Action of each card (single select, made by name with typecast like the other new actions). */
export const CONTRACT_ACTIONS: Record<Mode, string> = CONTRACT_CARD_ACTIONS;
export const CONTRACT_ACTION_NAMES: readonly string[] = CONTRACT_CARD_ACTION_NAMES;
export const modeOfAction = (a: string): Mode | null => (Object.entries(CONTRACT_ACTIONS).find(([, v]) => v === a)?.[0] as Mode) ?? null;
/** The job a ✅ starts, and the job that issues the new row once Dulcy Sign prepared it. */
export const CONTRACT_KIND = 'cole.contract_action';
export const ISSUE_KIND = 'cole.contract_issue';
/** Who may make these cards: Cole, in Alex's own chat. */
export const CONTRACT_AGENTS = ['Cole'];

/** What the ✅ does to the contract. */
export type Plan = 'resend' | 'issue' | 'void' | 'replace' | 'change';

/** Contracts fields read (airtable/SCHEMA.md → Contracts). */
export const KF = {
  ...DRAFT_F, action: ACTION_F, status: STATUS_F, review: REVIEW_F, contractId: CONTRACT_ID_F, pdf: PDF_F,
  snapshot: 'fldXhYeG68kbCiA8Q', lastError: 'fldH9cVdFDWTcDrPI', sentAt: 'fldSQdl9ZdjRfO07c', template: 'fldXLNPL4rnEvoPs7',
  dulcySigner: 'fldDzmSyK9z5NZxqA', dulcyEmail: 'fld5SDz4vEJXLvUla', order: 'fldSNk3g3mI3632Kn', closeOpp: 'fldXyjtYw1dMe4ox5',
} as const;
const READ = [...new Set(Object.values(KF))];
/** The terms a "same terms" copy carries over (never Action, Status, Review, Contract ID, PDF or the snapshot). */
const COPY = [...Object.values(DRAFT_F), KF.template, KF.dulcySigner, KF.dulcyEmail, KF.order, KF.closeOpp].filter((k) => k !== DRAFT_F.notes);

const text = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? v.map(text).filter(Boolean).join(', ') : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();
const clip = (x: unknown, n: number) => { const t = String(x ?? '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };
const isRec = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);
const usd = (n: number | null) => (n === null || n === undefined ? 'none' : `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const norm = (x: string) => x.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[^a-z0-9@.]+/g, ' ').trim();

// ---------- the contract as HQ reads it ----------
export interface ContractRow {
  id: string; title: string; company: string; legalName: string; signer: string; email: string; status: string; test: boolean;
  contractId: string; review: string; action: string; type: string; sentAt: string; lastError: string; prepared: boolean; created: string;
  fields: Record<string, unknown>;
}
/** A Prepared Terms Snapshot of the preparation flow (version 2) = Dulcy Sign has prepared the draft. Pure. */
export function preparedSnapshot(v: unknown): boolean {
  try { const p = JSON.parse(text(v)); return !!p && p.version === 2 && !!p.preparationId; } catch { return false; }
}
export function contractRow(r: Pick<AirtableRecord, 'id' | 'fields'> & { createdTime?: string }): ContractRow {
  const f = r.fields;
  return {
    id: r.id, title: text(f[KF.title]), company: text(f[KF.company]), legalName: text(f[KF.legalName]), signer: text(f[KF.signer]), email: text(f[KF.signerEmail]).toLowerCase(),
    status: text(f[KF.status]).toLowerCase(), test: f[KF.test] === true, contractId: text(f[KF.contractId]), review: text(f[KF.review]), action: text(f[KF.action]),
    type: text(f[KF.type]), sentAt: text(f[KF.sentAt]), lastError: text(f[KF.lastError]), prepared: preparedSnapshot(f[KF.snapshot]), created: r.createdTime ?? '', fields: f,
  };
}
/** "sent 2026-11-20", "not sent", … Pure. */
export function statusText(c: Pick<ContractRow, 'status' | 'sentAt' | 'contractId'>): string {
  const s = c.status || (c.contractId ? 'draft' : 'not sent (draft)');
  const label: Record<string, string> = { in_progress: 'viewed / partly signed (in_progress)' };
  return `${label[s] ?? s}${c.sentAt ? ` (sent ${c.sentAt.slice(0, 10)})` : ''}`;
}

/** Statuses a client can no longer sign (and the old row of a replace may be left in before the new one is sent). */
const CLOSED = ['expired', 'declined', 'voided'];
const SIGNED = ['completed', 'finalizing'];

/** What the ✅ would do for this mode on this contract, or why there is nothing to do. Pure. */
export function planFor(mode: Mode, c: ContractRow): { plan: Plan } | { refuse: string } {
  const what = `"${c.title || c.company || c.id}"`;
  if (SIGNED.includes(c.status)) return { refuse: `${what} is already signed (${c.status}). A signed contract is not resent, voided or changed here; a change to a signed deal is a new agreement (draft it: Sales → deal → Draft contract), and Lex checks the terms.` };
  if (c.action) return { refuse: `${what} already has an action waiting in Dulcy Sign ("${c.action}"). Wait a minute for it to run, then ask again.` };
  const remake = (p: Plan): { plan: Plan } | { refuse: string } => (c.type ? { plan: p } : { refuse: `${what} was made from an uploaded PDF (no Agreement Type), so a new copy can't be made from HQ. Draft a new contract (Sales → deal → Draft contract) and I can send it once it is prepared.` });
  if (mode === 'void') {
    if (c.status === 'voided') return { refuse: `${what} is already voided: nothing to take out.` };
    if (!c.contractId) return { refuse: `${what} was never issued (no contract in Dulcy Sign yet), so nobody can sign it and there is nothing to void.` };
    return { plan: 'void' };
  }
  if (mode === 'change') return remake('change');
  // resend
  if (CLOSED.includes(c.status)) return remake('replace');
  if (c.status === 'sent' || c.status === 'in_progress') return { plan: 'resend' };
  // Never sent: the first send of the draft.
  if (!c.contractId && !c.prepared) return { refuse: `${what} is not prepared in Dulcy Sign yet (no draft to send). Give it a minute after "Create draft in Dulcy Sign", then ask again.` };
  return { plan: 'issue' };
}

/** The contracts a name or email points at: the signer's email exactly, else the client / deal name in the title, company, legal name or signer. Pure. */
export function matchContracts(rows: ContractRow[], find: string): ContractRow[] {
  const q = String(find ?? '').trim().toLowerCase();
  if (!q) return [];
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q)) return rows.filter((r) => r.email === q);
  const want = norm(q);
  if (want.length < 2) return [];
  return rows.filter((r) => [r.title, r.company, r.legalName, r.signer].map(norm).some((h) => h && (h.includes(want) || (h.length >= 3 && want.includes(h)))));
}

// ---------- the terms ----------
/** A Contracts row read back as the draft form's terms (so validateDraft and contractFields work on it). Pure. */
export function draftFromRow(f: Record<string, unknown>): DraftInput {
  const s = (k: string) => text(f[k]);
  const n = (k: string): number | null => (f[k] === undefined || f[k] === null || f[k] === '' ? null : Number.isFinite(Number(f[k])) ? Number(f[k]) : null);
  const perCall = /ppc|ppl/i.test(s(KF.type));
  const special = s(KF.special);
  const responds = special.startsWith(CLIENT_RESPONDS_CLAUSE);
  return {
    dealType: perCall ? 'per_call' : 'retainer', monthly: perCall ? n(KF.techFee) : n(KF.fee), perCall: perCall ? n(KF.callFee) : null, initialFee: perCall ? n(KF.initialFee) : null,
    startDate: s(KF.start).slice(0, 10), signerName: s(KF.signer), signerEmail: s(KF.signerEmail).toLowerCase(), legalName: s(KF.legalName), company: s(KF.company), address: s(KF.address),
    serviceKey: '', termKey: '', scopeKeys: [], clientRespondsToLeads: responds,
    service: s(KF.service), scope: s(KF.scope), term: s(KF.term), specialTerms: responds ? special.slice(CLIENT_RESPONDS_CLAUSE.length).trim() : special,
    channels: { linkedin: f[KF.linkedin] === true, aiCaller: f[KF.aiCaller] === true, directMail: f[KF.directMail] === true },
  };
}

/** The changes Cole may make: the draft form's fields (contracts.ts DraftInput, the DRAFT_F set). */
export const CHANGE_KEYS = ['dealType', 'monthly', 'perCall', 'initialFee', 'startDate', 'signerName', 'signerEmail', 'legalName', 'company', 'address', 'serviceKey', 'termKey', 'scopeKeys', 'clientRespondsToLeads', 'service', 'scope', 'term', 'specialTerms', 'linkedin', 'aiCaller', 'directMail'] as const;
export type ChangeKey = typeof CHANGE_KEYS[number];
/** Only the known keys, as given (null / '' kept: "remove the initial fee"). Pure. */
export function cleanChanges(x: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!x || typeof x !== 'object' || Array.isArray(x)) return out;
  for (const k of CHANGE_KEYS) if (k in (x as any) && (x as any)[k] !== undefined) out[k] = (x as any)[k];
  const ch = (x as any).channels;
  if (ch && typeof ch === 'object') for (const k of ['linkedin', 'aiCaller', 'directMail']) if (typeof ch[k] === 'boolean') out[k] = ch[k];
  return out;
}
/** The old terms with the changes applied, checked by the draft form's own validation. Pure. */
export function applyChanges(old: DraftInput, changes: Record<string, unknown>, today: string): { draft: DraftInput; errors: string[]; missing: string[] } {
  const c = cleanChanges(changes);
  const merged: any = { ...old, ...c, channels: { ...old.channels } };
  for (const k of ['linkedin', 'aiCaller', 'directMail'] as const) { if (k in c) merged.channels[k] = c[k] === true; delete merged[k]; }
  // A chosen service / term / scope writes its own text (validateDraft); text given without a choice replaces the old text.
  if ('service' in c && !('serviceKey' in c)) merged.serviceKey = '';
  if ('term' in c && !('termKey' in c)) merged.termKey = '';
  if ('scope' in c && !('scopeKeys' in c)) merged.scopeKeys = [];
  // A change of deal type drops the other type's fees unless they were given.
  if ('dealType' in c && c.dealType !== old.dealType) { if (!('perCall' in c)) merged.perCall = null; if (!('initialFee' in c)) merged.initialFee = null; }
  return validateDraft(merged, today);
}

const TERM_LABELS: [string, (d: DraftInput) => string][] = [
  ['Deal type', (d) => (d.dealType === 'per_call' ? 'pay per call (PPC / PPL)' : 'retainer (Monthly / Retainer)')],
  ['Monthly fee', (d) => (d.dealType === 'retainer' ? usd(d.monthly) : '')],
  ['Monthly tech fee', (d) => (d.dealType === 'per_call' ? usd(d.monthly) : '')],
  ['Per-call fee', (d) => (d.dealType === 'per_call' ? usd(d.perCall) : '')],
  ['Initial fee', (d) => (d.dealType === 'per_call' && d.initialFee ? usd(d.initialFee) : '')],
  ['Start date', (d) => d.startDate],
  ['Person signing', (d) => d.signerName],
  ['Signer email', (d) => d.signerEmail],
  ['Company', (d) => d.company],
  ['Company legal name', (d) => d.legalName],
  ['Client address', (d) => d.address],
  ['Agreed service', (d) => d.service],
  ['Agreed scope', (d) => d.scope],
  ['Contract term', (d) => d.term],
  ['Client responds to leads clause', (d) => (d.clientRespondsToLeads ? 'yes' : 'no')],
  ['Special terms note', (d) => d.specialTerms],
  ['Extra channels', (d) => [d.channels.linkedin && 'LinkedIn', d.channels.aiCaller && 'AI caller', d.channels.directMail && 'direct mail'].filter(Boolean).join(', ') || 'none'],
];
/** The terms, one line each (the card's Details). Pure. */
export function termLines(d: DraftInput): string[] {
  return TERM_LABELS.map(([l, f]) => [l, f(d)] as const).filter(([, v]) => v).map(([l, v]) => `${l}: ${clip(v, 300)}`);
}
/** "Changed: Monthly fee: $1,500 → $2,000", one line per field that differs. Pure. */
export function changedLines(old: DraftInput, now: DraftInput): string[] {
  const out: string[] = [];
  for (const [l, f] of TERM_LABELS) {
    const a = f(old), b = f(now);
    if (a.replace(/\s+/g, ' ').trim() !== b.replace(/\s+/g, ' ').trim()) out.push(`Changed: ${l}: ${a ? clip(a, 90) : '(none)'} → ${b ? clip(b, 90) : '(none)'}`);
  }
  return out;
}

/** The new Contracts row of a replace (same terms, copied as they are) or a change (the changed terms). Never Action / Review / Status / ID / PDF. Pure. */
export function newRowFields(old: ContractRow, x: { plan: 'replace' | 'change'; draft?: DraftInput; missing?: string[]; card?: string; by: string; today: string }): Record<string, unknown> {
  const f = old.fields;
  let fields: Record<string, unknown> = {};
  if (x.plan === 'replace' || !x.draft) {
    for (const k of COPY) if (f[k] !== undefined && f[k] !== null && f[k] !== '') fields[k] = f[k];
  } else {
    const ws = Array.isArray(f[KF.ws]) ? (f[KF.ws] as string[]) : [];
    const intake = Array.isArray(f[KF.intake]) ? (f[KF.intake] as string[]) : [];
    fields = contractFields(x.draft, {
      deal: { closeLead: text(f[KF.closeLead]), client: ws[0] ? ({ id: ws[0] } as any) : null, agreements: intake[0] ? ([{ table: 'intake', id: intake[0] }] as any) : [] },
      by: x.by, today: x.today, missing: x.missing ?? [],
    });
    for (const k of [KF.template, KF.dulcySigner, KF.dulcyEmail, KF.order, KF.closeOpp]) if (f[k] !== undefined && f[k] !== null && f[k] !== '') fields[k] = f[k];
    if (!x.missing?.length) delete fields[DRAFT_F.missing];
  }
  fields[DRAFT_F.test] = old.test;
  fields[DRAFT_F.notes] = [
    `${x.plan === 'replace' ? 'Same terms, remade' : 'Changed terms, made'} in HQ on ${x.today} from ${old.id} ("${old.title}", ${old.status || 'not sent'}) on Alex's ✅${x.card ? ` (card ${x.card})` : ''}.`,
    'Sent by HQ once Dulcy Sign has prepared it.',
  ].join(' ');
  for (const k of HQ_NEVER_WRITE) delete fields[k];
  delete fields[KF.snapshot]; delete fields[KF.lastError];
  return fields;
}

// ---------- the card ----------
export interface CardInput {
  mode: Mode; plan: Plan; row: ContractRow; agent: string; why?: string;
  /** change: the changes as asked (kept for Request changes) and the new terms. */
  changes?: Record<string, unknown>; draft?: DraftInput; changed?: string[]; newFields?: Record<string, unknown>;
  threadId?: number | null; revises?: { rec: string; notes: string; changed?: string; cant?: string };
}
const VERB: Record<Plan, string> = { resend: 'Resend contract', issue: 'Send contract', void: 'Void contract', replace: 'Resend contract (new copy)', change: 'Change and resend contract' };

/** The Decision card's fields. Says exactly what the ✅ writes. Pure. */
export function contractCardFields(x: CardInput): Record<string, unknown> {
  const c = x.row;
  const who = c.company || c.legalName || c.title || 'the client';
  const testTag = c.test ? ' (Test)' : '';
  const to = `${c.signer || 'the signer'} <${c.email || 'no email'}>`;
  const voidOld = !!c.contractId && c.status !== 'voided';
  const fix: Record<Plan, string> = {
    resend: `On ✅: Dulcy Sign resends the signing invitation for this same contract to ${to}${c.review === APPROVED_TO_SEND ? '' : ' (Contract Review Status set to "Approved to send")'}, Action = "Resend invitation". Same contract, same terms; nothing else changes.`,
    issue: `On ✅: this contract is sent for the first time to ${to}: Contract Review Status = "Approved to send", Action = "Issue invitation". Same terms as prepared.`,
    void: `On ✅: Dulcy Sign voids this contract (Action = "Void"): ${c.signer || 'the signer'} can no longer sign it. Nothing is sent.`,
    replace: [`On ✅ (it is ${c.status}, so it can't simply be resent):`,
      voidOld ? '1. Void the old contract (Action = "Void").' : `1. The old contract is already ${c.status}: not touched.`,
      '2. Make a new contract with the SAME terms (a new Contracts row: Contract Review Status = "Approved to send", Action = "Create draft").',
      `3. Once Dulcy Sign has prepared the new draft${voidOld ? ' and the old one is voided' : ''}, send it to ${to} (Action = "Issue invitation").`].join('\n'),
    change: [`On ✅:`,
      voidOld ? '1. Void the old contract (Action = "Void").' : `1. The old contract ${c.contractId ? `is already ${c.status}` : 'was never issued'}: not touched.`,
      `2. Make a new contract with the changed terms below (a new Contracts row: Contract Review Status = "Approved to send", Action = "Create draft").`,
      `3. Once Dulcy Sign has prepared the new draft${voidOld ? ' and the old one is voided' : ''}, send it to ${(x.draft?.signerName || c.signer) || 'the signer'} <${x.draft?.signerEmail || c.email}> (Action = "Issue invitation").`].join('\n'),
  };
  const top = [...revisedLines(x.revises), ...(x.changed ?? [])];
  const details = [
    x.plan === 'change' || x.plan === 'replace' ? `New contract terms${x.plan === 'replace' ? ' (the same as the old one)' : ''}:` : '',
    ...(x.plan === 'change' && x.draft ? termLines(x.draft) : x.plan === 'replace' ? termLines(draftFromRow(c.fields)) : []),
    `Contract record: ${c.id}${c.contractId ? ` (Dulcy Sign ${c.contractId})` : ''}`,
    'On ✅ the contract is read again first: if its status changed (signed meanwhile) or another action is waiting, nothing is done.',
    c.test ? 'Test contract (Test Only ticked): handled the same way; no real client signs it.' : '',
    x.revises ? `Revises: ${x.revises.rec}` : '',
  ].filter(Boolean).join('\n');
  return {
    [DF.title]: `${VERB[x.plan]}${testTag}: ${clip(who, 100)}`, [DF.agent]: x.agent, [DF.status]: 'New', [DF.client]: clip(who, 100),
    [DF.issue]: [...top, x.why ? `Alex asked: ${clip(x.why, 400)}` : `Alex asked in ${x.agent}'s chat.`].join('\n'),
    [DF.checked]: [
      c.test ? 'TEST contract (Test Only ticked).' : '',
      `Client: ${who}${c.legalName && c.legalName !== who ? ` (${c.legalName})` : ''}`,
      `Signer: ${to}`,
      `Contract: ${c.title || '(no title)'}`,
      `Current status: ${statusText(c)}`,
    ].filter(Boolean).join('\n'),
    [DF.fix]: fix[x.plan],
    [DF.details]: details.slice(0, 9_000),
    [DF.action]: CONTRACT_ACTIONS[x.mode],
    [DF.actionInput]: JSON.stringify({
      mode: x.mode, plan: x.plan, contractRec: c.id, status: c.status, contractId: c.contractId, test: c.test, signerEmail: c.email,
      ...(x.changes ? { changes: x.changes } : {}), ...(x.newFields ? { newFields: x.newFields } : {}), ...(x.why ? { why: clip(x.why, 400) } : {}),
      ...(x.threadId ? { threadId: x.threadId } : {}),
    }),
  };
}
/** "Changed: …" / "Can't do: …" on top of a revised card (the same lines chatPlan.revisedLines writes). Pure. */
export function revisedLines(r?: { changed?: string; cant?: string }): string[] {
  if (!r) return [];
  const one = (t: unknown) => clip(String(t ?? '').replace(/^\s*(changed|can'?t do( yet)?)\s*:\s*/i, ''), 300);
  return [one(r.changed) ? `Changed: ${one(r.changed)}` : '', one(r.cant) ? `Can't do: ${one(r.cant)}` : ''].filter(Boolean);
}

/** Read Contracts (all rows: the table is small; same read as HQ Sales). */
export async function readContracts(at: Pick<HqAirtable, 'list'>): Promise<ContractRow[]> {
  return (await at.list(CONTRACTS_TABLE, '', READ, 2000)).map(contractRow);
}
export async function readContract(at: Pick<HqAirtable, 'get'>, rec: string): Promise<ContractRow | null> {
  if (!isRec(rec)) return null;
  const r = await at.get(CONTRACTS_TABLE, rec, READ);
  return r ? contractRow(r) : null;
}

/** Build and save the card for one contract. Throws a plain message (no card made) when the change is not valid. */
export async function createContractCard(x: { db: Db; at: HqAirtable; agent: string; mode: Mode; row: ContractRow; changes?: Record<string, unknown>; why?: string; threadId?: number | null; by: string; today: string; revises?: CardInput['revises'] }): Promise<{ rec: string; plan: Plan; changed: string[] }> {
  const p = planFor(x.mode, x.row);
  if ('refuse' in p) throw new Error(p.refuse);
  let draft: DraftInput | undefined; let changed: string[] = []; let newFields: Record<string, unknown> | undefined;
  if (p.plan === 'change') {
    const changes = cleanChanges(x.changes);
    if (!Object.keys(changes).length) throw new Error('say what to change (e.g. monthly 2000, startDate 2026-12-15): no card was made');
    const old = draftFromRow(x.row.fields);
    const v = applyChanges(old, changes, x.today);
    if (v.errors.length) throw new Error(`the changed terms don't pass the contract checks: ${v.errors.join(' ')} No card was made`);
    changed = changedLines(old, v.draft);
    if (!changed.length) throw new Error('those changes leave the contract exactly as it is: nothing to change, no card was made');
    draft = v.draft;
    newFields = newRowFields(x.row, { plan: 'change', draft, missing: v.missing, by: x.by, today: x.today });
  } else if (p.plan === 'replace') newFields = newRowFields(x.row, { plan: 'replace', by: x.by, today: x.today });
  const rec = await x.at.create(DECISIONS, contractCardFields({ mode: x.mode, plan: p.plan, row: x.row, agent: x.agent, why: x.why, changes: p.plan === 'change' ? cleanChanges(x.changes) : undefined, draft, changed, newFields, threadId: x.threadId, revises: x.revises }));
  return { rec, plan: p.plan, changed };
}

// ---------- Cole's chat tools ----------
const FIND = { type: 'string', description: 'The client / deal name (company, legal name, contract title or the signer\'s name) or the signer\'s email' };
const CONTRACT = { type: 'string', description: 'The contract record (rec…) when Alex picked one of several you listed' };
const WHY = { type: 'string', description: 'What Alex asked, in his words (one line)' };
export const CHANGES_SCHEMA = {
  type: 'object', additionalProperties: false,
  description: 'ONLY the terms that change (the draft form\'s fields). Money as numbers in USD. Leave out everything that stays.',
  properties: {
    dealType: { type: 'string', enum: ['retainer', 'per_call'] },
    monthly: { type: ['number', 'null'], description: 'Retainer: the monthly fee. Pay per call: the monthly tech fee' },
    perCall: { type: ['number', 'null'], description: 'Pay per call: the fee per qualified call' },
    initialFee: { type: ['number', 'null'], description: 'Pay per call only: the one-time initial fee (null removes it)' },
    startDate: { type: 'string', description: 'YYYY-MM-DD (not more than 60 days ago)' },
    signerName: { type: 'string' }, signerEmail: { type: 'string' }, legalName: { type: 'string' }, company: { type: 'string' }, address: { type: 'string' },
    serviceKey: { type: 'string', enum: ['cold_email', 'omnichannel'] },
    termKey: { type: 'string', enum: ['month_to_month', 'min_3', 'min_6'], description: 'Month to month / 3-month minimum / 6-month minimum, all 14-day notice' },
    scopeKeys: { type: 'array', items: { type: 'string' }, description: 'Scope items by key (retainer: cold_email, lead_lists, optimization, slack_updates, funnel, coaching, portal; pay per call: ppc_system, ppc_manage, ppc_list)' },
    clientRespondsToLeads: { type: 'boolean' },
    specialTerms: { type: 'string', description: 'The special terms note (after the clause)' },
    service: { type: 'string' }, scope: { type: 'string' }, term: { type: 'string', description: 'Own wording only when Alex dictates it; else termKey' },
    channels: { type: 'object', additionalProperties: false, properties: { linkedin: { type: 'boolean' }, aiCaller: { type: 'boolean' }, directMail: { type: 'boolean' } } },
  },
};
export const CONTRACT_TOOLS = [
  {
    name: 'resend_contract',
    description: 'Resend a Dulcy Sign contract (it expired, they did not sign, they lost the email). Makes ONE Decision card for Alex; nothing is written to the contract until he taps Approve. Sent / viewed: Dulcy Sign resends the invitation. Expired / declined / voided: the card voids the old one, makes a new contract with the same terms and sends it. A draft never sent: the card sends it. ONLY when Alex asked in this chat.',
    input_schema: { type: 'object', properties: { find: FIND, contract: CONTRACT, why: WHY }, required: ['find'], additionalProperties: false },
  },
  {
    name: 'void_contract',
    description: 'Void ("take out") a Dulcy Sign contract so it can no longer be signed. Makes ONE Decision card; nothing happens until Alex taps Approve. ONLY when Alex asked in this chat.',
    input_schema: { type: 'object', properties: { find: FIND, contract: CONTRACT, why: WHY }, required: ['find'], additionalProperties: false },
  },
  {
    name: 'change_and_resend_contract',
    description: 'Change a contract\'s terms and send the corrected one: the card shows each "Changed: …" line against the old contract; on Alex\'s Approve the old one is voided, a new contract with the changed terms is made and sent once Dulcy Sign has prepared it. ONLY when Alex asked in this chat. Give only the terms that change.',
    input_schema: { type: 'object', properties: { find: FIND, contract: CONTRACT, why: WHY, changes: CHANGES_SCHEMA }, required: ['find', 'changes'], additionalProperties: false },
  },
] as const;
export const CONTRACT_TOOL_NAMES: readonly string[] = CONTRACT_TOOLS.map((t) => t.name);
const MODE_OF_TOOL: Record<string, Mode> = { resend_contract: 'resend', void_contract: 'void', change_and_resend_contract: 'change' };

export function contractGuide(): string {
  return ['Contracts (resend_contract, void_contract, change_and_resend_contract; Alex 2026-12-03):',
    '- You CAN resend a contract, void (take out) a contract, and change a contract and send the corrected one. Never say you can\'t. Each makes ONE Decision card under your answer; nothing is written to the contract or sent until Alex taps Approve.',
    '- This is the one exception to "you never send" for contracts: the card is the send, and only Alex\'s Approve on it writes anything.',
    '- Only when Alex asks in this chat ("resend the Acme contract, it expired", "take out the old one", "make it $2,000 a month and resend"). Never on your own initiative.',
    '- Find it by the client / deal name or the signer\'s email. If several contracts match, the tool lists them: ask Alex which one in one line each (title, signer, status) and call again with contract = its rec. Never guess.',
    '- Expired, declined or voided contracts are not simply resent: the card voids the old one, makes a new contract with the same terms and sends it. Say that in one line.',
    '- change_and_resend_contract: pass ONLY the terms that change (the draft form\'s fields). If the checks refuse them (e.g. a start date more than 60 days ago), ask Alex for the missing piece.',
    '- Test contracts work the same; the card says "Test".',
    '- Tell Alex in one line what the card does (client, signer, current status, what happens on Approve) and that nothing happens until he approves it.',
  ].join('\n');
}

export interface ToolCtx { db: Db; at?: HqAirtable; owner: boolean; asked: boolean; agent: string; threadId: number; by: string; today: string }
/** The three chat tools. Throws (shown to the agent) when one may not run. */
export async function runContractTool(x: ToolCtx, name: string, input: any): Promise<{ source: string; data: unknown; note: string; card?: string }> {
  const mode = MODE_OF_TOOL[name];
  if (!mode) throw new Error(`unknown tool ${name}`);
  if (!x.owner || x.asked || !CONTRACT_AGENTS.includes(x.agent)) throw new Error(`${name} is for Cole in Alex's own chat only`);
  if (!x.at) throw new Error('The database is not connected on this server (no API key)');
  const find = String(input?.find ?? '').trim();
  const pick = String(input?.contract ?? '').trim();
  let row: ContractRow | null = null;
  if (pick) {
    if (!isRec(pick)) throw new Error('contract must be a record id (rec…) from the list you showed Alex');
    row = await readContract(x.at, pick);
    if (!row) throw new Error(`no contract ${pick}: ask Alex which one`);
  } else {
    if (find.length < 2) throw new Error('find: the client / deal name or the signer\'s email');
    const found = matchContracts(await readContracts(x.at), find);
    if (!found.length) throw new Error(`no contract matches "${clip(find, 60)}" (title, company, legal name, signer name or email): ask Alex for the client or the signer's email. No card was made`);
    const ok = found.filter((c) => !('refuse' in planFor(mode, c)));
    const list = (cs: ContractRow[]) => cs.slice(0, 10).map((c) => ({ contract: c.id, title: c.title, client: c.company || c.legalName, signer: `${c.signer} <${c.email}>`, status: statusText(c), test: c.test, created: c.created.slice(0, 10) }));
    if (!ok.length) {
      return { source: 'Contracts', note: `${found.length} match, none to ${mode}`, data: { made: false, matches: list(found), why_not: found.slice(0, 5).map((c) => (planFor(mode, c) as { refuse: string }).refuse), tell_alex: 'No card was made: say why in one line (from why_not) and what would work instead.' } };
    }
    if (ok.length > 1) {
      return { source: 'Contracts', note: `${ok.length} contracts match: asked which one`, data: { made: false, ask_alex: `${ok.length} contracts match "${clip(find, 60)}". No card was made: ask Alex which one (one line each: title, signer, status), then call again with contract = its rec. Never guess.`, candidates: list(ok) } };
    }
    row = ok[0];
  }
  const why = String(input?.why ?? '').trim();
  const { rec, plan, changed } = await createContractCard({ db: x.db, at: x.at, agent: x.agent, mode, row, changes: input?.changes, why, threadId: x.threadId, by: x.by, today: x.today });
  await linkCard(x.db, { rec, threadId: x.threadId, agent: x.agent, by: x.by }).catch(() => undefined);
  const said: Record<Plan, string> = {
    resend: 'resends the invitation for the same contract',
    issue: 'sends the prepared contract for the first time',
    void: 'voids it (it can no longer be signed)',
    replace: `voids the old one${row.status === 'voided' ? ' (already voided)' : ''}, makes a new contract with the same terms and sends it once Dulcy Sign has prepared it`,
    change: 'voids the old one, makes a new contract with the changed terms and sends it once Dulcy Sign has prepared it',
  };
  return {
    source: 'Contracts, Decisions', card: rec,
    note: `card: ${CONTRACT_ACTIONS[mode]} ${clip(row.company || row.title, 50)}${row.test ? ' (Test)' : ''}`,
    data: { made: true, card: rec, plan, client: row.company || row.legalName, signer: `${row.signer} <${row.email}>`, title: row.title, status: statusText(row), test: row.test, changed,
      tell_alex: `One line: the card is under this answer; on Approve it ${said[plan]}. Nothing is written to the contract or sent until Alex approves it.` },
  };
}

// ---------- the ✅: writes only through an approved card ----------
/** Proof that Alex approved this exact contract card. Only this module makes one (a private set), so no other code can. */
export interface ContractGrant { readonly card: string; readonly mode: Mode; readonly plan: Plan; readonly recs: readonly string[] }
const GRANTS = new WeakSet<ContractGrant>();
/** The Action each plan may write. */
const ALLOWED: Record<Plan, ContractActionValue[]> = { resend: ['Resend invitation'], issue: ['Issue invitation'], void: ['Void'], replace: ['Void', 'Create draft', 'Issue invitation'], change: ['Void', 'Create draft', 'Issue invitation'] };

/** Read the Decision: Alex approved it (not auto-approve), it is a contract card for this contract. null = not approved. */
export async function approvedGrant(at: Pick<HqAirtable, 'get'>, card: string, contractRec: string, extraRecs: string[] = []): Promise<ContractGrant | null> {
  if (!isRec(card)) return null;
  const r = await at.get(DECISIONS, card, DECISION_FIELDS);
  if (!r) return null;
  const c = toCard(r);
  const mode = modeOfAction(c.action);
  const by = text(r.fields[DF.decidedBy]);
  if (!mode || !['Approved', 'Done'].includes(c.status) || !by || /auto-approve/i.test(by)) return null;
  let input: any = {};
  try { input = JSON.parse(text(r.fields[DF.actionInput]) || '{}'); } catch { return null; }
  if (input.contractRec !== contractRec || input.mode !== mode) return null;
  const plan = String(input.plan) as Plan;
  if (!ALLOWED[plan]) return null;
  const g: ContractGrant = Object.freeze({ card, mode, plan, recs: [contractRec, ...extraRecs.filter(isRec)] });
  GRANTS.add(g);
  return g;
}
/** The only HQ code that writes Action / Review Status on a Contracts row. */
export async function writeContract(at: Pick<HqAirtable, 'update' | 'create'>, g: ContractGrant, rec: string | null, fields: Record<string, unknown>): Promise<string> {
  if (!GRANTS.has(g)) throw new PermanentError('no approved contract card: nothing written');
  if (rec !== null && !g.recs.includes(rec)) throw new PermanentError(`contract ${rec} is not on the approved card: nothing written`);
  if (rec === null && g.plan !== 'replace' && g.plan !== 'change') throw new PermanentError('this card makes no new contract: nothing written');
  const problem = contractWriteProblem(fields, { action: ALLOWED[g.plan], review: g.plan !== 'void' });
  if (problem) throw new PermanentError(`${problem}: nothing written`);
  if (rec === null) return at.create(CONTRACTS_TABLE, fields);
  await at.update(CONTRACTS_TABLE, rec, fields);
  return rec;
}

/** Tests replace `at` (the stages build their own Airtable client from the config). */
export const contractRuntime: { at: (cfg: Config) => HqAirtable } = {
  at: (cfg) => {
    if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
    return createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  },
};

type StageCtx = Pick<JobContext, 'db' | 'cfg' | 'dryRun' | 'step'> & { job: Pick<JobContext['job'], 'id' | 'record_id' | 'input'> };

/** cole.contract_action: Alex approved a contract card. Re-reads the contract, then writes exactly what the card said. */
export async function contractActionStage(ctx: StageCtx): Promise<Record<string, unknown>> {
  const i = (ctx.job.input ?? {}) as { mode?: Mode; plan?: Plan; contractRec?: string; status?: string; newFields?: Record<string, unknown> };
  const card = ctx.job.record_id;
  if (!isRec(card) || !isRec(i.contractRec) || !i.plan) throw new PermanentError('the card has no contract record or plan: nothing done');
  const at = contractRuntime.at(ctx.cfg);
  const g = await approvedGrant(at, card, i.contractRec);
  if (!g || g.plan !== i.plan) throw new PermanentError('this card is not approved by Alex (or is not a contract card): nothing done');
  const row = await readContract(at, i.contractRec);
  if (!row) throw new PermanentError(`contract ${i.contractRec} is gone: nothing done`);
  // Writes already made by an earlier attempt are not checked again (they changed the row themselves).
  const started = (await ctx.db.query(`SELECT 1 FROM steps WHERE job_id=$1 AND status='done' LIMIT 1`, [ctx.job.id])).rows.length > 0;
  if (!started) {
    if ((row.status || '') !== (i.status || '')) throw new PermanentError(`The contract's status changed from "${i.status || 'not sent'}" to "${row.status || 'not sent'}" since the card was made: nothing done. Ask Cole for a new card.`);
    if (row.action) throw new PermanentError(`The contract already has an action waiting in Dulcy Sign ("${row.action}"): nothing done.`);
  }
  const who = `${row.signer} <${row.email}>`;
  const review = row.review === APPROVED_TO_SEND ? {} : { [REVIEW_F]: APPROVED_TO_SEND };
  const voidOld = !!row.contractId && row.status !== 'voided';
  const would: Record<Plan, string> = {
    resend: `resend the invitation for ${row.id} to ${who}`, issue: `send ${row.id} to ${who} for the first time`, void: `void ${row.id}`,
    replace: `${voidOld ? `void ${row.id}, ` : ''}make a new contract with the same terms and send it to ${who} once prepared`,
    change: `${voidOld ? `void ${row.id}, ` : ''}make a new contract with the changed terms and send it once prepared`,
  };
  if (ctx.dryRun) return { message: `Dry run (${CONTRACT_KIND} is not in LIVE_STAGES): would ${would[i.plan]}. Nothing was written.` };
  if (i.plan === 'resend') {
    await ctx.step('resend', () => writeContract(at, g, row.id, { ...review, [ACTION_F]: 'Resend invitation' }));
    return { message: `Asked Dulcy Sign to resend the invitation for "${row.title}" to ${who}. Its status shows on the contract.` };
  }
  if (i.plan === 'issue') {
    await ctx.step('issue', () => writeContract(at, g, row.id, { [REVIEW_F]: APPROVED_TO_SEND, [ACTION_F]: 'Issue invitation' }));
    return { message: `Asked Dulcy Sign to send "${row.title}" to ${who}. Its status shows on the contract.` };
  }
  if (i.plan === 'void') {
    await ctx.step('void', () => writeContract(at, g, row.id, { [ACTION_F]: 'Void' }));
    return { message: `Asked Dulcy Sign to void "${row.title}" (${who} can no longer sign it).` };
  }
  // replace / change: void the old one, make the new row, then the issue job sends it once Dulcy Sign has prepared it.
  const fields = { ...(i.newFields ?? {}) };
  for (const k of HQ_NEVER_WRITE) delete fields[k];
  if (!Object.keys(fields).length) throw new PermanentError('the card has no terms for the new contract: nothing done');
  if (voidOld) await ctx.step('void-old', () => writeContract(at, g, row.id, { [ACTION_F]: 'Void' }));
  const out = await ctx.step('create-new', async () => ({ id: await writeContract(at, g, null, { ...fields, [REVIEW_F]: APPROVED_TO_SEND, [ACTION_F]: 'Create draft' }) }));
  const { enqueue } = await import('../queue.js');
  const { STAGES } = await import('../stages/index.js');
  const def = STAGES[ISSUE_KIND];
  await ctx.step('issue-job', async () => {
    const q = await enqueue(ctx.db, { kind: ISSUE_KIND, recordId: out.id, input: { card, oldRec: row.id, newRec: out.id, voidOld }, requestId: `contract-issue:${out.id}`,
      dryRun: ctx.cfg.dryRun && !ctx.cfg.liveStages.includes(ISSUE_KIND), maxAttempts: def?.maxAttempts ?? 3, deadlineMs: def?.deadlineMs ?? 6 * 3_600_000, runAfterMs: 30_000 });
    return { job: Number(q.job.id) };
  });
  return { message: `${voidOld ? `Asked Dulcy Sign to void "${row.title}". ` : ''}Made the new contract ${out.id} (${i.plan === 'change' ? 'changed terms' : 'same terms'}); it is sent to ${who} once Dulcy Sign has prepared it${voidOld ? ' and the old one is voided' : ''}.`, newContract: out.id };
}

/** The new row's own job input check: it is the row the approved card's job made (its "create-new" step). */
async function madeByCard(db: Db, card: string, newRec: string): Promise<boolean> {
  const r = await db.query(`SELECT s.output FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.kind=$1 AND j.record_id=$2 AND s.step_key='create-new' AND s.status='done'`, [CONTRACT_KIND, card]);
  return r.rows.some((x) => (x.output as any)?.id === newRec);
}

export const ISSUE_WAIT_MS = 60_000;
/** cole.contract_issue: sends the new row once Dulcy Sign has prepared it and the old one can no longer be signed. */
export async function contractIssueStage(ctx: StageCtx): Promise<Record<string, unknown>> {
  const i = (ctx.job.input ?? {}) as { card?: string; oldRec?: string; newRec?: string; voidOld?: boolean };
  if (!isRec(i.card) || !isRec(i.oldRec) || !isRec(i.newRec)) throw new PermanentError('no card, old or new contract on the job: nothing sent');
  if (!(await madeByCard(ctx.db, i.card, i.newRec))) throw new PermanentError(`contract ${i.newRec} was not made by card ${i.card}: nothing sent`);
  const at = contractRuntime.at(ctx.cfg);
  const g = await approvedGrant(at, i.card, i.oldRec, [i.newRec]);
  if (!g || (g.plan !== 'replace' && g.plan !== 'change')) throw new PermanentError('the card is not an approved resend / change card: nothing sent');
  const [old, neu] = await Promise.all([readContract(at, i.oldRec), readContract(at, i.newRec)]);
  if (!old || !neu) throw new PermanentError('the old or the new contract is gone: nothing sent');
  const report = async (msg: string) => { await at.update(DECISIONS, i.card!, { [DF.result]: msg.slice(0, 1_900) }).catch(() => undefined); return { message: msg, newContract: neu.id }; };
  // Already sent (an earlier attempt, or by hand).
  if (neu.contractId || ['sent', 'in_progress', 'completed'].includes(neu.status)) return report(`New contract ${neu.id} is ${neu.status || 'issued'}.`);
  // The old one first: signed meanwhile = stop; void still running = wait; void failed while it could still be signed = stop.
  if (SIGNED.includes(old.status)) {
    throw new PermanentError(`The old contract ${old.id} was signed (${old.status}) before the new one went out: the new contract ${neu.id} was NOT sent (it stays a draft). Tell Alex.`);
  }
  if (i.voidOld && !CLOSED.includes(old.status)) {
    if (old.action) throw new WaitError(`waiting for Dulcy Sign to void ${old.id}`, ISSUE_WAIT_MS);
    if (old.lastError) throw new PermanentError(`Dulcy Sign did not void the old contract ${old.id} (${clip(old.lastError, 200)}): the new contract ${neu.id} was NOT sent.`);
    throw new WaitError(`waiting for ${old.id} to show voided`, ISSUE_WAIT_MS);
  }
  // The new draft: prepared = Dulcy Sign wrote the preparation snapshot (or a v1 draft with a Contract ID) and cleared Action.
  if (neu.action === 'Create draft' || (!neu.prepared && !neu.contractId)) {
    if (!neu.action && neu.lastError) throw new PermanentError(`Dulcy Sign did not prepare the new contract ${neu.id} (${clip(neu.lastError, 200)}): nothing sent.`);
    throw new WaitError(`waiting for Dulcy Sign to prepare ${neu.id}`, ISSUE_WAIT_MS);
  }
  if (neu.action && neu.action !== 'Issue invitation') throw new WaitError(`waiting for "${neu.action}" on ${neu.id}`, ISSUE_WAIT_MS);
  if (neu.lastError && !neu.action) throw new PermanentError(`Dulcy Sign prepared ${neu.id} but says: ${clip(neu.lastError, 300)}. Nothing sent: fix the terms and ask Cole again.`);
  if (ctx.dryRun) return { message: `Dry run (${ISSUE_KIND} is not in LIVE_STAGES): would send the new contract ${neu.id} to ${neu.signer} <${neu.email}>. Nothing was written.` };
  await ctx.step('issue-new', () => writeContract(at, g, neu.id, { [REVIEW_F]: APPROVED_TO_SEND, [ACTION_F]: 'Issue invitation' }));
  return report(`Asked Dulcy Sign to send the new contract ${neu.id} ("${neu.title}") to ${neu.signer} <${neu.email}>.${i.voidOld ? ` The old one (${old.id}) is ${old.status}.` : ''}`);
}
