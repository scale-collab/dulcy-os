// Start a campaign plan from chat (Alex, 2026-11-30): "Why can't you help me make campaigns?" Ada and Atlas (Alex's own
// chats only) get start_plan(client, brief): exactly what HQ's "New campaign" does (createPlan: the same campaign_plans
// row, the same ATLAS_CAMPAIGNS gate, the same brief limit, the same audit, actor "Alex via chat (<agent>)"). Only when
// Alex asked for it in that chat; the plan then goes through its normal approval cards (Alex approves plan, list, copy).
//
// start_list (Alex, 2026-12-02: "build the list only one, emails only"): the same agents and guards. It starts NOTHING by
// itself: anything an agent starts from chat goes through a Decision card Alex approves (shown in the chat and on the
// Decisions screen). The card's Action "Start List Only" runs campaign.list_only_start on ✅, which makes the list-only
// plan (centerActions.ts startListOnly): Atlas plans the audience, Scout pulls up to the cap, contacts, MillionVerifier,
// and it stops (list_ready). No campaign, nothing sent. Only Alex's own ✅ approves it (never auto-approve).
// Phone numbers (Alex 2026-12-02: "phone numbers as well with the email"): the card can ask for mobile numbers (LeadMagic
// Mobile Finder), business numbers (DiscoGen, the company's main line from its own website), both, or none. They run
// after Verify on the same ✅: prepaid credits, no second card (Alex 2026-12-02).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import type { HqAirtable } from './decisions.js';
import { BRIEF_MAX, createPlan, planBrief, startListOnly } from './centerActions.js';
import { cachedCampaigns, clientIndex } from './campaigns.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { LIST_ONLY_MAX, listCap } from '../agents/campaignPlan.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { chatHandoff, linkCard } from './cardChat.js';
import { LIST_LEADS_DEFAULT, LIST_LEADS_MAX, leadsGoal, listSize, type ListSize } from './listSize.js';
import { BUSINESS_WORDS, MOBILE_WORDS, PHONES_KINDS, phonesKind, wantsBusiness, wantsMobile, type PhonesKind } from '../leadlist/phones.js';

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
export async function findClient(at: HqAirtable, db: Db, name: string): Promise<{ key: string; name: string; recs: string[] }[]> {
  const src = await cachedCampaigns(at, db, true);
  const idx = clientIndex(src.ws);
  const all = new Map<string, string>();
  const recs = new Map<string, string[]>();
  for (const [id, ref] of idx) { if (ref.active) all.set(ref.key, ref.name); recs.set(ref.key, [...(recs.get(ref.key) ?? []), id]); }
  const want = norm(name);
  if (!want) return [];
  const exact = [...all].filter(([, n]) => norm(n) === want);
  const pick = exact.length ? exact : [...all].filter(([, n]) => norm(n).includes(want) || want.includes(norm(n)));
  return pick.map(([key, n]) => ({ key, name: n, recs: recs.get(key) ?? [] }));
}

/** The start_plan tool. Throws (shown to the agent as an error) when it may not run. */
export async function runStartPlan(x: { db: Db; cfg: Config; at?: HqAirtable; owner: boolean; asked: boolean; agent: string }, input: any): Promise<{ source: string; data: unknown; note: string }> {
  if (!x.owner || x.asked || !PLAN_AGENTS.includes(x.agent)) throw new Error('start_plan is for Ada and Atlas in Alex\'s own chat only');
  if (!x.at) throw new Error('The database is not connected on this server (no API key)');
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
    note: `new campaign started for ${c.name}`,
  };
}

// ---------- start_list: a list-only lead list, through a Decision card (Alex, 2026-12-02) ----------
/** The Decisions Action of a list-only card (made by name with typecast, like the other new actions). */
export const START_LIST_ACTION = 'Start List Only';
/** The client a prospect's or free list goes under (Alex 2026-12-02: "a lead list for somebody who's not our client, or a
 *  free lead list, always goes under the Dulcy Free Campaigns workspace, not Dulcy"). */
