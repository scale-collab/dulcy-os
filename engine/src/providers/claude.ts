// Claude (Anthropic SDK) for agent drafting. One call = one structured answer.
// The big, stable instructions go first with cache_control so repeated drafts reuse them.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { z } from 'zod';
import { PermanentError, RetryableError } from '../errors.js';
import { noDashes, noDashesDeep, noDashChars } from '../noDashes.js';

/** Tokens one call used (the API's own usage block). Recorded for Echo's drafts (hq/replyCost.ts, Alex 2026-11-29). */
export interface ClaudeUsage { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ClaudeOptions {
  apiKey?: string; model: string; baseURL?: string;
  /** Called after each structured() answer with the tokens it used. A failure here never breaks the answer. */
  onUsage?: (u: ClaudeUsage) => unknown;
  /** Who made the call, for the AI spend report (hq/aiSpend.ts, Alex 2026-12-04). Untagged calls count as "other". */
  tag?: { agent: string; job: string };
}
/** One call as the AI spend report records it: tokens only, never prompt or answer text. */
export interface UsageRecord { agent: string; job: string; model: string; usage: ClaudeUsage; webSearches: number }
export type UsageSink = (r: UsageRecord) => unknown;
let usageSink: UsageSink | null = null;
/** main.ts and cli.ts install the database recorder; tests leave it off. */
export function setUsageSink(s: UsageSink | null): void { usageSink = s; }
/** The usage block of a Claude answer, as whole token counts (0 when missing). Pure. */
export function usageOf(u: any): ClaudeUsage {
  const k = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : 0; };
  return { input: k(u?.input_tokens), output: k(u?.output_tokens), cacheRead: k(u?.cache_read_input_tokens), cacheWrite: k(u?.cache_creation_input_tokens) };
}

/** Server-side refusal fallback: Opus, Sonnet and Fable only (Haiku has none; sending it there is refused). Pure. */
export function fallbackParams(model: string): { betas?: string[]; fallbacks?: 'default' } {
  return /^claude-haiku/.test(model) ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
}

