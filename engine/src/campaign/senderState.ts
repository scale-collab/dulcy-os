// One campaign's hold on its sender inboxes, the Airtable Campaign Center's way. Shared by the HQ sender box
// (hq/sendingAccounts.ts) and Atlas's inbox pick (agents/campaignPlan.ts freeInboxes), so both say the same thing.

/** Airtable: a live campaign at 60%+ sent is "Releasing Soon". */
export const RELEASE_AT = 0.6;

const PART = /\s+-\s+(Direct|Generic) Emails\s*$/i;
/** A split parent: a main record whose " - Direct Emails" / " - Generic Emails" part exists. Its inboxes belong to its parts. Pure. */
export function splitParents(campaigns: { id: string; name: string }[]): Set<string> {
  const parts = new Set(campaigns.filter((c) => PART.test(c.name)).map((c) => c.name.replace(PART, '').trim().toLowerCase()));
  return new Set(campaigns.filter((c) => !PART.test(c.name) && parts.has(c.name.trim().toLowerCase())).map((c) => c.id));
}

/** One campaign as the Airtable screen reads it for its senders. Pure. */
export function campaignSenderState(c: { status: string; stage?: string; progress?: number }): { finished: boolean; sending: boolean; releasing: boolean; queued: boolean } {
  const status = c.status.trim().toLowerCase(); const stage = (c.stage ?? '').trim().toLowerCase();
  const p = c.progress ?? 0; const progress = p > 1 ? p / 100 : p;
  const finished = progress >= 1 || ['complete', 'completed', 'inactive', 'finished', 'ended'].includes(status);
  const operational = !finished && (['active', 'live', 'running', 'paused'].includes(status) || ['live', 'running', 'paused'].includes(stage));
  const queued = !finished && !operational && (['uploaded', 'scheduled'].includes(status) || ['launch ready', 'build ready', 'uploaded', 'scheduled', 'queued', 'waiting for senders'].includes(stage));
  return { finished, sending: operational && progress < RELEASE_AT, releasing: operational && progress >= RELEASE_AT, queued };
}
