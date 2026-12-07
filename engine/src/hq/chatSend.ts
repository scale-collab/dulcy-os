// Emails from chat, behind Alex's tap (Alex 2026-11-30: "Cole should be able to send emails for me"; the rule stays:
// anything that SENDS goes through Alex's tap, never automatic).
// draft_email (Ada, Cole, Echo, Atlas; the owner's own chat only) saves a DRAFT row (hq_chat_sends) and shows it in the chat as
// a card with the exact From / To / Subject / Body and Send / Cancel. The agent has no tool that sends. Only the
// owner's tap (POST /hq/api/chat/sends/<id>/send) sends it, once: draft → sending is one atomic UPDATE, so a double tap
// or a retry never sends twice. Close: from CLOSE_SEND_FROM through Close's connected mailbox, filed on the lead.
// Gmail: from Alex's connected Gmail through the one shared send (sendAlexEmail.ts: his signature once, never twice),
// in the thread when it is a reply.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { chatClose } from './chatClose.js';
import { gmailSendAs } from './gmail.js';
import { sendFromAlex } from './sendAlexEmail.js';
import { createSlackClient } from '../providers/slack.js';
import { cancelPayrollRun, payPayrollCard, payrollMissing, type PayDeps, type PayrollCfg } from './payroll.js';
import { createAirtableClient } from '../providers/airtable.js';
import { postToChannels, type PostTarget, type PostResult } from './chatSlackPost.js';

// Slack replies (Atlas watches the client channels, 2026-11-30): posted in the client's channel by the Dulcy bot, only on
// Alex's tap. Tests swap the fetch.
let slackFetch: typeof fetch | undefined;
export function _setChatSlackFetch(f: typeof fetch | undefined): void { slackFetch = f; }

