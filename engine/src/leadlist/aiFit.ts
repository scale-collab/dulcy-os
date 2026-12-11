// AI company fit check (Alex, 2026-12-09). Replaces the word-list check: "just because a brand doesn't say the word
// Shopify in their homepage text..." A word list cannot judge fit; the AI reads what DiscoLike already gives us for
// each company (name, domain, description, homepage keywords, industries, size, country, address) plus the homepage
// text DiscoLike already holds for the site (GET /v1/extract, cached; 800 characters), against:
//   • the CLIENT: what they do, who they sell to, the offer, the ideal customer (the client's onboarding form answers);
//   • the CAMPAIGN THESIS: why this industry, which offer (thesis + targeting sentence).
// No scraping of our own, no DiscoGen (that stays the optional deep review, only when the list ticks it).
// Answers: Tier 1 = clear fit; Tier 2 = likely fit (51%+); Cut = clearly not a fit. Balance quality and quantity:
// "cold email is a 8 out of 10, 9 out of 10 game", so only clear misfits are cut. Each answer has a short reason (8 words or fewer).
// Fast and cheap: about 50 companies per call on the cheapest model (FIT_MODEL, default Haiku 5.5), 8 calls at once,
// each call with a receipt. EVERY company given is checked (no early stop). Answers are kept per (brief, domain):
// a re-run, or a list grown from 10k to 20k companies, only asks about the companies not checked before; a changed
// thesis or client context is a new brief = checked again. An AI failure never cuts: the company stays Tier 2 with
// "fit not checked (AI unavailable)", and the stage message says so.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { JobContext } from '../context.js';
import type { Config } from '../config.js';
import { WaitError } from '../errors.js';
import { createClaude, type ClaudeUsage } from '../providers/claude.js';
import { createDiscoLikeClient } from '../providers/discolike.js';
import { createOpenAIClient } from '../providers/openai.js';
import { costOf } from '../hq/aiSpend.js';
import { fitWithAi, normDomain, type Company, type FitCriteria, type FitResult } from './fit.js';

/** Bump when the prompt changes in a way that should re-check every company. */
export const FIT_VERSION = 'v2';
export const NOT_CHECKED = 'fit not checked (AI unavailable)';

export interface FitBrief { clientContext?: string; thesis?: string; targeting?: string }
export type AiTier = 'Tier 1' | 'Tier 2' | 'Cut';
export interface AiFit { tier: AiTier; reason: string; checked: boolean }