/** A chat answer's text blocks without dashes (Alex 2026-12-11); tool calls and everything else unchanged. */
function cleanText(r: Anthropic.Beta.BetaMessage): Anthropic.Beta.BetaMessage {
  for (const b of r.content ?? []) if (b.type === 'text') (b as Anthropic.Beta.BetaTextBlock).text = noDashes(b.text, { light: true });
  return r;
}
export function createClaude(o: ClaudeOptions) {
  if (!o.apiKey) throw new PermanentError('no ANTHROPIC_API_KEY on the server');
  const client = new Anthropic({ apiKey: o.apiKey, ...(o.baseURL ? { baseURL: o.baseURL } : {}) });
  /** Every answer's tokens go to the spend recorder (the model that actually served it). Never breaks the answer. */
  const record = async (res: any) => {
    if (!usageSink || !res) return;
    try {
      await usageSink({ agent: o.tag?.agent ?? 'other', job: o.tag?.job ?? 'other', model: String(res.model ?? o.model), usage: usageOf(res.usage), webSearches: Number(res.usage?.server_tool_use?.web_search_requests) || 0 });
    } catch { /* recording never breaks an answer */ }
  };
  return {
    /** stable: cached instruction blocks, in order (each ends a cache segment, max 3); varying: per-call system text; user: the task. */
    async structured<S extends z.ZodType>(schema: S, stable: string[], varying: string, user: string, effort: 'low' | 'medium' | 'high' = 'high', maxTokens = 16000): Promise<z.infer<S>> {
      const system = [
        ...stable.filter(Boolean).slice(0, 3).map((text) => ({ type: 'text' as const, text, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } })),
        ...(varying ? [{ type: 'text' as const, text: varying }] : []),
      ];
      let res;
      try {
        const params = {
          model: o.model,
          max_tokens: maxTokens,
          ...fallbackParams(o.model),
          output_config: { effort, format: betaZodOutputFormat(schema) },
          system,
          messages: [{ role: 'user' as const, content: user }],
        };
        // Big answers stream (2026-12-05: job 16343, a 24-idea run, failed with "Request timed out" waiting
        // 20 minutes for one non-streamed answer). Streaming keeps the connection busy, so a long answer finishes.
        res = maxTokens > 20000
          ? await client.beta.messages.stream(params as any).finalMessage() as any
          : await client.beta.messages.parse(params as any);
      } catch (e) {
        if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) throw new RetryableError(`Claude: ${(e as Error).message}`);
        if (e instanceof Anthropic.APIError) throw new PermanentError(`Claude refused the request: ${e.status} ${e.message}`.slice(0, 300));
        throw e;
      }
      // The tokens are paid whatever the answer was, so they are recorded before any check below.
      await record(res);
      if (o.onUsage) { try { await o.onUsage(usageOf((res as any).usage)); } catch { /* recording never breaks a draft */ } }
      if (res.stop_reason === 'refusal') throw new PermanentError(`Claude declined (${res.stop_details?.category ?? 'no category'})`);
      // Not retried (2026-12-05): the same request with the same room runs out again, and each try is paid (job 16455 ran 3 times).
      if (res.stop_reason === 'max_tokens') throw new PermanentError(`Claude ran out of output room (${maxTokens} tokens)`);
      if (!res.parsed_output) throw new RetryableError('Claude answer did not match the expected shape');
      // No dashes in anything an agent writes (Alex 2026-12-11). Light: long and short dashes only, so names that use
      // " - " on purpose (campaign names "X - Direct Emails") stay as they are.
      return noDashesDeep(res.parsed_output, { light: true }) as z.infer<S>;
    },
    /**
     * Web research (Sienna's demand check): Claude searches the web and returns plain-text notes
     * with source URLs. Kept separate from structured() so the search and the JSON answer never
     * share one request. Resumes pause_turn (server-side search loop) up to 3 times.
     */
    async research(system: string, user: string, maxSearches = 8): Promise<string> {
      const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: user }];
      let res: Anthropic.Beta.BetaMessage | undefined;
      for (let i = 0; i < 4; i++) {
        try {
          // Streamed (2026-12-05): searches plus notes can run past the 10-minute limit of a plain request.
          res = await client.beta.messages.stream({
            model: o.model, max_tokens: 16000, ...fallbackParams(o.model),
            output_config: { effort: 'medium' }, system,
            tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: maxSearches }],
            messages,
          } as any).finalMessage() as Anthropic.Beta.BetaMessage;
          await record(res);
        } catch (e) {
          if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) throw new RetryableError(`Claude: ${(e as Error).message}`);
          if (e instanceof Anthropic.APIError) throw new PermanentError(`Claude refused the request: ${e.status} ${e.message}`.slice(0, 300));
          throw e;
        }
        if (res.stop_reason !== 'pause_turn') break;
        messages.splice(1, messages.length - 1, { role: 'assistant', content: res.content as any });
      }
      if (!res || res.stop_reason === 'refusal') throw new PermanentError('Claude declined the research request');
      return res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
    },
    /**
     * One request of a tool-use chat (HQ chat): the caller runs the tool loop and passes the whole
     * response content back on the next request. stable = cached system blocks (max 3).
     * onText (voice mode): stream the answer and get each piece of text as it is written.
     */
    async chatTurn(stable: string[], varying: string, messages: Anthropic.Beta.BetaMessageParam[], tools: Anthropic.Beta.BetaTool[], maxTokens: number, onText?: (delta: string) => void): Promise<Anthropic.Beta.BetaMessage> {
      const system = [
        ...stable.filter(Boolean).slice(0, 3).map((text) => ({ type: 'text' as const, text, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } })),
        ...(varying ? [{ type: 'text' as const, text: varying }] : []),
      ];
      const params = {
        model: o.model, max_tokens: maxTokens, ...fallbackParams(o.model),
        output_config: { effort: 'low' }, system, messages, ...(tools.length ? { tools } : {}),
      };
      try {
        if (!onText) { const r = await client.beta.messages.create(params as any) as Anthropic.Beta.BetaMessage; await record(r); return cleanText(r); }
        // Voice (2026-11-28): the same request, streamed, so the answer can be spoken while it is written.
        // Same price as the call above; the text arrives piece by piece and the whole message at the end.
        const stream = client.beta.messages.stream(params as any);
        stream.on('text', (delta) => { try { onText(noDashChars(delta)); } catch { /* a listener problem never breaks the answer */ } });
        const r = await stream.finalMessage() as Anthropic.Beta.BetaMessage; await record(r); return cleanText(r);
      } catch (e) {
        if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) throw new RetryableError(`Claude: ${(e as Error).message}`);
        if (e instanceof Anthropic.APIError) throw new PermanentError(`Claude refused the request: ${e.status} ${e.message}`.slice(0, 300));
        throw e;
      }
    },
  };
}
export type Claude = ReturnType<typeof createClaude>;
