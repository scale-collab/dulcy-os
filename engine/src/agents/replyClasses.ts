// Alex's five reply classifications (Alex 2026-12-01: "go to Airtable, Dulcy Reply Agent, reply controls: interested
// replies, meeting requests, follow-up, soft no, delegated. Those are the 5 classifications. I told you to make it
// just like that."). The names and the reply types in each are copied from the Airtable Inbox Manager → Dulcy Reply
// Agent custom element (DEFAULT_GROUPS, read 2026-12-01), so HQ's Inbox tags, the HQ replier page and the Routing
// Settings JSON groups all use the same five. "Never reply" (Unsubscribe, Hostile) is Airtable's sixth, locked group:
// it is not a classification a person picks, it always stops.
export interface ReplyClass { name: string; intents: string[] }
export const REPLY_CLASSES: readonly ReplyClass[] = [
  { name: 'Interested replies', intents: ['Interested', 'Info Request', 'Cost Objection', 'Process Objection'] },
  { name: 'Meeting requests', intents: ['Meeting Request'] },
  { name: 'Follow-up later', intents: ['Out of Office', 'Check Back Later'] },
  { name: 'Soft no', intents: ['Not Interested', 'Wrong Person'] },
  { name: 'Delegated', intents: ['Referred'] },
];
export const NEVER_REPLY: ReplyClass = { name: 'Never reply', intents: ['Unsubscribe', 'Hostile'] };
export const CLASS_NAMES = REPLY_CLASSES.map((c) => c.name);

/** Other spellings the engine and Airtable use for the same reply type. */
const ALIAS: Record<string, string> = {
  'information request': 'Info Request', 'info request': 'Info Request', 'wants to learn more': 'Interested', 'positive reply': 'Interested', positive: 'Interested',
  'meeting requested': 'Meeting Request', 'meeting booked': 'Meeting Request', 'out of office': 'Out of Office', ooo: 'Out of Office',
  'follow up later': 'Check Back Later', 'check back later': 'Check Back Later', referral: 'Referred', 'not interested': 'Not Interested', 'wrong person': 'Wrong Person',
};

/** The classification of a reply type ('' = none of the five: unsubscribe, automatic reply, unknown). Pure. */
export function classOf(intent: string): string {
  const t = String(intent ?? '').trim();
  const k = ALIAS[t.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')] ?? t;
  return REPLY_CLASSES.find((c) => c.intents.includes(k))?.name ?? '';
}
