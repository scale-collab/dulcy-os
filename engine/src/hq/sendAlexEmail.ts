// The ONE way the engine sends an email from Alex's own Gmail (Alex 2026-12-07: "make sure the email thing ... is
// universal. i dont want to run into these again"; "be careful not to double send"). Every Gmail send goes through
// sendFromAlex(): the chat Send card (chatSend.ts), ✅ on the free campaign email card (agents/freeCampaign.ts), the
// onboarding form reminders (agents/onboarding.ts) and the PPC invoice email (agents/ppcBilling.ts). It is only ever
// called on Alex's own tap or ✅; nothing here decides to send by itself.
//   1. Gmail must be connected (else it throws: nothing is sent or marked sent).
//   2. Once per dedupe key (table alex_email_sends): a key already 'sent' is never sent again; a key being sent by
//      another run right now is refused. A failed or stale attempt may be tried again.
//   3. Before sending, Alex's Gmail sent mail to that recipient (last 14 days) is read: a message that contains the same
//      email (its first ~200 characters, whitespace ignored) counts as sent; it is recorded and not sent again.
//   4. A reply in the existing thread when there is one (threadId + In-Reply-To / References + "Re: <thread subject>").
//   5. Alex's signature (gmail.ts ALEX_SIGNATURE) is added once.
import type { Db } from '../db/pool.js';
import { gmailListIds, gmailMailbox, gmailMessage, gmailSendAs, gmailThreadMessages, parseFrom, sendGmail, withSignature, type GCfg, type GmailMsg } from './gmail.js';

/** How far back Alex's sent mail is checked for the same email. */
export const SENT_CHECK_DAYS = 14;
/** A claim older than this ("sending" with no answer) may be tried again; the sent-mail check still runs first. */
const STALE_CLAIM_MIN = 10;
/** Shorter bodies are too generic to recognise in the sent mail ("Thanks!"): only the stored record protects them. */
const MIN_FINGERPRINT = 60;

/** Whitespace-normalised text (and the few HTML entities Gmail's HTML part may carry). Pure. */
export const squash = (t: string) => String(t ?? '').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
/** How an email is recognised in Alex's sent mail: its first ~200 characters, whitespace normalised. Pure. */
export const fingerprint = (body: string) => squash(body).slice(0, 200);
/** True when a sent message's text contains the email (only for a body long enough to be recognised). Pure. */
export const sameEmail = (sentText: string, body: string) => { const f = fingerprint(body); return f.length >= MIN_FINGERPRINT && squash(sentText).includes(f); };
/** "Re: <subject>" (once). Pure. */
export const reSubject = (s: string) => (/^\s*re\s*:/i.test(s) ? s.trim() : `Re: ${String(s ?? '').trim()}`);

export interface AlexEmail {
  to: string; cc?: string; subject: string; body: string;
  /** One of Alex's "Send mail as" addresses; none = the address he used in the thread, else Gmail's default. */
  from?: string;
  /** true = reply in the latest Gmail thread with the recipient when there is one; an object = that exact thread; false/none = a new email. */
  replyToThread?: boolean | { threadId: string; inReplyTo?: string; references?: string };
  /** What this email is (e.g. "free-campaign:12:2"): sent at most once per key. */
  dedupeKey: string;
}
export interface AlexSent {
  /** sent = sent now; already_sent = this key was sent before; found_in_sent = the same email is already in Alex's sent mail. */
  status: 'sent' | 'already_sent' | 'found_in_sent';
  messageId: string; threadId: string; from: string; subject: string; sentAt: string; reply: boolean;
}

/** The latest thread with the recipient and what a reply in it needs (null when none). */
export async function latestThread(db: Db, cfg: GCfg, email: string): Promise<{ threadId: string; subject: string; inReplyTo: string; references: string; fromChoices: string[] } | null> {
  const ids = await gmailListIds(db, cfg, `(from:${email} OR to:${email} OR cc:${email}) -in:drafts -in:chats`, 5);
  const threadId = ids.find((x) => x.threadId)?.threadId;
  if (!threadId) return null;
  const msgs = (await gmailThreadMessages(db, cfg, threadId)).filter((m) => !m.labels.includes('DRAFT'));
  const last = [...msgs].reverse().find((m) => m.messageId);
  if (!last) return null;
  const references = [last.headers.references ?? '', last.messageId].join(' ').replace(/\s+/g, ' ').trim();
  // The addresses Alex used in this thread (his sent From, or where the prospect wrote to), newest first.
  const fromChoices = [...msgs].reverse().flatMap((m: GmailMsg) => (m.labels.includes('SENT') ? [m.fromEmail] : [m.to, m.cc].join(',').split(',').map((x) => parseFrom(x).email))).filter(Boolean);
  return { threadId, subject: last.subject || msgs[0]?.subject || '', inReplyTo: last.messageId, references, fromChoices };
}

/** A message in Alex's sent mail to that recipient (last 14 days) that is this same email, or null. */
export async function findInSent(db: Db, cfg: GCfg, to: string, body: string): Promise<GmailMsg | null> {
  if (fingerprint(body).length < MIN_FINGERPRINT) return null;
  const first = to.split(',')[0].trim();
  const ids = await gmailListIds(db, cfg, `in:sent to:${first} newer_than:${SENT_CHECK_DAYS}d`, 20);
  for (const x of ids) {
    const m = await gmailMessage(db, cfg, x.id);
    if (sameEmail(m.text, body)) return m;
  }
  return null;
}

