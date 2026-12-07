// Atlas runs new-client onboarding, Phase 1 (Alex 2026-11-29, RULES "Onboarding, as Alex runs it";
// automations/onboarding-map-2026-11-29.md). Alex's flow: agreement sent → client signs → payment → the client gets the
// onboarding form email + the onboarding-call booking; both must be done → then domains/inboxes are bought and the
// first campaign is built, timed to launch the day warm-up ends.
//
// atlas.onboard_prepare (one client, or a sweep of the new ones):
//   1. ONE row per client (client_onboarding, keyed by the main Workspace IDs record AND the client's name key): a
//      second signal never makes a second row, card, workspace or purchase. Two Workspace IDs records (not the
//      "(internal)" copy) or two EmailBison workspaces for one client = a Riley System Issue + Alex is told, and
//      nothing is bought.
//   2. The live checklist (11 steps), every state read from the real sources: Workspace IDs, Contracts, Client
//      Invoices, Onboarding, Client Meetings, Domain Purchase Requests, Email Accounts, Domains (Airtable), Close
//      (meetings, the two standard emails), EmailBison (the client's inboxes), the engine's own replier drafts and
//      campaign plans. What cannot be read is UNKNOWN; nothing is guessed. Shown in HQ (client page) and as Atlas's
//      task with real steps.
//   3. When payment + form are in (and nothing is missing): Atlas sets ONE random strong mailbox password for the
//      client on the Onboarding record (the field the existing n8n purchase flow reads; never returned, logged or put
//      on a card), makes the Domain Purchase Request (Draft) through the existing HQ Buy path and presses Quote
//      (free). Missing onboarding fields = the card says which ones instead.
//   4. ONE Decision "Onboard <client>": checklist, quote, warm-up end, what ✅ does. ✅ (atlas.onboard_approve) ticks
//      Approve Purchase for exactly that quote, the same as HQ's Approve. A refreshed quote (24 h expiry, a new
//      package size) updates the same card. Nothing is bought without it.
//   5. Form reminders every 3 days (max 4, stop on submit): each one waits on the checklist with a Send button; Alex's
//      tap sends it from his Gmail (hq/sendAlexEmail.ts, the one Gmail send: a reply in his thread with the signer, his
//      signature, never twice). Nothing is sent without that tap (Alex 2026-12-07: "make sure the email thing is universal").
//   6. The first campaign: the pipeline's new-client trigger waits for form + call (holdFirstCampaign) and the plan
//      waits before its inbox step until the warm-up end day (launchGate).
// Dry run (atlas.onboard_prepare not in LIVE_STAGES): the checklist and Atlas's task are kept (HQ's own tables);
// nothing is written to Airtable (no password, no request, no quote, no card, no Riley issue).
import { randomInt, createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { CloseActivity, CloseClient } from '../providers/close.js';
import type { HqAirtable } from '../hq/decisions.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createCloseClient } from '../providers/close.js';
import { bisonFor, createBisonClient } from '../providers/emailbison.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { val } from './emailsFields.js';
import { logActivity } from '../activity.js';
import { clientKey, groupWorkspaces, isFreeCampaigns } from '../hq/clients.js';
import { DPR, PURCHASES } from '../hq/deliverability.js';
import { approvePurchaseRequest, createPurchaseRequest, quotePurchaseRequest, type BuyActor } from '../hq/deliverabilityBuy.js';
import { upsertAgentTask } from '../hq/agentTasks.js';
import { upsertIssues, ISSUES, IF } from './riley.js';
import { shortClient } from './ada.js';

// ---------- Tables and fields (airtable/SCHEMA.md) ----------
export const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** Workspace IDs fields read by NAME (the same reads groupWorkspaces and HQ Buy use). Never EmailBison API, Logins. */
export const WS_FIELDS = ['Name', 'ID', 'Status', 'Client Type', 'Client', 'Created', 'Initial Payment Received', 'Onboarding', 'Onboarding_form_submitted', 'Slack Channel', 'Contracts'] as const;
export const ONBOARDING = 'tbljhM1JmUwr99tu4';
/** Onboarding answers Atlas reads. NEVER ci_password, LinkedIn Password, 2FA secret key (it only WRITES ci_password). */
export const OB = {
  fullName: 'fldaC92hnYYPogUvw', salesPerson: 'fldgvimk1wMZjiqdW', photo: 'fldfk5dbCMmOzphAy', suggested: 'fldOgdWlZoDhMf3ZD', pattern: 'fldC5C53yiSgmtvDK',
  website: 'fld6EvR6lV0EnmVFK', domain: 'fldb25eU2V0Wv7kgt', sell: 'fld1AjmO7gSRAZTnw', market: 'fldt14pabzQ15V55U', email: 'fld0aNQPMhyEZRhn5', company: 'fldVkfXhGnNgKwDYN',
  created: 'fldXzgvvLUGoErYsi', modified: 'flddct7YrB0beH2qQ', ws: 'fldNZEHEBArPZSvMZ',
} as const;
/** Write only (the existing purchase flow reads it at quote time). Never read by the engine. */
const OB_PASSWORD = 'fldVSYmIVrxbJrEIo';
export const CONTRACTS = 'tblFhsgZ970B44r1s';
export const CT = {
  status: 'fldjdDX4PbGCnnJfB', completed: 'fldCGwKkFODyXlAc7', clientSigned: 'fldyKVAB393Jxqzcu', signer: 'fldgZKKn1K39cOKfJ', signerEmail: 'fldr55scbJVzVd0k6',
  closeLead: 'fldPPCevXj2yvmCZs', scope: 'fldnVl0jQ1MVPayCM', terms: 'fldLB38PzTvELJbJr', service: 'fldd1czx7q8b2RmZi', test: 'fldPPC0a2JjLYsddn',
} as const;
export const INVOICES = 'tblxGQqMzeEu23iHi';
export const INV = { amount: 'fld9hZw9TzROZKmQc', date: 'fldl4ud7hTdlXsSSZ', type: 'fld4EjkIMQbPrW5I3', client: 'fldsMWMdN7B4YkMo8', status: 'fldNJY30aY5EZweAX' } as const;
export const MEETINGS = 'tbldiv2czPkJ1zeQE';
export const MT = { title: 'fldEitoqz9B06ExOK', date: 'fldyAKXA0S55vzYS7', ws: 'fldmvBRq7vliUvJPU', hide: 'fld4MD7KJr1RpbGdc' } as const;
export const ACCOUNTS = 'tblMSOBJ0wMgxSg4l';
export const AC = { email: 'fldRYSB93NNdBc4Js', client: 'flduDcGap2GSsqUia', emailId: 'fldR19WUqSSBVQcPO', workspaceId: 'fldWB4pvEgQ8aYlT2', warmupStart: 'fldURrj0qP1DnAKyD', emailStatus: 'fldvyAN2hm6gmfG86' } as const;
export const DOMAINS = 'tblJHdcoT1x3vh3DN';
export const DO = { domain: 'fld1CJjKp6bfC9nD8', client: 'fld1TKnHmhsVsDFxh' } as const;
/** The DPR fields Atlas reads (never "Mailbox Password"). */
export const DPR_READ = [DPR.request, DPR.client, DPR.count, DPR.provider, DPR.status, DPR.approve, DPR.error, DPR.mailboxes, DPR.selected, DPR.quoteToday, DPR.monthlyCost, DPR.quoteAt, DPR.available, DPR.orderId];

// ---------- Alex's numbers ----------
export const ONBOARD_ACTION = 'Approve Onboarding Purchase';
/** RULES 2026-11-29 (7): typical 10-20 meetings a month ≈ 50 domains / 100 inboxes; decided on the sales call. */
export const DEFAULT_PACKAGE = { domains: 50, inboxes: 100 } as const;
export const INBOXES_PER_DOMAIN = 2;
/** The 14-day warm-up (map step 19). */
export const WARMUP_DAYS = 14;
/** A Cheap Inboxes quote is good for 24 hours (the n8n v4 quote guard). */
export const QUOTE_TTL_MS = 24 * 3_600_000;
/** SOP 146 step 2: a reminder every 3 days until the form is in; at most 4 (Alex's brief). */
export const REMINDER_EVERY_DAYS = 3;
export const REMINDER_MAX = 4;
/** The live switch for sending form reminders (the onboarding agent's own stage). */
export const REMINDER_STAGE = 'atlas.onboard_prepare';
/** A Workspace IDs record made in the last N days is a new client (n8n Pt1 makes it at signing). */
export const ONBOARD_WINDOW_DAYS = 45;
/** The Onboarding Form automation writes its own (predictable) password on submit: Atlas sets the client's only after this. */
export const FORM_SETTLE_MS = 10 * 60_000;
/** The two standard emails n8n Pt1 sends through Close (map step 3). Template ids, not secrets. */
export const STANDARD_EMAILS = { thanks: 'tmpl_dxPbAzOjV9nTKAvDfp47PTRRQhIjs6Ysou8xVS82yWl', portal: 'tmpl_TeZcJUEf5fYNhH57J8Z5hddLqtL9hYsNb7FlQYYJOOG' } as const;
const DAY = 86_400_000;

// ---------- Small helpers ----------
const ids = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : String((v as { id?: string })?.id ?? ''))).filter((v) => /^rec[A-Za-z0-9]{14}$/.test(v)) : []);
const num = (x: unknown) => { const n = Number(val(x)); return val(x) !== '' && Number.isFinite(n) ? n : null; };
const yes = (x: unknown) => x === true || /^(true|yes|checked)$/i.test(val(x));
export const nyDay = (d: Date | string | number) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const md = (ymd: string) => (/^\d{4}-\d{2}-\d{2}/.test(ymd) ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}` : '');
const etTime = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
export const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const internalCopy = (name: string) => /\(internal\)/i.test(name);
const notPaying = (type: string) => /internal|free|trial/i.test(type);
/** "https://www.Acme.com/about" → "acme.com". Pure. */
export function domainOf(x: string): string {
  return String(x ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0].replace(/\.$/, '');
}

/**
 * One random strong mailbox password (RULES 2026-11-29 (5): random, never a company-name pattern): 20 characters,
 * upper, lower, digits and a symbol each at least once, from crypto. The caller writes it straight to Airtable and
 * keeps no copy. Pure apart from the randomness.
 */
export function strongPassword(len = 20): string {
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ', L = 'abcdefghijkmnopqrstuvwxyz', D = '23456789', S = '!@#%*-_+';
  const all = U + L + D + S;
  const pick = (set: string) => set[randomInt(set.length)];
  const out = [pick(U), pick(L), pick(D), pick(S)];
  while (out.length < Math.max(12, len)) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i--) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out.join('');
}

// ---------- Facts (what the sources say) ----------
export type ItemStatus = 'done' | 'waiting' | 'missing' | 'unknown' | 'failed';
export interface ChecklistItem { key: string; label: string; status: ItemStatus; text: string }
export interface DprFacts {
  id: string; request: string; status: string; count: number | null; approved: boolean; error: string; total: number | null; monthly: number | null;
  quoteAt: string; available: number | null; mailboxes: number | null; selected: string[]; orderId: string;
}
export interface Facts {
  client: string; wsRec: string; bisonId: number | null; group: { id: string; name: string; bisonId: number | null; created: string }[];
  signed: { ok: boolean; text: string; at: string };
  paid: { ok: boolean; text: string; at: string };
  onboarding: { id: string; created: string; first: string; last: string; photo: boolean; suggested: boolean; pattern: boolean; answers: number; domain: string; email: string } | null;
  formSubmitted: boolean;
  call: { state: 'done' | 'booked' | 'none' | 'unknown'; at: string; source: string };
  packageHint: { domains: number | null; inboxes: number | null; source: string };
  dprs: DprFacts[];
  accounts: { total: number; inWorkspace: number; wrongWorkspace: number; notInBison: number; warmupStart: string; liveCheck: string } | null;
  domains: number | null;
  emails: { thanks: string; portal: string } | null;
  slackChannel: boolean;
  signer: { name: string; email: string };
  replier: { state: string; at: string } | null;
  plan: { id: number; state: string; launchNotBefore: string } | null;
  duplicate: { records: { id: string; name: string; bisonId: number | null }[]; bison: { id: number; name: string }[] } | null;
  notes: string[];
}

/** The onboarding fields the purchase flow needs (n8n v4 "Mix Domain Variants"; Alex's list): which are missing. Pure. */
export function missingFields(o: Facts['onboarding']): string[] {
  if (!o) return ['the onboarding form itself (no Onboarding record linked to the client)'];
  const out: string[] = [];
  if (!o.first || !o.last) out.push('Full name (first and last name of who the outreach is sent on behalf of)');
  if (!o.suggested) out.push('Suggested domains');
  if (!o.photo) out.push('Profile photo for the inboxes');
  if (!o.pattern) out.push('Email name pattern (e.g. first, first.last)');
  return out;
}

/**
 * The package size (domains / inboxes) from a contract's scope text, e.g. "50 domains / 100 inboxes" or
 * "100 email accounts". Domains without inboxes = 2 a domain; inboxes without domains = half. null = not found. Pure.
 */
export function packageFromText(text: string): { domains: number; inboxes: number } | null {
  const t = String(text ?? '').replace(/,/g, '');
  const d = /(\d{1,3})\s*(?:\.com\s+|new\s+|sending\s+)?domains?\b/i.exec(t);
  const i = /(\d{1,4})\s*(?:google\s+|microsoft\s+|email\s+|sending\s+|cold\s+)?(?:inboxes|mailboxes|email accounts|accounts|inbox|mailbox)\b/i.exec(t);
  const domains = d ? Number(d[1]) : null; const inboxes = i ? Number(i[1]) : null;
  if (domains && domains > 0) return { domains, inboxes: inboxes && inboxes > 0 ? inboxes : domains * INBOXES_PER_DOMAIN };
  if (inboxes && inboxes > 0) return { domains: Math.ceil(inboxes / INBOXES_PER_DOMAIN), inboxes };
  return null;
}

/** The package to quote: Alex's own number (HQ / Request changes) > the contract > the default (marked "confirm"). Pure. */
export function packageOf(row: Pick<OnboardRow, 'package_domains' | 'package_inboxes' | 'package_source' | 'package_by'> | null, hint: Facts['packageHint']): { domains: number; inboxes: number; source: string; isDefault: boolean } {
  if (row?.package_domains && row.package_by) return { domains: row.package_domains, inboxes: row.package_inboxes || row.package_domains * INBOXES_PER_DOMAIN, source: row.package_source || `set by ${row.package_by}`, isDefault: false };
  if (hint.domains) return { domains: hint.domains, inboxes: hint.inboxes || hint.domains * INBOXES_PER_DOMAIN, source: hint.source, isDefault: false };
  return { domains: DEFAULT_PACKAGE.domains, inboxes: DEFAULT_PACKAGE.inboxes, source: 'default 50 domains / 100 inboxes — confirm (no size on the contract)', isDefault: true };
}

/** "Hi Jane, …" form reminders: every 3 days from the day the form email went out (payment), at most 4, none once the form is in. Pure. */
export function reminderPlan(baseDay: string, formIn: boolean, firstName: string, today: string): { n: number; due: string; status: 'ready' | 'later' | 'stopped'; text: string }[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDay)) return [];
  const hi = firstName ? `Hi ${firstName},` : 'Hi there,';
  return Array.from({ length: REMINDER_MAX }, (_, k) => {
    const n = k + 1; const due = addDays(baseDay, REMINDER_EVERY_DAYS * n);
    const text = `${hi}\n\nJust a friendly reminder to fill out your onboarding form (the link is in your onboarding email). It is what we use to set up your inboxes and your first campaign.\n\nIf you haven't booked your onboarding call yet, please pick a time from the same email.\n\nThank you!`;
    return { n, due, status: formIn ? 'stopped' as const : due <= today ? 'ready' as const : 'later' as const, text };
  });
}

