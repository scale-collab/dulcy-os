// The client approved the copy → the engine puts it into the sequence and asks for the spintax (Alex 2026-11-29:
// "when the client approves the copy, the engine itself refreshes the sequence from the approved copy and then
// continues as the pipeline does"). ONE code path for:
//   • an Atlas plan in state client_approved (agents/campaignPlan.ts advanceLaunch), as since 2026-11-25;
//   • a hand-built campaign (no plan) the client approved in the portal (handBuiltApprovals, in the same
//     campaign.pipeline run);
//   • HQ's "Retry prepare sequence" (hq/centerParity.ts), only shown when the automatic step failed or is off.
// What it writes is what the Campaign Center's approve-and-prepare + Refresh copy + Generate spintax did, through
// the same Airtable fields the spintax automation watches: the sequence fields from the review copy as approved
// (any number of variants, edits kept), Campaign Approval Source "Client approved" (if empty), Workflow Stage
// "Spintax in Progress", create_spintax, and the automation request. Nothing is built, launched or sent here:
// Build campaign still needs Spintax Generated, and launch keeps its own checks.
import { CC, reviewSequenceFields } from '../agents/scribe.js';
import { val } from '../agents/emailsFields.js';
import { engineSpintaxOn } from '../config.js';

/** Campaigns fields this step reads / writes (field IDs). */
export const AP = {
  status: 'fldZABZwE9SmnwMv3', createSpintax: 'fldsvgKf6U5zDOygf', automationRequest: 'fldKZKnaFMiAHrDEE', name: 'fldSsb4QjS9UyvKhj', client: 'fldl5bZ644djPsBmN',
  bisonId: 'fldxSETE3D66RyWRH', runsOnEngine: 'flds0oKDXF1XgQUeI', engineAction: 'fldsvWSdSkH8y16wW',
} as const;

/**
 * The "Generate spintax" press, as the Campaign Center screen and HQ write it (hq/centerParity.ts 'spintax'): the
 * automation request, create_spintax, Workflow Stage "Spintax in Progress". The Airtable spintax automation answers
 * it; Campaign Status becomes Spintax Generated when it is done. One builder for every press (a person's in HQ, the
 * engine's after a client approval, the engine's after Dulcy's Skip client approval). Pure.
 */
export function spintaxPress(f: Record<string, unknown>, now = new Date(), engine = engineSpintaxOn()): Record<string, unknown> {
  const request = { [AP.automationRequest]: JSON.stringify({ kind: 'spintax', label: 'Generate and validate spintax', requestedAt: now.toISOString(), baselineStatus: val(f[AP.status]), baselineBisonId: val(f[AP.bisonId]), ...(engine ? { runsOn: 'engine' } : {}) }) };
  // Engine (ENGINE_SPINTAX on, Alex 2026-12-09): the Campaign Center bridge queues campaign.spintax from Engine Action.
  // create_spintax stays off, so the old Airtable automation (→ n8n) is not started as well.
  if (engine) return { ...request, [AP.createSpintax]: false, [AP.runsOnEngine]: true, [AP.engineAction]: 'Create Spintax', [CC.workflow]: 'Spintax in Progress' };
  return { ...request, [AP.createSpintax]: true, [CC.workflow]: 'Spintax in Progress' };
}
export const PREPARE_READ = [AP.status, AP.name, AP.client, CC.workflow, CC.clientFeedback, CC.approvalSource, CC.exception, CC.submittedAt, ...CC.review.flatMap((x) => [x.subject, x.body])];

/**
 * Is this campaign waiting for exactly this step? In Client Review, the client approved (portal "Approve
 * Campaign" or Approval Source "Client approved"), no approval exception. Pure.
 */
export function clientApprovedWaiting(f: Record<string, unknown>): { ok: boolean; why: string } {
  if (val(f[CC.workflow]) !== 'Client Review') return { ok: false, why: `Workflow Stage is "${val(f[CC.workflow]) || 'empty'}", not Client Review` };
  if (f[CC.exception] === true || /internal approval exception/i.test(val(f[CC.approvalSource]))) return { ok: false, why: 'approved by Dulcy (exception): Skip client approval prepares it' };
  // Client's Feedback is a lookup of every feedback record (oldest first): the newest answer decides.
  const all = f[CC.clientFeedback];
  const fb = Array.isArray(all) ? val(all[all.length - 1]) : val(all);
  const approved = /approve campaign/i.test(fb) || /^client approved$/i.test(val(f[CC.approvalSource]));
  return approved ? { ok: true, why: '' } : { ok: false, why: 'the client has not approved yet' };
}

/**
 * The one update: sequence from the approved review copy (or `fallback`, Scribe's copy for a plan whose review
 * fields are empty), approval recorded, spintax requested. Throws when there is no approved copy at all. Pure.
 */
export function approvedSequenceUpdate(f: Record<string, unknown>, fallback: Record<string, unknown> | null = null, now = new Date()): Record<string, unknown> {
  const fromReview = reviewSequenceFields(CC.review.map((x) => ({ subject: val(f[x.subject]), body: val(f[x.body]) })));
  const seq = fromReview.counts[1] ? fromReview.fields : fallback;
  if (!seq || !Object.keys(seq).length) throw new Error('No approved Email 1 copy to put into the sequence (the review copy is empty).');
  return {
    ...seq,
    ...(val(f[CC.approvalSource]) ? {} : { [CC.approvalSource]: 'Client approved' }),
    ...spintaxPress({ [AP.status]: f[AP.status] }, now),
  };
}

/** The approval round this step belongs to: the Client Review Submitted At time (a new review round = a new step). Pure. */
export const approvalRound = (f: Record<string, unknown>) => val(f[CC.submittedAt]) || 'no-submitted-at';
