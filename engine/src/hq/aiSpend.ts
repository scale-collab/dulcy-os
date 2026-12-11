// AI spend (Alex 2026-12-04): "if I can see Atlas is using a certain amount… Ledger could report that to me".
// Every Claude API call the engine makes is recorded here (providers/claude.ts → setUsageSink): which agent,
// which job, which model, and the token counts the API returned. No prompt or answer text is kept.
// OpenAI too (Alex 2026-12-11, after Riley said "engine: no GPT calls": he was once billed ~$8,000 by OpenAI):
// providers/openai.ts → setOpenAiUsageSink records chat, Responses (images made, web searches), speech to text
// (seconds) and text to speech (characters) the same way.
// Ledger's weekly money report adds one section: this week, month so far, a month-end estimate, Claude vs OpenAI,
// and the split by agent and by job.
// Daily alert (Alex 2026-12-11, replaces "no daily alert" of 2026-12-04): when today's (ET) total passes
// AI_SPEND_ALERT_USD (default $40), ONE Ledger report a day in HQ naming the top agents and jobs. No call, no text.
//   • Dollars are the engine's own estimate from the list prices below, not the providers' invoices. They cover
//     only the engine's calls (Claude Code sessions and scheduled tasks run on the Ultra plan, not here).
//   • Prices are per 1M tokens. Claude: Anthropic list prices, 2026-12; cache writes use the 1-hour cache (2× input),
//     which is what providers/claude.ts asks for. An unknown Claude model is priced as Opus (never under-reported).
//   • OpenAI: marked estimates where the exact price is not known here (check platform.openai.com/pricing); an unknown
//     OpenAI model is priced as gpt-5.6, never as 0. OpenAI charges nothing extra for cache writes (cacheWrite = input).
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { ClaudeUsage, UsageRecord } from '../providers/claude.js';
import { saveReport } from './reports.js';

export interface ModelPrice {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  /** Dollars per image made (image models). */
  image?: number;
  /** Dollars per second of audio heard, used only when the API gave no token counts (speech to text). */
  audioSecond?: number;
  /** Dollars per character read aloud (text to speech: the API returns no usage block). */
  character?: number;
}
export const MODEL_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.2 },
  // OpenAI. Estimate, check platform.openai.com/pricing: conservative (rounded up), never 0.
  'gpt-5.6': { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }, // estimate, check platform.openai.com/pricing
  'gpt-5.6-luna': { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }, // estimate (priced as gpt-5.6 until known), check platform.openai.com/pricing
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.75 }, // estimate, check platform.openai.com/pricing
  'gpt-image-2': { input: 10, output: 40, cacheRead: 2.5, cacheWrite: 10, image: 0.25 }, // estimate: about $0.25 per high-quality 1536x864 image, check platform.openai.com/pricing
  'gpt-4o-mini-tts': { input: 0.6, output: 12, cacheRead: 0.6, cacheWrite: 0.6, character: 0.00002 }, // estimate: about $0.015 a spoken minute = $20 per 1M characters, check platform.openai.com/pricing
  'gpt-4o-mini-transcribe': { input: 1.25, output: 5, cacheRead: 1.25, cacheWrite: 1.25, audioSecond: 0.00005 }, // estimate: about $0.003 a minute, check platform.openai.com/pricing
};
/** Web search: $10 per 1,000 searches (Claude; OpenAI's web search tool is priced the same here, an estimate). */
export const WEB_SEARCH_USD = 0.01;
/** An image made through the Responses image tool, whatever model wrote the request (gpt-image-2's estimate). */
export const IMAGE_USD = MODEL_PRICES['gpt-image-2'].image!;
const CLAUDE_FALLBACK = 'claude-opus-5-5';
const OPENAI_FALLBACK = 'gpt-5.6';

export type Provider = 'Claude' | 'OpenAI';
/** Which company a model id belongs to (claude-… = Claude; everything else the engine calls is OpenAI). Pure. */
export const providerOf = (model: string): Provider => (/^claude/i.test(String(model ?? '').trim()) ? 'Claude' : 'OpenAI');

