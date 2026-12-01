// Riley: switch off old n8n workflows the engine replaces, one card per list, on Alex's ✅ (2026-11-29), or by Riley's
// auto-approve toggle while it is on (Alex 2026-11-30: switching off may be auto-approved; hq/autoApprove.ts).
//   duplicates  the rows of automations/n8n-map-2026-11-29.md marked "Duplicate" (the engine already does their work),
//               except "N8N Email Error": it is the Error Workflow of 144 workflows and n8n runs an error workflow
//               whether it is on or not, so switching it off would change nothing (the map's fix is re-pointing them).
//   apify       the map's "35 Apify scrapers" row (Alex, RULES 2026-11-29: "Apify scrapers in n8n: switch off for now,
//               they will be fixed later; not deleted").
// The card: posted ONCE per list (riley_n8n_off_cards, and a look in Airtable Decisions first), by Riley's collect run,
// only when the ✅ will really act (riley.n8n_switch_off live, N8N_API_KEY set). Its Action Input names only the list;
// the workflows come from this file, so editing the card in Airtable cannot switch off anything else.
// On ✅ (riley.n8n_switch_off): each workflow, one by one, N8N_OFF.paceMs apart: read it, and if it is on, DEACTIVATE it
// (POST /workflows/<id>/deactivate). Never deleted, never edited. Each one is its own step (a retry never repeats a
// finished one) and its own row in riley_n8n_off. The card's result says which were switched off, which were already
// off and which failed (and why). Dry run (riley.n8n_switch_off not in LIVE_STAGES): reads each one, changes nothing.
// Undo: switch the workflow back on in n8n (its Active toggle); riley_n8n_off says which ones were on before.
import type { Stage } from '../stages/index.js';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableClient } from '../providers/airtable.js';
import { PermanentError } from '../errors.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import { n8nClient } from './rileyN8n.js';
import { logActivity } from '../activity.js';

export const N8N_OFF_STAGE = 'riley.n8n_switch_off';
export const N8N_OFF_ACTION = 'Switch Off n8n Workflows';
export const N8N_OFF = { paceMs: 1_500 } as const;

export interface OffWorkflow { id: string; name: string; engine: string }
export interface OffList { key: 'duplicates' | 'apify'; title: string; issue: string; checked: string; workflows: OffWorkflow[] }