export const PROSPECT_CLIENT = 'Dulcy Free Campaigns';
/** A list for someone else filed under Dulcy's own workspace moves to Dulcy Free Campaigns: only a "[Dulcy] …" list is Dulcy's own. Pure. */
export const prospectUnderDulcy = (clientName: string, listName: string) => clientName.trim().toLowerCase() === 'dulcy' && !/^\s*\[\s*dulcy\s*\]/i.test(listName);

export const START_LIST_TOOL = {
  name: 'start_list',
  description: `Ask Alex to approve a LIST-ONLY lead list (no campaign): Scout pulls the companies, finds the owner / decision maker, verifies the work emails with MillionVerifier, and stops; with phones set it then adds phone numbers. No copy, no campaign, nothing sent. It does NOT start anything: it puts a Decision card in this chat (and on Decisions) and only Alex's Approve starts it. ONLY when Alex asked in this chat for a list only. For a prospect (not a client) the client is "${PROSPECT_CLIENT}". leads = the FINAL VERIFIED leads wanted (Alex 2026-12-02: "100 leads" means 100 verified emails, not 100 companies; default ${LIST_LEADS_DEFAULT}); the engine works out the companies from real yield (at most ${LIST_ONLY_MAX.toLocaleString('en-US')} companies per list).`,
  input_schema: { type: 'object', properties: {
    client: { type: 'string', description: `The client name (or part of it). A prospect's list: "${PROSPECT_CLIENT}"` },
    name: { type: 'string', description: 'The list name in the campaign naming format (Alex 2026-12-02): "[CLIENT] ICP, FILTERS - SOURCE". For a prospect, the prospect\'s company goes in the brackets. E.g. "[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike"' },
    brief: { type: 'string', description: 'Who / what in Alex\'s words: industry, size or revenue, location, titles, who it is for' },
    leads: { type: 'integer', description: `Final verified leads wanted (default ${LIST_LEADS_DEFAULT}). Not companies: the engine back-engineers the companies.` },
    phones: { type: 'string', enum: PHONES_KINDS, description: 'Phone numbers after the emails (prepaid credits, no extra card). "mobile" = mobile numbers (LeadMagic Mobile Finder: each person\'s own mobile); set it when Alex asks for phone numbers, phones, mobiles or cell numbers without saying which kind. "business" = business numbers (the company\'s main / office line from its own website, DiscoGen). "both" = both. "none" (default) = emails only.' },
  }, required: ['name', 'brief'], additionalProperties: false },
};

/** "[CLIENT] ICP, FILTERS - SOURCE" (Alex 2026-12-02: list-only names use the campaign format, without the angle). */
export const LIST_NAME_RE = /^\[[^\]]{1,60}\]\s+\S.*\s-\s\S/;
/** A list name with its source: " - DiscoLike" is added when the name has no " - SOURCE" part (list-only pulls are DiscoLike). Pure. */
export function listName(raw: string): string {
  const n = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return /^\[[^\]]+\]/.test(n) && !/\s-\s\S/.test(n) ? `${n} - DiscoLike` : n;
}

