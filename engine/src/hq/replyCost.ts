// Echo's AI cost per reply handled (Alex 2026-11-29): the pricing calculator's reply-handling line was the
// sheet's $1 RevReply cost per interested lead. Dulcy now handles replies itself (Echo), so the line is
// Dulcy's own cost: the Claude tokens of Echo's drafts and follow-ups, measured from real use.
//   - Recording: every Echo Claude call (first-reply drafts, follow-ups, rewrites) stores its input / output /
//     cache tokens in echo_ai_usage (providers/claude.ts onUsage; sean.ts, followups.ts). No prompt text, no reply.
//   - The number: the last 30 days' token cost of all Echo calls ÷ the first-reply drafts in those 30 days
//     (follow-ups and rewrites are part of handling a reply, so they are in the cost, not in the count).
//   - Prices: per million tokens from the engine config (CLAUDE_PRICE_*_PER_MTOK). Never guessed: a price
//     that is needed and missing leaves the cost UNKNOWN and names the value to set.
//   - Until 20 drafts are recorded the cost is "UNKNOWN (measuring since <date>)".
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { ClaudeUsage } from '../providers/claude.js';

export type EchoCallKind = 'reply' | 'followup' | 'redo';
export const REPLY_COST = { days: 30, minSamples: 20 } as const;

/** One Echo Claude call's tokens. Never throws (a recording problem never breaks a draft). */
export async function recordEchoUsage(db: Db, kind: EchoCallKind, jobId: number | null, u: ClaudeUsage): Promise<void> {
  try {
    await db.query(`INSERT INTO echo_ai_usage (kind, job_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES ($1,$2,$3,$4,$5,$6)`,
      [kind, jobId, u.input, u.output, u.cacheRead, u.cacheWrite]);
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'echo usage not recorded', err: String(e).slice(0, 200) }));
  }
}

export interface TokenTotals { calls: number; replies: number; input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ReplyCost {
  /** Dollars per reply handled; null = UNKNOWN. */
  value: number | null;
  /** Why it is UNKNOWN ('' when there is a value). */
  unknown: string;
  /** In words: what it is made of (shown under the average). */
  note: string;
  samples: number; since: string;
}
type Prices = Config['claudePrices'];
const ENV: Record<keyof Prices, string> = { input: 'CLAUDE_PRICE_INPUT_PER_MTOK', output: 'CLAUDE_PRICE_OUTPUT_PER_MTOK', cacheRead: 'CLAUDE_PRICE_CACHE_READ_PER_MTOK', cacheWrite: 'CLAUDE_PRICE_CACHE_WRITE_PER_MTOK' };
const md = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', year: 'numeric' }) : '');

/**
 * The cost per reply handled from the token totals. Pure. since = when recording started (ISO).
 * A price is needed for every kind of token that was used; input and output always.
 */
export function replyCostOf(t: TokenTotals, prices: Prices, since: string): ReplyCost {
  const base = { samples: t.replies, since };
  const measuring = `measuring since ${md(since) || 'the next Echo draft'}`;
  if (t.replies < REPLY_COST.minSamples) return { ...base, value: null, unknown: `${measuring}: ${t.replies} of ${REPLY_COST.minSamples} drafts recorded`, note: '' };
  const needed: (keyof Prices)[] = ['input', 'output', ...(t.cacheRead > 0 ? ['cacheRead' as const] : []), ...(t.cacheWrite > 0 ? ['cacheWrite' as const] : [])];
  const missing = needed.filter((k) => prices[k] === undefined);
  if (missing.length) return { ...base, value: null, unknown: `the Claude price is not in the engine config: set ${missing.map((k) => ENV[k]).join(', ')} (dollars per million tokens)`, note: '' };
  const p = (k: keyof Prices) => prices[k] ?? 0;
  const dollars = (t.input * p('input') + t.output * p('output') + t.cacheRead * p('cacheRead') + t.cacheWrite * p('cacheWrite')) / 1_000_000;
  const value = Math.round((dollars / t.replies) * 10_000) / 10_000;
  return {
    ...base, value, unknown: '',
    note: `Echo's AI cost, last ${REPLY_COST.days} days: $${dollars.toFixed(2)} for ${t.calls.toLocaleString('en-US')} Claude calls (drafts, follow-ups, rewrites) ÷ ${t.replies.toLocaleString('en-US')} replies drafted`,
  };
}

/** Echo's cost per reply handled over the last 30 days (reads echo_ai_usage). */
export async function echoReplyCost(db: Db, prices: Prices, now = Date.now()): Promise<ReplyCost> {
  const from = new Date(now - REPLY_COST.days * 86_400_000).toISOString();
  const [tot, start] = await Promise.all([
    db.query(`SELECT count(*) FILTER (WHERE kind <> 'start')::int AS calls, count(*) FILTER (WHERE kind = 'reply')::int AS replies,
      coalesce(sum(input_tokens),0)::bigint AS input, coalesce(sum(output_tokens),0)::bigint AS output,
      coalesce(sum(cache_read_tokens),0)::bigint AS cache_read, coalesce(sum(cache_write_tokens),0)::bigint AS cache_write
      FROM echo_ai_usage WHERE created_at >= $1`, [from]),
    db.query(`SELECT min(created_at) AS at FROM echo_ai_usage`),
  ]);
  const r = tot.rows[0];
  const since = start.rows[0]?.at ? new Date(start.rows[0].at).toISOString() : '';
  return replyCostOf({ calls: Number(r.calls), replies: Number(r.replies), input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) }, prices, since);
}