const dup = (name: string, id: string, engine: string): OffWorkflow => ({ id, name, engine });
/** The map's Duplicate rows (21 of its 22; see the top of this file for the one left out). */
export const DUPLICATES: OffWorkflow[] = [
  dup('[Lead List Center] 03 Verification Submit and Check', 'iEt4c3iRAh6yeP7lYMlI9', 'leadlist.verify'),
  dup('[Lead List Center] 04 Enrichment Prompt Builder', 'Tvppie6mLHe-16Gmhfzjs', 'leadlist.enrichprompt'),
  dup('[Lead List Center] 05 DiscoGen Enrichment Run', 'mWfsR4TbaUflfW-jyWaDE', 'leadlist.enrich'),
  dup('[Lead List Center] 06 Automated QA', 'MdXafHjQI3Sx8Hhxg6uh6', 'leadlist.qa'),
  dup('[Lead List Center] Company and Contact Review - Adaptive Refinement', 'T_KveEbSPrwKFWz2neZ6k', 'leadlist filters / sample / contacts / deep reviews / restart'),
  dup('[Lead List Center] Company Expansion Worker - 2,500 Batch', 'wkSiI4UDwyW3_yga47_EB', 'leadlist.expand'),
  dup('[Lead List Center] LeadMagic Bulk Email Finder', 'CWKS3aMtFhOpndTFcAhPC', 'leadlist.contacts + leadlist.verify'),
  dup('[Ingress] Lead List Center Authenticated Sanitizer', '0k2YgRVL7RmgREA6fGRV-', 'the engine bridge (Runs on Engine + Engine Action)'),
  dup('[Lead List Center] TAM Finder - Free Company Count', 'DulcyTAMFinder20260925', 'leadlist.tam'),
  dup('[Lead List Center] Expansion Completion Alerts', 'DulcyExpansionAlertsV1', 'leadlist.expand (writes its own progress)'),
  dup('[INACTIVE REPAIR COPY] Verification Submit and Check', 'xQ7MBWv2NZxJAePL', 'leadlist.verify'),
  dup('[Campaign Center] EmailBison Output Builder', '4VK2fq5Ijrzcaa0Wp3n7i', 'campaign.build'),
  dup('[Campaign Center] Split Direct + Generic Controller', 'RVqeMy8nHj0IJhzrXV7fz', 'campaign.build'),
  dup('[Campaign Center] Top Up Existing EmailBison Campaign', 'S2_1UX8GnAKPiYvWqj74s', 'campaign.topup'),
  dup('[Campaign Center] Update EmailBison Senders', 'SndrUpdateMain26A', 'campaign.senders'),
  dup('[Campaign Center] Prepare Existing Top-up — NEVER IMPORT', 'DulcyTopupPrepareV1', 'campaign.topup'),
  dup('Campaign Over 60%', 'foSoGQ1odW0puayH617Yp', 'atlas.tasks + campaign.pipeline'),
  dup('[Campaign Center] Coordinate Replenishment Cycles', 'JXPiiC2XLCvxCRqzEKk_0', 'atlas.tasks + campaign.pipeline'),
  dup('[Email Accounts] Bulk Controls', '0liJ4tIVpUbwYe2s4ZBXQ', 'inbox.limits (HQ Deliverability)'),
  dup('[Content OS] Generate Teleprompter Script, 2nd copy', '_kaI9vi79dXsM_EW64egu', 'HQ calls the other copy (M6KIF3eRsCf3hQTIK3cNI); sienna.prep'),
  dup('[Email Accounts] Automated Spam Protocol', 'M3Hq5fkTvZLaJg9jVeq9X', 'account.health'),
];
const apify = (name: string, id: string): OffWorkflow => ({ id, name, engine: 'none needed (DiscoLike is the list source now)' });
/** The map's "35 Apify scrapers" row, in its order. */
export const APIFY: OffWorkflow[] = [
  apify('Storeleads Succeeded', 'cXYPlATiQHyaUSFW'), apify('GMB Succeeded', 'iKtuoPSmRTLODZYn'), apify('YT Succeeded', 'v3DHOA1gj9LVC8jW'),
  apify('Instagram Scraper', 'dWPVNWylnFtmmkcV'), apify('Twitter Scraper', 'uHomcAEPZB9eDIy0'), apify('Clutch Scraper', 'eytiAHCN7lBsI1bS'),
  apify('TrustPilot Scraper', '7zo5Mdx2ox5MZQvU'), apify('YouTube Scraper', 'DQEHn7hLgV9JBdvu'), apify('Yellow Pages Scraper', 'KNhavuXfMSRAFTnK'),
  apify('Builtwith Scraper', '8VX0DJFSMPZaEQ9i'), apify('Yelp Scraper', 'lQp9rrHqP61yIqAy'), apify('Good Firms Scraper', 'RP1hgtgfJ2O5DAck'),
  apify('BBB Scraper', '9nJGugQ8jg0DIQKW'), apify('GMB Scraper', 'HqV9FqiIrqnJKbOZ'), apify('Instagram Succeeded', 'zS7IlOVblVv4NYLR'),
  apify('Twitter Succeeded', 'I1uwQYJRdXgNWv9a'), apify('Yelp Succeeded', 'HWBg2aqkGWGWqa0x'), apify('LinkedIn Scraper', 'TL0L6lwUmFkF406j'),
  apify('G2 Scraper', 'yTUJYZY3y3KaFwW9'), apify('Agency Vista Scraper', 'xaoW1A34LRRwI9le'), apify('Tik Tok Scraper', 'q3tKFboehHfEcdWx'),
  apify('Facebook Scraper', 'ge34OBESTP8JeQT7'), apify('Crunchbase Scraper', 'oLZaK94YPj11ICf1'), apify('GetLaka', 'SvutxJoL3tCvWuxn'),
  apify('StoreLeads Scraper', 'YGbKOaicS74DSMdK'), apify('Facebook Succeeded', 'qp6XHRrywRyMt0zw'), apify('BBB Succeeded', 'KJwMCTXekXcCU1M9'),
  apify('Builtwith Succeeded', 'Yya9AD1GeK2eiA8Q'), apify('Clutch Succeeded', 'AabxB1TMFW5ujM9E'), apify('Crunchbase Succeeded', 'yMMZNJKk2ZDgw86E'),
  apify('G2 Succeeded', 'lbaxFegzr48RoaiJ'), apify('Good Firms Succeeded', 'b3jqhEBtJZOLFrIr'), apify('Tik Tok Succeeded', 'XoMuX9sKJljRRUT6'),
  apify('TrustPilot Succeeded', 'WFYCKrGxVB6PXl3f'), apify('Yellow Pages Succeeded', 'AtwiMDTkxiJjSWrP'),
];

