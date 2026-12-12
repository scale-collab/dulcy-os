// Cole watches Alex's Gmail (Alex 2026-11-30): "this big email just came and he should instantly pick up on it and say
// like, hey, they just said this. I drafted the email response for you answering their questions. Do you want to change
// anything?" And: "IMPORTANT things only, never noise."
//
// Every COLE_GMAIL_EVERY_MIN minutes (default 2; the agent watch ticks every minute):
//   1. Read new inbox mail since the stored cursor (hq_watch_state "cole-gmail": the last look, ms; Gmail search
//      `in:inbox after:<cursor - 15 min>`, the overlap catches late-indexed mail). Each message id is claimed once
//      (hq_push_seen "gmailin:<id>"), so nothing repeats after a restart. The first look only records what is there.
//   1b. Switch-over (2026-11-30): the first run of each deploy also looks back 12 hours and surfaces the sales emails
//      Alex has not replied to (same rules and threshold below), once each ("gmailcatch:<id>"), at most 8.
//   2. Rules first (free): not in the inbox, our own sends, Gmail's Promotions / Social / Updates / Forums, newsletters
//      and lists (List-Unsubscribe, List-Id, Precedence bulk), automated mail (Auto-Submitted, noreply@, notifications@),
//      receipts, password and sign-in mail, out-of-office → skipped. Calendar invites always go on.
//   3. A cheap classifier sorts the rest (watches.ts GMAIL_CATEGORIES) and the importance rule decides (gmailImportance):
//      only a prospect's question, a proposal or contract reply, a meeting invite or change, or a client's request that
//      needs Alex; never FYIs or thanks; never while Alex wrote in that thread in the last 30 minutes.
//   4. For an important one: the facts (the Gmail thread, past emails with that person, the Close lead and deal, the
//      knowledge base) → Cole's (Atlas's, for a client) message in chat: who and what in 2–4 bullets, what they need,
//      what fact is missing, meeting time and prep for an invite, and a DRAFT reply as a Send card in the same Gmail
//      thread. Never invented results, prices or promises. Only Alex's tap sends (chatSend.ts).
// Bounded: at most 8 new emails a run, 300 classified and 40 drafts a day.
// Urgent call (Alex 2026-12-11): the same classifier call also says whether the email is a SERIOUS client-negative one
// (upset, a billing dispute, or wants to leave / cancel / pause). Only when the sender is a CLIENT does Atlas call Alex
// (urgentQueue.clientNegativeItem, once per email): the sender is matched the way the client portal links people
// (portalAutoLink.identifyClient: the person's email in Portal Users, Onboarding or Billing Email first, else the
// company website domain of exactly ONE active client; free mail never matches by domain, Dulcy's own domains never
// count, two clients or an inactive one never match). Not while Alex replied in that thread in the last 30 minutes.
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { agentMessageSafe } from './agentMessages.js';
import { gmailListIds, gmailMailbox, gmailMessage, gmailSendAs, gmailThreadMessages, parseFrom, type GmailMsg } from './gmail.js';
import { GMAIL_CATEGORIES, claimItem, getWatchState, gmailImportance, markSeen, midConversation, setWatchState, type GmailCategory } from './watches.js';
import { CLIENT_NEGATIVE_KINDS, clientNegativeItem, ownWords, queueUrgent, seriousNegative, type ClientNegativeKind } from './urgentQueue.js';
import { redactText } from './chatEngine.js';
import { pushText } from './push.js';
import { readKnowledge } from '../agents/knowledge.js';
import { alexVoice } from '../agents/alexVoice.js';

export const GMAIL_WATCH = { overlapMs: 15 * 60_000, listMax: 50, perRun: 8, classifyPerDay: 300, draftsPerDay: 40, firstLookDays: 2 } as const;
export const WATCH_NAME = 'cole-gmail';