export const SEND_AGENTS = ['Ada', 'Cole', 'Echo', 'Atlas'];
const EMAIL = /^[^\s@"<>,;]+@[^\s@"<>,;]+\.[^\s@"<>,;]+$/;
const one = (x: unknown, max: number) => String(x ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);

export interface SendPayload {
  to: string; cc?: string; subject: string; body: string; from?: string; leadId?: string; leadName?: string; threadId?: string; inReplyTo?: string;
  /** Slack only: the channel ID, its client, and the thread to answer in (ts). */
  channel?: string; client?: string; threadTs?: string;
  /** Gmail only: the "Send mail as" addresses Alex can pick on the card (Alex 2026-12-03). */
  fromOptions?: string[];
  /** New post to client channels (slack_post): the channels, who was left out, the Drive reminder, each channel's result. */
  targets?: PostTarget[]; excluded?: string[]; note?: string; results?: PostResult[];
}

/** The agent's draft: checked and saved; nothing is sent. */
export async function draftEmail(db: Db, cfg: Pick<Config, 'closeApiKey' | 'closeSendFrom' | 'portalCodeSender'>, ctx: { agent: string; threadId: number; userId: number; owner: boolean; asked: boolean }, input: any) {
  if (!ctx.owner || ctx.asked) throw new Error('email drafts are made in Alex\'s own chat only');
  if (!SEND_AGENTS.includes(ctx.agent)) throw new Error('email drafts are Ada\'s, Cole\'s, Echo\'s and Atlas\'s');
  const via = input?.via === 'gmail' ? 'gmail' : 'close';
  const to = one(input?.to, 200).toLowerCase();
  if (!EMAIL.test(to)) throw new Error('to: one email address');
  const cc = one(input?.cc, 400);
  if (cc && !cc.split(/\s*,\s*/).every((x) => EMAIL.test(x))) throw new Error('cc: email addresses separated by commas');
  const subject = one(input?.subject, 200);
  const body = String(input?.body ?? '').replace(/\r/g, '').trim().slice(0, 10_000);
  if (!subject || body.length < 2) throw new Error('subject and body are needed');
  const p: SendPayload = { to, ...(cc ? { cc } : {}), subject, body };
  if (via === 'close') {
    // Close's send takes one To and no Cc: a Cc would be shown on the card but dropped, so it is refused here.
    if (cc) throw new Error('cc works for Gmail drafts only (Close sends to one address)');
    const close = chatClose(cfg);
    let leadId = one(input?.lead_id, 60);
    if (leadId && !/^lead_[A-Za-z0-9]+$/.test(leadId)) throw new Error('lead_id looks like lead_…');
    let leadName = '';
    if (!leadId) {
      const leads = await close.leadsByEmail(to);
      if (!leads.length) throw new Error(`no Close lead has ${to}: give lead_id, or draft it from Gmail (via "gmail")`);
      if (leads.length > 1) throw new Error(`${leads.length} Close leads have ${to} (${leads.map((l) => `${l.name} ${l.id}`).join(', ')}): give lead_id`);
      leadId = leads[0].id; leadName = leads[0].name;
    }
    p.leadId = leadId; if (leadName) p.leadName = leadName;
    p.from = cfg.closeSendFrom || cfg.portalCodeSender;
  } else {
    const g = (await db.query(`SELECT email FROM hq_gmail WHERE id=1`)).rows[0];
    if (!g) throw new Error('Gmail is not connected: Alex connects it once in HQ → Notifications & settings → Connect Gmail');
    // From: one of Gmail's "Send mail as" addresses (alex@dulcy.io is an alias on scale@dulcy.io). Default: Gmail's own default.
    let opts: string[] = [];
    try { opts = (await gmailSendAs(db, cfg as any)).map((x) => x.email); } catch { opts = []; }
    if (!opts.length) opts = [String(g.email).toLowerCase()];
    const want = one(input?.from, 200).toLowerCase();
    if (want && !opts.includes(want)) throw new Error(`from: ${want} is not a "Send mail as" address in Alex's Gmail (choose one of: ${opts.join(', ')})`);
    p.from = want || opts[0];
    p.fromOptions = opts;
    const t = one(input?.thread_id, 40).replace(/[^A-Za-z0-9]/g, '');
    if (t) p.threadId = t;
    const irt = one(input?.in_reply_to, 300);
    if (irt) p.inReplyTo = irt;
  }
  const id = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [ctx.threadId, ctx.agent, via, JSON.stringify(p), ctx.userId])).rows[0].id);
  return {
    source: via === 'close' ? 'Close (draft, not sent)' : 'Gmail (draft, not sent)', card: `send:${id}`,
    note: `draft #${id} ready: Alex taps Send`,
    data: { draft: id, via, from: p.from, to, cc: cc || undefined, subject, sent: false, note: 'The draft is shown in this chat with Send and Cancel. Nothing is sent until Alex taps Send. Tell him that.' },
  };
}

/** A US / international phone as +<digits> (10 digits = US), or '' when it is not one. */
export function e164(x: unknown): string {
  const raw = String(x ?? '').trim();
  const d = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return /^\d{8,15}$/.test(d) ? `+${d}` : '';
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return '';
}

/**
 * Texts from chat (Alex 2026-12-07: "make sure same way we have for sending the email that agents can also text with
 * Close"). The agent's draft is checked and saved; nothing is sent. The number must be on the Close lead (a contact's
 * phone), so a text only goes to someone in Close. From: CLOSE_SMS_FROM, else the org's Close texting numbers.
 */
