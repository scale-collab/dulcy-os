// AI spend (Alex 2026-12-04): "if I can see Atlas is using a certain amount… Ledger could report that to me".
// Every Claude API call the engine makes is recorded here (providers/claude.ts → setUsageSink): which agent,
// which job, which model, and the token counts the API returned. No prompt or answer text is kept.
// Ledger's weekly money report adds one section: this week, month so far, a month-end estimate, and the
// split by agent and by job. No cap and no daily alert (Alex: "13 doesn't need to be a hard number… just
// at the end of the week").
//   • Dollars are the engine's own estimate from the list prices below, not Anthropic's invoice. They cover
//     only the engine's calls (Claude Code sessions and scheduled tasks run on the Ultra plan, not here).
//   • Prices are per 1M tokens (Anthropic list prices, 2026-12). Cache writes use the 1-hour cache (2× input),
//     which is what providers/claude.ts asks for. An unknown model is priced as Opus (never under-reported).
import type { Db } from '../db/pool.js';
import type { ClaudeUsage, UsageRecord } from '../providers/claude.js';

export interface ModelPrice { input: number; output: number; cacheRead: number; cacheWrite: number }
export const MODEL_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.2 },
};
/** Web search: $10 per 1,000 searches. */
export const WEB_SEARCH_USD = 0.01;

/** The list price for a model id (dated or suffixed ids match their family; unknown → Opus). Pure. */
export function priceOf(model: string): ModelPrice {
  const m = String(model ?? '').toLowerCase();
  const key = Object.keys(MODEL_PRICES).find((k) => m === k || m.startsWith(`${k}-`) || m.startsWith(`${k}[`));
  return MODEL_PRICES[key ?? 'claude-opus-5-5'];
}

/** Dollars for one call's (or a sum of calls') tokens. Pure. */
export function costOf(model: string, u: ClaudeUsage, webSearches = 0): number {
  const p = priceOf(model);
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6 + webSearches * WEB_SEARCH_USD;
}

