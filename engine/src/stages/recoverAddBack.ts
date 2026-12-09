// Recovered inboxes go back to work (Alex 2026-12-09: "atlas should add it back if they're good after it's done resting").
// A rest only sets the daily limit to 0, so an inbox that rested while on a campaign is still on it and sends again when
// its limit comes back. An inbox that recovers on NO sending campaign (its campaign was set up while it rested, or ended)
// is added to its client's sending campaign: for Global Media Group the one on its vertical's sender (gmgSender), else the
// sending campaign with the fewest inboxes. Sending = live and under 60% sent (campaign/senderState.ts). One Email Accounts
// update and one Update Senders press per campaign (the engine pauses, changes and resumes a live campaign).
import type { AirtableClient } from '../providers/airtable.js';
import { campaignSenderState, splitParents } from '../campaign/senderState.js';
import { gmgSender, senderOfEmail } from '../agents/campaignPlan.js';

const CAMPAIGNS = 'tblAVAA6uBPaMj28P';
const C = {
  name: 'fldSsb4QjS9UyvKhj', status: 'fldZABZwE9SmnwMv3', stage: 'fldOVJmlGWxW1dveo', progress: 'fldGM1f8fNNu6ODo2', client: 'fldl5bZ644djPsBmN',
  accounts: 'fldi906rwZ9YOpU64', runsOnEngine: 'flds0oKDXF1XgQUeI', engineAction: 'fldsvWSdSkH8y16wW',
} as const;

export interface Recovered { accountId: string; email: string; clientIds: string[]; campaignIds: string[] }
export interface LiveCampaign { id: string; name: string; clientIds: string[]; accountIds: string[]; status: string; stage: string; progress: number }

/** Where each recovered inbox goes: campaign id → inbox ids to add. Pure. */
export function planAddBack(recovered: Recovered[], campaigns: LiveCampaign[], clientName: (clientId: string) => string = () => ''): Map<string, string[]> {
  const parents = splitParents(campaigns);
  const sending = campaigns.filter((c) => !parents.has(c.id) && campaignSenderState(c).sending);
  const size = new Map(sending.map((c) => [c.id, c.accountIds.length]));
  const adds = new Map<string, string[]>();
  for (const r of recovered) {
    const mine = sending.filter((c) => c.clientIds.some((id) => r.clientIds.includes(id)));
    if (mine.some((c) => c.accountIds.includes(r.accountId) || r.campaignIds.includes(c.id))) continue; // still on one: its limit is back
    const who = senderOfEmail(r.email);
    const gmg = mine.filter((c) => gmgSender(c.name, clientName(c.clientIds[0] ?? '')));
    const fits = gmg.length ? gmg.filter((c) => gmgSender(c.name, clientName(c.clientIds[0] ?? '')) === who) : mine;
    if (!fits.length) continue; // nothing sending for it: it waits as Available for the next campaign
    const pick = [...fits].sort((a, b) => (size.get(a.id) ?? 0) - (size.get(b.id) ?? 0) || a.name.localeCompare(b.name))[0];
    adds.set(pick.id, [...(adds.get(pick.id) ?? []), r.accountId]);
    size.set(pick.id, (size.get(pick.id) ?? 0) + 1);
  }
  return adds;
}

const val = (x: unknown): string => (x && typeof x === 'object' && 'name' in (x as object) ? String((x as { name: unknown }).name) : x == null ? '' : String(x));
const ids = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (typeof v === 'string' ? v : String((v as { id?: string })?.id ?? ''))).filter(Boolean) : []);

/** Adds recovered inboxes back to a sending campaign and presses Update Senders. Returns one line per campaign. */
export async function addBackRecovered(at: Pick<AirtableClient, 'list' | 'update'>, recovered: Recovered[], dryRun = false): Promise<string[]> {
  if (!recovered.length) return [];
  const rows = await at.list(CAMPAIGNS, `{Campaign Status}='Active'`, Object.values(C), 1000);
  const camps: LiveCampaign[] = rows.map((r) => ({
    id: r.id, name: val(r.fields[C.name]), clientIds: ids(r.fields[C.client]), accountIds: ids(r.fields[C.accounts]),
    status: val(r.fields[C.status]), stage: val(r.fields[C.stage]), progress: Number(val(r.fields[C.progress])) || 0,
  }));
  const adds = planAddBack(recovered, camps);
  const out: string[] = [];
  for (const [id, add] of adds) {
    const c = camps.find((x) => x.id === id)!;
    if (!dryRun) await at.update(CAMPAIGNS, id, { [C.accounts]: [...new Set([...c.accountIds, ...add])], [C.runsOnEngine]: true, [C.engineAction]: 'Update Senders' });
    const emails = add.map((a) => recovered.find((r) => r.accountId === a)?.email ?? a);
    out.push(`${c.name}: ${dryRun ? 'would add' : 'added back'} ${emails.join(', ')}`);
  }
  return out;
}