export async function draftText(db: Db, cfg: Pick<Config, 'closeApiKey' | 'closeSmsFrom'>, ctx: { agent: string; threadId: number; userId: number; owner: boolean; asked: boolean }, input: any) {
  if (!ctx.owner || ctx.asked) throw new Error('text drafts are made in Alex\'s own chat only');
  if (!SEND_AGENTS.includes(ctx.agent)) throw new Error('text drafts are Ada\'s, Cole\'s, Echo\'s and Atlas\'s');
  const to = e164(input?.to);
  if (!to) throw new Error('to: one phone number, e.g. +1 618-201-4143');
  const body = String(input?.text ?? '').replace(/\r/g, '').trim().slice(0, 1000);
  if (body.length < 2) throw new Error('text is needed');
  const close = chatClose(cfg);
  if (!close.sendSms || !close.smsNumbers) throw new Error('this Close connection cannot text');
  const onLead = async (id: string) => { const d = await close.leadDetail(id); return d && d.contacts.some((c) => c.phones.some((ph) => e164(ph) === to)) ? d : null; };
  let leadId = one(input?.lead_id, 60), leadName = '';
  if (leadId) {
    if (!/^lead_[A-Za-z0-9]+$/.test(leadId)) throw new Error('lead_id looks like lead_…');
    const d = await onLead(leadId);
    if (!d) throw new Error(`${to} is not a phone number on that Close lead: add it to the contact in Close first`);
    leadName = d.name;
  } else {
    const hits = [];
    for (const l of (await (close.searchLeads?.(to.slice(-10)) ?? Promise.resolve([]))).slice(0, 5)) { const d = await onLead(l.id); if (d) hits.push(d); }
    if (!hits.length) throw new Error(`no Close lead has ${to}: give lead_id (and add the number to the contact in Close)`);
    if (hits.length > 1) throw new Error(`${hits.length} Close leads have ${to} (${hits.map((h) => `${h.name} ${h.id}`).join(', ')}): give lead_id`);
    leadId = hits[0].id; leadName = hits[0].name;
  }
  const numbers = cfg.closeSmsFrom ? [cfg.closeSmsFrom] : await close.smsNumbers();
  if (!numbers.length) throw new Error('Close has no phone number that can text: add one in Close (Settings → Phone numbers) or set CLOSE_SMS_FROM');
  const p: SendPayload = { to, subject: '', body, from: numbers[0], fromOptions: numbers, leadId, leadName };
  const id = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by) VALUES ($1,$2,'sms',$3,$4) RETURNING id`,
    [ctx.threadId, ctx.agent, JSON.stringify(p), ctx.userId])).rows[0].id);
  return {
    source: 'Close text (draft, not sent)', card: `send:${id}`, note: `text draft #${id} ready: Alex taps Send`,
    data: { draft: id, via: 'sms', from: p.from, to, lead: leadName, sent: false, note: 'The text is shown in this chat with Send and Cancel. Nothing is sent until Alex taps Send. Tell him that.' },
  };
}

/**
 * Atlas redrafts a Slack reply in a chat that already has one (Alex: "make it shorter"). Only the channel / thread of
 * the last Slack draft in this chat (the client's channel Atlas watched), never another; nothing is posted.
 */
export async function draftSlack(db: Db, ctx: { agent: string; threadId: number; userId: number; owner: boolean; asked: boolean }, input: any) {
  if (!ctx.owner || ctx.asked) throw new Error('Slack drafts are made in Alex\'s own chat only');
  if (ctx.agent !== 'Atlas') throw new Error('Slack reply drafts are Atlas\'s');
  const prev = (await db.query(`SELECT payload FROM hq_chat_sends WHERE thread_id=$1 AND channel='slack' ORDER BY id DESC LIMIT 1`, [ctx.threadId])).rows[0];
  if (!prev) throw new Error('no Slack message in this chat to answer: draft_slack only redrafts a reply Atlas suggested here');
  const text = String(input?.text ?? '').replace(/\r/g, '').trim().slice(0, 4000);
  if (text.length < 2) throw new Error('text is needed');
  const old = prev.payload as SendPayload;
  const p: SendPayload = { to: old.to, subject: '', body: text, channel: old.channel, client: old.client, ...(old.threadTs ? { threadTs: old.threadTs } : {}) };
  const id = Number((await db.query(`INSERT INTO hq_chat_sends (thread_id, agent, channel, payload, created_by) VALUES ($1,$2,'slack',$3,$4) RETURNING id`,
    [ctx.threadId, ctx.agent, JSON.stringify(p), ctx.userId])).rows[0].id);
  return { source: 'Slack (draft, not posted)', card: `send:${id}`, note: `draft #${id} ready: Alex taps Send`, data: { draft: id, channel: old.to, posted: false, note: 'The new draft is shown in this chat with Send. Nothing is posted until Alex taps Send.' } };
}

