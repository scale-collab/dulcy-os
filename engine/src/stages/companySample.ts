// leadlist.sample: the company sample for a lead list (old "Run Company Sample").
//  1. the approved DiscoLike filters, checked with the old workflow's rules;
//  2. a FREE count of matching companies (runs in dry-run too);
//  3. dry-run stops here with the plan (how many match, what the sample would spend);
//  4. live: ONE paid search for up to 100 companies, with a receipt per record and filters
//     (a re-run never pays again);
//  5. the fit check: hard facts in code, then the AI reads each company's data against the client and the
//     thesis (leadlist/aiFit.ts, Alex 2026-12-09; was a word list): Tier 1 / Tier 2 (likely) / Cut (clear misfit), then the
//     sample gate (usable ≥ 80% Passed, ≥ 70% Needs Review, else Failed). A soft label only:
//     nothing on the engine blocks Expand or Find Contacts on it (Expand needs the approval tick).
// Shadow mode: nothing is written to Airtable or Sheets yet.
import { createHash } from 'node:crypto';
import type { Stage } from './index.js';
import { PermanentError } from '../errors.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { approvedFilters, type Filters } from '../leadlist/filters.js';
import { toCompany } from '../leadlist/companies.js';
import { summarizeSample, tierOf, type FitCriteria } from '../leadlist/fit.js';
import { checkCompaniesWithAi, fitStatsLine } from '../leadlist/aiFit.js';
import { saveCompanies } from '../leadlist/store.js';
import { profileCriteria } from '../leadlist/profile.js';
import { buildProfile, sampleStats } from '../leadlist/profileStore.js';

interface SampleInput {
  filters: Filters; sampleSize?: number;
  /** Who the list is for: targeting sentence / campaign thesis, and the client's own context. */
  targeting?: string; thesis?: string; clientContext?: string;
  /** Client do-not-contact / prior campaign domains. */
  excludedDomains?: string[];
  /** Optional manual override of the fit settings (normally empty: the profile decides). */
  fit?: FitCriteria;
}

export const companySampleStage: Stage = async (ctx) => {
  const input = ctx.job.input as unknown as SampleInput;
  const size = Math.min(100, Math.max(5, Number(input.sampleSize ?? 100)));
  const disco = createDiscoLikeClient({ apiKey: ctx.cfg.discoLikeApiKey, baseUrl: ctx.cfg.discoLikeBaseUrl });

  const plan = await ctx.step('filters', async () => {
    const filters = approvedFilters(input.filters);
    const hash = createHash('sha256').update(JSON.stringify(Object.entries(filters).sort())).digest('hex').slice(0, 12);
    return { filters, hash };
  });

  // The count can't apply lookalike text or exclusion lists, so it is an upper bound.
  const counted = await ctx.step('count', async () => disco.count(plan.filters));
  const matching = counted?.count ?? null;
  if (matching === 0) throw new PermanentError('no companies match these DiscoLike filters; widen the search plan');
  const records = Math.min(size, matching ?? size);
  const countNote = counted ? `up to ${matching} companies match (count ignores ${counted.ignored.join(', ') || 'nothing'})` : 'these filters cannot be counted for free (lookalike only)';

  if (ctx.dryRun) {
    return { dryRun: true, matching, plan: { sampleRecords: records, filters: plan.filters }, wouldSpendCredits: { discolike: records }, message: `${countNote}; the sample would pull ${records}` };
  }

  const rows = await ctx.step('sample', () => ctx.paid({
    scope: 'record', provider: 'discolike', callKey: `sample:${plan.hash}:${records}`, units: records,
    run: () => disco.discover(plan.filters, records),
    dryRunResult: () => [],
  }), { timeoutMs: 5 * 60_000 });

  // ONE AI call for the whole list (never per company): who we want, why, who we don't.
  const profile = await ctx.step('profile', async () => buildProfile(ctx, ctx.job.record_id, { thesis: input.thesis, targeting: input.targeting, clientContext: input.clientContext }, plan.filters, sampleStats(rows.map(toCompany))));
  const criteria = { ...profileCriteria(profile, plan.filters, input.excludedDomains ?? []), ...(input.fit ?? {}) };

  const review = await ctx.step('fit', async () => {
    const companies = rows.map(toCompany).filter((c) => c.domain);
    const seen = new Set<string>();
    const unique = companies.filter((c) => (seen.has(c.domain) ? false : (seen.add(c.domain), true)));
    const { results, stats } = await checkCompaniesWithAi(ctx, { thesis: input.thesis, targeting: input.targeting, clientContext: input.clientContext }, unique, criteria);
    const summary = summarizeSample(results);
    // The sample is batch 0 of the list's master copy (expansion never pulls these again).
    await saveCompanies(ctx.db, ctx.job.record_id, 0, unique.map((company, i) => ({ company, fit: results[i] })), { refit: true });
    const reasons: Record<string, number> = {};
    for (const r of results) for (const why of r.reasons) { const k = why.replace(/ \(".*"\)$/, '').replace(/\d+/g, 'N'); reasons[k] = (reasons[k] ?? 0) + 1; }
    return {
      summary,
      aiFit: stats,
      returned: rows.length,
      noDomain: rows.length - companies.length,
      duplicates: companies.length - unique.length,
      topDropReasons: Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, n]) => ({ reason, companies: n })),
      dropped: results.filter((r) => r.decision === 'drop').map((r) => ({ domain: r.domain, reasons: r.reasons })),
      kept: results.filter((r) => r.decision !== 'drop').map((r) => ({ domain: r.domain, tier: tierOf(r.decision), signals: r.signals })),
    };
  });

  const s = review.summary;
  return {
    dryRun: false,
    matching,
    profile: { source: profile.source, summary: profile.summary, customer: profile.customer, allowBusinessTypes: profile.allowBusinessTypes, excludeKeywords: profile.excludeKeywords, excludeIndustries: profile.excludeIndustries, targetIndustries: profile.targetIndustries, targetKeywords: profile.targetKeywords, similarityTop: profile.similarityTop, notes: profile.notes },
    sample: { pulled: review.returned, reviewed: s.reviewed, tier1: s.fit, tier2: s.maybe, cut: s.drop, usableRate: s.usableRate, status: s.status },
    aiFit: review.aiFit,
    topDropReasons: review.topDropReasons,
    dropped: review.dropped,
    kept: review.kept,
    // The 80% fit target is a warning, never a lock (Alex, 2026-11-23): Expand needs only the
    // approval tick. The status label stays Passed / Needs Review / Failed.
    message: `sample ${s.status === 'Failed' ? 'Below 80% fit (warning): review before approving' : s.status}: Tier 1 ${s.fit}, Tier 2 ${s.maybe}, Cut ${s.drop}; ${s.fit + s.maybe} of ${s.reviewed} usable (${Math.round(s.usableRate * 100)}%); ${countNote}${review.aiFit ? `\n${fitStatsLine(review.aiFit)}` : ''}`,
  };
};