// ---------- rules (pure) ----------
const PUBLIC_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com']);
const ROBOT_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|noreply[-.\w]*|notifications?|notify|mailer-daemon|postmaster|bounces?|alerts?|newsletters?|digest|billing|receipts?|invoices?|automated|system|auto|calendar-notification)$/i;
const CAL_SENDERS = /(@|\.)(calendly\.com|google\.com|zoom\.us|cal\.com|savvycal\.com|outlook\.com|microsoft\.com)$/i;
const CAL_SUBJECT = /^(updated invitation|invitation|new event|rescheduled|event rescheduled|canceled event|cancelled event|canceled|cancelled|updated event|meeting (request|updated|cancelled|canceled))\b/i;
const CAL_ANSWER = /^(accepted|declined|tentatively accepted|tentative)\s*:/i;
const AUTO_SUBJECT = /\b(receipt|invoice #|your (order|receipt|invoice|statement)|order confirm|payment (received|confirmation|failed|reminder)|password|verify your|verification code|security alert|new sign-?in|login code|one-time (code|passcode)|newsletter|webinar|out of (the )?office|automatic reply|auto-?reply|delivery status notification|undeliverable|mail delivery failed|unsubscribe)\b/i;
const CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

export type PreKind = 'person' | 'meeting';
/** The free rules before the classifier: skip (and why), or a person's mail / a meeting invite. Pure. */
export function gmailPreFilter(m: GmailMsg, me: string): { skip: string } | { kind: PreKind } {
  const labels = m.labels;
  if (['SENT', 'DRAFT', 'SPAM', 'TRASH', 'CHAT'].some((l) => labels.includes(l)) || !labels.includes('INBOX')) return { skip: 'not inbox mail' };
  const from = m.fromEmail;
  if (!from) return { skip: 'no sender' };
  const myDomain = me.split('@')[1] ?? '';
  if (from === me) return { skip: 'our own send' };
  if (myDomain && !PUBLIC_MAIL.has(myDomain) && from.endsWith(`@${myDomain}`)) return { skip: 'from our own team' };
  const subject = m.subject.trim();
  if (CAL_ANSWER.test(subject)) return { skip: 'a calendar answer (accepted / declined)' };
  const isMeeting = !!m.calendar || (CAL_SUBJECT.test(subject) && (CAL_SENDERS.test(from) || /calendar/i.test(m.text.slice(0, 3000))));
  if (isMeeting) return { kind: 'meeting' };
  const h = m.headers;
  if (labels.some((l) => CATEGORIES.includes(l))) return { skip: `Gmail sorted it as ${labels.find((l) => CATEGORIES.includes(l))!.replace('CATEGORY_', '').toLowerCase()}` };
  if (h['list-unsubscribe'] || h['list-id'] || /^(bulk|list|junk)$/i.test((h.precedence ?? '').trim())) return { skip: 'a newsletter or mailing list' };
  if ((h['auto-submitted'] && !/^no$/i.test(h['auto-submitted'].trim())) || h['x-autoreply'] || h['x-autorespond'] || /^auto_reply$/i.test((h.precedence ?? '').trim())) return { skip: 'automated mail' };
  if (ROBOT_LOCAL.test(from.split('@')[0])) return { skip: 'a no-reply / notification sender' };
  if (AUTO_SUBJECT.test(subject)) return { skip: 'a receipt, notification or auto-reply' };
  return { kind: 'person' };
}

// ---------- meeting invites (pure) ----------
/** The local wall time in a time zone → UTC ms. Pure. */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess));
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asIf = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'));
    return guess - (asIf - guess);
  } catch { return guess; }
}
/** An invite's title, start (UTC ms) and whether it was cancelled, from its ICS text. Pure. */
export function icsEvent(ics: string): { title: string; startMs: number | null; cancelled: boolean } {
  const t = String(ics ?? '').replace(/\r?\n[ \t]/g, '');
  const title = (/^SUMMARY[^:\n]*:(.*)$/m.exec(t)?.[1] ?? '').replace(/\\,/g, ',').replace(/\\n/g, ' ').trim();
  const cancelled = /^METHOD:CANCEL/m.test(t) || /^STATUS:CANCELLED/m.test(t);
  const m = /^DTSTART(;[^:\n]*)?:(\d{8})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/m.exec(t);
  if (!m) return { title, startMs: null, cancelled };
  const [y, mo, d] = [Number(m[2].slice(0, 4)), Number(m[2].slice(4, 6)), Number(m[2].slice(6, 8))];
  if (!m[3]) return { title, startMs: Date.UTC(y, mo - 1, d, 12), cancelled };
  const [h, mi] = [Number(m[3]), Number(m[4])];
  if (m[6] === 'Z') return { title, startMs: Date.UTC(y, mo - 1, d, h, mi), cancelled };
  const tz = /TZID=([^;:]+)/.exec(m[1] ?? '')?.[1]?.replace(/^"|"$/g, '') ?? 'UTC';
  return { title, startMs: zonedToUtc(y, mo, d, h, mi, tz), cancelled };
}
/** "tomorrow 11:00 AM CST" / "Wed Dec 2, 11:00 AM EST" in Alex's time zone. Pure. */
export function whenLabel(ms: number, tz: string, now: number): string {
  const day = (x: number) => new Date(x).toLocaleDateString('en-CA', { timeZone: tz });
  const time = new Date(ms).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const d = day(ms);
  const word = d === day(now) ? 'today' : d === day(now + 86_400_000) ? 'tomorrow' : new Date(ms).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
  return `${word} ${time}`;
}

