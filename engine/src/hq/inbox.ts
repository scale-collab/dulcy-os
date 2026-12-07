// HQ Inbox (Step 3, 2026-11-25): every reply thread for every client in one place, read from the
// Airtable Emails table. HQ only reads, and presses the same Emails-row buttons the Reply Queue and
// the Decisions reply card press (Human Action Approve Draft / Send Edited Reply + Custom Reply /
// Skip). The engine's reply sender does the sending; Echo's drafting is untouched.
//   Tabs: To approve (State Needs Approval, follow-ups included) · Waiting on prospect (we wrote
//   last, a follow-up is Scheduled) · Booked · Handed to client (Client Handling / Reply Ownership
//   Handoff) · Skipped. One Airtable read for everyone, kept 60 seconds.
// Inbox redevelopment (Alex 2026-11-28: "we don't lose any conversations"): every thread read has
// exactly one status, so the status counts add up to the total: needs reply (approve = Echo's draft is
// ready, nodraft = the prospect wrote and no draft yet), waiting on prospect, booked, handed to client,
// closed (skipped, lost). A thread with no client or no campaign is also flagged "needs a home"
// (Unsorted), whatever its status. Per-client counts (with "No client") add up to the total too.
// Categories (Alex 2026-11-28, "like Airtable"): the full view's tabs are Meeting requested, Interested, New
// replies, Follow-ups, Won, Lost (each thread exactly one, counts add up) + Unsorted as its own box (only when no
// client can be determined; a known client with no campaign is in its normal category). "No draft yet" is a flag
// inside them. An EmailBison untracked reply to a known client is a New reply.
import type { AirtableRecord } from '../providers/airtable.js';
import { EMAILS, EF, RA, SETTINGS, val, wsRecordOf } from '../agents/emailsFields.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { shortClient } from '../agents/ada.js';
import { clientKey } from './clients.js';
import { decide, decideRefusal, replyButtons, type HqAirtable, type Verdict } from './decisions.js';
import { bookingOf, bookedLine } from '../agents/booking.js';
import { findPlaceholders, placeholderProblem } from '../agents/placeholders.js';
import { buildTimeline, stepCopies, type StepCopy, type ThreadMsg } from './thread.js';
import type { Db } from '../db/pool.js';
import { priorityOf, priorityLabelOf, summaryOf, type Priority, type Summary } from './inboxSummary.js';
import { failureNote, failuresFor, type EchoFailure } from '../agents/echoCatchUp.js';
import { bookingLinks, timesInDraft } from '../agents/draftRules.js';

export const WORKSPACES = 'tblcjRBGJEWh5KgOt';
/** Emails fields only the Inbox reads (kept here so Echo's own read lists stay as they are). */
export const XF = { meetingBookedAt: 'fld7kOIDWTVycZtdA', callBookedAt: 'fldTFmYUnIXPxgJQS' } as const;
export const TABS = ['approve', 'nodraft', 'waiting', 'booked', 'handed', 'closed'] as const;
export type InboxTab = (typeof TABS)[number];
export const INBOX_CACHE_MS = 60_000;
export const PAGE_SIZE = 50;
const BOOKED = ['Booked Meeting', 'Completed Meeting', 'Closed Deal'];
const LOST = ['Closed -- Not Moving Forward', 'Lost'];
/** Reply types Echo drafts for every client (the same list as waitingFormula): a new one with no draft = needs reply. */
const DRAFTED_INTENTS = ['Interested', 'Info Request', 'Meeting Request', 'Cost Objection', 'Process Objection'];
const DRAFTED_STATUS = ['Interested', 'Meeting Request', 'Info Request', 'Information Request'];
/** The Airtable read stops here; at the limit the page says the list may be incomplete. */
export const INBOX_READ_LIMIT = 3000;

// Categories (Alex 2026-11-28: "categories like Airtable"): the old Airtable Inbox tabs. Every thread read is in
// exactly one, so the counts add up: Unsorted (no client could be determined) is its own box; then Won (a meeting
// is booked), Lost (closed: lost, not moving forward, or skipped with nothing to send), Follow-ups (we wrote last
// and a follow-up is planned, or a follow-up draft waits), New replies (an untracked reply: someone outside the
// campaign wrote to a known client), Meeting requested, Interested (interested, a question or an objection), and
// New replies for everything else. "No draft yet" is a flag inside them.
export const CATEGORIES = ['meeting', 'interested', 'new', 'followups', 'won', 'lost'] as const;
export type InboxCategory = (typeof CATEGORIES)[number] | 'unsorted';
export const CATEGORY_LABEL: Record<InboxCategory, string> = {
  meeting: 'Meeting requested', interested: 'Interested', new: 'New replies', followups: 'Follow-ups', won: 'Won', lost: 'Lost', unsorted: 'Unsorted',
};
const MEETING = ['Meeting Request'];
const INTERESTED = ['Interested', 'Info Request', 'Information Request', 'Cost Objection', 'Process Objection'];
/** EmailBison untracked replies: the n8n untracked intake (and the reply check) name the campaign this. */
export const UNTRACKED_CAMPAIGN = 'Untracked Reply';
export const isUntracked = (f: Record<string, unknown>) => val(f[EF.campaign]).toLowerCase() === UNTRACKED_CAMPAIGN.toLowerCase();
/** An untracked reply the existing filter already set aside (n8n's classifier: auto-replies are Out Of Office, spam is dropped). */
const NOT_NEW_STATUS = ['Not Interested', 'Out Of Office', 'Untracked Spam', 'Bounced', 'Do Not Contact'];
const NOT_NEW_INTENT = ['Not Interested', 'Out of Office', 'Do Not Contact', 'Automatic Reply'];

/** Which category a thread is in (each thread exactly one). Pure. */
export function categoryOf(r: Pick<InboxRow, 'tab' | 'home' | 'intent' | 'kind' | 'booksAt' | 'untracked'>): InboxCategory {
  // Alex 2026-11-28: "there shouldn't be an Unsorted, Unsorted is New replies": no client = New replies (tagged "Client unknown").
  if (r.home === 'no-client') return 'new';
  if (r.tab === 'booked') return 'won';
  if (r.tab === 'closed') return 'lost';
  if (r.tab === 'waiting' || r.kind === 'followup') return 'followups';
  if (r.untracked) return 'new';
  if (r.booksAt || MEETING.includes(r.intent)) return 'meeting';
  if (INTERESTED.includes(r.intent)) return 'interested';
  return 'new';
}

const READ = [...new Set([EF.leadEmail, EF.leadName, EF.company, EF.subject, EF.latestReply, EF.latestReplyAt, EF.lastSent, EF.leadStatus, EF.stage,
  EF.workspace, EF.campaign, EF.replyUuid, EF.clientHandling, EF.dnc, RA.state, RA.intent, RA.draft, RA.policy, RA.humanAction, RA.wsRecord, RA.clients,
  RA.ownership, RA.seanReason, RA.seanInput, RA.dueAt, RA.followupType, RA.sentAt, RA.updatedAt, RA.lastError, XF.meetingBookedAt, XF.callBookedAt, EF.dnc])];

