// One campaign's hold on its sender inboxes, the Airtable Campaign Center's way. Shared by the HQ sender box
// (hq/sendingAccounts.ts) and Atlas's inbox pick (agents/campaignPlan.ts freeInboxes), so both say the same thing.

/** Airtable: a live campaign at 60%+ sent is "Releasing Soon". */
export const RELEASE_AT = 0.6;
/** 97%+ sent = completed (Alex 2026-12-10: EmailBison leaves campaigns "active" at 97-99.99% when a last follow-up never goes out; they count as done everywhere). */
export const DONE_AT = 0.97;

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
  const finished = progress >= DONE_AT || ['complete', 'completed', 'inactive', 'finished', 'ended'].includes(status);
  const operational = !finished && (['active', 'live', 'running', 'paused'].includes(status) || ['live', 'running', 'paused'].includes(stage));
  const queued = !finished && !operational && (['uploaded', 'scheduled'].includes(status) || ['launch ready', 'build ready', 'uploaded', 'scheduled', 'queued', 'waiting for senders'].includes(stage));
  return { finished, sending: operational && progress < RELEASE_AT, releasing: operational && progress >= RELEASE_AT, queued };
}

/**
 * Global Media Group / Scroll Stop sender per vertical (client file: Sports = Dan, Apps = Jack, Tech = Hugh, Beauty = May,
 * Home / Fashion = Harriet; "it's been the same for every campaign", Alex 2026-12-09). Each sender has 20 inboxes
 * (dan@ and dan.parker@ forms). '' = not a GMG campaign, or no vertical in the name: the normal pool. Pure.
 */
export function gmgSender(campaignName: string, client = ''): string {
  if (!/global\s*media/i.test(client) && !/^\s*\[\s*global\s*media/i.test(campaignName)) return '';
  const n = campaignName.replace(/^\s*\[[^\]]*\]\s*/, '').toLowerCase();
  if (/sport|athletic/.test(n)) return 'dan';
  if (/\bapps?\b|gam(e|es|ing)\b/.test(n)) return 'jack';
  if (/beauty|wellness|personal care/.test(n)) return 'may';
  if (/tech|electronic/.test(n)) return 'hugh';
  if (/home|lifestyle|fashion/.test(n)) return 'harriet';
  return '';
}
/** The sender person of an inbox address: "dan.parker@x" and "dan@x" = "dan". Pure. */
export const senderOfEmail = (email: string): string => email.trim().toLowerCase().split('@')[0].split(/[._-]/)[0];

/** A Global Media Group campaign's inboxes that are NOT its vertical's sender (Alex 2026-12-09: "make sure this mistake
 *  doesn't happen again"). [] = fine, or not a GMG campaign / no vertical in the name. Pure. */
export function wrongGmgSenders(campaignName: string, emails: string[], client = ''): string[] {
  const want = gmgSender(campaignName, client);
  return want ? emails.filter((e) => e && senderOfEmail(e) !== want) : [];
}
export const GMG_SENDER_LABEL: Record<string, string> = { dan: 'Dan (Sports)', jack: 'Jack (Apps)', hugh: 'Hugh (Tech)', may: 'May (Beauty)', harriet: 'Harriet (Home)' };