/** cfg: a payroll card shows what is missing on the server NOW (a token set after the card was posted counts). */
/** The From choices of an email draft card (Alex 2026-12-04: every email draft card on every agent can switch the sender):
 *  the card's own From first, then the ones saved on it, then Gmail's "Send mail as" addresses (scale@ and its alias
 *  alex@). Gmail and Close cards alike; cards made before this change get the list too. Never throws. */
export async function fromChoices(db: Db, cfg: unknown, via: string, p: Partial<SendPayload>): Promise<string[]> {
  if (via !== 'gmail' && via !== 'close') return [];
  let alias: string[] = [];
  if (cfg) { try { alias = (await gmailSendAs(db, cfg as any)).map((x) => x.email); } catch { alias = []; } }
  const all = [String(p.from ?? '').trim(), ...(p.fromOptions ?? []), ...alias].filter(Boolean);
  const seen = new Set<string>();
  return all.filter((x) => { const k = (/<([^>]+)>/.exec(x)?.[1] ?? x).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
export async function sendView(db: Db, id: number, cfg?: PayrollCfg) {
  const r = (await db.query(`SELECT id, agent, channel, payload, status, result, created_at, decided_by, decided_at, thread_id FROM hq_chat_sends WHERE id=$1`, [id])).rows[0];
  if (!r) return null;
  let payload = r.channel === 'wise' && cfg ? { ...r.payload, missing: payrollMissing(cfg) } : r.payload;
  if (r.status === 'draft' && (r.channel === 'gmail' || r.channel === 'close')) payload = { ...payload, fromOptions: await fromChoices(db, cfg, r.channel, payload) };
  return { id: Number(r.id), agent: r.agent, via: r.channel, status: r.status, result: r.result, thread: r.thread_id ? Number(r.thread_id) : null, created: new Date(r.created_at).toISOString(), decidedBy: r.decided_by, decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null, email: payload as SendPayload };
}

/** Alex's tap. edits: the subject / body as he left them on the card. Sends at most once. */
export async function sendDraft(db: Db, cfg: Config, id: number, by: string, edits: { subject?: unknown; body?: unknown; from?: unknown } = {}, deps: { payroll?: PayDeps } = {}): Promise<{ status: number; error?: string; view?: unknown }> {
  const cur = await sendView(db, id);
  if (!cur) return { status: 404, error: 'no such draft' };
  // Payroll via Wise (2026-11-30): the card's Pay. The amount and recipient come from the run, never from edits.
  if (cur.via === 'wise') {
    const at = deps.payroll?.at !== undefined ? deps.payroll.at : cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
    const r = await payPayrollCard(db, cfg, id, by, { ...deps.payroll, at });
    return { status: r.status, ...(r.error ? { error: r.error } : {}), view: await sendView(db, id, cfg) };
  }
  if (cur.status !== 'draft') return { status: 409, error: `this email is already ${cur.status}` };
  const p: SendPayload = { ...cur.email };
  if (edits.subject !== undefined) p.subject = one(edits.subject, 200);
  if (edits.body !== undefined) p.body = String(edits.body ?? '').replace(/\r/g, '').trim().slice(0, 10_000);
  if (edits.from !== undefined && cur.via === 'sms') {
    const f = e164(edits.from);
    if (f && f !== p.from) { if (!(p.fromOptions ?? []).includes(f)) return { status: 400, error: `${String(edits.from)} is not one of your Close texting numbers` }; p.from = f; }
  }
  if (edits.from !== undefined && (cur.via === 'gmail' || cur.via === 'close')) {
    const f = one(edits.from, 200);
    if (f && f.toLowerCase() !== String(p.from ?? '').toLowerCase()) {
      const ok = (await fromChoices(db, cfg, cur.via, p)).find((o) => o.toLowerCase() === f.toLowerCase());
      if (!ok) return { status: 400, error: `${f} is not one of this Gmail's "Send mail as" addresses` };
      p.from = ok;
    }
  }
  const noSubject = cur.via === 'slack' || cur.via === 'slack_post' || cur.via === 'sms';
  if (cur.via === 'sms') p.body = p.body.slice(0, 1000);
  if (noSubject ? p.body.length < 2 : (!p.subject || p.body.length < 2)) return { status: 400, error: noSubject ? 'the message is empty' : 'subject and body are needed' };
  const claimed = await db.query(`UPDATE hq_chat_sends SET status='sending', payload=$2, decided_by=$3, decided_at=now() WHERE id=$1 AND status='draft'`, [id, JSON.stringify(p), by.slice(0, 80)]);
  if (!claimed.rowCount) return { status: 409, error: 'this email is already being sent' };
  if (cur.via === 'slack_post') {
    const slack = createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl, fetchImpl: slackFetch, timeoutMs: 15_000 });
    let results: PostResult[];
    try { results = await postToChannels(db, slack, { id, agent: cur.agent, threadId: cur.thread, by }, p.body, p.targets ?? []); } catch (e) {
      await db.query(`UPDATE hq_chat_sends SET status='failed', result=$2 WHERE id=$1`, [id, String((e as Error).message ?? e).slice(0, 300)]);
      return { status: 200, view: await sendView(db, id, cfg) };
    }
    const ok = results.filter((r) => r.ok).length;
    const bad = results.filter((r) => !r.ok).map((r) => `${r.client} (${r.error})`);
    await db.query(`UPDATE hq_chat_sends SET status=$2, result=$3, payload=$4 WHERE id=$1`,
      [id, ok ? 'sent' : 'failed', `posted ${ok} of ${results.length}${bad.length ? `; failed: ${bad.join(', ')}` : ''}`.slice(0, 600), JSON.stringify({ ...p, results })]);
    return { status: 200, view: await sendView(db, id, cfg) };
  }
  try {
    let ref = '';
    if (cur.via === 'close') ref = (await chatClose(cfg).sendEmail({ leadId: p.leadId!, sender: p.from!, to: p.to, subject: p.subject, text: p.body })).id;
    else if (cur.via === 'sms') {
      const c = chatClose(cfg);
      if (!c.sendSms) throw new Error('this Close connection cannot text');
      ref = (await c.sendSms({ leadId: p.leadId!, localPhone: p.from!, remotePhone: p.to, text: p.body })).id;
    }
    else if (cur.via === 'slack') {
      if (!p.channel || !/^[CG][A-Z0-9]{6,}$/.test(p.channel)) throw new Error('no Slack channel on this draft');
      ref = (await createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl, fetchImpl: slackFetch, timeoutMs: 15_000 }).post(p.channel, p.body, p.threadTs)).ts;
    }
    else {
      // The one Gmail send (sendAlexEmail.ts): Alex's signature once, never twice (this draft's key + his sent mail).
      const s = await sendFromAlex(db, cfg, { from: p.from, to: p.to, cc: p.cc, subject: p.subject, body: p.body, replyToThread: p.threadId ? { threadId: p.threadId, inReplyTo: p.inReplyTo } : false, dedupeKey: `chat-send:${id}` });
      if (s.status !== 'sent') {
        await db.query(`UPDATE hq_chat_sends SET status='sent', result=$2 WHERE id=$1`, [id, `not sent again: ${s.status === 'found_in_sent' ? 'already in your Gmail sent mail' : 'already sent'} (${s.messageId})`]);
        return { status: 200, view: await sendView(db, id, cfg) };
      }
      ref = s.messageId;
    }
    await db.query(`UPDATE hq_chat_sends SET status='sent', result=$2 WHERE id=$1`, [id, `sent${ref ? ` (${ref})` : ''}`]);
  } catch (e) {
    // The outcome of a failed call can be unknown: it is never retried by itself; Alex sees why.
    await db.query(`UPDATE hq_chat_sends SET status='failed', result=$2 WHERE id=$1`, [id, String((e as Error).message ?? e).slice(0, 300)]);
  }
  return { status: 200, view: await sendView(db, id, cfg) };
}

