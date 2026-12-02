// How Atlas and the engine SHOW campaign performance (Alex 2026-11-30): "Can we please stop with this
// 0.19% interested per email? I don't ever look at this. Make a note that interested is divided by the
// replies. But more importantly: number of emails sent per interested reply. And beyond that: number of
// emails sent per meeting booked. 0.19 vs 0.17 doesn't mean anything to me."
// Two numbers (Alex 2026-12-02: "dead simple", replacing the three of 2026-11-30), always in this order, never a %:
//   1. Emails per interested reply  "1 interested per 526 emails (agency: 1 per 588)"   lower is better
//   2. Emails per meeting booked    "1 meeting per 2,900 emails (agency: 1 per 3,400)"  lower is better
// Interested % of replies is no longer SHOWN in results (cards, takes, plan text); it is still worked out for the
// top-up rule's decision (ofRepliesText, readInterest).
// Meetings or replies that cannot be read are "UNKNOWN", never 0. The move logic (campaignPlan.rate,
// recommendMove, the HQ "low interest" limits) still compares interested ÷ sent: emails per interested is
// just its inverse, so the thresholds and the moves do not change; only the wording does. Pure.

/** Interested ÷ replies target (RULES.md: 15%+ interested of replies). */
export const INTERESTED_OF_REPLIES_TARGET = 0.15;
/**
 * A reply rate above this is HIGH (Alex 2026-12-02, RULES.md: cold email averages ~2%, Dulcy usually sees 4-6%). With a
 * high reply rate, interested % of replies looks low only because so many more people replied: it is read next to the
 * reply rate, and the campaign is judged first by emails per interested reply and per meeting, never weak on it alone.
 */
export const HIGH_REPLY_RATE = 0.06;