/** The list price for a model id (dated or suffixed ids match their family, longest name first; unknown Claude → Opus,
 *  unknown OpenAI → gpt-5.6). Pure. */
export function priceOf(model: string): ModelPrice {
  const m = String(model ?? '').toLowerCase().trim();
  const key = Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length).find((k) => m === k || m.startsWith(`${k}-`) || m.startsWith(`${k}[`));
  return MODEL_PRICES[key ?? (providerOf(m) === 'Claude' ? CLAUDE_FALLBACK : OPENAI_FALLBACK)];
}

/** What a call made besides tokens (OpenAI): images, audio seconds, characters spoken. */
export interface UsageExtras { images?: number; seconds?: number; characters?: number }

/** Dollars for one call's (or a sum of calls') tokens, searches, images, audio and speech. Pure. */
export function costOf(model: string, u: ClaudeUsage, webSearches = 0, x: UsageExtras = {}): number {
  const p = priceOf(model);
  const tokens = (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6;
  const n = (v: unknown) => (Number(v) > 0 ? Number(v) : 0);
  // Audio seconds only when the API gave no token counts (older transcription answers): never both.
  const audio = u.input + u.output + u.cacheRead === 0 ? n(x.seconds) * (p.audioSecond ?? 0) : 0;
  return tokens + webSearches * WEB_SEARCH_USD + n(x.images) * (p.image ?? IMAGE_USD) + audio + n(x.characters) * (p.character ?? 0);
}

/** One recorded call: a Claude record, or an OpenAI one with its extras. */
export type AiUsageRecord = UsageRecord & UsageExtras;

/** The recorder providers/claude.ts and providers/openai.ts call after every answer (main.ts and cli.ts install it). Never throws. */
export function aiUsageSink(db: Db) {
  return async (r: AiUsageRecord) => {
    try {
      await db.query(
        `INSERT INTO ai_usage (agent, job, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, web_searches, images, audio_seconds, characters) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [r.agent.slice(0, 40), r.job.slice(0, 80), r.model.slice(0, 80), r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.webSearches,
          Math.max(0, Math.round(Number(r.images) || 0)), Math.max(0, Number(r.seconds) || 0), Math.max(0, Math.round(Number(r.characters) || 0))],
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
  /** Claude vs OpenAI (Alex 2026-12-11), this week and month so far; both always listed. */
  byProvider: { provider: Provider; week: number; month: number }[];
  byAgent: { agent: string; usd: number }[];
  byJob: { agent: string; job: string; usd: number }[];
  byModel: { model: string; usd: number }[];
}

const DAY = 86_400_000;
/** Midnight ET of an ET calendar day "YYYY-MM-DD", as UTC ms (EST/EDT handled by the offset at that date). */
function etMidnight(ymd: string): number {
  const guess = Date.parse(`${ymd}T05:00:00Z`);
  const h = Number(new Date(guess).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })) % 24;
  return guess - h * 3_600_000;
}
/** Today's ET date, "YYYY-MM-DD". */
export const etYmd = (now: Date) => now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
/** Midnight ET today, as UTC ms. */
export const etDayStart = (now: Date) => etMidnight(etYmd(now));
/** Midnight ET on the 1st of now's month, as UTC ms. */
function etMonthStart(now: Date): number { return etMidnight(`${etYmd(now).slice(0, 8)}01`); }
function daysInEtMonth(now: Date): number {
  const [y, m] = etYmd(now).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

type Row = { agent: string; job: string; model: string; input: number; output: number; cache_read: number; cache_write: number; searches: number; images?: number; seconds?: number; characters?: number; in_week: boolean };
/** Dollars for one grouped row. Pure. */
const rowUsd = (r: Omit<Row, 'in_week'>) => costOf(r.model, { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) }, Number(r.searches), { images: Number(r.images ?? 0), seconds: Number(r.seconds ?? 0), characters: Number(r.characters ?? 0) });
const PROVIDERS: Provider[] = ['Claude', 'OpenAI'];

/** Sum rows into the report numbers. Pure (tested with fixed rows). */
export function summarizeAiSpend(rows: Row[], now: Date, firstAt: Date | null): AiSpend {
  const add = <K extends string>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v);
  let month = 0; let week = 0;
  const agents = new Map<string, number>(); const jobs = new Map<string, number>(); const models = new Map<string, number>();
  const prov = new Map<Provider, { week: number; month: number }>(PROVIDERS.map((p) => [p, { week: 0, month: 0 }]));
  for (const r of rows) {
    const v = rowUsd(r);
    const p = prov.get(providerOf(r.model))!;
    month += v; p.month += v;
    if (r.in_week) { week += v; p.week += v; }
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
    byProvider: PROVIDERS.map((provider) => ({ provider, ...prov.get(provider)! })),
    byAgent: sorted(agents).map(([agent, v]) => ({ agent, usd: v })),
    byJob: sorted(jobs).map(([k, v]) => { const [agent, job] = k.split('\u0000'); return { agent, job, usd: v }; }),
    byModel: sorted(models).map(([model, v]) => ({ model, usd: v })),
  };
}

const SUMS = `sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output,
            sum(cache_read_tokens)::bigint AS cache_read, sum(cache_write_tokens)::bigint AS cache_write,
            sum(web_searches)::bigint AS searches, sum(images)::bigint AS images, sum(audio_seconds)::float8 AS seconds, sum(characters)::bigint AS characters`;

/** This month's recorded calls (ET), grouped, plus whether each group is in the last 7 days. */
export async function aiSpend(db: Db, now = new Date()): Promise<AiSpend> {
  const start = new Date(etMonthStart(now));
  const weekFrom = new Date(now.getTime() - 7 * DAY);
  const rows = (await db.query(
    `SELECT agent, job, model, ${SUMS}, (at >= $2) AS in_week
       FROM ai_usage WHERE at >= $1 AND at <= $3
      GROUP BY agent, job, model, (at >= $2)`, [start, weekFrom, now])).rows as Row[];
  // The week can reach into last month: add those calls to the week only.
  const early = weekFrom < start ? (await db.query(
    `SELECT agent, job, model, ${SUMS}
       FROM ai_usage WHERE at >= $1 AND at < $2 GROUP BY agent, job, model`, [weekFrom, start])).rows as Row[] : [];
  const first = (await db.query(`SELECT min(at) AS at FROM ai_usage`)).rows[0]?.at ?? null;
  const s = summarizeAiSpend(rows, now, first ? new Date(first) : null);
  for (const r of early) {
    const v = rowUsd(r);
    s.week += v;
    s.byProvider.find((p) => p.provider === providerOf(r.model))!.week += v;
  }
  return s;
}

const money = (v: number) => `$${v < 10 ? v.toFixed(2) : Math.round(v).toLocaleString('en-US')}`;

/** Ledger's report lines (Slack mrkdwn). Pure. */
export function aiSpendLines(s: AiSpend | undefined): string[] {
  if (!s) return [];
  if (s.month === 0 && s.week === 0) return ['*AI (Claude + OpenAI APIs):* nothing recorded yet'];
  const since = s.since ? ` (tracking since ${new Date(s.since).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })})` : '';
  const agents = s.byAgent.filter((a) => a.usd >= 0.01).slice(0, 8).map((a) => `${a.agent} ${money(a.usd)}`);
  const jobs = s.byJob.filter((j) => j.usd >= 0.01).slice(0, 4).map((j) => `${j.agent} ${j.job} ${money(j.usd)}`);
  const split = (s.byProvider ?? []).map((p) => `${p.provider} ${money(p.month)}`).join(' · ');
  // One per line (Alex 2026-12-04: "can it be spaced vertically? Echo $50 / Atlas $100").
  return [
    `*AI (Claude + OpenAI APIs):* this week ${money(s.week)} · month so far ${money(s.month)}${s.monthEnd !== null ? ` · about ${money(s.monthEnd)} by month end` : ''}${since}`,
    ...(split ? [`Month so far: ${split}`] : []),
    ...(agents.length ? ['By agent (month):', ...agents] : []),
    ...(jobs.length ? ['Biggest jobs:', ...jobs] : []),
  ];
}

// ---------- daily alert (Alex 2026-12-11) ----------
export const AI_ALERT_DEFAULT_USD = 40;
export const AI_ALERT_EVERY_MS = 15 * 60_000;

export interface AiDay { day: string; total: number; byProvider: { provider: Provider; usd: number }[]; byAgent: { agent: string; usd: number }[]; byJob: { agent: string; job: string; usd: number }[] }

/** Today's (ET) recorded spend, grouped. */
export async function aiSpendToday(db: Db, now = new Date()): Promise<AiDay> {
  const rows = (await db.query(`SELECT agent, job, model, ${SUMS} FROM ai_usage WHERE at >= $1 AND at <= $2 GROUP BY agent, job, model`, [new Date(etDayStart(now)), now])).rows as Row[];
  const s = summarizeAiSpend(rows.map((r) => ({ ...r, in_week: true })), now, null);
  return { day: etYmd(now), total: s.month, byProvider: s.byProvider.map((p) => ({ provider: p.provider, usd: p.month })), byAgent: s.byAgent, byJob: s.byJob };
}

/** The alert's title and body (Slack mrkdwn → HQ markdown). Pure. */
export function aiAlertText(d: AiDay, limit: number): { title: string; body: string } {
  const date = new Date(`${d.day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const title = `AI spend today is ${money(d.total)}, over the ${money(limit)} alert (${date} ET)`;
  const body = [
    `*Today so far (ET):* ${money(d.total)} · ${d.byProvider.map((p) => `${p.provider} ${money(p.usd)}`).join(' · ')}`,
    'Top agents:', ...d.byAgent.filter((a) => a.usd >= 0.01).slice(0, 5).map((a) => `${a.agent} ${money(a.usd)}`),
    'Top jobs:', ...d.byJob.filter((j) => j.usd >= 0.01).slice(0, 5).map((j) => `${j.agent} ${j.job} ${money(j.usd)}`),
    `Engine estimate from list prices (OpenAI prices partly estimated), not the providers' invoices. One alert a day; the limit is AI_SPEND_ALERT_USD on the server.`,
  ];
  return { title, body: body.join('\n') };
}

/**
 * Over today's limit → ONE Ledger report in HQ for the day (dedupe key ai_spend_alert:<ET day>). Never a call or a
 * text: urgent Ledger reports show on HQ's To-do (and as an HQ app notification), nothing else. Never throws.
 */
export async function checkAiSpendAlert(db: Db, cfg: Pick<Config, 'aiSpendAlertUsd'>, now = new Date()): Promise<{ sent: boolean; total: number; limit: number }> {
  const limit = Number(cfg.aiSpendAlertUsd);
  if (!(limit > 0)) return { sent: false, total: 0, limit: 0 };
  try {
    const d = await aiSpendToday(db, now);
    if (d.total <= limit) return { sent: false, total: d.total, limit };
    const { title, body } = aiAlertText(d, limit);
    const id = await saveReport(db, { agent: 'Ledger', kind: 'ai_spend_alert', title, body, urgent: true, dedupeKey: `ai_spend_alert:${d.day}`, data: { total: d.total, limit, day: d.day } });
    return { sent: id !== null, total: d.total, limit };
  } catch (e) {
    console.error(JSON.stringify({ level: 'warn', message: 'AI spend alert not checked', err: String((e as Error).message ?? e).slice(0, 200) }));
    return { sent: false, total: 0, limit };
  }
}

/** Every 15 minutes (first check a minute after start). Off when AI_SPEND_ALERT_USD=0. */
export function startAiSpendAlert(db: Db, cfg: Pick<Config, 'aiSpendAlertUsd'>, signal: AbortSignal): void {
  if (!(Number(cfg.aiSpendAlertUsd) > 0)) return;
  const tick = () => { void checkAiSpendAlert(db, cfg); };
  const first = setTimeout(tick, 60_000);
  const t = setInterval(tick, AI_ALERT_EVERY_MS);
  signal.addEventListener('abort', () => { clearTimeout(first); clearInterval(t); });
}