export async function cancelDraft(db: Db, id: number, by: string): Promise<boolean> {
  const ok = ((await db.query(`UPDATE hq_chat_sends SET status='cancelled', decided_by=$2, decided_at=now() WHERE id=$1 AND status='draft'`, [id, by.slice(0, 80)])).rowCount ?? 0) > 0;
  if (ok) await cancelPayrollRun(db, id);
  return ok;
}

export const DRAFT_EMAIL_TOOL = {
  name: 'draft_email',
  description: 'Draft an email for Alex to send (it is NOT sent): via "close" (Dulcy\'s Close mailbox, filed on the lead; lead found by the To address or lead_id) or via "gmail" (Alex\'s own Gmail; thread_id / in_reply_to to answer in a thread; cc only here). The draft appears in this chat as a card with the exact From, To, Subject and Body and a Send button; only Alex\'s tap sends it. Use only when Alex asks you to write or send an email.',
  input_schema: {
    type: 'object',
    properties: {
      via: { type: 'string', enum: ['close', 'gmail'] }, to: { type: 'string' }, cc: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string', description: 'Plain text' },
      lead_id: { type: 'string' }, thread_id: { type: 'string' },
      from: { type: 'string', description: 'Gmail only: the sender, one of Alex\'s "Send mail as" addresses (e.g. his alias alex@dulcy.io). Leave out for his Gmail default; he can also switch it on the card.' }, in_reply_to: { type: 'string', description: 'The Message-ID being answered (from gmail_thread)' },
    },
    required: ['via', 'to', 'subject', 'body'], additionalProperties: false,
  },
} as const;
export const DRAFT_TEXT_TOOL = {
  name: 'draft_text',
  description: 'Draft a text message (SMS) for Alex to send from his Close phone number (it is NOT sent). The number must be on the Close lead (a contact\'s phone); the lead is found by the number, or give lead_id. The draft appears in this chat as a card with the exact From, To and text and a Send button; only Alex\'s tap sends it, once, filed on the lead. Use only when Alex asks you to text someone.',
  input_schema: {
    type: 'object',
    properties: { to: { type: 'string', description: 'The phone number, e.g. +1 618-201-4143' }, text: { type: 'string', description: 'Plain text, short (one SMS is 160 characters; at most 1,000)' }, lead_id: { type: 'string' } },
    required: ['to', 'text'], additionalProperties: false,
  },
} as const;
export const DRAFT_SLACK_TOOL = {
  name: 'draft_slack',
  description: 'Redraft the Slack reply to the client in this chat (only a chat where you already suggested one; same channel and thread). It is NOT posted: it shows as a card with Send, and only Alex\'s tap posts it.',
  input_schema: { type: 'object', properties: { text: { type: 'string', description: 'The whole new reply, plain text' } }, required: ['text'], additionalProperties: false },
} as const;
export const SLACK_SEND_GUIDE = '- Slack replies to a client: you never post. When Alex asks to change a reply you suggested in this chat, write the new one with draft_slack; only his tap on Send posts it.';
export const SEND_GUIDE = '- Emails and texts: you never send. When Alex asks you to email someone, write it with draft_email; to text someone, write it with draft_text (from his Close number). Each shows in this chat as a card with Send, and only his tap sends it. Never say you cannot text: draft it. Never say an email or text was sent unless the card says Sent.';