export function listGuide(): string {
  return ['Lead lists only (start_list):',
    '- When Alex asks for a list only ("pull 100 plumbing leads … list only, no campaign"), call start_list ONCE with the client, the list name, the brief in his words and the number of leads. Never on your own initiative.',
    '- Sizes are in FINAL VERIFIED leads (Alex 2026-12-02): "100 leads" / "a list of 1,000" = that many verified emails. Pass that number as leads; the engine works out the companies (about 100 companies → 20-25 verified leads unless the history says otherwise) and the card says it ("Goal: 100 verified leads ≈ 546 companies").',
    '- List name = the campaign naming format without the angle (Alex 2026-12-02): "[CLIENT] ICP, FILTERS - SOURCE", e.g. "[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike". For a prospect, the prospect\'s company goes in the brackets.',
    `- A list for a prospect (not a client) or a free list goes under the client "${PROSPECT_CLIENT}", never "Dulcy" (only Dulcy's own "[Dulcy] …" lists go under Dulcy); the prospect's company goes in the list name's brackets and in the brief. One list pulls at most ${LIST_ONLY_MAX.toLocaleString('en-US')} companies; when the goal needs more, the card says it is capped and how many leads to expect.`,
    '- Phone numbers (Alex 2026-12-02): when Alex wants phone numbers with the emails, set phones: "mobile" (each person\'s mobile, LeadMagic Mobile Finder; the default for "phone numbers" / "mobiles" / "cell"), "business" (the company\'s main line from its own website, DiscoGen) or "both". They run right after the emails on the same Approve (prepaid credits, no second card); call them mobile numbers and business numbers.',
    '- start_list starts NOTHING: it shows a Decision card under your answer. Tell Alex in one line what the card does (the goal in verified leads and the companies, emails only or + mobile / business numbers, no campaign, nothing sent) and that it starts when he taps Approve; Ada messages him when the list is ready.',
  ].join('\n');
}