const row = async (db: Db, key: string) => (await db.query(`SELECT * FROM alex_email_sends WHERE dedupe_key=$1`, [key])).rows[0];
const sentOf = (r: any, status: AlexSent['status']): AlexSent => ({ status, messageId: String(r.message_id ?? ''), threadId: String(r.thread_id ?? ''), from: String(r.from_email ?? ''), subject: String(r.subject ?? ''), sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : '', reply: false });

/** What a dedupe key's record says (null = never tried). For callers that show "sent" before calling again. */
export async function alexSendRecord(db: Db, key: string): Promise<{ status: string; messageId: string; threadId: string; sentAt: string; foundInSent: boolean } | null> {
  const r = await row(db, key);
  return r ? { status: String(r.status), messageId: String(r.message_id ?? ''), threadId: String(r.thread_id ?? ''), sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : '', foundInSent: !!r.found_in_sent } : null;
}

/**
 * Send one email from Alex's Gmail, at most once per dedupeKey. Throws (with a plain reason) when it cannot send;
 * then nothing is marked sent. A throw from Gmail's send itself leaves the key 'failed' (the outcome may be unknown:
 * the next try reads the sent mail first).
 */
export async function sendFromAlex(db: Db, cfg: GCfg, e: AlexEmail): Promise<AlexSent> {
  const key = String(e.dedupeKey ?? '').trim();
  if (!key) throw new Error('an email from Alex needs a dedupe key');
  const to = String(e.to ?? '').trim();
  if (!to) throw new Error('no recipient');
  if (!(await gmailMailbox(db))) throw new Error("Gmail is not connected: Alex connects it once in HQ → Notifications & settings → Connect Gmail. Nothing was sent.");
  // 2. Claim the key (one run at a time; never after 'sent').
  const claim = await db.query(`INSERT INTO alex_email_sends (dedupe_key, to_email, subject, status) VALUES ($1,$2,$3,'sending')
    ON CONFLICT (dedupe_key) DO UPDATE SET status='sending', claimed_at=now(), error='', to_email=EXCLUDED.to_email, subject=EXCLUDED.subject
    WHERE alex_email_sends.status='failed' OR (alex_email_sends.status='sending' AND alex_email_sends.claimed_at < now() - interval '${STALE_CLAIM_MIN} minutes')
    RETURNING dedupe_key`, [key, to.slice(0, 400), String(e.subject ?? '').slice(0, 300)]);
  if (!claim.rowCount) {
    const r = await row(db, key);
    if (r?.status === 'sent') return sentOf(r, 'already_sent');
    throw new Error('this email is already being sent');
  }
  const fail = async (err: unknown) => { await db.query(`UPDATE alex_email_sends SET status='failed', error=$2 WHERE dedupe_key=$1 AND status='sending'`, [key, String((err as Error)?.message ?? err).slice(0, 300)]); };
  const done = async (s: { messageId: string; threadId: string; from: string; subject: string; found: boolean }) => {
    const r = (await db.query(`UPDATE alex_email_sends SET status='sent', message_id=$2, thread_id=$3, from_email=$4, subject=$5, found_in_sent=$6, sent_at=now(), error='' WHERE dedupe_key=$1 RETURNING sent_at`,
      [key, s.messageId, s.threadId, s.from, s.subject.slice(0, 300), s.found])).rows[0];
    return new Date(r?.sent_at ?? Date.now()).toISOString();
  };
  // 3. Already in Alex's sent mail? (a send whose answer was lost, or Alex sent it by hand)
  let thread: Awaited<ReturnType<typeof latestThread>> = null;
  try {
    const found = await findInSent(db, cfg, to, e.body);
    if (found) {
      const sentAt = await done({ messageId: found.id, threadId: found.threadId, from: found.fromEmail, subject: found.subject, found: true });
      return { status: 'found_in_sent', messageId: found.id, threadId: found.threadId, from: found.fromEmail, subject: found.subject, sentAt, reply: false };
    }
    // 4. The thread to answer in.
    if (e.replyToThread === true) thread = await latestThread(db, cfg, to.split(',')[0].trim());
  } catch (err) { await fail(err); throw err; }
  const given = typeof e.replyToThread === 'object' && e.replyToThread?.threadId ? e.replyToThread : null;
  let from = e.from;
  if (!from && thread?.fromChoices.length) {
    try { const mine = (await gmailSendAs(db, cfg)).map((x) => x.email); from = thread.fromChoices.find((x) => mine.includes(x)); } catch { from = undefined; }
  }
  const subject = thread ? reSubject(thread.subject || e.subject) : e.subject;
  try {
    const r = await sendGmail(db, cfg, {
      from, to, cc: e.cc, subject, body: withSignature(e.body),
      ...(thread ? { threadId: thread.threadId, inReplyTo: thread.inReplyTo, references: thread.references } : given ? { threadId: given.threadId, inReplyTo: given.inReplyTo, references: given.references } : {}),
    });
    const fromEmail = parseFrom(r.from).email || r.from;
    const sentAt = await done({ messageId: r.id, threadId: r.threadId, from: fromEmail, subject, found: false });
    return { status: 'sent', messageId: r.id, threadId: r.threadId, from: fromEmail, subject, sentAt, reply: !!(thread || given) };
  } catch (err) { await fail(err); throw err; }
}