/** The recorder providers/claude.ts calls after every answer (main.ts and cli.ts install it). Never throws. */
export function aiUsageSink(db: Db) {
  return async (r: UsageRecord) => {
    try {
      await db.query(
        `INSERT INTO ai_usage (agent, job, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, web_searches) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [r.agent.slice(0, 40), r.job.slice(0, 80), r.model.slice(0, 80), r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.webSearches],
      );
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', message: 'ai usage not recorded', err: String(e).slice(0, 200) }));
    }
  };
}

export interface AiSpend {
  week: number;
  month: number;
  /** Month-end estimate from the daily rate so far (null under 1 full day of data). */
  monthEnd: number | null;
  /** First recorded call (ISO) when tracking started this month; null when it covers the whole month. */
  since: string | null;
  byAgent: { agent: string; usd: number }[];
  byJob: { agent: string; job: string; usd: number }[];
  byModel: { model: string; usd: number }[];
}

const DAY = 86_400_000;
/** Midnight ET on the 1st of now's month, as UTC ms (EST/EDT handled by the offset at that date). */
function etMonthStart(now: Date): number {
  const ymd = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const guess = Date.parse(`${ymd.slice(0, 8)}01T05:00:00Z`);
  const h = Number(new Date(guess).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })) % 24;
  return guess - h * 3_600_000;
}
function daysInEtMonth(now: Date): number {
  const [y, m] = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

type Row = { agent: string; job: string; model: string; input: number; output: number; cache_read: number; cache_write: number; searches: number; in_week: boolean };

/** Sum rows into the report numbers. Pure (tested with fixed rows). */
export function summarizeAiSpend(rows: Row[], now: Date, firstAt: Date | null): AiSpend {
  const usd = (r: Row) => costOf(r.model, { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) }, Number(r.searches));
  const add = <K extends string>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v);
  let month = 0; let week = 0;
  const agents = new Map<string, number>(); const jobs = new Map<string, number>(); const models = new Map<string, number>();
  for (const r of rows) {
    const v = usd(r);
    month += v; if (r.in_week) week += v;
    add(agents, r.agent, v); add(jobs, `${r.agent}\u0000${r.job}`, v); add(models, r.model, v);
  }
  const start = etMonthStart(now);
  const from = firstAt && firstAt.getTime() > start ? firstAt.getTime() : start;
  const days = (now.getTime() - from) / DAY;
  const left = Math.max(0, (start + daysInEtMonth(now) * DAY - now.getTime()) / DAY);
  const sorted = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  return {
    week, month,
    monthEnd: days >= 1 ? month + (month / days) * left : null,
    since: firstAt && firstAt.getTime() > start ? firstAt.toISOString() : null,
    byAgent: sorted(agents).map(([agent, v]) => ({ agent, usd: v })),
    byJob: sorted(jobs).map(([k, v]) => { const [agent, job] = k.split('\u0000'); return { agent, job, usd: v }; }),
    byModel: sorted(models).map(([model, v]) => ({ model, usd: v })),
  };
}

/** This month's recorded calls (ET), grouped, plus whether each group is in the last 7 days. */
export async function aiSpend(db: Db, now = new Date()): Promise<AiSpend> {
  const start = new Date(etMonthStart(now));
  const weekFrom = new Date(now.getTime() - 7 * DAY);
  const rows = (await db.query(
    `SELECT agent, job, model, sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output,
            sum(cache_read_tokens)::bigint AS cache_read, sum(cache_write_tokens)::bigint AS cache_write,
            sum(web_searches)::bigint AS searches, (at >= $2) AS in_week
       FROM ai_usage WHERE at >= $1 AND at <= $3
      GROUP BY agent, job, model, (at >= $2)`, [start, weekFrom, now])).rows as Row[];
  // The week can reach into last month: add those calls to the week only.
  const early = weekFrom < start ? (await db.query(
    `SELECT agent, job, model, sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output,
            sum(cache_read_tokens)::bigint AS cache_read, sum(cache_write_tokens)::bigint AS cache_write,
            sum(web_searches)::bigint AS searches
       FROM ai_usage WHERE at >= $1 AND at < $2 GROUP BY agent, job, model`, [weekFrom, start])).rows as Row[] : [];
  const first = (await db.query(`SELECT min(at) AS at FROM ai_usage`)).rows[0]?.at ?? null;
  const s = summarizeAiSpend(rows, now, first ? new Date(first) : null);
  for (const r of early) s.week += costOf(r.model, { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) }, Number(r.searches));
  return s;
}

const money = (v: number) => `$${v < 10 ? v.toFixed(2) : Math.round(v).toLocaleString('en-US')}`;

/** Ledger's report lines (Slack mrkdwn). Pure. */
export function aiSpendLines(s: AiSpend | undefined): string[] {
  if (!s) return [];
  if (s.month === 0 && s.week === 0) return ['*AI (Claude API):* nothing recorded yet'];
  const since = s.since ? ` (tracking since ${new Date(s.since).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })})` : '';
  const agents = s.byAgent.filter((a) => a.usd >= 0.01).slice(0, 8).map((a) => `${a.agent} ${money(a.usd)}`);
  const jobs = s.byJob.filter((j) => j.usd >= 0.01).slice(0, 4).map((j) => `${j.agent} ${j.job} ${money(j.usd)}`);
  // One per line (Alex 2026-12-04: "can it be spaced vertically? Echo $50 / Atlas $100").
  return [
    `*AI (Claude API):* this week ${money(s.week)} · month so far ${money(s.month)}${s.monthEnd !== null ? ` · about ${money(s.monthEnd)} by month end` : ''}${since}`,
    ...(agents.length ? ['By agent (month):', ...agents] : []),
    ...(jobs.length ? ['Biggest jobs:', ...jobs] : []),
  ];
}
