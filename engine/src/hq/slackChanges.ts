// A client asks for changes in Slack, not the portal (Alex 2026-12-09): "if the client puts it in Slack, requesting
// changes, Atlas submits the campaign as request changes with what he said, so it doesn't trigger an auto start."
// Human Marketing, Dec 8: Zack's copy notes came in Slack, the 48-business-hour clock approved the OLD copy and the
// engine built it. The 48-hour clock itself stays (Alex: clients are supposed to use the portal).
//
// What Atlas does, from the Slack watch (hq/slackWatch.ts), for one client message:
//   1. The client's campaigns still waiting on them: Workflow Stage Client Review / Changes Requested, or approved but
//      not in EmailBison yet (Approved / Spintax in Progress / Build Ready / Launch Ready and Campaign Status not
//      Uploaded / Active / Paused / Completed / Inactive). None → nothing to do (no model call).
//   2. The model decides: is this message the client asking to change one of those campaigns? Which one, which area
//      (Copy / Lead List / Entire Campaign) and what they asked, in their words. An approval, a question or a general
//      remark is not a change request.
//   3. Yes, and the campaign is clear (named, or the only one waiting) → exactly what the portal's "Request changes"
//      writes: a Campaign Feedback record (Request Changes, the area, their words, "From Slack: <who>, <date>"), and
//      Workflow Stage = Changes Requested. The n8n 48-hour flip only acts on Client Review, so the clock stops; a plan in
//      client review hands the notes to Scribe (campaignPlan client_review); a plan or hand-built campaign already
//      approved but not built goes back to review instead of building the old copy.
//   4. Atlas tells Alex in chat, always (also while Dulcy is mid-conversation with the client): what was recorded, or,
//      when the campaign is not clear, which ones it could be (nothing written).
// Never touches a campaign already in EmailBison. One message is handled once (slackWatch's claim). ATLAS_SLACK_CHANGES=off
// turns it off.
import { shortCampaign } from '../agents/ada.js';
import { z } from 'zod';
import type { HqAirtable } from './decisions.js';
import { CAMPAIGN_FIELDS } from '../campaign/campaignFields.js';
import { APPROVED_NOT_LIVE, SENDING_STATUS, WAITING_ON_CLIENT } from '../campaign/copyCard.js';
import { CFB, T } from './portalFields.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const F = { name: CAMPAIGN_FIELDS.Name, client: CAMPAIGN_FIELDS.Client, stage: CAMPAIGN_FIELDS['Workflow Stage'], status: CAMPAIGN_FIELDS['Campaign Status'] };
export const CHANGE_AREAS = ['Copy', 'Lead List', 'Entire Campaign'] as const;
export type ChangeArea = (typeof CHANGE_AREAS)[number];

export interface WaitingCampaign { rec: string; name: string; stage: string }
export interface ChangeIn { client: string; who: string; text: string; context: string; campaigns: string[] }
export interface ChangeOut { request: boolean; campaign: string; area: ChangeArea; notes: string }
export interface ChangeBrain { changes(x: ChangeIn): Promise<ChangeOut> }
export interface ChangeWriter {
  waiting(c: { wsRec: string; client: string }): Promise<WaitingCampaign[]>;
  record(c: WaitingCampaign, x: { area: ChangeArea; notes: string; context: string }): Promise<void>;
}