// ---------- the model (classify, then draft) ----------
export interface ClassifyIn { from: string; subject: string; text: string; kind: PreKind; hasThreadHistory: boolean }
export interface ClassifyOut {
  category: GmailCategory; needsAlex: boolean; why: string;
  /** Serious client-negative (2026-12-11): none | upset | billing_dispute | leaving, and their words in a few words. */
  negative?: ClientNegativeKind; negativeSaid?: string;
}
export interface DraftIn { from: string; fromName: string; to: string; subject: string; text: string; meeting: string; facts: string; kind: PreKind }
export interface DraftOut { who: string; said: string[]; needs: string; missing: string[]; reply: string; prep: string[]; meetingTitle: string }
export interface GmailBrain { classify(x: ClassifyIn): Promise<ClassifyOut>; draft(x: DraftIn): Promise<DraftOut> }

const ClassifySchema = z.object({ category: z.enum(GMAIL_CATEGORIES), needs_alex: z.boolean(), why: z.string(), client_negative: z.enum(CLIENT_NEGATIVE_KINDS), negative_said: z.string() });
const DraftSchema = z.object({ who: z.string(), said: z.array(z.string()), needs: z.string(), missing: z.array(z.string()), reply: z.string(), prep: z.array(z.string()), meeting_title: z.string() });
const CLASSIFY = `You sort one email that arrived in the inbox of Alex, who runs Dulcy (an agency that books sales meetings for B2B service businesses with cold email). Pick ONE category:
- prospect_question: a prospect (someone who might buy Dulcy) asks something or wants to move forward.
- proposal_reply: a reply about a proposal or pricing Alex sent.
- contract_reply: about a contract or agreement (questions, changes, signed, not signed).
- meeting: a meeting invite, reschedule, cancel or a request to meet.
- client_request: an existing Dulcy client asks for something or raises a problem.
- fyi: information only, nothing to answer.
- thanks: thanks, ok, acknowledgement only.
- not_sales: anything else (vendors pitching Alex, personal mail, notifications, recruiting, spam).
needs_alex: true only if Alex should answer or act. Be strict: when in doubt it is not important.
client_negative (ONE), strict, for a client's email: is it a SERIOUS negative message?
- billing_dispute: they dispute or question what they were billed or charged (e.g. "you billed me for 5 booked calls, 2 didn't show, can you relook?").
- leaving: they want to (or threaten to) leave, cancel, pause, stop or not renew.
- upset: they are clearly upset or unhappy with Dulcy or the results.
- none: everything else, including routine notes ("today's call no-showed"), scheduling, normal questions and requests, and anyone who is not a client.
negative_said: when not none, what they said in a few words (e.g. "2 of 5 billed calls didn't show"); else empty.`;
const DRAFT = `You are Cole, Dulcy's sales closer (Closers.io method), writing for Alex (Dulcy's owner). An important email just came in.
Return:
- who: name, role and company if known ("Jane Doe, CEO at BigPxl").
- said: 2 to 4 short bullets of what they said, in plain words.
- needs: one line, what they need from Alex.
- missing: facts the reply needs that are NOT in the facts given (e.g. a price for 2 seats). Empty if none.
- reply: the email reply Alex could send in this thread, in his voice: warm, plain, direct, under 120 words, answer their questions, then one clear next step. Use ONLY the facts given: never invent results, numbers, prices, guarantees, dates or promises. If a needed fact is missing, write that Alex will confirm it. No subject line, no signature block beyond "Alex". For a calendar invite that needs no answer, reply "".
- prep: for a meeting, 2 to 5 prep bullets from the facts (who they are, the deal, open questions). Else [].
- meeting_title: for a meeting, a short title ("BigPxl follow-up"). Else "".`;

/** Cole's draft instructions with Alex's voice (Talk like Alex, 2026-11-30): the draft must sound like Alex. */
export const gmailDraftSystem = (knowledgeDir: string) => `${DRAFT}\n\n${alexVoice(knowledgeDir)}`;

