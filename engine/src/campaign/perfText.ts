// How Atlas and the engine SHOW campaign performance (Alex 2026-11-30): "Can we please stop with this
// 0.19% interested per email? I don't ever look at this. Make a note that interested is divided by the
// replies. But more importantly: number of emails sent per interested reply. And beyond that: number of
// emails sent per meeting booked. 0.19 vs 0.17 doesn't mean anything to me."
// Three numbers, always in this order, never "% interested per email":
//   1. Emails per interested reply  "1 interested per 526 emails (agency: 1 per 588)"   lower is better
//   2. Emails per meeting booked    "1 meeting per 2,900 emails (agency: 1 per 3,400)"  lower is better
//   3. Interested % of replies      "12% of replies interested (target 15%)"            interested ÷ replies
// Meetings or replies that cannot be read are "UNKNOWN", never 0. The move logic (campaignPlan.rate,
// recommendMove, the HQ "low interest" limits) still compares interested ÷ sent: emails per interested is
// just its inverse, so the thresholds and the moves do not change; only the wording does. Pure.

/** Interested ÷ replies target (RULES.md: 15%+ interested of replies). */
export const INTERESTED_OF_REPLIES_TARGET = 0.15;

/** One campaign's counts. replies / meetings: null or undefined = could not be read (UNKNOWN, never 0). */
export interface PerfIn { sent: number; interested: number; replies?: number | null; meetings?: number | null }
/** Counts pooled over campaigns; each rate only over the campaigns whose numbers are known. */
export interface PerfPool {
  sent: number; interested: number;
  /** null = no campaign had replies. */
  replies: number | null; repliesInterested: number;
  /** null = no campaign had meetings that could be read. */
  meetings: number | null; meetingsSent: number;
}
/** The agency's emails per interested reply and per meeting (undefined = not enough data). */
export interface AgencyPerf { perInterested?: number; perMeeting?: number }

const known = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x);
const fmt = (x: number) => Math.round(x).toLocaleString('en-US');

/** Adds campaigns up (only those with minSent+ emails sent). Pure. */
export function pool(cs: PerfIn[], minSent = 0): PerfPool {
  const ok = cs.filter((c) => c.sent >= minSent && c.sent > 0);
  const rep = ok.filter((c) => known(c.replies));
  const met = ok.filter((c) => known(c.meetings));
  return {
    sent: ok.reduce((a, c) => a + c.sent, 0), interested: ok.reduce((a, c) => a + c.interested, 0),
    replies: rep.length ? rep.reduce((a, c) => a + (c.replies as number), 0) : null, repliesInterested: rep.reduce((a, c) => a + c.interested, 0),
    meetings: met.length ? met.reduce((a, c) => a + (c.meetings as number), 0) : null, meetingsSent: met.reduce((a, c) => a + c.sent, 0),
  };
}

/** Emails sent for each one (whole emails, at least 1); undefined when there is none yet. Pure. */
export const emailsPer = (sent: number, n: number | null | undefined): number | undefined => (known(n) && n > 0 && sent > 0 ? Math.max(1, Math.round(sent / n)) : undefined);

/** The agency's emails per interested and per meeting (campaigns with minSent+ sent; 500 = the SOP's "enough to judge"). Pure. */
export function agencyPerf(cs: PerfIn[], minSent = 500): AgencyPerf {
  const p = pool(cs, minSent);
  return { perInterested: emailsPer(p.sent, p.interested), perMeeting: emailsPer(p.meetingsSent, p.meetings) };
}

/** "1 interested per 526 emails (agency: 1 per 588)". Pure. */
export function perInterestedText(p: Pick<PerfPool, 'sent' | 'interested'>, agency?: AgencyPerf): string {
  const a = agency?.perInterested ? ` (agency: 1 per ${fmt(agency.perInterested)})` : '';
  const per = emailsPer(p.sent, p.interested);
  return per ? `1 interested per ${fmt(per)} emails${a}` : `no interested reply in ${fmt(p.sent)} emails${a}`;
}
/** "1 meeting per 2,900 emails (agency: 1 per 3,400)"; "meetings: UNKNOWN" when they cannot be read. Pure. */
export function perMeetingText(p: Pick<PerfPool, 'meetings' | 'meetingsSent'>, agency?: AgencyPerf): string {
  if (!known(p.meetings)) return 'meetings: UNKNOWN';
  const a = agency?.perMeeting ? ` (agency: 1 per ${fmt(agency.perMeeting)})` : '';
  const per = emailsPer(p.meetingsSent, p.meetings);
  return per ? `1 meeting per ${fmt(per)} emails${a}` : `no meeting booked in ${fmt(p.meetingsSent)} emails${a}`;
}
/** "12% of replies interested (target 15%)"; interested ÷ replies. Pure. */
export function ofRepliesText(p: Pick<PerfPool, 'replies' | 'repliesInterested'>): string {
  const target = `target ${Math.round(INTERESTED_OF_REPLIES_TARGET * 100)}%`;
  if (!known(p.replies)) return `interested % of replies: UNKNOWN (${target})`;
  if (!p.replies) return `no replies yet (${target} of replies interested)`;
  if (p.replies < p.repliesInterested) return `interested % of replies: UNKNOWN (more interested than replies on record; ${target})`;
  return `${Math.round((p.repliesInterested / p.replies) * 100)}% of replies interested (${target})`;
}

/** The three lines, in Alex's order. Pure. */
export function perfLines(p: PerfPool, agency?: AgencyPerf): [string, string, string] {
  return [perInterestedText(p, agency), perMeetingText(p, agency), ofRepliesText(p)];
}
/** The three numbers on one line. Pure. */
export const perfText = (p: PerfPool, agency?: AgencyPerf, sep = '; ') => perfLines(p, agency).join(sep);

/**
 * Takes the old "client 0.19% interested per email vs agency 0.17%" wording out of a line Claude wrote
 * before 2026-11-30 (a stored plan's why_move). Pure.
 */
export function dropOldRate(t: string): string {
  return String(t ?? '')
    .replace(/\s*\(\s*client [\d.]+%\s*interested per email vs agency [\d.]+%\s*\)/gi, '')
    .replace(/\s*client [\d.]+%\s*interested per email vs agency [\d.]+%/gi, '')
    .replace(/\s+([:;,.])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}
