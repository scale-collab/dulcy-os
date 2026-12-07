// Who reviews a new campaign after Alex's approval 2 (Alex, 2026-11-29: "Yeah skip [client review] for
// Dulcy, and we have to email it for the Dulcy Free Campaign").
//   - A client (every paying workspace): the client portal, as before (Client Review, 48 business hours).
//   - Dulcy (Dulcy's own Workspace IDs record, EmailBison 2): no client review. After approval 2 the plan
//     goes straight to client_approved (spintax → inboxes → build → launch), logged "Client review
//     skipped: Dulcy's own campaign". A Dulcy plan already waiting in client review moves on next run.
//   - Dulcy Free Campaigns (its own Workspace IDs record, EmailBison 41: free campaigns Dulcy runs for
//     prospects as a sales demo): no portal. Atlas drafts ONE email to the prospect (a short note, the
//     email copy, the lead list link, "reply OK or tell me what to change") and posts one Decision card
//     "Email the free campaign to <prospect>". Nothing is sent without Alex's ✅. ✅ SENDS it from Alex's
//     connected Gmail (hq/sendAlexEmail.ts sendFromAlex, the one send every Gmail path uses; Alex 2026-12-07: "it clearly
//     knows it can send"): a reply in his latest thread with the prospect when there is one, else a new email
//     with the card's subject; the card's body as written + his signature. Never twice: a plan already marked
//     sent, or the same email already in his Gmail sent mail (last 14 days), is recorded and not sent again.
//     The plan then waits for the prospect's answer: Alex marks "Prospect said OK" in HQ (→ spintax,
//     inboxes, build, launch) or rewrites the copy with their notes. No 48-hour auto-approve (RULES.md has
//     none for free campaigns).
// Identified by the Workspace IDs record (never a name substring: "[Dulcy] … (Free 1,000 Leads)" is Dulcy's own).
import { z } from 'zod';
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createClaude } from '../providers/claude.js';
import { createCloseClient } from '../providers/close.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { logActivity } from '../activity.js';
import { CC, parseVariants, type CopyT } from './scribe.js';
import { val } from './emailsFields.js';
import { LEAD_LISTS, F } from '../airtable/bridge.js';
import { alexVoice } from './alexVoice.js';
import { gmailListIds, gmailThreadMessages, threadForChat } from '../hq/gmail.js';
import { sendFromAlex, type AlexSent } from '../hq/sendAlexEmail.js';

/** Dulcy's own Workspace IDs record (EmailBison workspace 2; clients/dulcy.md [WS-Dulcy]). */
export const DULCY_WS = 'recJx0WwHsdsvcVIN';
/** "Dulcy Free Campaigns" Workspace IDs record (EmailBison workspace 41; clients/dulcy.md [WS-Free]). */
export const FREE_CAMPAIGNS_WS = 'recAz51KXdggxnb6c';
export type ReviewPath = 'portal' | 'dulcy' | 'free';
/** Who reviews the campaign after approval 2, by the plan's Workspace IDs record. Pure. */
export const reviewPath = (wsRec: string | null | undefined): ReviewPath => (wsRec === DULCY_WS ? 'dulcy' : wsRec === FREE_CAMPAIGNS_WS ? 'free' : 'portal');
/** Logged on the plan and the Campaign's Approval Source when Dulcy's own campaign skips the client review. */
export const SKIP_NOTE = "Client review skipped: Dulcy's own campaign";
/** The Decision action of the prospect email card (decisions/loop.ts → campaign.free_email_approved). */
export const FREE_EMAIL_ACTION = 'Email Free Campaign';
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const LL_F = { sheetLink: F.sheetLink, leads: F.leads } as const;

