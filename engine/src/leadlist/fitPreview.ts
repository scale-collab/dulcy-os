// Fit-check preview on real data (Alex 2026-12-09: test the AI fit check on a real list before it touches any list).
// Runs the AI fit check (homepage text + AI, answers kept per brief) on a list's ALREADY SAVED companies and reports
// what WOULD change. It writes nothing to the list: no tier, no sheet, no Airtable. It may fill the two caches
// (lead_company_fit answers and lead_company_text homepage text), so a later real refit reuses them (no second spend).
// CLI: `node dist/src/cli.js fit-preview --list <Lead List record ID> [--limit N|all]` (default 1,000 companies).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { JobContext } from '../context.js';
import type { Filters } from './filters.js';
import { normDomain, tierOf, type Company, type FitCriteria } from './fit.js';
import { checkCompaniesWithAi, fitStatsLine, type FitBrief, type FitRunStats } from './aiFit.js';
import { profileCriteria } from './profile.js';
import { loadProfile } from './profileStore.js';

export const PREVIEW_DEFAULT_LIMIT = 1000;

export interface PreviewInput extends FitBrief { filters?: Filters; excludedDomains?: string[]; fit?: FitCriteria }
export interface PreviewResult {
  checked: number; total: number;
  before: Record<string, number>; after: Record<string, number>;
  moves: Record<string, number>; cuts: { domain: string; name: string; reason: string }[];
  stats: FitRunStats; profile: boolean;
}

/** A context for a CLI preview: no job row, no step checkpoints; AI calls run directly (bounded by --limit). */
export function previewCtx(db: Db, cfg: Config, listId: string): JobContext {
  return {
    db, cfg, dryRun: false,
    job: { id: 0, kind: 'leadlist.fitpreview', record_id: listId, client_id: null, input: {}, status: 'running', attempts: 1, max_attempts: 1 },
    paid: (c: { run: () => Promise<unknown> }) => c.run(),
    step: (_k: string, fn: () => Promise<unknown>) => fn(),
    progress: async () => {},
    log: async (message: string, data: Record<string, unknown> = {}, level = 'info') => { if (level !== 'info') console.error(`${level}: ${message} ${JSON.stringify(data)}`); },
  } as unknown as JobContext;
}

const count = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => { m[x] = (m[x] ?? 0) + 1; return m; }, {});

/** Run the AI check on the saved companies (first `limit`, oldest batch first) and compare with the saved tiers. */
export async function fitPreview(ctx: JobContext, listId: string, input: PreviewInput, limit: number | null = PREVIEW_DEFAULT_LIMIT): Promise<PreviewResult> {
  const total = Number((await ctx.db.query(`SELECT count(*)::int AS n FROM lead_companies WHERE list_id=$1`, [listId])).rows[0]?.n ?? 0);
  const rows = (await ctx.db.query(
    `SELECT domain, tier, data FROM lead_companies WHERE list_id=$1 ORDER BY batch, domain${limit ? ' LIMIT $2' : ''}`,
    limit ? [listId, limit] : [listId],
  )).rows;
  const stored = await loadProfile(ctx, listId);
  const excluded = (input.excludedDomains ?? []).map(normDomain);
  const base: FitCriteria = stored ? profileCriteria(stored.profile, input.filters ?? {}, excluded) : { countries: [], excludedDomains: excluded };
  const criteria = { ...base, ...(input.fit ?? {}) };
  const companies = rows.map((r) => ({ ...(r.data as Company), domain: r.domain as string }));
  const { results, stats } = await checkCompaniesWithAi(ctx, { clientContext: input.clientContext, thesis: input.thesis, targeting: input.targeting }, companies, criteria);
  const after = results.map((x) => tierOf(x.decision));
  const before = rows.map((r) => String(r.tier ?? 'none'));
  const cuts = results.map((x, i) => ({ x, i })).filter(({ x }) => x.decision === 'drop').slice(0, 20)
    .map(({ x, i }) => ({ domain: x.domain || companies[i].domain, name: String(companies[i].name ?? ''), reason: x.reasons[0] ?? '' }));
  return {
    checked: rows.length, total, before: count(before), after: count(after),
    moves: count(before.map((b, i) => `${b} → ${after[i]}`).filter((_, i) => before[i] !== after[i])),
    cuts, stats, profile: !!stored,
  };
}

/** The plain report the CLI prints. Pure. */
export function previewReport(r: PreviewResult, listId: string): string {
  const n = (x: number | undefined) => (x ?? 0).toLocaleString('en-US');
  const tiers = (m: Record<string, number>) => `Tier 1 ${n(m['Tier 1'])} · Tier 2 ${n(m['Tier 2'])} · Cut ${n(m.Cut)}`;
  const moves = Object.entries(r.moves).sort((a, b) => b[1] - a[1]);
  const s = r.stats;
  return [
    `Fit preview for ${listId}: ${n(r.checked)} of ${n(r.total)} saved companies checked (nothing written to tiers, sheets or Airtable).`,
    `New (AI):   ${tiers(r.after)}`,
    `Saved now:  ${tiers(r.before)}`,
    `Changes: ${moves.length ? moves.map(([k, v]) => `${k}: ${n(v)}`).join(' · ') : 'none'}`,
    `Time: ${Math.round(s.seconds)}s. AI: ${s.calls} calls (${s.model}), ${n(s.tokensIn)} tokens in / ${n(s.tokensOut)} out, est. $${s.estCostUsd.toFixed(4)}; ${n(s.fromCache)} answers reused from the cache.`,
    `Homepage text: ${n(s.textCalls)} DiscoLike calls, text for ${n(s.textFound)} companies, ${Math.round(s.textSeconds)}s.${s.notChecked ? ` Not checked (AI unavailable): ${n(s.notChecked)}.` : ''}`,
    r.profile ? '' : 'Note: no saved list profile, so only the client exclusions and the input hard facts were applied.',
    fitStatsLine(s),
    '',
    `Sample cuts (${r.cuts.length}):`,
    ...r.cuts.map((c) => `- ${c.domain}${c.name ? ` (${c.name})` : ''}: ${c.reason}`),
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
}