/** The cache key of a brief: what the AI is told about the client and the campaign. Pure. */
/** Cache key: the instructions themselves are part of it, so changing them re-checks every company once. */
export function briefHash(b: FitBrief): string {
  const t = (x?: string) => String(x ?? '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(JSON.stringify([FIT_VERSION, FIT_SYSTEM, t(b.clientContext), t(b.thesis), t(b.targeting)])).digest('hex').slice(0, 16);
}

export const FIT_SYSTEM = `You check whether companies fit a B2B cold email campaign. You get a short brief about the CLIENT (what they sell and who they sell to) and the CAMPAIGN THESIS (why this market, which offer), then a list of companies with the data a company database holds about each one (and the start of its homepage text when there is one).
For every company answer one tier:
- "1" = clear fit: the company is plainly the kind of business the campaign targets.
- "2" = likely fit: it probably fits (51% or more), or the data is thin but nothing says it is wrong.
- "cut" = clearly NOT a fit: the data shows a different kind of business (e.g. a coin minter, a philanthropy adviser or a copywriter for a campaign aimed at consumer product brands), a directory / marketplace / media site, a competitor of the client, or a business that could not buy the offer.
Rules:
- Balance quality and quantity: cold email works at 8-9 good fits out of 10. When unsure between "2" and "cut", choose "2". Never cut only because a word (a platform, a city, an industry name) is missing from the text: companies rarely describe themselves in the campaign's words.
- Judge what the company IS and SELLS, using everything given: name, domain, description, homepage text, keywords, industries, location.
- Never cut on size, employees or revenue: those are checked separately. Cut on location only when the data plainly shows the company is based outside the campaign's countries.
- If your own reason says the company fits or should be kept, the tier is "1" or "2", never "cut".
- Give every company exactly once, with its domain copied exactly, and a reason of 8 words or fewer.
Output JSON only: {"results": [{"domain": "...", "tier": "1|2|cut", "reason": "..."}]}`;

const clip = (s: unknown, n: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const labels = (v: unknown, n: number) => (Array.isArray(v) ? v : String(v ?? '').split(/[,;|]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, n).join(', ');

/** One company as one compact line for the prompt (all the data we have, trimmed; homepage text 800 characters). Pure. */
export function companyLine(c: Company, homepage = ''): string {
  const parts = [
    `domain: ${normDomain(c.domain)}`,
    c.name ? `name: ${clip(c.name, 80)}` : '',
    c.description ? `description: ${clip(c.description, 450)}` : '',
    labels(c.industry_groups, 4) ? `industries: ${labels(c.industry_groups, 4)}` : '',
    labels(c.sub_industry, 4) ? `sub-industries: ${labels(c.sub_industry, 4)}` : '',
    labels(c.keywords, 15) ? `keywords: ${clip(labels(c.keywords, 15), 300)}` : '',
    c.employees !== undefined && c.employees !== null && String(c.employees).trim() !== '' ? `employees: ${c.employees}` : '',
    c.country ? `country: ${clip(c.country, 40)}` : '',
    c.address ? `address: ${clip(c.address, 80)}` : '',
    homepage ? `homepage: ${clip(homepage.replace(/\|/g, '/'), 800)}` : '',
  ].filter(Boolean);
  return parts.join(' | ');
}

/** The brief the AI reads before the companies. Pure. */
export function briefText(b: FitBrief): string {
  return [
    `CLIENT (what they sell, who they sell to, the offer, the ideal customer): ${clip(b.clientContext, 3500) || '(not given)'}`,
    `CAMPAIGN THESIS (why this market, which offer): ${clip(b.thesis, 1500) || '(same as the targeting)'}`,
    `TARGETING: ${clip(b.targeting, 800) || '(not given)'}`,
  ].join('\n');
}

/** The user message of one call: the brief, then one numbered line per company. Pure. */
export function fitBatchPrompt(b: FitBrief, companies: Company[], texts: Map<string, string> = new Map()): string {
  return `${briefText(b)}\n\nCOMPANIES (${companies.length}):\n${companies.map((c, i) => `${i + 1}. ${companyLine(c, texts.get(normDomain(c.domain)) ?? '')}`).join('\n')}`;
}

/** The reason kept short: 8 words at most (Alex 2026-12-09). Pure. */
export function shortReason(r: unknown): string {
  return clip(String(r ?? '').split(/\s+/).filter(Boolean).slice(0, 8).join(' '), 80);
}

export const FitAnswer = z.object({ results: z.array(z.object({ domain: z.string(), tier: z.string(), reason: z.string() })) });

/**
 * The AI's answer → one result per asked domain. A domain the answer left out, an unknown tier or a broken answer
 * = Tier 2 "not checked" (never a cut on an AI problem). Pure.
 */
export function parseFitAnswer(answer: unknown, domains: string[]): Map<string, AiFit> {
  const out = new Map<string, AiFit>();
  const rows = Array.isArray((answer as any)?.results) ? (answer as any).results : [];
  const asked = new Set(domains.map(normDomain));
  for (const r of rows) {
    const d = normDomain(String(r?.domain ?? ''));
    if (!asked.has(d) || out.has(d)) continue;
    const t = String(r?.tier ?? '').trim().toLowerCase().replace(/^tier\s*/, '');
    const tier: AiTier | null = t === '1' ? 'Tier 1' : t === '2' ? 'Tier 2' : t === 'cut' || t === '3' ? 'Cut' : null;
    if (!tier) continue;
    out.set(d, { tier, reason: shortReason(r?.reason) || (tier === 'Cut' ? 'not a fit' : 'fit'), checked: true });
  }
  for (const d of asked) if (!out.has(d)) out.set(d, { tier: 'Tier 2', reason: NOT_CHECKED, checked: false });
  return out;
}

/** Split into batches of `size`. Pure. */
export function batches<T>(xs: T[], size: number): T[][] {
  const n = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Run fn over items, at most `limit` at once, results in input order. */
export async function pool<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export interface FitRunStats {
  companies: number; fromCache: number; asked: number; calls: number; failedCalls: number; notChecked: number;
  tokensIn: number; tokensOut: number; estCostUsd: number; seconds: number; model: string;
  /** Homepage text from DiscoLike: calls made this run, texts found (incl. kept ones), seconds spent. */
  textCalls: number; textFound: number; textSeconds: number;
}
/** One plain line for the stage message (real numbers of this run). Pure. */
export function fitStatsLine(s: FitRunStats): string {
  if (!s.companies) return '';
  const cost = s.estCostUsd < 0.01 ? 'under $0.01' : `about $${s.estCostUsd.toFixed(2)}`;
  return `AI fit check: ${s.companies.toLocaleString('en-US')} companies (${s.fromCache.toLocaleString('en-US')} already checked, ${s.asked.toLocaleString('en-US')} asked in ${s.calls} calls) in ${Math.round(s.seconds)}s, ${cost}${s.textCalls || s.textFound ? `; homepage text for ${s.textFound.toLocaleString('en-US')} (${s.textCalls.toLocaleString('en-US')} DiscoLike calls, ${Math.round(s.textSeconds)}s)` : ''}${s.notChecked ? `; ${s.notChecked} not checked (AI unavailable): kept as Tier 2` : ''}`;
}

type Ask = (user: string, onUsage: (u: ClaudeUsage) => void) => Promise<unknown>;
/** The AI call: Claude (FIT_MODEL) when there is an Anthropic key, else OpenAI; null when neither. */
export function fitAsker(cfg: Config): { ask: Ask; model: string } | null {
  if (cfg.anthropicApiKey) {
    return {
      model: cfg.fitModel,
      ask: (user, onUsage) => createClaude({ tag: { agent: 'Scout', job: 'company fit' }, apiKey: cfg.anthropicApiKey, model: cfg.fitModel, baseURL: cfg.anthropicBaseUrl, onUsage })
        .structured(FitAnswer, [FIT_SYSTEM], '', user, 'low', 8000),
    };
  }
  if (cfg.openAiApiKey) {
    const ai = createOpenAIClient({ tag: { agent: 'Scout', job: 'company fit' }, apiKey: cfg.openAiApiKey, model: cfg.openAiModel, baseUrl: cfg.openAiBaseUrl });
    return { model: cfg.openAiModel, ask: (user) => ai.json(FIT_SYSTEM, user) };
  }
  return null;
}

// Tests install a fake AI here (no network); the engine never sets it.
let testAsker: ReturnType<typeof fitAsker> | undefined;
export function setFitAskerForTests(a: ReturnType<typeof fitAsker> | undefined): void { testAsker = a; }

/** Reads one site's homepage text ('' = none). Throws on a failed call (retried; never blocks the fit check). */
export type TextFetcher = (domain: string) => Promise<string>;
/** DiscoLike's stored homepage text (GET /v1/extract); null when switched off (FIT_HOMEPAGE_TEXT=0) or no key. */
export function homepageFetcher(cfg: Config): TextFetcher | null {
  if (!cfg.fitHomepageText || !cfg.discoLikeApiKey) return null;
  const disco = createDiscoLikeClient({ apiKey: cfg.discoLikeApiKey, baseUrl: cfg.discoLikeBaseUrl, timeoutMs: 20_000 });
  return (d) => disco.homepageText(d);
}
let testFetcher: TextFetcher | null | undefined;
export function setTextFetcherForTests(f: TextFetcher | null | undefined): void { testFetcher = f; }

const TEXT_KEEP = 800;
/**
 * Homepage text for these domains: cached first, then DiscoLike for the rest (at most cfg.fitTextParallel at once,
 * 3 tries with a short back-off, a rate limit waits at most 20 s). Kept so a domain is never pulled twice ('' = DiscoLike
 * has none). A domain whose calls all failed simply has no text this run: the AI uses the description and keywords.
 */
async function homepageTexts(ctx: JobContext, domains: string[], fetcher: TextFetcher | null, stats: FitRunStats): Promise<Map<string, string>> {
  const t0 = Date.now();
  const deadline = t0 + ctx.cfg.fitTextBudgetS * 1000;
  const out = new Map<string, string>();
  if (!domains.length) return out;
  for (const part of batches(domains, 5000)) {
    const r = await ctx.db.query(`SELECT domain, text FROM lead_company_text WHERE domain = ANY($1::text[])`, [part]);
    for (const row of r.rows) out.set(row.domain, String(row.text ?? ''));
  }
  const todo = domains.filter((d) => !out.has(d));
  if (todo.length && fetcher && !ctx.dryRun) {
    const got = await pool(todo, ctx.cfg.fitTextParallel, async (d): Promise<[string, string] | null> => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (Date.now() > deadline) return null; // time budget used: the AI keeps its first answer
        try {
          stats.textCalls++;
          return [d, clip(await fetcher(d), TEXT_KEEP)];
        } catch (e) {
          if ((e as Error)?.name === 'PermanentError') return [d, '']; // 404 / refused for this domain: none
          if (attempt === 3) return null;
          const wait = Math.min(e instanceof WaitError ? e.waitMs : 500 * attempt, 20_000, Math.max(0, deadline - Date.now()));
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      return null;
    });
    const fresh = got.filter((x): x is [string, string] => !!x);
    for (const [d, t] of fresh) out.set(d, t);
    for (const part of batches(fresh, 1000)) {
      await ctx.db.query(
        `INSERT INTO lead_company_text (domain, text) SELECT d, t FROM unnest($1::text[], $2::text[]) AS u(d, t)
         ON CONFLICT (domain) DO UPDATE SET text=EXCLUDED.text, fetched_at=now()`,
        [part.map(([d]) => d), part.map(([, t]) => t)],
      );
    }
    if (todo.length - fresh.length) await ctx.log('homepage text not pulled for some companies (DiscoLike rate limit / time budget): they keep the answer from the DiscoLike data', { missing: todo.length - fresh.length });
  }
  stats.textFound = domains.filter((d) => out.get(d)).length;
  stats.textSeconds = Math.round((Date.now() - t0) / 100) / 10;
  return out;
}

async function cached(ctx: JobContext, hash: string, domains: string[]): Promise<Map<string, AiFit>> {
  const out = new Map<string, AiFit>();
  for (const part of batches(domains, 5000)) {
    const r = await ctx.db.query(`SELECT domain, tier, reason FROM lead_company_fit WHERE brief_hash=$1 AND domain = ANY($2::text[])`, [hash, part]);
    for (const row of r.rows) out.set(row.domain, { tier: row.tier as AiTier, reason: row.reason, checked: true });
  }
  return out;
}
async function remember(ctx: JobContext, hash: string, model: string, fits: Array<[string, AiFit]>) {
  const keep = fits.filter(([, f]) => f.checked);
  for (const part of batches(keep, 1000)) {
    await ctx.db.query(
      `INSERT INTO lead_company_fit (brief_hash, domain, tier, reason, model) SELECT $1, d, t, r, $2 FROM unnest($3::text[], $4::text[], $5::text[]) AS u(d, t, r)
       ON CONFLICT (brief_hash, domain) DO UPDATE SET tier=EXCLUDED.tier, reason=EXCLUDED.reason, model=EXCLUDED.model, checked_at=now()`,
      [hash, model, part.map(([d]) => d), part.map(([, f]) => f.tier), part.map(([, f]) => f.reason)],
    );
  }
}

/**
 * Check every company with the AI (cached answers first). Never throws on an AI problem (those companies stay
 * Tier 2, not checked); a WaitError (the job must wait) is passed on. Dry run: nothing asked, all "not checked".
 */
export interface FitDeps { asker?: ReturnType<typeof fitAsker>; texts?: TextFetcher | null }
export async function aiFitCompanies(ctx: JobContext, brief: FitBrief, companies: Company[], deps: FitDeps = {}): Promise<{ fits: Map<string, AiFit>; stats: FitRunStats }> {
  const t0 = Date.now();
  const hash = briefHash(brief);
  const domains = [...new Set(companies.map((c) => normDomain(c.domain)).filter(Boolean))];
  const byDomain = new Map(companies.map((c) => [normDomain(c.domain), c]));
  const asker = deps.asker !== undefined ? deps.asker : testAsker !== undefined ? testAsker : fitAsker(ctx.cfg);
  const fetcher = deps.texts !== undefined ? deps.texts : testFetcher !== undefined ? testFetcher : homepageFetcher(ctx.cfg);
  const stats: FitRunStats = { companies: domains.length, fromCache: 0, asked: 0, calls: 0, failedCalls: 0, notChecked: 0, tokensIn: 0, tokensOut: 0, estCostUsd: 0, seconds: 0, model: asker?.model ?? 'none', textCalls: 0, textFound: 0, textSeconds: 0 };
  const fits = await cached(ctx, hash, domains);
  stats.fromCache = fits.size;
  const todo = domains.filter((d) => !fits.has(d));
  const usage: ClaudeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (todo.length && asker && !ctx.dryRun) {
    // Pass 1 (fast): every company on its DiscoLike data plus any homepage text already saved. No DiscoLike calls.
    // Pass 2 (second look): homepage text is pulled only where it can change the outcome: the companies pass 1 would
    // cut, and those with almost no description. Tier 1 and Tier 2 are both kept, so text elsewhere changes nothing.
    // DiscoLike rate-limits the text call (~45/min), so pulling it for all 40k would take hours (Alex, 2026-12-09).
    const saved = await homepageTexts(ctx, todo, null, stats);
    stats.asked = todo.length;
    const first = await askAll(todo, saved, '');
    const thin = (d: string) => String(byDomain.get(d)?.description ?? '').trim().length < 60;
    const second = todo.filter((d) => !saved.get(d) && (first.get(d)?.tier === 'Cut' || thin(d)));
    let fresh = [...first.entries()];
    let pulled = new Map<string, string>();
    if (second.length && fetcher) {
      const texts = pulled = await homepageTexts(ctx, second, fetcher, stats);
      const withText = second.filter((d) => texts.get(d));
      if (withText.length) {
        const again = await askAll(withText, texts, ':t');
        fresh = fresh.map(([d, f]) => [d, again.get(d)?.checked ? again.get(d)! : f] as [string, AiFit]);
      }
    }
    stats.textFound = todo.filter((d) => saved.get(d) || pulled.get(d)).length;
    for (const [d, f] of fresh) fits.set(d, f);
    await remember(ctx, hash, asker.model, fresh);
  }
  async function askAll(list: string[], texts: Map<string, string>, tag: string): Promise<Map<string, AiFit>> {
    const ask = asker!;
    const groups = batches(list, ctx.cfg.fitBatch);
    const results = await pool(groups, ctx.cfg.fitParallel, async (group) => {
      const key = createHash('sha256').update(group.join(',')).digest('hex').slice(0, 16) + tag;
      const user = fitBatchPrompt(brief, group.map((d) => byDomain.get(d)!), texts);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          stats.calls++;
          const answer = await ctx.paid({
            scope: 'record', provider: 'anthropic', callKey: `fit:${hash}:${key}${attempt > 1 ? `:${attempt}` : ''}`, units: 1,
            run: () => ask.ask(user, (u) => { usage.input += u.input; usage.output += u.output; usage.cacheRead += u.cacheRead; usage.cacheWrite += u.cacheWrite; }),
            dryRunResult: () => ({ results: [] }),
          });
          return parseFitAnswer(answer, group);
        } catch (e) {
          if (e instanceof WaitError) throw e;
          if (attempt === 3) { stats.failedCalls++; await ctx.log('fit check call failed: companies kept as Tier 2 (not checked)', { error: String((e as Error).message ?? e).slice(0, 200), companies: group.length }, 'warn'); }
          else await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
      return parseFitAnswer(null, group);
    });
    return new Map(results.flatMap((m) => [...m.entries()]));
  }
  for (const d of domains) if (!fits.has(d)) fits.set(d, { tier: 'Tier 2', reason: NOT_CHECKED, checked: false });
  stats.notChecked = [...fits.values()].filter((f) => !f.checked).length;
  stats.tokensIn = usage.input + usage.cacheRead + usage.cacheWrite;
  stats.tokensOut = usage.output;
  stats.estCostUsd = asker ? Math.round(costOf(asker.model, usage) * 10000) / 10000 : 0;
  stats.seconds = Math.round((Date.now() - t0) / 100) / 10;
  return { fits, stats };
}

/** The whole fit check for a set of companies: the AI answers (cached first) + the hard facts → one result each. */
export async function checkCompaniesWithAi(ctx: JobContext, brief: FitBrief, companies: Company[], criteria: FitCriteria, deps: FitDeps = {}): Promise<{ results: FitResult[]; stats: FitRunStats }> {
  const { fits, stats } = await aiFitCompanies(ctx, brief, companies, deps);
  return { results: companies.map((c) => fitWithAi(c, criteria, fits.get(normDomain(c.domain)))), stats };
}
