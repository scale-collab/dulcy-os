// Expand Companies past the similarity search (Alex, 2026-11-30, live list recrDyCWeW4DvP2tu):
// the lookalike search (icp_text / example domains, even at MAX_COVERAGE) stopped at 2,533 companies
// while the same filters matched ~31,854 in Check TAM, and the card said "TAM used up". It was not.
// When the similarity search runs out, Expand goes on with the plain FILTER search: the same filters
// as Check TAM (phrase_match, country, ranges, categories, negations, tech_stack...) without the
// lookalike parts. Pure helpers; the stage does the calls.
import type { Filters } from './filters.js';

/** The parts of a plan that make DiscoLike rank by similarity (and stop where the fit drops). */
export const LOOKALIKE_KEYS = ['icp_text', 'icp_prompt', 'domain', 'relevance', 'min_similarity', 'auto_icp_text', 'auto_phrase_match'] as const;

const present = (v: unknown) => v !== undefined && v !== null && v !== '' && (!Array.isArray(v) || v.length > 0);

/** True when the plan is a similarity (lookalike) search: targeting text or example domains. Pure. */
export function isLookalike(f: Filters): boolean {
  return present(f.icp_text) || present(f.icp_prompt) || present(f.domain);
}

/** The same plan as a plain filter search (what Check TAM counts): the lookalike parts removed. Pure. */
export function filterSearchOf(f: Filters): Filters {
  const out: Filters = { ...f };
  for (const k of LOOKALIKE_KEYS) delete out[k];
  return out;
}

/**
 * The widened search (Alex 2026-12-02: Consumer Tech found 757 companies while Check TAM counted 13,693, because the TAM
 * is counted by the filters alone): the plan's targeting text still ranks the companies (so they stay on topic), but the
 * example (lookalike) domains and the exact phrase matches are dropped, at MAX_COVERAGE. Every hard filter stays
 * (country, revenue, employees, categories, negations, footprint). null = nothing to widen (no targeting text, or
 * neither domains nor phrases to drop). Pure.
 */
export function widenedSearchOf(f: Filters): Filters | null {
  if (!present(f.icp_text) || !(present(f.domain) || present(f.phrase_match))) return null;
  const out: Filters = { ...f, relevance: 'MAX_COVERAGE' };
  for (const k of ['domain', 'phrase_match', 'icp_prompt', 'auto_icp_text', 'auto_phrase_match', 'min_similarity']) delete out[k];
  return out;
}

const n = (x: number) => Math.round(x).toLocaleString('en-US');

export type ExpandStop = 'target' | 'exhausted' | 'batch-limit';
export interface FilterPhase {
  /** The filter search ran (the similarity search had run out first). */
  used: boolean;
  /** Companies matching the filters (DiscoLike's free count, same as Check TAM); null = not counted. */
  matching: number | null;
  /** New companies the filter search added. */
  added: number;
  /** Why the filter search did not run, when it did not. */
  skipped?: string;
  /** Started with the filter search because an earlier expand already used the lookalikes up (the reason). */
  straight?: string;
  /** What the lookalikes (similarity search) gave this list when the filter search took over. */
  lookalikes?: { companies: number; tier1: number };
  /** The widened search ran (targeting text only, no example domains / phrases): new companies it added. */
  widened?: { added: number };
}

/**
 * The one-line lookalike decision for the engine message (Alex, 2026-11-30: "It can use lookalikes, but you have
 * to understand in which circumstances it benefits and when it doesn't"). Lookalikes first for the best fit;
 * when they cannot reach the goal and the filter market is bigger, the tuned filters for volume. Pure.
 */
export function searchLine(o: { lookalike: boolean; target: number; usable: number; phase: FilterPhase }): string {
  if (!o.lookalike) return `Filter search only (no lookalike text or example sites in the plan); goal ${n(o.target)} usable companies.`;
  const l = o.phase.lookalikes;
  const gave = l ? `Lookalikes gave ${n(l.companies)} (Tier 1 ${n(l.tier1)})` : 'Lookalikes';
  const market = o.phase.matching !== null ? ` (~${n(o.phase.matching)} match the filters)` : '';
  const wide = o.phase.widened ? `; then widened (targeting text only, no example sites or exact phrases): +${n(o.phase.widened.added)}` : '';
  if (o.phase.used) return `${gave}${o.phase.straight ? ', used up on an earlier expand' : ''}; goal ${n(o.target)} → continued with filters${market}${wide}.`;
  if (o.phase.widened) return `${gave}; goal ${n(o.target)}${wide}.`;
  if (o.phase.skipped) return `${gave}; goal ${n(o.target)} → no filter search: ${o.phase.skipped}.`;
  if (o.usable >= o.target) return `Lookalikes reached the goal (${n(o.usable)} usable of ${n(o.target)}) → no filter search needed.`;
  return `Lookalikes so far; goal ${n(o.target)}.`;
}

/**
 * The honest "why it stopped" part of the Expand message. "Exhausted" / "market used up" is said only
 * when the filter search is used up too (or the filters match no more than the list holds). Pure.
 */
export function stopText(o: { stop: ExpandStop; target: number; usable: number; total: number; lookalike: boolean; phase: FilterPhase }): string {
  const short = Math.max(0, o.target - o.usable);
  const of = o.phase.matching !== null ? ` of ~${n(o.phase.matching)} companies matching the filters (DiscoLike's free count)` : '';
  const wide = o.phase.widened ? ` The widened search (no example sites or exact phrases) added ${n(o.phase.widened.added)}.` : '';
  if (o.stop === 'target') return o.phase.used ? `The filter search added ${n(o.phase.added)} companies (${n(o.total)} pulled${of}).${wide}` : wide.trim();
  if (o.stop === 'batch-limit') return `${n(short)} short of the ${n(o.target)} target for now: ${n(o.total)} companies pulled${of}. Not exhausted: press Expand Companies again to continue (only new companies are searched).`;
  // exhausted
  if (o.phase.skipped && !o.phase.widened) return `${n(short)} short of the ${n(o.target)} target: ${o.phase.skipped}.`;
  return `${n(short)} short of the ${n(o.target)} target: DiscoLike has no more companies matching the filters (market used up: ${n(o.total)} companies pulled${of}${o.lookalike ? `; the similarity search ran out first, then the filter search${o.phase.widened ? ', then the widened search' : ''}` : ''}).`;
}
