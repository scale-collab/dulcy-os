// leadlist.expand: grow an approved sample into the full company list (old "Expand Companies").
//  - only after the sample is approved (Airtable's approval checkbox; `sampleApproved` for now);
//  - batches of up to 2,500 from DiscoLike, offset 0, with a ROLLING exclusion list of every
//    domain the list already has (plus client exclusions), so no company is pulled twice;
//  - each batch: one paid search with a receipt (a retry never pays again), the fit check (hard facts +
//    the AI on every company, leadlist/aiFit.ts, Alex 2026-12-09) → Tier 1 / Tier 2 / Cut, saved to the engine's master copy, then written to the list's
//    Google Sheet in one write at a fixed place (never read back);
//  - when the similarity (lookalike) search runs out below the target, it goes on with the plain
//    filter search (the Check TAM filters) while those match more than the list holds (2026-11-30);
//  - stops at the target number of USABLE companies (Tier 1 + Tier 2), or when DiscoLike truly runs
//    out (similarity AND filter search; shortfall reported), or at the batch limit (not exhausted:
//    press again). Target is clamped to 100-100,000.
import { createHash } from 'node:crypto';
import type { Stage } from './index.js';
import { statusBlock, timing } from '../leadlist/timing.js';
import { PermanentError, WaitError } from '../errors.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { createSheetsClient } from '../providers/google.js';
import { approvedFilters, type Filters } from '../leadlist/filters.js';
import { toCompany } from '../leadlist/companies.js';
import { normDomain, type FitCriteria } from '../leadlist/fit.js';
import { checkCompaniesWithAi, fitStatsLine, type FitRunStats } from '../leadlist/aiFit.js';
import { ensureCompanySheet, listCounts, listDomains, maxBatch, mirrorCompanies, saveCompanies } from '../leadlist/store.js';
import { profileCriteria } from '../leadlist/profile.js';
import { buildProfile, loadProfile, sampleStats } from '../leadlist/profileStore.js';
import { filterSearchOf, isLookalike, searchLine, stopText, widenedSearchOf, type ExpandStop, type FilterPhase } from '../leadlist/expandSearch.js';

const fmt = (x: number) => Math.round(x).toLocaleString('en-US');

interface ExpandInput {
  filters: Filters;
  fit?: FitCriteria;
  targeting?: string; thesis?: string; clientContext?: string;
  /** Usable companies (Tier 1 + Tier 2) wanted in the list. */
  target: number;
  batchSize?: number;
  sampleApproved?: boolean;
  /** Client do-not-contact / prior campaign domains, never pulled. */
  excludedDomains?: string[];
  /** The list's sheet; without one the engine creates a new sheet. */
  sheet?: { sheetId?: string; title?: string; tab?: string };
  name?: string;
}

const MAX_PRIOR_DOMAINS = 100_000;

/**
 * Why this expand starts straight with the filter search, or null: an earlier expand of the list already ran the
 * similarity search out (or stopped "exhausted" before 2026-11-30, when the filter search was never tried): the
 * lookalikes already gave this list their best fit, so this press goes on with the filters.
 */
export async function straightReason(db: { query: (q: string, v?: unknown[]) => Promise<{ rows: any[] }> }, listId: string, jobId: number): Promise<{ why: string; lookalikes: { companies: number; tier1: number } | null } | null> {
  const last = (await db.query(`SELECT result FROM jobs WHERE kind='leadlist.expand' AND record_id=$1 AND status='succeeded' AND NOT dry_run AND id<>$2 ORDER BY id DESC LIMIT 1`, [listId, jobId])).rows[0]?.result;
  const prior = last?.filterSearch?.lookalikes ?? null;
  if (last?.filterSearch?.used) return { why: 'an earlier expand of this list already ran out of similarity matches', lookalikes: prior };
  if (last?.stoppedBecause === 'exhausted' && last?.marketExhausted === undefined) return { why: 'an earlier expand stopped when the similarity search ran out (before 2026-11-30 the filter search was never tried)', lookalikes: last?.list ? { companies: Number(last.list.total) || 0, tier1: Number(last.list.tier1) || 0 } : null };
  // A depth below the target measured by Generate Filters is NOT a reason to skip the lookalikes (Alex,
  // 2026-11-30: "It can use lookalikes"): they still go first for the best fit, the filters follow for volume.
  return null;
}

