// HQ round 5 (Alex 2026-11-28): "In the overview, a little comment about what Atlas thought about the
// campaign." Atlas's take: 2-3 short sentences on how one campaign is doing, on its campaign page.
// Rule-based and pure (no AI call, nothing to cache): every number comes from the campaign's own row
// (Airtable Campaigns, synced from EmailBison) and the agency average; Atlas's own words come only from
// what he stored: his campaign plan (why he picked the move) and his newest Activity Log note on this
// campaign. Never invents a result: a missing number is left out, never guessed.
import { CAMPAIGN_LIMITS, STEP_OWNER, shortDate, type CampaignRow } from './campaigns.js';
import { dropOldRate, perfText, pool, type AgencyPerf } from '../campaign/perfText.js';

export interface TakePlan { id: number; move: string; why: string }
export interface TakeNote { when: string; event: string }
export interface TakeCtx {
  /** Agency interested ÷ sent (campaigns with 500+ sent), undefined when there is none. Compared, never shown (shown as emails per interested). */
  agencyRate: number | undefined;
  /** Agency emails per meeting booked (campaigns with 500+ sent whose meetings are known). */
  agencyPerMeeting?: number;
  /** Atlas's plan for this campaign (campaign_plans.plan), when he planned it. */
  plan?: TakePlan | null;
  /** Atlas's newest Activity Log note on this campaign or its list. */
  note?: TakeNote | null;
  now?: number;
}
export interface AtlasTake { lines: string[]; text: string; basis: 'plan' | 'note' | 'numbers'; source: string }

const DAY = 86_400_000;
/** An Activity Log note older than this is not "what Atlas thinks now". */
export const TAKE_NOTE_DAYS = 14;
const num = (x: number) => Math.round(x).toLocaleString('en-US');
const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const MOVE: Record<string, string> = { first_campaign: 'a first campaign', top_off: 'a top-off', new_vertical: 'a new vertical', new_offer_or_copy_test: 'a new offer or copy test' };
/** One sentence, at most n characters, cut at a word; ends with a period. Pure. */
export function sentence(t: string, n = 170): string {
  let x = String(t ?? '').replace(/\s+/g, ' ').trim();
  if (!x) return '';
  if (x.length > n) { x = x.slice(0, n - 1).replace(/\s+\S*$/, ''); x = `${x.replace(/[,;:.\s]+$/, '')}…`; }
  return /[.!?…]$/.test(x) ? x : `${x}.`;
}

/** One campaign's counts for judgeRate; replies / meetings null = UNKNOWN (never shown as 0). */
export interface JudgeIn { sent: number; interested: number; replies?: number | null; meetings?: number | null }
/**
 * The campaign against the agency average, in Alex's three numbers (2026-11-30: emails per interested
 * reply, emails per meeting, interested % of replies; never "% interested per email"). 500+ sent only;
 * past = a finished campaign (no next step). The bands are unchanged (1.25× / 0.9× / 0.6× the agency's
 * interested ÷ sent). Pure.
 */
export function judgeRate(c: JudgeIn, agencyRate: number | undefined, agencyPerMeeting?: number, past = false): string {
  const line = judgeNow(c, agencyRate, agencyPerMeeting);
  return past ? line.replace(/ A new vertical or a copy test is due\.$/, '').replace(/: the list or the offer is not landing\.$/, '.') : line;
}
function judgeNow(c: JudgeIn, agencyRate: number | undefined, agencyPerMeeting?: number): string {
  const { sent, interested } = c;
  if (sent < CAMPAIGN_LIMITS.minSentToJudge) return `Too early to judge: under ${num(CAMPAIGN_LIMITS.minSentToJudge)} emails sent.`;
  if (!interested && sent >= 1000) return `No interested reply after ${num(sent)} emails: the list or the offer is not landing.`;
  const agency: AgencyPerf = { perInterested: agencyRate ? Math.max(1, Math.round(1 / agencyRate)) : undefined, perMeeting: agencyPerMeeting };
  const perf = perfText(pool([c]), agency);
  if (!agencyRate) return `${perf.charAt(0).toUpperCase()}${perf.slice(1)}.`;
  const share = interested / sent / agencyRate;
  if (share >= 1.25) return `Well above the agency average: ${perf}.`;
  if (share >= 0.9) return `In line with the agency average: ${perf}.`;
  if (share >= CAMPAIGN_LIMITS.lowShare) return `A bit under the agency average: ${perf}.`;
  return `Well under the agency average: ${perf}. A new vertical or a copy test is due.`;
}