/** Waiting on the client (or approved but not built): what a Slack change request may send back. Pure. */
export function waitsOnClient(stage: string, status: string): boolean {
  if (SENDING_STATUS.includes(status)) return false;
  return WAITING_ON_CLIENT.includes(stage) || APPROVED_NOT_LIVE.includes(stage);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** The campaign the model named (exact or contained name), or the only one waiting. null = not clear. Pure. */
export function pickCampaign(list: WaitingCampaign[], named: string): WaitingCampaign | null {
  const n = norm(named);
  if (n) {
    const exact = list.filter((c) => norm(c.name) === n);
    if (exact.length === 1) return exact[0];
    const part = list.filter((c) => norm(c.name).includes(n) || n.includes(norm(c.name)));
    if (part.length === 1) return part[0];
  }
  return list.length === 1 ? list[0] : null;
}

/** The chat line to Alex. Pure. */
export function changeMessage(x: { client: string; who: string; picked: WaitingCampaign | null; list: WaitingCampaign[]; out: ChangeOut }): string {
  const asked = x.out.notes.split('\n').filter(Boolean).map((l) => `> ${l}`).join('\n');
  if (!x.picked) {
    return [`**${x.who}** (${x.client}) asked for changes in Slack, but I can't tell which campaign, so I changed nothing:`, asked,
      `Waiting on them:\n${x.list.map((c) => `- ${shortCampaign(c.name, 90)}`).join('\n')}`,
      'Tell me which one and I\'ll mark it Changes Requested (that stops the 48-hour auto-approve).'].join('\n\n');
  }
  const back = WAITING_ON_CLIENT.includes(x.picked.stage) ? '' : ` It was already ${x.picked.stage} but not in EmailBison, so it goes back to review instead of being built with the old copy.`;
  return [`**${x.who}** (${x.client}) asked for changes in Slack, so I marked **"${x.picked.name}"** as Changes Requested (${x.out.area}), the same as the portal's Request changes. The 48-hour auto-approve can't fire now.${back}`,
    asked, 'Next: the copy gets rewritten with their notes and goes back to them for approval.'].join('\n\n');
}

/** Airtable writes, exactly the portal's (portalWrites.reviewFields) plus the Workflow Stage the n8n timer reads. */
export function defaultChangeWriter(at: Pick<HqAirtable, 'list' | 'create' | 'update'>): ChangeWriter {
  return {
    async waiting(c) {
      const esc = c.client.replace(/'/g, "\\'");
      const rows = await at.list(CAMPAIGNS, `FIND('${esc}', ARRAYJOIN({Client}))`, [F.name, F.client, F.stage, F.status], 200);
      const v = (x: unknown) => String(Array.isArray(x) ? x[0] ?? '' : (x as any)?.name ?? x ?? '').trim();
      return rows.filter((r) => waitsOnClient(v(r.fields[F.stage]), v(r.fields[F.status]))).map((r) => ({ rec: r.id, name: v(r.fields[F.name]), stage: v(r.fields[F.stage]) })).filter((c) => c.name);
    },
    async record(c, x) {
      await at.create(T.campaignFeedback, { [CFB.lead]: c.rec, [CFB.campaigns]: [c.rec], [CFB.feedback]: 'Request Changes', [CFB.changes]: x.area, [CFB.reviewCopy]: x.notes.slice(0, 5000), [CFB.context]: x.context.slice(0, 5000) });
      await at.update(CAMPAIGNS, c.rec, { [F.stage]: 'Changes Requested' });
    },
  };
}

const Schema = z.object({
  request: z.boolean().describe('true only if the client asks to change a campaign that is waiting on them (wording, subject lines, offer, targeting, the list) before it goes out'),
  campaign: z.string().describe('The exact campaign name from the list it is about; empty if not clear'),
  area: z.enum(CHANGE_AREAS).describe('Copy = the emails; Lead List = who it goes to; Entire Campaign = both or the whole idea'),
  notes: z.string().describe('Every change they asked for, in their own words (quote them); nothing added'),
});
const SYSTEM = `You are Atlas, client success manager at Dulcy (a cold email agency). A client wrote in their shared Slack channel. Some of their campaigns are waiting for their approval. Decide if this message asks Dulcy to CHANGE one of those campaigns before it goes out (edits to the email copy, subject lines, offer, targeting or the lead list). An approval ("looks good", "approved"), a question, a status check, or a remark about something already sending is NOT a change request. When in doubt, request=false.`;
export function defaultChangeBrain(cfg: { anthropicApiKey?: string; lightModel: string; anthropicBaseUrl?: string }): ChangeBrain | null {
  if (!cfg.anthropicApiKey) return null;
  return {
    async changes(x) {
      const { createClaude } = await import('../providers/claude.js');
      const c = createClaude({ tag: { agent: 'Atlas', job: 'Slack change request' }, apiKey: cfg.anthropicApiKey!, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
      const r = await c.structured(Schema, [SYSTEM], '', `Client: ${x.client}\n\nCAMPAIGNS WAITING FOR THEIR APPROVAL:\n${x.campaigns.map((n) => `- ${n}`).join('\n')}\n\nRECENT MESSAGES (oldest first):\n${x.context || '(none)'}\n\nTHE NEW MESSAGE from ${x.who}:\n${x.text}`, 'low');
      return { request: !!r.request, campaign: String(r.campaign ?? ''), area: r.area, notes: String(r.notes ?? '').trim() };
    },
  };
}

/** One client message: record a change request when it is one. Returns the chat text for Alex, or null (nothing to say). */
export async function slackChangeRequest(w: ChangeWriter, brain: ChangeBrain, x: { wsRec: string; client: string; who: string; text: string; context: string; when: Date }): Promise<{ message: string; recorded: string | null } | null> {
  const list = await w.waiting({ wsRec: x.wsRec, client: x.client });
  if (!list.length) return null;
  const out = await brain.changes({ client: x.client, who: x.who, text: x.text, context: x.context, campaigns: list.map((c) => c.name) });
  if (!out.request) return null;
  if (!out.notes) out.notes = x.text.trim();
  const picked = pickCampaign(list, out.campaign);
  if (picked) await w.record(picked, { area: out.area, notes: out.notes, context: `From Slack: ${x.who}, ${x.when.toISOString().slice(0, 16).replace('T', ' ')} UTC. Recorded by Atlas (the client asked in Slack, not the portal).\n\nTheir message:\n${x.text}` });
  return { message: changeMessage({ client: x.client, who: x.who, picked, list, out }), recorded: picked?.name ?? null };
}
