// leadlist.tune: the Generate Filters auto-tune on a list that already has filters (Alex, 2026-11-30), used by
// leadlist-expand-more before it presses Expand Companies. Reads the list's saved filters and targeting, tries
// the variants (free counts + at most 3 small samples with receipts on this list) against the expansion target,
// and, when another variant wins, writes it as the list's filters (the same three fields Generate Filters
// writes: Company Filters JSON, employee range, keywords). The old filters are kept in the job result.
// Never a stage or status write. Dry run: nothing is counted, sampled or written.
import type { Stage } from './index.js';
import { PermanentError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { F, LEAD_LISTS } from '../airtable/bridge.js';
import { isAppIcp, tuneVariants } from '../leadlist/filterTune.js';
import { runTune } from '../leadlist/tuneRun.js';
import { lockedKeys, planSize } from '../leadlist/requirements.js';

const EMPLOYEE_RANGE = 'fldG2MXz5lccu7KKU';
const KEYWORDS = 'fldydpLzUzAJGLBBJ';

export const filterTuneStage: Stage = async (ctx) => {
  const input = (ctx.job.input ?? {}) as { target?: number };
  const listId = ctx.job.record_id;
  if (!/^rec[A-Za-z0-9]{14}$/.test(listId)) throw new PermanentError(`"${listId}" is not a Lead Lists record ID`);
  const target = Math.round(Number(input.target) || 0);
  if (!(target > 0)) throw new PermanentError('a target (usable companies) is needed');
  if (!ctx.cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: ctx.cfg.airtableApiKey, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl });
  const rec = await ctx.step('read', async () => {
    const r = await at.get(LEAD_LISTS, listId, [F.filtersJson, F.icp, F.thesis, F.name]);
    if (!r) throw new PermanentError(`Lead List ${listId} was not found`);
    return { filters: String(r.fields[F.filtersJson] ?? ''), targeting: String(r.fields[F.icp] ?? r.fields[F.thesis] ?? ''), name: String(r.fields[F.name] ?? '') };
  });
  let base: Record<string, unknown>;
  try { base = JSON.parse(rec.filters); } catch { throw new PermanentError('the list has no valid Company Filters JSON; generate the filters first'); }
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw new PermanentError('the list has no valid Company Filters JSON; generate the filters first');
  const appIcp = isAppIcp(`${rec.targeting} ${rec.name}`);
  if (ctx.dryRun) {
    const v = tuneVariants(base, { appIcp });
    return { dryRun: true, variants: v.map((x) => x.note), wouldSpendCredits: { discolike: ctx.cfg.tuneMaxSampled * ctx.cfg.tuneSampleSize }, message: `dry run: would try ${v.length} filter variants (${v.map((x) => x.note).join('; ')}) with free counts and up to ${ctx.cfg.tuneMaxSampled} samples of ${ctx.cfg.tuneSampleSize}` };
  }
  const disco = createDiscoLikeClient({ apiKey: ctx.cfg.discoLikeApiKey, baseUrl: ctx.cfg.discoLikeBaseUrl });
  // The campaign plan's size and revenue are requirements (2026-12-02): the tune never widens or drops them.
  const locked = await ctx.step('locked', async () => {
    const p = (await ctx.db.query(`SELECT brief, plan_feedback, plan FROM campaign_plans WHERE lead_list_rec=$1 AND plan IS NOT NULL ORDER BY id DESC LIMIT 1`, [listId]).catch(() => ({ rows: [] as any[] }))).rows[0];
    return p ? lockedKeys(planSize({ brief: p.brief, plan_feedback: p.plan_feedback, plan: p.plan })) : [];
  });
  const tuned = await ctx.step('tune', () => runTune(ctx, disco, base, { targeting: rec.targeting, companiesNeeded: target, countYield: ctx.cfg.countYield, appIcp, locked }), { timeoutMs: 10 * 60_000 });
  if (tuned.changed) {
    const f = tuned.filters;
    const kws = Array.isArray(f.phrase_match) ? f.phrase_match.map(String) : [];
    await ctx.step('write', () => at.update(LEAD_LISTS, listId, { [F.filtersJson]: JSON.stringify(f, null, 2), [EMPLOYEE_RANGE]: String(f.employee_range ?? ''), [KEYWORDS]: kws.join(', ') }));
  }
  return {
    dryRun: false, changed: tuned.changed, chosen: tuned.key, why: tuned.why, tried: tuned.tried, sampledCompanies: tuned.sampledCompanies,
    before: base, filters: tuned.filters,
    message: [`Filters ${tuned.changed ? `tuned: ${tuned.note}` : 'kept as they are'} (${tuned.why}).`, ...tuned.lines].join('\n'),
  };
};