/** The default brain: sorting on the watch model (WATCH_MODEL, Haiku), drafts on the everyday model (LIGHT_MODEL, Sonnet). Null without ANTHROPIC_API_KEY. */
export function defaultGmailBrain(cfg: Config): GmailBrain | null {
  if (!cfg.anthropicApiKey) return null;
  const claude = async (model = cfg.watchModel, job = 'Gmail sorting') => (await import('../providers/claude.js')).createClaude({ tag: { agent: 'Cole', job }, apiKey: cfg.anthropicApiKey, model, baseURL: cfg.anthropicBaseUrl });
  return {
    async classify(x) {
      const r = await (await claude()).structured(ClassifySchema, [CLASSIFY], '', `Kind (from rules): ${x.kind}\nFrom: ${x.from}\nSubject: ${x.subject}\nEarlier messages in this thread: ${x.hasThreadHistory ? 'yes' : 'no'}\n\n${x.text.slice(0, 2500)}`, 'low');
      return { category: r.category, needsAlex: !!r.needs_alex, why: String(r.why ?? '').slice(0, 200), negative: r.client_negative, negativeSaid: String(r.negative_said ?? '').trim().slice(0, 200) };
    },
    async draft(x) {
      const r = await (await claude(cfg.lightModel, 'Gmail reply drafts')).structured(DraftSchema, [gmailDraftSystem(cfg.knowledgeDir)], `Now: ${new Date().toLocaleString('en-US', { timeZone: cfg.alexTimeZone })} (${cfg.alexTimeZone}).`,
        `FACTS (the only facts you may use):\n${x.facts}\n\nTHE EMAIL\nFrom: ${x.from}\nTo: ${x.to}\nSubject: ${x.subject}\n${x.meeting ? `Calendar invite: ${x.meeting}\n` : ''}\n${x.text.slice(0, 6000)}`, 'medium');
      return { who: r.who, said: r.said.slice(0, 4), needs: r.needs, missing: r.missing.slice(0, 5), reply: r.reply.trim().slice(0, 4000), prep: r.prep.slice(0, 5), meetingTitle: r.meeting_title };
    },
  };
}

// ---------- reading ----------
export interface GmailReader {
  mailbox(): Promise<string | null>;
  list(q: string, max: number): Promise<{ id: string; threadId: string }[]>;
  message(id: string): Promise<GmailMsg>;
  thread(threadId: string): Promise<GmailMsg[]>;
  /** Gmail's "Send mail as" addresses (e.g. scale@ and its alias alex@), for the draft card's From picker. */
  sendAs?(): Promise<string[]>;
}
export const defaultGmailReader = (db: Db, cfg: Config): GmailReader => ({
  mailbox: () => gmailMailbox(db),
  list: (q, max) => gmailListIds(db, cfg, q, max),
  message: (id) => gmailMessage(db, cfg, id),
  thread: (t) => gmailThreadMessages(db, cfg, t),
  sendAs: async () => (await gmailSendAs(db, cfg)).map((x) => x.email),
});
/** The Close lead and deals of an email address, as short facts ('' when none / no Close). */
export type CloseFacts = (email: string) => Promise<string>;
export function defaultCloseFacts(cfg: Config): CloseFacts | null {
  if (!cfg.closeApiKey) return null;
  return async (email) => {
    const { createCloseClient } = await import('../providers/close.js');
    const close = createCloseClient(cfg.closeApiKey);
    if (!close) return '';
    const leads = await close.leadsByEmail(email);
    if (leads.length !== 1) return leads.length ? `Close: ${leads.length} leads have this email (not guessed).` : 'Close: no lead with this email.';
    const d = await close.leadDetail(leads[0].id);
    if (!d) return '';
    const opps = d.opportunities.map((o) => `${o.status || o.statusType}${o.value ? ` $${Math.round(o.value).toLocaleString('en-US')}${o.valuePeriod === 'monthly' ? '/month' : o.valuePeriod === 'annual' ? '/year' : ''}` : ''}${o.note ? ` (note: ${redactText(o.note, 200)})` : ''}`);
    const acts = await close.activities(d.id, 6).catch(() => []);
    return [`Close lead: ${d.name}${d.contacts[0]?.title ? `; contact ${d.contacts[0].name}, ${d.contacts[0].title}` : ''}.`, opps.length ? `Deals: ${opps.join('; ')}.` : 'No deal in Close yet.',
      ...acts.slice(0, 6).map((a) => `- ${a.at.slice(0, 10)} ${a.type}${a.direction ? ` ${a.direction}` : ''}: ${redactText(`${a.subject ? `${a.subject}: ` : ''}${a.text}`.replace(/\s+/g, ' '), 300)}`)].join('\n');
  };
}

/** Is this sender a contact of an active client? {id: the client's Workspace IDs record, name} or null. */
export type ClientOf = (email: string) => Promise<{ id: string; name: string } | null>;
/** The client portal's own matching (portalAutoLink.identifyClient), Dulcy's own domains left out. Null without Airtable. */
export function defaultClientOf(at: Pick<HqAirtable, 'list'> | undefined): ClientOf | null {
  if (!at) return null;
  return async (email) => {
    const { identifyClient, emailDomainOf, STAFF_DOMAINS } = await import('./portalAutoLink.js');
    if (STAFF_DOMAINS.has(emailDomainOf(email))) return null;
    const r = await identifyClient(at, email);
    return r.client;
  };
}

export interface GmailWatchDeps {
  reader?: GmailReader | null; brain?: GmailBrain | null; closeFacts?: CloseFacts | null;
  /** Client contacts for the urgent client-negative call (defaults from `at`). */
  clientOf?: ClientOf | null; at?: Pick<HqAirtable, 'list'>;
}
export interface GmailWatchResult { first: boolean; listed: number; fresh: number; skipped: number; quiet: number; messages: number; drafts: number; reasons: string[]; /** The switch-over look: emails checked, and messages posted from it. */ catchUpChecked: number; caughtUp: number; /** Atlas's urgent client-negative calls queued. */ urgent?: number }

