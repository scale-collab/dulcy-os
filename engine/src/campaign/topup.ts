// Top-up readiness, from Alex's rules (rules/RULES.md, engine/PLAN.md decision 5):
//  - the interested rate (share of replies that are interested) of 15%+ is the main driver;
//  - but never on interested % alone when the reply rate is high (Alex 2026-12-02): above 6% replies, a campaign under
//    15% whose emails per interested reply is at or better than the benchmark (the agency's, else the client's) passes,
//    with a note that says why ("Reply rate 9.5% (high), so 9% of replies interested is still 1 interested per 380
//    emails (benchmark: 1 per 588)");
//  - bounce under 4% and reply rate 2%+ are targets: missing them is flagged to watch,
//    not an automatic fail.
// The old screen also offered top-ups only from 60% progress; that is reported, not enforced.
import { HIGH_REPLY_RATE } from './perfText.js';

export interface CampaignKpis {
  /** Interested replies as % of replies, e.g. 18 for 18%. */
  interestedRate: number;
  /** Replies as % of leads contacted. */
  replyRate?: number;
  bounceRate?: number;
  /** Campaign progress %, e.g. 64. */
  progress?: number;
  /** Emails sent per interested reply (lower is better); absent = unknown. */
  emailsPerInterested?: number;
  /** The benchmark emails per interested reply (the agency's, else the client's); absent = unknown. */
  benchmarkPerInterested?: number;
}

export interface Readiness { ok: boolean; reasons: string[]; watch: string[]; notes?: string[] }

const n0 = (x: number) => Math.round(x).toLocaleString('en-US');

export function topUpReadiness(k: CampaignKpis): Readiness {
  const reasons: string[] = [];
  const watch: string[] = [];
  const notes: string[] = [];
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const interested = num(k.interestedRate);
  const reply = num(k.replyRate);
  const per = num(k.emailsPerInterested);
  const bench = num(k.benchmarkPerInterested);
  if (interested === undefined) reasons.push('interested rate is unknown');
  else if (interested < 15) {
    const high = reply !== undefined && reply > HIGH_REPLY_RATE * 100;
    if (high && per !== undefined && bench !== undefined && per <= bench) {
      notes.push(`Reply rate ${reply}% (high), so ${interested}% of replies interested is still 1 interested per ${n0(per)} emails (benchmark: 1 per ${n0(bench)}): not weak`);
    } else {
      const why = !high ? '' : per === undefined ? ` (reply rate ${reply}% is high; emails per interested UNKNOWN)`
        : bench === undefined ? ` (reply rate ${reply}% is high; 1 interested per ${n0(per)} emails, benchmark UNKNOWN)`
          : ` (reply rate ${reply}% is high, but 1 interested per ${n0(per)} emails is worse than the benchmark 1 per ${n0(bench)})`;
      reasons.push(`interested rate ${interested}% of replies is under 15%${why}`);
    }
  }
  const bounce = num(k.bounceRate);
  if (bounce !== undefined && bounce >= 4) watch.push(`bounce ${bounce}% is 4% or more`);
  if (reply !== undefined && reply < 2) watch.push(`reply rate ${reply}% is under 2%`);
  const progress = num(k.progress);
  if (progress !== undefined && progress < 60) watch.push(`progress ${progress}% is under 60%`);
  return { ok: reasons.length === 0, reasons, watch, ...(notes.length ? { notes } : {}) };
}