/** The warm-up end day: the latest warm-up start of the client's inboxes + 14 days ('' = unknown). Pure. */
export const warmupEndOf = (start: string) => (/^\d{4}-\d{2}-\d{2}/.test(start) ? addDays(start.slice(0, 10), WARMUP_DAYS) : '');

/** Whether a quote is still good (24 hours). Pure. */
export const quoteFresh = (quoteAt: string, now: Date) => !!quoteAt && Number.isFinite(Date.parse(quoteAt)) && now.getTime() - Date.parse(quoteAt) < QUOTE_TTL_MS;

// ---------- The checklist ----------
export interface OnboardRow {
  id: number; ws_rec: string; client_key: string; client: string; bison_id: number | null; state: string; checklist: ChecklistItem[]; facts: Record<string, unknown>;
  package_domains: number | null; package_inboxes: number | null; package_source: string | null; package_by: string | null;
  dpr_rec: string | null; quote: QuoteView | null; quote_asked_at: string | null; decision_rec: string | null; card_round: number; card_hash: string | null; card_preview: Record<string, unknown> | null;
  password_set_at: string | null; call_done_by: string | null; call_done_at: string | null; reminders: ReturnType<typeof reminderPlan>; duplicate: Facts['duplicate'];
  warmup_end: string | null; started_by: string; created_at: string; updated_at: string;
}
export interface QuoteView { dpr: string; status: string; domains: number | null; inboxes: number | null; total: number | null; monthly: number | null; at: string; expires: string; names: string[]; error: string; approved: boolean; fresh: boolean }

export function quoteOf(d: DprFacts | undefined, now: Date): QuoteView | null {
  if (!d) return null;
  const domains = d.available ?? d.count;
  return {
    dpr: d.id, status: d.status, domains, inboxes: d.mailboxes ?? (domains !== null ? domains * INBOXES_PER_DOMAIN : null), total: d.total, monthly: d.monthly, at: d.quoteAt,
    expires: d.quoteAt && Number.isFinite(Date.parse(d.quoteAt)) ? new Date(Date.parse(d.quoteAt) + QUOTE_TTL_MS).toISOString() : '', names: d.selected, error: d.error, approved: d.approved,
    fresh: d.status === 'Ready for Approval' && quoteFresh(d.quoteAt, now),
  };
}
const BOUGHT = new Set(['Approved', 'Purchasing', 'Provisioning', 'Completed']);

