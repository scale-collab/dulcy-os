// Campaign creation, part 1 (Alex 2026-11-25): Atlas plans a client's next campaign by itself.
//   Trigger: a client's running campaign passes 60% sent, or a new paying client has no campaign yet.
//   1. atlas.plan: reads the client (offer, client file), its past campaigns (email → interested
//      rate vs the agency average), interested and objection replies; picks the move with Alex's SOP
//      (top off / same offer new vertical / new offer or copy test) and writes the thesis (ICP, pain,
//      dream outcome, proof, structure, 2 angles). Creates the Lead List + Campaign records and presses
//      Generate Filters on the Lead List (the same button Alex presses; the bridge runs it).
//   2. campaign.pipeline (every few minutes): after the filters, runs Check TAM (leadlist.tam: the
//      free count of the saved filters, written to TAM Check; Alex 2026-11-28), then presses Run
//      Company Sample (first 100, about $1); after the sample, posts approval 1 (plan + ICP + sample).
//   3. ✅ (campaign.plan_approved): ticks Company Sample Approved and presses Expand Companies to the
//      first pull, sized by yield math (goal ÷ expected leads per company × 1.2, capped by the TAM;
//      Alex 2026-11-30, leadlist/ladder.ts).
//      ❌: nothing more is spent; the plan is closed.
//   4. The list ladder (Alex, 2026-11-28 / 11-30; leadlist/ladder.ts): after each pull's contacts +
//      verify the pipeline measures the real yield (verified leads per usable company) and pulls only
//      the shortfall in one go (shortfall ÷ yield × 1.2) until the goal (2,000+ for a test; as many as
//      possible for a proven audience) or the TAM; a test past 4,000 companies asks Alex first.
// Nothing is sent to anyone and nothing is launched here. Credits spent before approval: the
// filters and first-100 sample only (Alex: approve before credits go to the full list).
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createClaude } from '../providers/claude.js';
import type { Config } from '../config.js';
import { bisonForTeam } from '../providers/emailbison.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { EMAILS, EF, val } from './emailsFields.js';
import { readKnowledge, clientFileFor } from './knowledge.js';
import { clientDocsFor } from '../hq/clientDocsAgent.js';
import { LEAD_LISTS, F, FILTER_CLIENT_FIELDS } from '../airtable/bridge.js';
import { SEG_PROVIDERS } from '../campaign/mailSystem.js';
import { segExcludeFields, segFromBrief, standingSegRules, withoutMailExclusions } from '../leadlist/segFilter.js';
// Kept here, not imported from airtable/campaignBuild (that module imports the stage list: import loop).
const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const LL = { whichCampaign: 'fldepbn71awSjmZPV', qa: 'fldUB4WsLi5kq6rUy', fileName: 'fldlOo9lL9jvvhGo9' } as const;
/** A plan stopped because its list failed Automated QA (the QA job itself finished, so Engine Status is Done). */
export const QA_FAILED_PREFIX = 'QA failed';
import { logActivity } from '../activity.js';
import { recordHandoff } from '../hq/handoffs.js';
import { chatHandoff, handoffText } from '../hq/cardChat.js';
import { campaignsOnTheWay, plansInProgress } from '../campaign/siblings.js';
import { enqueue } from '../queue.js';
import { STAGES } from '../stages/index.js';
import { CC, copyBlocks, copyNote, enrichmentRequest, sequenceFields, type CopyT } from './scribe.js';
import { AP, approvalRound, approvedSequenceUpdate, clientApprovedWaiting, PREPARE_READ, spintaxPress } from '../campaign/approvedPrepare.js';
import { DULCY_WS, reviewPath, SKIP_NOTE, draftFreeEmail, type ReviewPath, type EmailDraft, type Prospect } from './freeCampaign.js';
import { MIN_LEADS, TRUST_LEADS, expectedYield, goalLabel, ladderGoal, nextRung, planAudienceText, startLadder, twoWeekLeads, yieldTable, TEST_APPROVED_COMPANIES, TWO_WEEK_DAYS, sendingWhy, type LadderState, type SendCapacity, type YieldEstimate } from '../leadlist/ladder.js';
import { mergeSignals, signalsFromText, signalsLine, type SignalResult, type SignalSpec } from '../leadlist/signals.js';
import { planRequirements, requirementResults, requirementsLine, toCheck, type Requirement, type RequirementResult } from '../leadlist/requirements.js';
import { checkCounts, requirementNotes } from '../leadlist/requirementStore.js';
import { OFFER_LOOKED, isUnknown, leadMaxClient, listHistory, offerFor, pastProof, pastSentCopy, completeCutQuotes, hasFullQuote, dropCutNotes, proofFor, recordListActuals, sendCapacity, freshSizing, withPlanShare, inboxPick, type Found, type SendOptions } from './planFacts.js';
import { clientSiteText } from './scribe.js';
import { loadSettings } from './settings.js';
import { inboxTarget } from '../campaign/rules.js';
import { campaignSenderState, gmgSender, senderOfEmail, splitParents } from '../campaign/senderState.js';
import { onboardingIsOn } from '../instant/jobs.js';
import { agencyPerf, dropOldRate, perfLines, perfText, pool, cleanOldRates } from '../campaign/perfText.js';
import { alexVoice } from './alexVoice.js';
import { BUSINESS_PHONE_PROMPT, phonesKind, wantsBusiness, wantsMobile, type PhonesKind } from '../leadlist/phones.js';
import { rulesFor } from './rulesDigest.js';
import { excludedText, listSourceFrom, LIST_SOURCE_LABEL, EXCLUDE_REASONS, INTERESTED_STATUSES, DEFAULT_QUIET_DAYS, type ListSource, type SourceOpts } from '../leadlist/listSource.js';
/** Lead List "Custom Variables Requested" (plain-English enrichment request). */
const LL_CUSTOM_VARS = 'fldTYRjTrpVW27tmG';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const CAMPAIGN_THESIS = 'fldlixHfhzrd7nuSc';
export const CP = {
  name: 'fldSsb4QjS9UyvKhj', client: 'fldl5bZ644djPsBmN', status: 'fldZABZwE9SmnwMv3', progress: 'fldGM1f8fNNu6ODo2', sent: 'fldDmaS8NZF3j0ZBY',
  replies: 'fldqSxElCOm0QN4kh', interested: 'fldSRXRCC0x2AhX9h', bounced: 'fld3MHVEqXgHimKom', thesis: CAMPAIGN_THESIS, canNewOffer: 'fldbp5hFeZSKg8ZJT', leadList: 'fld5weZ6ED31dBlaz',
  /** Meetings Booked (number, synced from EmailBison by Make); empty = UNKNOWN, never 0. */
  meetings: 'fldoUuw5JDk0L264W',
} as const;
const num = (x: unknown) => { const n = Number(val(x)); return Number.isFinite(n) ? n : 0; };
const prog = (x: unknown) => { const p = num(x); return p > 1 ? p / 100 : p; };
/** A number field that may be empty: empty = null (UNKNOWN). */
const numOrNull = (x: unknown) => { if (x === undefined || x === null || val(x) === '') return null; const n = Number(val(x)); return Number.isFinite(n) ? n : null; };

// ---------- The move (Alex's SOP, in code so the numbers are exact) ----------
export interface CampaignStat {
  id: string; name: string; client: string; sent: number; interested: number; progress: number; status: string; canNewOffer: boolean;
  /** Unique Replies and Meetings Booked; null/undefined = could not be read (shown as UNKNOWN, never 0). */
  replies?: number | null; meetings?: number | null;
}
export type Move = 'first_campaign' | 'top_off' | 'new_vertical' | 'new_offer_or_copy_test';
/** Email → interested rate, only on campaigns with enough sends to judge (500+). The moves compare this; it is SHOWN as emails per interested reply (perfText.ts, Alex 2026-11-30). */
export const rate = (cs: CampaignStat[]) => { const ok = cs.filter((c) => c.sent >= 500); const s = ok.reduce((a, c) => a + c.sent, 0); return s ? ok.reduce((a, c) => a + c.interested, 0) / s : undefined; };
/**
 * SOP "When to top off, rebuild, or pivot": near or above the agency average → top off; 40%+ below →
 * same offer, new vertical; underperforming and locked in (no new verticals left) → new offer or copy test.
 */
export function recommendMove(client: CampaignStat[], all: CampaignStat[], lockedIn = false): { move: Move; clientRate?: number; agencyRate?: number; why: string; numbers?: string[] } {
  const agencyRate = rate(all); const clientRate = rate(client);
  if (clientRate === undefined || agencyRate === undefined) return { move: 'first_campaign', clientRate, agencyRate, why: 'No campaign with 500+ emails sent yet: build the first campaign from the offer and the client file.' };
  // Shown as emails per interested reply, emails per meeting, interested % of replies (Alex 2026-11-30); the
  // thresholds below still compare the same interested ÷ sent rate, so the moves are unchanged.
  const numbers = perfLines(pool(client, 500), agencyPerf(all));
  const vs = `client: ${numbers.join('; ')}`;
  if (clientRate >= 0.7 * agencyRate) return { move: 'top_off', clientRate, agencyRate, numbers, why: `At or near the agency average (${vs}): top off with lookalikes of the companies that replied.` };
  if (clientRate >= 0.6 * agencyRate) return { move: 'top_off', clientRate, agencyRate, numbers, why: `30 to 40% below the agency average (${vs}): FLAGGED. Still a top-off, but watch it; at 40%+ below it becomes a new vertical.` };
  if (!lockedIn) return { move: 'new_vertical', clientRate, agencyRate, numbers, why: `40%+ below the agency average (${vs}): same offer, new vertical, as a fresh campaign.` };
  return { move: 'new_offer_or_copy_test', clientRate, agencyRate, numbers, why: `Underperforming (${vs}) and locked into one industry: new offer if the client can create one, otherwise copy and angle tests.` };
}

// ---------- What Claude writes ----------
export const Plan = z.object({
  move: z.enum(['first_campaign', 'top_off', 'new_vertical', 'new_offer_or_copy_test']).describe('Use the recommended move unless the evidence clearly says otherwise; then say why in why_move'),
  why_move: z.string().describe('Plain words, with the numbers'),
  campaign_name: z.string().describe('Format: [CLIENT] ICP - FILTERS - SOURCE (ANGLE), e.g. "[Lead Flo] US Landscaping Cos, 11-200 Empl - DiscoLike (Missed Calls)". Never "Direct Only" / "Generic" in the name: the build adds " - Direct Emails" / " - Generic Emails" when it splits (Alex 2026-12-07); say direct-only in targeting.'),
  icp: z.string().describe('Who exactly: industry, size, geography, situation'),
  targeting: z.string().describe('One sentence for the DiscoLike filter generator: which companies qualify and which to exclude'),
  persona: z.string().describe('Titles to keep and to cut. Always keep owners, founders, partners, C-suite, presidents, and VPs / directors / heads of marketing AND of sales or business development (they can refer us to the owner, Alex 2026-12-04), unless the client asked to cut a role; cut entry / mid level and generic inboxes'),
  pain: z.string().describe('One problem only'),
  dream_outcome: z.string().describe('Money, time or status'),
  proof: z.string().describe('The strongest proof in the client facts given (client file, portal documents, the client\'s website, past approved copy): quote the exact result line, then its source in brackets, e.g. "781 interested leads in 5 months (client website: twentywest.com/case-studies)". Search all of them first. Only if none has one: "NONE FOUND: looked in <each place>" (never invent)'),
  offer: z.string().optional().describe('Always fill it. The offer this campaign makes, in one short line: Alex\'s brief, else the client\'s offer fields (Cold Traffic Offer / Front End Offer(s)), else the last approved campaign\'s offer given below (never invented). Only if all are empty: "NONE FOUND"'),
  structure: z.enum(['Question → Proof → CTA', 'Offer → Proof → CTA']),
  angles: z.array(z.object({ name: z.string(), tests: z.enum(['USP', 'pain point', 'solution angle', 'proof', 'offer']), hypothesis: z.string() })).describe('Exactly 2 Email-1 angles in the same direction that test something meaningful'),
  objections_to_preempt: z.array(z.string()).describe('Recurring objections from the replies to answer earlier in the sequence'),
  lead_goal: z.number().int().describe('What THIS market can give in final (verified) leads, only when the industry guide, the TAM history below or a very targeted list (past interested leads, a narrow niche) says it is small, e.g. 2500 for vocational schools. 0 when not known. The engine aims for 2 weeks of sending and caps it at this (Alex 2026-11-30, RULES.md "Campaign list goals"); never a fixed number, never a minimum.'),
  goal_why: z.string().optional().describe('With lead_goal: a few words on why the market is that size, e.g. "vocational schools: a 2K-3K market", "past interested leads only". Empty when lead_goal is 0.'),
  inboxes_for_campaign: z.number().int().optional().describe('How many of the client\'s healthy inboxes THIS campaign gets (Alex 2026-12-02), decided like a person would: the client\'s inboxes, its running and planned campaigns, which is the main offer / biggest industry. The list goal = this x daily sends x 10 business days ÷ steps. 0 = no view (the engine splits evenly).'),
  inboxes_why: z.string().optional().describe('ONE line: why this many inboxes, e.g. "most of the 218 stay on the marketing-agency campaigns; this manufacturers test gets 75".'),
  questions_for_alex: z.array(z.string()).describe('Only what blocks the plan. Name exactly what is missing and where you looked (e.g. "A result for manufacturers: none in the client file or the offer on the client record"); never a vague "it is not in the client file"'),
  requirements: z.array(z.object({
    text: z.string().describe('One requirement as Alex wrote it, e.g. "Shopify store", "1,000+ reviews", "active Meta ads"'),
    hard: z.boolean().describe('true ONLY when the brief names it as what the company must be or must have (e.g. "Shopify brands" = Shopify is hard). Ad pixels / active ads and review counts are soft (checked and preferred, never a cut by themselves) unless Alex says "must" or "only"'),
    filterable: z.boolean().describe('true when DiscoLike can filter it by technology (Shopify, Meta/Facebook pixel, Google Ads tag, TikTok pixel); false for review counts and anything else'),
  })).optional().describe('Requirements are filters (Alex 2026-12-02): ONLY what Alex\'s brief or changes name as a requirement beyond the usual industry, country, size and revenue targeting (a platform, an ad pixel / active ads, a review count…). A word that is only mentioned, an example or an exclusion ("not Shopify", "e.g. Shopify") is NOT a requirement. Keep it short: every extra requirement shrinks the list. Empty when there is none.'),
  exclude_mail_systems: z.array(z.enum(SEG_PROVIDERS)).optional().describe('Only when Alex\'s brief or changes ask to leave out leads on some mail systems (e.g. "exclude custom mail servers" → ["Custom Mail Server"]; "no Mimecast" → ["Mimecast"]); the Lead List gets SEG Rule = Exclude Selected with these SEG Providers. Otherwise leave it empty.'),
  // Approval 1 (Alex 2026-11-30, round 3: "what did we learn" instead of the wordy "where we're going").
  // The campaign thesis (Alex 2026-11-30: "your plan tells me nothing"): a short go-to-market case, plain words.
  learned: z.array(z.string()).optional().describe('What we learned, 1-3 short bullets built from ALL the replies given below (not "1 interested, 1 meeting"): what interested people said; what not-interested people said (objections, timing, "already have someone"); which industries and titles answered best. Quote the pattern, with a count when the replies show one (e.g. "6 of 10 interested replies came from app studios"). Never invented. Empty for a first campaign.'),
  move_why: z.string().optional().describe('ONE line: why this move (top up / new campaign / new offer), e.g. "vocational schools still reply best and ~2,400 lookalikes are left". Plain words, no brackets.'),
  thesis_why: z.string().optional().describe('Campaign thesis, 1-2 short sentences: top up the audience that worked, or a new campaign from scratch, and WHY (from what we learned).'),
  who_plain: z.string().optional().describe('ICP, precisely, in plain words: the buyer and why (e.g. "founders of small DTC skincare brands who already run paid ads"), the buying group, the decision maker and the likely blocker. NOT a filter dump (no employee or revenue ranges).'),
  opportunity: z.string().optional().describe('Market opportunity, 1-2 sentences: the problem they have, the trend or timing, and why it is worth pursuing now.'),
  offer_why: z.string().optional().describe('Positioning and packaging, 1-2 sentences: precisely what they get, and why it is relevant, different and credible for this buyer, with the proof as one clause (e.g. "...; we did this for My Singing Monsters: 2.39M views").'),
  success: z.string().optional().describe('The measurement plan: leading indicator (1 interested per N emails) and the lagging one (1 meeting per N emails), with the expected numbers (never a percentage) and the reason, from the real past results or comparable campaigns given. Never invented: when there is no history, the agency average and that ~1,000 emails will tell.'),
  tests: z.array(z.object({ what: z.string().describe('offer / pain / job titles / segment'), a: z.string(), b: z.string().optional() })).optional().describe('What we\'ll test: 2-10 REAL tests (the offer, the pain, the job titles, the segment), e.g. {what: "pain", a: "not showing up in AI search (AEO/GEO)", b: "not in the top Google spot"}. Never trivial tests (CTA wording, send times). Empty only for a revival campaign to old interested leads (say so in thesis_why).'),
  comparables: z.array(z.object({ campaign: z.string(), why: z.string().describe('industry + offer + buyer type in common'), match: z.enum(['strong', 'weak']) })).optional().describe('The past campaigns you learned from (this client\'s and SIMILAR clients\'), apples to apples: same or close industry, offer and buyer type. A weak match (e.g. med spa → roofers: both local businesses) says so; a non-comparable one (e.g. vocational schools → rehabs) is never used.'),
  thin: z.string().optional().describe('ONE line on what data was thin (e.g. "no replies yet for this client; learned from Juice Digital only"). Empty when nothing was.'),
  timing: z.string().optional().describe('ONLY for a deliberate small, timing-driven campaign (rare), e.g. "Black Friday / Cyber Monday for e-commerce clients", "spring apparel": the timing. Then set lead_goal to the small size it needs. Empty otherwise.'),
  // Atlas's take (Alex 2026-11-30: WHY he thinks it will work, not a repeat of the numbers).
  take: z.string().optional().describe('Atlas\'s take, 1-2 short sentences in Alex\'s voice: WHY this campaign will work, from the real replies, the proof and the list history given (e.g. "Mobile apps is where their interest is (6 of 10 interested replies); this copy keeps the MSM proof Pocket Worlds asked about."). Not a repeat of the other fields; never invented.'),
});
/**
 * Engine-filled (never Claude): numbers = the client's results in Alex's three numbers (perfText.ts, from recommendMove);
 * lead_max = the client is lead-maxing (LEAD_MAX_CLIENTS); proof_looked = where Atlas searched for proof; sizing = the
 * client's sending for the 2-week list math (agents/planFacts.ts sendCapacity; null = not read).
 * destination / why_market = approval 1 lines of plans made before round 3 (2026-11-30), read for old plans only.
 */
/**
 * What Atlas asks Claude for: the same fields, all REQUIRED (empty allowed), except the mail-system exclusion.
 * Claude's API refuses a structured form with many optional fields ("Schema is too complex", 2026-12-01 ET 11-30
 * night, plans 17+ failed). Saved plans keep the optional shape (Plan), so older plans still read. */
export const PlanAsk = Plan.required({ requirements: true, offer: true, goal_why: true, inboxes_for_campaign: true, inboxes_why: true, learned: true, move_why: true, thesis_why: true, who_plain: true, opportunity: true, offer_why: true, success: true, tests: true, comparables: true, thin: true, timing: true, take: true });
export type PlanT = z.infer<typeof Plan> & { numbers?: string[]; lead_max?: boolean; proof_looked?: string[]; destination?: string; why_market?: string[]; sizing?: SendCapacity | null; direct_only?: boolean;
  /** Where the list comes from (Alex 2026-12-11), set by the engine from Alex's brief, never by the model: DiscoLike (default) or past replies. */
  list_source?: ListSource; source_opts?: SourceOpts | null };

export function thesisText(p: PlanT): string {
  p = shownPlan(p);
  // The campaign thesis first (Alex 2026-11-30), then what the list and copy work from (pain, proof, angles, who to contact).
  return [...thesisSections(p).map((x) => `${x.label}: ${x.text}`),
    `ICP: ${p.icp}`, `Pain: ${p.pain}`, `Dream outcome: ${p.dream_outcome}`, `Proof: ${p.proof}`, `Structure: ${p.structure}`,
    `Angles to test in Email 1:\n${p.angles.map((a, i) => `${i + 1}. ${a.name} (tests ${a.tests}): ${a.hypothesis}`).join('\n')}`,
    p.objections_to_preempt.length ? `Objections to answer early: ${p.objections_to_preempt.join('; ')}` : '', `Who to contact: ${p.persona}`].filter(Boolean).join('\n');
}

/**
 * Campaign list goals by industry (Alex, 2026-11-30, RULES.md "Campaign list goals"), in the planner's prompt. The real
 * per-client and per-industry history (list_actuals: TAM, final leads, yield) is added to each plan's input and wins
 * over these notes when they differ.
 */
/**
 * Alex 2026-12-02 (RULES.md "Campaign results"): results are two numbers only, emails per interested reply and emails per
 * meeting booked; no percentage in results. A high reply rate never makes a campaign look weak. In the planner's and
 * the take's prompts.
 */
export const HIGH_REPLY_NOTE = `Results are TWO numbers only (Alex 2026-12-02, dead simple): emails per interested reply and emails per meeting booked, e.g. "1 interested per 250 emails · 1 meeting per 1,000 emails" (with the agency's next to them when given). No percentages anywhere in results: no "% interested per email", no "interested % of replies", no reply-rate percentages as results. Judge a campaign by those two numbers; never call it weak, a bust or "below the 15% line" because of a share of replies (with a high reply rate that share only looks low because more people replied).`;
export const INDUSTRY_NOTES = `List goal, Alex's rules (corrected 2026-11-30): NO fixed number.
- The engine aims for 2 weeks of THIS campaign's sending: inboxes_for_campaign x daily sends x 10 business days (14 only when it sends on weekends) / sequence steps. YOU decide inboxes_for_campaign (with inboxes_why), like a person would, from the client's healthy inboxes and its running / planned campaigns (given below): the main offer or biggest industry keeps most inboxes, a test or secondary campaign gets a smaller share, never all of them. How Alex thinks (examples, not fixed numbers): Twenty West: most inboxes to home services, the bigger industry; Dulcy: most (2/3+) to marketing agencies and service businesses, a test like B2B Manufacturers 50-100 (never above 100); Scroll Stop: senders are per industry, about 20 each; The Marketing Cartel: 3 similar campaigns = an even split. 0 = no view (even split). Two weeks is the ideal, never a minimum: a good small market that lasts less is fine.
- How Alex splits inboxes (2026-12-07, said once, follow it exactly): (1) a campaign's MOST inboxes = what its leads keep busy every day: leads ÷ days between steps ÷ each inbox's daily sends (1,000 leads, 2 days apart, 15 a day = 500 a day ÷ 15 = 33 inboxes); more than that means days that do not send the full amount. (2) Campaigns launching together share the client's inboxes in proportion to their leads (1,600 / 600 / 1,400 leads → the biggest gets the most), as even as the math allows, so as many inboxes as possible are sending. (3) 2 to 4 campaigns per 100 inboxes in a round (400 inboxes can carry more). Human Marketing: about 50/50; Dulcy: whatever the numbers give. (4) Global Media Group / Scroll Stop ONLY (not other clients): 5 sender names x 20 inboxes = 100; its 5 campaigns (one per vertical) each use the 20 inboxes of the sender name responsible for that department. (5) Inboxes come from Available first, then Releasing Soon (live campaigns 60%+ sent, most-finished first); Reserved Next inboxes already belong to the next campaign.
- When the market is smaller, the goal is what the market has. Industry guide when the TAM is not known: vocational schools 2-3K; med spas 3-5K; home services broad up to ~80K; roofers / HVAC ~20K each; agencies ~30K. Set lead_goal (with goal_why) only when the market is small: the industry guide, the list history below or a very targeted list (past interested leads, a narrow niche). Otherwise 0.
- Lead-maxing clients go as big as the market allows, but only on their proven, defined offer: a NEW offer is never maxed (the engine handles it).
- Verified-good emails: 60%+ is the target, the 50s are acceptable.`;

const PLANNER = `You are Atlas, Dulcy's head of client success, planning a client's NEXT cold email campaign.
Follow Alex's rules exactly (next-campaign rules and campaign SOP below; RULES.md wins on conflict):
- One direction per campaign (one thesis) with 2 Email-1 angles that test something that makes a real difference (USP, pain point, solution angle); never word swaps.
- One problem, one strong proof (more only if equally strong), one low-friction ask; no call ask in the cold sequence unless it is the only logical next step.
- Build on what replied: lookalikes of interested companies, the language prospects used, objections answered earlier.
- Never invent client results, proof, prices or promises; never reuse another client's facts. Unknown = UNKNOWN.
- If Alex's brief or changes say to exclude a mail system (e.g. "exclude custom mail servers", "no Mimecast"), list it in exclude_mail_systems; never on your own guess.
- Requirements are filters (Alex 2026-12-02): list in requirements ONLY what Alex's brief or changes name as a requirement beyond industry / country / size / revenue (e.g. "US Shopify DTC Brands, 1,000+ Reviews, Active Meta Ads" → Shopify store (hard, filterable), active Meta ads (soft, filterable), 1,000+ reviews (soft, not filterable)). A word that is only mentioned, an example or an exclusion is not a requirement. Keep a balance: every extra requirement shrinks the list, so only what the brief names as what the company IS is hard; ad activity and review counts are soft (preferred, not cut) unless Alex says "must" or "only".
- Size (Alex 2026-12-02): never add an employee range (in targeting, icp or the campaign name) unless Alex's brief, his changes or the client explicitly ask for one; a revenue floor alone is enough (a $10M+ company often has more than 200 people). Write revenue as "$10M+ revenue" (or "$5M-$30M revenue"); DiscoLike filters revenue in buckets (<$1M, $1-10M, $10-100M, $100M-1B, $1B+), so a $15M floor is searched from $10M and the company review enforces the rest.
- Results in why_move, learned, success and take (Alex 2026-12-02): only emails per interested reply ("1 interested per 526 emails, agency 1 per 588") and emails per meeting booked, as given below. Never a percentage for results.
- ${HIGH_REPLY_NOTE}
- Proof: search the client file, the portal documents, the client's own website text and past approved copy (all given below) before saying none; quote the exact result line and its source. A question for Alex names exactly what is missing and where you looked; never a vague "it is not in the client file".
- Offer: Alex's brief, else the client's offer fields, else the last approved campaign's offer (given below). Never "not written".
- The plan card is a CAMPAIGN THESIS, a short go-to-market case in plain words (Alex 2026-11-30: "your plan tells me nothing"): learned (from ALL the replies below: what interested and not-interested people said, which industries and titles answered best), thesis_why (top up vs new campaign from scratch, and why), who_plain (the buyer in plain words, the decision maker and the likely blocker; never a filter dump), opportunity (their problem, the trend or timing, why now), offer_why (why this offer is relevant, different and credible, the proof as one clause), success (leading indicators and meetings, with expected numbers and the reason). 1-3 short lines each. Talk like Alex: direct, simple, no filler.
- take: 1-2 sentences on WHY this campaign will work. Not a repeat of the other fields.
- The thesis is the most important thing (Alex): it dictates everything. Build it as a GTM strategy (skip channels; always email / LinkedIn): market opportunity, ICP (buying group, decision maker, blockers), positioning / value prop (relevant, different, credible), offer and packaging, the measurement plan (leading / lagging). Copy is not written yet: be precise on who, the offer and the market size.
- Sources, in this order: (1) this client's past campaigns and replies; (2) this client's own data (onboarding offer fields, documents, case studies, website); (3) SIMILAR clients' campaigns and replies (e.g. Human Marketing started from Juice Digital's strategy: same offer, similar industry); (4) the experts Alex follows (Mitchell Keller, Nick Abraham) in the knowledge given.
- Comparables are apples to apples: reuse results only from a comparable industry + offer + buyer type; a weak match says so (med spa → roofers: both local businesses); a non-comparable one is never used (vocational schools → rehabs). List them in comparables.
- tests: 2-10 real tests (offer, pain, job titles, segment); never CTA wording or send times. A revival of old interested leads may have none: say so.
- Imperfect data never blocks a plan: use what exists, say what is thin in one line (thin), move on.
- List sources (Alex 2026-12-11): the list comes from DiscoLike's company search unless Alex's brief asks for leads already in EmailBison (past / previous interested leads, past replies, a revive, "quiet N days"). Then the engine imports those people from the client's workspaces itself (no company search, no filters): write the plan for people who already replied once (a revive thread: what changed, a fresh reason to talk), keep targeting to one plain line about that audience, tests may be none, lead_goal 0.
- Small, short campaigns are rare and deliberate: only a timing-driven idea (e.g. Black Friday / Cyber Monday for e-commerce clients, spring apparel). Then fill timing and say it is timing-driven.
${INDUSTRY_NOTES}`;
/** Atlas's plan-card instructions with Alex's voice profile (Talk like Alex, 2026-11-30): the cards read like Alex. */
export const plannerSystem = (dir: string) => `${PLANNER}\n\n${alexVoice(dir)}`;

// ---------- Plans table ----------
export interface PlanRow { id: number; trigger_key: string; ws_rec: string; client: string; state: string; lead_list_rec: string | null; campaign_rec: string | null; decision_rec: string | null; plan: PlanT | null; brief?: string | null; plan_feedback?: string | null; plan_round?: number;
  /** A list-only plan (Alex 2026-12-02): the list steps up to MillionVerifier, capped at list_cap companies; no campaign. */
  list_only?: boolean; list_cap?: number | null; list_name?: string | null;
  /** Phone numbers after Verify (Alex 2026-12-02): mobile (LeadMagic), business (DiscoGen, the company's website), both, none. */
  list_phones?: string | null;
  /** Where the list comes from (Alex 2026-12-11): 'discolike' (default) or 'past_replies' (leads already in EmailBison); its settings. */
  list_source?: ListSource | string | null; source_opts?: SourceOpts | null }

// ---------- List only (Alex, 2026-12-02: "build the list only one, emails only") ----------
/** Companies a list-only plan pulls when no number is given, and the most one may pull. */
export const LIST_ONLY_DEFAULT = 100;
export const LIST_ONLY_MAX = 1_000;
/** The end state of a list-only plan: the list is verified and ready (no copy, no campaign, nothing sent). */
export const LIST_READY = 'list_ready';
/** The states a list-only plan goes through, in order (no approval card: Alex's chat ✅ on the size is the approval). */
export const LIST_ONLY_STATES = ['planning', 'filters', 'tam', 'sample', 'expand', 'requirements', 'contacts', 'verify', 'enrich_run', 'phones', LIST_READY] as const;
// Phone numbers (Alex 2026-12-02), only when the list card asked for them: 'enrich_run' = business numbers (the lead
// list's Run Enrichment step with BUSINESS_PHONE_PROMPT: DiscoGen reads each company's website), then 'phones' = mobile
// numbers (the lead list's Get Phone Numbers step: LeadMagic Mobile Finder). Prepaid credits, no second card.
/** The cap as stored: a whole number from 1 to LIST_ONLY_MAX (default LIST_ONLY_DEFAULT); null = refused (above the max or not a number). Pure. */
export function listCap(x: unknown): number | null {
  if (x === undefined || x === null || x === '') return LIST_ONLY_DEFAULT;
  const n = Number(String(x).replace(/[,\s]/g, ''));
  if (!Number.isFinite(n) || n < 1 || n > LIST_ONLY_MAX) return null;
  return Math.round(n);
}
/** What Atlas is told for a list-only plan (instead of the campaign history): plan the audience, not a campaign. */
export const LIST_ONLY_NOTE = `LIST ONLY (Alex, 2026-12-02): this is a lead list, NOT a campaign. No copy is written, nothing is sent and no campaign is made.
Plan only the audience for the list: icp, targeting (one sentence for the DiscoLike filter generator: which companies qualify, which to exclude), persona (the titles to keep: owners, founders, partners, C-suite, presidents, and VPs / directors / heads of marketing AND sales or business development, who can refer us to the owner; cut the rest).
Use the list name given as campaign_name. offer, angles, tests, comparables, learned and the thesis lines may stay empty; never invent proof or facts. lead_goal 0.`;


/**
 * Alex's own words for the plan (HQ round 6, 2026-11-28): the New campaign brief ("what should this
 * campaign be about?") and his Request changes notes on approval 1. They lead the planner's input and
 * win over the computed move where they differ (facts still come only from the client data: no
 * invented proof). Empty when Alex gave neither. Pure.
 */