const clip = (x: unknown, n: number) => { const t = String(x ?? '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };

/** The fields of a "Start List Only" card (pure): the goal in verified leads and the companies it takes. */
/** "Changed: …" and "Can't do: …" (a revised card's first lines in Issue; Alex 2026-12-02: say what changed). Pure. */
export function revisedLines(r?: { changed?: string; cant?: string }): string[] {
  if (!r) return [];
  const one = (t: unknown, n: number) => clip(String(t ?? '').replace(/^\s*(changed|can'?t do( yet)?)\s*:\s*/i, ''), n);
  const changed = one(r.changed, 300), cant = one(r.cant, 300);
  return [changed ? `Changed: ${changed}` : '', cant ? `Can't do: ${cant}` : ''].filter(Boolean);
}

/** The fields of a "Start List Only" card (pure): the goal in verified leads, the companies it takes, the phone numbers. */
export function listCardFields(x: { agent: string; clientName: string; name: string; brief: string; size: ListSize; phones?: PhonesKind; perMobile?: number; revises?: { rec: string; notes: string; changed?: string; cant?: string } }): Record<string, unknown> {
  const { size } = x; const n = (v: number) => v.toLocaleString('en-US');
  const phones = x.phones ?? 'none';
  const goal = n(size.capped ? size.expected : size.leads);
  const steps = [wantsBusiness(phones) ? ` → ${BUSINESS_WORDS}` : '', wantsMobile(phones) ? ` → ${MOBILE_WORDS}` : ''].join('');
  const uses = [`DiscoLike companies + contacts and MillionVerifier for up to ${n(size.companies)} companies`,
    wantsBusiness(phones) ? 'DiscoGen (one website read per company, for the business number)' : '',
    wantsMobile(phones) ? `LeadMagic Mobile Finder (~${x.perMobile ?? 5} credits per mobile found; nothing when none is found; never paid twice)` : '',
    'one AI call for Atlas\'s list plan'].filter(Boolean);
  const kinds = [wantsBusiness(phones) ? 'business (the company\'s main line from its own website, column "Business Phone"; empty when the site has none)' : '',
    wantsMobile(phones) ? 'mobile (each person\'s own mobile, columns "Phone" + "Phone Verified")' : ''].filter(Boolean);
  const phoneLine = phones === 'none' ? 'Phone numbers: none (emails only).' : `Phone numbers: ${kinds.join(' + ')}, in the same sheet, right after the emails. No second card.`;
  return {
    [DF.title]: `Start list only: ${clip(x.name, 120)}`, [DF.agent]: x.agent, [DF.status]: 'New', [DF.client]: x.clientName,
    [DF.issue]: [...revisedLines(x.revises), clip(x.brief, 400)].join('\n'),
    [DF.checked]: [`Client: ${x.clientName}.`, size.goal, x.revises ? `Revised with your notes: ${clip(x.revises.notes, 300)}` : `Asked by Alex in ${x.agent}'s chat.`].join('\n'),
    [DF.fix]: phones === 'none'
      ? `On ✅: Scout pulls up to ${n(size.companies)} companies → owner / decision maker → MillionVerifier (goal: ${goal} verified leads). Emails only, no campaign, nothing sent.`
      : `On ✅: Scout pulls up to ${n(size.companies)} companies → owner / decision maker → MillionVerifier${steps} (goal: ${goal} verified leads). No campaign, nothing sent.`,
    [DF.details]: [`List: ${x.name}`, `Client: ${x.clientName}`, size.goal, `Companies: up to ${n(size.companies)}`, `Brief: ${x.brief}`, phoneLine,
      `Uses (prepaid): ${uses.join(', ')}. No copy, no EmailBison, nothing billed.`,
      x.revises ? `Revises: ${x.revises.rec}` : ''].filter(Boolean).join('\n'),
    [DF.action]: START_LIST_ACTION,
  };
}

/** Make one "Start List Only" card (start_list and its Request changes reviser share it). Starts nothing. */
export async function createListCard(x: { db: Db; cfg: Config; at: HqAirtable; agent: string; client: { key: string; name: string; recs: string[] }; name: string; brief: string; leads: number; phones?: PhonesKind; threadId?: number | null; revises?: { rec: string; notes: string; changed?: string; cant?: string } }): Promise<{ rec: string; size: ListSize }> {
  x = { ...x, name: listName(x.name) };
  // Any list that is not a client's goes under Dulcy Free Campaigns, whoever makes the card (audit 2026-12-02: only start_list did it).
  if (prospectUnderDulcy(x.client.name, x.name)) {
    const free = await findClient(x.at, x.db, PROSPECT_CLIENT);
    if (free.length === 1) x = { ...x, client: free[0] };
  }
  const size = await listSize(x.db, x.cfg, { wsRecs: x.client.recs, client: x.client.name, text: `${x.name} ${x.brief}`, leads: x.leads });
  const rec = await x.at.create(DECISIONS, {
    ...listCardFields({ agent: x.agent, clientName: x.client.name, name: x.name, brief: x.brief, size, phones: x.phones ?? 'none', perMobile: x.cfg.leadMagicMobileCredits, revises: x.revises }),
    [DF.actionInput]: JSON.stringify({ client: x.client.key, clientName: x.client.name, name: x.name, brief: x.brief, leads: x.leads, companies: size.companies, goal: size.goal, phones: x.phones ?? 'none', ...(x.threadId ? { threadId: x.threadId } : {}) }),
  });
  return { rec, size };
}

/** The start_list tool: a "Start List Only" Decision card for Alex (starts nothing). Throws (shown to the agent) when it may not run. */
export async function runStartList(x: { db: Db; cfg: Config; at?: HqAirtable; owner: boolean; asked: boolean; agent: string; threadId: number; by?: string }, input: any): Promise<{ source: string; data: unknown; note: string; card?: string }> {
  if (!x.owner || x.asked || !PLAN_AGENTS.includes(x.agent)) throw new Error('start_list is for Ada and Atlas in Alex\'s own chat only');
  if (!x.at) throw new Error('The database is not connected on this server (no API key)');
  const leads = leadsGoal(input?.leads);
  if (leads === null) throw new Error(`leads is the number of final verified leads wanted (1 to ${LIST_LEADS_MAX.toLocaleString('en-US')}): no card was made`);
  const name = listName(String(input?.name ?? ''));
  if (name.length < 2 || name.length > 200) throw new Error('give the list a name (2 to 200 characters)');
  if (!LIST_NAME_RE.test(name)) throw new Error('name the list in the campaign format: "[CLIENT] ICP, FILTERS - SOURCE", e.g. "[XLR8] US Plumbers, $600k-$3M Rev - DiscoLike" (a prospect\'s company in the brackets). No card was made');
  const brief = planBrief(input?.brief);
  if (brief === null) throw new Error(`keep the brief under ${BRIEF_MAX.toLocaleString('en-US')} characters`);
  if (brief.length < 3) throw new Error('write the brief: who / what to pull, in Alex\'s words');
  if (!x.cfg.atlasCampaignsOn) throw new Error('Atlas campaign planning is off on the server (ATLAS_CAMPAIGNS=on is needed): no card was made');
  const want = String(input?.client ?? '').trim() || PROSPECT_CLIENT;
  const found = await findClient(x.at, x.db, want);
  if (!found.length) throw new Error(`no active client called "${want.slice(0, 60)}": ask Alex which client (a prospect's list goes under "${PROSPECT_CLIENT}")`);
  if (found.length > 1) return { source: 'HQ clients', data: { asked: false, ask_alex: 'Two or more active clients match. No card was made: ask Alex which one.', candidates: found.map((c) => c.name) }, note: `${found.length} clients match: asked which one` };
  let c = found[0];
  if (prospectUnderDulcy(c.name, name)) {
    const free = await findClient(x.at, x.db, PROSPECT_CLIENT);
    if (free.length !== 1) throw new Error(`a list for someone else goes under "${PROSPECT_CLIENT}", and that client was not found as one active client: ask Alex. No card was made`);
    c = free[0];
  }
  const phones = phonesKind(input?.phones);
  const { rec, size } = await createListCard({ db: x.db, cfg: x.cfg, at: x.at, agent: x.agent, client: c, name, brief, leads, phones, threadId: x.threadId });
  const kinds = [wantsBusiness(phones) ? 'business numbers' : '', wantsMobile(phones) ? 'mobile numbers' : ''].filter(Boolean).join(' + ');
  await linkCard(x.db, { rec, threadId: x.threadId, agent: x.agent, by: x.by ?? 'Alex' }).catch(() => undefined);
  const co = size.companies.toLocaleString('en-US');
  return {
    source: 'Decisions',
    data: { asked: true, started: false, card: rec, client: c.name, name, leads, companies: size.companies, capped: size.capped, goal: size.goal, phones,
      tell_alex: `One line: the card for "${name}" (${c.name}; ${size.goal.replace(/^Goal: /, '')} ${kinds ? `Emails + ${kinds} right after (prepaid, no second card)` : 'Emails only'}, no campaign, nothing sent) is under this answer; it starts when Alex taps Approve, and Ada messages him when the list is ready.` },
    note: `card: list only "${clip(name, 60)}" (${c.name}, ${leads.toLocaleString('en-US')} verified leads ≈ ${co} companies${size.capped ? ', capped' : ''}${kinds ? `, + ${kinds}` : ''})`,
    card: rec,
  };
}

/**
 * campaign.list_only_start: Alex approved a "Start List Only" card. Makes the list-only plan (one per card) and starts
 * Atlas's planning at once. The "Agreed in chat" line, when there is one, rides along in the brief.
 */
export const listOnlyStartStage: Stage = async (ctx) => {
  // A card from before 2026-12-02 has only companies; a newer one has leads (the goal) and the companies worked out for it.
  const cfg = ctx.cfg; const i = (ctx.job.input ?? {}) as { client?: string; name?: string; brief?: string; companies?: number; leads?: number; goal?: string; phones?: unknown };
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const card = /^rec[A-Za-z0-9]{14}$/.test(ctx.job.record_id) ? ctx.job.record_id : '';
  const cap = listCap(i.companies);
  if (cap === null) throw new PermanentError(`a list-only pull is 1 to ${LIST_ONLY_MAX.toLocaleString('en-US')} companies: nothing was started`);
  const agreed = card ? await chatHandoff(ctx.db, card).catch(() => null) : null;
  const goal = typeof i.goal === 'string' && i.goal.trim() ? i.goal.trim().slice(0, 600) : '';
  const brief = [String(i.brief ?? '').trim(), goal, agreed?.agreed ? `Agreed in chat: ${agreed.agreed}` : ''].filter(Boolean).join('\n');
  if (ctx.dryRun) return { message: `Would start the list-only "${String(i.name ?? '')}" (up to ${cap.toLocaleString('en-US')} companies). Dry run: campaign.list_only_start is not in LIVE_STAGES, nothing was started.` };
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  // Phone numbers (2026-12-02): "mobile" | "business" | "both" | "none"; an older card's phones: true = mobile.
  const r = await startListOnly(at, ctx.db, cfg, { client: i.client, name: i.name, brief, companies: cap, phones: phonesKind(i.phones), ...(card ? { card } : {}) }, 'Alex (Start List Only card)');
  const body = r.body as { error?: string; planId?: number; message?: string };
  if (r.status !== 200) throw new PermanentError(body.error ?? 'not started');
  // Atlas starts now (planWork also runs after this job ends).
  await (await import('../instant/afterJob.js')).planWork(ctx.db, cfg).catch(() => 0);
  return { message: String(body.message ?? 'List only started'), planId: body.planId };
};

// script_note (Alex 2026-12-07: "why couldn't I just tell Sienna"): Ada and Sienna, Alex's own chat only. The same code
// path as the video page's "Tell Sienna what you want in this script" box (runContentAction 'script' with a note).
export const SCRIPT_NOTE_AGENTS = ['Ada', 'Sienna'];
export const SCRIPT_NOTE_TOOL = {
  name: 'script_note',
  description: 'Give Sienna\'s script writer a note for ONE video and write its script again now (about a minute), exactly like the video page\'s "Tell Sienna what you want in this script" box: the note is saved at the end of the video\'s Description and is the writer\'s top priority. ONLY when Alex asks in this chat. video: its title (or part of it) or its record id. note: what Alex wants, in his words (max 4,000 characters).',
  input_schema: { type: 'object', properties: { video: { type: 'string' }, note: { type: 'string' } }, required: ['video', 'note'], additionalProperties: false },
};
export async function runScriptNote(x: { db: Db; cfg: Config; at?: HqAirtable; owner: boolean; asked: boolean; agent: string; by: string; startScript?: (id: string, regenerate?: boolean) => Promise<string> }, input: any): Promise<{ source: string; data: unknown; note: string }> {
  if (!x.owner || x.asked || !SCRIPT_NOTE_AGENTS.includes(x.agent)) throw new Error('script_note is for Ada and Sienna in Alex\'s own chat only');
  if (!x.at) throw new Error('The database is not connected on this server (no API key)');
  const q = String(input?.video ?? '').trim(), note = String(input?.note ?? '').trim();
  if (!q || !note) throw new Error('give the video (title or record id) and the note');
  const { cachedContent } = await import('./content.js');
  const { runContentAction } = await import('./contentActions.js');
  const hits = /^rec[A-Za-z0-9]{14}$/.test(q) ? [{ id: q, title: q }] : (await cachedContent(x.at, x.db)).videos.filter((v) => v.title.toLowerCase().includes(q.toLowerCase()));
  if (!hits.length) throw new Error(`no video with "${q.slice(0, 60)}" in its title: ask Alex which video`);
  if (hits.length > 1) return { source: 'HQ content', data: { started: false, ask_alex: 'Two or more videos match. Nothing was saved: ask Alex which one.', candidates: hits.slice(0, 8).map((v) => v.title) }, note: `${hits.length} videos match: asked which one` };
  const r = await runContentAction({ at: x.at, db: x.db, cfg: x.cfg, by: `${x.by} via chat (${x.agent})`, startScript: x.startScript }, hits[0].id, 'script', { note });
  if (r.status !== 200) throw new Error(r.error ?? 'not started');
  return { source: 'HQ content', data: { saved: true, video: hits[0].title, message: r.message, link: `#/content/items/${hits[0].id}` }, note: `script note saved, script rewriting: ${hits[0].title}` };
}