/** One campaign's counts. replies / meetings: null or undefined = could not be read (UNKNOWN, never 0). */
export interface PerfIn { sent: number; interested: number; replies?: number | null; meetings?: number | null }
/** Counts pooled over campaigns; each rate only over the campaigns whose numbers are known. */
export interface PerfPool {
  sent: number; interested: number;
  /** null = no campaign had replies. */
  replies: number | null; repliesInterested: number;
  /** Emails sent by the campaigns whose replies are known (the reply rate's base; absent on older callers). */
  repliesSent?: number;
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
    replies: rep.length ? rep.reduce((a, c) => a + (c.replies as number), 0) : null, repliesInterested: rep.reduce((a, c) => a + c.interested, 0), repliesSent: rep.reduce((a, c) => a + c.sent, 0),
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
/** "9.5%" (one decimal, none when whole). */
const pct1 = (x: number) => { const v = Math.round(x * 1000) / 10; return `${Number.isInteger(v) ? v : v.toFixed(1)}%`; };
/** Replies ÷ emails sent of the campaigns whose replies are known; undefined = unknown. Pure. */
export function replyRateOf(p: Pick<PerfPool, 'replies'> & Partial<Pick<PerfPool, 'repliesSent'>>): number | undefined {
  return known(p.replies) && known(p.repliesSent) && p.repliesSent > 0 ? p.replies / p.repliesSent : undefined;
}
/**
 * The interested % of replies read next to a HIGH reply rate (Alex 2026-12-02): "Reply rate 9.5% (high), so 9% of replies
 * interested is still 1 interested per 380 emails (agency: 1 per 588)". "still" only when emails per interested is at or
 * better than the agency's. '' when the reply rate is not high or cannot be read. Pure.
 */
export function highReplyText(p: Pick<PerfPool, 'replies' | 'repliesInterested'> & Partial<Pick<PerfPool, 'repliesSent'>>, agency?: AgencyPerf): string {
  const rr = replyRateOf(p);
  if (rr === undefined || rr <= HIGH_REPLY_RATE || !p.replies || p.replies < p.repliesInterested) return '';
  const share = Math.round((p.repliesInterested / p.replies) * 100);
  const per = emailsPer(p.repliesSent as number, p.repliesInterested);
  const a = agency?.perInterested ? ` (agency: 1 per ${fmt(agency.perInterested)})` : '';
  const still = per && agency?.perInterested && per <= agency.perInterested ? 'still ' : '';
  return `Reply rate ${pct1(rr)} (high), so ${share}% of replies interested is ${per ? `${still}1 interested per ${fmt(per)} emails${a}` : `no interested reply in ${fmt(p.repliesSent as number)} emails${a}`}`;
}
/** "12% of replies interested (target 15%)"; interested ÷ replies; with a high reply rate, read next to it (highReplyText). Pure. */
export function ofRepliesText(p: Pick<PerfPool, 'replies' | 'repliesInterested'> & Partial<Pick<PerfPool, 'repliesSent'>>, agency?: AgencyPerf): string {
  const target = `target ${Math.round(INTERESTED_OF_REPLIES_TARGET * 100)}%`;
  if (!known(p.replies)) return `interested % of replies: UNKNOWN (${target})`;
  if (!p.replies) return `no replies yet (${target} of replies interested)`;
  if (p.replies < p.repliesInterested) return `interested % of replies: UNKNOWN (more interested than replies on record; ${target})`;
  return highReplyText(p, agency) || `${Math.round((p.repliesInterested / p.replies) * 100)}% of replies interested (${target})`;
}

/**
 * The results, dead simple (Alex 2026-12-02, replaces the three numbers of 2026-11-30): ONLY emails per interested reply
 * and emails per meeting booked, e.g. "1 interested per 250 emails · 1 meeting per 1,000 emails". No percentage (no
 * interested % of replies) is shown in results; ofRepliesText / readInterest stay for the top-up rule's decision only. Pure.
 */
export function perfLines(p: PerfPool, agency?: AgencyPerf): [string, string] {
  return [perInterestedText(p, agency), perMeetingText(p, agency)];
}

/** One campaign's counts for readInterest. replies null / undefined = could not be read. */
export interface InterestIn { sent: number; interested: number; replies?: number | null }
/** How to read a campaign's interested % of replies (Alex 2026-12-02). */
export interface InterestRead {
  /** Interested ÷ replies (0-1); undefined = unknown. */
  share?: number;
  /** Replies ÷ emails sent (0-1); undefined = unknown. */
  replyRate?: number;
  /** The reply rate is above HIGH_REPLY_RATE (6%). */
  high: boolean;
  /** Emails per interested reply, and the benchmark it is compared with (the agency's, else the client's). */
  perInterested?: number; benchmark?: number;
  /** Interested % of replies is under the 15% target. */
  underTarget: boolean;
  /** Under the 15% target but NOT weak: the reply rate is high and emails per interested is at or better than the benchmark. */
  okByEmails: boolean;
  /** The plain line for a high reply rate (highReplyText); '' otherwise. */
  text: string;
}
/**
 * Alex 2026-12-02: "if our reply rate is like 9-10% and the interest rate is only 9%, technically the interest rate is a
 * lot more because of the fact that they're so high replies… so it doesn't think that campaign is a bust". A campaign under
 * the 15% line is never weak on interested % alone when its reply rate is above 6% and its emails per interested reply is
 * at or better than the benchmark (the agency's, else the client's). Pure.
 */
export function readInterest(c: InterestIn, benchmarkPerInterested?: number): InterestRead {
  const replies = known(c.replies) ? c.replies : null;
  const share = replies && replies >= c.interested ? c.interested / replies : undefined;
  const replyRate = replies !== null && c.sent > 0 ? replies / c.sent : undefined;
  const high = replyRate !== undefined && replyRate > HIGH_REPLY_RATE;
  const perInterested = emailsPer(c.sent, c.interested);
  const benchmark = known(benchmarkPerInterested) && benchmarkPerInterested > 0 ? Math.round(benchmarkPerInterested) : undefined;
  const underTarget = share !== undefined && share < INTERESTED_OF_REPLIES_TARGET;
  const okByEmails = underTarget && high && perInterested !== undefined && benchmark !== undefined && perInterested <= benchmark;
  const text = highReplyText({ replies, repliesInterested: c.interested, repliesSent: c.sent }, { perInterested: benchmark });
  return { share, replyRate, high, perInterested, benchmark, underTarget, okByEmails, text };
}
/** The three numbers on one line. Pure. */
export const perfText = (p: PerfPool, agency?: AgencyPerf, sep = '; ') => perfLines(p, agency).join(sep);

/**
 * Takes the old "client 0.19% interested per email vs agency 0.17%" wording out of a line Claude wrote
 * before 2026-11-30 (a stored plan's why_move). Pure.
 */
export function dropOldRate(t: string): string {
  return cleanOldRates(t).replace(/\s+([:;,.])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}
/** dropOldRate without joining lines: the "client x% vs agency y%" bracket dropped, then rewriteOldRates. Pure. */
export function cleanOldRates(t: string): string {
  return rewriteOldRates(String(t ?? '')
    .replace(/[ \t]*\(\s*client [\d.]+%\s*interested per email vs agency [\d.]+%\s*\)/gi, '')
    .replace(/[ \t]*client [\d.]+%\s*interested per email vs agency [\d.]+%/gi, ''));
}

/** Emails per interested from an old "% per email" rate ("0.17" → 588); undefined when not a rate. */
const perFromPct = (pct: string) => { const x = Number(String(pct).replace(/,/g, '')); return x > 0 && x < 100 ? Math.max(1, Math.round(100 / x)) : undefined; };
/** A bare rate after a verb: "current 0.10%", "hit 0.28% on 719", "ran 0.2% interested" (2026-12-02). */
const BARE_RATE = /\b(current(?:ly)?|hit|hits|ran|runs|did|got|gets|was|is|at|beat|beats|vs\.?|versus|from|to|around|about|only|averag(?:e|ed|es|ing))\s+(?:~\s*)?([\d]*\.?\d+)\s*%(\s+interested(?:\s+rate)?)?(\s+on\s+([\d,]*\d)(?:\s+(?:emails?|sent|sends?))?)?(?![\w%])/gi;
/** The old third results number as a list item ("; 12% of replies interested (target 15%)", "; Reply rate 8% (high), so 10% of
 *  replies interested is 1 interested per 125 emails (agency: 1 per 100)", "; interested % of replies: UNKNOWN (target 15%)"). */
const OLD_THIRD_NUMBER = /\s*[;·]\s*(?:(?:Reply rate [\d.]+% \(high\), so )?\d+(?:\.\d+)?% of replies interested(?: \(target \d+%\)| is (?:still )?(?:1 interested per [\d,]+ emails|no interested reply in [\d,]+ emails)(?: \((?:agency|benchmark): 1 per [\d,]+\))?)?|interested % of replies: UNKNOWN \([^()]*\)|no replies yet \(target \d+% of replies interested\))/g;
/** "34% of replies interested", "34% of replies were interested (12 of 35)", "34% interested of replies" (+ an optional "(target 15%)"). */
const OF_REPLIES = /(\b(?:hit|hits|got|had|ran|with|at)\s+)?(\d+(?:\.\d+)?)\s*%\s+(?:of\s+(?:the\s+|all\s+)?(?:unique\s+)?replies\s+(?:were\s+|was\s+)?interested|interested\s+(?:of|from)\s+(?:the\s+)?replies)(?:\s*\((\d[\d,]*)\s+of\s+([\d,]+)\))?(?:\s*\(target\s+\d+%\))?/gi;
/** "interested rate of 34% of replies", "interested % of replies: 12%". */
const INTERESTED_PCT_OF_REPLIES = /(\b(?:hit|hits|got|had|ran|with)\s+)?(?:an?\s+)?interested\s+(?:rate\s+)?(?:%\s+)?(?:of\s+replies\s*:?\s*\d+(?:\.\d+)?\s*%|(?:of|at|was|is)\s+\d+(?:\.\d+)?\s*%\s+of\s+replies)(?:\s*\(target\s+\d+%\))?/gi;
/** What follows a rate that is not emails → interested (a reply, bounce, open… rate or a share of replies). */
const NOT_INTERESTED_AFTER = /^\s*(?:of\s+(?:the\s+|all\s+)?(?:repl|respon|compan|lead|contact|list)|(?:reply|replies|response|bounce|bounced|open|click|positive|unsub|spam|complain|placement|deliver|growth|margin|conversion|ctr|share)\b)/i;
/** The same clause before it names another kind of rate. */
const NOT_INTERESTED_BEFORE = /\b(?:repl\w*|respon\w*|bounc\w*|open\w*|click\w*|unsub\w*|spam|complain\w*|placement|deliverab\w*|positive|growth|grew|revenue|margin|conversion|ctr|share|tax|fee|discount|interest rate|of replies)\b/i;
const OLD_PER_EMAIL = /([\d]*\.?\d+)\s*%\s*(?:interested\s+)?(?:rate\s+)?per\s+(?:emails?|sends?)(?:\s+sent)?(?![\w-])/gi;
/**
 * Rewrites the old "x.xx% per email" / "x% interested per email" / "N interested per 1,000 sent" wording in text Claude
 * wrote before 2026-11-30 (a stored plan's move_why, thesis, learned bullets, take) into emails per interested reply, at
 * render time; the stored text is never changed (Alex 2026-11-30 / 2026-12-02: "stop with this 0.19% interested per
 * email"). "Generic Emails sent 4,914 for 23 interested (0.47% per email)… agency average of 0.17%" → "… sent 4,914 for
 * 23 interested (1 interested per 214 emails)… agency average of 1 interested per 588 emails". An agency or average
 * percentage is rewritten only in text that had the old per-email wording, and only when it is under 2% (a reply rate or
 * an interested % of replies is never touched). Pure.
 */
export function rewriteOldRates(t: string): string {
  let s = String(t ?? '');
  const before = s;
  // "sent 4,914 for 23 interested (0.47% per email)": the exact emails per interested from the counts.
  s = s.replace(/(sent\s+([\d,]+)\s+(?:emails?\s+)?for\s+([\d,]+)\s+interested(?:\s+repl(?:y|ies))?\s*)\(\s*[\d.]+\s*%\s*(?:interested\s+)?(?:rate\s+)?per\s+(?:emails?|sends?)\s*\)/gi,
    (_m, head: string, sent: string, int: string) => { const n = Number(sent.replace(/,/g, '')) / Number(int.replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? `${head}(1 interested per ${fmt(Math.max(1, n))} emails)` : `${head}`; });
  // "2.1 interested per 1,000 sent" → "1 interested per 476 emails".
  s = s.replace(/([\d]*\.?\d+)\s+interested(?:\s+repl(?:y|ies))?\s+per\s+1,?000(?:\s+(?:emails?|sends?))?(?:\s+sent)?/gi,
    (m, x: string) => { const v = Number(x); return v > 0 ? `1 interested per ${fmt(1000 / v)} emails` : m; });
  // "0.47% per email", "0.19% interested per email", "0.2% interested rate per email".
  s = s.replace(OLD_PER_EMAIL, (m, x: string) => { const per = perFromPct(x); return per ? `1 interested per ${fmt(per)} emails` : m; });
  // Atlas's older takes (2026-12-02): "9 interested from 7,712 sent (0.12%)", "7 from 9,122 (0.08%)".
  s = s.replace(/(\b\d[\d,]*\s+(?:interested\s+)?(?:from|of)\s+([\d,]+)(?:\s+(?:sent|emails?|sends?))?\s*)\(\s*[\d.]+\s*%\s*\)/gi,
    (m, head: string, sent: string) => { const int = Number(String(head.match(/^\d[\d,]*/)?.[0] ?? '').replace(/,/g, '')); const n = Number(sent.replace(/,/g, '')) / int; return int > 0 && Number.isFinite(n) ? `${head}(1 interested per ${fmt(Math.max(1, n))} emails)` : m; });
  // "ran 0.36% (4 of 1,124)", "0.28% interested on Direct (7 of 2,461)": the rate becomes emails per interested.
  s = s.replace(/([\d]*\.?\d+)\s*%((?:\s+interested)?(?:\s+on\s+[A-Za-z][\w/&-]*(?:\s+[A-Za-z][\w/&-]*)?)?)\s*\((\d[\d,]*)\s+of\s+([\d,]+)\)/gi,
    (m, x: string, mid: string, int: string, sent: string, at: number, all: string) => { if (/(?:repl|bounce|open)\w*\s*(?:rate)?\s*(?:of|at|was|is)?\s*:?\s*$/i.test(all.slice(Math.max(0, at - 24), at))) return m; const v = Number(x); const n = Number(sent.replace(/,/g, '')) / Number(int.replace(/,/g, '')); return v < 2 && Number.isFinite(n) && n > 0 ? `1 interested per ${fmt(Math.max(1, n))} emails${mid.replace(/^\s+interested/i, '')} (${int} of ${sent})` : m; });
  // "the 0.17% agency average", "vs 0.17% average", "above the 0.17% agency average".
  s = s.replace(/([\d]*\.?\d+)\s*%\s+(agency\s+)?average\b/gi, (m, x: string) => { const v = Number(x); const per = perFromPct(x); return per && v < 2 ? `agency average of 1 interested per ${fmt(per)} emails` : m; });
  // 2026-12-02 (Alex: "This should beat Human's current 0.10%…", "the generic version hit 0.28% on 719 before bounce"):
  // a bare per-email rate under 2% after a verb ("current", "hit", "ran", "at"…) becomes emails per interested; with
  // "on <sent>" the interested count is worked out when it gives back the same rate ("2 of 719"), else 100 ÷ rate.
  s = s.replace(BARE_RATE, (m, cue: string, x: string, _int: string | undefined, onPart: string | undefined, sent: string | undefined, at: number, all: string) => {
    const v = Number(x);
    if (!(v > 0 && v < 2)) return m;
    if (NOT_INTERESTED_AFTER.test(all.slice(at + m.length, at + m.length + 30))) return m;
    const clause = all.slice(Math.max(0, at - 60), at).split(/[.;:!?\n(]/).at(-1) ?? '';
    if (NOT_INTERESTED_BEFORE.test(clause)) return m;
    const verb = /^hits?$/i.test(cue) ? 'got' : cue;
    const n = sent ? Number(sent.replace(/,/g, '')) : 0;
    if (n > 0) {
      const got = Math.round((v * n) / 100);
      const decimals = (x.split('.')[1] ?? '').length;
      if (got >= 1 && Math.abs((got / n) * 100 - v) <= 0.5 * 10 ** -decimals + 1e-9) return `${verb} 1 interested per ${fmt(100 / v)} emails (${got} of ${sent})`;
      return `${verb} 1 interested per ~${fmt(100 / v)} emails${onPart ?? ''}`;
    }
    return `${verb} 1 interested per ${fmt(100 / v)} emails`;
  });
  // Results are two numbers only (Alex 2026-12-02): an interested % of replies is not shown. "hit 34% of replies
  // interested (12 of 35)" → "got 12 of 35 replies interested"; with no counts the % is dropped: "got interested replies".
  // The old third number in a stored list ("…; 12% of replies interested (target 15%)") goes as a whole item.
  s = s.replace(OLD_THIRD_NUMBER, '');
  s = s.replace(OF_REPLIES, (_m, verb: string | undefined, _x: string, int: string | undefined, of: string | undefined) => {
    const v = verb ? `${/^hits?$/i.test(verb.trim()) ? 'got' : verb.trim()} ` : '';
    return int && of ? `${v}${int} of ${of} replies interested` : `${v}interested replies`;
  });
  s = s.replace(INTERESTED_PCT_OF_REPLIES, (_m, verb: string | undefined) => `${verb ? `${verb.trim()} ` : ''}interested replies`);
  if (s === before) return s;
  // The agency average written as a per-email percentage in the same text: "agency average of 0.17%", "agency 0.17%".
  s = s.replace(/(agency(?:'s)?(?:\s+average)?(?:\s+rate)?(?:\s+(?:of|at|is|was))?\s*:?\s*)([\d]*\.?\d+)\s*%(?!\s*(?:of\s+replies|reply|repl))/gi,
    (m, head: string, x: string) => { const v = Number(x); const per = perFromPct(x); return per && v < 2 ? `${head}1 interested per ${fmt(per)} emails` : m; });
  return s;
}