export function alexInput(row: Pick<PlanRow, 'brief' | 'plan_feedback' | 'plan' | 'plan_round'>): string {
  const brief = String(row.brief ?? '').trim();
  const changes = String(row.plan_feedback ?? '').trim();
  const out: string[] = [];
  if (brief) out.push(`Alex's brief for this campaign (follow it: audience, offer and angle as he says; it wins over the recommended move where they differ, but never invent proof or facts):\n${brief}`);
  if (changes && row.plan) out.push(`Your previous plan (round ${Math.max(1, Number(row.plan_round ?? 2) - 1)}), which Alex sent back:\n${thesisText(row.plan)}`);
  if (changes) out.push(`Alex requested these changes to the plan, oldest first (all of them still apply; where two conflict, the newer wins; revise it so it does exactly this; keep what he did not mention):\n${changes}`);
  return out.join('\n\n');
}
const OPEN = ['planning', 'import', 'filters', 'tam', 'sample', 'approval1'];
/** Every state the pipeline still moves on. Ends: client_approved (build + launch next), rejected, copy_rejected, stuck. */
export const ACTIVE = ['planning', 'import', 'filters', 'tam', 'sample', 'approval1', 'expand', 'requirements', 'approval_ladder', 'contacts_sample', 'approval_contacts', 'contacts', 'verify', 'enrich', 'enrich_prompt', 'enrich_run', 'qa', 'phones', 'approval2', 'approval2_wait', 'client_review', 'prospect_draft', 'prospect_email', 'prospect_review', 'client_approved', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching'];
const WAITING: Record<string, true> = { approval1: true, approval_contacts: true, approval_ladder: true, approval2: true, prospect_email: true };
/** The Lead List job each state waits for. */
const STEPS: Record<string, { after: string }> = {
  filters: { after: 'leadlist.filters' }, sample: { after: 'leadlist.sample' }, expand: { after: 'leadlist.expand' }, contacts_sample: { after: 'leadlist.contacts' },
  contacts: { after: 'leadlist.contacts' }, verify: { after: 'leadlist.verify' }, enrich: { after: 'leadlist.skipenrich' }, enrich_prompt: { after: 'leadlist.enrichprompt' }, enrich_run: { after: 'leadlist.enrich' }, qa: { after: 'leadlist.qa' },
  phones: { after: 'leadlist.phones' },
};
/** The plan state that waits for a lead list job of this kind (verify for leadlist.verify …); undefined for others. Pure. */
export function planStateAfter(kind: string): string | undefined {
  const order = ['phones', 'qa', 'enrich_run', 'enrich_prompt', 'enrich', 'verify', 'contacts', 'expand', 'sample', 'filters'];
  return order.find((st) => STEPS[st]?.after === kind);
}

/**
 * campaign-plan-continue for a plan stuck on its list's Automated QA (QA Failed, or the QA job failed): once the list
 * is fixed, Run Automated QA is pressed again the normal way (the Lead List's Engine Action; the bridge runs it) and
 * the plan goes back to waiting for QA. Never writes QA Status or the stage itself. Returns what it did, or undefined
 * when QA already passed (the caller's usual "back at the last finished step" applies) (2026-11-30).
 */
export async function continueFailedQa(db: Db, at: Pick<AirtableClient, 'get' | 'update'>, planId: number, listRec: string, lastJob: { kind: string; status: string }): Promise<string | undefined> {
  if (lastJob.kind !== 'leadlist.qa') return undefined;
  const ll = await at.get(LEAD_LISTS, listRec, [LL.qa, F.engineAction]);
  if (!ll) return `left stuck: Lead List ${listRec} not found`;
  if (lastJob.status === 'succeeded' && val(ll.fields[LL.qa]) === 'Passed') return undefined;
  const pressed = !!val(ll.fields[F.engineAction]);
  if (!pressed) await at.update(LEAD_LISTS, listRec, { [F.engineAction]: 'Run Automated QA' });
  await db.query(`UPDATE campaign_plans SET state='qa', plan_error=NULL, updated_at=now() WHERE id=$1 AND state='stuck'`, [planId]);
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: `Run Automated QA again: campaign plan ${planId}`, detail: `Plan ${planId} was stuck on a failed QA (${lastJob.status === 'succeeded' ? `QA Status ${val(ll.fields[LL.qa]) || 'empty'}` : `QA job ${lastJob.status}`}). Pressed Run Automated QA on Lead List ${listRec}; the plan waits for it.`, jobKind: null, key: `plan:${planId}:qa-again:${Date.now()}` });
  return `back at "qa": ${pressed ? 'Run Automated QA was already pressed' : 'pressed Run Automated QA again'} on the Lead List (last QA: ${lastJob.status === 'succeeded' ? `QA Status ${val(ll.fields[LL.qa]) || 'empty'}` : `job ${lastJob.status}`})`;
}
interface PlanRowX extends PlanRow { decision2_rec: string | null; portal_feedback_seen?: string | null; atlas_take?: string | null; copy: CopyT | null; copy_state: string | null; copy_issues: { reviewer?: string[]; left?: string[] } | null; copy_round: number; ladder: LadderState | null; review_note?: string | null; prospect?: Prospect | null; prospect_email?: EmailDraft | null; prospect_feedback?: string | null }

/**
 * "Direct only" in the campaign name, Alex's brief / notes or the targeting turns generic inboxes (info@, sales@) off on
 * the list, so the build makes no Generic campaign (Alex 2026-12-04: the Direct Only MJJ and Cartel lists still had
 * Include Generic on).
 */
export function directOnly(p: Pick<PlanT, 'campaign_name' | 'targeting'> & { direct_only?: boolean }, alexText = ''): boolean {
  const re = /\bdirect[\s-]*(?:emails?\s+|contacts?\s+|inboxes?\s+)?only\b|\bno\s+generic\b|\bexclude\s+generic\b|\bwithout\s+generic\b/i;
  return Boolean(p.direct_only) || [p.campaign_name, p.targeting, alexText].some((t) => re.test(String(t ?? '')));
}
const SPLIT_WORDS = /\s*[,;]?\s*\b(?:(?:direct|generic)(?:\s+(?:emails?|contacts?|inboxes?))?\s+only|no\s+generic)\b/gi;
/**
 * Alex 2026-12-07: a campaign's name never says "Direct Only" / "Generic": the build adds " - Direct Emails" /
 * " - Generic Emails" when it splits it into two EmailBison campaigns. Pure.
 */
export function cleanCampaignName(name: string): string {
  return name.replace(SPLIT_WORDS, '').replace(/\(\s*\)/g, '').replace(/\s+,/g, ',').replace(/,\s*-/g, ' -').replace(/\s{2,}/g, ' ').trim();
}
/** Takes the direct-only signal out of the name into the plan (so the list still turns Generic off), then cleans the name. */
export function cleanPlanName<T extends Pick<PlanT, 'campaign_name' | 'targeting'> & { direct_only?: boolean }>(p: T): T {
  if (directOnly(p)) p.direct_only = true;
  p.campaign_name = cleanCampaignName(p.campaign_name ?? '');
  return p;
}
/**
 * Lead list record fields for a plan (the same fields Alex fills on the Lead List Center screen). `alexText` = Alex's
 * brief and Request-changes notes: "exclude custom mail servers" there (or the plan's exclude_mail_systems) sets
 * SEG Rule = Exclude Selected + SEG Providers on the list, which Verify and Finalize applies (leadlist/segFilter.ts).
 */
export function leadListFields(p: PlanT, wsRec: string, campaignRec: string, alexText = '', standing: readonly string[] = []): Record<string, unknown> {
  const exclude = [...new Set([...(p.exclude_mail_systems ?? []), ...segFromBrief(alexText), ...segFromBrief(p.targeting ?? ""), ...standing])];
  // Past replies (Alex 2026-12-11): the same list screen fields, but no Generate Filters (no company search, no ladder):
  // the engine imports the leads itself (leadlist.import_source); direct (person) emails only.
  if (p.list_source === 'past_replies') {
    return {
      [F.name]: p.campaign_name, [LL.fileName]: p.campaign_name, [F.client]: [wsRec], [F.icp]: withoutMailExclusions(p.targeting), [F.thesis]: thesisText(p), [F.personaDna]: p.persona,
      [F.includeDirect]: true, [F.includeGeneric]: false, [F.runsOnEngine]: true, [LL.whichCampaign]: [campaignRec],
      [F.engineMessage]: `List source: ${LIST_SOURCE_LABEL.past_replies} (no company search). The engine imports the leads, then approval 1.`,
      ...segExcludeFields(exclude),
    };
  }
  return {
    // Airtable's main column is "File Name": the same name, or the list shows blank in links and views (2026-12-02).
    [F.name]: p.campaign_name, [LL.fileName]: p.campaign_name, [F.client]: [wsRec], [F.icp]: withoutMailExclusions(p.targeting), [F.thesis]: thesisText(p), [F.personaDna]: p.persona,
    [F.sampleSize]: 100, [F.expansionTarget]: startLadder(ladderGoal(p), null, expectedYield(planAudienceText(p))).target, [F.includeDirect]: true, [F.includeGeneric]: !directOnly(p, alexText),
    [F.runsOnEngine]: true, [LL.whichCampaign]: [campaignRec], [F.engineAction]: 'Generate Filters',
    ...segExcludeFields(exclude),
  };
}

/**
 * Lead list record fields for a list-only plan (Alex 2026-12-02): the same list screen fields as a campaign plan's, with
 * no linked campaign (HQ shows it under "List only (no campaign)"), the sample and the expansion capped at the list's
 * cap, and direct (person) emails only: owners / decision makers, not info@ inboxes. Phone numbers (when asked) run after
 * Verify, from the pipeline (list_phones). Pure.
 */
export function listOnlyFields(p: PlanT, wsRec: string, name: string, cap: number, alexText = '', standing: readonly string[] = []): Record<string, unknown> {
  const exclude = [...new Set([...(p.exclude_mail_systems ?? []), ...segFromBrief(alexText), ...segFromBrief(p.targeting ?? ""), ...standing])];
  const thesis = [`List only (no campaign, nothing sent): up to ${cap.toLocaleString('en-US')} companies, verified work emails only.`, `ICP: ${p.icp}`, `Who to contact: ${p.persona}`, alexText ? `Alex's brief: ${alexText}` : ''].filter(Boolean).join('\n');
  return {
    [F.name]: name, [LL.fileName]: name, [F.client]: [wsRec], [F.icp]: withoutMailExclusions(p.targeting), [F.thesis]: thesis, [F.personaDna]: p.persona,
    [F.sampleSize]: Math.min(100, cap), [F.expansionTarget]: cap, [F.includeDirect]: true, [F.includeGeneric]: false,
    [F.runsOnEngine]: true, [F.engineAction]: 'Generate Filters',
    ...segExcludeFields(exclude),
  };
}

async function campaignStats(at: Pick<AirtableClient, 'list'>): Promise<CampaignStat[]> {
  const rows = await at.list(CAMPAIGNS, `{Emails Sent}>0`, [CP.name, CP.client, CP.sent, CP.interested, CP.replies, CP.meetings, CP.progress, CP.status, CP.canNewOffer], 3000);
  return rows.map((r) => ({ id: r.id, name: val(r.fields[CP.name]), client: val(r.fields[CP.client]), sent: num(r.fields[CP.sent]), interested: num(r.fields[CP.interested]),
    replies: numOrNull(r.fields[CP.replies]), meetings: numOrNull(r.fields[CP.meetings]), progress: prog(r.fields[CP.progress]), status: val(r.fields[CP.status]), canNewOffer: r.fields[CP.canNewOffer] === true }));
}

/**
 * The client's sending read now (Alex 2026-12-02: "inboxes UNKNOWN should essentially never happen, just do the math"):
 * its Email Accounts records, else the EmailBison sender inboxes of its workspace (when this server has EmailBison keys).
 */
export function readSending(cfg: unknown, at: Pick<AirtableClient, 'list'>, wsRec: string, o: Omit<SendOptions, 'bison'> = {}): Promise<SendCapacity | null> {
  const c = (cfg ?? {}) as Partial<Config>;
  const bison = c.emailBisonKeys ? (team: number) => bisonForTeam(c as Config, '', team).workspaceSenders() : undefined;
  return sendCapacity(at, wsRec, 3, { bison, ...o });
}
/** The sending read for a plan's own campaign (its record and Atlas's inboxes for it: THIS campaign's inboxes and days). */
export const readPlanSending = (cfg: unknown, at: Pick<AirtableClient, 'list'>, r: Pick<PlanRow, 'ws_rec' | 'campaign_rec' | 'plan'>) =>
  readSending(cfg, at, r.ws_rec, { campaignRec: r.campaign_rec, asked: r.plan?.inboxes_for_campaign ?? null, askedWhy: r.plan?.inboxes_why ?? null });
/** The agency's emails per interested reply (campaigns with 500+ sent), the benchmark a high-reply campaign is read against (Alex 2026-12-02); undefined = unknown. */
export async function agencyPerInterested(at: Pick<AirtableClient, 'list'>): Promise<number | undefined> {
  return agencyPerf(await campaignStats(at)).perInterested;
}