const HOW = 'On ✅ the engine switches each one OFF through the n8n API, one by one (a moment apart): never deleted, nothing inside changed. It then lists which were switched off, which were already off and which failed. Undo: switch it back on in n8n (Active toggle).';
export const OFF_LISTS: Record<OffList['key'], OffList> = {
  duplicates: {
    key: 'duplicates', title: `Switch off ${DUPLICATES.length} duplicate n8n workflows (the engine does their work)`, workflows: DUPLICATES,
    issue: 'These old n8n workflows do work the engine already does (the old Lead List pipeline incl. 2 every-minute pollers, the old Campaign Center builders and top-up, the 60% pair, Bulk Controls, a spare teleprompter copy, the old Spam Protocol). They still run or wait on open webhooks.',
    checked: 'From automations/n8n-map-2026-11-29.md (read only, 11/29): every row marked "Duplicate". Left out: N8N Email Error (NtpwlzuP2tuJM6OC5U_m9): it is the Error Workflow of 144 workflows and n8n runs it whether it is on or off, so switching it off changes nothing; its fix is re-pointing those workflows (a separate Riley card). Run counts are UNKNOWN (n8n keeps 7 days and the connector cannot read runs): anything still calling one of these gets "not registered" once it is off.',
  },
  apify: {
    key: 'apify', title: `Switch off the ${APIFY.length} Apify scraper workflows in n8n`, workflows: APIFY,
    issue: 'Alex 2026-11-29: "Apify scrapers in n8n: switch off for now", they will be fixed later; not deleted. They sit on open webhooks (no auth) and write to Discord, Supabase and Drive "Agency CSV".',
    checked: 'From the "35 Apify scrapers" row of automations/n8n-map-2026-11-29.md (read only, 11/29): all 35 by name and ID. Owner UNKNOWN. DiscoLike is the list source now, so the engine needs none of them.',
  },
};

/** The card's fields (Decisions table). Pure. */
export function offCardFields(l: OffList, live: boolean): Record<string, unknown> {
  return {
    [DF.title]: l.title.slice(0, 200), [DF.agent]: 'Riley', [DF.status]: 'New', [DF.client]: 'Dulcy (systems)',
    [DF.issue]: l.issue, [DF.checked]: `${l.checked}${live ? '' : ` Switch: ${N8N_OFF_STAGE} is not in LIVE_STAGES, so ✅ would only check each one in n8n and change nothing.`}`,
    [DF.fix]: l.workflows.map((w, i) => `${i + 1}. ${w.name} (${w.id})`).join('\n').slice(0, 5000),
    [DF.details]: `${HOW}\nEngine already does: ${[...new Set(l.workflows.map((w) => w.engine))].slice(0, 12).join('; ')}.`.slice(0, 5000),
    [DF.action]: N8N_OFF_ACTION, [DF.actionInput]: JSON.stringify({ list: l.key, count: l.workflows.length }),
  };
}

/** The ✅ acts for real: riley.n8n_switch_off live (LIVE_STAGES, or DRY_RUN=false) and an n8n key on the server. */
export const n8nOffLive = (cfg: Pick<Config, 'dryRun' | 'liveStages' | 'n8nApiKey'>) => !!cfg.n8nApiKey && !(cfg.dryRun && !cfg.liveStages.includes(N8N_OFF_STAGE));

/**
 * Post each list's card ONCE (Riley's collect run). Only when the ✅ will act (n8nOffLive). A list that already has a
 * card (riley_n8n_off_cards, or a card with this action and list already in Airtable Decisions) is never posted again.
 */
export async function ensureOffCards(db: Db, cfg: Pick<Config, 'dryRun' | 'liveStages' | 'n8nApiKey'>, at: Pick<AirtableClient, 'list' | 'create'>): Promise<{ posted: string[]; waiting: string }> {
  if (!n8nOffLive(cfg)) return { posted: [], waiting: cfg.n8nApiKey ? `${N8N_OFF_STAGE} not in LIVE_STAGES` : 'no N8N_API_KEY' };
  const posted: string[] = [];
  for (const l of Object.values(OFF_LISTS)) {
    if ((await db.query(`SELECT 1 FROM riley_n8n_off_cards WHERE list=$1`, [l.key])).rows[0]) continue;
    const there = await at.list(DECISIONS, `AND({Action}='${N8N_OFF_ACTION}',FIND('"list":"${l.key}"',{Action Input}))`, [DF.title], 1);
    const id = there[0]?.id ?? await at.create(DECISIONS, offCardFields(l, true));
    await db.query(`INSERT INTO riley_n8n_off_cards (list, decision_id) VALUES ($1,$2) ON CONFLICT (list) DO NOTHING`, [l.key, id]);
    if (!there[0]) posted.push(l.title);
  }
  return { posted, waiting: '' };
}

type Outcome = { result: 'off' | 'already_off' | 'failed' | 'would_switch_off'; wasActive: boolean | null; why: string; name: string };
const short = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 160);