export const companyExpandStage: Stage = async (ctx) => {
  const input = ctx.job.input as unknown as ExpandInput;
  const listId = ctx.job.record_id;
  if (input.sampleApproved !== true) throw new PermanentError('the company sample is not approved yet; approve it before expanding');
  const target = Math.min(100_000, Math.max(100, Math.round(Number(input.target) || 0)));
  const batchSize = Math.min(2500, Math.max(5, Math.round(Number(input.batchSize ?? 2500))));
  const disco = createDiscoLikeClient({ apiKey: ctx.cfg.discoLikeApiKey, baseUrl: ctx.cfg.discoLikeBaseUrl, timeoutMs: 10 * 60_000 });
  const sheets = createSheetsClient({ keyFile: ctx.cfg.googleKeyFile, impersonate: ctx.cfg.googleImpersonateUser, scope: ctx.cfg.googleScope, sheetsBaseUrl: ctx.cfg.googleSheetsBaseUrl });

  const plan = await ctx.step('filters', async () => {
    const filters = approvedFilters(input.filters);
    const hash = createHash('sha256').update(JSON.stringify(Object.entries(filters).sort())).digest('hex').slice(0, 12);
    return { filters, hash };
  });
  const start = await ctx.step('start', async () => ({ startBatch: (await maxBatch(ctx.db, listId)) + 1 }));
  const before = await listCounts(ctx.db, listId);
  if (before.total === 0) throw new PermanentError('this list has no saved sample; run the company sample first');
  // The list's profile from the sample (built now from the saved sample if an older sample has none).
  const profile = (await loadProfile(ctx, listId))?.profile ?? await ctx.step('profile', async () => {
    const sample = (await ctx.db.query(`SELECT data FROM lead_companies WHERE list_id=$1 AND batch=0`, [listId])).rows.map((r) => r.data);
    return buildProfile(ctx, listId, { thesis: input.thesis, targeting: input.targeting, clientContext: input.clientContext }, plan.filters, sampleStats(sample));
  });
  const excluded = (input.excludedDomains ?? []).map(normDomain).filter(Boolean);
  const criteria = { ...profileCriteria(profile, plan.filters, excluded), ...(input.fit ?? {}) };
  const brief = { thesis: input.thesis, targeting: input.targeting, clientContext: input.clientContext };
  // Real numbers of this run's AI fit check (Alex 2026-12-09: time and cost per list).
  const fitTotal: FitRunStats = { companies: 0, fromCache: 0, asked: 0, calls: 0, failedCalls: 0, notChecked: 0, tokensIn: 0, tokensOut: 0, estCostUsd: 0, seconds: 0, model: '', textCalls: 0, textFound: 0, textSeconds: 0 };

  if (ctx.dryRun) {
    const need = Math.max(0, target - before.usable);
    const est = Math.ceil((need / Math.max(0.5, before.usableRate || 0.9)) * 1.05);
    return { dryRun: true, target, have: before, plan: { nextBatch: Math.min(batchSize, Math.max(5, est)), batchSize }, wouldSpendCredits: { discolike: need ? `about ${est} (stops at the target)` : 0 }, message: need ? `${before.usable} usable now; needs about ${need} more usable companies${isLookalike(plan.filters) ? ' (similarity search first, then the filter search if it runs out)' : ''}` :`already at the target (${before.usable} usable)` };
  }

  const sheet = await ctx.step('sheet', () => ensureCompanySheet(ctx.db, sheets, listId, { sheetId: input.sheet?.sheetId, title: input.sheet?.title ?? `${input.name ?? listId} - companies (engine)`, tab: input.sheet?.tab }));
  await ctx.step('mirror-sample', () => mirrorCompanies(ctx.db, sheets, listId));

  const maxBatches = Math.min(100, Math.ceil(target / batchSize) * 2 + 2);
  // Live timing line (batch, count vs target, minutes running, minutes left at the current pace).
  const t0 = Date.now(); const startUsable = (await listCounts(ctx.db, listId)).usable;
  const tick = async (batchNo: number, c: { usable: number; total: number }) => {
    const gained = c.usable - startUsable;
    await ctx.progress(statusBlock(`Expanding companies · batch ${batchNo} done`, [
      ['Usable', `${c.usable.toLocaleString('en-US')} of ${target.toLocaleString('en-US')}`],
      ['Checked', `${c.total.toLocaleString('en-US')} companies`],
      ['Time', timing(t0, Math.max(0, gained), Math.max(0, gained) + Math.max(0, target - c.usable))],
      ...(fitTotal.companies ? [['AI fit', `${fitTotal.companies.toLocaleString('en-US')} checked, ${Math.round(fitTotal.seconds)}s, about $${fitTotal.estCostUsd.toFixed(2)} so far`] as [string, string]] : []),
    ]));
  };
  let stop: ExpandStop = 'batch-limit';
  // Auto-widen the search depth (Alex, 2026-11-24): BALANCED / MAX_RELEVANCE stop where DiscoLike's
  // fit estimate drops, which can end far below the target (pet e-com: 1,568 of 10,000 while the
  // free count was 23,000). When that happens, continue on MAX_COVERAGE; the fit check still
  // reviews every company. Recorded as a step, so a retry takes the same path.
  let filtersNow: Record<string, unknown> = plan.filters;
  let widenedRelevance: string | null = null;
  // Past the similarity search (Alex, 2026-11-30): when the lookalike search (even MAX_COVERAGE) runs
  // out but the same filters match more companies than the list holds (DiscoLike's free count, the
  // Check TAM number), Expand goes on with the plain filter search: same filters, no targeting text /
  // example sites, the same rolling exclusion (offset 0, every company already in the list excluded:
  // the API's offset stops at 10,000, the exclusion list does not, and nothing is pulled or paid twice).
  // Every company still gets the same fit check, tiers and deep review. Decided in a step, so a retry
  // takes the same path; each batch has its own receipt.
  const lookalike = isLookalike(plan.filters);
  let searchPhase: 'similarity' | 'filters' | 'widened' = 'similarity';
  // Past the filter search (Alex 2026-12-02): the targeting text alone, without example domains / exact phrases (hard filters kept).
  const widened = lookalike ? widenedSearchOf(plan.filters) : null;
  const phase: FilterPhase = { used: false, matching: null, added: 0 };
  let budget = maxBatches;
  const batches: Array<Record<string, number | string>> = [];
  // Is the filter market bigger than what the list holds? (DiscoLike's free count of the filter search.)
  const decide = (total: number, key: string) => ctx.step(key, async () => {
    const plain = filterSearchOf(plan.filters);
    let matching: number | null = null; let countNote = '';
    try { const r = await disco.count(plain); matching = r ? r.count : null; if (!r) countNote = 'not countable'; }
    catch (e) { if (e instanceof WaitError) throw e; countNote = `free count failed: ${String((e as Error).message ?? e).slice(0, 120)}`; }
    if (!lookalike) return { go: false, matching, skipped: '', countNote };
    if (countNote === 'not countable') return { go: false, matching, skipped: `the similarity search has no more matches and the plan has no filters to search by beyond the targeting text and example sites (${fmt(total)} companies pulled)`, countNote };
    if (matching !== null && matching <= total) return { go: false, matching, skipped: `DiscoLike has no more companies matching the filters (market used up: the filters match ~${fmt(matching)} companies and the list already has ${fmt(total)})`, countNote };
    return { go: true, matching, skipped: '', countNote };
  });
  // Lookalikes first, filters for volume (Alex, 2026-11-30: "It can use lookalikes, but you have to understand in
  // which circumstances it benefits and when it doesn't"). Lookalikes give the best fit and most Tier 1 while
  // they last; when they run out below the goal and the filter market is bigger, the (tuned) filters take over.
  // An earlier expand that already ran the lookalikes out = this press starts straight with the filters.
  const straight = lookalike ? await ctx.step('search-start', () => straightReason(ctx.db, listId, ctx.job.id)) : null;
  if (straight) {
    const c = await listCounts(ctx.db, listId);
    if (c.usable < target) {
      const d = await decide(c.total, 'filter-search-start');
      phase.matching = d.matching;
      phase.lookalikes = straight.lookalikes ?? { companies: c.total, tier1: c.tier1 };
      if (d.go) {
        searchPhase = 'filters'; phase.used = true; phase.straight = straight.why;
        await ctx.progress(statusBlock('Expanding companies · filter search', [['Why', straight.why], ['Now', `the filter search${d.matching !== null ? ` (~${fmt(d.matching)} companies match the filters)` : ''}; every company is still fit-checked`]]));
      } else if (d.skipped) {
        phase.skipped = d.skipped;
        // The filter market is used up too: the widened search is the last try (2026-12-02), else stop.
        if (widened) { searchPhase = 'widened'; phase.widened = { added: 0 }; } else { stop = 'exhausted'; budget = 0; }
      }
    }
  }
  for (let i = 0; i < budget; i++) {
    const now = await listCounts(ctx.db, listId);
    if (now.usable >= target) { stop = 'target'; break; }
    const b = start.startBatch + i;
    const viaFilters = searchPhase === 'filters';
    const viaWide = searchPhase === 'widened' && !!widened;
    const out = await ctx.step(`batch-${b}`, async () => {
      const have = await listCounts(ctx.db, listId);
      // Ask for enough that the expected cuts still leave the shortfall covered (+5%), so the
      // list doesn't creep to the target in many tiny batches. Rate floor 50%.
      const rate = Math.max(0.5, have.usableRate || 0.9);
      const want = Math.min(batchSize, Math.max(5, Math.ceil(((target - have.usable) / rate) * 1.05)));
      const prior = [...new Set([...(await listDomains(ctx.db, listId)), ...excluded])];
      if (prior.length > MAX_PRIOR_DOMAINS) throw new PermanentError(`the list already has ${prior.length} domains to exclude (limit ${MAX_PRIOR_DOMAINS})`);
      const queryId = await disco.exclusionList(`Lead List ${listId} expansion batch ${b}`, prior, ['lead-list-expansion', listId]);
      const base = viaWide ? widened! : viaFilters ? filterSearchOf(filtersNow) : filtersNow;
      const filters = { ...base, exclusion_query_id: [...new Set([...((base.exclusion_query_id as string[] | undefined) ?? []), queryId])] };
      const rows = await ctx.paid({
        scope: 'record', provider: 'discolike', callKey: `${viaWide ? 'expand-widened' : viaFilters ? 'expand-filters' : 'expand'}:${plan.hash}:${b}`, units: want,
        run: () => disco.discover(filters, want),
        dryRunResult: () => [],
      });
      const companies = rows.map(toCompany).filter((c) => c.domain);
      const { results, stats } = await checkCompaniesWithAi(ctx, brief, companies, criteria);
      const saved = await saveCompanies(ctx.db, listId, b, companies.map((company, k) => ({ company, fit: results[k] })));
      return { fit: stats, batch: b, search: viaWide ? 'widened' : viaFilters ? 'filters' : 'similarity', requested: want, pulled: rows.length, new: saved.inserted, alreadyInList: companies.length - saved.inserted, tier1: saved.tier1, tier2: saved.tier2, cut: saved.cut };
    }, { timeoutMs: 15 * 60_000 });
    const { fit, ...line } = out as typeof out & { fit?: FitRunStats };
    if (fit) for (const k of ['companies', 'fromCache', 'asked', 'calls', 'failedCalls', 'notChecked', 'tokensIn', 'tokensOut', 'estCostUsd', 'seconds', 'textCalls', 'textFound', 'textSeconds'] as const) fitTotal[k] += Number(fit[k]) || 0;
    if (fit) fitTotal.model = fit.model;
    batches.push(line);
    if (viaWide) phase.widened = { added: (phase.widened?.added ?? 0) + Number(out.new) };
    else if (viaFilters) phase.added += Number(out.new);
    await ctx.step(`mirror-${b}`, () => mirrorCompanies(ctx.db, sheets, listId));
    await tick(b, await listCounts(ctx.db, listId));
    if (Number(out.pulled) < Number(out.requested) || Number(out.new) === 0) {
      const rel = String(filtersNow.relevance ?? '');
      const c = await listCounts(ctx.db, listId);
      const below = c.usable < target;
      if (!below) { stop = 'target'; break; }
      if (!viaFilters && !viaWide && below && (rel === 'BALANCED' || rel === 'MAX_RELEVANCE')) {
        widenedRelevance = await ctx.step(`relevance-widen-${b}`, async () => rel);
        filtersNow = { ...filtersNow, relevance: 'MAX_COVERAGE' };
        await ctx.progress(statusBlock(`Expanding companies · search widened`, [['Why', `DiscoLike ran out of ${rel} matches at batch ${b}`], ['Now', 'continuing with MAX_COVERAGE (every company is still fit-checked)']]));
        continue;
      }
      if (!viaFilters && !viaWide && below) {
        // The similarity search is used up. Is the filter market bigger than what the list holds?
        const d = await decide(c.total, `filter-search-${b}`);
        phase.matching = d.matching;
        phase.lookalikes = { companies: c.total, tier1: c.tier1 };
        if (d.go) {
          searchPhase = 'filters'; phase.used = true;
          budget = i + 1 + Math.min(100, Math.ceil(Math.max(0, target - c.usable) / batchSize) * 2 + 2);
          await ctx.progress(statusBlock(`Expanding companies · filter search`, [['Why', `the similarity search ran out at ${fmt(c.total)} companies`], ['Now', `continuing with the filter search${d.matching !== null ? ` (~${fmt(d.matching)} companies match the filters)` : ''}; every company is still fit-checked`]]));
          continue;
        }
        if (d.skipped) phase.skipped = d.skipped;
      }
      // The lookalikes and the filter search are used up below the target: widen once (Alex 2026-12-02: Consumer Tech
      // ended at 757 companies against a TAM of 13,693, counted by the filters alone). The targeting text still ranks
      // them, the hard filters stay, every company is still fit-checked; only new companies are searched and paid for.
      if (widened && !viaWide && below) {
        searchPhase = 'widened'; phase.widened = { added: 0 };
        budget = i + 1 + Math.min(100, Math.ceil(Math.max(0, target - c.usable) / batchSize) * 2 + 2);
        await ctx.progress(statusBlock(`Expanding companies · search widened`, [['Why', `the lookalikes${phase.used ? ' and the filter search' : ''} ran out at ${fmt(c.total)} companies, below the ${fmt(target)} target`], ['Now', 'the targeting text only (no example sites or exact phrases), MAX_COVERAGE, same hard filters; every company is still fit-checked']]));
        continue;
      }
      stop = 'exhausted'; break;
    }
  }

  // Catch-up write: covers a batch saved just before a crash, whatever path a retry took.
  await ctx.step('mirror-final', () => mirrorCompanies(ctx.db, sheets, listId));
  const after = await listCounts(ctx.db, listId);
  const shortfall = Math.max(0, target - after.usable);
  const status = after.usableRate >= 0.8 ? 'Passed' : after.usableRate >= 0.7 ? 'Needs Review' : 'Failed';
  const marketExhausted = stop === 'exhausted';
  const why = stopText({ stop, target, usable: after.usable, total: after.total, lookalike, phase });
  const searchDecision = searchLine({ lookalike, target, usable: after.usable, phase });
  return {
    dryRun: false,
    target,
    list: { ...after, status },
    added: { companies: after.total - before.total, usable: after.usable - before.usable },
    batches,
    stoppedBecause: stop,
    marketExhausted,
    filterSearch: { used: phase.used, matching: phase.matching, added: phase.added, ...(phase.widened ? { widened: phase.widened } : {}), ...(phase.lookalikes ? { lookalikes: phase.lookalikes } : {}), ...(phase.straight ? { straight: phase.straight } : {}), ...(phase.skipped ? { skipped: phase.skipped } : {}) },
    searchDecision,
    ...(widenedRelevance ? { relevanceWidened: { from: widenedRelevance, to: 'MAX_COVERAGE' } } : {}),
    shortfall,
    aiFit: { ...fitTotal, estCostUsd: Math.round(fitTotal.estCostUsd * 100) / 100 },
    sheet: { url: `https://docs.google.com/spreadsheets/d/${sheet.sheetId}`, tab: sheet.tab },
    message: `${widenedRelevance ? `Search widened from ${widenedRelevance} to MAX_COVERAGE when the closer matches ran out. ` : ''}${after.usable} usable of ${after.total} companies (Tier 1 ${after.tier1}, Tier 2 ${after.tier2}, Cut ${after.cut}; ${Math.round(after.usableRate * 100)}% usable, ${status})${why ? `. ${why}` : ''}${fitTotal.companies ? `\n${fitStatsLine(fitTotal)}` : ''}\n${searchDecision}`,
  };
};