// ---------- Similar clients (Alex 2026-11-30: comparables are apples to apples) ----------
/** Industry families: same family = a weak match (e.g. med spa → roofers, both local businesses); different = not comparable. */
const FAMILIES: [string, RegExp][] = [
  ['local services', /\b(med ?spas?|medical spas?|aesthetic|roof\w*|hvac|plumb\w*|landscap\w*|electrician\w*|pest|clean\w*|home services?|dental|dentists?|chiropract\w*|salons?|contractors?|remodel\w*|solar)\b/i],
  ['education', /\b(vocational|career|trade schools?|schools?|colleges?|universit\w*|academ\w*|training|courses?|edtech)\b/i],
  ['healthcare', /\b(rehabs?|addiction|treatment cent\w*|clinics?|hospitals?|healthcare|behavioral|therap\w*|senior living)\b/i],
  ['agencies', /\b(agenc\w*|marketing|advertising|ppc|seo|creative|branding|lead gen\w*|consult\w*)\b/i],
  ['ecommerce', /\b(e-?commerce|dtc|d2c|shopify|brands?|retail|apparel|skincare|beauty|cpg)\b/i],
  ['apps & games', /\b(apps?|games?|gaming|studios?|mobile)\b/i],
  ['software', /\b(saas|software|tech|it services|msp|platforms?)\b/i],
  ['industrial', /\b(manufactur\w*|industrial|factor\w*|logistics|trucking|wholesale|distribut\w*|b2b manufacturers?)\b/i],
  ['finance', /\b(accounting|bookkeep\w*|cpa|financ\w*|insurance|wealth|lend\w*|mortgage)\b/i],
];
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'usa', 'us', 'uk', 'emp', 'empl', 'employees', 'discolike', 'apollo', 'lookalikes', 'lookalike', 'of', 'interested', 'companies', 'company', 'owners', 'founders', 'new', 'test', 'campaign', 'top', 'up']);
const tokens = (t: string) => new Set(String(t ?? '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d/.test(w)));
/** The industry families a text names. Pure. */
export const familiesOf = (t: string) => FAMILIES.filter(([, re]) => re.test(t)).map(([k]) => k);
/**
 * How comparable another campaign is to this plan (industry + offer + buyer type, read from the words): 'strong' = shared
 * industry words in the same family; 'weak' = the same family only (say so); null = not comparable (never used). Pure.
 */
export function similarity(mine: string, theirs: string): { match: 'strong' | 'weak'; why: string } | null {
  const fa = familiesOf(mine), fb = familiesOf(theirs);
  const fam = fa.filter((f) => fb.includes(f));
  if (!fam.length) return null;
  const a = tokens(mine), b = tokens(theirs);
  const shared = [...a].filter((w) => b.has(w));
  return shared.length ? { match: 'strong', why: `same ${fam[0]} words: ${shared.slice(0, 4).join(', ')}` } : { match: 'weak', why: `both ${fam[0]}, a different industry` };
}
/** Other clients' campaigns comparable to this plan, strongest first (at most `n`). Pure. */
export function similarCampaigns(mine: string, all: CampaignStat[], wsRec: string, n = 25): (CampaignStat & { match: 'strong' | 'weak'; why: string })[] {
  return all.filter((c) => c.client !== wsRec && c.sent >= 500).map((c) => ({ c, s: similarity(mine, c.name) })).filter((x) => x.s)
    .sort((x, y) => (x.s!.match === y.s!.match ? 0 : x.s!.match === 'strong' ? -1 : 1) || y.c.sent - x.c.sent).slice(0, n).map((x) => ({ ...x.c, ...x.s! }));
}

/** One reply on the client's past campaigns (Airtable Emails, synced from EmailBison). */
export interface ReplyRow { status: string; company: string; campaign: string; text: string }
/** Every reply on record for a client (newest first, up to 1,000). */
export async function clientReplies(at: Pick<AirtableClient, 'list'>, bisonId: number): Promise<ReplyRow[]> {
  const rows = await at.list(EMAILS, `AND({Workspace ID (Bison)}='${bisonId}',{Latest Reply}!='')`, [EF.leadStatus, EF.latestReply, EF.company, EF.campaign, EF.latestReplyAt], 1000, { sortField: 'Latest Reply Time', sortDesc: true }).catch(() => []);
  return rows.map((r) => ({ status: val(r.fields[EF.leadStatus]), company: val(r.fields[EF.company]), campaign: val(r.fields[EF.campaign]), text: val(r.fields[EF.latestReply]).replace(/\s+/g, ' ').trim() }));
}
const isInterested = (st: string) => /interested|meeting|info|booked|won/i.test(st) && !/not interested/i.test(st);
const isNo = (st: string) => /not interested|objection|do not contact|unsubscribe|wrong person|not now|timing/i.test(st);
/**
 * The replies, for the planner's "What we learned" (Alex 2026-11-30): the counts by kind and by campaign, then what
 * interested people said and what not-interested people said (their words). Pure.
 */
export function replyDigest(rs: ReplyRow[], perKind = 40): string {
  if (!rs.length) return 'Replies on record: none yet.';
  const yes = rs.filter((r) => isInterested(r.status)); const no = rs.filter((r) => isNo(r.status));
  const camps = new Map<string, { n: number; yes: number }>();
  for (const r of rs) { const c = camps.get(r.campaign || 'UNKNOWN campaign') ?? { n: 0, yes: 0 }; c.n++; if (isInterested(r.status)) c.yes++; camps.set(r.campaign || 'UNKNOWN campaign', c); }
  const line = (r: ReplyRow) => `- [${r.status || 'no status'}] ${r.company || 'UNKNOWN company'} (${r.campaign || 'UNKNOWN campaign'}): ${r.text.slice(0, 300)}`;
  return [
    `Replies on record: ${rs.length} (interested ${yes.length}, not interested / objections ${no.length}, other ${rs.length - yes.length - no.length}).`,
    `By campaign (interested of replies):\n${[...camps].sort((a, b) => b[1].yes - a[1].yes || b[1].n - a[1].n).slice(0, 15).map(([k, v]) => `- ${k}: ${v.yes} of ${v.n}`).join('\n')}`,
    `What interested people said:\n${yes.slice(0, perKind).map(line).join('\n') || 'none'}`,
    `What not-interested people said (objections, timing, "already have someone"):\n${no.slice(0, perKind).map(line).join('\n') || 'none'}`,
  ].join('\n\n');
}

export const atlasPlanStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const row = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as PlanRow | undefined;
  if (!row) throw new PermanentError(`campaign plan ${i.planId} not found`);
  if (row.state !== 'planning') return { message: `Plan ${row.id} is already ${row.state}` };
  if (row.list_only) return planListOnly(ctx, at, row);
  const ws = await at.get(WORKSPACES, row.ws_rec, ['fld48x6Yg3v6RP30W', 'ID', ...Object.keys(FILTER_CLIENT_FIELDS)].filter((x) => x !== 'ID'));
  const wsName = val(ws?.fields['fld48x6Yg3v6RP30W']) || row.client;
  const bisonId = num((await at.list(WORKSPACES, `RECORD_ID()='${row.ws_rec}'`, ['ID'], 1, { byName: true }))[0]?.fields.ID);
  const all = await campaignStats(at);
  const own = all.filter((c) => c.client === row.ws_rec);
  const rec = recommendMove(own, all, own.length > 0 && own.every((c) => c.canNewOffer === false) && /locked/i.test(row.trigger_key));
  const agency = agencyPerf(all);
  // ALL the replies on this client's past campaigns (Alex 2026-11-30: "what we learned" comes from what people said).
  const replies = bisonId ? await clientReplies(at, bisonId) : [];
  // Similar clients' campaigns and replies (source 3), apples to apples by industry words; never a gate.
  const mineText = [row.brief, row.plan_feedback, wsName, ...own.map((c) => c.name)].filter(Boolean).join(' ');
  const similar = similarCampaigns(mineText, all, row.ws_rec);
  const simClients = [...new Set(similar.filter((c) => c.match === 'strong').map((c) => c.client))].slice(0, 2);
  const simReplies: string[] = [];
  for (const ws of simClients) {
    const id = num((await at.list(WORKSPACES, `RECORD_ID()='${ws}'`, ['ID'], 1, { byName: true }).catch(() => []))[0]?.fields.ID);
    if (id) simReplies.push(`${similar.find((c) => c.client === ws)?.name.replace(/\]\s.*$/, ']') ?? ws}:\n${replyDigest(await clientReplies(at, id), 12)}`);
  }
  const offer = Object.entries(FILTER_CLIENT_FIELDS).map(([id, label]) => (val(ws?.fields[id]) ? `${label}: ${val(ws?.fields[id])}` : '')).filter(Boolean).join('\n');
  const file = bisonId ? clientFileFor(cfg.knowledgeDir, bisonId) : null;
  const docs = await clientDocsFor(ctx.db, cfg, at, row.ws_rec);
  const k = (rel: string) => readKnowledge(cfg.knowledgeDir, rel);
  const fromAlex = alexInput(row);
  // Where the list comes from (Alex 2026-12-11): DiscoLike unless Alex's words ask for leads already in EmailBison.
  const src = planSource(row);
  // Several plans per client at once (Alex 2026-11-30): Atlas sees the client's other plans in progress, so this one differs.
  const siblings = (await plansInProgress(ctx.db, [row.ws_rec])).filter((p) => p.id !== row.id);
  // Round 3 (Alex 2026-11-30): proof and the offer are searched for before anything is called UNKNOWN; list goals
  // use the real history of this client's and this industry's lists; a lead-maxing client goes as big as the market.
  const leadMax = leadMaxClient(cfg.leadMaxClients, wsName, row.ws_rec) || leadMaxClient(cfg.leadMaxClients, row.client, row.ws_rec);
  const siteUrl = (await loadSettings(at, row.ws_rec)).companyUrl;
  const site = siteUrl && !ctx.dryRun ? await clientSiteText(siteUrl) : '';
  const lastOffer = (await offerFor(ctx.db, { get: async () => null }, { id: row.id, ws_rec: row.ws_rec, plan: null }))?.text ?? '';
  const proofs = await pastProof(ctx.db, row.ws_rec, row.id);
  // The FULL sent emails (Alex 2026-12-04): proof lines are quoted from here, never from a reply's cut quote.
  const sentCopy = bisonId && !ctx.dryRun ? await (async () => { try { return await pastSentCopy(bisonForTeam(cfg, '', bisonId)); } catch { return ''; } })() : '';
  const history = await listHistory(ctx.db, row.ws_rec, expectedYield(`${row.brief ?? ''} ${wsName}`).key);
  // The 2-week list math (Alex 2026-11-30): the client's inboxes, their daily limits and the campaigns sharing them.
  const sizing = await readSending(cfg, at, row.ws_rec);
  const twoWeeks = twoWeekLeads(sizing);
  const proofLooked = ['client file', `portal documents (${docs ? 'given' : 'none'})`, `website (${siteUrl ? (site ? siteUrl : `${siteUrl}, could not be read`) : 'none on file'})`, `past approved copy (${proofs.length ? 'given' : 'none'})`, `past sent emails in EmailBison (${sentCopy ? `${(sentCopy.match(/^## /gm) ?? []).length} campaigns read in full` : 'could not be read'})`];
  const user = [
    `Client: ${wsName}. Trigger: ${row.trigger_key.startsWith('new:') ? 'new client, first campaign' : row.trigger_key.startsWith('hq:') ? 'Alex pressed New campaign in HQ' : `campaign past 60% sent (${row.trigger_key})`}.`,
    ...(fromAlex ? [fromAlex] : []),
    ...(src.list_source === 'past_replies' ? [`List source: ${LIST_SOURCE_LABEL.past_replies} (the engine imports them; no company search): ${sourceOptsText(src.source_opts)}. Plan a revive campaign for people who already replied once.`] : []),
    ...(siblings.length ? [`Other campaign plans for this client in progress right now (their companies are kept out of this list automatically): ${siblings.map((p) => p.name || `plan #${p.id} (not planned yet)`).join('; ')}. Give this campaign its own name and a different audience or angle, unless Alex's brief says otherwise.`] : []),
    `Recommended move (Alex's SOP, computed): ${rec.move}. ${rec.why}`,
    `Offer (client record):\n${offer || 'UNKNOWN'}`,
    `Last approved campaign's offer: ${lastOffer || 'none'}`,
    `Proof in past approved copy (claims with their sources):\n${proofs.map((p) => `- ${p.text} (${p.source})`).join('\n') || 'none'}`,
    `List goal: ${sizing ? `the client has ${sizing.inboxes} healthy inboxes at ${sizing.perDay}/day; ${sizing.running ? `${sizing.running} other campaign(s) sending now: ${(sizing.runningNames ?? []).join('; ') || 'names UNKNOWN'}` : 'no other campaign sending now'}; plans in progress are listed above. Set inboxes_for_campaign. An even split would be ${sendingWhy(sizing)} = ~${(twoWeeks ?? 0).toLocaleString('en-US')} leads.` : 'the client\'s inboxes could not be read (2-week math UNKNOWN).'} ${leadMax ? 'This client is LEAD-MAXING (Alex): on its proven offer the engine builds as many as the market gives; a new offer is never maxed.' : ''} Set lead_goal only when the market is smaller (see the list goal rules).`,
    `Real lists so far (TAM, final leads; use these over the notes):\nThis client:\n${history.client.map((l) => `- ${l}`).join('\n') || '- none yet'}\nOther clients, same kind of audience:\n${history.industry.map((l) => `- ${l}`).join('\n') || '- none yet'}`,
    `Past campaigns (sent / interested / meetings / progress):\n${own.map((c) => `- ${c.name}: ${c.sent} sent, ${c.interested} interested, ${c.meetings ?? 'UNKNOWN'} meetings (${perfText(pool([c]), agency)}), ${Math.round(c.progress * 100)}%, ${c.status}`).join('\n') || 'none'}`,
    `Past sent emails, FULL text from EmailBison (quote any proof line word for word from here; a proof line is only "cut off" if it ends here too):\n${sentCopy || 'could not be read'}`,
    `This client's replies (each cut to 300 characters; the original email a prospect quotes is often cut, so never take a proof line or a result from a reply):\n${replyDigest(replies)}`,
    `Similar clients' campaigns (engine similarity check by industry words; strong = same industry, weak = same family only, say so if used; anything else is not comparable and left out):\n${similar.map((c) => `- ${c.name} [${c.match}: ${c.why}]: ${c.sent} sent, ${c.interested} interested (${perfText(pool([c]), agency)})`).join('\n') || '- none comparable'}`,
    ...(simReplies.length ? [`Similar clients' replies:\n${simReplies.join('\n\n')}`] : []),
  ].join('\n\n');
  if (ctx.dryRun) return { message: `Would plan ${wsName}'s next campaign (dry run: Claude not called). Recommended move: ${rec.move}${row.brief ? '. With your brief.' : ''}${row.plan_feedback ? ' Revising with your changes.' : ''}`, recommended: rec };
  const claude = createClaude({ tag: { agent: 'Atlas', job: 'campaign plans' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl });
  const plan: PlanT = await ctx.paid({
    callKey: `atlas-plan:${row.id}`, provider: 'anthropic', units: 1, scope: 'record',
    run: async (): Promise<PlanT> => claude.structured(PlanAsk, [plannerSystem(cfg.knowledgeDir), [k('skills/atlas-campaign-operator/references/next-campaign-rules.md'), k('skills/atlas-campaign-operator/references/campaign-sop.md'), rulesFor(cfg.knowledgeDir, 'Atlas', 100_000), k('skills/atlas-campaign-operator/references/market-watch.md'),
        // The experts Alex follows (Nick Abraham, Mitchell Keller): offers and what replies, from the repo knowledge.
        k('skills/forge-offers/references/offer-strategy.md').slice(0, 20_000), k('skills/forge-offers/references/offer-design-nick-abraham.md').slice(0, 15_000), k('skills/scribe-cold-email-copywriter/references/creator-learnings.md').slice(0, 12_000)].join('\n\n---\n\n')],
      [file ? `# Client file: ${file.name}\n${file.text}` : 'No client file in the repo: use only the offer on the client record.', docs ? `# Client documents (portal uploads and the Documents table: case studies, proof; client facts, newest first; quote proof from here with its document title as the source)\n${docs}` : '',
        site ? `# The client's own website, read just now (client facts; cite the page as the source)\n${site}` : `# The client's website: ${siteUrl ? `could not be read (${siteUrl})` : 'no website on file (AI replier settings → Company website)'}`].filter(Boolean).join('\n\n'), user, 'high'),
    dryRunResult: () => ({}) as PlanT,
  });
  plan.angles = plan.angles.slice(0, 2);
  if (rec.numbers) plan.numbers = rec.numbers;
  plan.lead_max = leadMax;
  plan.proof_looked = proofLooked;
  // A quote Atlas still took from a reply ("…generated mil…") is finished from the full sent emails (Alex 2026-12-04).
  if (sentCopy) {
    const cut = /[;,(]?\s*[^.;()]*\b(?:is |are |was )?cut[ -]off\b[^.;)]*[.;)]?/gi;
    const fix = (t: string) => { const r = completeCutQuotes(t, sentCopy); return r.completed ? r.text.replace(cut, '').replace(/\s{2,}/g, ' ').trim() : t; };
    if (plan.proof) plan.proof = fix(plan.proof);
    if (plan.offer_why) plan.offer_why = fix(plan.offer_why);
    plan.questions_for_alex = (plan.questions_for_alex ?? []).map(fix);
    // The proof is the full line now: notes elsewhere that still call it "cut off" are stale.
    if (hasFullQuote(plan.proof ?? '')) {
      plan.questions_for_alex = plan.questions_for_alex.map(dropCutNotes).filter((q) => q.trim());
      if (plan.thin) plan.thin = dropCutNotes(plan.thin);
    }
  }
  cleanPlanName(plan);
  plan.sizing = withPlanShare(sizing, plan);
  plan.list_source = src.list_source;
  if (src.source_opts) plan.source_opts = src.source_opts;
  // A retry reuses the Campaign record an earlier attempt already made (same plan, same name, same client).
  const campaignRec = await ctx.step('campaign', async () => {
    if (row.campaign_rec) return row.campaign_rec;
    const sameName = (await at.list(CAMPAIGNS, `{Name}='${plan.campaign_name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`, [CP.client], 5)).filter((c) => JSON.stringify(c.fields[CP.client] ?? '').includes(row.ws_rec));
    // Never another plan's Campaign record (two plans of one client may come up with the same name).
    const taken = new Set((await ctx.db.query(`SELECT campaign_rec FROM campaign_plans WHERE id <> $1 AND campaign_rec = ANY($2)`, [row.id, sameName.map((c) => c.id)])).rows.map((r) => String(r.campaign_rec)));
    const same = sameName.find((c) => !taken.has(c.id));
    const id = same?.id ?? await at.create(CAMPAIGNS, { [CP.name]: plan.campaign_name, [CP.client]: [row.ws_rec], [CP.thesis]: thesisText(plan) });
    await ctx.db.query(`UPDATE campaign_plans SET campaign_rec=$2, updated_at=now() WHERE id=$1`, [row.id, id]);
    return id;
  });
  // A revised plan (Alex pressed Request changes on approval 1): the same Campaign record takes the new
  // name and thesis; the old lead list (the old targeting and sample) is unlinked from it, and a new list
  // is made for the new targeting, so the campaign keeps exactly one list.
  if (row.lead_list_rec && row.plan_feedback) {
    const old = row.lead_list_rec;
    await ctx.step('revise', async () => {
      await at.update(CAMPAIGNS, campaignRec, { [CP.name]: plan.campaign_name, [CP.thesis]: thesisText(plan) });
      await at.update(LEAD_LISTS, old, { [LL.whichCampaign]: [] });
      return old;
    });
  }
  const listRec = await ctx.step('leadlist', () => at.create(LEAD_LISTS, leadListFields(plan, row.ws_rec, campaignRec, [row.brief, row.plan_feedback].filter(Boolean).join('\n'), standingSegRules(file?.text))));
  const imports = src.list_source === 'past_replies';
  await ctx.db.query(`UPDATE campaign_plans SET state=CASE WHEN state='planning' THEN $5 ELSE state END, plan=$2, campaign_rec=$3, lead_list_rec=$4, list_source=$6, source_opts=$7, updated_at=now() WHERE id=$1`,
    [row.id, JSON.stringify(plan), campaignRec, listRec, imports ? 'import' : 'filters', src.list_source, src.source_opts ? JSON.stringify(src.source_opts) : null]);
  // Past replies: the engine imports the list itself (never Generate Filters, never DiscoLike).
  if (imports) await queueImport(ctx.db, cfg, { id: row.id, lead_list_rec: listRec, plan_round: row.plan_round, plan });
  const revised = Boolean(row.plan_feedback && row.lead_list_rec);
  await logActivity(cfg, { event: `${revised ? 'Campaign plan revised with your changes' : 'Next campaign planned'}: ${plan.campaign_name}`, type: 'Step done', agent: 'Atlas', details: thesisText(plan), jobId: ctx.job.id }, at);
  return { message: `${revised ? 'Revised' : 'Planned'} ${plan.campaign_name} (${plan.move.replace(/_/g, ' ')}); ${imports ? `importing the list from ${LIST_SOURCE_LABEL.past_replies} (${sourceOptsText(src.source_opts)})` : 'Generate Filters pressed'}`, campaignRec, listRec, listSource: src.list_source };
};

/**
 * Atlas plans a list-only plan (Alex 2026-12-02): one Claude call for the audience (ICP, targeting, who to contact) from
 * Alex's brief, then the Lead List record (no Campaign record, no campaign link) and Generate Filters. No copy, nothing sent.
 */
/** The client file's standing mail-system exclusions, by the client's EmailBison workspace ID ([] when none). */
async function standingFor(cfg: Parameters<Stage>[0]['cfg'], at: AirtableClient, wsRec: string): Promise<string[]> {
  const id = num((await at.list(WORKSPACES, `RECORD_ID()='${wsRec}'`, ['ID'], 1, { byName: true }).catch(() => []))[0]?.fields.ID);
  return id ? standingSegRules(clientFileFor(cfg.knowledgeDir, id)?.text) : [];
}

async function planListOnly(ctx: Parameters<Stage>[0], at: AirtableClient, row: PlanRow) {
  const cfg = ctx.cfg;
  const cap = listCap(row.list_cap) ?? LIST_ONLY_DEFAULT;
  const name = String(row.list_name ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || `${row.client} lead list`;
  const ws = await at.get(WORKSPACES, row.ws_rec, ['fld48x6Yg3v6RP30W', ...Object.keys(FILTER_CLIENT_FIELDS)]);
  const wsName = val(ws?.fields['fld48x6Yg3v6RP30W']) || row.client;
  const offer = Object.entries(FILTER_CLIENT_FIELDS).map(([id, label]) => (val(ws?.fields[id]) ? `${label}: ${val(ws?.fields[id])}` : '')).filter(Boolean).join('\n');
  const user = [
    `Client: ${wsName}. Lead list only: "${name}", up to ${cap.toLocaleString('en-US')} companies, the owner or decision maker at each, verified work emails only.`,
    alexInput(row) || `No brief: plan the audience from the list name "${name}".`,
    `The client's offer (context for who buys; the brief wins):\n${offer || 'UNKNOWN'}`,
  ].join('\n\n');
  if (ctx.dryRun) return { message: `Would plan the list-only "${name}" for ${wsName} (up to ${cap.toLocaleString('en-US')} companies; dry run: Claude not called).` };
  const claude = createClaude({ tag: { agent: 'Atlas', job: 'campaign plans' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl });
  const plan: PlanT = await ctx.paid({
    callKey: `atlas-plan:${row.id}`, provider: 'anthropic', units: 1, scope: 'record',
    run: async (): Promise<PlanT> => claude.structured(PlanAsk, [plannerSystem(cfg.knowledgeDir), rulesFor(cfg.knowledgeDir, 'Atlas', 100_000)], LIST_ONLY_NOTE, user, 'high'),
    dryRunResult: () => ({}) as PlanT,
  });
  plan.campaign_name = name;
  cleanPlanName(plan);
  plan.angles = (plan.angles ?? []).slice(0, 2);
  plan.lead_goal = 0;
  const standing = await standingFor(cfg, at, row.ws_rec);
  const listRec = await ctx.step('leadlist', () => at.create(LEAD_LISTS, listOnlyFields(plan, row.ws_rec, name, cap, String(row.brief ?? ''), standing)));
  await ctx.db.query(`UPDATE campaign_plans SET state=CASE WHEN state='planning' THEN 'filters' ELSE state END, plan=$2, lead_list_rec=$3, updated_at=now() WHERE id=$1`, [row.id, JSON.stringify(plan), listRec]);
  await logActivity(cfg, { event: `List only planned: ${name}`, type: 'Step done', agent: 'Atlas', details: `Up to ${cap.toLocaleString('en-US')} companies, emails only, no campaign.\nICP: ${plan.icp}\nWho to contact: ${plan.persona}`, leadListRecordIds: [listRec], jobId: ctx.job.id }, at);
  return { message: `Planned the list-only "${name}" (up to ${cap.toLocaleString('en-US')} companies); Generate Filters pressed. No campaign, nothing sent.`, listRec };
}

/** Cut a line to `max` characters on a word boundary ("…" when cut). Pure. */
const clip = (s: string, max: number) => { const t = s.replace(/\s+/g, ' ').trim(); if (t.length <= max) return t; const c = t.slice(0, max - 1); return `${c.slice(0, Math.max(c.lastIndexOf(' '), max * 0.6)).replace(/[\s,;:.]+$/, '')}…`; };
/** The market part of a campaign name: "[Acme] US/UK Mobile Apps & Games, $10M+ - DiscoLike (X)" → "US/UK Mobile Apps & Games". Pure. */
export function marketName(p: Pick<PlanT, 'campaign_name' | 'icp'>): string {
  const m = /^\s*\[[^\]]*\]\s*(.+?)\s+-\s+/.exec(p.campaign_name ?? '');
  return clip((m?.[1] ?? p.icp ?? '').split(',')[0].trim() || 'UNKNOWN market', 70);
}
/** The move, in Alex's words (round 3, 2026-11-30): Top up / New campaign / New offer, or a first campaign. */
export const MOVE_LABEL: Record<Move, string> = { top_off: 'Top up', new_vertical: 'New campaign', new_offer_or_copy_test: 'New offer', first_campaign: 'First campaign' };
/**
 * The plan as it is SHOWN (Alex 2026-11-30 / 2026-12-02): every text field Claude wrote is read through rewriteOldRates,
 * so an older plan's "0.47% per email… agency average of 0.17%" shows as emails per interested reply. The engine-filled
 * numbers are kept as they are. The stored plan is never changed. Pure.
 */
export function shownPlan(p: PlanT): PlanT {
  if (!p) return p;
  const t = (x: unknown) => (typeof x === 'string' ? cleanOldRates(x) : x);
  const out: Record<string, unknown> = { ...p };
  for (const k of ['why_move', 'move_why', 'thesis_why', 'who_plain', 'opportunity', 'offer', 'offer_why', 'success', 'take', 'thin', 'destination', 'pain', 'dream_outcome', 'proof'] as const) if (typeof out[k] === 'string') out[k] = t(out[k]);
  for (const k of ['learned', 'why_market'] as const) if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).map(t);
  if (Array.isArray(p.angles)) out.angles = p.angles.map((a) => ({ ...a, hypothesis: String(t(a?.hypothesis ?? '')) }));
  if (Array.isArray(p.comparables)) out.comparables = p.comparables.map((c) => ({ ...c, why: String(t(c?.why ?? '')) }));
  // Results are two numbers only (Alex 2026-12-02): an older plan's third number (interested % of replies) is not shown.
  if (Array.isArray(p.numbers)) out.numbers = p.numbers.filter((n) => !/of replies|^Reply rate/i.test(String(n)));
  return out as PlanT;
}
/** The first sentence of the move's why, without its long brackets (the learned bullets carry the numbers). Pure. */
const firstSentence = (s: string) => { const why = dropOldRate(s ?? '').replace(/\s*\([^()]{25,}\)/g, '').trim(); return (/^(.+?[.!?])(?:\s|$)/.exec(why)?.[1] ?? why).replace(/[.!?]$/, ''); };
/**
 * "What we learned" (Alex 2026-11-30, round 3): 1-2 one-sentence bullets from the last campaign(s) with the key
 * numbers. The planner's own bullets when it wrote them; else the client's results (emails per interested reply, per
 * meeting) and an older plan's "why this market" bullets. [] = a first campaign (the card says so). Pure.
 */
export function learnedBullets(p: PlanT): string[] {
  if (p.move === 'first_campaign') return [];
  if (p.learned?.length) return p.learned.map((b) => clip(b, 320)).filter(Boolean).slice(0, 3);
  const vs = (s: string) => s.replace(/\s*\(agency: 1 per ([\d,]+)\)/, ' vs agency 1 per $1');
  const n = (p.numbers ?? []).filter((x) => !/UNKNOWN/.test(x));
  if (n.length) return [clip(`Past campaigns: ${n.slice(0, 2).map(vs).join('; ')}`, 160), ...(p.why_market?.[0] ? [clip(p.why_market[0], 160)] : [])].slice(0, 2);
  return (p.why_market ?? []).map((b) => clip(b, 160)).slice(0, 2);
}
/** "Top up: vocational schools still reply best" (one line, the why from the plan). Pure. */
export function moveLine(p: PlanT): string {
  const why = p.move_why?.trim() || firstSentence(p.why_move) || p.destination?.trim() || '';
  return `${MOVE_LABEL[p.move] ?? p.move}${why ? `: ${clip(why, 140)}` : ''}`;
}
const n0 = (x: number) => Math.round(x).toLocaleString('en-US');
/**
 * Where the list goal comes from, in one line (Alex 2026-11-30: "where did you get a 7,000 goal from?"; corrected: no
 * fixed default, 2 weeks of sending when the market has it, else what the market has; lead-maxing = the market). Pure.
 */
export function goalSource(g: { type: 'max' | 'test'; leads: number | null; why?: string }): string {
  if (g.type === 'max') return 'as many as possible = lead-maxing client (the market size decides)';
  const n = g.leads ?? MIN_LEADS;
  // Alex 2026-11-30 (corrected): no fixed default; "Goal N = enough for 2 weeks across K campaigns" or "= what this market has".
  return `${n0(n)} = ${g.why?.trim() || 'the size in the plan'}`;
}
/** "Market: ~31,854 matching companies (Check TAM: the filters alone, counted without the lookalike search)"; '' when not counted. Pure. */
export const marketLine = (tam: number | null | undefined, how = 'Check TAM: the filters alone, counted without the lookalike search') => (tam && tam > 0 ? `Market: ~${n0(tam)} matching companies (${how})` : '');
/** The offer line: the plan's offer, else what offerFor found (with its source), else exactly where it looked. Pure. */
export function offerLine(p: PlanT, found?: Found | null): string {
  if (!isUnknown(p.offer)) return `Offer: ${clip(p.offer!, 220)}`;
  if (found) return `Offer: ${found.text}${found.source === 'plan' ? '' : ` (${found.source})`}`;
  return `Offer: NONE FOUND. Looked in: ${OFFER_LOOKED}`;
}
/** The proof line: the plan's proof, else what proofFor found (with its source), else exactly where it looked. Pure. */
export function proofLine(p: PlanT, found?: Found | null, looked?: string[]): string {
  if (!isUnknown(p.proof)) return `Proof: ${p.proof}`;
  if (found) return `Proof: ${found.text} (${found.source})`;
  const where = looked?.length ? looked : p.proof_looked?.length ? p.proof_looked : ['client file', 'portal documents', 'website', 'past approved copy'];
  return `Proof: NONE FOUND. Looked in: ${where.join(', ')}`;
}

/** What a card found for the offer, the proof and the signals (agents/planFacts.ts; empty = not searched). */
export interface CardFound { offer?: Found | null; proof?: Found | null; proofLooked?: string[]; signals?: SignalResult[] | null;
  /** The plan's requirements as the card shows them (Alex 2026-12-02: only real requirements). */
  requirements?: RequirementResult[] | null }

// ---------- The tight plan (Alex 2026-11-30, live review: "it's not bad, just tighten it up") ----------
/** At most `n` words (numbers kept whole), "…" when cut. Pure. */
export function words(t: string, n = 15): string {
  const w = String(t ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (w.length <= n) return w.join(' ');
  return `${w.slice(0, n).join(' ').replace(/[\s,;:.(–-]+$/, '')}…`;
}
/** "Proof: 781 interested leads in 5 months (client website: …)" → the result without its source. Pure. */
const noSource = (t: string) => String(t ?? '').replace(/\s*\([^()]*\)\s*$/, '').trim();
/** The client's own and the agency's emails per interested reply and per meeting from the plan's numbers. Pure. */
function rates(p: PlanT): { own: number | null; agency: number | null; meeting: number | null; agencyMeeting: number | null } {
  const t = (p.numbers ?? []).join(' ');
  const num = (x?: string) => (x ? Number(x.replace(/,/g, '')) : null);
  return { own: num(/1 interested per ([\d,]+) emails/.exec(t)?.[1]), agency: num(/interested per [\d,]+ emails \(agency: 1 per ([\d,]+)\)/.exec(t)?.[1]),
    meeting: num(/1 meeting per ([\d,]+) emails/.exec(t)?.[1]), agencyMeeting: num(/meeting per [\d,]+ emails \(agency: 1 per ([\d,]+)\)/.exec(t)?.[1]) };
}
/** "Top up" / "New campaign from scratch" / "New offer" / "First campaign" / "Timing campaign". Pure. */
export const THESIS_MOVE: Record<Move, string> = { top_off: 'Top up', new_vertical: 'New campaign from scratch', new_offer_or_copy_test: 'New offer', first_campaign: 'First campaign' };
/** The expected numbers, from the real history only (the client's own rate, else the agency's). Pure. */
export function expectedLine(p: PlanT): string {
  const r = rates(p);
  const lead = r.own && r.agency ? (p.move === 'top_off' ? `~1 interested per ${n0(r.own)} emails again (agency 1 per ${n0(r.agency)})` : `near the agency's 1 interested per ${n0(r.agency)} emails (this client so far: 1 per ${n0(r.own)})`)
    : r.agency ? `near the agency's 1 interested per ${n0(r.agency)} emails` : '';
  const lag = r.meeting ? `1 meeting per ~${n0(r.meeting)} emails` : r.agencyMeeting ? `1 meeting per ~${n0(r.agencyMeeting)} emails (agency)` : '';
  if (!lead) return '';
  return `${lead}${lag ? `, then ${lag}` : ''}`;
}
/**
 * Atlas's take when the model wrote none (Alex 2026-11-30: WHY it will work, with the reason; never a repeat of the
 * counts below it). From the real history only. `expect` adds the expected numbers (approval 2, where no success line is). Pure.
 */
export function takeFallback(p: PlanT, o: { listScore?: string; expect?: boolean } = {}): string {
  const market = marketName(p);
  const proof = isUnknown(p.proof) ? '' : words(noSource(p.proof), 10);
  const why = p.timing ? `timed for ${p.timing}` : p.move === 'top_off' ? `lookalikes of the companies that already replied in ${market}`
    : p.move === 'new_vertical' ? `the same offer that worked, taken to ${market}`
      : p.move === 'new_offer_or_copy_test' ? `a new offer for ${market}, so the first 1,000 emails tell us`
        : `the first campaign for this client, so the first 1,000 emails tell us`;
  const list = o.listScore === 'Good' ? ' The list is a good size for this market.' : o.listScore === 'Low' ? ' The list is thin, so it runs out sooner.' : '';
  const exp = expectedLine(p);
  return `It should work because it is ${why}${proof ? `, with proof "${proof}"` : ''}.${o.expect === false ? '' : exp ? ` I expect ${exp}.` : ' No history yet: the first ~1,000 emails set the baseline.'}${list}`;
}
/** The take as one short paragraph: max 3 sentences, ~60 words. Pure. */
export const takeText = (t: string) => { const x = cleanOldRates(String(t ?? '')).replace(/^Atlas's take:\s*/i, '').trim(); return words((x.match(/.+?[.!?](?=\s|$)/gs) ?? [x]).map((y) => y.trim()).slice(0, 3).join(' ') || x, 60); };

/** What the thesis reads besides the plan (the card's facts). */
export interface PlanFacts extends CardFound {
  client?: string | null;
  /** Check TAM's free count of the filters (null = not counted). */
  tam?: number | null;
  /** The list goal (ladderGoal) with its source. */
  goal?: { type: 'max' | 'test'; leads: number | null; why?: string } | null;
  /** Atlas's take (the model's, else takeFallback). */
  take?: string;
  /** A "Requirements: …" line already worked out. */
  requirementsText?: string;
}
/** One thesis section: a label and 1-3 short lines (the first may be a sentence; more are bullets). */
export interface ThesisSection { label: string; text: string; more?: string[] }
/**
 * The campaign thesis (Alex 2026-11-30: "your plan tells me nothing"): a short go-to-market case in plain words, in
 * this order: What we learned (from the replies) · Campaign thesis (top up vs new, and why) · Who we're going after ·
 * Market opportunity · Offer (why this offer, the proof as one clause; the market size under it) · What success looks
 * like. A missing field shows what exists (an older plan's pain, ICP, proof), never an UNKNOWN wall. Pure.
 */
/** Card text never shows UNKNOWN walls (Alex 2026-11-30: use what exists, say what's thin in one line): sentences that
 * say UNKNOWN / NONE FOUND are dropped from the section. Pure. */
export function noUnknown(t: string): string {
  return String(t ?? '').split(/(?<=[.!?])\s+/).filter((x) => !/\bUNKNOWN\b|NONE FOUND/.test(x)).join(' ').trim();
}
/** "Who we're going after" in plain words: employee and revenue ranges (a filter dump) are cut out. Pure. */
export function noFilterDump(t: string): string {
  return String(t ?? '')
    .replace(/,?\s*(?:about|roughly|around)?\s*\d[\d,]*\s*[-–]\s*\d[\d,]*\+?\s*(?:people|employees|empl|staff)\b/gi, '')
    .replace(/,?\s*(?:and\s+)?(?:about|roughly|around)?\s*\$\d[\d.,]*[KMB]?\s*[-–]\s*\$?\d[\d.,]*[KMB]?\+?(?:\s*(?:in\s+)?revenue)?/gi, '')
    .replace(/\s+,/g, ',').replace(/,\s*,/g, ',').replace(/\s{2,}/g, ' ').replace(/,\s*\./g, '.').trim();
}
export function thesisSections(p: PlanT, o: PlanFacts = {}): ThesisSection[] {
  p = shownPlan(p);
  const who = o.client?.trim() || /^\s*\[([^\]]+)\]/.exec(p.campaign_name ?? '')?.[1]?.trim() || 'this client';
  const out: ThesisSection[] = [];
  const learned = learnedBullets(p);
  if (learned.length > 1) out.push({ label: 'What we learned', text: '', more: learned.slice(0, 3) });
  else out.push({ label: 'What we learned', text: learned[0] ?? (p.move === 'first_campaign' ? `first campaign for ${who}, nothing to learn from yet` : `no ${who} campaign has 500+ emails sent yet`) });
  // Which past campaigns it learned from and why they are comparable (apples to apples; a weak match says so).
  if (p.comparables?.length) out.push({ label: 'Learned from', text: p.comparables.slice(0, 3).map((c) => `${c.campaign} (${c.match === 'weak' ? `weak match: ${c.why}` : c.why})`).join('; ') });
  const why = p.thesis_why?.trim() || p.move_why?.trim() || firstSentence(p.why_move) || p.destination?.trim() || '';
  const head = p.timing ? `Timing campaign (${p.timing})` : THESIS_MOVE[p.move] ?? p.move;
  // "Top up: top up: …" never: a why that starts with the move's own words loses them.
  const why2 = why.replace(new RegExp(`^(?:${head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|top[ -]?up|new campaign(?: from scratch)?|new offer)\\s*[:,.-]\\s*`, 'i'), '');
  out.push({ label: 'Campaign thesis', text: `${head}${why2 ? `: ${why2}` : ''}` });
  out.push({ label: "Who we're going after", text: noFilterDump(p.who_plain?.trim() || [p.icp, p.persona && `talking to ${p.persona}`].filter(Boolean).join(', ')) });
  const opp = p.opportunity?.trim() || [p.pain, p.dream_outcome && `they want ${p.dream_outcome.charAt(0).toLowerCase()}${p.dream_outcome.slice(1)}`].filter(Boolean).join('; ');
  if (opp) out.push({ label: 'Market opportunity', text: opp });
  const offer = !isUnknown(p.offer) ? p.offer! : o.offer ? o.offer.text : '';
  const proof = !isUnknown(p.proof) ? noSource(p.proof) : o.proof ? o.proof.text : '';
  const offerWhy = noUnknown(p.offer_why?.trim() || (proof ? `proof: ${proof}` : ''));
  const market = o.tam && o.tam > 0 ? `Market: ~${n0(o.tam)} companies` : '';
  // When the thesis says there is no approved offer, the stored offer line (e.g. Twenty West's old workspace "Cold
  // Traffic Offer" for home renovation) is not shown as the offer; the thesis's hook is (Alex 2026-11-30 live check).
  const noApprovedOffer = /\bUNKNOWN\b|no approved offer|offer is unknown/i.test(p.offer_why ?? '');
  const offerText = noApprovedOffer ? offerWhy : [offer, offerWhy].filter(Boolean).join('. Why: ').replace(/\.\s*Why: proof:/, '. Proof:');
  if (offerText) out.push({ label: 'Offer', text: offerText, more: market ? [market] : [] });
  else out.push({ label: 'Offer', text: 'none found yet (where Atlas looked is in the details)', more: market ? [market] : [] });
  out.push({ label: 'What success looks like', text: p.success?.trim() || expectedLine(p) || 'no history yet: the first ~1,000 emails set the baseline' });
  // Tests replace "Angles A/B" (Alex 2026-11-30): 2-10 real tests; an older plan shows its two angles as the tests.
  const tests = p.tests?.length ? p.tests.slice(0, 10).map((t) => `${t.what}: ${t.a}${t.b ? ` vs ${t.b}` : ''}`)
    : (p.angles ?? []).slice(0, 2).map((a) => `${a.tests}: ${a.name}`);
  out.push(tests.length ? { label: "What we'll test", text: '', more: tests } : { label: "What we'll test", text: 'nothing: a revival of old interested leads' });
  return out;
}
/** The thesis as card lines: "Label: text" and its extra lines as "- …" bullets. Pure. */
const sectionLines = (xs: ThesisSection[]) => xs.flatMap((x) => [x.text ? `${x.label}: ${x.text}` : `${x.label}:`, ...(x.more ?? []).map((m) => (/^Market:/.test(m) ? m : `- ${m}`))]);
/**
 * Approval 1 and every other place a plan is shown (the Decisions card, the campaign's Thesis tab): Atlas's take on
 * top (the 1-2 sentence WHY), the campaign thesis sections, the list size at the bottom. Pure.
 */
export function planLines(p: PlanT, o: PlanFacts = {}): string[] {
  p = shownPlan(p);
  const take = takeText(o.take || p.take || takeFallback(p, { expect: false }));
  const g = o.goal ?? ladderGoal(p);
  return [`Atlas's take: ${take}`, ...sectionLines(thesisSections(p, o)), `List: ${g.type === 'max' ? 'as many leads as the market gives (lead-maxing client)' : `${n0(g.leads ?? MIN_LEADS)} leads = ${g.why ?? 'the size in the plan'}`}`,
    p.thin?.trim() ? `Thin data: ${p.thin.trim()}` : ''].filter(Boolean);
}
/** The long version for "Show full plan": the move's reasoning, the filters, offer and proof with their sources, the angles. Pure. */
export function planFull(p: PlanT, o: PlanFacts = {}): string[] {
  p = shownPlan(p);
  const c = p.sizing;
  return [
    `Move: ${p.move.replace(/_/g, ' ')}. Why: ${dropOldRate(p.why_move)}${p.move_why ? ` (${p.move_why})` : ''}`,
    ...(p.numbers?.length ? [`Client results: ${p.numbers.join(' · ')}`] : []),
    `ICP (the filters): ${p.icp}`, `Who to contact: ${p.persona}`, marketLine(o.tam),
    offerLine(p, o.offer), proofLine(p, o.proof, o.proofLooked),
    o.requirementsText ?? requirementsLine(o.requirements),
    ...p.angles.slice(0, 2).map((a, i) => `Angle ${String.fromCharCode(65 + i)}: ${a.name} (tests ${a.tests}): ${a.hypothesis}`),
    c ? `2 weeks of this campaign's sending: ${sendingWhy(c)} = ${n0(twoWeekLeads(c) ?? 0)} leads (the ideal, not a minimum); the client has ${c.inboxes} inboxes, ${c.campaigns} campaign${c.campaigns === 1 ? '' : 's'} sending with this one` : '',
  ].filter(Boolean);
}

/**
 * Approval 1 (Alex 2026-11-30: tightened). Issue = planLines (the take on top, one short line per section). Checked =
 * the first 100 companies and Atlas's questions. Details ("Show full plan") = planFull, the brief echo, the first 100's
 * summary and how the list is sized. `leadMax` = a lead-maxing client. Pure.
 */
export function approvalText(p: PlanT, sample: { good: number; bad: number; fitRate: string; summary: string; sheet: string; tam?: number | null }, alex: { brief?: string | null; changes?: string | null; client?: string | null } & CardFound = {}, est: YieldEstimate = expectedYield(planAudienceText(p)), leadMax: boolean = p.lead_max === true): { title: string; issue: string; checked: string; fix: string; details: string } {
  const goal = ladderGoal(p, leadMax, { tam: sample.tam ?? null, yield: est.yield });
  // Yield math (Alex 2026-11-30): the first pull is goal ÷ expected yield × 1.2, never fixed rungs or goal ÷ 4.
  const first = startLadder(goal, sample.tam ?? null, est);
  const climb = `Companies: ${(first.note ?? "").replace(/^Plan: /, '')}. Yield: ${est.why}. Then the real yield is measured and only the shortfall is pulled, in one go${goal.type === 'max' ? ' (stops when the market is used up)' : goal.proven ? ' (stops at the goal or when the market is used up)' : `; past ${TEST_APPROVED_COMPANIES.toLocaleString('en-US')} companies only with your OK`}.`;
  const facts: PlanFacts = { client: alex.client, tam: sample.tam ?? null, offer: alex.offer, proof: alex.proof, proofLooked: alex.proofLooked, requirements: alex.requirements, goal };
  const fit = pctNum(sample.fitRate ?? '');
  // The Lead List's fit rate is an Airtable percent (a fraction, 0.81) or text ("81%"): shown as a percent either way.
  const sampleLine = `${sample.good} fit, ${sample.bad} not (${fit !== undefined ? `${fit}%, ${score(fit, NORMS.companyUsable)}` : 'fit rate UNKNOWN'})${sample.sheet ? ` · Sheet: ${sample.sheet}` : ''}`;
  const checked = [
    `First 100 companies: ${sampleLine}`,
    p.questions_for_alex.length ? `Questions for you:\n${p.questions_for_alex.map((q) => `- ${q}`).join('\n')}` : '',
  ].filter(Boolean);
  const team = [
    [alex.brief?.trim() && `Your brief: ${alex.brief.trim()}`, alex.changes?.trim() && `Your changes: ${alex.changes.trim()}`].filter(Boolean).join('\n'),
    planFull(p, facts).join('\n'),
    sample.summary ? `What the first 100 look like: ${sample.summary.slice(0, 600)}` : '',
    `How the list is sized: ${climb}`,
  ].filter(Boolean);
  return {
    title: `Approve campaign plan: ${p.campaign_name}`,
    issue: planLines(p, facts).join('\n'),
    checked: checked.join('\n\n'),
    fix: `✅ = build the list (${goal.type === 'max' ? 'as many leads as the market gives' : `${goal.leads!.toLocaleString('en-US')} leads`}, first pull ${first.target.toLocaleString('en-US')} companies) and Scribe writes the copy.\n❌ = stop here, nothing more is spent.`,
    details: team.join('\n\n'),
  };
}

let replierFallbackAt = 0;
/** Every few minutes: start plans for triggers, press the next Lead List button, post approval 1. */
export const campaignPipelineStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const out: string[] = [];
  // 1. Triggers (at most one new plan per run; at most cfg.campaignPlansMaxOpen open at a time).
  // List-only plans (2026-12-02) are not campaigns: they never hold up a campaign trigger or a client's campaign cap.
  const open = (await ctx.db.query(`SELECT ws_rec FROM campaign_plans WHERE state = ANY($1) AND NOT list_only`, [OPEN])).rows.map((r) => String(r.ws_rec));
  /** New clients (active, paying, no campaign sent yet): the same "new:" trigger also starts Atlas's AI replier setup (2026-11-28). */
  let newClients: { ws: string; client: string }[] | null = null;
  if (open.length < cfg.campaignPlansMaxOpen) {
    const all = await campaignStats(at);
    const seen = new Set((await ctx.db.query('SELECT trigger_key FROM campaign_plans')).rows.map((r) => String(r.trigger_key)));
    const clients = await at.list(WORKSPACES, `AND({Status}='Active',FIND('Paying',{Client Type}))`, ['Name', 'Created'], 200, { byName: true });
    newClients = clients.filter((w) => !all.some((c) => c.client === w.id)).map((w) => ({ ws: w.id, client: val(w.fields.Name) }));
    const candidates: { key: string; ws: string; client: string }[] = [];
    // A Direct + Generic pair is ONE audience (Alex 2026-11-30): one plan per pair, never two.
    const pairBase = (n: string) => n.replace(/\s*[-–]\s*(?:Direct|Generic)(?: Emails)?\s*$/i, '').trim().toLowerCase();
    const basesTaken = new Set(all.filter((c) => seen.has(`next:${c.id}`)).map((c) => `${c.client}|${pairBase(c.name)}`));
    for (const c of all.filter((x) => /active/i.test(x.status) && x.progress >= 0.6 && x.progress < 1)) {
      const base = `${c.client}|${pairBase(c.name)}`;
      if (basesTaken.has(base)) continue;
      const cl = clients.find((w) => w.id === c.client); if (cl) { candidates.push({ key: `next:${c.id}`, ws: c.client, client: val(cl.fields.Name) }); basesTaken.add(base); }
    }
    // New-client onboarding (Alex 2026-11-29): the first campaign waits for the onboarding call info (form + call),
    // and a client Atlas onboards starts here once both are in, even before its Client Type says Paying.
    const onboarding = onboardingIsOn(cfg) ? await import('./onboarding.js') : null;
    const held = new Map<string, string>();
    for (const w of clients) {
      if (all.some((c) => c.client === w.id)) continue;
      if (onboarding) {
        const h = onboarding.holdFirstCampaign(await onboarding.onboardingRow(ctx.db, [w.id]), val(w.fields.Created) || w.createdTime || '', new Date());
        if (h.hold) { held.set(w.id, h.reason); continue; }
      }
      candidates.push({ key: `new:${w.id}`, ws: w.id, client: val(w.fields.Name) });
    }
    if (onboarding) {
      for (const o of (await ctx.db.query(`SELECT ws_rec, client, state, facts, call_done_at FROM client_onboarding WHERE state <> 'done' ORDER BY id`)).rows) {
        if (clients.some((w) => w.id === o.ws_rec) || all.some((c) => c.client === o.ws_rec)) continue;
        if (!onboarding.holdFirstCampaign(o, '', new Date()).hold) candidates.push({ key: `new:${o.ws_rec}`, ws: String(o.ws_rec), client: String(o.client) });
      }
      for (const [ws, why] of held) if (!seen.has(`new:${ws}`)) out.push(`first campaign for ${val(clients.find((w) => w.id === ws)?.fields.Name) || ws} held: ${why}`);
    }
    // Several plans per client at once (Alex 2026-11-30): a client is skipped only at PLANS_PER_CLIENT_MAX plans in progress.
    const perClient = new Map<string, number>();
    for (const r of (await ctx.db.query(`SELECT ws_rec, count(*)::int AS n FROM campaign_plans WHERE state = ANY($1) AND NOT list_only GROUP BY ws_rec`, [ACTIVE])).rows) perClient.set(String(r.ws_rec), Number(r.n));
    const next = candidates.find((c) => !seen.has(c.key) && (perClient.get(c.ws) ?? 0) < Math.max(1, cfg.plansPerClientMax));
    if (next && !ctx.dryRun) {
      // A new client's plan launches the day its inboxes finish warming up (when that day is already known).
      const lnb = next.key.startsWith('new:') && onboarding ? (await onboarding.launchGateFor(ctx.db, next.ws)).until : null;
      const id = (await ctx.db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, launch_not_before) VALUES ($1,$2,$3,'planning',$4::date) ON CONFLICT (trigger_key) DO NOTHING RETURNING id`, [next.key, next.ws, next.client, lnb])).rows[0]?.id;
      if (id) out.push(`plan ${id} started for ${next.client} (${next.key})${lnb ? `, launch not before ${lnb}` : ''}`);
    } else if (next) out.push(`would start a plan for ${next.client} (${next.key})`);
  }
  // 1a. A new client's AI reply settings: Atlas drafts them once and posts one card (agents/replierSetup.ts).
  // (Plans maxed out: the client list was not read above; read it here at most once an hour.)
  if (newClients === null && Date.now() - replierFallbackAt > 3_600_000) {
    replierFallbackAt = Date.now();
    const all = await campaignStats(at);
    const clients = await at.list(WORKSPACES, `AND({Status}='Active',FIND('Paying',{Client Type}))`, ['Name'], 200, { byName: true });
    newClients = clients.filter((w) => !all.some((c) => c.client === w.id)).map((w) => ({ ws: w.id, client: val(w.fields.Name) }));
  }
  if (newClients?.length) {
    const { replierSetupForNew } = await import('./replierSetup.js');
    // New-client onboarding (2026-11-29): the AI reply settings wait for the onboarding form (the draft is built from it).
    const ready = onboardingIsOn(cfg) ? await (await import('./onboarding.js')).replierReady(ctx.db, newClients) : newClients;
    out.push(...await replierSetupForNew(ctx.db, cfg, at, ready, ctx.dryRun));
  }
  // 1b. A plan whose planning job failed is set aside (stuck) so it stops blocking new plans; retry with campaign-plan-retry.
  for (const p of (await ctx.db.query(`SELECT p.id, p.plan_round, j.error FROM campaign_plans p
      JOIN LATERAL (SELECT status, error FROM jobs WHERE kind='atlas.plan' AND record_id='atlas-plan-' || p.id ORDER BY id DESC LIMIT 1) j ON true
      WHERE p.state='planning' AND j.status='failed'`)).rows) {
    if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='stuck', plan_error=$2, updated_at=now() WHERE id=$1`, [p.id, String(p.error ?? '').slice(0, 1000)]);
    out.push(`plan ${p.id}: planning failed, set aside (${String(p.error ?? '').slice(0, 120)})`);
  }
  // 2. Advance active plans by reading their Lead List record (the bridge runs the buttons).
  const rows = (await ctx.db.query(`SELECT * FROM campaign_plans WHERE state = ANY($1) ORDER BY id`, [ACTIVE])).rows as PlanRowX[];
  for (const r of rows) {
    if (r.state === 'planning' || !r.lead_list_rec || !r.plan) continue;
    const say = (s: string) => out.push(`plan ${r.id}: ${s}`);
    const setState = async (state: string, extra = '') => { if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state=$2${extra}, updated_at=now() WHERE id=$1`, [r.id, state]); };
    // Waiting on a ✅/❌: a ❌ ends the plan (approval 2 ❌: the copy waits for Alex's notes).
    if (WAITING[r.state]) {
      const two = r.state === 'approval2' || r.state === 'prospect_email';
      const dec = two ? r.decision2_rec : r.decision_rec;
      const d = dec ? await at.get(DECISIONS, dec, [DF.status]) : null;
      // ❌ on a list-size card ends the ladder only: the list keeps what it has and goes on to the copy and QA.
      if (r.state === 'approval_ladder' && val(d?.fields[DF.status]) === 'Rejected') {
        const lad = { ...(r.ladder as LadderState), ended: 'declined', flag: `You said no to ${(r.ladder?.asked ?? 0).toLocaleString('en-US')} companies: the list stays at ${(r.ladder?.rungs.at(-1)?.leads ?? 0).toLocaleString('en-US')} leads`, asked: undefined };
        if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='verify', ladder=$2, updated_at=now() WHERE id=$1`, [r.id, JSON.stringify(lad)]);
        say(`list size ❌: ${lad.flag}; going on with the list as it is`); continue;
      }
      if (val(d?.fields[DF.status]) === 'Rejected') { await setState(two ? 'copy_rejected' : 'rejected'); say(r.state === 'prospect_email' ? 'prospect email ❌: nothing sent; the copy waits for your notes' : two ? 'copy ❌: waiting for your notes (campaign-copy <plan> "<notes>")' : '❌: stopped, nothing more is spent'); }
      continue;
    }
    // With the client: read the portal answer on the Campaign.
    if (r.state === 'client_review') {
      if (!r.campaign_rec) continue;
      // Dulcy's own campaign (Alex 2026-11-29): no client review, even for a plan already waiting in it.
      if (reviewPath(r.ws_rec) === 'dulcy') { await skipClientReview(ctx, at, r); say(`${SKIP_NOTE} → spintax, inboxes, build`); continue; }
      const c = await at.get(CAMPAIGNS, r.campaign_rec, [CC.workflow, CC.clientFeedback, CC.selectChanges, CC.reviewFeedback, CC.additionalContext, CC.approvalSource]);
      const wf = val(c?.fields[CC.workflow]);
      // Feedback already on the Campaign when it was sent (an earlier round, e.g. Alex's own pull-back) is not an answer
      // (2026-12-04: MJJ Repair Overflow was pulled back from the portal by its round-5 "Request Changes").
      // The feedback fields are lookups of every Campaign Feedback record, oldest first: the newest answer is the last.
      const last = (v: unknown) => (Array.isArray(v) ? val(v[v.length - 1]) : val(v));
      const fb = portalFeedbackSig(c?.fields ?? {}) === (r.portal_feedback_seen ?? null) ? '' : last(c?.fields[CC.clientFeedback]);
      if (wf === 'Approved' || /approve campaign/i.test(fb)) { await setState('client_approved'); say(`client approved (${val(c?.fields[CC.approvalSource]) || 'portal'})`); }
      else if (wf === 'Changes Requested' || /request changes/i.test(fb)) {
        const notes = [`Area: ${last(c?.fields[CC.selectChanges]) || 'Copy'}`, last(c?.fields[CC.reviewFeedback]), last(c?.fields[CC.additionalContext])].filter(Boolean).join('\n');
        if (!/copy|entire/i.test(last(c?.fields[CC.selectChanges]) || 'copy')) { await setState('stuck'); say(`client asked for list changes (${notes.replace(/\n/g, ' · ')}): over to you`); continue; }
        if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='approval2_wait', copy_state='queued', copy_round=copy_round+1, copy_feedback=right(concat_ws(E'\n\n', NULLIF(copy_feedback, ''), 'Round ' || (copy_round + 1) || ': ' || $2), 8000), updated_at=now() WHERE id=$1`, [r.id, notes.slice(0, 4000)]);
        say('client asked for copy changes → Scribe rewrites, then approval 2 again');
      }
      continue;
    }
    // After the client approves (Alex 2026-11-25): copy back in place → spintax → free healthy inboxes → Build → Launch.
    if (LAUNCH_STATES.has(r.state)) {
      // Sent back before the build (Alex 2026-12-09: the client asked for changes in Slack, or a copy card resubmitted it):
      // back to client review, so the client's notes go to Scribe and the old copy is never built.
      if (r.campaign_rec && PLAN_BEFORE_BUILD.has(r.state)) {
        const wf = val((await at.get(CAMPAIGNS, r.campaign_rec, [CC.workflow]))?.fields[CC.workflow]);
        if (['Client Review', 'Changes Requested'].includes(wf)) { await setState('client_review'); say(`back in ${wf} before the build → waiting on the client again`); continue; }
      }
      if (r.campaign_rec && r.copy) await advanceToLive(ctx, at, planLaunchItem(r), planLaunchStore(ctx.db, r.id), say);
      continue;
    }
    // Dulcy Free Campaigns (Alex 2026-11-29): Atlas (re)drafts the prospect email and posts its card; then the plan
    // waits for the prospect's answer, which Alex marks in HQ (no auto-approve).
    if (r.state === 'prospect_draft') { const { draft } = await draftFreeEmail(ctx, at, r); say(`prospect email drafted (round ${draft.round}) → card posted`); continue; }
    if (r.state === 'prospect_review') continue;
    if (r.state === 'approval2_wait') { // copy rewrite after client feedback → approval 2 again
      if (r.copy_state === 'ready') { if (!ctx.dryRun) await postApproval2(ctx, at, r); say('rewritten copy → approval 2 posted'); }
      continue;
    }
    // An imported list (past replies, 2026-12-11): the engine's own import job, before the Lead List has any Engine Status.
    if (r.state === 'import') { await advanceImport(ctx, at, r, say); continue; }
    const ll = await at.get(LEAD_LISTS, r.lead_list_rec, [F.engineStatus, F.engineAction, F.engineJobId, F.expansionTarget, F.tamCheck, F.sourceCount, F.companyGood, F.companyBad, F.companyFitRate, F.companySummary, F.sheetLink, F.contactGood, F.contactBad, F.contactFitRate, F.contactSummary, F.leads, F.finalDirect, F.finalGeneric, F.verifyGood, F.verifyRisky, F.verifyBad, F.engineMessage, F.useLeadMagic, F.contactFiltersJson, F.filtersJson, LL.qa]);
    if (!ll) continue;
    const st = val(ll.fields[F.engineStatus]); const pending = !!val(ll.fields[F.engineAction]);
    if (pending || !['Done', 'Failed', 'Needs Review'].includes(st)) continue;
    if (r.state === 'tam') { await advanceTam(ctx, at, r, setState, say); continue; }
    if (r.state === 'requirements') {
      if (!await requirementsEnded(ctx, r, say)) continue;
      const press = async (action: string, extra: Record<string, unknown> = {}) => {
        if (ctx.dryRun) return;
        await at.update(LEAD_LISTS, r.lead_list_rec!, { ...extra, [F.engineAction]: action });
        await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `${action}: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
          detail: `Plan ${r.id}, requirements checked. Atlas pressed ${action}; Scout's list stage runs it (the bridge starts it).`, jobKind: null, key: `plan:${r.id}:requirements:${action}:${ctx.job.id}` });
      };
      await afterExpand(r, press, setState, say); continue;
    }
    const jobKind = (await ctx.db.query('SELECT kind FROM jobs WHERE id = $1', [Number(String(val(ll.fields[F.engineJobId])).split(',')[0]) || 0])).rows[0]?.kind as string | undefined;
    const step = STEPS[r.state];
    if (!step) continue;
    const press = async (action: string, extra: Record<string, unknown> = {}) => {
      if (ctx.dryRun) return;
      await at.update(LEAD_LISTS, r.lead_list_rec!, { ...extra, [F.engineAction]: action });
      // Atlas → Scout: the next list step of this campaign (HQ Team → Agent conversations). Round 6.
      await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `${action}: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
        detail: `Plan ${r.id}, step "${r.state}" done on the Lead List. Atlas pressed ${action}; Scout's list stage runs it (the bridge starts it).`, jobKind: null, key: `plan:${r.id}:${r.state}:${action}:${ctx.job.id}` });
    };
    // List only, phone numbers (Alex 2026-12-02): done or stopped, the list moves on (the emails are ready either way);
    // the ready message says what happened to the phone numbers. A press the bridge refused (no job made) moves on too.
    if (r.list_only && (r.state === 'enrich_run' || r.state === 'phones') && (jobKind === step.after || st !== 'Done')) {
      await listPhonesNext(ctx, at, r, ll.fields, r.state, press, setState, say); continue;
    }
    if (st !== 'Done' && (jobKind === undefined || jobKind === step.after)) {
      // The plain reason goes on the plan too (HQ and campaign-plans show it; 2026-12-02).
      const why = `${jobKind ?? 'step'} ${st}, stopped (see the Lead List: ${val(ll.fields[F.engineMessage]).slice(0, 200)})`;
      if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='stuck', plan_error=$2, updated_at=now() WHERE id=$1`, [r.id, why.slice(0, 1000)]);
      say(why); continue;
    }
    if (jobKind !== step.after) continue; // the bridge has not finished this plan's step yet
    switch (r.state) {
      case 'filters': {
        // Alex 2026-11-28: the TAM runs after the filters and before the 100 companies (confirm the filter size first).
        const filtersJob = Number(String(val(ll.fields[F.engineJobId])).split(',')[0]) || 0;
        if (!ctx.dryRun) await queueTam(ctx, r, filtersJob);
        await setState('tam'); say('filters done → Check TAM (free count)'); break;
      }
      case 'sample': {
        // List only (Alex 2026-12-02): his chat ✅ on the size is the approval, so no approval 1: straight to the capped pull.
        if (r.list_only) {
          const cap = listCap(r.list_cap) ?? LIST_ONLY_DEFAULT;
          await press('Expand Companies', { [F.sampleApproved]: true, [F.expansionTarget]: cap });
          await setState('expand'); say(`list only: sample done → expand companies to ${cap.toLocaleString('en-US')} (the cap Alex approved)`); break;
        }
        const a = await approval1Card(ctx.db, at, cfg, r, ll.fields);
        if (!ctx.dryRun) {
          const dec = await at.create(DECISIONS, { [DF.title]: a.title, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: r.client, [DF.issue]: a.issue, [DF.checked]: a.checked, [DF.fix]: a.fix, [DF.details]: a.details, [DF.action]: 'Approve Campaign Plan', [DF.actionInput]: JSON.stringify({ planId: r.id }) });
          await ctx.db.query(`UPDATE campaign_plans SET state='approval1', decision_rec=$2, updated_at=now() WHERE id=$1`, [r.id, dec]);
        }
        say('sample done → approval 1 posted'); break;
      }
      case 'expand': {
        // Requirements the filters can't hold (Alex 2026-12-02) are checked per company BEFORE contacts.
        const expandJob = Number(String(val(ll.fields[F.engineJobId])).split(',')[0]) || 0;
        if (await queueRequirements(ctx, r, savedFilters(ll.fields[F.filtersJson]), expandJob)) { await setState('requirements'); say('companies expanded → requirements checked per company before contacts'); break; }
        await afterExpand(r, press, setState, say); break;
      }
      case 'contacts_sample': {
        const rate = pctNum(val(ll.fields[F.contactFitRate]));
        if (rate !== undefined && rate >= CONTACT_OK) { await press('Find Contacts', { [F.contactApproved]: true }); await setState('contacts'); say(`contact sample ${rate}% usable → all contacts`); }
        else {
          if (!ctx.dryRun) {
            const dec = await at.create(DECISIONS, { [DF.title]: `Contact sample low: ${r.plan.campaign_name}`, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: r.client,
              [DF.issue]: `Only ${rate ?? 'UNKNOWN'}% of the sample contacts are usable (needs ${CONTACT_OK}%).`, [DF.checked]: `${num(ll.fields[F.contactGood])} usable, ${num(ll.fields[F.contactBad])} cut.\n${val(ll.fields[F.contactSummary]).slice(0, 600)}`,
              [DF.fix]: '✅ = find all contacts anyway. ❌ = stop; fix the titles on the Lead List first.', [DF.details]: `Plan ${r.id}, Lead List ${r.lead_list_rec}.`, [DF.action]: 'Approve Contact Sample', [DF.actionInput]: JSON.stringify({ planId: r.id }) });
            await ctx.db.query(`UPDATE campaign_plans SET state='approval_contacts', decision_rec=$2, updated_at=now() WHERE id=$1`, [r.id, dec]);
          }
          say(`contact sample ${rate ?? '?'}% usable → asked you`);
        }
        break;
      }
      case 'contacts': await press('Verify and Finalize'); await setState('verify'); say('contacts found → verify'); break;
      case 'verify': {
        // List only: verified = the emails are done. No ladder, no copy, no QA, no campaign. Phone numbers next when the
        // card asked for them (business, then mobile); else one message to Alex.
        if (r.list_only) { await listPhonesNext(ctx, at, r, ll.fields, 'verify', press, setState, say); break; }
        // The SOP ladder first: short of the goal = the next rung (or a size card for Alex); the copy keeps going meanwhile.
        if (await climbLadder(ctx, at, r, ll.fields, press, say)) break;
        // The copy decides whether the list needs enrichment (its custom {VARIABLES}), so wait for it.
        if (r.copy_state !== 'ready' || !r.copy) { say(`verified (${num(ll.fields[F.leads])} leads), waiting for the copy`); break; }
        const req = enrichmentRequest(r.copy);
        if (req) { await press('Prepare Enrichment Prompt', { [LL_CUSTOM_VARS]: req }); await setState('enrich_prompt'); say(`verified → enrichment for ${r.copy.custom_variables.map((v) => `{${v.name}}`).join(', ')}`); }
        else { await press('Skip Enrichment'); await setState('enrich'); say(`verified (${num(ll.fields[F.leads])} leads) → QA next`); }
        break;
      }
      case 'enrich_prompt': await press('Run Enrichment'); await setState('enrich_run'); say('enrichment prompt ready → enriching'); break;
      case 'enrich_run': case 'enrich':
        await press('Run Automated QA'); await setState('qa'); say('list + copy ready → automated QA'); break;
      case 'qa':
        // A failed QA is a finished job too (Engine Status Done): stop here, never post "QA passed" for it (2026-11-30).
        if (val(ll.fields[LL.qa]) !== 'Passed') {
          const why = `${QA_FAILED_PREFIX} (QA Status ${val(ll.fields[LL.qa]) || 'empty'}): ${val(ll.fields[F.engineMessage]).slice(0, 300)}. Fix the list, then campaign-plan-continue ${r.id} (presses Run Automated QA again)`;
          if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='stuck', plan_error=$2, updated_at=now() WHERE id=$1`, [r.id, why.slice(0, 1000)]);
          say(why); break;
        }
        if (!ctx.dryRun) await postApproval2(ctx, at, r, listFacts(ll.fields, r.ladder)); say('QA passed → approval 2 posted'); break;
    }
  }
  // 3. Hand-built campaigns (no plan) the client approved: the same step as a plan's (Alex 2026-11-29).
  try { out.push(...await handBuiltApprovals(ctx.db, at, { dryRun: ctx.dryRun, jobId: ctx.job.id })); }
  catch (e) { out.push(`hand-built approvals not read: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  // 3a. Dulcy's own hand-built campaigns just approved with "Skip client approval": the engine presses Generate
  // spintax itself (Alex 2026-11-30: "Yes have it press it for me"), once per approval.
  try { out.push(...await dulcySkipSpintax(ctx.db, at, { dryRun: ctx.dryRun, jobId: ctx.job.id })); }
  catch (e) { out.push(`Dulcy skip-approval spintax not pressed: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  // 3b. Dulcy's own hand-built campaigns approved with "Skip client approval": the same launch steps once the
  // spintax is asked for (Alex 2026-11-29: "yes"). Dulcy Free Campaigns are not included (their prospect approves).
  try { out.push(...await dulcySkipApprovals(ctx.db, at, { dryRun: ctx.dryRun, jobId: ctx.job.id })); }
  catch (e) { out.push(`Dulcy skip-approval campaigns not read: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  // 4. ...and after their spintax: inboxes, Build, Launch, the plan's own steps (Alex 2026-11-29).
  try { out.push(...await handBuiltLaunches(ctx, at)); }
  catch (e) { out.push(`hand-built launches not moved: ${String((e as Error).message ?? e).slice(0, 160)}`); }
  const planning = (await ctx.db.query(`SELECT id FROM campaign_plans WHERE state='planning'`)).rows.map((x) => Number(x.id));
  // HQ: Atlas's task per plan follows its state (loaded on use; a task-list problem never stops the pipeline).
  await (await import('../hq/generators.js')).syncPlanTasks(ctx.db).catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'plan tasks not synced', err: String(e).slice(0, 200) })));
  return { message: out.length ? out.join('; ') : 'Nothing to do', planning };
};

/** The counts the "list ready" message gives (Lead List fields after Verify and Finalize), and the phone lines. Pure. */
export function listReadyText(x: { name: string; client: string; cap: number; fields: Record<string, unknown>; phones?: string[] }): string {
  const f = x.fields; const n = (k: string) => num(f[k]).toLocaleString('en-US');
  const sheet = val(f[F.sheetLink]);
  const phones = x.phones ?? [];
  return [
    `**List ready: ${x.name}** (${x.client}, list only).`,
    `Companies found: ${n(F.companyGood)} usable (cap ${x.cap.toLocaleString('en-US')}).`,
    `Contacts: ${n(F.contactGood)}.`,
    `Verified emails: ${n(F.leads)} (MillionVerifier: ${n(F.verifyGood)} good, ${n(F.verifyRisky)} risky, ${n(F.verifyBad)} bad).`,
    ...phones,
    sheet ? `Sheet: ${sheet}` : 'Sheet: no link on the Lead List yet (open the list in HQ).',
    phones.length ? 'No campaign was made and nothing was sent.' : 'Emails only: no campaign was made and nothing was sent.',
  ].join('\n');
}

/** A phone step's job, as the ready message reads it (the newest leadlist.enrich / leadlist.phones job of the list). */
export interface PhoneJob { status: string; result: any; error: string | null }
const phonePct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '0%');
/**
 * The phone lines of the ready message (Alex 2026-12-02: "Mobiles found: N of M"), one per kind the card asked for.
 * Only numbers the job reported; a step that stopped or ran dry says so plainly. Pure.
 */
export function phoneLines(kind: PhonesKind, x: { leads: number; business?: PhoneJob | null; mobile?: PhoneJob | null }): string[] {
  const out: string[] = [];
  const n = (v: number) => v.toLocaleString('en-US');
  const why = (j: PhoneJob) => String(j.error ?? j.result?.message ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 160);
  if (wantsBusiness(kind)) {
    const j = x.business;
    if (!x.leads) out.push('Business numbers: none researched (no verified leads).');
    else if (!j) out.push('Business numbers: not run (UNKNOWN why: check the list in HQ).');
    else if (j.status !== 'succeeded') out.push(`Business numbers: stopped (${why(j)}). The emails are ready; "Run enrichment" on the list tries again.`);
    else if (j.result?.dryRun) out.push('Business numbers: dry run (leadlist.enrich is not in LIVE_STAGES on the server): none researched.');
    else {
      const e = j.result?.enrichment ?? {};
      const rows = Number(e.rows) || 0; const found = Math.max(0, rows - Math.max(0, Number(e.stillMissing) || 0));
      const companies = Number(e.entities) || 0;
      out.push(rows
        ? `Business numbers found: ${n(found)} of ${n(rows)} (${phonePct(found, rows)}; DiscoGen, from each company's website; ${n(companies)} companies researched). Column "Business Phone".`
        : `Business numbers: DiscoGen researched ${n(companies)} companies (column "Business Phone").`);
    }
  }
  if (wantsMobile(kind)) {
    const j = x.mobile;
    if (!x.leads) out.push('Mobile numbers: none looked up (no verified leads).');
    else if (!j) out.push('Mobile numbers: not run (UNKNOWN why: check the list in HQ).');
    else if (j.status !== 'succeeded') out.push(`Mobile numbers: stopped (${why(j)}). The emails are ready; "Get phone numbers" on the list tries again (never paid twice).`);
    else if (j.result?.dryRun) out.push('Mobile numbers: dry run (leadlist.phones is not in LIVE_STAGES on the server): none looked up.');
    else {
      const found = Number(j.result?.found) || 0, total = Number(j.result?.total) || 0;
      out.push(`Mobiles found: ${n(found)} of ${n(total)} (${phonePct(found, total)}; LeadMagic Mobile Finder, ${n(Number(j.result?.credits) || 0)} credits, ${n(Number(j.result?.reused) || 0)} reused free). Columns "Phone" + "Phone Verified".`);
    }
  }
  return out;
}

/**
 * List only, after Verify and after each phone step: the next phone step the card asked for (business numbers, then
 * mobile numbers; prepaid credits, no card: the list card's ✅ is the go), else the list is ready.
 */
async function listPhonesNext(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, fields: Record<string, unknown>, from: string,
  press: (action: string, extra?: Record<string, unknown>) => Promise<void>, setState: (state: string) => Promise<void>, say: (s: string) => void) {
  const kind = phonesKind(r.list_phones);
  const leads = num(fields[F.leads]);
  const lead = `verified (${leads.toLocaleString('en-US')} leads)`;
  if (leads > 0 && from === 'verify' && wantsBusiness(kind)) {
    await press('Run Enrichment', { [LL_CUSTOM_VARS]: BUSINESS_PHONE_PROMPT });
    await setState('enrich_run'); say(`list only: ${lead} → business numbers (DiscoGen, each company's website)`); return;
  }
  if (leads > 0 && from !== 'phones' && wantsMobile(kind)) {
    await press('Get Phone Numbers');
    await setState('phones'); say(`list only: ${from === 'verify' ? lead : 'business numbers done'} → mobile numbers (LeadMagic Mobile Finder)`); return;
  }
  await listReady(ctx, at, r, fields, say);
}

/** A list-only plan whose list is done: the plan ends at list_ready and Ada tells Alex once (counts, phones, the sheet). */
async function listReady(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, fields: Record<string, unknown>, say: (s: string) => void) {
  const name = String(r.list_name ?? '') || r.plan?.campaign_name || `list plan ${r.id}`;
  const kind = phonesKind(r.list_phones);
  let phones: string[] = [];
  if (kind !== 'none') {
    const jobs = (await ctx.db.query(`SELECT DISTINCT ON (kind) kind, status, result, error FROM jobs WHERE record_id=$1 AND kind IN ('leadlist.enrich','leadlist.phones') ORDER BY kind, id DESC`, [r.lead_list_rec])).rows;
    const by = (k: string) => (jobs.find((j) => j.kind === k) as PhoneJob | undefined) ?? null;
    phones = phoneLines(kind, { leads: num(fields[F.leads]), business: by('leadlist.enrich'), mobile: by('leadlist.phones') });
  }
  const text = listReadyText({ name, client: r.client, cap: listCap(r.list_cap) ?? LIST_ONLY_DEFAULT, fields, phones });
  if (!ctx.dryRun) {
    await ctx.db.query(`UPDATE campaign_plans SET state=$2, plan_error=NULL, updated_at=now() WHERE id=$1`, [r.id, LIST_READY]);
    const { agentMessageSafe } = await import('../hq/agentMessages.js');
    await agentMessageSafe(ctx.db, 'Ada', text, { kind: 'update', link: `campaigns/list/${r.lead_list_rec}`, dedupeKey: `list-ready:${r.id}` });
    await logActivity(ctx.cfg, { event: `List ready (list only): ${name}`, type: 'Step done', agent: 'Atlas', details: text, leadListRecordIds: [r.lead_list_rec!], jobId: ctx.job.id }, at);
  }
  say(`list only: verified → ready (${num(fields[F.leads])} verified emails${phones.length ? `; ${phones.map((l) => l.split(' (')[0]).join('; ')}` : ''}); Ada told Alex`);
}

// ---------- Requirements checked per company before contacts (Alex, 2026-12-02) ----------
type Press = (action: string, extra?: Record<string, unknown>) => Promise<void>;
/** After the companies (and their requirement check): the contact step, as before. */
async function afterExpand(r: PlanRowX, press: Press, setState: (s: string) => Promise<void>, say: (s: string) => void) {
  // List only: every contact for the capped companies at once (no contact sample card, no ladder).
  if (r.list_only) { await press('Find Contacts', { [F.contactApproved]: true }); await setState('contacts'); say('list only: companies done → all contacts'); return; }
  // A later rung of the ladder: the contact sample is already approved, so Find Contacts searches only the new companies.
  if (r.ladder?.rungs.length) { await press('Find Contacts'); await setState('contacts'); say(`companies expanded to ${(r.ladder.target).toLocaleString('en-US')} → contacts for the new companies`); return; }
  await press('Find Contacts'); await setState('contacts_sample'); say('companies expanded → contact sample');
}
const reqRequestId = (planId: number, expandJob: number) => `plan-req:${planId}:${expandJob}`;
/**
 * Queue the requirement check (leadlist.requirements, mode pipeline) when the plan has a requirement the saved filters
 * don't hold (a review count, a softer signal like the Meta pixel). false = nothing to check: contacts go on at once.
 */
async function queueRequirements(ctx: Parameters<Stage>[0], r: PlanRowX, filters: Record<string, unknown> | null, expandJob: number): Promise<boolean> {
  const need = toCheck(planReqs(r), filters);
  if (!need.length || !r.lead_list_rec) return false;
  if (ctx.dryRun) return true;
  const kind = 'leadlist.requirements'; const d = STAGES[kind];
  const q = await enqueue(ctx.db, { kind, recordId: r.lead_list_rec, input: { planId: r.id, mode: 'pipeline' }, requestId: reqRequestId(r.id, expandJob),
    dryRun: ctx.cfg.dryRun && !ctx.cfg.liveStages.includes(kind), maxAttempts: d.maxAttempts, deadlineMs: d.deadlineMs });
  await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Check requirements: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
    detail: `Plan ${r.id}: companies done. Scout checks ${need.map((x) => x.label).join(', ')} per company (prepaid credits) before contacts.`, jobKind: kind, jobId: q.job.id, dryRun: q.job.dry_run, key: `plan:${r.id}:requirements:${expandJob}` });
  return true;
}
/** State "requirements": true once its check job has ended (done or not: it never blocks contacts; a failure is on the card). */
async function requirementsEnded(ctx: Parameters<Stage>[0], r: PlanRowX, say: (s: string) => void): Promise<boolean> {
  const j = (await ctx.db.query(`SELECT id, status, error, result FROM jobs WHERE kind='leadlist.requirements' AND record_id=$1 AND request_id LIKE $2 ORDER BY id DESC LIMIT 1`,
    [r.lead_list_rec, `plan-req:${r.id}:%`])).rows[0];
  if (j && !['succeeded', 'failed', 'needs_review'].includes(j.status)) { say('requirements being checked per company'); return false; }
  if (j && j.status !== 'succeeded' && !ctx.dryRun && r.lead_list_rec) {
    const { setNote } = await import('../leadlist/requirementStore.js');
    await setNote(ctx.db, r.lead_list_rec, '_error', `the check ${j.status === 'failed' ? 'failed' : 'needs a look'}: ${String(j.error ?? '').replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  say(!j ? 'requirement check not found → contacts' : j.status === 'succeeded' ? `requirements checked (${String(j.result?.message ?? '').split('\n')[0].slice(0, 160)}) → contacts` : `requirement check ${j.status} → contacts anyway (on the card)`);
  return true;
}

// ---------- Check TAM between the filters and the sample (Alex, 2026-11-28) ----------
/** How long the pipeline waits for a Check TAM job before it starts the sample anyway (never blocks). */
export const TAM_WAIT_MS = 15 * 60_000;
const tamRequestId = (planId: number, filtersJob: number) => `plan-tam:${planId}:${filtersJob}`;

/** Queue the free Check TAM job (leadlist.tam) on the plan's Lead List, with the filter stage's size goal. */
async function queueTam(ctx: Parameters<Stage>[0], r: PlanRowX, filtersJob: number) {
  const res = filtersJob ? (await ctx.db.query(`SELECT result FROM jobs WHERE id=$1 AND kind='leadlist.filters'`, [filtersJob])).rows[0]?.result : null;
  const z = res?.sizing ?? {};
  const sizing = { leadGoal: z.leadGoal, companiesNeeded: z.companiesNeeded, countYield: z.countYield, enough: z.enough ?? null, widened: Array.isArray(z.widened) ? z.widened : [] };
  const kind = 'leadlist.tam'; const d = STAGES[kind];
  // Scout checks the targeting is real (Alex 2026-11-30): the signals the brief / plan names ride along (free counts).
  const signals = planSignals(r);
  const q = await enqueue(ctx.db, { kind, recordId: r.lead_list_rec!, input: { planId: r.id, filtersJobId: filtersJob, requestId: tamRequestId(r.id, filtersJob), sizing, ...(signals.length ? { signals } : {}) },
    // Live whenever the pipeline is (this only runs on a live pipeline): free, and it writes only TAM Check, like the button in every mode.
    requestId: tamRequestId(r.id, filtersJob), dryRun: false, maxAttempts: d.maxAttempts, deadlineMs: d.deadlineMs });
  await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Check TAM: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
    detail: `Plan ${r.id}: filters done. Scout counts the market for the saved filters (free) before the first 100 companies.`, jobKind: kind, jobId: q.job.id, dryRun: q.job.dry_run, key: `plan:${r.id}:filters:Check TAM:${filtersJob}` });
}

/** State "tam": once its Check TAM job has ended (done or not: it never blocks), press Run Company Sample. */
async function advanceTam(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, setState: (s: string) => Promise<void>, say: (s: string) => void) {
  const j = (await ctx.db.query(`SELECT id, status, result, error, created_at FROM jobs WHERE kind='leadlist.tam' AND record_id=$1 AND request_id LIKE $2 ORDER BY id DESC LIMIT 1`,
    [r.lead_list_rec, `plan-tam:${r.id}:%`])).rows[0];
  const ended = !j || ['succeeded', 'failed', 'needs_review'].includes(j.status);
  if (!ended && Date.now() - new Date(j.created_at).getTime() < TAM_WAIT_MS) { say('Check TAM running'); return; }
  const why = !j ? 'no TAM check found' : j.status === 'succeeded' ? String(j.result?.message ?? 'TAM checked')
    : !ended ? `TAM check still running after ${TAM_WAIT_MS / 60_000} min` : `TAM check ${j.status}: ${String(j.error ?? '').slice(0, 120)}`;
  if (!ctx.dryRun) {
    await at.update(LEAD_LISTS, r.lead_list_rec!, { [F.engineAction]: 'Run Company Sample' });
    await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Run Company Sample: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
      detail: `Plan ${r.id}, step "tam" done (${why}). Atlas pressed Run Company Sample; Scout's list stage runs it (the bridge starts it).`, jobKind: null, key: `plan:${r.id}:tam:Run Company Sample:${ctx.job.id}` });
  }
  await setState('sample'); say(`${why} → first 100 sample`);
}

// ---------- List sources (Alex, 2026-12-11: "campaign lists come from more than one source") ----------
// DiscoLike stays the default and runs exactly as before. A plan whose brief asks for leads already in EmailBison
// (past_replies) gets its list from leadlist.import_source instead: no Generate Filters, no TAM, no sample, no ladder.
// The imported list then goes through the same steps (approval 1, Verify and Finalize, copy, QA, approval 2, build,
// launch checks). Never a silent DiscoLike fallback: a failed, dry-run or empty import stops the plan with the reason.
/** The plan's list source from Alex's brief and changes (listSourceFrom); a past-replies source already on the plan stays. Pure. */
export function planSource(row: Pick<PlanRow, 'brief' | 'plan_feedback' | 'list_source' | 'source_opts'>): { list_source: ListSource; source_opts: SourceOpts | null } {
  const fromText = listSourceFrom([row.brief, row.plan_feedback].filter(Boolean).join('\n'));
  if (fromText.list_source === 'discolike' && row.list_source === 'past_replies') return { list_source: 'past_replies', source_opts: row.source_opts ?? null };
  return fromText;
}
/** Is this plan's list imported (not a DiscoLike company search)? Pure. */
export const importsList = (r: Pick<PlanRow, 'list_source'>) => r.list_source === 'past_replies';
/** "workspaces 65 + 66 · reply type Interested, … · quiet 45+ days". Pure. */
export function sourceOptsText(o: SourceOpts | null | undefined): string {
  const x = o ?? {};
  return [x.workspaces?.length ? `workspace${x.workspaces.length === 1 ? '' : 's'} ${x.workspaces.join(' + ')}` : "the client's own workspace",
    x.statuses === undefined || x.statuses.length ? `reply type ${(x.statuses ?? INTERESTED_STATUSES).join(', ')}` : 'any reply type',
    `quiet ${x.quiet_days ?? DEFAULT_QUIET_DAYS}+ days`, x.include_free ? 'free-mail kept' : ''].filter(Boolean).join(' · ');
}
/** What leadlist.import_source returns (stages/importSource.ts). */
export interface ImportResult {
  source: string; workspaces: number[]; workspaceNames?: string[]; statuses?: string[]; quietDays?: number; filters?: string;
  found: number; excluded: Record<string, number>; excludedTotal: number; imported: number; companies: number;
  sample?: { name: string; company: string; email: string; signal: string }[]; sheet?: { url: string }; message?: string; dryRun?: boolean; truncated?: boolean;
}
const IMPORT_KIND = 'leadlist.import_source';
/** Queue the import of a plan's list. `tag` makes a retry (campaign-plan-continue) a new job. */
export async function queueImport(db: Db, cfg: Pick<Config, 'dryRun' | 'liveStages'>, r: { id: number; lead_list_rec: string | null; plan_round?: number; plan?: PlanT | null }, tag: string = `r${r.plan_round ?? 1}`) {
  if (!r.lead_list_rec) return null;
  const d = STAGES[IMPORT_KIND];
  const q = await enqueue(db, { kind: IMPORT_KIND, recordId: r.lead_list_rec, input: { planId: r.id }, requestId: `plan-import:${r.id}:${r.lead_list_rec}:${tag}`,
    dryRun: cfg.dryRun && !cfg.liveStages.includes(IMPORT_KIND), maxAttempts: d.maxAttempts, deadlineMs: d.deadlineMs });
  await recordHandoff(db, { from: 'Atlas', to: 'Scout', title: `Import past replies: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
    detail: `Plan ${r.id}: the list comes from ${LIST_SOURCE_LABEL.past_replies} (${sourceOptsText(r.plan?.source_opts)}), not DiscoLike. Scout imports it with the usual exclusions.`, jobKind: IMPORT_KIND, jobId: q.job.id, dryRun: q.job.dry_run, key: `plan:${r.id}:import:${r.lead_list_rec}:${tag}` });
  return q.job;
}
/** The plan's latest import job (any status); undefined = none yet. */
export async function lastImport(db: Db, r: Pick<PlanRow, 'id' | 'lead_list_rec'>): Promise<{ id: number; status: string; error: string | null; result: ImportResult | null; dry_run: boolean } | undefined> {
  if (!r.lead_list_rec) return undefined;
  return (await db.query(`SELECT id, status, error, result, dry_run FROM jobs WHERE kind=$1 AND record_id=$2 AND request_id LIKE $3 ORDER BY id DESC LIMIT 1`,
    [IMPORT_KIND, r.lead_list_rec, `plan-import:${r.id}:%`])).rows[0];
}
/** Why an ended import cannot go on to approval 1 ('' = it can). Never a DiscoLike fallback. Pure. */
export function importBlocked(planId: number, j: { status: string; error: string | null; result: ImportResult | null; dry_run: boolean }): string {
  const again = `Nothing was taken from DiscoLike. Fix it, then campaign-plan-continue ${planId}`;
  const cut = (t: unknown, n: number) => String(t ?? '').replace(/\s+/g, ' ').slice(0, n).trim().replace(/[.\s]+$/, '');
  if (j.status !== 'succeeded') return `past replies import ${j.status}: ${cut(j.error ?? 'no reason given', 300)}. ${again}`;
  if (j.dry_run || j.result?.dryRun) return `past replies import ran as a dry run (leadlist.import_source is not in LIVE_STAGES), nothing imported: ${cut(j.result?.message, 300)}. Add it to LIVE_STAGES, then campaign-plan-continue ${planId}`;
  if (!j.result?.imported) return `past replies import found nothing to use: ${cut(j.result?.message ?? 'no leads', 400)}. ${again} (or change the brief with Request changes)`;
  return '';
}
/** State "import": once the import job ends, approval 1 (with the import's counts) or stuck with the reason. */
async function advanceImport(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, say: (s: string) => void) {
  const j = await lastImport(ctx.db, r);
  if (!j) { if (!ctx.dryRun) await queueImport(ctx.db, ctx.cfg, r); say('importing the list from past replies (queued)'); return; }
  if (!['succeeded', 'failed', 'needs_review', 'cancelled'].includes(j.status)) { say('importing the list from past replies'); return; }
  const why = importBlocked(r.id, j);
  if (why) {
    if (!ctx.dryRun) await ctx.db.query(`UPDATE campaign_plans SET state='stuck', plan_error=$2, updated_at=now() WHERE id=$1 AND state='import'`, [r.id, why.slice(0, 1000)]);
    say(why); return;
  }
  const a = await approval1Card(ctx.db, at, ctx.cfg, r);
  if (!ctx.dryRun) {
    const dec = await at.create(DECISIONS, { [DF.title]: a.title, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: r.client, [DF.issue]: a.issue, [DF.checked]: a.checked, [DF.fix]: a.fix, [DF.details]: a.details, [DF.action]: 'Approve Campaign Plan', [DF.actionInput]: JSON.stringify({ planId: r.id }) });
    await ctx.db.query(`UPDATE campaign_plans SET state='approval1', decision_rec=$2, updated_at=now() WHERE id=$1`, [r.id, dec]);
  }
  say(`imported ${j.result!.imported.toLocaleString('en-US')} past leads → approval 1 posted`);
}
/**
 * campaign-plan-continue for a past-replies plan stuck before approval 1 (the import failed, ran dry or found nothing):
 * the import runs again as a new job and the plan waits for it. Returns what it did, or undefined when it does not apply.
 */
export async function continueImport(db: Db, cfg: Pick<Config, 'dryRun' | 'liveStages'>, planId: number): Promise<string | undefined> {
  const r = (await db.query(`SELECT id, state, lead_list_rec, list_source, decision_rec, plan_round, plan FROM campaign_plans WHERE id=$1`, [planId])).rows[0] as PlanRow | undefined;
  if (!r || !importsList(r) || r.state !== 'stuck' || r.decision_rec || !r.lead_list_rec) return undefined;
  const job = await queueImport(db, cfg, r, `retry-${Date.now()}`);
  await db.query(`UPDATE campaign_plans SET state='import', plan_error=NULL, updated_at=now() WHERE id=$1 AND state='stuck'`, [planId]);
  return `back at "import": the past replies import runs again (job ${job?.id ?? '?'}${job?.dry_run ? ', dry run: leadlist.import_source is not in LIVE_STAGES' : ''})`;
}
/** The ladder an imported list keeps: no company search, so nothing to climb (climbLadder never presses Expand). */
export const IMPORTED_LADDER: LadderState = { type: 'test', goalLeads: null, capacity: null, tam: null, label: 'Imported list (no company search)', target: 0, rungs: [], approvedTo: 0, ended: 'source', note: 'past replies: no company search, no ladder' };
/**
 * Approval 1 for an imported list (Alex 2026-12-11): the plan's thesis, then where the list came from (source and
 * workspaces), its filters (reply types, quiet days), found → excluded by reason → imported, 5 sample rows and the
 * sheet. No TAM, no company filters, no first-100 fit lines (there was no company search). Pure.
 */
export function importApprovalText(p: PlanT, imp: ImportResult | null, alex: { brief?: string | null; changes?: string | null; client?: string | null } = {}): CardText {
  const shown = shownPlan(p);
  const facts: PlanFacts = { client: alex.client };
  const take = takeText(shown.take || takeFallback(shown, { expect: false }));
  const ws = imp?.workspaces?.length ? `workspace${imp.workspaces.length === 1 ? '' : 's'} ${imp.workspaces.join(' + ')}${imp.workspaceNames?.length ? ` (${imp.workspaceNames.join(', ')})` : ''}` : sourceOptsText(p.source_opts).split(' · ')[0];
  const issue = [`Atlas's take: ${take}`, ...sectionLines(thesisSections(shown, facts)),
    `List: ${imp ? `${n0(imp.imported)} past leads already in EmailBison` : 'past leads already in EmailBison (import result UNKNOWN)'}, no company search`,
    shown.thin?.trim() ? `Thin data: ${shown.thin.trim()}` : ''].filter(Boolean);
  const domain = (e: string) => e.split('@').pop() ?? '';
  const checked = [
    `List source: ${LIST_SOURCE_LABEL.past_replies}, ${ws} (no DiscoLike search)`,
    `Filters: ${imp?.filters ?? sourceOptsText(p.source_opts)}`,
    imp ? `Found ${n0(imp.found)} → excluded ${n0(imp.excludedTotal)} → imported ${n0(imp.imported)} (${n0(imp.companies)} companies)${imp.truncated ? ' · only the first 20,000 rows were read' : ''}` : 'Counts: UNKNOWN (the import result could not be read)',
    imp && imp.excludedTotal ? `Excluded: ${excludedText(imp.excluded)}` : '',
    imp?.sample?.length ? `Sample:\n${imp.sample.slice(0, 5).map((x) => `- ${x.name || 'name UNKNOWN'}, ${x.company || 'company UNKNOWN'} (${domain(x.email)}): ${x.signal}`).join('\n')}` : '',
    imp?.sheet?.url ? `Sheet: ${imp.sheet.url}` : '',
    shown.questions_for_alex?.length ? `Questions for you:\n${shown.questions_for_alex.map((q) => `- ${q}`).join('\n')}` : '',
  ].filter(Boolean);
  const team = [
    [alex.brief?.trim() && `Your brief: ${alex.brief.trim()}`, alex.changes?.trim() && `Your changes: ${alex.changes.trim()}`].filter(Boolean).join('\n'),
    planFull(p, facts).join('\n'),
    `How the list is made: the people already in the client's EmailBison ${ws}, with the usual exclusions (${Object.values(EXCLUDE_REASONS).join('; ')}). Then MillionVerifier (Verify and Finalize), QA and approval 2 as usual.`,
  ].filter(Boolean);
  return {
    title: `Approve campaign plan: ${p.campaign_name}`,
    issue: issue.join('\n'),
    checked: checked.join('\n\n'),
    fix: `✅ = verify these ${imp ? n0(imp.imported) : ''} emails (Verify and Finalize, prepaid MillionVerifier credits) and Scribe writes the copy. No company search, nothing new pulled.\n❌ = stop here, nothing more is spent.`.replace('these  emails', 'these emails'),
    details: team.join('\n\n'),
  };
}

/** A percent as 0-100. Airtable percent fields hand back a fraction ("0.886" = 88.6%); text like "89%" is
 *  already a percent. Bug 2026-11-28: 0.886 was read as 0.886% and a 89%-usable contact sample asked Alex. */
export const pctNum = (s: string) => {
  const m = /(\d+(?:\.\d+)?)/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  return !/%/.test(s) && n <= 1 ? Math.round(n * 1000) / 10 : n;
};
/** Contact sample usable % at which Atlas continues by itself (below it: asks Alex). */
const CONTACT_OK = 70;

/** What the last Expand Companies found out about the market (2026-11-30 list fix: marketExhausted / filterSearch). */
export interface MarketFacts {
  /** true only when the expand said the filter search is used up too; null = not known (an older expand). */
  exhausted: boolean | null;
  /** Companies pulled into the list, and how many match the filters (free count). */
  pulled: number | null; matching: number | null;
}
export interface ListFacts {
  leads: number; direct: number; generic: number; good: number; risky: number; sheet: string;
  /** The funnel (Alex 2026-11-30 evening); null = not on the Lead List (UNKNOWN). */
  bad?: number | null; companies?: number | null; usable?: number | null; companyRate?: string;
  contactsUsable?: number | null; contactsCut?: number | null; contactRate?: string;
  /** The plan's list ladder (goal, pulls, why it ended). */ ladder?: LadderState | null;
  market?: MarketFacts | null;
  /** Check TAM's free count of the saved filters (round 3, 2026-11-30); null = not counted. */
  tam?: number | null;
  /** The goal the final leads are judged against (ladderGoal: 2 weeks of sending capped by the market, or lead-maxing); absent = the ladder's. */
  goal?: { type: 'max' | 'test'; leads: number | null; why?: string; source?: string } | null;
  /** What Check TAM saved about the signals (kept for the requirement results: a technology's share of the market). */
  signals?: SignalResult[] | null;
  /** The plan's requirements as the card shows them (Alex 2026-12-02): Required (filter) / Checked: X of Y / Can't check. */
  requirements?: RequirementResult[] | null;
  /** The list's saved company filters (DiscoLike Company Filters JSON); null = not read. */
  filters?: Record<string, unknown> | null;
  /** Where the list came from (2026-12-11): absent = DiscoLike; 'past_replies' = imported (no company search, no TAM). */
  source?: string;
  /** The import's counts (found → excluded → imported) for an imported list; null = not read. */
  imported?: ImportResult | null;
}
// ---------- The list funnel with a quality score per line (Alex 2026-11-30 evening: "I want to know the usage
// percentage… the amount of companies, your total number of contacts, and your finalized leads… If you say you
// have 400 leads, how do I know if it's good or not?") ----------
export type Score = 'Good' | 'OK' | 'Low';
/** The agency's normal ranges each funnel line is scored against (percent 0-100). */
export const NORMS = {
  /** fit.ts / companyExpand.ts: a company list Passes at 80% usable, Needs Review at 70%. */
  companyUsable: { good: 80, ok: 70 },
  /** contactsFind.ts: the same 80% / 70% gate (Atlas goes on alone from 70%, CONTACT_OK). */
  contactUsable: { good: 80, ok: 70 },
  /** Alex 2026-11-30 (RULES.md "Campaign list goals"): 60%+ verified good is the target, the 50s acceptable (not a stopper). */
  verifyGood: { good: 60, ok: 50 },
  /** Final leads as a % of the goal, or of what the market can give when that is smaller (Alex 2026-11-30: "2,765 leads
   *  for a very specific Shopify DTC list is pretty good, so why Low?", "B2B manufacturers ~2,000 is good"). */
  finalLeads: { good: 90, ok: 60 },
} as const;
export const score = (x: number, n: { good: number; ok: number }): Score => (x >= n.good ? 'Good' : x >= n.ok ? 'OK' : 'Low');
const pctOf = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : null);
const known = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x);
/** The goal a list is judged against: its own, else the ladder's, else 2,000+. Pure. */
export const listGoal = (x: Pick<ListFacts, 'goal' | 'ladder'>): { type: 'max' | 'test'; leads: number | null; why?: string; source?: string } =>
  x.goal ?? (x.ladder ? { type: x.ladder.type, leads: x.ladder.goalLeads, why: x.ladder.why } : { type: 'test', leads: MIN_LEADS });
/** The list's TAM: Check TAM's count, else the DiscoLike filter count of the last expand; null = not counted. Pure. */
export const listTam = (x: Pick<ListFacts, 'tam' | 'market'>): number | null => (x.tam && x.tam > 0 ? x.tam : x.market?.matching && x.market.matching > 0 ? x.market.matching : null);
/** The list's measured yield against the TAM: final leads per company pulled (else per usable company); null = nothing pulled yet. Pure. */
export const listYield = (x: Pick<ListFacts, 'leads' | 'companies' | 'usable'>): number | null =>
  (known(x.companies) && x.companies > 0 ? x.leads / x.companies : known(x.usable) && x.usable > 0 ? x.leads / x.usable : null);
/**
 * The ONE goal approval 2 judges (Alex 2026-12-02): min(2 weeks of sending, what the market has). The score, the "goal"
 * on the Final leads line, the "Goal … =" line and "Short of goal by" all use this number. A goal that already is the
 * market (ladderGoal source 'market') is used as it is; otherwise, when TAM × the list's own yield is smaller, that is the
 * goal (said so). Market used up = everything there was. Lead-maxing = the market. Pure.
 */
export function judgedGoal(x: ListFacts): { leads: number; against: 'goal' | 'market'; why: string; type: 'max' | 'test' } {
  const g = listGoal(x);
  const tam = listTam(x);
  const y = listYield(x);
  const can = x.market?.exhausted === true ? x.leads : tam && y !== null ? Math.round(tam * y) : null;
  const canWhy = x.market?.exhausted === true ? 'what this market has (market used up)' : tam && y !== null ? `what this market has (~${n0(tam)} companies x ${Math.round(y * 100) / 100} leads each)` : '';
  if (g.type === 'max') return { leads: Math.max(1, can ?? MIN_LEADS), against: can !== null ? 'market' : 'goal', why: g.why ?? 'lead-maxing client: as many as the market gives', type: 'max' };
  const goal = g.leads ?? MIN_LEADS;
  // The reason the market is the goal stays on the line: 2 weeks of sending is more, or the inboxes could not be read.
  const two = g.source === 'two_week' ? `, less than 2 weeks of this campaign's sending (${n0(goal)})` : /less than 2 weeks of (?:this campaign's )?sending \([\d,]+\)/.exec(g.why ?? '')?.[0];
  const tail = two ? (two.startsWith(',') ? two : `, ${two}`) : /inboxes could not be read/.test(g.why ?? '') ? "; the client's sending inboxes could not be read, so the market is the goal" : '';
  if (can !== null && can < goal) return { leads: Math.max(1, can), against: 'market', why: `${canWhy}${x.market?.exhausted === true ? '' : tail}`, type: 'test' };
  return { leads: Math.max(1, goal), against: g.source === 'market' ? 'market' : 'goal', why: g.why ?? 'the size in the plan', type: 'test' };
}
/**
 * Final leads judged against the goal and the market size, not a fixed number. `vs` = the number it was judged against
 * (judgedGoal: min(2 weeks of sending, what the market has), or everything there was when the market is used up). Pure.
 */
export function finalLeadsScore(x: ListFacts): { score: Score; vs: number; against: 'goal' | 'market' } {
  const j = judgedGoal(x);
  return { score: score((x.leads / j.leads) * 100, NORMS.finalLeads), vs: j.leads, against: j.against };
}
/**
 * The funnel of an imported list (past replies, 2026-12-11): where it came from, found → excluded → imported, the
 * emails verified and the final leads (as a share of the imported leads). No market, no company fit lines. Pure.
 */
export function importFunnelLines(x: ListFacts): string[] {
  const imp = x.imported;
  const base = imp?.imported ?? (known(x.contactsUsable) ? x.contactsUsable : null);
  const checked = x.good + x.risky + (x.bad ?? 0);
  const good = checked > 0 ? pctOf(x.good, checked) : null;
  const share = base ? pctOf(x.leads, base) : null;
  return [
    `List source: ${LIST_SOURCE_LABEL.past_replies}${imp?.workspaces?.length ? `, workspace${imp.workspaces.length === 1 ? '' : 's'} ${imp.workspaces.join(' + ')}` : ''} (no company search)`,
    imp ? `Past leads: ${n0(imp.found)} found → ${n0(imp.excludedTotal)} excluded → ${n0(imp.imported)} imported (${n0(imp.companies)} companies)` : `Past leads imported: ${base !== null ? n0(base) : 'UNKNOWN'}`,
    `Emails verified: ${n0(x.good)} good${good !== null ? ` (${good}%)` : ''} · ${n0(x.risky)} risky · ${known(x.bad) ? n0(x.bad) : 'UNKNOWN'} bad${good !== null && known(x.bad) ? ` · ${score(good, NORMS.verifyGood)}` : ''}`,
    `Final leads: ${n0(x.leads)} (${n0(x.direct)} direct · ${n0(x.generic)} generic)${share !== null ? ` · ${share}% of the imported leads` : ''}${x.sheet ? ` · Sheet: ${x.sheet}` : ''}`,
  ];
}
/**
 * The funnel, one line each: Companies found → usable (%) · Contacts found → usable (%) · Emails verified good (%) ·
 * risky · bad · Final leads (direct · generic) · goal · per company, each with Good / OK / Low; the sheet link last. Pure.
 */
export function funnelLines(x: ListFacts | undefined): string[] {
  if (!x) return ['Final leads: UNKNOWN (the lead list could not be read)'];
  const out: string[] = [];
  // Companies: found (searched) → usable, with the usable rate (computed from the counts; the field when one is missing).
  const comp = known(x.companies) && known(x.usable) && x.companies > 0 ? pctOf(x.usable, x.companies) : x.companyRate ? pctNum(x.companyRate) ?? null : null;
  out.push(!known(x.usable) ? 'Companies: UNKNOWN'
    : `Companies: ${known(x.companies) && x.companies > 0 ? `${n0(x.companies)} found → ` : ''}${n0(x.usable)} usable${comp !== null ? ` (${comp}%) · ${score(comp, NORMS.companyUsable)}` : ''}`);
  const found = known(x.contactsUsable) && known(x.contactsCut) ? x.contactsUsable + x.contactsCut : null;
  const cont = found ? pctOf(x.contactsUsable!, found) : x.contactRate ? pctNum(x.contactRate) ?? null : null;
  out.push(!known(x.contactsUsable) ? 'Contacts: UNKNOWN'
    : `Contacts: ${known(x.contactsCut) ? `${n0(found!)} found → ` : ''}${n0(x.contactsUsable)} usable${cont !== null ? ` (${cont}%) · ${score(cont, NORMS.contactUsable)}` : ''}`);
  const checked = x.good + x.risky + (x.bad ?? 0);
  const good = checked > 0 ? pctOf(x.good, checked) : null;
  out.push(`Emails verified: ${n0(x.good)} good${good !== null ? ` (${good}%)` : ''} · ${n0(x.risky)} risky · ${known(x.bad) ? n0(x.bad) : 'UNKNOWN'} bad${good !== null && known(x.bad) ? ` · ${score(good, NORMS.verifyGood)}` : ''}`);
  const per = known(x.usable) && x.usable > 0 ? Math.round((x.leads / x.usable) * 100) / 100 : null;
  const j = judgedGoal(x);
  const f = finalLeadsScore(x);
  // One goal on the whole card (judgedGoal): the score, this line, the "Goal … =" line and the shortfall agree.
  const vs = j.type === 'max' ? `goal: as many as possible${j.against === 'market' ? ` · the market gives ~${n0(j.leads)}` : ''}` : `goal ${n0(j.leads)}${j.against === 'market' ? ' (what the market has)' : ''}`;
  out.push(`Final leads: ${n0(x.leads)} (${n0(x.direct)} direct · ${n0(x.generic)} generic) · ${vs}${per !== null ? ` · ${per} per company` : ''} · ${f.score}${x.sheet ? ` · Sheet: ${x.sheet}` : ''}`);
  return out;
}
/** Where approval 2's goal comes from, in one line; '' with no goal. Pure. */
export function goalLine(g: { type: 'max' | 'test'; leads: number | null; why?: string } | LadderState | null | undefined): string {
  if (!g) return '';
  const leads = 'goalLeads' in g ? g.goalLeads : g.leads;
  return `Goal ${goalSource({ type: g.type, leads, why: g.why })}`.replace(/^Goal as many/, 'Goal: as many');
}
/** What ✅ on approval 2 does, by who reviews the campaign (Alex 2026-11-29). Atlas's card (org chart, 2026-11-30). Pure. */
export const APPROVAL2_FIX: Record<ReviewPath, string> = {
  portal: '✅ = send to the client portal for approval (auto-approves after 48 business hours). ❌ = I hold the copy for your notes and Scribe rewrites it.',
  dulcy: "✅ = Dulcy's own campaign: no client review, straight to spintax → inboxes → build → launch (only if every launch check passes). ❌ = I hold the copy for your notes and Scribe rewrites it.",
  free: '✅ = I draft the email to the prospect (the copy + the lead list link) and post it for your OK; nothing is sent without it. No client portal. ❌ = I hold the copy for your notes and Scribe rewrites it.',
};
/** "545 leads ready (106 direct, 439 generic), all verified Good · Sheet: <url>". Pure. */
export function leadsLine(x: ListFacts | undefined): string {
  if (!x) return 'Leads: UNKNOWN (the lead list could not be read)';
  const verified = x.good >= x.leads ? 'all verified Good' : `${n0(x.good)} verified Good`;
  return `${n0(x.leads)} leads ready (${n0(x.direct)} direct, ${n0(x.generic)} generic), ${verified}${x.sheet ? ` · Sheet: ${x.sheet}` : ''}`;
}
/**
 * One plain line when the list is short of its goal (no yield math, no tips, no costs); '' when it is not. It says the
 * market "is used up" only when the last expand said so (marketExhausted true: the filter search ran out too; Alex
 * 2026-11-30 evening). A ladder still climbing = "List still growing". `goal` = the goal the card judges (round 3). Pure.
 */
export function shortfallLine(l: LadderState | null | undefined, leads: number, market?: MarketFacts | null, goalLeads?: number | null): string {
  if (!l) return '';
  const goal = goalLeads !== undefined ? goalLeads : l.goalLeads ?? MIN_LEADS;
  if (goal === null || leads >= goal) return '';
  const short = `⚠️ Short of goal by ${n0(goal - leads)}`;
  const of = market?.pulled ? `${n0(market.pulled)}${market.matching ? ` of ~${n0(market.matching)}` : ''} matching companies pulled` : '';
  // A market smaller than 2 weeks of sending is fine (Alex 2026-11-30): a one-line note, never a warning.
  if (market?.exhausted === true) return `Market used up: ${n0(leads)} leads is what it has${of ? ` (${of})` : ''}.`;
  if (l.ended === 'declined') return `${short}: you said no to a bigger list.`;
  if (!l.ended) return `List still growing: ${n0(leads)} of ${n0(goal)} so far.`;
  return `${short}.${market?.pulled && market.matching && market.matching > market.pulled ? ` ${of}; more can be pulled.` : ''}`;
}
/**
 * Atlas's take on approval 2 (Alex 2026-11-30, live review: "WHY Atlas thinks this campaign will work and what success
 * he expects, with the reason"; never "3 emails… final leads… answer the copy questions first", which repeats the
 * numbers below it). The model's take (campaign_plans.atlas_take, writeTake) when there is one, else takeFallback from
 * the real history. 1-3 sentences, Alex's voice. Pure.
 */
export function atlasTake(p: PlanT, _copy: CopyT, list: ListFacts | undefined, _issues: { left?: string[] } | null, stored?: string | null): string {
  const s = list ? finalLeadsScore(list).score : undefined;
  return `Atlas's take: ${takeText(stored?.trim() || takeFallback(p, { listScore: s }))}`;
}
/** What the take model is given: the real history, the proof, the copy's angles and the list quality (no new facts). Pure. */
export function takeInput(p: PlanT, copy: CopyT | null, list?: ListFacts): string {
  p = shownPlan(p);
  const s = list ? finalLeadsScore(list) : null;
  const checked = list ? list.good + list.risky + (list.bad ?? 0) : 0;
  return [
    `Campaign: ${p.campaign_name}. Move: ${MOVE_LABEL[p.move] ?? p.move}. Why: ${dropOldRate(p.why_move)}`,
    `Client's past results: ${(p.numbers ?? []).join('; ') || 'none with 500+ emails sent'}`,
    `What we learned: ${learnedBullets(p).join(' | ') || 'nothing yet'}`,
    `Who: ${p.icp}. Offer: ${p.offer ?? 'UNKNOWN'}. Proof: ${p.proof}`,
    copy ? `Email 1 angles: ${copy.email1.map((v, i) => `${p.angles?.[i]?.name ?? v.angle} (tests ${p.angles?.[i]?.tests ?? '?'})`).join(' vs ')}` : '',
    list && s ? `List: ${s.score} against ${s.against === 'market' ? 'what this market gives' : 'its goal'}${checked ? `, ${n0(list.good)} of ${n0(checked)} checked emails verified good` : ''}` : 'List: UNKNOWN',
  ].filter(Boolean).join('\n');
}
export const TAKE_SYSTEM = `You are Atlas, Dulcy's head of client success. Write YOUR TAKE on this campaign for Alex: 1-3 short sentences in his voice (direct, simple, no filler).
Say WHY you think this campaign will work and what success you expect, with the reason, from the real history given (past results, the proof, the audience, the list quality).
Example: "Mobile apps is where GMG's interest is (6 of 10 interested replies came from apps); this copy keeps the MSM proof Pocket Worlds asked about; I expect ~1 interested per 400 emails, better than the 1 per 601 agency average."
Never restate the card's counts (emails in the sequence, final leads, verified counts, open questions). Never invent a result or a number that is not given; if there is no history, say the expectation is UNKNOWN until ~1,000 emails are sent.
${HIGH_REPLY_NOTE}`;
const TakeOut = z.object({ take: z.string().describe('1-3 sentences') });
/** The model's take (one small AI call); '' on any failure (the card then uses takeFallback). */
export async function writeTake(cfg: { anthropicApiKey?: string; claudeModel?: string; anthropicBaseUrl?: string; knowledgeDir: string }, p: PlanT, copy: CopyT | null, list?: ListFacts): Promise<string> {
  if (!cfg.anthropicApiKey) return '';
  try {
    const claude = createClaude({ tag: { agent: 'Atlas', job: 'campaign plans' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl } as any);
    const r = await claude.structured(TakeOut, [`${TAKE_SYSTEM}\n\n${alexVoice(cfg.knowledgeDir)}`], '', takeInput(p, copy, list), 'low' as any);
    return takeText(String(r?.take ?? ''));
  } catch { return ''; }
}
/**
 * Approval 2 (Alex 2026-11-30: "I want to see what the scripts are and how many leads we have"; evening: the funnel with
 * percentages and a score; round 3: Atlas's card, his take on top, the market size above Companies, the signals Scout
 * checked, and the copy one block per email with its variants inside). Issue = Atlas's take · Market (TAM) · the funnel
 * (Companies, Contacts, Emails verified, Final leads + Sheet) · the goal with its source · one shortfall line when short ·
 * Signals checked. Checked = the copy. Everything else (Scribe's note, follow-up purposes, variable specs, rule flags,
 * the copy questions, the score ranges) goes to `details`, shown collapsed as "Details for the team". Pure.
 */
export function approval2Text(p: PlanT, copy: CopyT, issues: { reviewer?: string[]; left?: string[] } | null, list?: ListFacts, path: ReviewPath = 'portal', take?: string | null): { title: string; issue: string; checked: string; fix: string; details: string } {
  const lad = list?.ladder;
  // The one goal the card judges (judgedGoal), on every line.
  const j = list ? judgedGoal(list) : null;
  const g = j ? (j.type === 'max' ? { type: 'max' as const, leads: null, why: j.why } : { type: 'test' as const, leads: j.leads, why: j.why }) : null;
  const team = [
    // No yield math, provider tips or costs anywhere on the card (Alex 2026-11-30: "no garbage lines").
    copyNote(copy.notes) && `Copy note (Scribe): ${copyNote(copy.notes)}`,
    ...[...copy.followups].sort((a, b) => a.step - b.step).map((f) => f.purpose?.trim() && `Email ${f.step} purpose: ${f.purpose.trim()}`),
    ...(copy.custom_variables ?? []).map((v) => `{${v.name}} = ${v.find} (if not found: "${v.fallback}")`),
    issues?.left?.length && `⚠️ Still flagged: ${issues.left.join(' · ')}`,
    ...copy.questions_for_alex.map((q) => `Copy question: ${q}`),
    list ? NORMS_TEXT : '',
  ].filter(Boolean);
  return {
    title: `Approve copy + list: ${p.campaign_name}`,
    // An imported list (past replies): no market, goal or shortfall lines (there was no company search).
    issue: (list?.source === 'past_replies' ? [atlasTake(p, copy, list, issues, take), ...importFunnelLines(list)]
      : [atlasTake(p, copy, list, issues, take), list ? (marketLine(list.tam ?? null) || marketLine(list.market?.matching ?? null, 'DiscoLike filter count') || 'Market: UNKNOWN (Check TAM did not count it)') : '',
        ...funnelLines(list), goalLine(g), list ? shortfallLine(lad, list.leads, list.market, g?.type === 'max' ? null : g?.leads) : '', requirementsLine(list?.requirements)]).filter(Boolean).join('\n'),
    checked: copyBlocks(copy, copy.email1.map((_, i) => p.angles?.[i]?.tests)),
    fix: APPROVAL2_FIX[path],
    details: team.join('\n'),
  };
}
/** The score ranges, for the team details (so a Good / OK / Low can be checked). */
export const NORMS_TEXT = `Scores: companies usable Good ${NORMS.companyUsable.good}%+, OK ${NORMS.companyUsable.ok}%+ · contacts usable Good ${NORMS.contactUsable.good}%+, OK ${NORMS.contactUsable.ok}%+ · emails verified good Good ${NORMS.verifyGood.good}%+, OK ${NORMS.verifyGood.ok}-${NORMS.verifyGood.good - 1}% (not a stopper) · final leads Good at ${NORMS.finalLeads.good}%+ of the goal (or of what the market gives, when smaller), OK ${NORMS.finalLeads.ok}%+`;
/** The Lead List fields the funnel reads (verified against airtable/bridge.ts F, 2026-11-30). */
export const LIST_FACT_FIELDS = [F.sourceCount, F.companyGood, F.companyFitRate, F.contactGood, F.contactBad, F.contactFitRate, F.verifyGood, F.verifyRisky, F.verifyBad, F.finalDirect, F.finalGeneric, F.leads, F.sheetLink, F.tamCheck, F.filtersJson];
/** The saved company filters (DiscoLike Company Filters JSON) as an object; null = none or not JSON. Pure. */
export function savedFilters(raw: unknown): Record<string, unknown> | null {
  try { const x = JSON.parse(val(raw) || 'null'); return x && typeof x === 'object' && !Array.isArray(x) ? x : null; } catch { return null; }
}
/** The lead list facts approval 2 shows, read from the Lead List record. */
export const listFacts = (f: Record<string, unknown>, ladder: LadderState | null, market: MarketFacts | null = null): ListFacts => ({
  leads: num(f[F.leads]), direct: num(f[F.finalDirect]), generic: num(f[F.finalGeneric]), good: num(f[F.verifyGood]), risky: num(f[F.verifyRisky]), bad: numOrNull(f[F.verifyBad]),
  companies: numOrNull(f[F.sourceCount]), usable: numOrNull(f[F.companyGood]), companyRate: val(f[F.companyFitRate]),
  contactsUsable: numOrNull(f[F.contactGood]), contactsCut: numOrNull(f[F.contactBad]), contactRate: val(f[F.contactFitRate]),
  sheet: val(f[F.sheetLink]), ladder, market, tam: tamCount(val(f[F.tamCheck])), signals: tamSignals(val(f[F.tamCheck])), ...(f[F.filtersJson] !== undefined ? { filters: savedFilters(f[F.filtersJson]) } : {}) });
/** The signal checks Check TAM saved in the TAM Check JSON ([] = none). Pure. */
export function tamSignals(raw: string): SignalResult[] {
  try { const x = JSON.parse(raw || '{}'); return Array.isArray(x?.signals) ? x.signals.filter((s: SignalResult) => s && typeof s.key === 'string') : []; } catch { return []; }
}
/**
 * The plan's requirements (Alex 2026-12-02, leadlist/requirements.ts): the planner's own list, else the brief / changes /
 * targeting (never the angles, the name or a word that is only mentioned: Scroll Stop Sports' "Shopify"). Pure.
 */
export const planReqs = (r: { brief?: string | null; plan_feedback?: string | null; plan: PlanT | null }): Requirement[] => planRequirements(r);
/** The technology requirements as Check TAM's signal specs (its free count shows each one's share of the market). Pure. */
export const planSignals = (r: { brief?: string | null; plan_feedback?: string | null; plan: PlanT | null }): SignalSpec[] =>
  planReqs(r).filter((x) => x.kind === 'tech').map((x) => ({ key: x.key, label: x.label, domains: x.domains }));
/** The last saved filters of a list from the engine's own jobs (Generate Filters / auto-tune results); null = none. */
export async function jobFilters(db: Db, listRec: string | null): Promise<Record<string, unknown> | null> {
  if (!listRec) return null;
  const x = (await db.query(`SELECT result->'filters' AS f FROM jobs WHERE kind IN ('leadlist.filters','leadlist.tune') AND record_id=$1 AND status='succeeded' AND NOT dry_run AND result ? 'filters' ORDER BY id DESC LIMIT 1`, [listRec]).catch(() => ({ rows: [] as any[] }))).rows[0];
  return x?.f && typeof x.f === 'object' && !Array.isArray(x.f) ? x.f : null;
}
/**
 * The card's requirement lines for a plan: "Required (filter)" / "Checked: X of Y companies match" / soft "Preferred · X
 * of Y have it" / "Can't check: why"; null when the plan names none. `filters` = the list's saved filters (undefined =
 * read from the engine's jobs). Never throws (a card is never blocked by it).
 */
export async function cardRequirements(db: Db, r: { brief?: string | null; plan_feedback?: string | null; plan: PlanT | null; lead_list_rec: string | null }, stage: 1 | 2, o: { filters?: Record<string, unknown> | null; tam?: SignalResult[] | null } = {}): Promise<RequirementResult[] | null> {
  const reqs = planReqs(r);
  if (!reqs.length) return null;
  try {
    const filters = o.filters !== undefined && o.filters !== null ? o.filters : await jobFilters(db, r.lead_list_rec);
    const [checks, notes] = await Promise.all([checkCounts(db, r.lead_list_rec), requirementNotes(db, r.lead_list_rec)]);
    return requirementResults(reqs, { filters, checks, tam: o.tam, stage, checkError: notes._error || null });
  } catch { return requirementResults(reqs, { stage }); }
}
/** The last real Expand Companies result of a list: is the market used up (filter search too), pulled, matching. */
export async function marketFacts(db: Db, listRec: string | null): Promise<MarketFacts | null> {
  if (!listRec) return null;
  const x = (await db.query(`SELECT result->>'marketExhausted' AS market, result->'list'->>'total' AS pulled, result->'filterSearch'->>'matching' AS matching
    FROM jobs WHERE kind='leadlist.expand' AND record_id=$1 AND status='succeeded' AND NOT dry_run ORDER BY id DESC LIMIT 1`, [listRec])).rows[0];
  if (!x) return null;
  return { exhausted: x.market === 'true' ? true : x.market === 'false' ? false : null, pulled: Number(x.pulled) || null, matching: Number(x.matching) || null };
}
/** Is the plan's client lead-maxing (the plan's own flag, or LEAD_MAX_CLIENTS now)? */
export const planLeadMax = (cfg: { leadMaxClients?: string[] }, r: Pick<PlanRow, 'client' | 'ws_rec' | 'plan'>) => r.plan?.lead_max === true || leadMaxClient(cfg.leadMaxClients, r.client, r.ws_rec);
type CardText = { title: string; issue: string; checked: string; fix: string; details: string };
/** What the card generators read from the config. */
export type CardCfg = { listYieldEstimates?: Record<string, number> | null; leadMaxClients?: string[] };
/**
 * Approval 1 for a plan, from its Lead List (the first 100, the TAM, the signal checks), the plan's goal and the expected
 * yield; the offer and the proof are searched for when the plan has none (agents/planFacts.ts). What the pipeline posts
 * and what cards-refresh writes back. Details end with the record ids. `o.site` = false: do not read the client's website.
 */
export async function approval1Card(db: Db, at: Pick<AirtableClient, 'get' | 'list'>, cfg: CardCfg, r: PlanRow, fields?: Record<string, unknown>, o: { site?: boolean; fetchImpl?: typeof fetch } = {}): Promise<CardText> {
  // An imported list (past replies): the source, its filters and counts; no TAM, no company sample (2026-12-11).
  if (importsList(r)) {
    const j = await lastImport(db, r);
    const a = importApprovalText(r.plan!, j?.status === 'succeeded' ? j.result : null, { brief: r.brief, changes: r.plan_feedback, client: r.client });
    return { ...a, details: `${a.details}\nLead List ${r.lead_list_rec}, Campaign ${r.campaign_rec}. Plan ${r.id}.` };
  }
  const f = fields ?? (r.lead_list_rec ? (await at.get(LEAD_LISTS, r.lead_list_rec, [F.companyGood, F.companyBad, F.companyFitRate, F.companySummary, F.sheetLink, F.tamCheck, F.filtersJson]))?.fields : undefined) ?? {};
  const plan: PlanT = !freshSizing(r.plan!.sizing) ? { ...r.plan!, sizing: (await readPlanSending(cfg, at, r)) ?? r.plan!.sizing ?? null } : r.plan!;
  const offer = isUnknown(plan.offer) ? await offerFor(db, at, r) : null;
  const proof = isUnknown(plan.proof) ? await proofFor(db, at, r, o) : null;
  // Only real requirements (Alex 2026-12-02): filters, or "checked per company before contacts".
  const requirements = await cardRequirements(db, r, 1, { filters: f[F.filtersJson] !== undefined ? savedFilters(f[F.filtersJson]) : undefined, tam: tamSignals(val(f[F.tamCheck])) });
  const a = approvalText(plan, { good: num(f[F.companyGood]), bad: num(f[F.companyBad]), fitRate: val(f[F.companyFitRate]), summary: val(f[F.companySummary]), sheet: val(f[F.sheetLink]), tam: tamCount(val(f[F.tamCheck])) },
    { brief: r.brief, changes: r.plan_feedback, client: r.client, offer, proof: proof?.found ?? null, proofLooked: proof?.looked, requirements }, await planYield(db, r, cfg), planLeadMax(cfg, r));
  return { ...a, details: `${a.details}\nLead List ${r.lead_list_rec}, Campaign ${r.campaign_rec}. Plan ${r.id}.` };
}
/**
 * Approval 2's goal (Alex 2026-12-02, RULES.md "A list goal never comes from a guessed number"): 2 weeks of the client's
 * sending, capped by what the market has (TAM × the list's measured yield). The plan's sizing when it was read; else
 * (an older plan with no sizing, or inboxes UNKNOWN when it was planned) `live`, the sending read now (sendCapacity);
 * still unknown = the market estimate. The planner's lead_goal only with its goal_why. Pure.
 */
export function approval2Goal(plan: PlanT | null, list: ListFacts, leadMax: boolean, live?: SendCapacity | null, est?: number): { type: 'max' | 'test'; leads: number | null; why: string; source?: string } {
  const p = plan ?? ({} as PlanT);
  const sizing = freshSizing(p.sizing) ?? live ?? p.sizing ?? null;
  const y = listYield(list);
  const g = ladderGoal({ ...p, sizing }, leadMax, { tam: listTam(list), yield: y !== null && y > 0 ? y : est ?? expectedYield(planAudienceText(p)).yield });
  return { type: g.type, leads: g.leads, why: g.why, source: g.source };
}
/** Approval 2 for a plan (Atlas's take, the market, the list funnel, signals, the copy): what the pipeline posts and cards-refresh writes back. */
export async function approval2Card(db: Db, at: Pick<AirtableClient, 'get'> & Partial<Pick<AirtableClient, 'list'>>, r: PlanRowX, list?: ListFacts, cfg: CardCfg = {}, out?: { goal?: ReturnType<typeof judgedGoal> }): Promise<CardText> {
  // A rewrite (client or Alex feedback) posts approval 2 again: read the list so the card still shows the leads.
  if (!list && r.lead_list_rec) { const ll = await at.get(LEAD_LISTS, r.lead_list_rec, LIST_FACT_FIELDS); if (ll) list = listFacts(ll.fields, r.ladder); }
  // An imported list (past replies, 2026-12-11): judged against what was imported, not a market or a 2-week goal.
  if (list && importsList(r)) {
    const j = await lastImport(db, r);
    list = { ...list, source: 'past_replies', imported: j?.status === 'succeeded' ? j.result : null, goal: { type: 'test', leads: Math.max(1, j?.result?.imported ?? list.contactsUsable ?? list.leads), why: 'every past lead that passed the exclusions', source: 'market' } };
  } else if (list) {
    if (list.market == null) list = { ...list, market: await marketFacts(db, r.lead_list_rec) };
    // Judged against today's goal rules (2 weeks of sending capped by the market; lead-maxing), never an old inbox-capacity
    // goal or the plan's own guessed number. A plan with no sizing read (older plans, inboxes UNKNOWN) reads it live now.
    const live = r.plan && !freshSizing(r.plan.sizing) && at.list ? await readPlanSending(cfg, { list: at.list.bind(at) }, r).catch(() => null) : null;
    const g = approval2Goal(r.plan, list, planLeadMax(cfg, r), live, r.ladder?.est?.yield);
    list = { ...list, goal: g, requirements: await cardRequirements(db, r, 2, { filters: list.filters, tam: list.signals }) };
  }
  if (out && list) out.goal = judgedGoal(list);
  const a = approval2Text(r.plan!, r.copy!, r.copy_issues, list, reviewPath(r.ws_rec), r.atlas_take);
  return { ...a, details: `${a.details ? `${a.details}\n` : ''}Campaign ${r.campaign_rec}, Lead List ${r.lead_list_rec}. Plan ${r.id}, copy round ${r.copy_round}.` };
}
/**
 * Rewrite one plan's open approval 2 card from its Lead List now (requirements-recheck, 2026-12-02): Issue, Checked and
 * Details only, never Status or the decided fields. Returns one plain line for the command's output.
 */
export async function refreshPlanCard(db: Db, at: Pick<AirtableClient, 'get' | 'update'> & Partial<Pick<AirtableClient, 'list'>>, cfg: CardCfg, planId: number): Promise<string> {
  const r = (await db.query(`SELECT * FROM campaign_plans WHERE id=$1`, [planId])).rows[0] as PlanRowX | undefined;
  if (!r?.decision2_rec || !r.plan || !r.copy) return `Approval 2 card: not refreshed (plan ${planId} has no approval 2 card or copy).`;
  const d = await at.get(DECISIONS, r.decision2_rec, [DF.status]);
  if (!d || !OPEN_CARD.has(val(d.fields[DF.status]))) return `Approval 2 card ${r.decision2_rec}: already decided (${val(d?.fields[DF.status]) || 'not found'}), not changed.`;
  const a = await approval2Card(db, at, r, undefined, cfg);
  await at.update(DECISIONS, r.decision2_rec, { [DF.issue]: a.issue, [DF.checked]: a.checked, [DF.details]: a.details });
  return `Approval 2 card ${r.decision2_rec} refreshed (Issue, Checked, Details).`;
}
/**
 * Atlas's take for approval 2, written by the model once per copy round and kept on the plan (campaign_plans.atlas_take);
 * '' = not written (the card uses the rule-based takeFallback). Never blocks the card.
 */
export async function ensureTake(db: Db, at: Pick<AirtableClient, 'get'>, cfg: CardCfg & { anthropicApiKey?: string; claudeModel?: string; anthropicBaseUrl?: string; knowledgeDir?: string }, r: PlanRowX, list?: ListFacts, write: (p: PlanT, c: CopyT | null, l?: ListFacts) => Promise<string> = (p, c, l) => writeTake({ ...cfg, knowledgeDir: cfg.knowledgeDir ?? '.' }, p, c, l)): Promise<string> {
  if (r.atlas_take?.trim() || !r.plan || !r.copy) return r.atlas_take ?? '';
  if (!list && r.lead_list_rec) { const ll = await at.get(LEAD_LISTS, r.lead_list_rec, LIST_FACT_FIELDS).catch(() => null); if (ll) list = listFacts(ll.fields, r.ladder); }
  const t = await write(r.plan, r.copy, list).catch(() => '');
  if (t) { await db.query(`UPDATE campaign_plans SET atlas_take=$2 WHERE id=$1`, [r.id, t]); r.atlas_take = t; }
  return t;
}
async function postApproval2(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, list?: ListFacts) {
  // Atlas's take (Alex 2026-11-30): why it will work + the success he expects, by the model, once per copy round.
  if (!ctx.dryRun && r.copy) {
    await ctx.db.query(`UPDATE campaign_plans SET atlas_take=NULL WHERE id=$1 AND atlas_take IS NOT NULL`, [r.id]); r.atlas_take = null;
    await ensureTake(ctx.db, at, ctx.cfg, r, list, (p, c, l) => ctx.paid({ callKey: `atlas-take:${r.id}:${r.copy_round}`, provider: 'anthropic', units: 1, scope: 'record', run: () => writeTake(ctx.cfg, p, c, l), dryRunResult: () => '' })).catch(() => '');
  }
  const a = await approval2Card(ctx.db, at, r, list, ctx.cfg);
  await retireOpenCopyCard(at, r.decision2_rec, r.copy_round);
  // Campaign cards come to Alex from Atlas (org chart, Alex 2026-11-30): Scribe writes the copy and Scout builds the list for him.
  const dec = await at.create(DECISIONS, { [DF.title]: a.title, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: r.client, [DF.issue]: a.issue, [DF.checked]: a.checked, [DF.fix]: a.fix,
    [DF.details]: a.details, [DF.action]: 'Approve Campaign Copy', [DF.actionInput]: JSON.stringify({ planId: r.id }) });
  await ctx.db.query(`UPDATE campaign_plans SET state='approval2', decision2_rec=$2, updated_at=now() WHERE id=$1`, [r.id, dec]);
  // The real list numbers, per client and per industry, for later plans' goals (round 3). Never blocks the card.
  if (list && r.plan && !importsList(r)) await recordListActuals(ctx.db, { plan_id: r.id, ws_rec: r.ws_rec, client: r.client, market: marketName(r.plan), audience: expectedYield(planAudienceText(r.plan)).key,
    tam: list.tam ?? null, companies: list.companies ?? null, usable: list.usable ?? null, leads: list.leads, goal: ladderGoal(r.plan, planLeadMax(ctx.cfg, r)).leads, lead_max: planLeadMax(ctx.cfg, r) })
    .catch((e) => console.error(JSON.stringify({ level: 'warn', message: 'list actuals not saved', plan: r.id, err: String(e).slice(0, 200) })));
}

// ---------- The thesis for plans made before it (Alex 2026-11-30: cards already posted show it too) ----------
const ThesisFill = Plan.pick({ learned: true, thesis_why: true, who_plain: true, opportunity: true, offer: true, offer_why: true, success: true, take: true }).required(); // required (empty allowed): Claude's API refuses a form with many optional fields
export type ThesisFillT = z.infer<typeof ThesisFill>;
/** Does the plan already have the campaign thesis fields? Pure. */
export const hasThesis = (p: PlanT | null | undefined) => Boolean(p && (p.who_plain || p.thesis_why || p.opportunity || p.success));
/** What the thesis model reads for an older plan: the plan as it is, the client's results and ALL its replies. */
export async function thesisInput(at: Pick<AirtableClient, 'list'>, r: Pick<PlanRow, 'ws_rec' | 'client' | 'plan'>): Promise<string> {
  const bisonId = num((await at.list(WORKSPACES, `RECORD_ID()='${r.ws_rec}'`, ['ID'], 1, { byName: true }).catch(() => []))[0]?.fields.ID);
  const replies = bisonId ? await clientReplies(at, bisonId) : [];
  return [`Client: ${r.client}. Write the campaign thesis fields for this plan (already approved in shape; do not change the plan, only explain it).`,
    'Rules: never write "UNKNOWN". offer = ONE line: the exact offer this campaign makes to THIS audience (e.g. "a free 2-minute breakdown of the live ChatGPT answer in their category"), never an old offer line written for a different vertical. offer_why = precisely what they get (the hook this plan actually uses for THIS audience) and why it is relevant, different and credible; ignore an old offer line written for a different vertical, and never use unverified claims (e.g. "4-17 new deals in 30 days"). who_plain = the buyer in plain words with NO employee or revenue numbers. learned bullets: max 25 words each. If something is missing (approved offer, proof), say it once in "thin" as "ask Alex: …". Never ask for a price.',
    `The plan:\n${thesisText(r.plan!)}`, `Why this move: ${dropOldRate(r.plan!.why_move)}`, `Client's past results: ${(shownPlan(r.plan!).numbers ?? []).join('; ') || 'none with 500+ emails sent'}`,
    `Offer: ${r.plan!.offer ?? 'UNKNOWN'}`, replyDigest(replies)].join('\n\n');
}
/**
 * Fill the thesis fields of an older plan with the planner's model (one AI call), keep them on the plan, and return
 * true when the plan changed. Never re-posts a card: cards-refresh then rewrites the same card in place.
 */
export async function ensureThesis(db: Db, at: Pick<AirtableClient, 'list'>, cfg: { anthropicApiKey?: string; claudeModel?: string; anthropicBaseUrl?: string; knowledgeDir?: string }, r: PlanRow,
  write?: (input: string) => Promise<Partial<ThesisFillT>>, redo = false): Promise<boolean> {
  if (!r.plan || (hasThesis(r.plan) && !redo)) return false;
  const run = write ?? (cfg.anthropicApiKey ? async (input: string) => {
    const claude = createClaude({ tag: { agent: 'Atlas', job: 'campaign plans' }, apiKey: cfg.anthropicApiKey, model: cfg.claudeModel, baseURL: cfg.anthropicBaseUrl } as any);
    return claude.structured(ThesisFill, [plannerSystem(cfg.knowledgeDir ?? '.')], '', input, 'high' as any) as Promise<Partial<ThesisFillT>>;
  } : null);
  if (!run) return false;
  const out = await run(await thesisInput(at, r)).catch(() => null);
  if (!out) return false;
  const add = Object.fromEntries(Object.entries(out).filter(([, v]) => (Array.isArray(v) ? v.length : String(v ?? '').trim())));
  if (!Object.keys(add).length) return false;
  r.plan = { ...r.plan, ...add } as PlanT;
  await db.query(`UPDATE campaign_plans SET plan=$2 WHERE id=$1`, [r.id, JSON.stringify(r.plan)]);
  return true;
}

// ---------- Open plan cards re-rendered when HQ reads them (Alex 2026-11-30, live review: "looks exactly the same"
// on the Twenty West plan cards already posted) ----------
/** A Decision card as HQ reads it (decisions.ts DecisionCard). */
export interface LiveCard { id: string; action: string; issue: string; details: string }
const lineOf = (t: string, label: string) => String(t ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith(`${label}:`))?.slice(label.length + 1).trim() ?? '';
/** The facts a stored approval 1 card already holds (the TAM, the offer and proof it found, the signals). Pure. */
export function storedFacts(issue: string): PlanFacts {
  const tam = Number((/~([\d,]+) (?:matching )?companies/.exec(issue)?.[1] ?? '').replace(/,/g, '')) || null;
  const found = (t: string): Found | null => (!t || /^NONE FOUND/i.test(t) || isUnknown(t) ? null : { text: noSource(t), source: /\(([^()]*)\)\s*$/.exec(t)?.[1] ?? 'the card' } as Found);
  return { tam, offer: found(lineOf(issue, 'Offer')), proof: found(lineOf(issue, 'Proof')) };
}
/**
 * A stored card's text with its old "Signals checked: …" / "Requirements: …" line replaced by today's requirements line
 * (Alex 2026-12-02: only real requirements; Scroll Stop Sports' "Shopify: UNKNOWN" goes away). `line` '' = none. Pure.
 */
export function withRequirementsLine(t: string, line: string): string {
  const lines = String(t ?? '').split('\n');
  const at = lines.findIndex((l) => /^(?:Signals checked|Requirements):/.test(l.trim()));
  const rest = lines.filter((l) => !/^(?:Signals checked|Requirements):/.test(l.trim()));
  if (!line) return rest.join('\n');
  if (at < 0) return [...rest, line].join('\n');
  return [...rest.slice(0, at), line, ...rest.slice(at)].join('\n');
}
/**
 * Approval 1 and 2 cards rebuilt from the stored plan at read time, so every open card shows today's format (the tight
 * plan with Atlas's take on top; approval 2 with Atlas's take), older ones too. Display only: Airtable is not written
 * (cards-refresh --yes does that). A card with no plan behind it is returned as it is.
 */
export async function livePlanCards<T extends LiveCard>(db: Db, cards: T[], cfg: CardCfg = {}): Promise<T[]> {
  const ids = cards.filter((c) => c.action === 'Approve Campaign Plan' || c.action === 'Approve Campaign Copy').map((c) => c.id);
  if (!ids.length) return cards;
  const rows = (await db.query(`SELECT * FROM campaign_plans WHERE plan IS NOT NULL AND (decision_rec = ANY($1) OR decision2_rec = ANY($1))`, [ids]).catch(() => ({ rows: [] }))).rows as PlanRowX[];
  // Today's requirement lines (only real requirements), per plan card.
  const reqLine = new Map<string, string>();
  for (const r of rows) {
    const one = r.decision2_rec && ids.includes(r.decision2_rec) ? 2 : 1;
    reqLine.set(`${r.id}:${one}`, requirementsLine(await cardRequirements(db, r, one)));
  }
  return cards.map((c) => {
    try {
      if (c.action === 'Approve Campaign Plan') {
        const r = rows.find((x) => x.decision_rec === c.id); if (!r?.plan) return c;
        const f = storedFacts(c.issue);
        const goal = ladderGoal(r.plan, planLeadMax(cfg, r), { tam: f.tam, yield: r.ladder?.est?.yield ?? expectedYield(planAudienceText(r.plan)).yield });
        const line = reqLine.get(`${r.id}:1`) ?? '';
        const facts: PlanFacts = { ...f, client: r.client, goal, requirementsText: line };
        const details = /The full plan:/.test(c.details) ? withRequirementsLine(c.details, line) : [planFull(r.plan, facts).join('\n'), withRequirementsLine(c.details, '')].filter(Boolean).join('\n\n');
        return { ...c, issue: planLines(r.plan, facts).join('\n'), details };
      }
      const r = rows.find((x) => x.decision2_rec === c.id); if (!r?.plan) return c;
      const score = /^Final leads:.*·\s*(Good|OK|Low)\b/m.exec(c.issue)?.[1];
      const take = `Atlas's take: ${takeText(r.atlas_take?.trim() || takeFallback(r.plan, { listScore: score }))}`;
      const lines = c.issue.split('\n');
      const at = lines.findIndex((l) => /^Atlas's take:/.test(l.trim()));
      const issue = (at >= 0 ? [...lines.slice(0, at), take, ...lines.slice(at + 1)] : [take, ...lines.filter((l) => l.trim() !== 'x')]).join('\n');
      return { ...c, issue: withRequirementsLine(issue, reqLine.get(`${r.id}:2`) ?? '') };
    } catch { return c; }
  });
}

// ---------- cards-refresh (Alex 2026-11-30 evening: "existing open cards must show the new format now") ----------
/** Decision statuses that are still open (posted, not decided). */
const OPEN_CARD = new Set(['New', 'Waiting']);
/** 2026-12-06 (Alex: two Hair copy cards were open at once): a new copy card closes the plan's older one that nobody
 * answered yet, so only the newest copy can be approved. A decided card is left as it is. Never blocks the new card. */
export async function retireOpenCopyCard(at: Pick<AirtableClient, 'get' | 'update'>, rec: string | null | undefined, round: number): Promise<boolean> {
  if (!rec || !/^rec[A-Za-z0-9]{14}$/.test(rec)) return false;
  try {
    const d = await at.get(DECISIONS, rec, [DF.status, DF.decidedAt]);
    if (!d || !OPEN_CARD.has(val(d.fields[DF.status])) || val(d.fields[DF.decidedAt])) return false;
    await at.update(DECISIONS, rec, { [DF.status]: 'Done', [DF.result]: `Replaced by copy round ${round}. Nothing sent.` });
    return true;
  } catch { return false; }
}
export interface RefreshRow { plan: number; rec: string; kind: 'approval 1' | 'approval 2'; title: string; status: string; result: 'updated' | 'would update' | 'same' | 'skipped'; why?: string; before?: { issue: string }; after?: { issue: string } }
/**
 * Rebuild the text of every OPEN approval 1 / approval 2 card from its plan and Lead List with the same builders
 * the pipeline posts with. Writes only Issue, Checked and Details, plus Agent = Atlas on a card still marked Scribe
 * (campaign cards come from Atlas, org chart 2026-11-30); never Status, Decided By / At, Result, Fix or Action. Dry run
 * by default: write = true only with `cards-refresh --yes`. `o.site` = false: no website read (tests).
 */
export async function refreshCards(db: Db, at: Pick<AirtableClient, 'get' | 'list' | 'update'>, cfg: CardCfg & { anthropicApiKey?: string; claudeModel?: string; anthropicBaseUrl?: string; knowledgeDir?: string }, o: { write: boolean; site?: boolean; fetchImpl?: typeof fetch; takeWriter?: (p: PlanT, c: CopyT | null, l?: ListFacts) => Promise<string>; thesisWriter?: (input: string) => Promise<Partial<ThesisFillT>>; rethesis?: boolean }): Promise<RefreshRow[]> {
  const rows = (await db.query(`SELECT * FROM campaign_plans WHERE plan IS NOT NULL AND (decision_rec IS NOT NULL OR decision2_rec IS NOT NULL) ORDER BY id`)).rows as PlanRowX[];
  const out: RefreshRow[] = [];
  for (const r of rows) {
    for (const [rec, kind, action] of [[r.decision_rec, 'approval 1', 'Approve Campaign Plan'], [r.decision2_rec, 'approval 2', 'Approve Campaign Copy']] as const) {
      if (!rec) continue;
      const d = await at.get(DECISIONS, rec, [DF.title, DF.status, DF.action, DF.issue, DF.checked, DF.details, DF.decidedAt, DF.agent]);
      if (!d) continue;
      const status = val(d.fields[DF.status]); const title = val(d.fields[DF.title]);
      const row = { plan: r.id, rec, kind, title, status } as const;
      // decision_rec is reused for the contact-sample and list-size cards: only the plan card itself.
      if (val(d.fields[DF.action]) !== action) continue;
      if (!OPEN_CARD.has(status) || val(d.fields[DF.decidedAt])) { out.push({ ...row, result: 'skipped', why: `decided (${status || 'no status'})` }); continue; }
      if (kind === 'approval 2' && !r.copy) { out.push({ ...row, result: 'skipped', why: 'the plan has no copy' }); continue; }
      // Alex 2026-12-02: the goal counts THIS campaign's inboxes and business days; sizing saved before is read again (kept with --yes).
      if (o.write && r.plan && !freshSizing(r.plan.sizing)) {
        const s = await readPlanSending(cfg, at, r).catch(() => null);
        if (s) { r.plan = { ...r.plan, sizing: s }; await db.query(`UPDATE campaign_plans SET plan=$2 WHERE id=$1`, [r.id, JSON.stringify(r.plan)]); }
      }
      // Every open approval 2 card gets Atlas's take, older ones too (Alex 2026-11-30: the GMG Mobile Apps card had none).
      if (kind === 'approval 2' && o.write) await ensureTake(db, at, cfg, r, undefined, o.takeWriter).catch(() => '');
      // Every open plan card becomes the campaign thesis (Alex 2026-11-30): an older plan gets its thesis fields first.
      if (kind === 'approval 1' && o.write) await ensureThesis(db, at, cfg, r, o.thesisWriter, Boolean(o.rethesis)).catch(() => false);
      const judged: { goal?: ReturnType<typeof judgedGoal> } = {};
      const a = kind === 'approval 1' ? await approval1Card(db, at, cfg, r, undefined, { site: o.site, fetchImpl: o.fetchImpl }) : await approval2Card(db, at, r, undefined, cfg, judged);
      // The list's goal follows the card (Alex 2026-12-02: MJJ's "goal 10,000 = the plan's size"): with --yes the plan's
      // ladder takes the corrected goal too, so HQ's list view says the same number. Only the goal fields change.
      const jg = judged.goal;
      if (o.write && jg && r.ladder && (r.ladder.goalLeads !== (jg.type === 'max' ? null : jg.leads) || r.ladder.why !== jg.why)) {
        const leads = jg.type === 'max' ? null : jg.leads;
        r.ladder = { ...r.ladder, type: jg.type, goalLeads: leads, why: jg.why, label: goalLabel(jg.type, leads) };
        await db.query(`UPDATE campaign_plans SET ladder=$2 WHERE id=$1`, [r.id, JSON.stringify(r.ladder)]);
      }
      const now = { issue: val(d.fields[DF.issue]), checked: val(d.fields[DF.checked]), details: val(d.fields[DF.details]) };
      const agent = val(d.fields[DF.agent]) === 'Scribe' ? { [DF.agent]: 'Atlas' } : {};
      if (now.issue === a.issue && now.checked === a.checked && now.details === a.details && !Object.keys(agent).length) { out.push({ ...row, result: 'same' }); continue; }
      if (o.write) await at.update(DECISIONS, rec, { [DF.issue]: a.issue, [DF.checked]: a.checked, [DF.details]: a.details, ...agent });
      out.push({ ...row, result: o.write ? 'updated' : 'would update', before: { issue: now.issue }, after: { issue: a.issue } });
    }
  }
  return out;
}


// ---------- The SOP list ladder (Alex, 2026-11-28; the rules are in leadlist/ladder.ts) ----------
/** The ladder in short lines for approval 2 (goal, last rung, a shortfall). Pure. */
export const ladderLine = (l: LadderState | null | undefined) => (l ? [l.label, l.note, l.flag && `⚠️ ${l.flag}`, l.lowYield && `💡 ${l.lowYield}`].filter(Boolean).join('\n') : undefined);
/**
 * The expected yield for a plan before its list measures anything (Alex 2026-11-30): the pooled
 * measured yield of earlier lists in the same audience (their last measured pull, 100+ usable
 * companies), else the audience table (LIST_YIELD_ESTIMATES overrides it).
 */
export async function planYield(db: Db, r: { id: number; plan: { targeting?: string; icp?: string; campaign_name?: string } | null }, cfg: { listYieldEstimates?: Record<string, number> | null }): Promise<YieldEstimate> {
  const table = yieldTable(cfg.listYieldEstimates ?? null);
  const text = planAudienceText(r.plan);
  const key = expectedYield(text, null, table).key;
  const rows = (await db.query(`SELECT ladder FROM campaign_plans WHERE id <> $1 AND ladder IS NOT NULL AND ladder->'est'->>'key' = $2`, [r.id, key])).rows;
  let usable = 0, leads = 0, lists = 0;
  for (const x of rows) { const g = (x.ladder as LadderState)?.rungs?.at(-1); if (g && g.usable >= 100) { usable += g.usable; leads += g.leads; lists++; } }
  return expectedYield(text, lists ? { usable, leads, lists } : null, table);
}
/** The free TAM count from the list's TAM Check JSON (null = not counted). Pure. */
export function tamCount(raw: string): number | null {
  try { const x = JSON.parse(raw || '{}'); const c = Number(x?.count); return x?.status === 'complete' && Number.isFinite(c) && c > 0 ? c : null; } catch { return null; }
}
/**
 * The ladder a plan has (an older plan gets one now, from its current expansion target). The goal follows today's rules
 * (Alex 2026-11-30, corrected: 2 weeks of sending when the market has it, else what the market has; lead-maxing on a
 * proven offer = as many as possible) and the TAM; the pulls measured so far stay.
 */
function currentLadder(cfg: CardCfg, r: PlanRowX, fields: Record<string, unknown>, live?: SendCapacity | null): LadderState {
  const tam = tamCount(val(fields[F.tamCheck]));
  // A plan with no sizing read (older plans, inboxes UNKNOWN then) uses the sending read now (Alex 2026-12-02).
  const plan = !freshSizing(r.plan!.sizing) && live ? { ...r.plan!, sizing: live } : r.plan!;
  // The market = TAM × the MEASURED yield once the list has 20+ verified leads (the same yield approval 2 judges with,
  // listYield), else the expected one (Alex 2026-12-02: one goal, the same number on the ladder and on the card).
  const leadsNow = num(fields[F.leads]);
  const measured = listYield({ leads: leadsNow, companies: numOrNull(fields[F.sourceCount]), usable: numOrNull(fields[F.companyGood]) });
  const y = measured !== null && measured > 0 && leadsNow >= TRUST_LEADS ? measured : r.ladder?.est?.yield ?? expectedYield(planAudienceText(r.plan)).yield;
  const goal = ladderGoal(plan, planLeadMax(cfg, r), { tam, yield: y });
  const base = r.ladder ?? startLadder(goal, tam, expectedYield(planAudienceText(r.plan)));
  return { ...base, type: goal.type, est: base.est ?? expectedYield(planAudienceText(r.plan)), goalLeads: goal.leads, capacity: null, why: goal.why, label: goal.label, tam: tam ?? base.tam, target: num(fields[F.expansionTarget]) || base.target };
}

/**
 * State "verify", once Verify is done: measure the rung (verified leads per usable company), then stop
 * (goal, TAM, top), climb (Expand Companies with the next rung's target; only new companies are
 * searched and paid for), or ask Alex on a Decision card when the rung is past what his approvals
 * cover. true = it pressed or asked (the plan moved); false = the list is done growing.
 */
async function climbLadder(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX, fields: Record<string, unknown>, press: (action: string, extra?: Record<string, unknown>) => Promise<void>, say: (s: string) => void): Promise<boolean> {
  if (r.ladder?.ended) return false;
  const live = !freshSizing(r.plan?.sizing) ? await readPlanSending(ctx.cfg, at, r).catch(() => null) : null;
  const lad = currentLadder(ctx.cfg, r, fields, live);
  // "Exhausted" only when the expand says the filter search is used up too (2026-11-30: a similarity search
  // that ran out at 2,533 of ~31,854 matching companies was called "TAM used up"). marketExhausted is in every
  // expand result from 2026-11-30; an older result without it keeps its own stoppedBecause.
  const last = (await ctx.db.query(`SELECT result->>'stoppedBecause' AS stop, result->>'marketExhausted' AS market, result->'list'->>'total' AS pulled, result->'filterSearch'->>'matching' AS matching
    FROM jobs WHERE kind='leadlist.expand' AND record_id=$1 AND status='succeeded' AND NOT dry_run ORDER BY id DESC LIMIT 1`, [r.lead_list_rec])).rows[0];
  const exhausted = last?.stop === 'exhausted' && last?.market !== 'false';
  const now = { target: lad.target, usable: num(fields[F.companyGood]), leads: num(fields[F.leads]), exhausted, pulled: Number(last?.pulled) || null, matching: Number(last?.matching) || null };
  let relevance = '';
  try { relevance = String(JSON.parse(val(fields[F.contactFiltersJson]) || '{}')?.relevance ?? ''); } catch { /* not JSON: the default */ }
  const step = nextRung(lad, now, { leadMagicOn: fields[F.useLeadMagic] === true, relevance });
  const next: LadderState = { ...lad, note: step.note, flag: step.flag, lowYield: step.lowYield, asked: undefined, yieldUsed: step.y ?? lad.yieldUsed, yieldHow: (step.how as LadderState['yieldHow']) ?? lad.yieldHow,
    planned: step.action === 'done' ? lad.planned : step.planned,
    rungs: [...lad.rungs, { companies: now.target, usable: now.usable, leads: now.leads, yield: now.usable ? Math.round((now.leads / now.usable) * 1000) / 1000 : null, at: new Date().toISOString() }] };
  const name = r.plan?.campaign_name ?? `campaign plan ${r.id}`;
  const log = (event: string) => logActivity(ctx.cfg, { event, type: 'Step done', agent: 'Atlas', details: [next.label, step.note, step.flag, step.lowYield].filter(Boolean).join('\n'), leadListRecordIds: [r.lead_list_rec!], jobId: ctx.job.id }, at);
  if (step.action === 'done') {
    next.ended = step.reason;
    if (!ctx.dryRun) { await ctx.db.query(`UPDATE campaign_plans SET ladder=$2, updated_at=now() WHERE id=$1`, [r.id, JSON.stringify(next)]); await log(`List ladder done: ${name}`); }
    say(`${step.note}${step.flag ? ` ⚠️ ${step.flag}` : ''}${step.lowYield ? ` 💡 ${step.lowYield}` : ''}`);
    return false;
  }
  if (step.action === 'expand') {
    next.target = step.to;
    await press('Expand Companies', { [F.expansionTarget]: step.to });
    if (!ctx.dryRun) { await ctx.db.query(`UPDATE campaign_plans SET state='expand', ladder=$2, updated_at=now() WHERE id=$1`, [r.id, JSON.stringify(next)]); await log(`Expand companies to ${step.to.toLocaleString('en-US')}: ${name}`); }
    say(`${step.note} → Expand companies to ${step.to.toLocaleString('en-US')}${step.lowYield ? ` 💡 ${step.lowYield}` : ''}`);
    return true;
  }
  next.asked = step.to;
  if (!ctx.dryRun) {
    const dec = await at.create(DECISIONS, { [DF.title]: `Expand to ${step.to.toLocaleString('en-US')} companies (${step.basis})? ${name}`, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: r.client,
      [DF.issue]: `${next.label}. The list is short: ${step.note}.${step.flag ? `\n${step.flag}.` : ''}${step.lowYield ? `\n💡 ${step.lowYield}` : ''}`,
      [DF.checked]: next.rungs.map((g) => `Pull to ${g.companies.toLocaleString('en-US')}: ${g.usable.toLocaleString('en-US')} usable companies → ${g.leads.toLocaleString('en-US')} verified leads${g.yield !== null ? ` (${g.yield} per company)` : ''}`).join('\n')
        + `\nThis is a test campaign: your plan approval covers up to ${next.approvedTo.toLocaleString('en-US')} companies. Only new companies are searched and paid for (DiscoLike, contacts, MillionVerifier).`,
      [DF.fix]: `✅ = expand to ${step.to.toLocaleString('en-US')} companies, then contacts and verify for the new ones. ❌ = keep the list as it is (${now.leads.toLocaleString('en-US')} leads) and go on to the copy and QA.`,
      [DF.details]: `Plan ${r.id}, Lead List ${r.lead_list_rec}.`, [DF.action]: 'Approve List Size', [DF.actionInput]: JSON.stringify({ planId: r.id }) });
    await ctx.db.query(`UPDATE campaign_plans SET state='approval_ladder', decision_rec=$2, ladder=$3, updated_at=now() WHERE id=$1`, [r.id, dec, JSON.stringify(next)]);
  }
  say(`${step.note} → past your approval (${lad.approvedTo.toLocaleString('en-US')} companies): asked you${step.lowYield ? ` 💡 ${step.lowYield}` : ''}`);
  return true;
}

/** ✅ on a list-size card: expand to the asked rung (only new companies are searched and paid for). */
export const ladderApprovedStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as PlanRowX | undefined;
  if (!r?.lead_list_rec) throw new PermanentError(`campaign plan ${i.planId} not found or has no lead list`);
  if (r.state !== 'approval_ladder') return { message: `Plan ${r.id} is ${r.state}; nothing to do` };
  const to = Number(r.ladder?.asked);
  if (!(to > 0)) throw new PermanentError(`campaign plan ${r.id} has no list size waiting for approval`);
  if (ctx.dryRun) return { message: `Would expand ${r.plan?.campaign_name ?? r.lead_list_rec} to ${to.toLocaleString('en-US')} companies (dry run)` };
  await ctx.step('expand', () => at.update(LEAD_LISTS, r.lead_list_rec!, { [F.expansionTarget]: to, [F.engineAction]: 'Expand Companies' }));
  const lad: LadderState = { ...(r.ladder as LadderState), approvedTo: Math.max(to, r.ladder!.approvedTo), target: to, asked: undefined };
  await ctx.db.query(`UPDATE campaign_plans SET state='expand', ladder=$2, updated_at=now() WHERE id=$1`, [r.id, JSON.stringify(lad)]);
  await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Expand companies to ${to.toLocaleString('en-US')}: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
    detail: `Alex approved the bigger list. Atlas pressed Expand Companies (target ${to.toLocaleString('en-US')}); only new companies are searched.`, key: `plan:${r.id}:ladder:${to}` });
  return { message: `Approved: expanding to ${to.toLocaleString('en-US')} companies (only new companies are searched and paid for).` };
};

/** ✅ on approval 1: approve the sample and press Expand Companies; Scribe starts the copy at the same time. */
export const planApprovedStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as PlanRowX | undefined;
  if (!r?.lead_list_rec) throw new PermanentError(`campaign plan ${i.planId} not found or has no lead list`);
  if (r.state !== 'approval1') return { message: `Plan ${r.id} is ${r.state}; nothing to do` };
  // An imported list (past replies, 2026-12-11): nothing to search or expand; ✅ verifies the imported emails.
  if (importsList(r)) {
    if (ctx.dryRun) return { message: `Would press Verify and Finalize on ${r.plan?.campaign_name ?? r.lead_list_rec} (imported past replies, no company search) and start the copy (dry run)` };
    await ctx.step('verify', () => at.update(LEAD_LISTS, r.lead_list_rec!, { [F.engineAction]: 'Verify and Finalize' }));
    await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Verify and Finalize: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
      detail: `Alex approved the plan and the imported past replies. Atlas pressed Verify and Finalize (MillionVerifier); no company search.`, key: `plan:${r.id}:approval1:Verify and Finalize` });
    const hi = await chatHandoff(ctx.db, r.decision_rec ?? '').catch(() => null);
    await ctx.db.query(`UPDATE campaign_plans SET state='verify', copy_state='queued', ladder=$2${hi ? ', chat_agreed=$3' : ''}, updated_at=now() WHERE id=$1`, hi ? [r.id, JSON.stringify(IMPORTED_LADDER), handoffText(hi)] : [r.id, JSON.stringify(IMPORTED_LADDER)]);
    await logActivity(cfg, { event: `Campaign plan approved: ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: `Imported past replies approved; Verify and Finalize pressed; Scribe is writing the copy.${hi ? `\nAgreed in chat (in Scribe's brief): ${hi.agreed}` : ''}`, jobId: ctx.job.id }, at);
    return { message: `Approved: ${r.plan?.campaign_name ?? ''}. Verify and Finalize pressed on the imported past replies; Scribe writes the copy.` };
  }
  // The first pull is sized by yield math (Alex 2026-11-30): goal ÷ expected yield × 1.2, capped by the TAM.
  const lad = await ctx.step('ladder', async () => {
    const ll = await at.get(LEAD_LISTS, r.lead_list_rec!, [F.tamCheck]);
    const tam = tamCount(val(ll?.fields[F.tamCheck])); const est = await planYield(ctx.db, r, cfg);
    // A plan whose sending could not be read when it was made reads it now (Alex 2026-12-02: never a guessed goal).
    const plan = r.plan && !freshSizing(r.plan.sizing) ? { ...r.plan, sizing: (await readPlanSending(cfg, at, r).catch(() => null)) ?? r.plan.sizing ?? null } : r.plan;
    return startLadder(ladderGoal(plan ?? {}, planLeadMax(cfg, r), { tam, yield: est.yield }), tam, est);
  });
  if (ctx.dryRun) return { message: `Would approve the sample and press Expand Companies to ${lad.target.toLocaleString('en-US')} on ${r.plan?.campaign_name ?? r.lead_list_rec} (dry run). ${lad.label}` };
  await ctx.step('expand', () => at.update(LEAD_LISTS, r.lead_list_rec!, { [F.sampleApproved]: true, [F.expansionTarget]: lad.target, [F.engineAction]: 'Expand Companies' }));
  await recordHandoff(ctx.db, { from: 'Atlas', to: 'Scout', title: `Expand companies to ${lad.target.toLocaleString('en-US')}: ${r.plan?.campaign_name ?? `campaign plan ${r.id}`}`,
    detail: `Alex approved the plan and the first 100 companies. Atlas pressed Expand Companies (first pull, by yield math: ${lad.target.toLocaleString('en-US')}; ${lad.note}); Scout's list stage builds it. ${lad.label}.`, key: `plan:${r.id}:approval1:Expand Companies` });
  // Talk about a card in chat (Alex 2026-11-30): what Alex and Atlas agreed on this card goes into Scribe's brief (none = as before).
  const h = await chatHandoff(ctx.db, r.decision_rec ?? '').catch(() => null);
  await ctx.db.query(`UPDATE campaign_plans SET state='expand', copy_state='queued', ladder=$2${h ? ', chat_agreed=$3' : ''}, updated_at=now() WHERE id=$1`, h ? [r.id, JSON.stringify(lad), handoffText(h)] : [r.id, JSON.stringify(lad)]);
  await logActivity(cfg, { event: `Campaign plan approved: ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: `Sample approved; Expand companies to ${lad.target.toLocaleString('en-US')} pressed; Scribe is writing the copy. ${lad.label}.${h ? `\nAgreed in chat (in Scribe's brief): ${h.agreed}` : ''}`, jobId: ctx.job.id }, at);
  return { message: `Approved: ${r.plan?.campaign_name ?? ''}. Expand companies to ${lad.target.toLocaleString('en-US')} pressed (${lad.note}; ${lad.label}); Scribe writes the copy.` };
};

/** ✅ on a low contact sample: approve it and find all contacts. */
export const contactsApprovedStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as PlanRowX | undefined;
  if (!r?.lead_list_rec) throw new PermanentError(`campaign plan ${i.planId} not found`);
  if (r.state !== 'approval_contacts') return { message: `Plan ${r.id} is ${r.state}; nothing to do` };
  if (ctx.dryRun) return { message: 'Would approve the contact sample and find all contacts (dry run)' };
  await ctx.step('contacts', () => at.update(LEAD_LISTS, r.lead_list_rec!, { [F.contactApproved]: true, [F.engineAction]: 'Find Contacts' }));
  await ctx.db.query(`UPDATE campaign_plans SET state='contacts', updated_at=now() WHERE id=$1`, [r.id]);
  return { message: 'Contact sample approved; finding all contacts.' };
};

/** The portal feedback on a Campaign as one string: same string = no new answer from the client. Pure. */
export function portalFeedbackSig(f: Record<string, unknown>): string {
  return [CC.clientFeedback, CC.selectChanges, CC.reviewFeedback, CC.additionalContext].map((k) => val(f[k])).join('\u0001');
}
/** Weekday hours from `start` (the Campaign Center's own 48-hour client review clock). */
export function addWeekdayHours(start: Date, hours: number): Date {
  const d = new Date(start); let left = hours;
  while (left > 0) { d.setUTCHours(d.getUTCHours() + 1); const day = d.getUTCDay(); if (day !== 0 && day !== 6) left--; }
  return d;
}
/** ✅ on approval 2: "Send for approval" (same fields as the Campaign Center button); the existing automation emails the client the portal link. */
export const copyApprovedStage: Stage = async (ctx) => {
  const cfg = ctx.cfg; const i = ctx.job.input as { planId: number };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const r = (await ctx.db.query('SELECT * FROM campaign_plans WHERE id=$1', [i.planId])).rows[0] as PlanRowX | undefined;
  if (!r?.campaign_rec) throw new PermanentError(`campaign plan ${i.planId} not found`);
  if (r.state !== 'approval2') return { message: `Plan ${r.id} is ${r.state}; nothing to do` };
  const path = reviewPath(r.ws_rec);
  // Talk about a card in chat (Alex 2026-11-30): a Dulcy Free Campaign's email draft takes the Agreed line as its notes;
  // the client portal and Dulcy's own path have no notes step (the line is on the card and in the Activity Log).
  const h = await chatHandoff(ctx.db, r.decision2_rec ?? '').catch(() => null);
  if (path === 'dulcy') {
    if (ctx.dryRun) return { message: `Would skip the client review for ${r.plan?.campaign_name} (Dulcy's own campaign) and go on to spintax (dry run)` };
    await skipClientReview(ctx, at, r);
    if (h) await logActivity(cfg, { event: `Agreed in chat (approval 2): ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: `${h.agreed}\n(No notes step after approval 2 for Dulcy's own campaign: spintax, inboxes, build, launch run as before.)`, jobId: ctx.job.id }, at);
    return { message: `${SKIP_NOTE}: ${r.plan?.campaign_name ?? ''}. Next: spintax, inboxes, build, launch.` };
  }
  if (path === 'free') {
    const { draft } = await draftFreeEmail(ctx, at, h && !String(r.prospect_feedback ?? '').trim() ? { ...r, prospect_feedback: h.agreed } : r);
    if (ctx.dryRun) return { message: `Would draft the email to ${draft.to.email || 'UNKNOWN prospect'} for your OK (dry run)` };
    return { message: `Free campaign: Atlas drafted the email to ${draft.to.email || 'UNKNOWN prospect (who is it for? press Request changes on the card)'}; it waits for your ✅ (nothing sent).` };
  }
  if (ctx.dryRun) return { message: `Would send ${r.plan?.campaign_name} to the client portal (dry run)` };
  const before = await at.get(CAMPAIGNS, r.campaign_rec, [CC.clientFeedback, CC.selectChanges, CC.reviewFeedback, CC.additionalContext]).catch(() => null);
  await ctx.db.query(`UPDATE campaign_plans SET portal_feedback_seen=$2 WHERE id=$1`, [r.id, portalFeedbackSig(before?.fields ?? {})]);
  const now = new Date();
  await ctx.step('client-review', () => at.update(CAMPAIGNS, r.campaign_rec!, { [CC.workflow]: 'Client Review', [CC.submittedAt]: now.toISOString(), [CC.autoApproveAt]: addWeekdayHours(now, 48).toISOString(), [CC.approvalSource]: '' }));
  await ctx.db.query(`UPDATE campaign_plans SET state='client_review', updated_at=now() WHERE id=$1`, [r.id]);
  await logActivity(cfg, { event: `Sent for client approval: ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: `Client Review in the portal; auto-approves after 48 business hours.${h ? `\nAgreed in chat (no notes step before the client review): ${h.agreed}` : ''}`, campaignRecordIds: [r.campaign_rec], jobId: ctx.job.id }, at);
  return { message: `Sent to the client portal: ${r.plan?.campaign_name ?? ''} (auto-approves after 48 business hours)` };
};

/**
 * Dulcy's own campaign (Alex 2026-11-29): no client review. The Campaign's Approval Source says why (an
 * existing one is kept), the plan logs it, and the plan goes on as if the client approved.
 */
async function skipClientReview(ctx: Parameters<Stage>[0], at: AirtableClient, r: PlanRowX) {
  if (ctx.dryRun) return;
  if (r.campaign_rec) {
    const c = await at.get(CAMPAIGNS, r.campaign_rec, [CC.approvalSource]);
    if (!val(c?.fields[CC.approvalSource])) await at.update(CAMPAIGNS, r.campaign_rec, { [CC.approvalSource]: SKIP_NOTE });
  }
  await ctx.db.query(`UPDATE campaign_plans SET state='client_approved', review_note=$2, updated_at=now() WHERE id=$1`, [r.id, SKIP_NOTE]);
  await logActivity(ctx.cfg, { event: `${SKIP_NOTE}: ${r.plan?.campaign_name ?? ''}`, type: 'Step done', agent: 'Atlas', details: 'Approval 2 approved by Alex; no client portal for Dulcy (Alex 2026-11-29). Next: spintax, inboxes, build, launch.', campaignRecordIds: r.campaign_rec ? [r.campaign_rec] : [], jobId: ctx.job.id }, at);
}

export async function plansDue(db: Db): Promise<number[]> {
  return (await db.query(`SELECT id FROM campaign_plans WHERE state='planning'`)).rows.map((r) => Number(r.id));
}

// ---------- Part 3: from client approval to live (Alex 2026-11-25: free healthy inboxes; auto-launch when every launch check passes) ----------
// Since 2026-11-29 the same steps (advanceToLive) also take a hand-built campaign from its spintax to live (handBuiltLaunches).
export const LAUNCH_STATES = new Set(['client_approved', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching']);
/** Launch steps before anything is built in EmailBison: a campaign sent back to review here waits on the client again. */
export const PLAN_BEFORE_BUILD = new Set(['client_approved', 'spintax', 'warmup_wait', 'need_inboxes']);
/** Campaigns fields for the Campaign Center buttons and the build (kept here: importing campaignActions would loop). */
const CX = {
  status: 'fldZABZwE9SmnwMv3', accounts: 'fldi906rwZ9YOpU64', createSpintax: 'fldsvgKf6U5zDOygf', automationRequest: 'fldKZKnaFMiAHrDEE',
  runsOnEngine: 'flds0oKDXF1XgQUeI', processing: 'fldCebt3IMI8ZxdQq', engineAction: 'fldsvWSdSkH8y16wW', engineStatus: 'fldBIuY7HML1wycLr', engineJobId: 'fldx3JS89Nu10OjeT', engineMessage: 'fldtsSMcX9XX4h1Vc',
} as const;
const ACCOUNTS = 'tblMSOBJ0wMgxSg4l';
const CP_NAME = 'fldSsb4QjS9UyvKhj'; const CP_PROGRESS = 'fldGM1f8fNNu6ODo2';
const AX = { email: 'fldRYSB93NNdBc4Js', client: 'flduDcGap2GSsqUia', status: 'fldzPjNciWil86nkI', emailStatus: 'fldvyAN2hm6gmfG86', spamStage: 'fldkK0KB2ttWIqKul', campaigns: 'fldJJWRwowtWJhIfg', emailId: 'fldR19WUqSSBVQcPO', warmup: 'fldzAnqlrgiM6iIg5' } as const;
const SPINTAX_WAIT_MS = 3 * 3_600_000;
const linkIds = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : String((v as { id?: string })?.id ?? ''))).filter(Boolean) : []);

export { gmgSender, senderOfEmail } from '../campaign/senderState.js';

/** The inboxes Atlas may give a new campaign, in the order he takes them (Alex 2026-12-07). */
export interface InboxPool { ids: string[]; available: number; releasing: number }

/**
 * The client's inboxes Atlas may give a new campaign, best first (Alex 2026-12-07, "Atlas should know"):
 *   1. Available: in no live or queued campaign (a campaign at 100% counts as finished).
 *   2. Releasing Soon: only in live campaigns that are 60%+ sent; the most-finished first (an inbox in two live
 *      campaigns ranks by the less-finished one). Taking these is how Alex works: they are "Reserved Next" for the
 *      new campaign while their old one finishes.
 * Never: in a live campaign under 60% (Sending), already in another queued campaign (Reserved Next: built, launch
 * ready, uploaded), or picked for a sibling plan / hand-built campaign on its way to live (onTheWay). A split parent
 * (a main record with " - Direct/Generic Emails" parts) holds nothing: its parts do. Same rules as the HQ sender box
 * (campaign/senderState.ts). Each inbox: Healthy, At Risk (Alex 2026-12-02: not spam, still used) or ungraded,
 * connected, not resting/being replaced, warmed (70+ when scored).
 */
export async function inboxPool(at: Pick<AirtableClient, 'list'>, wsRec: string, thisCampaign: string, onTheWay: Set<string> = new Set(), campaignName = '', client = ''): Promise<InboxPool> {
  const rows = await at.list(ACCOUNTS, `AND(OR({Status}='Healthy',{Status}='',LOWER({Status})='at risk'),LOWER({email_status})='connected',OR({Spam Protocol Stage}='',{Spam Protocol Stage}='Monitoring',{Spam Protocol Stage}='Recovered'))`,
    [AX.client, AX.status, AX.emailStatus, AX.spamStage, AX.campaigns, AX.emailId, AX.warmup, AX.email], 3000);
  // Global Media Group only: a campaign takes only its vertical's sender's inboxes (Alex 2026-12-07 / 12-09).
  const sender = gmgSender(campaignName, client);
  const mine = rows.filter((r) => linkIds(r.fields[AX.client]).includes(wsRec) && Number(val(r.fields[AX.emailId])) > 0)
    .filter((r) => { const w = Number(val(r.fields[AX.warmup])); return !(w > 0 && w < 70); })
    .filter((r) => !sender || senderOfEmail(val(r.fields[AX.email])) === sender);
  const linked = [...new Set(mine.flatMap((r) => linkIds(r.fields[AX.campaigns])).filter((id) => id !== thisCampaign))];
  const camps: { id: string; name: string; status: string; stage: string; progress: number }[] = [];
  for (let i = 0; i < linked.length; i += 50) {
    const part = linked.slice(i, i + 50);
    const got = await at.list(CAMPAIGNS, `OR(${part.map((id) => `RECORD_ID()='${id}'`).join(',')})`, [CP_NAME, CX.status, CC.workflow, CP_PROGRESS], 50);
    for (const c of got) camps.push({ id: c.id, name: val(c.fields[CP_NAME]), status: val(c.fields[CX.status]), stage: val(c.fields[CC.workflow]), progress: Number(val(c.fields[CP_PROGRESS])) || 0 });
  }
  const parents = splitParents(camps);
  // Per campaign: blocks the inbox (sending, queued, on its way), releases it (rank = progress 0-1), or holds nothing.
  const hold = new Map<string, { block: boolean; release: number | null }>();
  for (const c of camps) {
    if (parents.has(c.id)) continue;
    const st = campaignSenderState(c);
    if (onTheWay.has(c.id) || st.sending || st.queued) hold.set(c.id, { block: true, release: null });
    else if (st.releasing) hold.set(c.id, { block: false, release: c.progress > 1 ? c.progress / 100 : c.progress });
  }
  // A linked campaign not found in Airtable but on its way (a sibling) still blocks.
  for (const id of linked) if (onTheWay.has(id)) hold.set(id, { block: true, release: null });
  const free: string[] = []; const later: { id: string; rank: number }[] = [];
  for (const r of mine) {
    const hs = linkIds(r.fields[AX.campaigns]).map((id) => hold.get(id)).filter((h): h is { block: boolean; release: number | null } => Boolean(h));
    if (hs.some((h) => h.block)) continue;
    const rel = hs.filter((h) => h.release !== null).map((h) => h.release as number);
    if (!rel.length) free.push(r.id); else later.push({ id: r.id, rank: Math.min(...rel) });
  }
  later.sort((a, b) => b.rank - a.rank);
  return { ids: [...free, ...later.map((x) => x.id)], available: free.length, releasing: later.length };
}
/** The pool's inbox ids, best first (see inboxPool). */
export async function freeInboxes(at: Pick<AirtableClient, 'list'>, wsRec: string, thisCampaign: string, onTheWay: Set<string> = new Set()): Promise<string[]> {
  return (await inboxPool(at, wsRec, thisCampaign, onTheWay)).ids;
}

/** The inbox count for a plan's campaign: the list's Final Generic / Final Direct leads through inboxTarget. 0 = unknown. */
async function inboxTargetFor(at: Pick<AirtableClient, 'get'>, listRec: string | null): Promise<number> {
  if (!listRec) return 0;
  const ll = await at.get(LEAD_LISTS, listRec, [F.finalGeneric, F.finalDirect]);
  return inboxTarget(Number(val(ll?.fields[F.finalGeneric])) || 0, Number(val(ll?.fields[F.finalDirect])) || 0).total;
}

/**
 * One campaign on its way from client approval to live (Alex 2026-11-29: "hand-built campaigns also pick inboxes, build
 * and launch by themselves after the spintax, the same way Atlas's plan campaigns do"): an Atlas plan (campaign_plans)
 * or a hand-built campaign (hq_auto_launch). advanceToLive moves both through the same steps.
 */
export interface LaunchItem {
  state: string; campaignRec: string; wsRec: string; client: string; name: string;
  /** The lead list whose Final Generic / Final Direct leads set the inbox count (inboxTarget). */
  listRec: string | null;
  launchNotBefore: Date | string | null;
  /** Where it comes from, for the Decision card and the notes: "Plan 12" / "Hand-built campaign". */
  ref: string;
  /** What to run after fixing a stop (shown in the note). */
  resume: string;
  /** Scribe's copy as sequence fields (a plan whose review fields are empty); only the client_approved step uses it. */
  fallback: Record<string, unknown> | null;
  /** The Activity details when it goes live. */
  liveDetails: string;
  /** The open "Pick inboxes" card, if any (closed when Atlas finds inboxes himself, Alex 2026-12-07). */
  card?: string | null;
}
/** Where the steps keep their state. Only called outside a dry run. */
export interface LaunchStore {
  setState(state: string): Promise<void>;
  stuck(msg: string): Promise<void>;
  needInboxes(decisionRec: string): Promise<void>;
  setLaunchNotBefore(day: string | null): Promise<void>;
  /** When the state last changed (the spintax and the launch retries wait on it). */
  since(): Promise<Date | null>;
  launchTries(): Promise<number>;
  bumpLaunchTries(): Promise<void>;
}
const none = () => undefined;

/** A plan in the launch steps, as advanceToLive sees it. */
function planLaunchItem(r: PlanRowX): LaunchItem {
  return {
    state: r.state, campaignRec: r.campaign_rec!, wsRec: r.ws_rec, client: r.client, name: r.plan?.campaign_name ?? r.campaign_rec!, listRec: r.lead_list_rec,
    launchNotBefore: (r as { launch_not_before?: Date | string | null }).launch_not_before ?? null, ref: `Plan ${r.id}`, resume: 'campaign-plan-retry',
    fallback: r.copy ? sequenceFields(r.copy) : null, liveDetails: 'Planned, approved twice by Alex, approved by the client, built and launched.', card: r.state === 'need_inboxes' ? r.decision2_rec : null,
  };
}
function planLaunchStore(db: Db, id: number): LaunchStore {
  return {
    setState: (s) => db.query(`UPDATE campaign_plans SET state=$2, updated_at=now() WHERE id=$1`, [id, s]).then(none),
    stuck: (msg) => db.query(`UPDATE campaign_plans SET state='stuck', plan_error=$2, updated_at=now() WHERE id=$1`, [id, msg.slice(0, 1000)]).then(none),
    needInboxes: (dec) => db.query(`UPDATE campaign_plans SET state='need_inboxes', decision2_rec=$2, updated_at=now() WHERE id=$1`, [id, dec]).then(none),
    setLaunchNotBefore: (day) => db.query(`UPDATE campaign_plans SET launch_not_before=$2::date WHERE id=$1`, [id, day]).then(none),
    since: async () => (await db.query('SELECT updated_at FROM campaign_plans WHERE id=$1', [id])).rows[0]?.updated_at ?? null,
    launchTries: async () => Number((await db.query('SELECT launch_tries FROM campaign_plans WHERE id=$1', [id])).rows[0]?.launch_tries ?? 0),
    bumpLaunchTries: () => db.query('UPDATE campaign_plans SET launch_tries=launch_tries+1, updated_at=now() WHERE id=$1', [id]).then(none),
  };
}

/**
 * New-client onboarding (Alex 2026-11-29: "set to launch the day warm-up finishes"): a client Atlas is onboarding has its
 * campaign built ahead (list, copy, approvals, spintax), then it waits here, before its inboxes are picked, until the
 * warm-up end day (launch_not_before). true = it waits (state warmup_wait). Clients without onboarding never wait.
 */
async function warmupWait(ctx: Parameters<Stage>[0], item: LaunchItem, store: LaunchStore, say: (s: string) => void): Promise<boolean> {
  if (!onboardingIsOn(ctx.cfg)) return false;
  const { launchGateFor } = await import('./onboarding.js');
  const g = await launchGateFor(ctx.db, item.wsRec);
  const cur = item.launchNotBefore;
  const curDay = cur instanceof Date ? `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}` : cur;
  if (!ctx.dryRun && (g.until ?? null) !== curDay) await store.setLaunchNotBefore(g.until ?? null);
  if (!g.wait) return false;
  if (item.state !== 'warmup_wait') { if (!ctx.dryRun) await store.setState('warmup_wait'); say(`ready to build: waits for the warm-up end (${g.reason})`); }
  return true;
}

/**
 * The launch steps, ONE code path for an Atlas plan and a hand-built campaign: the approved copy back in place
 * (client_approved, plans only) → spintax done → the warm-up hold → the inbox pick (at most inboxTarget, the old Campaign
 * Center's cap per part; free healthy inboxes; linked inboxes cut to the target; none free = the "Pick inboxes" card)
 * → Build Campaign (a failed build stops it: no loop) → Launch Campaign (every launch check runs in that stage; any
 * fail = nothing launched, it stops and says why) → live. Each run does at most one step; a re-run waits on the press.
 */
export async function advanceToLive(ctx: Parameters<Stage>[0], at: AirtableClient, item: LaunchItem, store: LaunchStore, say: (s: string) => void): Promise<void> {
  const camp = item.campaignRec;
  const name = item.name || camp;
  const c = await at.get(CAMPAIGNS, camp, [CX.status, CX.accounts, CX.engineAction, CX.engineStatus, CX.engineJobId, CX.engineMessage, CX.processing, CC.workflow, CC.approvalSource, ...CC.review.flatMap((x) => [x.subject, x.body])]);
  if (!c) return;
  const setState = async (s: string) => { if (!ctx.dryRun) await store.setState(s); };
  const press = async (action: string, extra: Record<string, unknown> = {}) => { if (!ctx.dryRun) await at.update(CAMPAIGNS, camp, { ...extra, [CX.runsOnEngine]: true, [CX.engineAction]: action }); };
  const engineDone = async (kind: string): Promise<'wait' | 'done' | 'failed'> => {
    if (val(c.fields[CX.engineAction])) return 'wait';
    const st = val(c.fields[CX.engineStatus]);
    const jobKind = (await ctx.db.query('SELECT kind FROM jobs WHERE id = $1', [Number(String(val(c.fields[CX.engineJobId])).split(',')[0]) || 0])).rows[0]?.kind;
    if (jobKind !== kind) return 'wait';
    return st === 'Done' ? 'done' : ['Failed', 'Needs Review'].includes(st) ? 'failed' : 'wait';
  };
  const stuck = async (msg: string) => {
    if (!ctx.dryRun) {
      await store.stuck(msg);
      await logActivity(ctx.cfg, { event: `Stopped before live: ${name}`, type: 'Step failed', agent: 'Atlas', details: `${item.ref}. ${msg}`.slice(0, 2000), campaignRecordIds: [camp], jobId: ctx.job.id }, at);
    }
    say(msg.slice(0, 200));
  };
  const target = () => inboxTargetFor(at, item.listRec);
  switch (item.state) {
    case 'client_approved': {
      // The Campaign Center's "approve and prepare sequence": the approved copy into the sequence fields (Email 1 as 2 variants),
      // the approval recorded, then the spintax button (create_spintax), exactly as the page does it.
      // Refresh copy: from the review copy as approved (any number of variants, edits kept); Scribe's copy if the review fields are empty.
      // The same step a hand-built campaign gets (campaign/approvedPrepare.ts, Alex 2026-11-29).
      if (!ctx.dryRun) await at.update(CAMPAIGNS, camp, approvedSequenceUpdate(c.fields, item.fallback));
      await setState('spintax'); say('client approved → copy in place, spintax requested'); return;
    }
    case 'spintax': {
      // The spintax workflow's own QA held it back: stop now and show why (not after 3 hours).
      if (/needs review/i.test(val(c.fields[CX.processing])) && val(c.fields[CC.workflow]) === 'Internal Review') { await stuck(`spintax QA needs review: see Workflow Error on the Campaign, fix the copy, then ${item.resume}`); return; }
      if (val(c.fields[CX.status]) !== 'Spintax Generated') {
        const since = await store.since();
        if (since && Date.now() - new Date(since).getTime() > SPINTAX_WAIT_MS) await stuck('spintax not done after 3 hours: stopped (see the Campaign)');
        return;
      }
      if (await warmupWait(ctx, item, store, say)) return;
      // falls through to the inbox pick
    }
    // falls through
    case 'warmup_wait': {
      // A new client's first campaign (Alex 2026-11-29): everything is ready; it waits here until the warm-up end day.
      if (item.state === 'warmup_wait' && await warmupWait(ctx, item, store, say)) return;
      // Atlas picks the inboxes, never more than the campaign can keep busy (inboxTarget: the old Campaign Center's cap per part).
      const linked = linkIds(c.fields[CX.accounts]);
      // The same number of inboxes the list goal counted for THIS campaign (Alex 2026-12-02: Atlas's number on the plan, else an even split).
      const asked = (await ctx.db.query(`SELECT plan->>'inboxes_for_campaign' AS n, plan->>'inboxes_why' AS why FROM campaign_plans WHERE campaign_rec=$1 ORDER BY id DESC LIMIT 1`, [camp]).catch(() => ({ rows: [] }))).rows[0];
      const share = (await readSending(ctx.cfg, at, item.wsRec, { campaignRec: camp, asked: Number(asked?.n) || null, askedWhy: asked?.why ?? null }).catch(() => null))?.share ?? 0;
      const listCap = await target();
      const cap = inboxPick(listCap, share);
      const found = linked.length ? null : await inboxPool(at, item.wsRec, camp, await campaignsOnTheWay(ctx.db, camp), name, item.client);
      const pool = linked.length ? linked : found!.ids;
      const chosen = cap > 0 ? pool.slice(0, cap) : pool;
      // Alex 2026-12-07: say how many came from Releasing Soon (they stay in their old campaign until it finishes).
      const fromRelease = found ? Math.max(0, chosen.length - found.available) : 0;
      const trimmed = chosen.length < pool.length;
      if (!chosen.length) {
        if (!ctx.dryRun) {
          const dec = await at.create(DECISIONS, { [DF.title]: `Pick inboxes: ${name}`, [DF.agent]: 'Atlas', [DF.status]: 'New', [DF.client]: item.client,
            [DF.issue]: 'The client approved the copy and spintax is done, but the client has no inbox Atlas may take: none Available and none Releasing Soon (every inbox is resting, disconnected, sending in a live campaign under 60%, or already reserved for another new campaign).',
            [DF.checked]: 'Email Accounts for this client: Healthy, At Risk or ungraded, connected, not resting/replacing, warmup 70+; Available first, then Releasing Soon (live campaigns 60%+ sent, most-finished first).',
            [DF.fix]: 'Select the inboxes on the Campaign in Campaign Center (Email Accounts). Atlas builds and launches as soon as they are there.', [DF.action]: 'None', [DF.details]: `${item.ref}, Campaign ${camp}.` });
          await store.needInboxes(dec);
        }
        say('no available or releasing-soon inboxes → asked you'); return;
      }
      await press('Build Campaign', linked.length && !trimmed ? {} : { [CX.accounts]: chosen });
      await setState('building'); say(`spintax done → ${chosen.length} inbox(es)${fromRelease ? ` (${chosen.length - fromRelease} available + ${fromRelease} releasing soon)` : ''}${trimmed ? ` (of ${pool.length}; ${share > 0 && cap === share && (listCap <= 0 || share < listCap) ? 'this campaign\'s share of the client\'s inboxes' : 'the most this list can keep busy'})` : ''} → Build Campaign`); return;
    }
    case 'need_inboxes': {
      const picked = linkIds(c.fields[CX.accounts]);
      if (!picked.length) {
        // Alex 2026-12-07: Atlas looks again (Available, then Releasing Soon); found = the card closes and the pick runs.
        const again = await inboxPool(at, item.wsRec, camp, await campaignsOnTheWay(ctx.db, camp), name, item.client);
        if (!again.ids.length) return;
        if (!ctx.dryRun && item.card) await at.update(DECISIONS, item.card, { [DF.status]: 'Done', [DF.result]: `Atlas found inboxes himself (${again.available} available, ${again.releasing} releasing soon) and picks them. Nothing sent.` }).catch(() => {});
        await setState('warmup_wait'); say(`inboxes found (${again.available} available, ${again.releasing} releasing soon) → picking`); return;
      }
      const cap = await target();
      const keep = cap > 0 && picked.length > cap ? picked.slice(0, cap) : picked;
      await press('Build Campaign', keep.length < picked.length ? { [CX.accounts]: keep } : {}); await setState('building');
      say(`inboxes picked (${keep.length}${keep.length < picked.length ? ` of ${picked.length}; the most this list can keep busy` : ''}) → Build Campaign`); return;
    }
    case 'building': {
      const d = await engineDone('campaign.build');
      if (d === 'wait') return;
      if (d === 'failed') { await stuck(`build failed: ${val(c.fields[CX.engineMessage])}`); return; }
      await press('Launch Campaign'); await setState('launching'); say('built in EmailBison → Launch Campaign (launch checks run first)'); return;
    }
    case 'launching': {
      const d = await engineDone('campaign.launch');
      if (d === 'wait') return;
      if (d === 'failed') {
        // Leads still loading into EmailBison is normal right after a build: press Launch again (every 15 min, 8 tries).
        const tries = await store.launchTries();
        if (/no leads|leads/i.test(val(c.fields[CX.engineMessage])) && tries < 8) {
          const last = await store.since();
          if (last && Date.now() - new Date(last).getTime() < 15 * 60_000) return;
          await press('Launch Campaign');
          if (!ctx.dryRun) await store.bumpLaunchTries();
          say(`leads still loading into EmailBison → launch again (try ${tries + 2})`); return;
        }
        await stuck(`launch refused: ${val(c.fields[CX.engineMessage])}`); return;
      }
      await setState('live');
      await logActivity(ctx.cfg, { event: `Campaign live: ${name}`, type: 'Step done', agent: 'Atlas', details: `${item.liveDetails} ${val(c.fields[CX.engineMessage]).slice(0, 500)}`, campaignRecordIds: [camp], jobId: ctx.job.id }, at);
      say('LIVE'); return;
    }
  }
}

// ---------- Waits on someone outside the engine (2026-11-28: "as soon as something finishes it writes back") ----------
/**
 * Plan states that wait on a change the engine does not make itself: the client's answer in the portal (or the
 * 48-hour auto-approve), the spintax workflow (n8n), the inboxes Alex picks on the Campaign. No webhook tells the
 * engine about these while the Airtable source is left as is, so the Airtable bridge (its 30-second loop, which
 * reads Airtable anyway) looks at just these campaigns and starts the pipeline the moment one of them changes,
 * instead of the pipeline's 5-minute sweep.
 */
export const EXTERNAL_WAITS = ['client_review', 'spintax', 'need_inboxes'] as const;
/** The same waits for a hand-built campaign in the launch steps (hq_auto_launch). */
const HAND_WAITS = ['spintax', 'need_inboxes'];

/** true when a plan that was already waiting shows something new (a plan that just started waiting is not a change). */
export function waitsChanged(prev: string, next: string): boolean {
  const lines = (t: string) => new Map(t.split('\n').filter(Boolean).map((l) => [l.split('|')[0], l] as const));
  const a = lines(prev);
  return [...lines(next)].some(([id, l]) => a.has(id) && a.get(id) !== l);
}

/**
 * A short fingerprint of what those campaigns show now ('' = nothing waits on anyone): the plans' campaigns and
 * hand-built campaigns waiting for their spintax or inboxes (one Airtable read, capped at 50 of each) and, since
 * 2026-11-29, hand-built campaigns in Client Review (one more read, capped at 50), so a client approval moves those on too.
 */
export async function externalWaitPrint(db: Db, at: Pick<AirtableClient, 'list'>): Promise<string> {
  const rows = (await db.query(`SELECT id, state, campaign_rec FROM campaign_plans WHERE state = ANY($1) AND campaign_rec IS NOT NULL ORDER BY id LIMIT 50`, [[...EXTERNAL_WAITS]])).rows as { id: number; state: string; campaign_rec: string }[];
  // Hand-built campaigns in the launch steps that wait on someone else (the spintax workflow, Alex's inbox pick): 2026-11-29.
  const hands = (await db.query(`SELECT campaign_rec, state FROM hq_auto_launch WHERE state = ANY($1) ORDER BY campaign_rec LIMIT 50`, [HAND_WAITS])).rows as { campaign_rec: string; state: string }[];
  const ids = [...new Set([...rows, ...hands].map((r) => r.campaign_rec).filter((x) => /^rec[A-Za-z0-9]{14}$/.test(x)))];
  const recs = ids.length ? await at.list(CAMPAIGNS, `OR(${ids.map((id) => `RECORD_ID()='${id}'`).join(',')})`, [CC.workflow, CC.clientFeedback, CX.status, CX.processing, CX.accounts], ids.length) : [];
  const byId = new Map(recs.map((r) => [r.id, r]));
  const planLines = rows.map((r) => {
    const f = byId.get(r.campaign_rec)?.fields ?? {};
    return [r.id, r.state, val(f[CC.workflow]), val(f[CC.clientFeedback]).slice(0, 200), val(f[CX.status]), val(f[CX.processing]), linkIds(f[CX.accounts]).length].join('|');
  });
  // Hand-built campaigns waiting for the client (2026-11-29): an approval moves them on the same way.
  const planCamps = new Set((await db.query(`SELECT campaign_rec FROM campaign_plans WHERE campaign_rec IS NOT NULL AND state = ANY($1)`, [ACTIVE])).rows.map((r) => String(r.campaign_rec)));
  const hand = (await at.list(CAMPAIGNS, `{Workflow Stage}='Client Review'`, [CC.workflow, CC.clientFeedback, CC.approvalSource], 50))
    .filter((c) => !planCamps.has(c.id))
    .map((c) => [`hand:${c.id}`, val(c.fields[CC.workflow]), feedbackText(c.fields[CC.clientFeedback]).slice(0, 200), val(c.fields[CC.approvalSource])].join('|'));
  const launchLines = hands.map((r) => {
    const f = byId.get(r.campaign_rec)?.fields ?? {};
    return [`launch:${r.campaign_rec}`, r.state, val(f[CC.workflow]), val(f[CX.status]), val(f[CX.processing]), linkIds(f[CX.accounts]).length].join('|');
  });
  return [...planLines, ...hand, ...launchLines].join('\n');
}
const feedbackText = (v: unknown) => (Array.isArray(v) ? v.map(val).join(', ') : val(v));

/**
 * Hand-built campaigns (no Atlas plan) the client approved (Alex 2026-11-29: "when the client approves the copy,
 * the engine itself refreshes the sequence from the approved copy and then continues as the pipeline does"):
 * exactly the plan's client_approved step (campaign/approvedPrepare.ts): sequence from the approved copy,
 * approval recorded, spintax requested. Each approval round once (hq_auto_prepare); a failure is kept and
 * shown in HQ with "Retry prepare sequence" (only = that campaign, retry = try a failed round again).
 * Since 2026-11-29 (Alex) a prepared campaign then also picks inboxes, builds and launches by itself (handBuiltLaunches).
 */
export async function handBuiltApprovals(db: Db, at: Pick<AirtableClient, 'list' | 'update'>, o: { dryRun: boolean; jobId: number | null; only?: string; retry?: boolean }): Promise<string[]> {
  const out: string[] = [];
  const formula = o.only && /^rec[A-Za-z0-9]{14}$/.test(o.only) ? `RECORD_ID()='${o.only}'` : `{Workflow Stage}='Client Review'`;
  const recs = await at.list(CAMPAIGNS, formula, PREPARE_READ, 100);
  if (!recs.length) return out;
  const planCamps = new Set((await db.query(`SELECT campaign_rec FROM campaign_plans WHERE campaign_rec = ANY($1) AND state = ANY($2)`, [recs.map((r) => r.id), ACTIVE])).rows.map((r) => String(r.campaign_rec)));
  const prior = new Map((await db.query(`SELECT campaign_rec, round, state FROM hq_auto_prepare WHERE campaign_rec = ANY($1)`, [recs.map((r) => r.id)])).rows.map((r) => [String(r.campaign_rec), r]));
  for (const c of recs) {
    const name = val(c.fields[AP_NAME]) || c.id;
    if (planCamps.has(c.id)) { if (o.only) out.push(`${name}: Atlas's plan moves this campaign on (not hand-built)`); continue; }
    const w = clientApprovedWaiting(c.fields);
    if (!w.ok) { if (o.only) out.push(`${name}: nothing to prepare (${w.why})`); continue; }
    const round = approvalRound(c.fields);
    const p = prior.get(c.id);
    if (p && p.round === round && (p.state === 'done' || (p.state === 'failed' && !o.retry))) continue;
    if (o.dryRun) { out.push(`${name}: client approved → would put the approved copy into the sequence and ask for the spintax (dry run)`); continue; }
    const save = (state: 'done' | 'failed', message: string) => db.query(`INSERT INTO hq_auto_prepare (campaign_rec, round, state, message, tries, job_id) VALUES ($1,$2,$3,$4,1,$5)
      ON CONFLICT (campaign_rec) DO UPDATE SET round=EXCLUDED.round, state=EXCLUDED.state, message=EXCLUDED.message,
        tries=CASE WHEN hq_auto_prepare.round=EXCLUDED.round THEN hq_auto_prepare.tries+1 ELSE 1 END, job_id=EXCLUDED.job_id, updated_at=now()`, [c.id, round, state, message.slice(0, 1000), o.jobId]);
    try {
      await at.update(CAMPAIGNS, c.id, approvedSequenceUpdate(c.fields, null));
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 300);
      await save('failed', msg);
      out.push(`${name}: client approved, but the sequence was not prepared (${msg})`);
      continue;
    }
    await save('done', 'Approved copy in the sequence; spintax requested.');
    // Then it picks inboxes, builds and launches by itself, the plan's own steps (Alex 2026-11-29; handBuiltLaunches).
    await startHandLaunch(db, { campaignRec: c.id, round, wsRec: linkIds(c.fields[AP.client])[0] ?? '', name: val(c.fields[AP_NAME]), jobId: o.jobId });
    out.push(`${name}: client approved → approved copy in the sequence, spintax requested`);
  }
  return out;
}
const AP_NAME = 'fldSsb4QjS9UyvKhj';

// ---------- Dulcy's own campaigns with "Skip client approval" (Alex 2026-11-29: "yes") ----------
// A hand-built campaign of Dulcy's own Workspace IDs record (DULCY_WS, EmailBison 2) that Alex approved with "Skip
// client approval" (Approval Source "Internal approval exception") has no client approval for handBuiltApprovals to
// prepare. Once its spintax is asked for (HQ's or the Campaign Center's "Generate spintax": Workflow Stage "Spintax in
// Progress") or done ("Spintax Generated"), it goes through the same launch steps (hq_auto_launch, advanceToLive):
// inboxes up to the cap, Build Campaign, Launch only when every launch check passes. The spintax itself stays Alex's
// press (he may add split-test variants after the skip). Dulcy Free Campaigns (FREE_CAMPAIGNS_WS) is never included:
// its prospect approves by email (rules/RULES.md 2026-11-29). Identified by the Workspace IDs record, never a name.
/** The exception, as the Campaign Center and HQ's "Skip client approval" record it. Pure. */
export const skippedByDulcy = (f: Record<string, unknown>) => f[CC.exception] === true || /^internal approval exception$/i.test(val(f[CC.approvalSource]));
/** Is this campaign ready for the launch steps on the skip path? Pure. */
export function dulcySkipWaiting(f: Record<string, unknown>): { ok: boolean; why: string } {
  if (!linkIds(f[AP.client]).includes(DULCY_WS)) return { ok: false, why: "not Dulcy's own workspace" };
  if (!skippedByDulcy(f)) return { ok: false, why: 'not approved with Skip client approval' };
  const wf = val(f[CC.workflow]); const st = val(f[AP.status]);
  if (wf !== 'Spintax in Progress' && st !== 'Spintax Generated') return { ok: false, why: `the spintax is not asked for yet (Workflow Stage "${wf || 'empty'}")` };
  if (BUILT_BY_HAND.includes(st)) return { ok: false, why: `Campaign Status is ${st}: built or launched already` };
  return { ok: true, why: '' };
}
/** The round of a skip approval: the spintax request (each Generate spintax press). Pure. */
export function skipRound(f: Record<string, unknown>): string {
  let at = '';
  try { const r = JSON.parse(val(f[AP.automationRequest]) || '{}'); if (r?.kind === 'spintax') at = String(r.requestedAt ?? ''); } catch { /* not JSON */ }
  return `skip:${at || val(f[CC.submittedAt]) || 'first'}`;
}
const SKIP_READ = [AP.status, AP.name, AP.client, AP.automationRequest, CC.workflow, CC.approvalSource, CC.exception, CC.submittedAt];

/**
 * Dulcy's own skip-approved campaigns whose spintax is asked for → the launch steps start (once per spintax request;
 * a campaign already building, launching or live is never restarted). Dry run: says so, writes nothing.
 */
export async function dulcySkipApprovals(db: Db, at: Pick<AirtableClient, 'list'>, o: { dryRun: boolean; jobId: number | null }): Promise<string[]> {
  const out: string[] = [];
  const recs = await at.list(CAMPAIGNS, `OR(AND({Campaign Approval Source}='Internal approval exception',{Workflow Stage}='Spintax in Progress'),AND({Campaign Approval Source}='Internal approval exception',{Campaign Status}='Spintax Generated'))`, SKIP_READ, 50);
  const mine = recs.filter((c) => dulcySkipWaiting(c.fields).ok);
  if (!mine.length) return out;
  const ids = mine.map((c) => c.id);
  const planCamps = new Set((await db.query(`SELECT campaign_rec FROM campaign_plans WHERE campaign_rec = ANY($1) AND state = ANY($2)`, [ids, ACTIVE])).rows.map((r) => String(r.campaign_rec)));
  const rows = new Map((await db.query(`SELECT campaign_rec, round, state FROM hq_auto_launch WHERE campaign_rec = ANY($1)`, [ids])).rows.map((r) => [String(r.campaign_rec), r]));
  for (const c of mine) {
    if (planCamps.has(c.id)) continue; // Atlas's plan moves it (a Dulcy plan skips the client review itself)
    const round = skipRound(c.fields);
    const prev = rows.get(c.id);
    if (prev && (prev.round === round || ['building', 'launching', 'live'].includes(String(prev.state)))) continue;
    const name = val(c.fields[AP_NAME]) || c.id;
    if (o.dryRun) { out.push(`${name}: Dulcy's own, Skip client approval, spintax asked for → would start the launch steps (dry run)`); continue; }
    await startHandLaunch(db, { campaignRec: c.id, round, wsRec: DULCY_WS, name, jobId: o.jobId });
    out.push(`${name}: Dulcy's own, approved with Skip client approval → launch steps start (after the spintax: inboxes, Build, Launch when every check passes)`);
  }
  return out;
}

// ---------- ...and the engine presses Generate spintax itself after the skip (Alex 2026-11-30: "Yes have it press it for me") ----------
// Right after Dulcy's own hand-built campaign is approved with "Skip client approval" (Workflow Stage "Approved",
// Approval Source "Internal approval exception"), the engine writes exactly what a person's "Generate spintax" press
// writes (campaign/approvedPrepare.ts spintaxPress, the managed path the spintax automation answers; never a raw
// Campaign Status write: RULES rule 2). dulcySkipApprovals then starts the launch steps as before.
// Once per approval: HQ's Skip client approval records the approval (hq_auto_spintax state 'waiting', a new round);
// a campaign approved in the Campaign Center screen with no row yet counts as round 'first'. A row already 'pressed'
// for that round is never pressed again (e.g. the stage went back to Approved). Never while a step runs on the
// campaign (engine action / status, or the automation still processing). A dry run says so and writes nothing.
/** Dulcy's own skip-approved campaign, waiting for its spintax press? Pure. */
export function dulcySkipSpintaxWaiting(f: Record<string, unknown>): { ok: boolean; why: string } {
  if (!linkIds(f[AP.client]).includes(DULCY_WS)) return { ok: false, why: "not Dulcy's own workspace" };
  if (!skippedByDulcy(f)) return { ok: false, why: 'not approved with Skip client approval' };
  const wf = val(f[CC.workflow]); const st = val(f[AP.status]);
  if (wf !== 'Approved') return { ok: false, why: `Workflow Stage is "${wf || 'empty'}", not Approved` };
  if (st === 'Spintax Generated' || BUILT_BY_HAND.includes(st)) return { ok: false, why: `Campaign Status is ${st}: the spintax is done or the campaign is built` };
  if (val(f[CX.engineAction]) || ['Queued', 'Running', 'Waiting'].includes(val(f[CX.engineStatus]))) return { ok: false, why: 'a step is running on this campaign' };
  if (/^(running|queued|waiting|processing)$/i.test(val(f[CX.processing]))) return { ok: false, why: 'the automation is still processing a request' };
  return { ok: true, why: '' };
}
const SKIP_SPINTAX_READ = [AP.status, AP.name, AP.client, AP.bisonId, CC.workflow, CC.approvalSource, CC.exception, CX.engineAction, CX.engineStatus, CX.processing, ...CC.review.flatMap((x) => [x.subject, x.body])];

/** HQ's Skip client approval: a new approval round for the engine's spintax press (Alex 2026-11-30). */
export async function recordSkipApproval(db: Db, campaignRec: string, now = new Date()): Promise<void> {
  await db.query(`INSERT INTO hq_auto_spintax (campaign_rec, round, state) VALUES ($1,$2,'waiting')
    ON CONFLICT (campaign_rec) DO UPDATE SET round=EXCLUDED.round, state='waiting', message='', updated_at=now()`, [campaignRec, `skip:${now.toISOString()}`]);
}

/** Dulcy's own campaigns just approved with Skip client approval → the engine presses Generate spintax (once per approval). */
export async function dulcySkipSpintax(db: Db, at: Pick<AirtableClient, 'list' | 'update'>, o: { dryRun: boolean; jobId: number | null; now?: Date }): Promise<string[]> {
  const out: string[] = [];
  const recs = await at.list(CAMPAIGNS, `AND({Campaign Approval Source}='Internal approval exception',{Workflow Stage}='Approved')`, SKIP_SPINTAX_READ, 50);
  const mine = recs.filter((c) => dulcySkipSpintaxWaiting(c.fields).ok);
  if (!mine.length) return out;
  const ids = mine.map((c) => c.id);
  const planCamps = new Set((await db.query(`SELECT campaign_rec FROM campaign_plans WHERE campaign_rec = ANY($1) AND state = ANY($2)`, [ids, ACTIVE])).rows.map((r) => String(r.campaign_rec)));
  const rows = new Map((await db.query(`SELECT campaign_rec, round, state FROM hq_auto_spintax WHERE campaign_rec = ANY($1)`, [ids])).rows.map((r) => [String(r.campaign_rec), r]));
  for (const c of mine) {
    if (planCamps.has(c.id)) continue; // Atlas's plan asks for its own spintax
    const prev = rows.get(c.id);
    if (prev && prev.state !== 'waiting') continue; // this approval was pressed (or failed) already: once per approval
    const round = prev ? String(prev.round) : 'first';
    const name = val(c.fields[AP_NAME]) || c.id;
    if (o.dryRun) { out.push(`${name}: Dulcy's own, Skip client approval → would press Generate spintax (dry run)`); continue; }
    try {
      // Split tests in the review copy (Variant 1, Variant 2): first what "Refresh from approved copy" writes (Skip
      // client approval copies Version 1 only), in the same write, so the spintax is made from every variant.
      const { sequenceFromReview } = await import('../hq/centerParity.js');
      let refresh: Record<string, unknown> = {};
      try { const r = sequenceFromReview(c.fields); if (Object.values(r.counts).some((k) => k > 1)) refresh = r.update; } catch (e) {
        if (/variant/i.test(String((e as Error).message))) throw e; // labelled variants that do not line up: a person fixes the copy
      }
      await at.update(CAMPAIGNS, c.id, { ...refresh, ...spintaxPress(c.fields, o.now ?? new Date()) });
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 300);
      await db.query(`INSERT INTO hq_auto_spintax (campaign_rec, round, state, message, job_id) VALUES ($1,$2,'failed',$3,$4)
        ON CONFLICT (campaign_rec) DO UPDATE SET round=EXCLUDED.round, state='failed', message=EXCLUDED.message, job_id=EXCLUDED.job_id, updated_at=now()`, [c.id, round, msg, o.jobId]);
      out.push(`${name}: Skip client approval, but Generate spintax was not pressed (${msg}); press it in HQ`);
      continue;
    }
    await db.query(`INSERT INTO hq_auto_spintax (campaign_rec, round, state, message, job_id) VALUES ($1,$2,'pressed','Generate spintax pressed by the engine.',$3)
      ON CONFLICT (campaign_rec) DO UPDATE SET round=EXCLUDED.round, state='pressed', message=EXCLUDED.message, job_id=EXCLUDED.job_id, updated_at=now()`, [c.id, round, o.jobId]);
    out.push(`${name}: Dulcy's own, Skip client approval → Generate spintax pressed (then inboxes, Build, Launch when every check passes)`);
  }
  return out;
}

/** What HQ shows about the engine's spintax press on a skip-approved campaign (null = none). */
export async function autoSpintaxRow(db: Db, campaignRec: string): Promise<{ round: string; state: string; message: string; updated: string } | null> {
  const r = (await db.query(`SELECT round, state, message, updated_at FROM hq_auto_spintax WHERE campaign_rec=$1`, [campaignRec])).rows[0];
  return r ? { round: String(r.round), state: String(r.state), message: String(r.message ?? ''), updated: new Date(r.updated_at).toISOString() } : null;
}

/** What HQ shows on a hand-built campaign the client approved: the automatic step's result (null = not tried yet). */
export async function autoPrepareRow(db: Db, campaignRec: string): Promise<{ round: string; state: 'done' | 'failed'; message: string; tries: number; updated: string } | null> {
  const r = (await db.query(`SELECT round, state, message, tries, updated_at FROM hq_auto_prepare WHERE campaign_rec=$1`, [campaignRec])).rows[0];
  return r ? { round: String(r.round), state: r.state, message: String(r.message ?? ''), tries: Number(r.tries), updated: new Date(r.updated_at).toISOString() } : null;
}
/** true when a plan in an active state owns this campaign (the plan's own step prepares it). */
export async function planOwnsCampaign(db: Db, campaignRec: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM campaign_plans WHERE campaign_rec=$1 AND state = ANY($2) LIMIT 1`, [campaignRec, ACTIVE])).rows.length > 0;
}


// ---------- Hand-built campaigns: from the spintax to live by themselves (Alex 2026-11-29) ----------
// "Hand-built campaigns (not made by an Atlas plan) should, after the client approves and the spintax is done, also
// pick inboxes, build and launch by themselves, the same way Atlas's plan campaigns do." The steps are the plan's own
// (advanceToLive); only where the state is kept differs (hq_auto_launch, one row per campaign). A row starts when the
// engine has prepared the client-approved sequence (handBuiltApprovals) or, for Dulcy's own campaigns approved with "Skip client
// approval", when their spintax is asked for (dulcySkipApprovals, Alex 2026-11-29). Before the build it stops, and leaves the
// campaign alone, when someone built or launched it by hand (manual) or sent it back for review (stopped: the next
// approval starts it again). Gated like the plans: the campaign.pipeline run (ATLAS_CAMPAIGNS on; a dry run writes nothing).
/** Hand-built launch states that end it (no more steps). */
export const HAND_LAUNCH_ENDED = ['live', 'stuck', 'manual', 'stopped'] as const;
/** Campaign Status values that mean it is built in EmailBison already (or done): the engine does not build it again. */
const BUILT_BY_HAND = ['Uploaded', 'Active', 'Paused', 'Completed', 'Inactive'];
/** Workflow Stages that mean it went back to review: wait for the next approval. */
const BACK_IN_REVIEW = ['Client Review', 'Changes Requested'];
/** Before the build: the steps where a hand change stops the engine's own. */
const BEFORE_BUILD = new Set(['spintax', 'warmup_wait', 'need_inboxes']);

interface HandLaunchRow { campaign_rec: string; round: string; ws_rec: string; client: string; name: string; state: string; error: string; decision_rec: string | null; launch_tries: number; launch_not_before: Date | string | null; updated_at: Date }

/** A new approval round (or the first one) starts the launch steps at the spintax; the same round never restarts one. */
export async function startHandLaunch(db: Db, x: { campaignRec: string; round: string; wsRec: string; name: string; jobId: number | null }): Promise<void> {
  await db.query(`INSERT INTO hq_auto_launch (campaign_rec, round, ws_rec, name, state, job_id) VALUES ($1,$2,$3,$4,'spintax',$5)
    ON CONFLICT (campaign_rec) DO UPDATE SET round=EXCLUDED.round, ws_rec=EXCLUDED.ws_rec, name=EXCLUDED.name, state='spintax', error='', decision_rec=NULL,
      launch_tries=0, launch_not_before=NULL, job_id=EXCLUDED.job_id, updated_at=now()
    WHERE hq_auto_launch.round IS DISTINCT FROM EXCLUDED.round AND (EXCLUDED.round NOT LIKE 'skip:%' OR hq_auto_launch.state NOT IN ('building','launching','live'))`, [x.campaignRec, x.round, x.wsRec, x.name.slice(0, 300), x.jobId]);
}

function handLaunchStore(db: Db, rec: string): LaunchStore {
  return {
    setState: (s) => db.query(`UPDATE hq_auto_launch SET state=$2, updated_at=now() WHERE campaign_rec=$1`, [rec, s]).then(none),
    stuck: (msg) => db.query(`UPDATE hq_auto_launch SET state='stuck', error=$2, updated_at=now() WHERE campaign_rec=$1`, [rec, msg.slice(0, 1000)]).then(none),
    needInboxes: (dec) => db.query(`UPDATE hq_auto_launch SET state='need_inboxes', decision_rec=$2, updated_at=now() WHERE campaign_rec=$1`, [rec, dec]).then(none),
    setLaunchNotBefore: (day) => db.query(`UPDATE hq_auto_launch SET launch_not_before=$2::date WHERE campaign_rec=$1`, [rec, day]).then(none),
    since: async () => (await db.query('SELECT updated_at FROM hq_auto_launch WHERE campaign_rec=$1', [rec])).rows[0]?.updated_at ?? null,
    launchTries: async () => Number((await db.query('SELECT launch_tries FROM hq_auto_launch WHERE campaign_rec=$1', [rec])).rows[0]?.launch_tries ?? 0),
    bumpLaunchTries: () => db.query('UPDATE hq_auto_launch SET launch_tries=launch_tries+1, updated_at=now() WHERE campaign_rec=$1', [rec]).then(none),
  };
}

/**
 * Every hand-built campaign in the launch steps, moved one step (campaign.pipeline). Campaigns the engine prepared
 * before this step existed (a done hq_auto_prepare row, no launch row) start at the spintax too; one already built
 * by hand ends as "manual" on its first look.
 */
export async function handBuiltLaunches(ctx: Parameters<Stage>[0], at: AirtableClient): Promise<string[]> {
  const out: string[] = [];
  if (!ctx.dryRun) {
    await ctx.db.query(`INSERT INTO hq_auto_launch (campaign_rec, round, state) SELECT p.campaign_rec, p.round, 'spintax' FROM hq_auto_prepare p
      WHERE p.state='done' AND NOT EXISTS (SELECT 1 FROM hq_auto_launch l WHERE l.campaign_rec=p.campaign_rec) ON CONFLICT DO NOTHING`);
  }
  const rows = (await ctx.db.query(`SELECT * FROM hq_auto_launch WHERE state = ANY($1) ORDER BY updated_at LIMIT 50`, [[...LAUNCH_STATES]])).rows as HandLaunchRow[];
  if (!rows.length) return out;
  const planCamps = new Set((await ctx.db.query(`SELECT campaign_rec FROM campaign_plans WHERE campaign_rec = ANY($1) AND state = ANY($2)`, [rows.map((r) => r.campaign_rec), ACTIVE])).rows.map((r) => String(r.campaign_rec)));
  for (const r of rows) {
    if (planCamps.has(r.campaign_rec)) continue; // Atlas's plan moves it
    const store = handLaunchStore(ctx.db, r.campaign_rec);
    const label = () => r.name || r.campaign_rec;
    let listRec: string | null = null;
    if (BEFORE_BUILD.has(r.state)) {
      const c = await at.get(CAMPAIGNS, r.campaign_rec, [CX.status, CC.workflow, AP.client, AP_NAME, CP.leadList]);
      if (!c) continue;
      const end = async (state: 'manual' | 'stopped', why: string) => {
        if (!ctx.dryRun) await ctx.db.query(`UPDATE hq_auto_launch SET state=$2, error=$3, updated_at=now() WHERE campaign_rec=$1`, [r.campaign_rec, state, why]);
        out.push(`${label()}: ${why}`);
      };
      const status = val(c.fields[CX.status]); const wf = val(c.fields[CC.workflow]);
      if (BUILT_BY_HAND.includes(status)) { await end('manual', `Campaign Status is ${status}: built or launched by hand, the engine leaves it`); continue; }
      if (BACK_IN_REVIEW.includes(wf)) { await end('stopped', `back in ${wf}: the next client approval starts the launch steps again`); continue; }
      // A row the backfill made (or an older one) learns its client and name from the Campaign.
      const ws = linkIds(c.fields[AP.client])[0] ?? '';
      if (!r.ws_rec && ws) r.ws_rec = ws;
      if (!r.name) r.name = val(c.fields[AP_NAME]);
      if (r.ws_rec && !r.client) r.client = val((await at.get(WORKSPACES, r.ws_rec, ['fld48x6Yg3v6RP30W']))?.fields['fld48x6Yg3v6RP30W']);
      if (!ctx.dryRun) await ctx.db.query(`UPDATE hq_auto_launch SET ws_rec=$2, name=$3, client=$4 WHERE campaign_rec=$1 AND (ws_rec<>$2 OR name<>$3 OR client<>$4)`, [r.campaign_rec, r.ws_rec, r.name.slice(0, 300), r.client]);
      listRec = linkIds(c.fields[CP.leadList])[0] ?? null;
    }
    const skipped = String(r.round ?? '').startsWith('skip:');
    const item: LaunchItem = {
      state: r.state, campaignRec: r.campaign_rec, wsRec: r.ws_rec, client: r.client, name: r.name, listRec, launchNotBefore: r.launch_not_before,
      ref: skipped ? "Hand-built campaign (no Atlas plan), Dulcy's own, Skip client approval" : 'Hand-built campaign (no Atlas plan)', resume: `hand-launch-resume ${r.campaign_rec}`, fallback: null, card: r.state === 'need_inboxes' ? r.decision_rec : null,
      liveDetails: skipped
        ? "Hand-built, Dulcy's own campaign approved by Dulcy (Skip client approval); after the spintax the engine picked the inboxes, built and launched it."
        : 'Hand-built, approved by the client; the engine put the approved copy in the sequence, asked for the spintax, picked the inboxes, built and launched it.',
    };
    await advanceToLive(ctx, at, item, store, (s) => out.push(`${label()}: ${s}`));
  }
  return out;
}

/** What HQ shows on a hand-built campaign in the launch steps (null = none). */
export async function handLaunchRow(db: Db, campaignRec: string): Promise<{ state: string; error: string; client: string; launchNotBefore: string; updated: string } | null> {
  const r = (await db.query(`SELECT state, error, client, to_char(launch_not_before,'YYYY-MM-DD') AS lnb, updated_at FROM hq_auto_launch WHERE campaign_rec=$1`, [campaignRec])).rows[0];
  return r ? { state: String(r.state), error: String(r.error ?? ''), client: String(r.client ?? ''), launchNotBefore: String(r.lnb ?? ''), updated: new Date(r.updated_at).toISOString() } : null;
}