/** The rows any tab can show (bounded: booked 60 days, handed and closed 30 days, no draft yet 14 days). */
export function inboxFormula(): string {
  const recent = (d: number) => `IS_AFTER({Latest Reply Time},DATEADD(NOW(),-${d},'days'))`;
  const any = (field: string, vals: string[]) => `OR(${vals.map((v) => `{${field}}='${v}'`).join(',')})`;
  // The prospect wrote last on an interested-type thread Dulcy owns and Echo has no pending draft for it.
  const noDraft = `AND({Last Email Sent}='Last Email Sent By Prospect',NOT({DNC}),NOT({Client Handling}),{Reply Ownership}!='Handoff',${recent(14)},`
    + `OR(${any('Lead Status', DRAFTED_STATUS)},${any('Dulcy Reply Agent Intent', DRAFTED_INTENTS)}),`
    + `NOT(${any('Pipeline Stage', [...BOOKED, ...LOST])}),{Dulcy Reply Agent State}!='Needs Approval',`
    + `OR({Dulcy Reply Agent State}!='Skipped',IS_AFTER({Latest Reply Time},{Dulcy Reply Agent Updated At})))`;
  // Alex 2026-11-28: an untracked reply to a known client is a New reply, whatever its type (not only interested
  // ones); the ones the existing filter set aside (auto-replies, spam, not interested, bounces) stay out.
  const untracked = `AND({Campaign Name}='${UNTRACKED_CAMPAIGN}',{Last Email Sent}='Last Email Sent By Prospect',NOT({DNC}),NOT({Client Handling}),{Reply Ownership}!='Handoff',${recent(14)},`
    + `NOT(${any('Lead Status', NOT_NEW_STATUS)}),NOT(${any('Dulcy Reply Agent Intent', NOT_NEW_INTENT)}),NOT(${any('Pipeline Stage', [...BOOKED, ...LOST])}),{Dulcy Reply Agent State}!='Needs Approval',`
    + `OR({Dulcy Reply Agent State}!='Skipped',IS_AFTER({Latest Reply Time},{Dulcy Reply Agent Updated At})))`;
  return `OR({Dulcy Reply Agent State}='Needs Approval',`
    + `AND({Dulcy Reply Agent State}='Scheduled',OR({Last Email Sent}='Last Email Sent By Dulcy',{Dulcy Reply Agent Follow-up Type}='Out of Office',{Dulcy Reply Agent Follow-up Type}='Check Back Later')),`
    + `AND(OR(${BOOKED.map((s) => `{Pipeline Stage}='${s}'`).join(',')},{Meeting Booked At}!=''),OR(${recent(60)},IS_AFTER({Meeting Booked At},DATEADD(NOW(),-60,'days')))),`
    + `AND(OR({Client Handling},{Reply Ownership}='Handoff'),${recent(30)}),`
    + `AND(OR({Dulcy Reply Agent State}='Skipped',${any('Pipeline Stage', LOST)}),${recent(30)}),`
    + `${noDraft},${untracked})`;
}

/** An untracked reply that is a real new message (not set aside by the filter). Pure. */
export function newUntracked(f: Record<string, unknown>): boolean {
  return isUntracked(f) && !NOT_NEW_STATUS.includes(val(f[EF.leadStatus])) && !NOT_NEW_INTENT.includes(val(f[RA.intent]));
}

/** An interested-type thread (the types Echo drafts for every client). Pure. */
export function draftedType(f: Record<string, unknown>): boolean {
  return DRAFTED_INTENTS.includes(val(f[RA.intent])) || DRAFTED_STATUS.includes(val(f[EF.leadStatus]));
}

/**
 * Which status a thread is in (null = none). To approve wins; then booked, handed, closed (lost), no
 * draft yet (the prospect wrote last on an interested-type thread: someone must answer), closed
 * (skipped), waiting. Pure.
 */
export function tabOf(f: Record<string, unknown>): InboxTab | null {
  const state = val(f[RA.state]);
  // Answered by hand in EmailBison (Josh 2026-12-01): we wrote last, so Echo's reply draft is out of date. The thread
  // waits on the prospect now (booked / handed / lost still win); nobody has to Skip the old draft (the sender refuses it).
  const byHand = answeredOutside(f);
  if (state === 'Needs Approval' && !byHand) return 'approve';
  if (BOOKED.includes(val(f[EF.stage])) || val(f[XF.meetingBookedAt])) return 'booked';
  if (f[EF.clientHandling] === true || val(f[RA.ownership]) === 'Handoff') return 'handed';
  if (LOST.includes(val(f[EF.stage]))) return 'closed';
  const theyWroteLast = val(f[EF.lastSent]) === 'Last Email Sent By Prospect';
  // Out of office / check back later (2026-12-01): no reply; one follow-up is scheduled for the day they named.
  if (state === 'Scheduled' && askedLater(f) && !(val(f[EF.latestReplyAt]) > val(f[RA.updatedAt]))) return 'waiting';
  // A skipped thread the prospect wrote to again (after the skip) needs a reply again.
  const newerThanSkip = state === 'Skipped' && !!val(f[RA.updatedAt]) && val(f[EF.latestReplyAt]) > val(f[RA.updatedAt]);
  if (theyWroteLast && f[EF.dnc] !== true && (draftedType(f) || newUntracked(f)) && (state !== 'Skipped' || newerThanSkip)) return 'nodraft';
  if (state === 'Skipped') return 'closed';
  if (state === 'Scheduled' && val(f[EF.lastSent]) === 'Last Email Sent By Dulcy') return 'waiting';
  if (byHand) return 'waiting';
  return null;
}

/** A follow-up the prospect asked for (back from out of office, check back later), scheduled with no reply. Pure. */
export const askedLater = (f: Record<string, unknown>): boolean => ['Out of Office', 'Check Back Later'].includes(val(f[RA.followupType]));

/**
 * Someone answered this thread by hand from our side (EmailBison master inbox, Josh 2026-12-01: "if I reply by email,
 * does HQ update by itself?"): Echo's REPLY draft still waits for approval, but the n8n "Manual Emails Sent" workflow
 * has written "Last Email Sent By Dulcy" (and "Last Sent From: Outside Airtable") from EmailBison's manual_email_sent
 * webhook. A pending FOLLOW-UP draft always has "Last Email Sent By Dulcy" (we wrote last): not an answer. Pure.
 */
export function answeredOutside(f: Record<string, unknown>): boolean {
  return val(f[RA.state]) === 'Needs Approval' && val(f[EF.lastSent]) === 'Last Email Sent By Dulcy' && policyOf(f).kind !== 'followup';
}