/** Plain report of one run. Pure. */
export function offReport(l: OffList, outs: (Outcome & { id: string })[], dryRun: boolean): string {
  const by = (r: Outcome['result']) => outs.filter((o) => o.result === r);
  const names = (xs: (Outcome & { id: string })[]) => xs.map((o) => o.name).join('; ');
  const off = by('off'), already = by('already_off'), failed = by('failed'), would = by('would_switch_off');
  if (dryRun) return `Dry run (${N8N_OFF_STAGE} not in LIVE_STAGES): nothing switched off. Would switch off ${would.length} of ${outs.length}${would.length ? `: ${names(would)}` : ''}.${already.length ? ` Already off: ${already.length}.` : ''}${failed.length ? ` Could not read ${failed.length}: ${failed.map((o) => `${o.name} (${o.why})`).join('; ')}.` : ''}`;
  return [
    `Switched off ${off.length} of ${outs.length}${off.length ? `: ${names(off)}` : ''}.`,
    already.length ? `Already off: ${already.length} (${names(already)}).` : '',
    failed.length ? `NOT switched off: ${failed.length}: ${failed.map((o) => `${o.name} (${o.why})`).join('; ')}.` : 'None failed.',
    'Nothing was deleted. Undo: switch it back on in n8n.',
  ].filter(Boolean).join(' ');
}

/** ✅ on a "Switch Off n8n Workflows" card: deactivate the list's workflows one by one (never delete). */
export const n8nSwitchOffStage: Stage = (ctx) => switchOffList(ctx);

export async function switchOffList(ctx: Parameters<Stage>[0], deps: { fetchImpl?: typeof fetch; pace?: (ms: number) => Promise<void> } = {}): ReturnType<Stage> {
  const key = String((ctx.job.input as { list?: unknown })?.list ?? '');
  const l = (OFF_LISTS as Record<string, OffList | undefined>)[key];
  if (!l) throw new PermanentError(`unknown list "${key.slice(0, 40)}" (duplicates or apify): nothing switched off`);
  if (!ctx.cfg.n8nApiKey) throw new PermanentError('no N8N_API_KEY on the server: nothing switched off');
  const n8n = n8nClient(ctx.cfg.n8nBaseUrl, ctx.cfg.n8nApiKey, deps.fetchImpl ?? fetch);
  const pace = deps.pace ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const dryRun = ctx.dryRun;
  const outs: (Outcome & { id: string })[] = [];
  for (let i = 0; i < l.workflows.length; i++) {
    const w = l.workflows[i];
    const o = await ctx.step(`n8n-off:${w.id}`, async (): Promise<Outcome> => {
      if (i) await pace(N8N_OFF.paceMs);
      const x = await one(w);
      await ctx.db.query(`INSERT INTO riley_n8n_off (list, workflow_id, name, result, was_active, why, job_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [l.key, w.id, x.name.slice(0, 200), x.result, x.wasActive, x.why.slice(0, 300), ctx.job.id]);
      return x;
    });
    outs.push({ ...o, id: w.id });
  }
  /** Read one workflow; switch it off if it is on (live). Never throws: a failure is an outcome with its reason. */
  async function one(w: OffWorkflow): Promise<Outcome> {
    let wf: any;
    try { wf = await n8n.get(w.id); } catch (e) { return { result: 'failed', wasActive: null, why: /HTTP 404/.test(short(e)) ? 'not found in n8n' : `could not read it: ${short(e)}`, name: w.name }; }
    const name = String(wf?.name ?? '') || w.name;
    if (wf?.active !== true) return { result: 'already_off', wasActive: false, why: '', name };
    if (dryRun) return { result: 'would_switch_off', wasActive: true, why: '', name };
    try {
      const r = await n8n.deactivate(w.id);
      if (r && r.active === true) return { result: 'failed', wasActive: true, why: 'n8n still says it is on', name };
    } catch (e) { return { result: 'failed', wasActive: true, why: short(e), name }; }
    return { result: 'off', wasActive: true, why: '', name };
  }
  const message = offReport(l, outs, dryRun).slice(0, 4500);
  if (!dryRun) {
    const off = outs.filter((o) => o.result === 'off').length, failed = outs.filter((o) => o.result === 'failed').length;
    await logActivity(ctx.cfg, { event: `Riley switched off ${off} n8n workflow${off === 1 ? '' : 's'} (${l.key === 'apify' ? 'Apify scrapers' : 'duplicates'})${failed ? `, ${failed} failed` : ''}`, type: 'Step done', agent: 'Riley', details: message, jobId: ctx.job.id });
  }
  if (!dryRun && outs.every((o) => o.result === 'failed')) throw new PermanentError(message);
  return { message, list: l.key, off: outs.filter((o) => o.result === 'off').map((o) => o.id), failed: outs.filter((o) => o.result === 'failed').map((o) => ({ id: o.id, why: o.why })) };
}
