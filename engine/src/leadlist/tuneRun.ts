// The auto-tune with real calls (filterTune.ts holds the rules): DiscoLike's free count per variant, and a small
// paid company sample per sampled variant, each with a receipt on this list (a re-run never pays twice). Used by
// Generate Filters and by leadlist.tune (leadlist-expand-more on a list that already has filters).
import { createHash } from 'node:crypto';
import type { JobContext } from '../context.js';
import type { DiscoLikeClient } from '../providers/discolike.js';
import type { Filters } from './filters.js';
import { filterSearchOf } from './expandSearch.js';
import { codeProfile, profileCriteria } from './profile.js';
import { tunePlan, type Tried } from './filterTune.js';
import { toCompany } from './companies.js';
import { checkCompaniesWithAi } from './aiFit.js';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(Object.entries(v as Record<string, unknown>).sort())).digest('hex').slice(0, 16);
/** The filter search a variant runs (no lookalike parts, nothing the search itself sets). */
function searchOf(f: Filters): Filters { const q = filterSearchOf(f); for (const k of ['consensus', 'max_records', 'offset']) delete q[k]; return q; }

export interface TuneOutcome { filters: Filters; key: string; note: string; changed: boolean; why: string; tried: Tried[]; lines: string[]; sampledCompanies: number }

export async function runTune(ctx: JobContext, disco: DiscoLikeClient, base: Filters, o: { targeting?: string; companiesNeeded: number; countYield: number; appIcp: boolean; broaderCategories?: string[]; locked?: string[] }): Promise<TuneOutcome> {
  // One yardstick for every variant: the AI fit check with the targeting sentence as its brief (2026-12-09), with
  // the hard facts (size, country) from the plan as generated.
  const criteria = profileCriteria(codeProfile({ targeting: o.targeting, filters: base, sampleIndustries: {}, sampleSimilarities: [] }), base);
  const size = ctx.cfg.tuneSampleSize;
  const r = await tunePlan(base, {
    count: async (f) => { const c = await disco.count(searchOf(f)); return c ? c.count : null; },
    sample: (f) => {
      const q = searchOf(f);
      return ctx.paid({ scope: 'record', provider: 'discolike', callKey: `tune:${hash(q)}:${size}`, units: size, run: () => disco.discover(q, size), dryRunResult: () => [] });
    },
    fit: async (rows) => (await checkCompaniesWithAi(ctx, { targeting: o.targeting }, rows.map(toCompany).filter((c) => c.domain), criteria)).results,
  }, { companiesNeeded: o.companiesNeeded, countYield: o.countYield, criteria, minUsable: ctx.cfg.tuneMinUsable, maxSampled: ctx.cfg.tuneMaxSampled, appIcp: o.appIcp, broaderCategories: o.broaderCategories, locked: o.locked });
  return { filters: r.chosen.filters, key: r.chosen.key, note: r.chosen.note, changed: r.changed, why: r.why, tried: r.tried, lines: r.lines, sampledCompanies: r.sampledCompanies };
}