// ---------- The prospect ----------
export interface Prospect { name: string; email: string; company: string; source: string }
const OWN = /@(?:[a-z0-9-]+\.)*dulcy\.(?:io|com)$/i;
const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/**
 * The first prospect email in a text (Alex's brief or his Request changes notes), with the name when it is
 * written "Jane Doe <jane@acme.com>" or "Jane Doe (jane@acme.com)". Dulcy's own addresses are skipped. Pure.
 */
export function prospectIn(text: string | null | undefined, source: string): Prospect | null {
  const t = String(text ?? '');
  for (const m of t.matchAll(EMAIL)) {
    const email = m[0].toLowerCase();
    if (OWN.test(email)) continue;
    const before = t.slice(0, m.index ?? 0);
    const named = /([A-Z][A-Za-z'.-]*(?:[ \t]+[A-Z][A-Za-z'.-]*){0,3})[ \t]*[<(][ \t]*$/.exec(before);
    // "For Jane Doe <…>" / "Send to Sam <…>": the leading word of the sentence is not part of the name.
    const name = (named ? named[1].trim().split(/\s+/) : []).filter((w, i, a) => !(i < a.length - 1 && /^(for|to|send|email|contact|prospect|hi|dear|it|is|cc)$/i.test(w))).join(' ');
    return { name, email, company: '', source };
  }
  return null;
}
export const UNKNOWN_PROSPECT: Prospect = { name: '', email: '', company: '', source: 'UNKNOWN' };
const known = (p: Prospect | null | undefined): p is Prospect => !!p?.email;
/** How the card names the prospect. Pure. */
export const prospectLabel = (p: Prospect) => (!known(p) ? 'UNKNOWN prospect' : p.name ? `${p.name} <${p.email}>` : p.email);

/**
 * The prospect's company from the campaign name: "[ChopShop] US Outdoor…" → "ChopShop";
 * "[Dulcy Free Campaigns] ChopShop (Billy Allen) - …" → "ChopShop". Empty when none. Pure.
 */
export function companyFromCampaign(name: string | null | undefined): string {
  const m = /^\s*\[([^\]]+)\]\s*(.*)$/.exec(String(name ?? ''));
  if (!m) return '';
  if (!/dulcy/i.test(m[1])) return m[1].trim();
  return (m[2].split(/\s+[-–(]|\s*,/)[0] ?? '').trim();
}

/** One Close lead whose name is the company (case and punctuation ignored), with its first contact email. Read only. */
async function prospectInClose(close: NonNullable<ReturnType<typeof createCloseClient>>, company: string): Promise<Prospect | null> {
  if (!company || !close.searchLeads) return null;
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const hits = (await close.searchLeads(company, 5)).filter((l) => norm(l.name) === norm(company) && l.emails.some((e) => !OWN.test(e)));
  if (hits.length !== 1) return null; // none, or more than one lead with that name: do not guess
  const email = hits[0].emails.find((e) => !OWN.test(e)) as string;
  return { name: '', email, company: hits[0].name, source: `Close (lead "${hits[0].name}")` };
}

/**
 * Where the free campaign's prospect contact lives, in order: one Alex gave on this plan before (his
 * Request changes notes), his notes now, his New campaign brief, then Close: the one lead named like the
 * campaign's company (Alex 2026-12-06: "Atlas should know"). A known email is completed from Close
 * (the lead's contact name and company) when Close is connected; Close is read only. None = UNKNOWN.
 */
export async function findProspect(o: { saved?: Prospect | null; notes?: string | null; brief?: string | null; company?: string | null; closeApiKey?: string; fetchImpl?: typeof fetch }): Promise<Prospect> {
  const close = createCloseClient(o.closeApiKey, o.fetchImpl);
  let p = prospectIn(o.notes, 'your notes') ?? (known(o.saved) ? o.saved : null) ?? prospectIn(o.brief, 'your brief');
  if (!p && close && o.company) { try { p = await prospectInClose(close, o.company); } catch { p = null; } }
  if (!p) return UNKNOWN_PROSPECT;
  if (!close || (p.name && p.company)) return p;
  try {
    const lead = (await close.leadsByEmail(p.email))[0];
    if (!lead) return p;
    const d = await close.leadDetail(lead.id);
    const contact = d?.contacts.find((c) => c.emails.map((e) => e.toLowerCase()).includes(p.email));
    return { ...p, name: p.name || contact?.name || '', company: p.company || d?.name || lead.name, source: `${p.source} + Close` };
  } catch { return p; }
}