const msgDay = (now: Date) => new Date(now.getTime() - 86_400_000);
const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);

/** The facts the draft may use: the thread, past emails with them, the Close lead, the knowledge base. */
async function gatherFacts(cfg: Config, reader: GmailReader, closeFacts: CloseFacts | null, m: GmailMsg, thread: GmailMsg[]): Promise<{ text: string; sources: string[] }> {
  const sources: string[] = ['the email'];
  const parts: string[] = [];
  const earlier = thread.filter((x) => x.id !== m.id).slice(-6);
  if (earlier.length) {
    sources.push(`${earlier.length} earlier message${earlier.length === 1 ? '' : 's'} in the thread`);
    parts.push(`EARLIER IN THIS THREAD:\n${earlier.map((x) => `- ${x.date || new Date(x.internalMs).toISOString()} from ${x.from}: ${redactText(ownWords(x.text).replace(/\s+/g, ' '), 1200)}`).join('\n')}`);
  }
  try {
    const past = (await reader.list(`(from:${m.fromEmail} OR to:${m.fromEmail}) -in:chats`, 8)).filter((x) => x.threadId !== m.threadId).slice(0, 4);
    const msgs: GmailMsg[] = [];
    for (const p of past) msgs.push(await reader.message(p.id));
    if (msgs.length) {
      sources.push(`${msgs.length} past email${msgs.length === 1 ? '' : 's'} with them`);
      parts.push(`PAST EMAILS WITH THEM (other threads, e.g. a proposal):\n${msgs.map((x) => `- ${x.date} "${x.subject}" from ${x.from}: ${redactText(ownWords(x.text).replace(/\s+/g, ' '), 700)}`).join('\n')}`);
    }
  } catch { /* the draft goes on without them */ }
  if (closeFacts) {
    try { const c = await closeFacts(m.fromEmail); if (c) { parts.push(c); if (/^Close lead:/.test(c)) sources.push('their Close lead'); } } catch { /* without Close */ }
  }
  const kb = [readKnowledge(cfg.knowledgeDir, 'company/business-context.md').slice(0, 3000), readKnowledge(cfg.knowledgeDir, 'clients/dulcy.md').split(/\n## 5\./)[0].slice(0, 9000)].filter(Boolean).join('\n\n');
  if (kb) { parts.push(`DULCY KNOWLEDGE BASE (what Dulcy does and may say):\n${kb}`); sources.push('the knowledge base'); }
  return { text: parts.join('\n\n') || '(no other facts)', sources };
}
/** The chat message for one important email. catchUp: it came in before the switch-over (a deploy). Pure. */
export function gmailWatchMessage(x: { m: GmailMsg; d: DraftOut; meeting: { label: string; cancelled: boolean } | null; sources: string[]; hasDraft: boolean; draftNote: string; catchUp?: boolean }): string {
  const name = x.m.fromName || x.m.fromEmail;
  const lines = [
    x.catchUp ? `Catch-up: this came in ${x.m.internalMs ? `at ${new Date(x.m.internalMs).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET ` : ''}before I was switched on, and you haven't replied yet.` : '',
    `**${name}** (${x.m.fromEmail}) emailed you: "${short(x.m.subject || '(no subject)', 120)}"${x.d.who && x.d.who !== name ? `\n${x.d.who}` : ''}`,
    x.d.said.filter(Boolean).map((s) => `- ${s}`).join('\n'),
    x.d.needs ? `**What they need:** ${x.d.needs}` : '',
    x.meeting ? `**Meeting:** ${x.d.meetingTitle || x.m.subject.replace(CAL_SUBJECT, '').replace(/^[:\s]+/, '')} ${x.meeting.cancelled ? `(cancelled; was ${x.meeting.label})` : x.meeting.label}` : '',
    x.meeting && x.d.prep.length ? `Prep:\n${x.d.prep.map((p) => `- ${p}`).join('\n')}` : '',
    x.d.missing.length ? `**Missing facts:** ${x.d.missing.join('; ')}. The draft says you'll confirm ${x.d.missing.length === 1 ? 'it' : 'them'}.` : '',
    x.hasDraft ? 'My draft reply is in the card below, in the same Gmail thread. Nothing is sent until you tap Send. Tell me what to change ("make it shorter") and I\'ll redraft.' : x.draftNote,
    x.sources.length ? `What I read: ${x.sources.join(', ')}.` : '',
  ];
  return lines.filter(Boolean).join('\n\n');
}

/**
 * The switch-over (Alex 2026-11-30: two client emails came in at 4:19 pm and 5:29 pm ET, before the deploy, so the first
 * look only recorded them): the first run of each deploy (ENGINE_COMMIT; without it, each start of the engine) also
 * looks back CATCH_UP_HOURS and surfaces the sales emails Alex has NOT replied to (no reply from him later in the
 * thread; only the newest unanswered email per thread). Deduped: each email is claimed once ever ("gmailcatch:<id>"),
 * one already messaged is skipped, and it goes through the same rules, classifier and importance threshold.
 */
export const CATCH_UP = { hours: 12, perRun: 8 } as const;
export const CATCH_UP_STATE = 'cole-gmail-catchup';
const BOOT_MS = Date.now();
/** What one deploy is: the commit it runs, else this process's start. Pure. */
export const deployMark = (cfg: Pick<Config, 'engineCommit'>, bootMs = BOOT_MS) => cfg.engineCommit || `boot:${bootMs}`;

interface Handle { reader: GmailReader; me: string; brain: GmailBrain | null; closeFacts: CloseFacts | null; clientOf: ClientOf | null; out: GmailWatchResult; today: number; classified: { n: number }; catchUp?: boolean }
/** One email through the rules, the classifier, the importance threshold, the facts and the draft; posts the message. */
async function handleEmail(db: Db, cfg: Config, h: Handle, m: GmailMsg, thread: GmailMsg[] | null, now: Date): Promise<void> {
  const { out, me, brain } = h;
  const pre = gmailPreFilter(m, me);
  if ('skip' in pre) { out.skipped++; out.reasons.push(`${m.subject.slice(0, 40)}: ${pre.skip}`); return; }
  thread ??= m.threadId ? await h.reader.thread(m.threadId).catch(() => [m]) : [m];
  const lastAlexAt = Math.max(0, ...thread.filter((t) => t.fromEmail === me || t.labels.includes('SENT')).map((t) => t.internalMs));
  let cls: ClassifyOut;
  if (!brain) cls = { category: pre.kind === 'meeting' ? 'meeting' : 'prospect_question', needsAlex: true, why: 'not sorted: the model is off' };
  else if (h.classified.n >= GMAIL_WATCH.perRun || (await classifiedToday(db, now)) >= GMAIL_WATCH.classifyPerDay) { out.reasons.push(`${m.subject.slice(0, 40)}: classify limit`); return; }
  else {
    try { cls = await brain.classify({ from: m.from, subject: m.subject, text: redactText(ownWords(m.text), 3000), kind: pre.kind, hasThreadHistory: thread.length > 1 }); h.classified.n++; await countClassified(db, now); }
    catch { out.reasons.push(`${m.subject.slice(0, 40)}: the classifier failed`); return; }
  }
  const imp = gmailImportance({ category: cls.category, needsAlex: cls.needsAlex, lastAlexAt: lastAlexAt || null, now: now.getTime() });
  // A serious client-negative email from a CLIENT: Atlas's message and urgent call, whatever the importance rule says.
  const neg = brain ? seriousNegative(cls.negative ?? 'none', m.text) : 'none';
  let client: { id: string; name: string } | null = null;
  if (neg !== 'none' && h.clientOf && !midConversation(lastAlexAt || null, now.getTime())) {
    try { client = await h.clientOf(m.fromEmail); } catch { out.reasons.push(`${m.subject.slice(0, 40)}: client check failed`); }
  }
  if (!imp.post && !client) { out.quiet++; out.reasons.push(`${m.subject.slice(0, 40)}: ${imp.why}`); return; }
  const ev = pre.kind === 'meeting' && m.calendar ? icsEvent(m.calendar) : null;
  const meeting = pre.kind === 'meeting' || cls.category === 'meeting' ? { label: ev?.startMs ? whenLabel(ev.startMs, cfg.alexTimeZone, now.getTime()) : 'time not in the invite', cancelled: !!ev?.cancelled } : null;
  const facts = await gatherFacts(cfg, h.reader, h.closeFacts, m, thread);
  let d: DraftOut = { who: '', said: [short(ownWords(m.text).replace(/\s+/g, ' ').trim(), 300)], needs: '', missing: [], reply: '', prep: [], meetingTitle: ev?.title ?? '' };
  let draftNote = '';
  if (!brain) draftNote = 'No draft: the chat model is off on the server (ANTHROPIC_API_KEY).';
  else if (h.today + out.drafts >= GMAIL_WATCH.draftsPerDay) draftNote = 'No draft this time (today\'s drafts limit); ask me here and I\'ll write one.';
  else {
    try { d = await brain.draft({ from: m.from, fromName: m.fromName, to: m.to, subject: m.subject, text: redactText(ownWords(m.text), 6000), meeting: ev ? `${ev.title} at ${meeting?.label}${ev.cancelled ? ' (cancelled)' : ''}` : '', facts: facts.text, kind: pre.kind }); out.drafts++; }
    catch { draftNote = 'No draft: the model did not answer; ask me here and I\'ll write one.'; }
  }
  if (!d.reply && !draftNote) draftNote = meeting ? 'No reply needed for the invite; tell me if you want one.' : 'No draft: tell me what to say and I\'ll write it.';
  const subject = /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject || ''}`.trim();
  const agent = cls.category === 'client_request' || client ? 'Atlas' : 'Cole';
  const name = m.fromName || m.fromEmail;
  // The From picker on the card, same as a draft made in chat (Alex 2026-12-04: "why not Cole?"): every "Send mail as"
  // address, the watched mailbox first (the default stays the address the email came to).
  let fromOptions: string[] = [me];
  if (d.reply && h.reader.sendAs) { try { fromOptions = [...new Set([me, ...(await h.reader.sendAs())])]; } catch { /* the mailbox alone */ } }
  const posted = await agentMessageSafe(db, agent, gmailWatchMessage({ m, d, meeting, sources: facts.sources, hasDraft: !!d.reply, draftNote, catchUp: h.catchUp }), {
    kind: 'needs_you', push: 'client', link: 'sales', dedupeKey: `gmail-in:${m.id}`,
    ...(d.reply ? { send: { channel: 'gmail' as const, payload: { to: m.headers['reply-to'] ? parseFrom(m.headers['reply-to']).email || m.fromEmail : m.fromEmail, subject: subject.slice(0, 200), body: d.reply, from: me, fromOptions, threadId: m.threadId, ...(m.messageId ? { inReplyTo: m.messageId } : {}) } } } : {}),
  }, now);
  if (posted.length) { out.messages++; if (h.catchUp) out.caughtUp++; }
  if (client && neg !== 'none') {
    const id = await queueUrgent(db, cfg, clientNegativeItem({
      source: 'email', id: m.id, client: client.name, kind: neg, said: cls.negativeSaid || d.said[0] || m.subject,
      link: posted[0] ? `chat/Atlas/${posted[0].threadId}` : `clients/${client.id}`, ref: `gmail-in:${m.id}`,
    }), now);
    if (id) { out.urgent = (out.urgent ?? 0) + 1; out.reasons.push(`${m.subject.slice(0, 40)}: urgent call (${neg}, ${client.name})`); }
  }
}

/** The switch-over look: unanswered sales emails of the last 12 hours, once per deploy. */
async function catchUp(db: Db, cfg: Config, h: Handle, now: Date): Promise<void> {
  const mark = deployMark(cfg);
  const st = await getWatchState(db, CATCH_UP_STATE);
  if (st?.cursor === mark) return;
  const since = now.getTime() - CATCH_UP.hours * 3_600_000;
  const ids = await h.reader.list(`in:inbox after:${Math.floor(since / 1000)} -category:promotions -category:social -category:forums`, GMAIL_WATCH.listMax);
  // Already messaged (by the normal watch or an earlier catch-up) = not again.
  const told = new Set((await db.query(`SELECT dedupe_key FROM hq_chat_messages WHERE dedupe_key LIKE ANY($1)`, [ids.map((x) => `gmail-in:${x.id}:%`)])).rows.map((r) => String(r.dedupe_key).split(':')[1]));
  const byThread = new Map<string, GmailMsg>();
  const threads = new Map<string, GmailMsg[]>();
  for (const x of ids) {
    let m: GmailMsg;
    try { m = await h.reader.message(x.id); } catch { continue; }
    if (!m.internalMs || m.internalMs < since || !m.labels.includes('INBOX') || m.fromEmail === h.me) continue;
    // Newsletters, receipts, our own team…: never a catch-up (and they do not use up the bound).
    if ('skip' in gmailPreFilter(m, h.me)) continue;
    const key = m.threadId || m.id;
    const thread = threads.get(key) ?? (m.threadId ? await h.reader.thread(m.threadId).catch(() => [m]) : [m]);
    threads.set(key, thread);
    // Alex has replied after it (in Gmail): answered, not a catch-up.
    if (thread.some((t) => (t.fromEmail === h.me || t.labels.includes('SENT')) && t.internalMs > m.internalMs)) continue;
    const prev = byThread.get(key);
    if (!prev || m.internalMs > prev.internalMs) byThread.set(key, m);
  }
  // Only the newest unanswered email of each thread, and not one already messaged.
  const want = [...byThread.values()].filter((m) => !told.has(m.id)).sort((a, b) => a.internalMs - b.internalMs);
  let done = 0;
  const hc: Handle = { ...h, catchUp: true, classified: { n: 0 } };
  for (const m of want) {
    if (done >= CATCH_UP.perRun) break;
    if (!(await claimItem(db, `gmailcatch:${m.id}`, now))) continue;
    await markSeen(db, [`gmailin:${m.id}`], now);
    done++;
    h.out.catchUpChecked++;
    try { await handleEmail(db, cfg, hc, m, threads.get(m.threadId || m.id) ?? null, now); }
    catch (e) { h.out.reasons.push(`${m.subject.slice(0, 40)}: catch-up failed (${String((e as Error).message ?? e).slice(0, 80)})`); }
  }
  await setWatchState(db, CATCH_UP_STATE, { cursor: mark }, now);
}

/** One look at Alex's Gmail. Never sends anything; never throws for one bad email. */
export async function gmailWatch(db: Db, cfg: Config, deps: GmailWatchDeps = {}, now = new Date()): Promise<GmailWatchResult> {
  const out: GmailWatchResult = { first: false, listed: 0, fresh: 0, skipped: 0, quiet: 0, messages: 0, drafts: 0, caughtUp: 0, catchUpChecked: 0, reasons: [] };
  const reader = deps.reader !== undefined ? deps.reader : defaultGmailReader(db, cfg);
  if (!reader) return out;
  const me = await reader.mailbox();
  if (!me) return out;
  const state = await getWatchState(db, WATCH_NAME);
  const cursorMs = Number(state?.cursor) || 0;
  const brain = deps.brain !== undefined ? deps.brain : defaultGmailBrain(cfg);
  const closeFacts = deps.closeFacts !== undefined ? deps.closeFacts : defaultCloseFacts(cfg);
  const today = Number((await db.query(`SELECT count(*)::int AS n FROM hq_chat_messages WHERE proactive AND dedupe_key LIKE 'gmail-in:%' AND created_at > $1`, [msgDay(now)])).rows[0].n);
  const clientOf = deps.clientOf !== undefined ? deps.clientOf : defaultClientOf(deps.at);
  const h: Handle = { reader, me, brain, closeFacts, clientOf, out, today, classified: { n: 0 } };
  try {
    if (!cursorMs) {
      // First look: what is already there is recorded, never messaged (the catch-up below surfaces the unanswered ones).
      const ids = await reader.list(`in:inbox newer_than:${GMAIL_WATCH.firstLookDays}d`, 100);
      await markSeen(db, ids.map((x) => `gmailin:${x.id}`), now);
      await setWatchState(db, WATCH_NAME, { cursor: String(now.getTime()) }, now);
      out.first = true; out.listed = ids.length;
    } else {
      const after = Math.floor((cursorMs - GMAIL_WATCH.overlapMs) / 1000);
      const ids = await reader.list(`in:inbox after:${after} -category:promotions -category:social -category:forums`, GMAIL_WATCH.listMax);
      out.listed = ids.length;
      const seen = new Set((await db.query(`SELECT key FROM hq_push_seen WHERE key = ANY($1)`, [ids.map((x) => `gmailin:${x.id}`)])).rows.map((r) => String(r.key).slice(8)));
      const fresh = ids.filter((x) => !seen.has(x.id)).reverse(); // oldest first
      for (const x of fresh.slice(0, GMAIL_WATCH.perRun)) {
        if (!(await claimItem(db, `gmailin:${x.id}`, now))) continue;
        out.fresh++;
        let m: GmailMsg;
        try { m = await reader.message(x.id); } catch { out.reasons.push(`${x.id}: could not be read`); continue; }
        await handleEmail(db, cfg, h, m, null, now);
      }
      // The cursor moves to this look only when every new email was handled (the rest are read next time).
      await setWatchState(db, WATCH_NAME, { cursor: fresh.length > GMAIL_WATCH.perRun ? String(cursorMs) : String(now.getTime()) }, now);
    }
    // The first run of a deploy also looks back 12 hours for unanswered sales emails (bounded, deduped).
    await catchUp(db, cfg, h, now);
  } catch (e) {
    await setWatchState(db, WATCH_NAME, { error: String((e as Error).message ?? e) }, now);
    throw e;
  }
  return out;
}

async function classifiedToday(db: Db, now: Date): Promise<number> {
  const r = (await db.query(`SELECT cursor FROM hq_watch_state WHERE name=$1`, [`cole-gmail-classified:${now.toISOString().slice(0, 10)}`])).rows[0];
  return Number(r?.cursor) || 0;
}
async function countClassified(db: Db, now: Date): Promise<void> {
  await db.query(`INSERT INTO hq_watch_state (name, cursor) VALUES ($1,'1') ON CONFLICT (name) DO UPDATE SET cursor=(COALESCE(NULLIF(hq_watch_state.cursor,''),'0')::int + 1)::text, updated_at=now()`, [`cole-gmail-classified:${now.toISOString().slice(0, 10)}`]);
}
