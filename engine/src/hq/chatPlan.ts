// Start a campaign plan from chat (Alex, 2026-11-30): "Why can't you help me make campaigns?" Ada and Atlas (Alex's own
// chats only) get start_plan(client, brief): exactly what HQ's "New campaign" does (createPlan: the same campaign_plans
// row, the same ATLAS_CAMPAIGNS gate, the same brief limit, the same audit, actor "Alex via chat (<agent>)"). Only when
// Alex asked for it in that chat; the plan then goes through its normal approval cards (Alex approves plan, list, copy).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { BRIEF_MAX, createPlan } from './centerActions.js';
import { cachedCampaigns, clientIndex } from './campaigns.js';

export const PLAN_AGENTS = ['Ada', 'Atlas'];

export const START_PLAN_TOOL = {
  name: 'start_plan',
  description: `Start a new campaign plan for a client, exactly like HQ's "New campaign" button: Atlas plans it from the brief, then the normal approval cards come to Alex (plan + first 100, list, copy). ONLY when Alex asked in this chat to start / make a campaign. Never on your own initiative. Brief: one or a few lines in Alex's words (max ${BRIEF_MAX.toLocaleString('en-US')} characters).`,
  input_schema: { type: 'object', properties: { client: { type: 'string', description: 'The client name (or part of it)' }, brief: { type: 'string', description: 'What the campaign should be about, in Alex\'s words' } }, required: ['client', 'brief'], additionalProperties: false },
};

export function planGuide(): string {
  return ['Starting campaigns (start_plan):',
    '- Start a campaign plan ONLY when Alex asks you to in this chat ("make a campaign for X about Y", "start 3 campaigns for X"). Never on your own initiative, never because a number looks low.',
    '- A client can have several plans in progress at once (up to the server limit); for several campaigns call start_plan once per campaign, each with its own brief.',
    '- If the client or what the campaign is about is unclear, ask first. Then confirm back in one line per plan: the client, the one-line brief, and the plan number.',
    '- Starting a plan sends, launches and spends nothing by itself beyond Atlas\'s planning; Alex still approves the plan, the list and the copy on their cards.',
  ].join('\n');
}

const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The active client a name points at: one, several (ask which), or none. */
export async function findClient(at: HqAirtable, db: Db, name: string): Promise<{ key: string; name: string }[]> {
  const src = await cachedCampaigns(at, db, true);
  const idx = clientIndex(src.ws);
  const all = new Map<string, string>();
  for (const ref of idx.values()) if (ref.active) all.set(ref.key, ref.name);
  const want = norm(name);
  if (!want) return [];
  const exact = [...all].filter(([, n]) => norm(n) === want);
  const pick = exact.length ? exact : [...all].filter(([, n]) => norm(n).includes(want) || want.includes(norm(n)));
  return pick.map(([key, n]) => ({ key, name: n }));
}

/** The start_plan tool. Throws (shown to the agent as an error) when it may not run. */
export async function runStartPlan(x: { db: Db; cfg: Config; at?: HqAirtable; owner: boolean; asked: boolean; agent: string }, input: any): Promise<{ source: string; data: unknown; note: string }> {
  if (!x.owner || x.asked || !PLAN_AGENTS.includes(x.agent)) throw new Error('start_plan is for Ada and Atlas in Alex\'s own chat only');
  if (!x.at) throw new Error('Airtable is not connected on this server (AIRTABLE_API_KEY)');
  const brief = String(input?.brief ?? '').trim();
  if (brief.length < 3) throw new Error('write a one-line brief: what should this campaign be about?');
  const found = await findClient(x.at, x.db, String(input?.client ?? ''));
  if (!found.length) throw new Error(`no active client called "${String(input?.client ?? '').slice(0, 60)}": ask Alex which client`);
  if (found.length > 1) return { source: 'HQ clients', data: { started: false, ask_alex: 'Two or more active clients match. Nothing was started: ask Alex which one.', candidates: found.map((c) => c.name) }, note: `${found.length} clients match: asked which one` };
  const c = found[0];
  const r = await createPlan(x.at, x.db, x.cfg, { client: c.key, brief, confirm: true, note: `Started from HQ chat by ${x.agent}` }, `Alex via chat (${x.agent})`);
  const body = r.body as { error?: string; planId?: number; message?: string; dryRun?: boolean };
  if (r.status !== 200) throw new Error(body.error ?? 'not started');
  return {
    source: 'HQ campaign plans',
    data: { started: true, plan: `plan #${body.planId}`, client: c.name, brief, link: `#/campaigns/all/${c.key}`, message: body.message, dry_run: !!body.dryRun, next: 'Atlas plans it; the plan + first-100 sample comes to Alex as a card. Confirm the client and the one-line brief back to Alex.' },
    note: `plan #${body.planId} started for ${c.name}`,
  };
}
