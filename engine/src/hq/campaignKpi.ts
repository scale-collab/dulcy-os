// The rate pills of the old Airtable Campaign Center (Alex 2026-11-29: "our old Campaign Center looked so
// nice"). Each rate in the campaign table has a small pill under it: Bad, Not ideal, Average, Ideal, Good.
// The thresholds are NOT new: they are copied exactly from the Campaign Center interface Alex used,
// airtable/custom-elements/campaign-center/source.tsx, function kpiPresentation(). The Campaigns table has
// no rating formula field of its own (airtable/SCHEMA.md), so that interface code is the source.
// The rates are the Campaigns table's own formulas (airtable/SCHEMA.md):
//   Unique Replies %  = replies ÷ leads contacted × 100     (fldjZzJHEuIQoMUbb)
//   Bounced %         = bounced ÷ leads contacted × 100     (fldiLOzbllDI8mn7C)
//   Interested %      = interested ÷ replies × 100          (fldPx4lkp0XeXtamH)
//   Meetings Booked % = meetings ÷ interested × 100         (fldTFkLcWvTI5Zrex)
// Airtable's own value is used when the field has one; otherwise the same formula is worked out here.
// One difference on purpose: when the bottom number is 0 Airtable writes 0%, which would read "Bad"; here
// the rate is unknown (null), shown as "—" with no pill. Nothing is guessed. Pure; no reads.

export type KpiKind = 'reply' | 'bounce' | 'interested' | 'meeting';
export type KpiRating = 'Bad' | 'Not ideal' | 'Average' | 'Ideal' | 'Good';
/** Worst to best, as the old interface's labels array. */
export const KPI_RATINGS: KpiRating[] = ['Bad', 'Not ideal', 'Average', 'Ideal', 'Good'];
/**
 * The band edges in percent, worst first (kpiPresentation). Reply/interested/meeting: higher is better
 * (under the 1st edge = Bad, ..., the 4th edge and over = Good). Bounce: lower is better (under 1% = Good,
 * ..., 4% and over = Bad; matches RULES.md: over 4% = pause).
 */
export const KPI_EDGES: Record<KpiKind, [number, number, number, number]> = {
  reply: [1, 2, 3, 5],
  interested: [5, 10, 15, 20],
  meeting: [10, 20, 30, 40],
  bounce: [1, 2, 3, 4],
};

/** The pill for one rate (percent points, 3.05 = 3.05%). null rate = no pill. Pure. */
export function kpiRating(rate: number | null, kind: KpiKind): KpiRating | null {
  if (rate === null || !Number.isFinite(rate)) return null;
  const [a, b, c, d] = KPI_EDGES[kind];
  if (kind === 'bounce') return KPI_RATINGS[rate < a ? 4 : rate < b ? 3 : rate < c ? 2 : rate < d ? 1 : 0];
  return KPI_RATINGS[rate < a ? 0 : rate < b ? 1 : rate < c ? 2 : rate < d ? 3 : 4];
}

export interface KpiCell { count: number | null; rate: number | null; rating: KpiRating | null }
export interface CampaignKpis {
  replies: KpiCell; bounces: KpiCell; interested: KpiCell; meetings: KpiCell;
  /** Emails sent ÷ interested replies ("1 / 497"), null = no interested reply yet. */
  perPositive: number | null;
  /** Emails sent ÷ meetings ("1 / 4,144"), null = no meeting yet. */
  perMeeting: number | null;
}
export interface KpiInput {
  sent: number; contacted: number; replies: number; interested: number; booked: number;
  /** The Bounced count; null = the field is empty. */
  bounced: number | null;
  /** Airtable's own rate fields (percent points); null = empty. */
  replyRate: number | null; bounceRate: number | null; interestedRate: number | null; meetingRate: number | null;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
/** Airtable's value when it has one, else count ÷ base × 100 (2 decimals); null when the base is 0. */
const rateOf = (count: number | null, base: number, stored: number | null) =>
  !(base > 0) ? null : stored !== null && Number.isFinite(stored) ? stored : count === null ? null : round2((count / base) * 100);
const cell = (count: number | null, base: number, stored: number | null, kind: KpiKind): KpiCell => {
  const rate = rateOf(count, base, stored);
  return { count, rate, rating: kpiRating(rate, kind) };
};

/** Every rate cell of one campaign row. Pure. */
export function campaignKpis(x: KpiInput): CampaignKpis {
  return {
    replies: cell(x.replies, x.contacted, x.replyRate, 'reply'),
    bounces: cell(x.bounced, x.contacted, x.bounceRate, 'bounce'),
    interested: cell(x.interested, x.replies, x.interestedRate, 'interested'),
    meetings: cell(x.booked, x.interested, x.meetingRate, 'meeting'),
    perPositive: x.sent > 0 && x.interested > 0 ? Math.round(x.sent / x.interested) : null,
    perMeeting: x.sent > 0 && x.booked > 0 ? Math.round(x.sent / x.booked) : null,
  };
}