type Row = Pick<CampaignRow, 'group' | 'progress' | 'sent' | 'contacted' | 'totalLeads' | 'interested' | 'booked' | 'bounce' | 'flag' | 'needs' | 'now' | 'planned' | 'status'>
  & Partial<Pick<CampaignRow, 'replies' | 'bookedKnown'>> & { ended?: string };

/** Atlas's take on one campaign: 2-3 sentences. Pure. */
export function atlasTake(r: Row, ctx: TakeCtx): AtlasTake {
  const now = ctx.now ?? Date.now();
  const lines: string[] = [];
  const results = `${plural(r.interested, 'interested reply', 'interested replies')} and ${r.bookedKnown === false ? 'meetings UNKNOWN' : plural(r.booked, 'meeting')} from ${plural(r.sent, 'email')}`;
  const plan = ctx.plan && ctx.plan.why ? { ...ctx.plan, why: dropOldRate(ctx.plan.why) } : null;
  const judged: JudgeIn = { sent: r.sent, interested: r.interested, replies: r.replies ?? null, meetings: r.bookedKnown === false ? null : r.booked };
  const note = ctx.note && ctx.note.event && Number.isFinite(Date.parse(ctx.note.when)) && now - Date.parse(ctx.note.when) <= TAKE_NOTE_DAYS * DAY ? ctx.note : null;
  const planLine = plan ? sentence(`I planned it as ${MOVE[plan.move] ?? plan.move.replace(/_/g, ' ')}: ${plan.why}`) : '';
  const noteLine = note ? sentence(`My last note (${shortDate(note.when)}): ${note.event}`) : '';
  let extra: string[] = [];

  if (r.group === 'done') {
    const when = r.ended ? ` ${shortDate(r.ended)}` : '';
    lines.push(`${r.status === 'Inactive' ? 'Stopped' : 'Finished'}${when}: ${results}${r.contacted ? ` to ${plural(r.contacted, 'lead')}` : ''}, bounce ${pct(r.bounce)}.`);
    lines.push(r.sent >= CAMPAIGN_LIMITS.minSentToJudge ? judgeRate(judged, ctx.agencyRate, ctx.agencyPerMeeting, true) : `Under ${num(CAMPAIGN_LIMITS.minSentToJudge)} emails sent: too few to judge.`);
    extra = [planLine];
  } else if (r.group === 'live') {
    const used = Math.round(r.progress * 100);
    lines.push(!r.sent ? 'Live, but nothing sent yet.'
      : `${used}% of the list used${r.totalLeads ? ` (${num(r.contacted)} of ${num(r.totalLeads)} leads)` : ''}: ${results}.`);
    lines.push(r.bounce > CAMPAIGN_LIMITS.pause ? `Bounce is ${pct(r.bounce)}, over the 4% limit: it should be paused and the list checked.` : judgeRate(judged, ctx.agencyRate, ctx.agencyPerMeeting));
    const need = r.needs.find((x) => x.kind !== 'pause' && x.kind !== 'low');
    const weakBooking = r.bookedKnown !== false && r.interested >= 5 && r.booked < 0.2 * r.interested ? `Only ${num(r.booked)} of ${num(r.interested)} interested booked a meeting: Echo should push the follow-ups.` : '';
    extra = [need ? sentence(`Next: ${need.text}`) : '', weakBooking, r.planned ? 'The next campaign is already being planned.' : '', planLine, noteLine,
      r.bounce > CAMPAIGN_LIMITS.watch && r.bounce <= CAMPAIGN_LIMITS.pause ? `Bounce ${pct(r.bounce)} is over 2.5%: I keep watching it.` : '',
      'Nothing to change now: keep it sending.'];
  } else {
    lines.push(r.now ? sentence(`Not sending yet: it is at ${r.now.label}${r.now.note ? ` (${r.now.note})` : ''}`) : 'Not sending yet.');
    const need = r.needs[0];
    extra = [need ? sentence(need.text) : r.now ? `${STEP_OWNER[r.now.key]} has the next step.` : '', planLine, noteLine];
  }
  const more = extra.filter(Boolean);
  lines.push(...more.slice(0, Math.max(0, 3 - lines.length)));
  const used = lines.slice(0, 3);
  const basis: AtlasTake['basis'] = plan && used.includes(planLine) ? 'plan' : note && used.includes(noteLine) ? 'note' : 'numbers';
  const source = basis === 'plan' ? `From the campaign's numbers and Atlas's plan #${plan!.id}.` : basis === 'note' ? "From the campaign's numbers and Atlas's Activity Log note." : "From the campaign's numbers (Airtable, synced from EmailBison) and the agency average.";
  return { lines: used, text: used.join(' '), basis, source };
}