/** What Atlas knows, step by step, from the facts (and the row Atlas keeps). Pure. */
export function buildChecklist(f: Facts, row: Pick<OnboardRow, 'dpr_rec' | 'package_domains' | 'package_inboxes' | 'package_source' | 'package_by' | 'call_done_at' | 'call_done_by' | 'password_set_at'> | null, now: Date): ChecklistItem[] {
  const today = nyDay(now);
  const it = (key: string, label: string, status: ItemStatus, text: string): ChecklistItem => ({ key, label, status, text });
  const items: ChecklistItem[] = [];
  items.push(it('signed', 'Signed', f.signed.ok ? 'done' : 'waiting', f.signed.text));
  items.push(it('paid', 'Payment received', f.paid.ok ? 'done' : 'waiting', f.paid.text));
  items.push(it('form', 'Onboarding form submitted', f.formSubmitted ? 'done' : f.onboarding ? 'waiting' : 'waiting',
    f.formSubmitted ? `In${f.onboarding?.created ? ` (${md(nyDay(f.onboarding.created))})` : ''}${f.onboarding ? `, ${f.onboarding.answers} answers` : ''}` : f.onboarding ? 'Linked but not filled in yet' : 'Not in yet'));
  const call = row?.call_done_at ? { state: 'done' as const, at: row.call_done_at, source: `marked done in HQ by ${row.call_done_by || 'Alex'}` } : f.call;
  items.push(it('call', 'Onboarding call booked / done', call.state === 'done' ? 'done' : call.state === 'booked' ? 'waiting' : call.state === 'unknown' ? 'unknown' : 'waiting',
    call.state === 'done' ? `Done ${call.at ? md(nyDay(call.at)) : ''} (${call.source})`.replace(/\s+\(/, ' (') : call.state === 'booked' ? `Booked for ${call.at ? etTime(call.at) : 'a date'} (${call.source})` : call.state === 'unknown' ? `UNKNOWN: ${call.source}` : `Not booked yet (${call.source})`));
  const already = (f.accounts?.total ?? 0) > 0 || (f.domains ?? 0) > 0;
  const ours = row?.dpr_rec ? f.dprs.find((d) => d.id === row.dpr_rec) : undefined;
  const pkg = packageOf(row as OnboardRow | null, f.packageHint);
  if (already && !ours) {
    const text = `Already has ${f.domains ?? 0} domains / ${f.accounts?.total ?? 0} inboxes (bought before onboarding): no new purchase`;
    items.push(it('package', 'Package size known', 'done', text), it('quote', 'Domains + inboxes quoted', 'done', 'Not needed: ' + text.toLowerCase()), it('approved', 'Purchase approved', 'done', 'Not needed'));
  } else {
    items.push(it('package', 'Package size known', pkg.isDefault ? 'missing' : 'done', `${pkg.domains} domains / ${pkg.inboxes} inboxes (${pkg.source})`));
    const q = quoteOf(ours, now);
    const missing = f.formSubmitted ? missingFields(f.onboarding) : [];
    const foreign = f.dprs.filter((d) => d.id !== row?.dpr_rec && !['Completed', 'Failed'].includes(d.status));
    let qs: ChecklistItem;
    if (f.duplicate) qs = it('quote', 'Domains + inboxes quoted', 'failed', 'Not quoted: two client records for this client (Riley checks first)');
    else if (q?.status === 'Failed') qs = it('quote', 'Domains + inboxes quoted', 'failed', `The quote failed: ${q.error || 'no reason given'}`);
    else if (q?.total !== null && q?.total !== undefined && q.status === 'Ready for Approval') qs = it('quote', 'Domains + inboxes quoted', q.fresh ? 'done' : 'waiting', `${q.domains ?? '?'} domains × 2 = ${q.inboxes ?? '?'} inboxes${q.fresh ? `, good until ${etTime(q.expires)}` : ': expired, Atlas asks for a new one'}`);
    else if (q && BOUGHT.has(q.status)) qs = it('quote', 'Domains + inboxes quoted', 'done', `${q.domains ?? '?'} domains × 2 = ${q.inboxes ?? '?'} inboxes`);
    else if (q) qs = it('quote', 'Domains + inboxes quoted', 'waiting', `Quote asked (${q.status}): n8n picks the names and the price`);
    else if (foreign.length) qs = it('quote', 'Domains + inboxes quoted', 'waiting', `A purchase request is already open: ${foreign[0].request || foreign[0].id} (${foreign[0].status}). Atlas did not make a second one`);
    else if (!f.paid.ok || !f.formSubmitted) qs = it('quote', 'Domains + inboxes quoted', 'waiting', 'After the payment and the onboarding form');
    else if (missing.length) qs = it('quote', 'Domains + inboxes quoted', 'missing', `Missing from the onboarding form: ${missing.join('; ')}`);
    else qs = it('quote', 'Domains + inboxes quoted', 'waiting', 'Atlas is making the purchase request and asking for the free quote');
    items.push(qs);
    const approved = q ? q.approved || BOUGHT.has(q.status) : false;
    items.push(it('approved', 'Purchase approved', approved ? 'done' : 'waiting', approved ? `Approved (${q!.status})${q!.total !== null ? `: ${usd(q!.total)} today` : ''}` : q?.fresh ? 'Waiting for your ✅ on the Onboard card' : 'After the quote'));
  }
  const a = f.accounts;
  if (!a) items.push(it('inboxes', 'Inboxes live in the right EmailBison workspace', 'unknown', 'UNKNOWN: Email Accounts not read'));
  else if (!a.total) items.push(it('inboxes', 'Inboxes live in the right EmailBison workspace', 'waiting', 'No inboxes yet (after the purchase)'));
  else {
    const bad = a.wrongWorkspace > 0;
    items.push(it('inboxes', 'Inboxes live in the right EmailBison workspace', bad ? 'failed' : a.inWorkspace >= a.total ? 'done' : 'waiting',
      `${a.inWorkspace} of ${a.total} in EmailBison workspace ${f.bisonId ?? '?'}${bad ? `; ${a.wrongWorkspace} in ANOTHER workspace (Riley)` : ''}${a.notInBison ? `; ${a.notInBison} not in EmailBison yet` : ''}${a.liveCheck ? ` · ${a.liveCheck}` : ''}`));
  }
  const end = warmupEndOf(a?.warmupStart ?? '');
  items.push(it('warmup', 'Warm-up end date', end ? (end <= today ? 'done' : 'waiting') : a?.total ? 'unknown' : 'waiting',
    end ? `${end <= today ? 'Ended' : 'Ends'} ${md(end)} (warm-up started ${md(a!.warmupStart.slice(0, 10))} + ${WARMUP_DAYS} days)` : a?.total ? 'UNKNOWN: no warm-up start date on the inboxes yet' : `${WARMUP_DAYS} days after the inboxes are live`));
  const r = f.replier;
  items.push(it('replier', 'AI reply settings card', !r ? 'waiting' : r.state === 'applied' ? 'done' : r.state === 'rejected' ? 'done' : 'waiting',
    !r ? (f.formSubmitted ? 'Atlas drafts it now (atlas.replier_draft)' : 'After the onboarding form') : r.state === 'applied' ? 'Approved and written' : r.state === 'rejected' ? 'You kept the defaults (❌)' : `Card waiting for your ✅ (${r.state})`));
  const p = f.plan;
  const launchText = p?.launchNotBefore ? `, launch set for ${md(p.launchNotBefore)} (warm-up end)` : end ? `, launch set for ${md(end)} (warm-up end)` : ', launch waits for the warm-up end date';
  items.push(it('plan', 'First campaign plan started', p ? (p.state === 'live' ? 'done' : p.state === 'stuck' || p.state === 'rejected' ? 'failed' : 'done') : 'waiting',
    p ? `Plan #${p.id} (${p.state})${p.state === 'live' ? '' : launchText}` : f.formSubmitted && call.state === 'done' ? 'Starts at the next pipeline run' : `Waits for the onboarding ${!f.formSubmitted && call.state !== 'done' ? 'form and the onboarding call' : !f.formSubmitted ? 'form' : 'call'}`));
  return items;
}

/** Real steps for Atlas's task bar: done count of the 11, and the first one still open. Pure. */
export function progressOf(items: ChecklistItem[]): { step: number; total: number; label: string } {
  const done = items.filter((i) => i.status === 'done').length;
  const next = items.find((i) => i.status !== 'done');
  return { step: done, total: items.length, label: next ? next.label : 'Onboarding done' };
}

// ---------- The card ----------
export interface CardInput { client: string; onboardingId: number; round: number; items: ChecklistItem[]; facts: Facts; quote: QuoteView | null; pkg: ReturnType<typeof packageOf>; missing: string[]; foreign: DprFacts[] }
const mark = (s: ItemStatus) => (s === 'done' ? 'Done' : s === 'failed' ? 'Problem' : s === 'missing' ? 'Missing' : s === 'unknown' ? 'UNKNOWN' : 'Open');

/** The ONE "Onboard <client>" Decision. Never a password, never a key. Pure. */
export function onboardCard(c: CardInput): Record<string, unknown> {
  const p = progressOf(c.items);
  const q = c.quote;
  const end = c.items.find((i) => i.key === 'warmup')?.text ?? '';
  const ready = !!q && q.fresh && !q.approved && q.total !== null;
  const issue: string[] = [`New client ${c.client}: ${p.step} of ${p.total} onboarding steps done. Next: ${p.label}.`];
  if (c.facts.duplicate) issue.push(`Two client records found (${[...c.facts.duplicate.records.map((r) => `${r.name}${r.bisonId ? ` #${r.bisonId}` : ''}`), ...c.facts.duplicate.bison.map((b) => `EmailBison ${b.id} ${b.name}`)].join(', ')}): nothing is bought until Riley sorts it out.`);
  if (ready) issue.push(`Quote: ${q!.domains} domains × 2 inboxes = ${q!.inboxes} Google inboxes, ${usd(q!.total!)} today, ${q!.monthly !== null ? `${usd(q!.monthly)} a month` : 'monthly cost UNKNOWN'}. Good until ${etTime(q!.expires)}.`);
  else if (q && q.status === 'Ready for Approval' && !q.fresh) issue.push('The quote expired (24 hours): Atlas is asking for a new one; this card updates.');
  else if (q && !BOUGHT.has(q.status) && q.status !== 'Failed') issue.push(`Quote asked (${q.status}): the price comes onto this card.`);
  else if (q?.status === 'Failed') issue.push(`The quote failed: ${q.error || 'no reason given'}.`);
  else if (c.missing.length) issue.push(`Not quoted yet. Missing from the onboarding form: ${c.missing.join('; ')}.`);
  else if (c.foreign.length) issue.push(`A purchase request is already open (${c.foreign[0].request || c.foreign[0].id}, ${c.foreign[0].status}): Atlas did not make a second one.`);
  if (c.pkg.isDefault) issue.push(`Package: ${c.pkg.source}.`);
  issue.push(`Warm-up: ${end}`);
  const checked = c.items.map((i) => `${mark(i.status)} · ${i.label}: ${i.text}`).join('\n');
  const fix = ready
    ? `✅ = buy exactly this quote: ${q!.domains} domains × 2 = ${q!.inboxes} inboxes for ${usd(q!.total!)} today (${q!.monthly !== null ? `${usd(q!.monthly)} a month` : 'monthly UNKNOWN'}). It ticks Approve Purchase on that request, the same as Approve in Deliverability; n8n buys in batches and adds the domains and inboxes. Then the inboxes warm up ${WARMUP_DAYS} days and the first campaign launches the day warm-up ends.\n❌ = nothing is bought.\nRequest changes = write "Domains: 40" to change the package: Atlas re-quotes and this card updates.`
    : `Nothing to buy yet: ✅ does not buy anything until a quote is on this card (it updates itself).\nRequest changes = write "Domains: 40" to set the package before the quote.`;
  const details = [
    q?.names.length ? `Domains in the quote (${q.names.length}):\n${q.names.slice(0, 120).join('\n')}` : '',
    `Package: ${c.pkg.domains} domains / ${c.pkg.inboxes} inboxes (${c.pkg.source}).`,
    q ? `Purchase request ${q.dpr} (${q.status}).` : '',
    `Onboarding ${c.onboardingId}, card round ${c.round}. Workspace record ${c.facts.wsRec}.`,
  ].filter(Boolean).join('\n\n');
  return {
    [DF.title]: `Onboard ${c.client}`, [DF.agent]: 'Atlas', [DF.client]: c.client,
    [DF.issue]: issue.join('\n'), [DF.checked]: checked, [DF.fix]: fix, [DF.details]: details, [DF.action]: ONBOARD_ACTION,
    [DF.actionInput]: JSON.stringify({ onboardingId: c.onboardingId, dpr: ready ? q!.dpr : null, total: ready ? q!.total : null, round: c.round }),
  };
}
export const cardHash = (fields: Record<string, unknown>) => createHash('sha256').update(JSON.stringify([fields[DF.title], fields[DF.issue], fields[DF.checked], fields[DF.fix], fields[DF.details], fields[DF.actionInput]])).digest('hex').slice(0, 32);

// ---------- Duplicates ----------
/**
 * Two Workspace IDs records for one client (by name key or the onboarding website's domain; the "(internal)" copy
 * and the free-campaigns workspace do not count), or two EmailBison workspaces with the client's name. Pure.
 */
export function findDuplicates(group: { id: string; name: string; bisonId: number | null }[], sameDomain: { id: string; name: string; bisonId: number | null }[], bison: { id: number; name: string }[] | null, key: string): Facts['duplicate'] {
  const recs = new Map<string, { id: string; name: string; bisonId: number | null }>();
  for (const r of [...group, ...sameDomain]) if (!internalCopy(r.name) && !isFreeCampaigns(r.name)) recs.set(r.id, r);
  const records = [...recs.values()];
  const bisonIds = new Set(records.map((r) => r.bisonId).filter((x): x is number => !!x));
  const ws = (bison ?? []).filter((b) => clientKey(b.name) === key && !/\(internal\)/i.test(b.name));
  const bisonDup = new Set(ws.map((b) => b.id)).size > 1;
  if (records.length > 1 || bisonIds.size > 1 || bisonDup) return { records: records.length > 1 || bisonIds.size > 1 ? records : [], bison: bisonDup ? ws : [] };
  return null;
}

// ---------- Reading the sources ----------
export interface OnboardDeps {
  db: Db; cfg: Config; at: HqAirtable; dryRun: boolean; now?: Date; jobId?: number;
  close?: Pick<CloseClient, 'activities' | 'leadsByEmail'> | null;
  /** The client's inboxes in its own EmailBison workspace (live check). Undefined = not connected. */
  bisonSenders?: (teamId: number) => Promise<{ email?: string; status: string }[]>;
  /** Every EmailBison workspace (duplicate check). Undefined = not connected. */
  bisonWorkspaces?: () => Promise<{ id: number; name: string }[]>;
}

export async function readFacts(d: OnboardDeps, group: AirtableRecord[], allWs: AirtableRecord[], now: Date): Promise<Facts> {
  const at = d.at;
  const main = group[0];
  const name = shortClient(val(main.fields.Name).replace(/\s*\(internal\)\s*$/i, '')) || val(main.fields.Name);
  const gids = group.map((w) => w.id);
  const bisonId = num(group.map((w) => w.fields.ID).find((x) => num(x)));
  const notes: string[] = [];
  const nm = esc(val(main.fields.Name));
  const linked = (x: unknown) => ids(x).some((i) => gids.includes(i));
  // Contracts (Dulcy Sign): the signing record, the signer, the Close lead, the package text.
  const contractIds = [...new Set(group.flatMap((w) => ids(w.fields.Contracts)))].slice(0, 5);
  const contracts = (await Promise.all(contractIds.map((id) => at.get(CONTRACTS, id, Object.values(CT)).catch(() => null)))).filter((x): x is AirtableRecord => !!x && !yes(x.fields[CT.test]));
  const done = contracts.filter((c) => /completed/i.test(val(c.fields[CT.status])));
  const created = group.map((w) => val(w.fields.Created) || w.createdTime || '').filter(Boolean).sort()[0] ?? '';
  const signed = done.length
    ? { ok: true, text: `Contract completed${val(done[0].fields[CT.completed]) ? ` ${md(nyDay(val(done[0].fields[CT.completed])))}` : ''}`, at: val(done[0].fields[CT.completed]) }
    : { ok: true, text: `Client record made by n8n Pt1 at signing${created ? ` (${md(nyDay(created))})` : ''}${contracts.length ? `; contract ${val(contracts[0].fields[CT.status]) || 'status UNKNOWN'}` : '; no Dulcy Sign contract linked'}`, at: created };
  const lead = contracts.map((c) => val(c.fields[CT.closeLead])).find((x) => /^lead_[A-Za-z0-9]+$/.test(x)) ?? '';
  const signer = { name: contracts.map((c) => val(c.fields[CT.signer])).find(Boolean) ?? '', email: contracts.map((c) => val(c.fields[CT.signerEmail]).toLowerCase()).find(Boolean) ?? '' };
  const scope = contracts.map((c) => [val(c.fields[CT.scope]), val(c.fields[CT.terms]), val(c.fields[CT.service])].join('\n')).join('\n');
  const fromContract = packageFromText(scope);
  const packageHint = fromContract ? { ...fromContract, source: 'from the signed contract (Agreed Scope)' } : { domains: null, inboxes: null, source: '' };
  // Payment: the Initial Payment Received tick (n8n Fanbasis), else a paid Client Invoice.
  const tick = group.some((w) => yes(w.fields['Initial Payment Received']));
  let paid: Facts['paid'] = { ok: tick, text: tick ? 'Initial Payment Received ticked (Fanbasis)' : 'Not paid yet', at: '' };
  try {
    const inv = (await at.list(INVOICES, `FIND('${nm}', ARRAYJOIN({Client}))`, Object.values(INV), 200)).filter((r) => linked(r.fields[INV.client]) && (/successful/i.test(val(r.fields[INV.type])) || /^paid$/i.test(val(r.fields[INV.status]))));
    const first = inv.map((r) => val(r.fields[INV.date])).filter(Boolean).sort()[0] ?? '';
    if (inv.length) paid = { ok: true, text: `${tick ? 'Initial Payment Received ticked; ' : ''}${inv.length} paid invoice${inv.length === 1 ? '' : 's'}${first ? ` (first ${md(nyDay(first))})` : ''}`, at: first };
  } catch (e) { notes.push(`Client Invoices not read: ${String((e as Error).message).slice(0, 100)}`); if (!tick) paid = { ok: false, text: 'UNKNOWN: Client Invoices not read', at: '' }; }
  // The onboarding form.
  const onbId = group.flatMap((w) => ids(w.fields.Onboarding))[0] ?? '';
  const ob = onbId ? await at.get(ONBOARDING, onbId, Object.values(OB)).catch(() => null) : null;
  let onboarding: Facts['onboarding'] = null;
  if (ob) {
    const full = val(ob.fields[OB.fullName]) || val(ob.fields[OB.salesPerson]);
    const parts = full.split(/[,(/&\n]|\band\b/i)[0].trim().split(/\s+/).filter(Boolean);
    const answers = Object.entries(ob.fields).filter(([k, v]) => ![OB.created, OB.modified, OB.ws, OB.domain].includes(k as never) && val(v)).length;
    onboarding = { id: ob.id, created: val(ob.fields[OB.created]) || ob.createdTime || '', first: parts[0] ?? '', last: parts.slice(1).join(' '), photo: !!val(ob.fields[OB.photo]), suggested: !!val(ob.fields[OB.suggested]),
      pattern: !!val(ob.fields[OB.pattern]), answers, domain: val(ob.fields[OB.domain]) || domainOf(val(ob.fields[OB.website])), email: val(ob.fields[OB.email]).toLowerCase() };
  }
  // A linked record with real answers is a submitted form (2.3 never ticks the checkbox: map problem 1).
  const formSubmitted = group.some((w) => yes(w.fields.Onboarding_form_submitted)) || (!!ob && (!!val(ob.fields[OB.sell]) || !!val(ob.fields[OB.website]) || !!val(ob.fields[OB.fullName])));
  // The onboarding call: Airtable Client Meetings, then Close meetings. Calendly is not read by the engine.
  let call: Facts['call'] = { state: 'unknown', at: '', source: 'no onboarding meeting found in Client Meetings and Close is not connected' };
  const isOnb = (t: string) => /onboard|kick[\s-]?off/i.test(t);
  try {
    const ms = (await at.list(MEETINGS, `FIND('${nm}', ARRAYJOIN({Workspace IDs}))`, Object.values(MT), 100)).filter((r) => linked(r.fields[MT.ws]) && !yes(r.fields[MT.hide]) && isOnb(val(r.fields[MT.title])));
    const past = ms.map((r) => val(r.fields[MT.date])).filter((x) => x && x <= nyDay(now)).sort().pop();
    const next = ms.map((r) => val(r.fields[MT.date])).filter((x) => x && x > nyDay(now)).sort()[0];
    if (past) call = { state: 'done', at: past, source: 'Client Meetings' };
    else if (next) call = { state: 'booked', at: `${next}T12:00:00Z`, source: 'Client Meetings' };
  } catch (e) { notes.push(`Client Meetings not read: ${String((e as Error).message).slice(0, 100)}`); }
  let emails: Facts['emails'] = null;
  if (d.close) {
    try {
      let leadId = lead;
      if (!leadId) for (const e of [signer.email, onboarding?.email].filter((x): x is string => !!x)) { const l = await d.close.leadsByEmail(e); if (l.length === 1) { leadId = l[0].id; break; } }
      if (leadId) {
        const acts: CloseActivity[] = await d.close.activities(leadId, 100);
        if (call.state !== 'done') {
          const meet = acts.filter((x) => x.type === 'Meeting' && isOnb(`${x.subject} ${x.text}`)).map((x) => x.startsAt || x.at).filter(Boolean).sort();
          const past = meet.filter((t) => Date.parse(t) <= now.getTime()).pop(); const next = meet.find((t) => Date.parse(t) > now.getTime());
          if (past) call = { state: 'done', at: past, source: 'Close meeting' };
          else if (next) call = { state: 'booked', at: next, source: 'Close meeting' };
          else if (call.state === 'unknown') call = { state: 'none', at: '', source: 'no onboarding meeting in Close or Client Meetings' };
        }
        const sent = (t: string) => { const e = acts.filter((x) => x.type === 'Email' && x.templateId === t && x.direction !== 'incoming').map((x) => x.at).sort()[0]; return e ? `sent ${md(nyDay(e))}` : 'not found in Close'; };
        emails = { thanks: sent(STANDARD_EMAILS.thanks), portal: sent(STANDARD_EMAILS.portal) };
      } else notes.push('No Close lead for the client (contract or signer email)');
    } catch (e) { notes.push(`Close not read: ${String((e as Error).message).slice(0, 100)}`); }
  }
  // Purchase requests, inboxes and domains of this client.
  let dprs: DprFacts[] = [];
  try {
    dprs = (await at.list(PURCHASES, `FIND('${nm}', ARRAYJOIN({Client / Workspace}))`, DPR_READ, 100)).filter((r) => linked(r.fields[DPR.client])).map((r) => ({
      id: r.id, request: val(r.fields[DPR.request]), status: val(r.fields[DPR.status]) || 'Draft', count: num(r.fields[DPR.count]), approved: yes(r.fields[DPR.approve]), error: val(r.fields[DPR.error]).slice(0, 300),
      total: num(r.fields[DPR.quoteToday]), monthly: num(r.fields[DPR.monthlyCost]), quoteAt: val(r.fields[DPR.quoteAt]), available: num(r.fields[DPR.available]), mailboxes: num(r.fields[DPR.mailboxes]),
      selected: String(r.fields[DPR.selected] ?? '').split(/\s+/).filter(Boolean), orderId: val(r.fields[DPR.orderId]),
    }));
  } catch (e) { notes.push(`Purchase requests not read: ${String((e as Error).message).slice(0, 100)}`); }
  let accounts: Facts['accounts'] = null;
  try {
    const rows = (await at.list(ACCOUNTS, `FIND('${nm}', ARRAYJOIN({Client}))`, Object.values(AC), 3000)).filter((r) => linked(r.fields[AC.client]));
    const inBison = rows.filter((r) => (num(r.fields[AC.emailId]) ?? 0) > 0);
    const right = inBison.filter((r) => !bisonId || num(r.fields[AC.workspaceId]) === null || num(r.fields[AC.workspaceId]) === bisonId);
    const starts = right.map((r) => val(r.fields[AC.warmupStart])).filter(Boolean).sort();
    let liveCheck = '';
    if (d.bisonSenders && bisonId && rows.length) {
      try {
        const live = new Set((await d.bisonSenders(bisonId)).map((s) => s.email).filter(Boolean));
        const found = rows.filter((r) => live.has(val(r.fields[AC.email]).toLowerCase())).length;
        liveCheck = `EmailBison live: ${found} of ${rows.length} found in workspace ${bisonId}`;
      } catch (e) { liveCheck = `EmailBison not read: ${String((e as Error).message).slice(0, 80)}`; }
    }
    accounts = { total: rows.length, inWorkspace: right.length, wrongWorkspace: inBison.length - right.length, notInBison: rows.length - inBison.length, warmupStart: starts.at(-1) ?? '', liveCheck };
  } catch (e) { notes.push(`Email Accounts not read: ${String((e as Error).message).slice(0, 100)}`); }
  let domains: number | null = null;
  try { domains = (await at.list(DOMAINS, `FIND('${nm}', ARRAYJOIN({Client / Workspace}))`, Object.values(DO), 1000)).filter((r) => linked(r.fields[DO.client])).length; } catch (e) { notes.push(`Domains not read: ${String((e as Error).message).slice(0, 100)}`); }
  // The engine's own records: the AI reply settings card and the first campaign plan.
  const rep = (await d.db.query(`SELECT state, updated_at FROM replier_drafts WHERE ws_rec = ANY($1) ORDER BY id DESC LIMIT 1`, [gids])).rows[0];
  const pl = (await d.db.query(`SELECT id, state, to_char(launch_not_before,'YYYY-MM-DD') AS lnb FROM campaign_plans WHERE ws_rec = ANY($1) AND NOT list_only ORDER BY id DESC LIMIT 1`, [gids])).rows[0];
  // Duplicates: same name key, same onboarding domain, or two EmailBison workspaces with the name.
  const key = clientKey(val(main.fields.Name));
  const g = group.map((w) => ({ id: w.id, name: val(w.fields.Name), bisonId: num(w.fields.ID), created: val(w.fields.Created) || w.createdTime || '' }));
  let sameDomain: { id: string; name: string; bisonId: number | null }[] = [];
  if (onboarding?.domain) {
    try {
      const others = (await at.list(ONBOARDING, `LOWER({Domain})='${esc(onboarding.domain)}'`, [OB.domain, OB.website, OB.ws], 20))
        .filter((r) => r.id !== onboarding!.id && (val(r.fields[OB.domain]) || domainOf(val(r.fields[OB.website]))) === onboarding!.domain);
      const wsIds = new Set(others.flatMap((r) => ids(r.fields[OB.ws])).filter((i) => !gids.includes(i)));
      sameDomain = allWs.filter((w) => wsIds.has(w.id) && val(w.fields.Status) === 'Active').map((w) => ({ id: w.id, name: val(w.fields.Name), bisonId: num(w.fields.ID) }));
    } catch (e) { notes.push(`Onboarding domains not compared: ${String((e as Error).message).slice(0, 80)}`); }
  }
  let bison: { id: number; name: string }[] | null = null;
  if (d.bisonWorkspaces) { try { bison = await d.bisonWorkspaces(); } catch (e) { notes.push(`EmailBison workspaces not read: ${String((e as Error).message).slice(0, 80)}`); } }
  const duplicate = findDuplicates(g, sameDomain, bison, key);
  return {
    client: name, wsRec: main.id, bisonId, group: g, signed, paid, onboarding, formSubmitted, call, packageHint, dprs, accounts, domains, emails,
    slackChannel: group.some((w) => !!val(w.fields['Slack Channel'])), signer,
    replier: rep ? { state: String(rep.state), at: new Date(rep.updated_at).toISOString() } : null,
    plan: pl ? { id: Number(pl.id), state: String(pl.state), launchNotBefore: String(pl.lnb ?? '') } : null,
    duplicate, notes,
  };
}

// ---------- Which clients ----------
/** New clients: an active, paying (or not yet typed) client with a Workspace IDs record made in the last 45 days. Pure. */
export function newClientGroups(ws: AirtableRecord[], now: Date, windowDays = ONBOARD_WINDOW_DAYS): AirtableRecord[][] {
  const since = now.getTime() - windowDays * DAY;
  return groupWorkspaces(ws).filter((g) => {
    const m = g[0];
    if (val(m.fields.Status) !== 'Active' || notPaying(val(m.fields['Client Type'])) || isFreeCampaigns(val(m.fields.Name))) return false;
    return g.some((w) => !internalCopy(val(w.fields.Name)) && Date.parse(val(w.fields.Created) || w.createdTime || '') >= since);
  });
}

export async function onboardingRow(db: Db, wsRecs: string[], key?: string): Promise<OnboardRow | null> {
  const r = (await db.query(`SELECT *, to_char(warmup_end,'YYYY-MM-DD') AS warmup_end FROM client_onboarding WHERE ws_rec = ANY($1) OR client_key = $2 ORDER BY id LIMIT 1`, [wsRecs, key ?? '-'])).rows[0];
  return r ? (r as OnboardRow) : null;
}

// ---------- One client ----------
export interface PrepareResult { client: string; onboardingId: number; created: boolean; step: number; total: number; actions: string[]; card: 'posted' | 'updated' | 'reopened' | 'unchanged' | 'none' | 'would post'; dryRun: boolean }

export async function prepareClient(d: OnboardDeps, group: AirtableRecord[], allWs: AirtableRecord[], opts: { startedBy?: string } = {}): Promise<PrepareResult> {
  const now = d.now ?? new Date();
  const f = await readFacts(d, group, allWs, now);
  const key = clientKey(val(group[0].fields.Name));
  // 1. ONE row per client: the main record or the same name key. A second signal finds the same row.
  let row = await onboardingRow(d.db, group.map((w) => w.id), key);
  let created = false;
  if (!row) {
    const ins = await d.db.query(`INSERT INTO client_onboarding (ws_rec, client_key, client, bison_id, started_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`, [f.wsRec, key, f.client, f.bisonId, opts.startedBy ?? '']);
    created = !!ins.rows[0];
    row = await onboardingRow(d.db, group.map((w) => w.id), key);
    if (!row) throw new PermanentError(`onboarding row for ${f.client} could not be made`);
  }
  // One run at a time per client: a sweep and an HQ press can overlap; the second one leaves this client to the first.
  const claim = await d.db.query(`UPDATE client_onboarding SET busy_until = now() + interval '5 minutes' WHERE id=$1 AND (busy_until IS NULL OR busy_until < now()) RETURNING id`, [row.id]);
  if (!claim.rowCount) return { client: f.client, onboardingId: row.id, created, step: 0, total: 0, actions: ['another run is on this client'], card: 'none', dryRun: d.dryRun };
  try { return await prepareClaimed(d, f, row, key, created, now); } finally { await d.db.query(`UPDATE client_onboarding SET busy_until=NULL WHERE id=$1`, [row.id]); }
}

async function prepareClaimed(d: OnboardDeps, f: Facts, row: OnboardRow, key: string, created: boolean, now: Date): Promise<PrepareResult> {
  const actions: string[] = [];
  const who: BuyActor = { by: 'Atlas', agent: 'Atlas', via: 'Atlas onboarding' };
  const missing = f.formSubmitted ? missingFields(f.onboarding) : [];
  const already = (f.accounts?.total ?? 0) > 0 || (f.domains ?? 0) > 0;
  const ours = row.dpr_rec ? f.dprs.find((x) => x.id === row!.dpr_rec) : undefined;
  const foreign = f.dprs.filter((x) => x.id !== row!.dpr_rec && !['Completed', 'Failed'].includes(x.status));
  const pkg = packageOf(row, f.packageHint);

  // 2. Duplicate client records: Riley + Alex, once per set of records; nothing is bought.
  const dupKey = f.duplicate ? JSON.stringify([...f.duplicate.records.map((r) => r.id), ...f.duplicate.bison.map((b) => b.id)].sort()) : '';
  const hadDup = row.duplicate ? JSON.stringify([...(row.duplicate.records ?? []).map((r) => r.id), ...(row.duplicate.bison ?? []).map((b) => b.id)].sort()) : '';
  if (f.duplicate && dupKey !== hadDup) {
    const what = [...f.duplicate.records.map((r) => `Workspace IDs ${r.id} "${r.name}"${r.bisonId ? ` (EmailBison ${r.bisonId})` : ''}`), ...f.duplicate.bison.map((b) => `EmailBison workspace ${b.id} "${b.name}"`)].join('; ');
    if (!d.dryRun) {
      await upsertIssues(d.at, [{ source: 'Engine', where: 'atlas.onboard_prepare', title: `Onboarding: two client records for ${f.client}`, error: `Duplicate client for ${f.client}: ${what}. A second signing signal may have run n8n Pt1 twice (map problem 3).`,
        details: { client: f.client, records: f.duplicate.records, bison: f.duplicate.bison }, key: `onboard-dup:${key}`, at: now.toISOString() }]);
      await logActivity(d.cfg, { event: `Onboarding ${f.client}: two client records found, nothing bought`, type: 'Detected', agent: 'Atlas', details: `${what}. Riley has a System Issue; the Onboard card says so. Keep one record, then Atlas goes on.`, clientRecordIds: [f.wsRec] }, d.at);
    }
    actions.push(`${d.dryRun ? 'would raise' : 'raised'} a Riley issue: two client records (${what})`);
  }
  await d.db.query(`UPDATE client_onboarding SET duplicate=$2 WHERE id=$1`, [row.id, f.duplicate ? JSON.stringify(f.duplicate) : null]);

  // 3. The mailbox password, then the purchase request and its free quote (payment + form in, nothing missing).
  const canBuy = f.paid.ok && f.formSubmitted && !missing.length && !f.duplicate && !already && !foreign.length;
  const formAge = f.onboarding?.created ? now.getTime() - Date.parse(f.onboarding.created) : Infinity;
  let passwordSet = !!row.password_set_at;
  if (canBuy && !ours && !passwordSet && f.onboarding && formAge >= FORM_SETTLE_MS) {
    if (!d.dryRun) {
      // Written straight to the field the existing purchase flow reads (Onboarding ci_password → the request's Mailbox
      // Password → every inbox of the client). No copy anywhere: not returned, logged, stored or put on a card.
      await d.at.update(ONBOARDING, f.onboarding.id, { [OB_PASSWORD]: strongPassword() });
      await d.db.query(`UPDATE client_onboarding SET password_set_at=now() WHERE id=$1`, [row.id]);
      await proposeFormPasswordFix(d, f.client, now);
    }
    passwordSet = true;
    actions.push(`${d.dryRun ? 'would set' : 'set'} one random strong mailbox password for the client (Onboarding record; not shown anywhere)`);
  }
  let dprRec = row.dpr_rec;
  if (canBuy && !ours && passwordSet && !dprRec) {
    if (!d.dryRun) {
      const c = await createPurchaseRequest(d.at, d.cfg, { id: f.wsRec, name: f.client }, { domains: pkg.domains, provider: 'Google', tlds: ['.com'], note: `New-client onboarding (${pkg.source})` }, who);
      dprRec = c.id;
      const q = await quotePurchaseRequest(d.at, d.cfg, c.id, who);
      await d.db.query(`UPDATE client_onboarding SET dpr_rec=$2, quote_asked_at=CASE WHEN $3 THEN now() ELSE quote_asked_at END WHERE id=$1`, [row.id, c.id, q.status === 200]);
    }
    actions.push(`${d.dryRun ? 'would make' : 'made'} the purchase request (${pkg.domains} domains, Draft) and ${d.dryRun ? 'would ask' : 'asked'} for the free quote`);
  } else if (ours && !ours.approved && !BOUGHT.has(ours.status)) {
    // A request Atlas made: re-quote when it is still a Draft, the quote expired, or Alex changed the package.
    const expired = ours.status === 'Ready for Approval' && !quoteFresh(ours.quoteAt, now);
    const resized = row.package_by && row.package_domains && ours.count !== row.package_domains && ['Draft', 'Ready for Approval', 'Failed'].includes(ours.status);
    if (ours.status === 'Draft' || expired || resized) {
      if (!d.dryRun) {
        if (ours.status !== 'Draft') await d.at.update(PURCHASES, ours.id, { [DPR.status]: 'Draft', ...(resized ? { [DPR.count]: row.package_domains } : {}) });
        else if (resized) await d.at.update(PURCHASES, ours.id, { [DPR.count]: row.package_domains });
        const q = await quotePurchaseRequest(d.at, d.cfg, ours.id, who);
        if (q.status === 200) await d.db.query(`UPDATE client_onboarding SET quote_asked_at=now() WHERE id=$1`, [row.id]);
      }
      actions.push(`${d.dryRun ? 'would ask' : 'asked'} for a ${resized ? `new quote for ${row.package_domains} domains` : expired ? 'new quote (the last one expired)' : 'quote'}`);
    }
  }
  // Re-read our request after the writes so the card shows what Airtable has now.
  const dprsNow = dprRec && !f.dprs.some((x) => x.id === dprRec) ? [...f.dprs, { id: dprRec, request: '', status: 'Generate Domains', count: pkg.domains, approved: false, error: '', total: null, monthly: null, quoteAt: '', available: null, mailboxes: null, selected: [], orderId: '' }] : f.dprs;
  const facts: Facts = { ...f, dprs: dprsNow };
  const rowNow = { ...row, dpr_rec: dprRec, password_set_at: passwordSet ? row.password_set_at ?? now.toISOString() : null };
  const items = buildChecklist(facts, rowNow, now);
  const quote = quoteOf(dprsNow.find((x) => x.id === dprRec), now);
  const warmEnd = warmupEndOf(f.accounts?.warmupStart ?? '');

  // 4. The AI reply settings card, once the form is in (never thin).
  if (f.formSubmitted && !f.replier && !d.dryRun) {
    const { replierSetupForNew } = await import('./replierSetup.js');
    actions.push(...await replierSetupForNew(d.db, d.cfg, d.at, [{ ws: f.wsRec, client: f.client }], false));
  }

  // 5. Form reminders (each sent from Alex's Gmail on his tap in HQ: onboardingAction 'send_reminder').
  const baseDay = f.paid.at ? nyDay(f.paid.at) : f.paid.ok ? nyDay(row.created_at) : '';
  const reminders = f.paid.ok ? reminderPlan(baseDay, f.formSubmitted, (f.signer.name.split(/\s+/)[0] ?? ''), nyDay(now)) : [];

  // 6. The ONE card (after payment + form; not for a client that already has its inboxes).
  let card: PrepareResult['card'] = 'none';
  const wantCard = f.paid.ok && f.formSubmitted && !(already && !ours);
  let decisionRec = row.decision_rec; let round = row.card_round || 1; let hash = row.card_hash; let preview = row.card_preview;
  if (wantCard) {
    let fields = onboardCard({ client: f.client, onboardingId: row.id, round, items, facts, quote, pkg, missing, foreign });
    const approvable = !!quote && quote.fresh && !quote.approved && quote.total !== null;
    if (d.dryRun) { card = decisionRec ? 'unchanged' : 'would post'; preview = { title: fields[DF.title], issue: fields[DF.issue], fix: fields[DF.fix] }; }
    else if (!decisionRec) {
      decisionRec = await d.at.create(DECISIONS, { ...fields, [DF.status]: 'New' });
      hash = cardHash(fields); card = 'posted';
      await logActivity(d.cfg, { event: `Onboard ${f.client}: card posted`, type: 'Waiting for approval', agent: 'Atlas', details: String(fields[DF.issue]), clientRecordIds: [f.wsRec], jobId: d.jobId }, d.at);
    } else {
      const cur = await d.at.get(DECISIONS, decisionRec, [DF.status, DF.actionInput, DF.slackTs]);
      const st = val(cur?.fields[DF.status]);
      const prevTotal = (() => { try { return JSON.parse(val(cur?.fields[DF.actionInput]) || '{}').total ?? null; } catch { return null; } })();
      if (['New', 'Waiting'].includes(st)) {
        const h = cardHash(fields);
        if (h !== hash) {
          // A new price must be seen before a ✅ counts: a card already in Slack is posted again (same record).
          const repost = prevTotal !== (approvable ? quote!.total : null) && !!val(cur?.fields[DF.slackTs]);
          await d.at.update(DECISIONS, decisionRec, { ...fields, ...(repost ? { [DF.status]: 'New', [DF.slackTs]: '', [DF.slackChannel]: '' } : {}) });
          hash = h; card = 'updated';
        } else card = 'unchanged';
      } else if (['Done', 'Failed'].includes(st) && approvable) {
        // ✅ was pressed before there was anything to buy: the SAME card comes back with the quote (a new round).
        round += 1;
        fields = onboardCard({ client: f.client, onboardingId: row.id, round, items, facts, quote, pkg, missing, foreign });
        await d.at.update(DECISIONS, decisionRec, { ...fields, [DF.status]: 'New', [DF.slackTs]: '', [DF.slackChannel]: '', [DF.decidedBy]: '', [DF.decidedAt]: null, [DF.result]: '' });
        hash = cardHash(fields); card = 'reopened';
      } else card = 'unchanged';
    }
  }

  // 7. Save the row and Atlas's task (real steps).
  const p = progressOf(items);
  const allDone = p.step === p.total;
  const cardWaiting = !!decisionRec && !!quote?.fresh && !quote.approved;
  await d.db.query(`UPDATE client_onboarding SET client=$2, bison_id=$3, checklist=$4, facts=$5, quote=$6, decision_rec=$7, card_round=$8, card_hash=$9, card_preview=$10, reminders=$11, warmup_end=$12::date,
      state=CASE WHEN $13 THEN 'done' WHEN $14 THEN 'duplicate' ELSE 'open' END, updated_at=now() WHERE id=$1`,
    [row.id, f.client, f.bisonId, JSON.stringify(items), JSON.stringify({ emails: f.emails, slackChannel: f.slackChannel, notes: f.notes, package: pkg, missing, form: f.formSubmitted, call: rowNow && row.call_done_at ? 'done' : f.call.state, paid: f.paid.ok, inboxes: f.accounts?.total ?? null, signer: f.signer }),
      quote ? JSON.stringify(quote) : null, decisionRec, round, hash, preview ? JSON.stringify(preview) : null, JSON.stringify(reminders), warmEnd || null, allDone, !!f.duplicate]);
  const next = items.find((i) => i.status !== 'done');
  await upsertAgentTask(d.db, {
    agent: 'Atlas', key: `onboard:${f.wsRec}`, title: `Onboard ${f.client}`, client: f.client, link: `clients/${f.wsRec}`, priority: 'high',
    status: allDone ? 'done' : cardWaiting || f.duplicate ? 'waiting_alex' : 'in_progress',
    note: allDone ? 'Onboarding done' : `${next?.label}: ${next?.text ?? ''}${d.dryRun ? ' (dry run)' : ''}`,
    decision: cardWaiting ? decisionRec : null,
    job: { kind: 'atlas.onboard_prepare', recordId: 'atlas-onboard', input: { wsRec: f.wsRec } },
    waitingUntil: !allDone && warmEnd && next?.key === 'warmup' ? `${warmEnd}T12:00:00Z` : null,
    progress: p,
  });
  return { client: f.client, onboardingId: row.id, created, step: p.step, total: p.total, actions, card, dryRun: d.dryRun };
}

/**
 * The Airtable "Onboarding Form" automation still writes a fixed, predictable password on submit (map problem 7). The
 * engine overwrites it per client before the quote; Riley gets the exact change so the form stops writing it at all.
 * Airtable automation scripts cannot be changed from the engine, so this is a proposal on a System Issue (one row, by
 * signature; later clients only count up).
 */
export async function proposeFormPasswordFix(d: Pick<OnboardDeps, 'at'>, client: string, now: Date): Promise<void> {
  const r = await upsertIssues(d.at, [{ source: 'Engine', where: 'Automation "Onboarding Form" (wflQouMYwOAwz5zPo)', title: 'Onboarding Form automation writes a predictable mailbox password',
    error: 'The "Onboarding Form" automation (script step wacutPz4UbtQn0AC3) sets Onboarding.ci_password from the company name plus a fixed suffix on every form submit. RULES 2026-11-29 (5): one random strong password per client.',
    details: { latestClient: client, note: 'Atlas now overwrites ci_password with a random password before it asks for the quote. The value is never read or shown.' }, key: 'onboard-password-proposal', at: now.toISOString() }]);
  if (r.openedIds[0]) {
    await d.at.update(ISSUES, r.openedIds[0], {
      [IF.why]: 'A predictable mailbox password lets anyone who knows the company name guess all 100-400 inbox logins of a client.',
      [IF.fix]: 'Proposed patch (automation "Onboarding Form" wflQouMYwOAwz5zPo, script step wacutPz4UbtQn0AC3, field ci_password fldVSYmIVrxbJrEIo): replace the line that builds `password` from `companyName` with a random strong password, e.g. `const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%*-_+"; let password = ""; for (let i = 0; i < 20; i++) password += chars[Math.floor(Math.random() * chars.length)];` and only write ci_password when it is empty (so a top-up purchase keeps the client\'s one password). Until then Atlas overwrites it per new client (engine atlas.onboard_prepare). Alex makes the change in Airtable (Automations → Onboarding Form → step 2).',
      [IF.rollback]: 'Put the old script line back (the automation history).',
    });
  }
}

// ---------- Stages ----------
function depsFor(ctx: Parameters<Stage>[0]): OnboardDeps {
  const cfg = ctx.cfg;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const key = cfg.bounceCheckKey;
  const hasBison = !!cfg.emailBisonKeys?.[key];
  let wsCache: Promise<{ id: number; name: string }[]> | null = null;
  return {
    db: ctx.db, cfg, at, dryRun: ctx.dryRun, jobId: ctx.job.id,
    close: createCloseClient(cfg.closeApiKey),
    // Each workspace with its own key (env or Airtable); none = "no own EmailBison key ... run bison-keys-sync". Never switched.
    bisonSenders: async (teamId) => bisonFor(cfg, key, teamId).workspaceSenders(),
    // The admin key only lists workspaces (GET /api/workspaces: no switch).
    bisonWorkspaces: hasBison ? () => (wsCache ??= createBisonClient({ apiKey: cfg.emailBisonKeys[key], baseUrl: cfg.emailBisonBaseUrl }).listWorkspaces()) : undefined,
  };
}

/** The sweep / one client. input: { wsRec? (one client, any of its records), startedBy? } */
export async function onboardSweep(d: OnboardDeps, input: { wsRec?: string; startedBy?: string } = {}): Promise<{ message: string; results: PrepareResult[] }> {
  const now = d.now ?? new Date();
  const ws = await d.at.list(WORKSPACES, `{Name}!=''`, [...WS_FIELDS], 500, { byName: true });
  const groups = groupWorkspaces(ws);
  let todo: AirtableRecord[][];
  if (input.wsRec) {
    const g = groups.find((x) => x.some((w) => w.id === input.wsRec));
    if (!g) throw new PermanentError(`no client for Workspace IDs record ${input.wsRec}`);
    todo = [g];
  } else {
    const open = (await d.db.query(`SELECT ws_rec FROM client_onboarding WHERE state <> 'done'`)).rows.map((r) => String(r.ws_rec));
    const seen = new Set<AirtableRecord[]>();
    todo = [];
    for (const g of [...newClientGroups(ws, now), ...groups.filter((x) => x.some((w) => open.includes(w.id)))]) if (!seen.has(g)) { seen.add(g); todo.push(g); }
  }
  const results: PrepareResult[] = [];
  for (const g of todo.slice(0, 20)) results.push(await prepareClient(d, g, ws, { startedBy: input.startedBy }));
  const line = results.map((r) => `${r.client}: ${r.step}/${r.total}${r.card !== 'none' && r.card !== 'unchanged' ? `, card ${r.card}` : ''}${r.actions.length ? ` (${r.actions.join('; ')})` : ''}`).join(' · ');
  return { message: results.length ? `${results.length} onboarding${results.length === 1 ? '' : 's'}: ${line}${d.dryRun ? ' (dry run: nothing written to the records)' : ''}` : 'No new client to onboard', results };
}

export const onboardPrepareStage: Stage = async (ctx) => {
  if (!ctx.cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const i = ctx.job.input as { wsRec?: string; startedBy?: string };
  if (i.wsRec !== undefined && !/^rec[A-Za-z0-9]{14}$/.test(String(i.wsRec))) throw new PermanentError('input.wsRec must be a Workspace IDs record id');
  const r = await onboardSweep(depsFor(ctx), { wsRec: i.wsRec, startedBy: i.startedBy });
  return { message: r.message, clients: r.results.map((x) => ({ client: x.client, onboardingId: x.onboardingId, step: x.step, total: x.total, card: x.card, actions: x.actions })), dryRun: ctx.dryRun };
};

/**
 * ✅ on "Onboard <client>": approve exactly the quote on the card (the same as ticking Approve Purchase / HQ's Approve).
 * The card's Action Input names the request and the total; both must still be the row's, the quote under 24 hours.
 * Anything else buys nothing and says why. Dry run unless atlas.onboard_approve is in LIVE_STAGES.
 */
export async function onboardApprove(d: Pick<OnboardDeps, 'db' | 'cfg' | 'at' | 'dryRun' | 'now'>, input: { onboardingId?: number; dpr?: string | null; total?: number | null }, decidedBy: string): Promise<{ message: string; approved: boolean }> {
  const now = d.now ?? new Date();
  const row = (await d.db.query(`SELECT * FROM client_onboarding WHERE id=$1`, [Number(input.onboardingId) || 0])).rows[0] as OnboardRow | undefined;
  if (!row) throw new PermanentError(`no onboarding ${input.onboardingId}`);
  const nothing = (why: string) => ({ message: `Nothing bought: ${why}. The quote comes onto this same card when it is ready.`, approved: false });
  if (!input.dpr || input.total === null || input.total === undefined) return nothing('there was no quote on the card yet');
  if (input.dpr !== row.dpr_rec) return nothing('this is not the request Atlas quoted for the client');
  if (!row.quote || row.quote.total === null || Math.abs(Number(row.quote.total) - Number(input.total)) > 0.005) return nothing('the quote changed since the card was made');
  if (!quoteFresh(row.quote.at, now)) return nothing('the quote is older than 24 hours (Atlas asks for a new one)');
  if (d.dryRun) return { message: `Dry run: would approve ${usd(Number(input.total))} on purchase request ${input.dpr} for ${row.client} (atlas.onboard_approve is not in LIVE_STAGES)`, approved: false };
  const r = await approvePurchaseRequest(d.at, d.cfg, input.dpr, Number(input.total), { by: decidedBy || 'Alex', agent: 'Atlas', via: 'Onboard card' });
  if (r.status !== 200) return nothing(String(r.body.error ?? 'refused'));
  await d.db.query(`UPDATE client_onboarding SET quote = jsonb_set(COALESCE(quote,'{}'::jsonb), '{approved}', 'true'), updated_at=now() WHERE id=$1`, [row.id]);
  return { message: `${String(r.body.summary)} (${row.client}, approved by ${decidedBy || 'Alex'}).`, approved: true };
}

export const onboardApproveStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const dec = /^rec[A-Za-z0-9]{14}$/.test(ctx.job.record_id) ? await at.get(DECISIONS, ctx.job.record_id, [DF.decidedBy]) : null;
  const r = await onboardApprove({ db: ctx.db, cfg, at, dryRun: ctx.dryRun }, ctx.job.input as never, val(dec?.fields[DF.decidedBy]) || 'Alex');
  // The checklist moves at once (the purchase step and Atlas's task).
  if (r.approved) { const { trigger } = await import('../instant/trigger.js'); await trigger(ctx.db, cfg, { kind: 'atlas.onboard_prepare', recordId: 'atlas-onboard', reason: 'onboarding purchase approved' }).catch(() => undefined); }
  return { message: r.message, approved: r.approved };
};

// ---------- The first campaign waits (campaign pipeline) ----------
/**
 * The new-client trigger waits for the onboarding call info: the form in AND the call done (Alex 2026-11-29: "build the
 * first campaign as soon as the onboarding call gives the information"). A client with no onboarding row is held only
 * when its record is new (Atlas has not made the checklist yet). Pure.
 */
export function holdFirstCampaign(row: Pick<OnboardRow, 'state' | 'facts' | 'call_done_at'> | null, wsCreated: string, now: Date): { hold: boolean; reason: string } {
  if (!row) {
    const t = Date.parse(wsCreated);
    return Number.isFinite(t) && now.getTime() - t < ONBOARD_WINDOW_DAYS * DAY ? { hold: true, reason: 'new client: waiting for Atlas\'s onboarding checklist' } : { hold: false, reason: '' };
  }
  if (row.state === 'done') return { hold: false, reason: '' };
  const facts = (row.facts ?? {}) as { form?: boolean; call?: string };
  const form = !!facts.form; const call = !!row.call_done_at || facts.call === 'done';
  if (form && call) return { hold: false, reason: '' };
  return { hold: true, reason: `waiting for the onboarding ${!form && !call ? 'form and call' : !form ? 'form' : 'call'}` };
}

/** A new client's plan waits before its inbox step until the warm-up end day (no inboxes yet = it waits too). Pure. */
export function launchGate(row: Pick<OnboardRow, 'state' | 'warmup_end' | 'facts'> | null, now: Date): { wait: boolean; until: string | null; reason: string } {
  if (!row || row.state === 'done') return { wait: false, until: null, reason: '' };
  const end = row.warmup_end ? String(row.warmup_end).slice(0, 10) : '';
  if (end) return end > nyDay(now) ? { wait: true, until: end, reason: `inboxes warm up until ${md(end)}: launch that day` } : { wait: false, until: end, reason: '' };
  const inboxes = Number(((row.facts ?? {}) as { inboxes?: number | null }).inboxes ?? 0);
  return { wait: true, until: null, reason: inboxes ? 'inboxes have no warm-up start date yet' : 'the client\'s inboxes are not bought / live yet' };
}

/** The AI reply settings draft waits for the onboarding form of a client Atlas is onboarding (it is built from the answers). */
export async function replierReady<T extends { ws: string }>(db: Db, clients: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const c of clients) {
    const row = await onboardingRow(db, [c.ws]);
    if (row && row.state !== 'done' && !((row.facts ?? {}) as { form?: boolean }).form) continue;
    out.push(c);
  }
  return out;
}

/** The gate for one plan (the client's onboarding row, if any). */
export async function launchGateFor(db: Db, wsRec: string, now = new Date()): Promise<{ wait: boolean; until: string | null; reason: string }> {
  return launchGate(await onboardingRow(db, [wsRec]), now);
}

// ---------- HQ ----------
export interface OnboardingView {
  id: number; client: string; state: string; step: number; total: number; next: string; items: ChecklistItem[];
  package: { domains: number; inboxes: number; source: string; isDefault: boolean } | null;
  quote: Omit<QuoteView, 'total' | 'monthly'> & { total?: number | null; monthly?: number | null } | null;
  warmupEnd: string; decision: string; emails: { thanks: string; portal: string } | null; slackChannel: boolean;
  reminders: (ReturnType<typeof reminderPlan>[number] & { sentAt?: string; messageId?: string })[]; duplicate: Facts['duplicate']; notes: string[]; updated: string; passwordSet: boolean;
}
/** A form reminder in the one Gmail send log (hq/sendAlexEmail.ts). */
export const reminderKey = (onboardingId: number, n: number) => `onboarding-reminder:${onboardingId}:${n}`;
export const REMINDER_SUBJECT = 'Your Dulcy onboarding form';
/** The client page's checklist. Money (the quote's price) only for the owner. Never a password (none is stored). */
export async function onboardingView(db: Db, wsRecs: string[], canSeeMoney: boolean): Promise<OnboardingView | null> {
  const r = await onboardingRow(db, wsRecs);
  if (!r) return null;
  const items = (r.checklist ?? []) as ChecklistItem[];
  const p = progressOf(items);
  const facts = (r.facts ?? {}) as { emails?: OnboardingView['emails']; slackChannel?: boolean; notes?: string[]; package?: OnboardingView['package'] };
  const q = r.quote ? (canSeeMoney ? r.quote : (({ total: _t, monthly: _m, ...rest }) => rest)(r.quote)) : null;
  const strip = (i: ChecklistItem) => (canSeeMoney ? i : { ...i, text: i.text.replace(/\$[\d,]+(\.\d+)?( today| a month)?/g, '(price: owner only)') });
  const sent = new Map(((await db.query(`SELECT dedupe_key, message_id, sent_at FROM alex_email_sends WHERE dedupe_key LIKE $1 AND status='sent'`, [`onboarding-reminder:${r.id}:%`])).rows as any[])
    .map((x) => [String(x.dedupe_key), { sentAt: x.sent_at ? new Date(x.sent_at).toISOString() : '', messageId: String(x.message_id ?? '') }]));
  const reminders = ((r.reminders ?? []) as ReturnType<typeof reminderPlan>).map((x) => ({ ...x, ...(sent.get(reminderKey(r.id, x.n)) ?? {}) }));
  return {
    id: r.id, client: r.client, state: r.state, step: p.step, total: p.total, next: p.label, items: items.map(strip), package: facts.package ?? null, quote: q,
    warmupEnd: r.warmup_end ? String(r.warmup_end).slice(0, 10) : '', decision: r.decision_rec ?? '', emails: facts.emails ?? null, slackChannel: !!facts.slackChannel,
    reminders, duplicate: r.duplicate, notes: facts.notes ?? [], updated: new Date(r.updated_at).toISOString(), passwordSet: !!r.password_set_at,
  };
}

/** HQ (owner): set the package (domains), mark the call done, or ask Atlas to start / refresh now. */
export async function onboardingAction(db: Db, cfg: Config, wsRec: string, body: any, by: string): Promise<{ status: number; error?: string; message?: string }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return { status: 400, error: 'not a client id' };
  const action = String(body?.action ?? '');
  const { trigger } = await import('../instant/trigger.js');
  const go = () => trigger(db, cfg, { kind: 'atlas.onboard_prepare', recordId: `atlas-onboard:${wsRec}`, input: { wsRec, startedBy: by }, reason: `HQ: ${action} by ${by}` });
  if (action === 'start' || action === 'refresh') { const t = await go(); return { status: 200, message: t === 'unknown_kind' ? 'not available' : 'Atlas is checking the onboarding now.' }; }
  const row = await onboardingRow(db, [wsRec]);
  if (!row) return { status: 404, error: 'no onboarding for this client yet: press Start onboarding' };
  if (action === 'package') {
    const n = Number(body?.domains);
    if (!Number.isInteger(n) || n < 1 || n > 100) return { status: 400, error: 'domains must be a whole number from 1 to 100' };
    await db.query(`UPDATE client_onboarding SET package_domains=$2, package_inboxes=$3, package_source=$4, package_by=$5, updated_at=now() WHERE id=$1`, [row.id, n, n * INBOXES_PER_DOMAIN, `set by ${by} in HQ`, by]);
    await go();
    return { status: 200, message: `Package set: ${n} domains / ${n * INBOXES_PER_DOMAIN} inboxes. Atlas re-quotes (free) and the card updates.` };
  }
  if (action === 'call_done') {
    await db.query(`UPDATE client_onboarding SET call_done_by=$2, call_done_at=now(), updated_at=now() WHERE id=$1`, [row.id, by]);
    await go();
    return { status: 200, message: 'Onboarding call marked done. The first campaign can start.' };
  }
  if (action === 'send_reminder') {
    // Alex's tap (the HQ route is owner only): one form reminder, from his Gmail, at most once (hq/sendAlexEmail.ts).
    const n = Number(body?.n);
    const rem = ((row.reminders ?? []) as ReturnType<typeof reminderPlan>).find((x) => x.n === n);
    if (!rem) return { status: 400, error: 'no such reminder' };
    if (rem.status !== 'ready') return { status: 409, error: rem.status === 'stopped' ? 'the form is in: reminders stopped' : 'this reminder is not due yet' };
    const to = String(((row.facts ?? {}) as { signer?: { email?: string } }).signer?.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { status: 409, error: "the signer's email is UNKNOWN (no contract signer): nothing sent" };
    if (cfg.dryRun && !cfg.liveStages.includes(REMINDER_STAGE)) return { status: 200, message: `Dry run (${REMINDER_STAGE} is not in LIVE_STAGES): would send reminder ${n} to ${to} from your Gmail. Nothing sent.` };
    const { sendFromAlex } = await import('../hq/sendAlexEmail.js');
    try {
      const s = await sendFromAlex(db, cfg, { to, subject: REMINDER_SUBJECT, body: rem.text, replyToThread: true, dedupeKey: reminderKey(row.id, n) });
      return { status: 200, message: s.status === 'sent' ? `Reminder ${n} sent to ${to} from your Gmail${s.reply ? ' (a reply in your thread)' : ''}.` : `Reminder ${n} was already sent to ${to}: not sent again.` };
    } catch (e) { return { status: 502, error: `Reminder ${n} not sent: ${String((e as Error).message ?? e).slice(0, 300)}` }; }
  }
  return { status: 400, error: 'action must be start, refresh, package, call_done or send_reminder' };
}

/** Request changes on the Onboard card: "Domains: 40" sets the package (Atlas re-quotes, same card). null = not a package line. Pure. */
export function packageLine(text: string): number | null {
  const m = /(?:^|\n)\s*(?:domains?|package)\s*[:=]\s*(\d{1,3})\b/i.exec(String(text ?? ''));
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/** The quote state the bridge watches (30 s): one fingerprint of Atlas's open purchase requests. */
export async function onboardingWaitPrint(db: Db, at: Pick<HqAirtable, 'list'>): Promise<string> {
  const rows = (await db.query(`SELECT id, dpr_rec FROM client_onboarding WHERE state='open' AND dpr_rec IS NOT NULL ORDER BY id LIMIT 30`)).rows as { id: number; dpr_rec: string }[];
  const dprs = [...new Set(rows.map((r) => r.dpr_rec).filter((x) => /^rec[A-Za-z0-9]{14}$/.test(x)))];
  if (!dprs.length) return '';
  const recs = await at.list(PURCHASES, `OR(${dprs.map((id) => `RECORD_ID()='${id}'`).join(',')})`, [DPR.status, DPR.quoteToday, DPR.approve], 30);
  const by = new Map(recs.map((r) => [r.id, r]));
  return rows.map((r) => { const f = by.get(r.dpr_rec)?.fields ?? {}; return [r.id, val(f[DPR.status]), val(f[DPR.quoteToday]), yes(f[DPR.approve])].join('|'); }).join('\n');
}
