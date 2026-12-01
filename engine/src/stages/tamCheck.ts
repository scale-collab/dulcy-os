// leadlist.tam: "Check TAM" in the campaign pipeline (Alex, 2026-11-28: "The TAM should be run after
// the filters and before the 100 companies, to make sure of the filter size").
//   1. read the list's saved filters (DiscoLike Company Filters JSON, what Generate filters wrote);
//   2. DiscoLike's FREE count of them, through the same code as the Check TAM button (bridge.tamAnswer);
//   3. one plain note: the TAM, and whether it is small for the soft size goal the filter stage used
//      (count x yield vs companies needed, the filter stage's own rule);
//   4. write TAM Check JSON in the button's shape (HQ and the Airtable TAM Finder show it the same way).
// Never blocks: a failed count is written as status "error" with the reason and the job still
// succeeds, so the pipeline goes on to the sample (the filter stage already widens a small plan).
// Free in every mode: no credits, no paid call. Like the button (which answers in dry run too), it
// writes only this list's TAM Check field, an internal status field.
import type { Stage } from './index.js';
import { PermanentError, RetryableError, WaitError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { F, LEAD_LISTS, tamAnswer, tamRequest } from '../airtable/bridge.js';
import { checkSignals, signalsLine, type SignalSpec } from '../leadlist/signals.js';

/** The filter stage's sizing for this list (its job result `sizing`); all optional. */
export interface TamSizing { leadGoal?: number; companiesNeeded?: number; countYield?: number; enough?: boolean | null; widened?: string[] }
interface TamInput { planId?: number; filtersJobId?: number; requestId?: string; sizing?: TamSizing; signals?: SignalSpec[] }

const fmt = (x: number) => Math.round(x).toLocaleString('en-US');

/** The one-line note for a TAM answer. Pure. */
export function tamNote(out: Record<string, unknown>, sizing?: TamSizing): { note: string; small: boolean | null } {
  if (out.status !== 'complete') return { note: `TAM check failed: ${String(out.message ?? 'unknown error')} The sample runs anyway.`, small: null };
  const count = Number(out.count);
  const need = Number(sizing?.companiesNeeded);
  if (!(need > 0)) return { note: `TAM ${fmt(count)} companies.`, small: null };
  const yieldShare = Number(sizing?.countYield) > 0 ? Number(sizing!.countYield) : 0.6;
  const real = Math.round(count * yieldShare);
  const goal = `Goal ~${fmt(need)} companies${Number(sizing?.leadGoal) > 0 ? ` (${fmt(Number(sizing!.leadGoal))} leads)` : ''}.`;
  if (real >= need) return { note: `TAM ${fmt(count)} companies (~${fmt(real)} real) — big enough. ${goal}`, small: false };
  const widened = (sizing?.widened?.length ?? 0) > 0 || sizing?.enough === false;
  return { note: `TAM ${fmt(count)} companies (~${fmt(real)} real) — small; ${widened ? 'filters were widened as far as allowed' : 'below the size goal'}. ${goal}`, small: true };
}

export const tamCheckStage: Stage = async (ctx) => {
  const input = (ctx.job.input ?? {}) as TamInput;
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const listId = ctx.job.record_id;
  if (!/^rec[A-Za-z0-9]{14}$/.test(listId)) throw new PermanentError(`"${listId}" is not a Lead Lists record ID`);
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const disco = createDiscoLikeClient({ apiKey: cfg.discoLikeApiKey, baseUrl: cfg.discoLikeBaseUrl });

  const answer = await ctx.step('count', async () => {
    const rec = await at.get(LEAD_LISTS, listId, [F.filtersJson]);
    if (!rec) throw new PermanentError(`Lead List ${listId} was not found`);
    const source = String(rec.fields[F.filtersJson] ?? '').trim();
    const snap = tamRequest(source, input.requestId ?? `engine-${ctx.job.id}`);
    try { return await tamAnswer(disco, snap); } catch (e) {
      // Never blocks: a rate limit or a network error is the reason on the card, not a wait.
      if (!(e instanceof WaitError || e instanceof RetryableError)) throw e;
      return { version: 1, requestId: snap.requestId, requestedAt: snap.requestedAt, source, checkedAt: new Date().toISOString(), status: 'error', message: `The free count did not answer (${String((e as Error).message).slice(0, 160)}).` };
    }
  });
  const { note, small } = tamNote(answer, input.sizing);
  // Scout checks the targeting is real (Alex 2026-11-30): each signal the plan names, against the filters and the free count.
  const specs = Array.isArray(input.signals) ? input.signals.filter((s) => s && typeof s.key === 'string') : [];
  const signals = specs.length ? await ctx.step('signals', async () => {
    let filters: Record<string, unknown> | null = null;
    try { const f = JSON.parse(String(answer.source ?? '')); filters = f && typeof f === 'object' && !Array.isArray(f) ? f : null; } catch { /* not JSON: UNKNOWN below */ }
    const total = answer.status === 'complete' ? Number(answer.count) : null;
    return checkSignals(specs, filters, total, async (f) => {
      try { return (await disco.count(f))?.count ?? null; } catch (e) { if (e instanceof WaitError || e instanceof RetryableError) return null; throw e; }
    });
  }) : [];
  const out = { ...answer, notes: [note], ...(signals.length ? { signals } : {}) };
  await ctx.step('write', () => at.update(LEAD_LISTS, listId, { [F.tamCheck]: JSON.stringify(out) }));
  return {
    dryRun: ctx.dryRun, status: answer.status, count: answer.status === 'complete' ? Number(answer.count) : null, small,
    planId: input.planId ?? null, filtersJobId: input.filtersJobId ?? null, message: signals.length ? `${note} ${signalsLine(signals)}` : note, signals,
  };
};