export function policyOf(f: Record<string, unknown>): Record<string, any> {
  try { const j = JSON.parse(val(f[RA.policy]) || '{}'); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

/** One line of what the prospect said: no markdown links, no quoted history, no extra spaces. Pure. */
export function oneLine(text: string, max = 160): string {
  const body = String(text ?? '').replace(/\r\n/g, '\n').split(/\n(?:On\s[^\n]+(?:\n[^\n]*)?wrote:|[>│]|-{3,}\s*Original Message)/)[0];
  const t = body.replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]*\)/g, '$1').replace(/<mailto:[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// Booking links and specific times in a draft: one definition for the Inbox and Echo's own check (agents/draftRules.ts).
export { bookingLinks, timesInDraft };

export interface LinkDraft {
  /** The booking link(s) in the draft. */
  links: string[];
  /** Specific times the draft offers (0 or 1: under two). */
  times: number;
  /** The client's calendar gave Echo no open times when it drafted. */
  noTimesThen: boolean;
  /** The prospect asked for a link themselves (then a link is allowed: RULES 2026-11-25). */
  askedForLink: boolean;
}

/**
 * A pending draft that offers a booking link and fewer than two specific times (null = fine). Pure.
 * draft: the Echo draft. policy: the row's Reply Agent policy JSON. prospect: what they wrote.
 */
export function linkDraftOf(draft: string, policy: Record<string, any>, prospect = ''): LinkDraft | null {
  const links = bookingLinks(draft, String(policy?.calendarEvidence?.link ?? ''));
  if (!links.length) return null;
  const offered: string[] = Array.isArray(policy?.calendarEvidence?.times) ? policy.calendarEvidence.times.map(String) : [];
  const times = timesInDraft(draft, offered);
  if (times >= 2) return null;
  const said = `${String(policy?.they_said ?? '')}\n${String(prospect ?? '').split(/\nOn\s[^\n]+wrote:/)[0]}`;
  return { links, times, noTimesThen: offered.length < 2, askedForLink: /\b(?:booking|calendar|calendly|scheduling|meeting)\s+link\b|\blink to (?:book|your calendar|schedule)\b|\bbooking page\b/i.test(said) };
}

export interface InboxRow {
  id: string; tab: InboxTab | null; prospect: string; email: string; company: string; client: string; clientKey: string; wsRec: string;
  intent: string; at: string; theySaid: string; followup: number; followupType: string; nextFollowUp: string | null; bookedAt: string;
  /** "Follow-up scheduled Tue, Jan 2 (back from OOO)": an out-of-office / check-back-later thread with no reply ('' = none). */
  scheduledLine: string;
  state: string; pressed: string; error: string; note: string; bookingLink: boolean; gap: boolean;
  /** Echo booked it: "Booked: Wed Dec 3, 5:00 PM ET (Google Meet)" and the event / meeting link ('' = none). */
  bookedLine: string; bookedUrl: string;
  /** Echo will book this on approve: "Wed Dec 3, 5:00 PM ET" ('' = no booking on this draft). */
  booksAt: string;
  /** A reply to the prospect or one of Echo's follow-ups. */
  kind: 'reply' | 'followup';
  /** The last email in the thread is ours (Last Email Sent By Dulcy). */
  lastSentByUs: boolean;
  /** Answered by hand in EmailBison while Echo's reply draft waited (answeredOutside): nothing to send or skip. */
  answeredOutside: boolean;
  /** A pending draft that offers a booking link instead of two specific times (null = fine). */
  linkDraft: LinkDraft | null;
  /** Inbox redevelopment: the campaign the reply came from ('' = none). */
  campaign: string;
  /** Needs a home (Unsorted): no client could be determined ('' = it has one; a known client with no campaign is not Unsorted, Alex 2026-11-28). */
  home: '' | 'no-client';
  /** The category (Alex's Airtable tabs; each thread exactly one) and "No draft yet" inside it. */
  category: InboxCategory; noDraft: boolean;
  /** An EmailBison untracked reply (someone outside the campaign wrote to a known client). */
  untracked: boolean;
  /** Echo drafts this type of reply (false: a person reads it, e.g. an untracked "not sure" reply). */
  echoDrafts: boolean;
  /** Echo tried 3 times and stopped: a person answers it (Riley is told). */
  echoFailed: boolean;
  /** The client is not active any more (its threads still show; never lost). */
  clientActive: boolean;
  /** Biggest first in the VA queue (1 wants to talk … 4 other) and its plain label. */
  priority: Priority; priorityLabel: string;
  /** Plain English: what the prospect said, and what happens next. */
  summary: Summary;
  /** Why a "no draft yet" thread has none (Echo's run log): '' = Echo has not looked yet. */
  echoNote: string;
}
export interface Note { problem: string; data: string; fix: string }

export interface WorkspaceName { rec: Map<string, string>; bison: Map<string, string>; /** Client keys with an Active workspace (undefined = not read: every client counts as active). */ active?: Set<string> }
export async function workspaceNames(at: Pick<HqAirtable, 'list'>): Promise<WorkspaceName> {
  const ws = await at.list(WORKSPACES, `{Name}!=''`, ['ID', 'Name', 'Status'], 300, { byName: true }).catch(() => [] as AirtableRecord[]);
  const active = new Set(ws.filter((w) => val(w.fields.Status) === 'Active').map((w) => clientKey(val(w.fields.Name))));
  return { rec: new Map(ws.map((w) => [w.id, val(w.fields.Name)])), bison: new Map(ws.filter((w) => val(w.fields.ID)).map((w) => [val(w.fields.ID), val(w.fields.Name)])), ...(ws.length ? { active } : {}) };
}

/** One Emails row → an Inbox row (null = not in any tab). Pure. */
export function toRow(r: AirtableRecord, names: WorkspaceName, any = false): InboxRow | null {
  const f = r.fields;
  const tab = tabOf(f);
  if (!tab && !any) return null;
  const p = policyOf(f);
  const wsRec = wsRecordOf(f);
  const wsName = names.rec.get(wsRec) || names.bison.get(val(f[EF.workspace])) || '';
  const draft = val(f[RA.draft]);
  const kind = p.kind === 'followup';
  const booking = bookingOf(p);
  const key = wsName ? clientKey(wsName) : '';
  const intent = val(f[RA.intent]) || val(f[EF.leadStatus]);
  const pressed = ['', 'None'].includes(val(f[RA.humanAction])) ? '' : val(f[RA.humanAction]);
  const booksAt = booking?.status === 'pending' ? booking.label : '';
  const theySaid = oneLine(String(p.they_said ?? '') || val(f[EF.latestReply]));
  const bookingLink = tab === 'approve' && bookingLinks(draft, String(p.calendarEvidence?.link ?? '')).length > 0;
  const followupN = kind ? Number(p.followupNumber) || 1 : 0, followupType = kind ? String(p.followupType ?? '') : '';
  const nextFollowUp = tab === 'waiting' ? val(f[RA.dueAt]) || null : null;
  // "Follow-up scheduled Tue, Jan 2 (back from OOO)" (2026-12-01).
  const scheduledLine = tab === 'waiting' && val(f[RA.state]) === 'Scheduled' && askedLater(f) ? String(p.scheduledLabel || '') || `Follow-up scheduled (${val(f[RA.followupType]) === 'Out of Office' ? 'back from OOO' : 'asked to check back'})` : '';
  const priority = priorityOf({ intent, kind: kind ? 'followup' : 'reply', booksAt });
  const offered: string[] = Array.isArray(p.calendarEvidence?.times) ? p.calendarEvidence.times.map(String).filter(Boolean) : [];
  const gap = /\[GAP|\{\{/.test(draft);
  const home: InboxRow['home'] = wsName ? '' : 'no-client';
  const untracked = isUntracked(f);
  const echoDrafts = draftedType(f);
  const summary = summaryOf({ intent, theySaid, kind: kind ? 'followup' : 'reply', followup: followupN, followupType, status: tab, booksAt, bookedLine: bookedLine(booking), gap, question: val(f[RA.seanInput]), offered, bookingLink, nextFollowUp, pressed, hasDraft: !!draft });
  // A new untracked reply Echo does not draft (not an interested type): a person reads it.
  if (tab === 'nodraft' && !echoDrafts) summary.next = 'A new reply from outside the campaign: Echo drafts interested replies only. Read it and answer in EmailBison if it needs one.';
  const byHand = answeredOutside(f);
  if (byHand && tab === 'waiting') summary.next = 'Answered in EmailBison by hand: nothing to do here. Echo\'s draft was not sent.';
  if (scheduledLine) summary.next = `${scheduledLine}. No reply was sent; Echo writes the follow-up that day and it waits for a person.`;
  return {
    campaign: val(f[EF.campaign]), home, clientActive: !key || !names.active || names.active.has(key),
    category: categoryOf({ tab, home, intent, kind: kind ? 'followup' : 'reply', booksAt, untracked }), noDraft: tab === 'nodraft', untracked, echoDrafts, echoFailed: false,
    priority, priorityLabel: priorityLabelOf({ priority, intent, kind: kind ? 'followup' : 'reply', followup: followupN }), echoNote: tab === 'nodraft' && !echoDrafts ? 'Echo drafts interested-type replies only: a person reads this one' : '',
    summary,
    id: r.id, tab, prospect: val(f[EF.leadName]) || val(f[EF.leadEmail]) || 'Unknown prospect', email: val(f[EF.leadEmail]), company: val(f[EF.company]),
    client: wsName ? shortClient(wsName) : (val(f[EF.workspace]) ? `Workspace ${val(f[EF.workspace])}` : 'UNKNOWN client'), clientKey: key, wsRec,
    intent, at: val(f[EF.latestReplyAt]), theySaid, followup: followupN, followupType, nextFollowUp, scheduledLine,
    bookedAt: val(f[XF.meetingBookedAt]) || val(f[XF.callBookedAt]),
    state: val(f[RA.state]), pressed, error: isOldReplierNote(val(f[RA.lastError])) ? '' : val(f[RA.lastError]), note: isOldReplierNote(val(f[RA.lastError])) ? val(f[RA.lastError]) : '', bookingLink, gap,
    bookedLine: bookedLine(booking), bookedUrl: booking?.status === 'booked' ? String(booking.meetLink || booking.htmlLink || '') : '',
    booksAt,
    kind: kind ? 'followup' : 'reply', lastSentByUs: val(f[EF.lastSent]) === 'Last Email Sent By Dulcy', answeredOutside: byHand,
    linkDraft: tab === 'approve' ? linkDraftOf(draft, p, val(f[EF.latestReply])) : null,
  };
}

const newest = (a: InboxRow, b: InboxRow) => b.at.localeCompare(a.at);
const SORT: Record<InboxTab, (a: InboxRow, b: InboxRow) => number> = {
  approve: newest,
  // No draft yet: the longest waiting first (replies are answered within 1 hour, RULES 2026-11-25).
  nodraft: (a, b) => a.at.localeCompare(b.at),
  waiting: (a, b) => String(a.nextFollowUp ?? '9').localeCompare(String(b.nextFollowUp ?? '9')),
  booked: (a, b) => (b.bookedAt || b.at).localeCompare(a.bookedAt || a.at),
  handed: newest,
  closed: newest,
};

interface Source { rows: InboxRow[]; readAt: string; /** The read hit INBOX_READ_LIMIT: there may be more threads than shown. */ truncated: boolean }
let cache: { at: number; data: Promise<Source> } | null = null;
export function _resetInboxCache() { cache = null; }
export function cachedInbox(at: HqAirtable, refresh = false, now = Date.now()): Promise<Source> {
  if (cache && now - cache.at < (refresh ? 10_000 : INBOX_CACHE_MS)) return cache.data;
  const data = (async () => {
    const [recs, names] = await Promise.all([at.list(EMAILS, inboxFormula(), READ, INBOX_READ_LIMIT), workspaceNames(at)]);
    return { rows: recs.map((r) => toRow(r, names)).filter((x): x is InboxRow => !!x), readAt: new Date().toISOString(), truncated: recs.length >= INBOX_READ_LIMIT };
  })();
  cache = { at: now, data };
  data.catch(() => { if (cache?.data === data) cache = null; });
  return data;
}

/**
 * The Inbox copy when it is (nearly) ready: a page that must paint fast (Today, To-do) never waits for a cold
 * Emails read. The read goes on in the background (the next look has it); null = not within waitMs.
 */
export function inboxSoon(at: HqAirtable, waitMs = 800): Promise<Source | null> {
  const read = cachedInbox(at).catch(() => null);
  let t: NodeJS.Timeout | undefined;
  const late = new Promise<null>((res) => { t = setTimeout(() => res(null), waitMs); t.unref?.(); });
  return Promise.race([read, late]).finally(() => clearTimeout(t));
}

/** A note the old Reply Agent left in Last Error ("Reply held", "Out of office", …): not a failed send (Alex 2026-12-07). */
export const OLD_REPLIER_NOTE = /^\s*(Reply held|Out of office|No sendable draft|Draft-only preview|Reply requires review|Historical reply link)\b/i;
export const isOldReplierNote = (msg: string) => OLD_REPLIER_NOTE.test(msg);

/** The notes above a tab, Problem → Data → Fix. Pure. */
export function inboxNotes(tab: InboxTab, rows: InboxRow[], now = Date.now()): Note[] {
  const out: Note[] = [];
  if (tab !== 'approve') return out;
  const failed = rows.filter((r) => r.error && !r.pressed);
  if (failed.length) out.push({ problem: `${failed.length} repl${failed.length === 1 ? 'y was' : 'ies were'} not sent`, data: `Last error: "${failed[0].error.slice(0, 120)}" (${failed[0].prospect}, ${failed[0].client})`, fix: 'Open it, fix the draft, then Send again.' });
  const links = rows.filter((r) => r.bookingLink);
  if (links.length) {
    const by = [...links.reduce((m, r) => m.set(r.client, (m.get(r.client) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
    out.push({ problem: `${links.length} of ${rows.length} draft${rows.length === 1 ? '' : 's'} offer a booking link, not two times`, data: by.slice(0, 3).map(([c, n]) => `${c} ${n}`).join(', '), fix: 'Edit in two times before sending, or connect that client\'s calendar (client → AI replier → Calendar).' });
  }
  const old = rows.filter((r) => r.at && now - Date.parse(r.at) > 7 * 86_400_000).sort((a, b) => a.at.localeCompare(b.at));
  if (old.length) out.push({ problem: `${old.length} draft${old.length === 1 ? ' is' : 's are'} over a week old`, data: `Oldest: ${Math.floor((now - Date.parse(old[0].at)) / 86_400_000)} days (${old[0].prospect}, ${old[0].client})`, fix: 'Send or skip them today; the longer they wait, the colder they get.' });
  return out;
}

/**
 * The full view's filter: a category (Alex's Airtable tabs), Unsorted, or everything. The older status filters
 * (needs reply, draft ready, no draft yet, waiting, booked, handed, closed) still work for old links.
 */
export const FILTERS = [...CATEGORIES, 'unsorted', 'all', 'needs', ...TABS] as const;
export type InboxFilter = (typeof FILTERS)[number];
/** The date filter: the prospect's latest message today (New York), in the last 7 / 30 days, or any time. */
export const WHENS = ['', 'today', '7d', '30d'] as const;
export type InboxWhen = (typeof WHENS)[number];
const nyDay = (t: string | number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
/** Does a row fit the date filter? Rows with no time fit only "any time". Pure. */
export function inWhen(at: string, when: InboxWhen, now = Date.now()): boolean {
  if (!when) return true;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return false;
  if (when === 'today') return nyDay(t) === nyDay(now);
  return t >= now - (when === '7d' ? 7 : 30) * 86_400_000;
}
/** Does a row fit the filter (and, with onlyNoDraft, the "No draft yet" flag)? Pure. */
export function inFilter(r: Pick<InboxRow, 'tab' | 'category'> & Partial<Pick<InboxRow, 'home'>>, f: InboxFilter, onlyNoDraft = false): boolean {
  if (onlyNoDraft && r.tab !== 'nodraft') return false;
  if (f === 'all') return true;
  if (f === 'needs') return r.tab === 'approve' || r.tab === 'nodraft';
  if (f === 'unsorted') return r.home === 'no-client'; // old links: the New replies with no client
  if ((CATEGORIES as readonly string[]).includes(f)) return r.category === f;
  return r.tab === f;
}
/** Old links (#/inbox/skipped) still work: Skipped is part of Closed (Lost) now. No filter = Draft ready (the API's old default; HQ always names one). */
export const filterOf = (t: string | undefined): InboxFilter => (t === 'skipped' ? 'closed' : (FILTERS as readonly string[]).includes(t ?? '') ? (t as InboxFilter) : 'approve');
/** The client filter: a client key, '_none' (no client matched) or '_inactive' (clients no longer active). Pure. */
export const inClient = (r: Pick<InboxRow, 'clientKey' | 'clientActive'>, c: string) => !c || (c === '_none' ? !r.clientKey : c === '_inactive' ? !!r.clientKey && !r.clientActive : r.clientKey === c);

/**
 * "No draft yet" threads, with Echo's own run log (sean_drafts) for that exact reply: the client's
 * settings leave it to the client → Handed (with why); a dry run or a refused write → say so; Echo's
 * failed tries (echo_draft_failures): "Echo couldn't draft: <reason>" after 3. Returns new rows (the
 * cached ones are shared).
 */
export async function withEchoNotes(db: Db | undefined, rows: InboxRow[]): Promise<InboxRow[]> {
  const ids = rows.filter((r) => r.tab === 'nodraft').map((r) => r.id);
  if (!db || !ids.length) return rows;
  const log = (await db.query(`SELECT email_record, reply_at, action, reason FROM sean_drafts WHERE email_record = ANY($1)`, [ids]).catch(() => ({ rows: [] as any[] }))).rows;
  const by = new Map(log.map((x: any) => [`${x.email_record}|${x.reply_at}`, x]));
  const failed = await failuresFor(db, ids).catch(() => new Map<string, EchoFailure>());
  return rows.map((r) => {
    if (r.tab !== 'nodraft') return r;
    const x: any = by.get(`${r.id}|${r.at}`);
    const fail = failed.get(`${r.id}|${r.at}`);
    if (!x && fail) {
      return { ...r, echoNote: failureNote(fail), echoFailed: fail.gaveUp,
        summary: fail.gaveUp ? { ...r.summary, next: `Echo couldn't draft this one (tried ${fail.attempts} times): a person answers it. Riley has been told.` } : r.summary };
    }
    if (!x) return r;
    const why = String(x.reason ?? '').slice(0, 200);
    if (x.action === 'client_off') {
      const moved = { ...r, tab: 'handed' as const, noDraft: false, echoNote: why || 'Left to the client (AI replier settings)', summary: { ...r.summary, next: 'The client answers this one (their AI replier settings); Dulcy does not send here.' } };
      return { ...moved, category: categoryOf(moved) };
    }
    if (x.action === 'dry_run') return { ...r, echoNote: 'Echo ran in dry run (Echo drafting is not switched live): no draft was written' };
    return { ...r, echoNote: `Echo looked at it (${String(x.action)}) but no draft is on the thread${why ? `: ${why}` : ''}` };
  });
}

/** Per client (with "No client"), counts adding up to the rows given; active clients first. Pure. */
export function clientCounts(rows: InboxRow[]): { key: string; name: string; count: number; active: boolean }[] {
  const m = new Map<string, { key: string; name: string; count: number; active: boolean }>();
  for (const r of rows) {
    const key = r.clientKey || '_none';
    const c = m.get(key) ?? { key, name: r.clientKey ? r.client : 'No client', count: 0, active: r.clientKey ? r.clientActive : true };
    c.count++; m.set(key, c);
  }
  return [...m.values()].sort((a, b) => Number(a.key === '_none') - Number(b.key === '_none') || Number(b.active) - Number(a.active) || b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * What a member (Josh) can act on per client (2026-12-01): replies waiting for an answer (a draft to send or no draft
 * yet), how long the oldest has waited, and follow-ups due (a follow-up draft waiting for an OK, or a planned follow-up
 * due by the end of today, New York). Keyed by client key. Pure.
 */
export interface ClientInbox { waiting: number; oldest: string; followupsDue: number }
export function inboxByClient(rows: InboxRow[], now = Date.now()): Record<string, ClientInbox> {
  const out: Record<string, ClientInbox> = {};
  const today = nyDay(now);
  for (const r of rows) {
    if (!r.clientKey) continue;
    const c = out[r.clientKey] ??= { waiting: 0, oldest: '', followupsDue: 0 };
    const needs = (r.tab === 'approve' && !r.pressed) || r.tab === 'nodraft';
    if (needs && r.kind === 'followup') c.followupsDue++;
    else if (needs) { c.waiting++; if (r.at && (!c.oldest || r.at < c.oldest)) c.oldest = r.at; }
    else if (r.tab === 'waiting' && r.nextFollowUp && Number.isFinite(Date.parse(r.nextFollowUp)) && nyDay(r.nextFollowUp) <= today) c.followupsDue++;
  }
  return out;
}

/**
 * A member's brief on Today (Alex 2026-12-01): Atlas's brief about replies only, from the Inbox's own copy: replies
 * waiting, follow-ups due, the oldest waits, meetings booked from replies. Never Ada's brief, agents or inboxes.
 * Written as "**Heading:** text" lines (the Today page's brief format). Pure.
 */
export function replyBrief(rows: InboxRow[], now = Date.now()): { title: string; body: string; agent: 'Atlas' } {
  const open = rows.filter((r) => (r.tab === 'approve' && !r.pressed) || r.tab === 'nodraft');
  const replies = open.filter((r) => r.kind !== 'followup');
  const ready = replies.filter((r) => r.tab === 'approve').length;
  const followDrafts = open.length - replies.length;
  const today = nyDay(now);
  const planned = rows.filter((r) => r.tab === 'waiting' && r.nextFollowUp && Number.isFinite(Date.parse(r.nextFollowUp)) && nyDay(r.nextFollowUp) <= today).length;
  const wait = (at: string) => { const m = Math.round((now - Date.parse(at)) / 60_000); return m < 60 ? `${Math.max(1, m)} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };
  const oldest = [...replies].filter((r) => r.at).sort((a, b) => a.at.localeCompare(b.at)).slice(0, 3);
  const booked = rows.filter((r) => r.tab === 'booked' && r.bookedAt);
  const bookedToday = booked.filter((r) => nyDay(r.bookedAt) === today).length;
  const booked7 = booked.filter((r) => Date.parse(r.bookedAt) >= now - 7 * 86_400_000).length;
  const lines = [
    `**Replies waiting:** ${replies.length ? `${replies.length} (${ready} with Echo's draft ready, ${replies.length - ready} waiting for a draft)` : 'none. All caught up.'}`,
    `**Follow-ups due:** ${followDrafts + planned ? `${followDrafts + planned} (${followDrafts} draft${followDrafts === 1 ? '' : 's'} to send, ${planned} planned for today)` : 'none today.'}`,
    `**Oldest waits:** ${oldest.length ? oldest.map((r) => `${r.prospect} (${r.client}) ${wait(r.at)}`).join(' · ') : 'nobody is waiting.'}`,
    `**Meetings booked from replies:** ${bookedToday} today · ${booked7} in the last 7 days.`,
  ];
  return { title: 'Atlas: your replies today', body: lines.join('\n'), agent: 'Atlas' };
}

const ALL_CATEGORIES = [...CATEGORIES, 'unsorted'] as const;
/** Inside a category: what needs a reply first (the longest waiting first), then the newest. */
const needsFirst = (a: InboxRow, b: InboxRow) => {
  const n = (r: InboxRow) => Number(!(r.tab === 'approve' || r.tab === 'nodraft'));
  return n(a) - n(b) || (n(a) === 0 ? a.at.localeCompare(b.at) : b.at.localeCompare(a.at));
};
const CATEGORY_SORT: Record<InboxCategory, (a: InboxRow, b: InboxRow) => number> = {
  meeting: needsFirst, interested: needsFirst, new: needsFirst, unsorted: needsFirst,
  followups: (a, b) => Number(a.kind !== 'followup') - Number(b.kind !== 'followup') || SORT.waiting(a, b),
  won: SORT.booked, lost: newest,
};

/** Counts per category (and "No draft yet" inside each) that add up to the rows given. Pure. */
/** The "Replier settings" links (#/clients/<workspace>/replier): every ACTIVE client with a thread here, by name.
 *  An inactive client (e.g. Lead Flo Marketing) is left out; its threads still show (Riley 2026-12-03). Pure. */
export function replierClientsOf(rows: Pick<InboxRow, 'clientKey' | 'client' | 'wsRec' | 'clientActive'>[]): { key: string; name: string; wsRec: string }[] {
  const m = new Map<string, { key: string; name: string; wsRec: string }>();
  for (const r of rows) if (r.clientKey && r.wsRec && r.clientActive && !m.has(r.clientKey)) m.set(r.clientKey, { key: r.clientKey, name: r.client, wsRec: r.wsRec });
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function categoryCounts(rows: Pick<InboxRow, 'category' | 'tab'>[]) {
  const categories = Object.fromEntries(ALL_CATEGORIES.map((c) => [c, rows.filter((r) => r.category === c).length])) as Record<InboxCategory, number>;
  const noDraft = Object.fromEntries(ALL_CATEGORIES.map((c) => [c, rows.filter((r) => r.category === c && r.tab === 'nodraft').length])) as Record<InboxCategory, number>;
  const sum = ALL_CATEGORIES.reduce((n, c) => n + categories[c], 0);
  return { categories, noDraft, sum, ok: sum === rows.length };
}

/** GET /inbox: one category (or status) filter, "No draft yet" only, client and date filters, search, 50 a page, counts that add up. */
export async function listInbox(at: HqAirtable, q: { tab?: string; client?: string; page?: number; q?: string; refresh?: boolean; when?: string; nodraft?: boolean }, db?: Db) {
  const src = await cachedInbox(at, q.refresh);
  const all = await withEchoNotes(db, src.rows);
  const filter = filterOf(q.tab);
  const onlyNoDraft = q.nodraft === true;
  const when: InboxWhen = (WHENS as readonly string[]).includes(q.when ?? '') ? (q.when as InboxWhen) : '';
  const client = String(q.client ?? '').trim().slice(0, 80);
  const needle = String(q.q ?? '').trim().toLowerCase().slice(0, 100);
  const dated = all.filter((r) => inWhen(r.at, when));
  const forClient = dated.filter((r) => inClient(r, client));
  // Statuses (each thread one) are kept for the menu badge and old links.
  const counts = Object.fromEntries(TABS.map((t) => [t, forClient.filter((r) => r.tab === t).length])) as Record<InboxTab, number>;
  // The category counts add up to the total, and the client counts add up too (Alex: "we don't lose any conversations").
  const cat = categoryCounts(forClient);
  const inFilterRows = dated.filter((r) => inFilter(r, filter, onlyNoDraft));
  const clients = clientCounts(inFilterRows);
  const check = { total: forClient.length, sum: cat.sum, ok: cat.ok, statusSum: TABS.reduce((n, t) => n + counts[t], 0), clientsSum: clients.reduce((n, c) => n + c.count, 0), clientsTotal: inFilterRows.length };
  const noClientN = forClient.filter((r) => r.home === 'no-client').length;
  const unsorted = { total: noClientN, noClient: noClientN };
  const sorter = (ALL_CATEGORIES as readonly string[]).includes(filter) ? CATEGORY_SORT[filter as InboxCategory] : (TABS as readonly string[]).includes(filter) ? SORT[filter as InboxTab] : newest;
  const rows = forClient.filter((r) => inFilter(r, filter, onlyNoDraft) && (!needle || `${r.prospect} ${r.email} ${r.company} ${r.theySaid} ${r.campaign}`.toLowerCase().includes(needle))).sort(sorter);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(q.page) || 1)));
  const replierClients = replierClientsOf(all);
  const linkDrafts = forClient.filter((r) => r.tab === 'approve' && r.linkDraft).length;
  const notes = inboxNotes('approve', rows.filter((r) => r.tab === 'approve'));
  const gaveUp = forClient.filter((r) => r.echoFailed);
  if (gaveUp.length) notes.unshift({ problem: `Echo couldn't draft ${gaveUp.length} repl${gaveUp.length === 1 ? 'y' : 'ies'} (3 tries)`, data: `${gaveUp[0].prospect}, ${gaveUp[0].client}: ${gaveUp[0].echoNote.replace(/^Echo couldn't draft:\s*/, '').slice(0, 120)}`, fix: 'Answer it in EmailBison yourself; Riley has the error.' });
  if (src.truncated) notes.unshift({ problem: 'The list may be incomplete', data: `The database returned ${INBOX_READ_LIMIT} threads, the most one read takes`, fix: 'Narrow it with the client or date filter; Riley should raise the limit.' });
  return {
    tab: filter, nodraft: onlyNoDraft, when, client, rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: rows.length, page, pages,
    counts, categories: cat.categories, noDraftBy: cat.noDraft, check, unsorted, clients, replierClients, linkDrafts,
    notes, readAt: src.readAt, truncated: src.truncated,
  };
}

// ---------- Echo live (Alex 2026-11-27: "Echo watched live") ----------
const LIVE_ACTION: Record<string, 'drafted' | 'needInput' | 'noReply' | 'leftToClient' | 'other'> = {
  reply: 'drafted', ask_alex: 'needInput', skip: 'noReply', client_off: 'leftToClient', complete: 'noReply', answered: 'other',
};
/**
 * What Echo did in the last hour, read only: drafts written (from Echo's own run log, sean_drafts),
 * the ones waiting for approval now, and Echo's last runs. No names of money, nothing written.
 */
export async function echoLive(at: HqAirtable, db: Db, now = Date.now()) {
  const sinceIso = new Date(now - 3_600_000).toISOString();
  const [done, runs, src] = await Promise.all([
    db.query(`SELECT email_record, reply_at, action, reason, created_at FROM sean_drafts WHERE created_at > $1 ORDER BY created_at DESC LIMIT 200`, [sinceIso]),
    db.query(`SELECT DISTINCT ON (kind) id, kind, status, dry_run, result, error, created_at, updated_at FROM jobs WHERE kind IN ('sean.draft','sean.followup') ORDER BY kind, id DESC`),
    cachedInbox(at).catch(() => null),
  ]);
  const byId = new Map((src?.rows ?? []).map((r) => [r.id, r]));
  const counts = { drafted: 0, needInput: 0, noReply: 0, leftToClient: 0, other: 0, dryRun: 0, redone: 0 };
  for (const d of done.rows) {
    if (d.action === 'dry_run') { counts.dryRun++; continue; }
    counts[LIVE_ACTION[String(d.action)] ?? 'other']++;
    if (String(d.reply_at).startsWith('redo:')) counts.redone++;
  }
  const waiting = (src?.rows ?? []).filter((r) => r.tab === 'approve' && !r.pressed);
  const recent = done.rows.filter((d) => d.action !== 'dry_run').slice(0, 8).map((d) => {
    const r = byId.get(String(d.email_record));
    return {
      id: String(d.email_record), at: new Date(d.created_at).toISOString(), action: String(d.action), kind: String(d.reply_at).startsWith('followup:') ? 'followup' : String(d.reply_at).startsWith('redo:') ? 'redo' : 'reply',
      prospect: r?.prospect ?? '', client: r?.client ?? '', waiting: !!r && r.tab === 'approve' && !r.pressed, reason: String(d.reason ?? '').slice(0, 160),
    };
  });
  const lastRuns = runs.rows.map((j) => ({
    kind: String(j.kind) === 'sean.followup' ? 'Follow-ups' : 'Replies', status: String(j.status), dryRun: j.dry_run === true,
    at: new Date(j.updated_at).toISOString(), message: String(j.result?.message ?? j.error ?? '').slice(0, 200),
  }));
  return {
    since: sinceIso, counts, waiting: waiting.length,
    waitingOldest: waiting.reduce((o, r) => (!o || (r.at && r.at < o) ? r.at : o), '') || null,
    recent, lastRuns, readAt: new Date(now).toISOString(),
  };
}

// ---------- Thread ----------
export interface Msg { who: 'them' | 'us' | 'unknown'; head: string; body: string; quoted: string }
const QUOTE_START = /^(?:On\s[^\n]+(?:\n[^\n]*)?wrote:|[>│]|-{3,}\s*Original Message|_{8,}\s*$|From:\s.+\nSent:\s)/m;

/** The Emails "Conversation History" text → messages, latest first; quoted history split off. Pure. */
export function parseHistory(history: string): Msg[] {
  const text = String(history ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  let blocks = text.split(/\n*[▃━─=]{6,}\n*/);
  if (blocks.length === 1) blocks = text.split(/\n(?=[^\n]{1,200}\s·\s(?:Received|Sent)\b[^\n]*\n)/);
  const out: Msg[] = [];
  for (const raw of blocks) {
    let b = raw.trim();
    if (!b) continue;
    let who: Msg['who'] = 'unknown', head = '';
    const label = /^(Reply|Received|Prospect|SENT|Sent|Our reply|Dulcy)\s*:\s*\n?/i.exec(b);
    const line = /^([^\n]{1,200})\s·\s(Received|Sent)\b([^\n]*)\n/.exec(b);
    if (label) { who = /^(reply|received|prospect)$/i.test(label[1]) ? 'them' : 'us'; head = who === 'them' ? 'Prospect' : 'Us'; b = b.slice(label[0].length).trim(); }
    else if (line) { who = line[2] === 'Received' ? 'them' : 'us'; head = `${line[1].trim()} · ${line[2]}${line[3]}`.trim(); b = b.slice(line[0].length).trim(); }
    if (!b) continue;
    const m = QUOTE_START.exec(b);
    const body = (m ? b.slice(0, m.index) : b).trim(), quoted = m ? b.slice(m.index).trim() : '';
    if (!body && !quoted) continue;
    out.push({ who, head, body: body.slice(0, 6000), quoted: quoted.slice(0, 6000) });
  }
  return out.reverse();
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
const PENDING = ['New', 'Waiting'];

/** The pending Echo decision for this Emails row, if any. */
export async function linkedDecision(at: Pick<HqAirtable, 'list'>, emailRec: string) {
  const rows = await at.list(DECISIONS, `AND({Emails Record}='${emailRec}',OR({Status}='New',{Status}='Waiting'))`, [DF.emailsRecord, DF.status, DF.action, DF.agent], 10);
  return rows.filter((d) => val(d.fields[DF.emailsRecord]) === emailRec && PENDING.includes(val(d.fields[DF.status])))
    .map((d) => ({ id: d.id, isReply: val(d.fields[DF.action]) === 'Approve Reply' }))[0] ?? null;
}

/** The Campaigns table: each campaign's step copy (to label our cold emails Email 1 / 2 / 3). */
export const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const copyCache = new Map<string, { at: number; data: Promise<StepCopy[]> }>();
export function _resetCopyCache() { copyCache.clear(); }
/** An Airtable formula string literal (double quotes; backslash and quote escaped). Pure. */
export const formulaString = (s: string) => `"${String(s).split('\\').join('\\\\').split('"').join('\\"')}"`;
/** The step copy of the campaign with this exact name ([] = none found). Kept 10 minutes. */
export function campaignCopies(at: Pick<HqAirtable, 'list'>, name: string, now = Date.now()): Promise<StepCopy[]> {
  const n = String(name ?? '').trim();
  if (!n) return Promise.resolve([]);
  const hit = copyCache.get(n);
  if (hit && now - hit.at < 600_000) return hit.data;
  const data = at.list(CAMPAIGNS, `{Name}=${formulaString(n)}`, [], 3, { byName: true })
    .then((rs) => { const r = rs.find((x) => val(x.fields.Name) === n); return r ? stepCopies(r.fields) : []; });
  if (copyCache.size > 200) copyCache.clear();
  copyCache.set(n, { at: now, data });
  data.catch(() => copyCache.delete(n));
  return data;
}

export async function threadDetail(at: HqAirtable, id: string) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return null;
  const [r, names] = await Promise.all([at.get(EMAILS, id, [...READ, EF.history, RA.customReply]), workspaceNames(at)]);
  if (!r) return null;
  const f = r.fields;
  const row = toRow(r, names, true)!;
  const p = policyOf(f);
  const draft = val(f[RA.draft]);
  const latest = val(f[EF.latestReply]).trim();
  const copies = await campaignCopies(at, val(f[EF.campaign])).catch(() => [] as StepCopy[]);
  const timeline: ThreadMsg[] = buildTimeline(val(f[EF.history]), { prospectEmail: val(f[EF.leadEmail]), latest, latestAt: val(f[EF.latestReplyAt]), copies });
  const messages = parseHistory(val(f[EF.history]));
  const first = messages.findIndex((m) => same(m.body, oneLine(latest, 100000)) || same(`${m.body}\n${m.quoted}`, latest) || same(m.body, latest));
  if (first >= 0 && latest) messages.splice(first, 1);
  const decision = await linkedDecision(at, id).catch(() => null);
  const times: string[] = Array.isArray(p.calendarEvidence?.times) ? p.calendarEvidence.times.map(String).filter(Boolean) : [];
  const links = bookingLinks(draft, String(p.calendarEvidence?.link ?? ''));
  const byHand = answeredOutside(f);
  const canAct = val(f[RA.state]) === 'Needs Approval' && ['', 'None'].includes(val(f[RA.humanAction])) && !byHand;
  const uuid = val(f[EF.replyUuid]);
  const notes: Note[] = [];
  if (byHand) notes.push({ problem: 'Answered in EmailBison', data: 'Someone replied to this thread from our inbox in EmailBison after Echo drafted, so Echo\'s draft is out of date.', fix: 'Nothing to do: HQ updated by itself. The draft is not sent.' });
  if (val(f[RA.lastError]) && canAct) notes.push(isOldReplierNote(val(f[RA.lastError]))
    ? { problem: 'Note from the old replier', data: val(f[RA.lastError]).slice(0, 300), fix: 'Nothing failed. Read the note, then Send, edit or Skip.' }
    : { problem: 'Not sent last time', data: val(f[RA.lastError]).slice(0, 300), fix: 'Fix the draft below, then Send edited.' });
  if (links.length && canAct) notes.push({ problem: 'Booking link instead of two times', data: `${links[0].replace(/^https?:\/\//, '').slice(0, 60)}${times.length ? '' : ' · no open times were read from the client\'s calendar'}`, fix: 'Replace it with two specific times (RULES 2026-11-25), or send as is if the prospect asked for a link.' });
  if (/\[GAP|\{\{/.test(draft) && canAct) notes.push({ problem: 'The draft has a gap', data: (/\[GAP[^\]]*\]/.exec(draft)?.[0] ?? 'a {{placeholder}}').slice(0, 200), fix: 'Fill it in and press Send edited (the sender refuses a [GAP]).' });
  const booking = bookingOf(p);
  if (booking?.status === 'pending' && canAct) notes.push({ problem: `Send = book ${booking.label}, then send this`, data: 'The time was open on the client\'s calendar when Echo drafted it; it is checked again right before booking.', fix: 'If it is gone by then, nothing is booked or sent and a draft with two other times comes back.' });
  if (['taken', 'failed'].includes(String(booking?.status)) && booking?.error && canAct && !val(f[RA.lastError])) notes.push({ problem: `${booking.label} was not booked`, data: booking.error.slice(0, 300), fix: 'The draft below replaces the confirmation; send it or edit it.' });
  if (!canAct && !byHand && val(f[RA.state]) === 'Needs Approval') notes.push({ problem: 'Already pressed', data: `Human Action is "${val(f[RA.humanAction])}"`, fix: 'The engine sender picks it up within a minute; nothing to do.' });
  return {
    row, subject: val(f[EF.subject]), campaign: val(f[EF.campaign]), latest, messages, timeline, stepsFromCopy: copies.length > 0, draft, reason: val(f[RA.seanReason]) || String(p.reason ?? ''),
    question: val(f[RA.seanInput]) || String(p.question_for_alex ?? ''), offeredTimes: times, bookingLinks: links,
    threadUrl: uuid ? `https://send.dulcy.io/inbox?reply_uuid=${encodeURIComponent(uuid)}` : '',
    decisionId: decision?.id ?? '', canAct, canEdit: canAct, sentAt: val(f[RA.sentAt]), dueAt: val(f[RA.dueAt]), notes,
    // Inbox redevelopment: the lead's record, what Echo's send check said, and an edit that went out.
    lead: { status: val(f[EF.leadStatus]), stage: val(f[EF.stage]), dnc: f[EF.dnc] === true, lastSentBy: val(f[EF.lastSent]).replace(/^Last Email Sent By /, '') },
    policy: { confidence: Number.isFinite(Number(p.confidence)) && p.confidence !== undefined ? Number(p.confidence) : null, auto: p.auto === true, why: String(p.autoWhy ?? p.reviewWhy ?? ''), action: String(p.action ?? '') },
    customReply: val(f[RA.customReply]), updatedAt: val(f[RA.updatedAt]),
  };
}

/**
 * Send / Send edited / Skip from the Inbox: exactly the Decisions reply card's writes. With a pending
 * Echo decision → decide() itself (Emails buttons first, then the decision). Without one → only the
 * Emails buttons (what the Airtable Reply Queue presses). A "need your input" decision (no Approve
 * Reply action) gets the Emails buttons and is then marked the same way decide() marks any decision.
 */
/** The client's default CC / BCC for this reply type (its replier settings), shown under the draft. Never throws. */
export async function defaultCopies(at: Pick<HqAirtable, 'list'>, wsRec: string, replyType: string): Promise<{ cc: string[]; bcc: string[]; problem: string }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return { cc: [], bcc: [], problem: '' };
  try {
    // Imported here: agents/replies.js imports the stages, which import the Inbox (a load-order cycle otherwise).
    const { workspaceCopies } = await import('../agents/replies.js');
    const rows = await at.list(SETTINGS, `{Workspace Record ID}='${wsRec}'`, ['CC BCC Settings JSON'], 1, { byName: true });
    return { ...workspaceCopies(val(rows[0]?.fields['CC BCC Settings JSON']), replyType), problem: '' };
  } catch (e) { return { cc: [], bcc: [], problem: (e as Error).message }; }
}

/** Addresses typed for CC / BCC on one reply: valid emails only, lower case, at most 5 each. Pure. */
export function copyList(x: unknown): string[] | null {
  const parts = (Array.isArray(x) ? x : String(x ?? '').split(/[;,\s]+/)).map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean);
  if (parts.some((e) => !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(e) || e.length > 200)) return null;
  const u = [...new Set(parts)];
  return u.length > 5 ? null : u;
}

export async function actOnThread(at: HqAirtable, id: string, verdict: Verdict, by: string, owner: boolean, text?: string, copies?: { cc?: unknown; bcc?: unknown }): Promise<{ status: number; error?: string; result?: string; sent?: string; placeholders?: string[]; wsRec?: string; draft?: string }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a thread id' };
  const r = await at.get(EMAILS, id, [RA.state, RA.humanAction, RA.draft, RA.clients, RA.wsRecord, EF.lastSent, RA.policy]);
  if (!r) return { status: 404, error: 'thread not found' };
  const state = val(r.fields[RA.state]), pressed = val(r.fields[RA.humanAction]);
  if (state !== 'Needs Approval') return { status: 409, error: `already ${state || 'handled'}` };
  // Answered by hand in EmailBison: sending Echo's old draft now would answer twice (the sender refuses it too).
  if (answeredOutside(r.fields) && verdict !== 'reject') return { status: 409, error: 'already answered in EmailBison: nothing to send' };
  if (!['', 'None'].includes(pressed)) return { status: 409, error: `already pressed: ${pressed}` };
  let edited = verdict === 'edited' ? String(text ?? '').replace(/\r\n/g, '\n').trim() : '';
  if (verdict === 'edited') {
    if (!edited || edited.length > 20_000) return { status: 400, error: 'the edited reply is empty or too long' };
    if (edited === val(r.fields[RA.draft]).trim()) { verdict = 'approve'; edited = ''; }
  }
  // CC / BCC on this one reply (Alex 2026-12-01): the sender adds them to the client's own default CC / BCC.
  const cc = copyList(copies?.cc), bcc = copyList(copies?.bcc);
  if (cc === null || bcc === null) return { status: 400, error: 'CC / BCC: up to 5 valid email addresses each, separated by commas' };
  const outgoing = verdict === 'reject' ? '' : verdict === 'edited' ? edited : val(r.fields[RA.draft]);
  // Placeholder guard (Alex 2026-11-27) on every Inbox send, with or without a Decisions card.
  if (verdict !== 'reject') {
    const problem = placeholderProblem(outgoing);
    if (problem) return { status: 422, error: problem[0].toUpperCase() + problem.slice(1) + '.', placeholders: findPlaceholders(outgoing) };
  }
  if (verdict !== 'reject' && (cc.length || bcc.length)) await at.update(EMAILS, id, { [RA.policy]: JSON.stringify({ ...policyOf(r.fields), extraCc: cc, extraBcc: bcc }) });
  const d = await linkedDecision(at, id);
  let out: { status: number; error?: string; result?: string; sent?: string; placeholders?: string[] };
  if (d?.isReply) out = await decide(at, d.id, verdict, by, { canSeeMoney: owner, editedText: verdict === 'edited' ? edited : undefined });
  else {
    // Check the linked decision first: pressing the Emails button starts the send, so a decision that
    // would be refused (already decided, money) must stop it before the press (code scrub #13, Alex OK 11/28).
    if (d) { const refused = await decideRefusal(at, d.id, owner); if (refused) return refused; }
    await at.update(EMAILS, id, replyButtons(verdict, edited));
    out = d ? await decide(at, d.id, verdict === 'reject' ? 'reject' : 'approve', by, { canSeeMoney: owner }) : { status: 200, result: verdict === 'reject' ? 'Rejected' : 'Approved' };
    if (out.status === 200 && verdict === 'edited') out.result = 'Approved (edited)';
  }
  if (out.status === 200) { markPressed(id, verdict === 'reject' ? 'Skip' : verdict === 'edited' ? 'Send Edited Reply' : 'Approve Draft'); out.sent = outgoing; }
  // The client and Echo's draft as it stood: an edit becomes a lesson for Echo (round 9, echoLessons.ts).
  return { ...out, wsRec: wsRecordOf(r.fields), draft: val(r.fields[RA.draft]) };
}

/** Keep the cached list in step with a press, so the row shows "Sending…" / "Skipping…" at once. */
function markPressed(id: string, action: string) {
  cache?.data.then((s) => { const row = s.rows.find((x) => x.id === id); if (row) { row.pressed = action; row.error = ''; } }).catch(() => undefined);
}
