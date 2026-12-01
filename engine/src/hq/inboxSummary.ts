// Inbox redevelopment (Alex 2026-11-28: "very easy to use for a VA based in the Philippines … enough
// detail for me to look at any conversation and know exactly what's going on"). Plain-English pieces
// the Inbox shows at the top of every conversation, all pure:
//   - priorityOf: biggest first in the VA queue: wants to talk (interested / meeting / agreed a time)
//     → has a question → has a concern (objections) → everything else (follow-ups, out of office…).
//   - summaryOf: one line of what the prospect said and one of what Echo's draft does
//     ("Asked for pricing; wants a call next week" · "Echo's draft offers Tue 12/1 2:00 PM or Wed 12/2 10:00 AM").
// No model call: the words come from Echo's own one-line "they said" and the draft's facts.


export type Priority = 1 | 2 | 3 | 4;
export const PRIORITY_LABEL: Record<Priority, string> = { 1: 'Wants to talk', 2: 'Has a question', 3: 'Has a concern', 4: 'Follow-up or other reply' };

/**
 * The reply-type tag a VA reads (grey). Alex 2026-12-01 (walkthrough): the five classifications (Interested replies,
 * Meeting requests, …) stay in the AI replier settings only; the Inbox tag is the reply type the classifier gave, as
 * before: Interested, Info request, Meeting request, Cost objection, Process objection, Not interested, Out of office,
 * Follow up later, Referred, Unsubscribe. Our own follow-up says "Follow-up 2 due". Pure.
 */
export const REPLY_TYPE_TAG: Record<string, string> = {
  Interested: 'Interested', 'Info Request': 'Info request', 'Information Request': 'Info request', 'Meeting Request': 'Meeting request',
  'Cost Objection': 'Cost objection', 'Process Objection': 'Process objection', 'Not Interested': 'Not interested',
  'Out of Office': 'Out of office', 'Out Of Office': 'Out of office', 'Check Back Later': 'Follow up later', Referred: 'Referred',
  'Do Not Contact': 'Unsubscribe', Unsubscribe: 'Unsubscribe', Unsubscribed: 'Unsubscribe', 'Wrong Person': 'Wrong person', 'Automatic Reply': 'Automatic reply',
};
export function priorityLabelOf(o: { priority: Priority; intent: string; kind: 'reply' | 'followup'; followup?: number }): string {
  if (o.kind === 'followup') return `Follow-up ${o.followup || 1} due`;
  const t = REPLY_TYPE_TAG[o.intent];
  if (t) return t;
  if (o.priority === 1) return 'Meeting request'; // they agreed a time: Send books it
  return 'New reply';
}

const WANTS = ['Meeting Request', 'Interested'];
const QUESTION = ['Info Request', 'Information Request'];
const CONCERN = ['Cost Objection', 'Process Objection'];

/** Biggest first: 1 wants to talk, 2 has a question, 3 has a concern, 4 other (follow-ups included). Pure. */
export function priorityOf(o: { intent: string; kind: 'reply' | 'followup'; booksAt?: string }): Priority {
  if (o.booksAt) return 1; // they agreed a time: Send books it
  if (o.kind === 'followup') return 4;
  if (WANTS.includes(o.intent)) return 1;
  if (QUESTION.includes(o.intent)) return 2;
  if (CONCERN.includes(o.intent)) return 3;
  return 4;
}

/** What a reply type means, in plain words ("asked a question"). Pure. */
export function intentWords(intent: string): string {
  const m: Record<string, string> = {
    'Meeting Request': 'wants a meeting', Interested: 'is interested', 'Info Request': 'asked a question', 'Information Request': 'asked a question',
    'Cost Objection': 'pushed back on price', 'Process Objection': 'raised a concern', 'Not Interested': 'is not interested', 'Out of Office': 'is out of office',
    'Out Of Office': 'is out of office', 'Check Back Later': 'asked us to check back later', Referred: 'pointed us to someone else', 'Wrong Person': 'says they are the wrong person',
    'Do Not Contact': 'asked us to stop', 'Automatic Reply': 'sent an automatic reply',
  };
  return m[intent] ?? (intent ? `replied (${intent.toLowerCase()})` : 'replied');
}

const sentence = (s: string) => { const t = s.trim().replace(/\s+/g, ' '); return t ? `${t[0].toUpperCase()}${t.slice(1)}${/[.!?…]$/.test(t) ? '' : '.'}` : ''; };
/** "Tue, Dec 1, 2:00 PM EST" → "Tue, Dec 1, 2:00 PM" (the zone is said once on the page). Pure. */
const shortTime = (t: string) => String(t).replace(/\s+(?:E[SD]T|ET|C[SD]T|M[SD]T|P[SD]T|UTC)$/i, '').trim();

export interface SummaryIn {
  intent: string; theySaid: string; kind: 'reply' | 'followup'; followup: number; followupType: string;
  status: string | null; booksAt: string; bookedLine: string; gap: boolean; question: string; offered: string[]; bookingLink: boolean;
  nextFollowUp: string | null; pressed: string; hasDraft: boolean;
}
export interface Summary { said: string; next: string }

/** One line of what happened and one of what happens next, for a VA in plain English. Pure. */
export function summaryOf(o: SummaryIn): Summary {
  let said: string;
  if (o.kind === 'followup') said = o.followupType === 'Out of Office' ? 'They were out of office and should be back now.' : o.followupType && o.followupType !== 'No Response' ? `${sentence(`${intentWords(o.followupType)} earlier`)}` : 'No answer to our last email yet.';
  else said = o.theySaid ? sentence(o.theySaid) : sentence(`The prospect ${intentWords(o.intent)}`);
  let next = '';
  if (o.pressed) next = o.pressed === 'Skip' ? 'Skipped: nothing is sent.' : 'Sending now (within a minute).';
  else if (o.status === 'approve') {
    if (o.booksAt) next = `Send books ${shortTime(o.booksAt)} on the client's calendar, then sends the confirmation.`;
    else if (o.gap || o.question) next = `Echo needs a fact from you before this can go${o.question ? `: ${o.question.replace(/\s+/g, ' ').trim().slice(0, 160)}` : '.'}`;
    else if (o.offered.length >= 2) next = `Echo's draft offers ${shortTime(o.offered[0])} or ${shortTime(o.offered[1])}.`;
    else if (o.bookingLink) next = 'Echo\'s draft sends a booking link, not two times.';
    else if (o.kind === 'followup') next = `Echo's draft is follow-up ${o.followup || 1}.`;
    else next = 'Echo\'s draft answers them.';
  } else if (o.status === 'nodraft') next = 'No draft yet: Echo writes one within a few minutes.';
  else if (o.status === 'waiting') next = o.nextFollowUp ? 'We wrote last; Echo follows up on the date shown.' : 'We wrote last; no follow-up is planned.';
  else if (o.status === 'booked') next = o.bookedLine || 'A meeting is booked.';
  else if (o.status === 'handed') next = 'The client answers this one; Dulcy does not send here.';
  else if (o.status === 'closed') next = 'Closed: nothing more to send.';
  return { said, next };
}