// ---------- The email ----------
export interface CopyStep { step: number; label: string; subject: string; body: string; thread: boolean }
/** Airtable long text keeps Markdown escapes ("{FIRST\_NAME}"): plain text as the prospect should read it. Pure. */
const plain = (t: string) => String(t ?? '').replace(/\\([\\_*#\-.!()[\]{}<>|`~+=])/g, '$1').trim();
/**
 * The email copy as the prospect reads it: the Campaign's review copy (what the build uses, Alex's edits
 * kept), else Scribe's approved copy. Email 1 versions are labelled "version 1/2". Pure.
 */
export function copySteps(review: { subject: string; body: string; thread?: boolean }[], copy: CopyT | null): CopyStep[] {
  const out: CopyStep[] = [];
  review.forEach((r, i) => {
    const bodies = parseVariants(plain(r.body)); const subjects = parseVariants(plain(r.subject));
    bodies.forEach((b, v) => out.push({ step: i + 1, label: bodies.length > 1 ? `Email ${i + 1}, version ${v + 1}` : `Email ${i + 1}`, subject: subjects.length > 1 ? (subjects[v] ?? '') : (subjects[0] ?? ''), body: plain(b), thread: i > 0 && !!r.thread }));
  });
  if (out.length || !copy) return out;
  copy.email1.forEach((v, i) => out.push({ step: 1, label: copy.email1.length > 1 ? `Email 1, version ${i + 1}` : 'Email 1', subject: v.subject, body: v.body, thread: false }));
  [...copy.followups].sort((a, b) => a.step - b.step).forEach((f) => out.push({ step: f.step, label: `Email ${f.step}`, subject: f.thread_reply ? '' : f.subject, body: f.body, thread: f.thread_reply }));
  return out;
}

export interface EmailDraft { to: Prospect; subject: string; body: string; sheet: string; leads: number; round: number; status: 'draft' | 'handed_to_alex' | 'sent'; handedAt?: string;
  /** Set by ✅ (Alex's Gmail): when it was sent (or found already in his sent mail), Gmail's message and thread ids, the From and subject used. */
  sentAt?: string; sentMessageId?: string; threadId?: string; sentFrom?: string; sentSubject?: string; foundInSent?: boolean; /** The note words when Atlas rewrote them with Alex's notes (kept on later redrafts). */ words?: EmailWords; /** True once Atlas rewrote the whole email with Alex's notes: later redrafts start from it, never from the template. */ custom?: boolean }
/** The parts Atlas may rewrite with Alex's notes (never the copy, the link or the ask's meaning). */
export interface EmailWords { subject: string; intro: string; ask: string }
export const defaultWords = (p: Prospect): EmailWords => ({
  subject: `Your free campaign${p.company ? ` for ${p.company}` : ''}: the emails + the lead list`,
  intro: `As promised, here is the free campaign we built for ${p.company || 'you'}. Before anything goes out, have a quick look at the emails and the list below.`,
  ask: "Just reply OK and we'll launch it, or tell me what you'd like changed.",
});
/** One greeting only (Alex 2026-12-07: "Hi Billy, / Hi Billy, here's…"): a note that opens with its own "Hi X," loses it. Pure. */
export const dropGreeting = (t: string) => String(t ?? '').replace(/^\s*(hi|hey|hello|dear)\b[^,\n]{0,40},\s*/i, '').replace(/^./, (c) => c.toUpperCase());
/** The same for a whole email: a repeated greeting line right after the first is removed. Pure. */
export const oneGreeting = (body: string) => String(body ?? '').replace(/^(\s*(?:hi|hey|hello|dear)\b[^,\n]{0,40},\s*\n+)\s*(?:hi|hey|hello|dear)\b[^,\n]{0,40},\s*(.)/i, (_m, g: string, c: string) => g + c.toUpperCase());
const firstName = (p: Prospect) => (p.name.split(/\s+/)[0] ?? '').replace(/[^A-Za-z'-]/g, '');
/** The full email: greeting, note, every step of the copy, the lead list link (view only), the one-line ask. Pure. */
export function prospectEmail(p: Prospect, steps: CopyStep[], list: { sheet: string; leads: number }, words: EmailWords = defaultWords(p), round = 1): EmailDraft {
  const vars = steps.some((s) => /\{[A-Z_]+\}/.test(`${s.subject} ${s.body}`));
  const emails = steps.map((s) => [`${s.label}${s.thread ? ' (a reply in the same thread)' : ''}`, s.subject && !s.thread ? `Subject: ${s.subject}` : '', s.body].filter(Boolean).join('\n')).join('\n\n');
  const body = [
    `Hi ${firstName(p) || 'there'},`,
    dropGreeting(words.intro),
    `The emails (${steps.length} in the sequence):`,
    emails || 'UNKNOWN: no copy found on the campaign',
    vars ? 'Words in {CURLY BRACKETS} are filled in for each contact (for example {FIRST_NAME} = their first name).' : '',
    `The lead list${list.leads ? ` (${list.leads.toLocaleString('en-US')} contacts)` : ''}, view only: ${list.sheet || 'UNKNOWN: no sheet link on the lead list'}`,
    words.ask,
    'Thanks,\nAlex',
  ].filter(Boolean).join('\n\n');
  return { to: p, subject: words.subject, body, sheet: list.sheet, leads: list.leads, round, status: 'draft', ...(words.intro !== defaultWords(p).intro || words.ask !== defaultWords(p).ask ? { words } : {}) };
}

/** The Decision card for the prospect email: one card, the draft readable in full. Pure. */
export function freeEmailCard(d: EmailDraft, campaignName: string, p: { planId: number; campaignRec: string | null; leadListRec: string | null }): Record<string, unknown> {
  const ok = known(d.to);
  return {
    [DF.title]: `Email the free campaign to ${prospectLabel(d.to)}`,
    [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: 'Dulcy Free Campaigns',
    [DF.issue]: [
      ok ? `To: ${prospectLabel(d.to)}${d.to.company ? ` (${d.to.company})` : ''}. Found in: ${d.to.source}.` : 'To: UNKNOWN. Who is this free campaign for? Press Request changes and write their email, e.g. "Jane Doe <jane@acme.com>".',
      `Campaign: ${campaignName}`,
      'Free campaign: no client portal and no 48-hour auto-approve. Nothing is sent without your ✅.',
    ].join('\n'),
    [DF.checked]: `Subject: ${d.subject}\n\n${d.body}`,
    [DF.fix]: ok
      ? `✅ = sends this email from your Gmail (as a reply in your thread with ${d.to.name || d.to.email} when there is one), with your signature added, once. Then the plan waits for the prospect's answer: mark it in HQ (Campaigns, the plan: Prospect said OK) or Rewrite copy with their notes. Request changes = Atlas redrafts this email. ❌ = nothing is sent; the copy waits for your notes.`
      : "✅ does nothing until the prospect's email is known: press Request changes and write it. ❌ = nothing is sent; the copy waits for your notes.",
    [DF.details]: `Plan ${p.planId}, Campaign ${p.campaignRec ?? ''}, Lead List ${p.leadListRec ?? ''}. Draft round ${d.round}. The engine does not change the sheet's sharing: check it is "Anyone with the link: Viewer" before your ✅.`,
    [DF.action]: FREE_EMAIL_ACTION, [DF.actionInput]: JSON.stringify({ planId: p.planId }),
  };
}

// ---------- Draft + post (approval 2 ✅, and again after Request changes) ----------
export interface FreeRow { id: number; ws_rec: string; brief?: string | null; campaign_rec: string | null; lead_list_rec: string | null; plan: { campaign_name?: string } | null; copy: CopyT | null; prospect?: Prospect | null; prospect_email?: EmailDraft | null; prospect_feedback?: string | null }
const FullEmail = z.object({ subject: z.string(), body: z.string().describe('The whole email, greeting to sign-off, plain text') });
/** Atlas rewrites the WHOLE email with Alex's notes: nothing is a fixed part (Alex 2026-12-07). */
export const REWRITE_BRIEF = [
  "You are Atlas at Dulcy. Rewrite Alex's email to a prospect so it does EVERYTHING his notes ask. Any part may change: subject, greeting, intro, the explanation lines, the order, the ask, the sign-off.",
  '- One greeting only, at the top. Sign off as Alex.',
  "- If the prospect asked something in their latest emails, answer it briefly and first, from the facts given only. If you lack a fact, say Alex will follow up on it; never invent results, prices, dates or promises.",
  "- Keep each campaign email's own text exactly as written unless the notes ask to change the copy itself: it is what will launch. Explanations around it (for example which {CURLY BRACKET} variable is used as the example) are yours to change.",
  '- Keep the lead list link unchanged. Plain text, short, friendly, in Alex\'s voice. No markdown.',
].join('\n');
/** The prospect's latest email thread with Alex, from the connected Gmail, ready for the prompt ('' when none). */
async function prospectThread(ctx: Ctx, email: string): Promise<string> {
  try {
    const ids = await gmailListIds(ctx.db, ctx.cfg as any, `from:${email} OR to:${email}`, 5);
    if (!ids[0]?.threadId) return '';
    const msgs = await gmailThreadMessages(ctx.db, ctx.cfg as any, ids[0].threadId);
    return threadForChat(msgs.slice(-8), 6000).map((m: any) => `${m.date} ${m.from}:\n${m.text}`).join('\n\n');
  } catch { return ''; }
}
/** Notes that are only a recipient ("send to Jane Doe <jane@acme.com>") need no rewrite. Pure. */
export const notesAskRewrite = (notes: string) => String(notes ?? '').replace(EMAIL, ' ').replace(/[<>()]/g, ' ').replace(/\b(send|it|to|email|is|the|prospect|their|her|his|address|use|please|for)\b/gi, ' ').split(/\s+/).filter((w) => /[a-z]{2,}/i.test(w) && !/^[A-Z]/.test(w)).length >= 3;

type Ctx = Parameters<Stage>[0];
/** Draft the prospect email and post its one Decision card; the plan waits on it (prospect_email). */
export async function draftFreeEmail(ctx: Ctx, at: Pick<AirtableClient, 'get' | 'create'>, r: FreeRow): Promise<{ draft: EmailDraft; decision: string | null }> {
  const notes = String(r.prospect_feedback ?? '').trim();
  const to = await findProspect({ saved: r.prospect, notes, brief: r.brief, company: companyFromCampaign(r.plan?.campaign_name), closeApiKey: ctx.cfg.closeApiKey });
  const c = r.campaign_rec ? await at.get(CAMPAIGNS, r.campaign_rec, [...CC.review.flatMap((x): string[] => [x.subject, x.body]), ...Object.values(CC.thread)]) : null;
  const ll = r.lead_list_rec ? await at.get(LEAD_LISTS, r.lead_list_rec, [LL_F.sheetLink, LL_F.leads]) : null;
  const steps = copySteps(CC.review.map((x, i) => ({ subject: val(c?.fields[x.subject]), body: val(c?.fields[x.body]), thread: i > 0 && c?.fields[CC.thread[i + 1]] === true })), r.copy);
  const round = Number(r.prospect_email?.round ?? 0) + 1;
  const words = r.prospect_email?.words ?? defaultWords(to);
  const list = { sheet: val(ll?.fields[LL_F.sheetLink]), leads: Number(val(ll?.fields[LL_F.leads])) || 0 };
  const base = prospectEmail(to, steps, list, words, round);
  // A whole email Atlas already rewrote stays the starting point (a recipient-only note keeps it as is).
  const current: { subject: string; body: string } = r.prospect_email?.custom ? { subject: r.prospect_email.subject, body: r.prospect_email.body } : { subject: base.subject, body: base.body };
  let draft: EmailDraft = r.prospect_email?.custom ? { ...base, subject: current.subject, body: current.body, custom: true } : base;
  if (notes && notesAskRewrite(notes)) {
    // Free-form (Alex 2026-12-07): Atlas may change ANY part of the email his notes ask for, reads the
    // prospect's latest emails with Alex (Gmail) so he can answer them, and greets once.
    const thread = known(to) ? await prospectThread(ctx, to.email) : '';
    const claude = createClaude({ tag: { agent: 'Atlas', job: 'free-campaign email' }, apiKey: ctx.cfg.anthropicApiKey, model: ctx.cfg.lightModel, baseURL: ctx.cfg.anthropicBaseUrl });
    const out = await ctx.paid({
      callKey: `free-email:${r.id}:${round}`, provider: 'anthropic', units: 1, scope: 'record',
      run: () => claude.structured(FullEmail, [REWRITE_BRIEF + `\n\n${alexVoice(ctx.cfg.knowledgeDir)}`], '',
        [`The current email (subject + body):\nSubject: ${current.subject}\n\n${current.body}`,
          `The lead list link (must stay in the email, unchanged): ${list.sheet || 'UNKNOWN'}`,
          `Prospect: ${to.name || 'UNKNOWN name'}${to.company ? ` at ${to.company}` : ''} <${to.email || 'UNKNOWN'}>.`,
          thread ? `The prospect's latest emails with Alex (newest last; answer what they asked, using only facts in this thread, the campaign and the list):\n${thread}` : 'No email thread with the prospect was found (Gmail not connected or no messages): do not pretend to answer one.',
          `Alex's notes (do every one of them):\n${notes}`].join('\n\n'), 'medium'),
      dryRunResult: () => ({ subject: current.subject, body: current.body }),
    });
    const body = oneGreeting(String(out.body ?? '').trim());
    // The list link is the point of the email: if the rewrite lost it, it goes back in.
    const withLink = list.sheet && !body.includes(list.sheet) ? `${body}\n\nThe lead list${list.leads ? ` (${list.leads.toLocaleString('en-US')} contacts)` : ''}, view only: ${list.sheet}` : body;
    draft = { ...base, subject: String(out.subject ?? '').trim() || current.subject, body: withLink || current.body, custom: true };
  } else draft = { ...draft, body: oneGreeting(draft.body) };
  if (ctx.dryRun) return { draft, decision: null };
  const decision = await at.create(DECISIONS, freeEmailCard(draft, r.plan?.campaign_name ?? `campaign plan ${r.id}`, { planId: r.id, campaignRec: r.campaign_rec, leadListRec: r.lead_list_rec }));
  await ctx.db.query(`UPDATE campaign_plans SET state='prospect_email', decision2_rec=$2, prospect=$3, prospect_email=$4, prospect_feedback=NULL, updated_at=now() WHERE id=$1`, [r.id, decision, known(to) ? JSON.stringify(to) : (r.prospect ? JSON.stringify(r.prospect) : null), JSON.stringify(draft)]);
  return { draft, decision };
}

/** What the free campaign email is in the one send log (hq/sendAlexEmail.ts): one email per plan and draft round. */
export const freeEmailKey = (planId: number, round: number) => `free-campaign:${planId}:${round}`;

/**
 * ✅ on "Email the free campaign to <prospect>": SEND it from Alex's Gmail (Alex 2026-12-07), through the one shared send
 * (sendFromAlex): a reply in his latest thread with the prospect when there is one, else a new email with the card's
 * subject; the body exactly as on the card + his signature. Never twice: a plan already marked sent does nothing, and
 * the same email already in his sent mail (14 days) is recorded, not sent again. Then the plan waits for the prospect.
 */
export const freeEmailApprovedStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  const r = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as (FreeRow & { state: string }) | undefined;
  if (!r) throw new PermanentError(`campaign plan ${i.planId} not found`);
  const d = r.prospect_email;
  if (d && (d.status === 'sent' || d.sentMessageId)) return { message: `Already sent to ${prospectLabel(d.to)}${d.sentAt ? ` on ${d.sentAt.slice(0, 10)}` : ''} (Gmail message ${d.sentMessageId ?? 'UNKNOWN'}). Nothing sent again.`, to: d.to.email };
  if (r.state !== 'prospect_email') return { message: `Plan ${r.id} is ${r.state}; nothing to do` };
  if (!d || !known(d.to)) {
    // No recipient: nothing to send. Atlas asks again (a new card) so the email can be given with Request changes.
    if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='prospect_draft', updated_at=now() WHERE id=$1`, [r.id]);
    return { message: "Not sent: the prospect's email is UNKNOWN. Atlas posts the card again: press Request changes and write who it goes to." };
  }
  if (ctx.dryRun) return { message: `Would send the email to ${prospectLabel(d.to)} from your Gmail (a reply in your latest thread with them when there is one, your signature added) (dry run)` };
  let s: AlexSent;
  try {
    s = await sendFromAlex(ctx.db, cfg, { to: d.to.email, subject: d.subject, body: d.body, replyToThread: true, dedupeKey: freeEmailKey(r.id, d.round) });
  } catch (e) {
    // Gmail not connected, Gmail refused, or the sent-mail check could not be read: nothing is marked sent.
    throw new PermanentError(`Not sent to ${prospectLabel(d.to)}: ${String((e as Error).message ?? e).slice(0, 300)} Nothing was marked sent; press ✅ again once it is fixed (it checks your sent mail first, so it never sends twice).`);
  }
  const sent: EmailDraft = { ...d, status: 'sent', sentAt: s.sentAt || new Date().toISOString(), sentMessageId: s.messageId, threadId: s.threadId, sentFrom: s.from, sentSubject: s.subject, ...(s.status === 'found_in_sent' ? { foundInSent: true } : {}) };
  await ctx.db.query(`UPDATE campaign_plans SET state=CASE WHEN state='prospect_email' THEN 'prospect_review' ELSE state END, prospect_email=$2, updated_at=now() WHERE id=$1`, [r.id, JSON.stringify(sent)]);
  const how = s.status === 'found_in_sent' ? `it was already in your Gmail sent mail (message ${s.messageId}), so it was not sent again`
    : s.status === 'already_sent' ? `it was already sent (message ${s.messageId}), so it was not sent again`
      : `sent from ${s.from || 'your Gmail'}${s.reply ? ` as a reply in your thread "${s.subject}"` : ` as a new email "${s.subject}"`} (message ${s.messageId})`;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  await logActivity(cfg, { event: `Free campaign email sent from Alex's Gmail: ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: `To ${prospectLabel(d.to)}: ${how}. The plan waits for the prospect's answer (no auto-approve).`, campaignRecordIds: r.campaign_rec ? [r.campaign_rec] : [], jobId: ctx.job.id }, at);
  return { message: `Email to ${prospectLabel(d.to)}: ${how}. The plan waits for their answer: mark it in HQ (Prospect said OK) or Rewrite copy with their notes.`, to: d.to.email, messageId: s.messageId, threadId: s.threadId };
};

