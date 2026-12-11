// OpenAI client for the ONE call per lead list that turns the thesis + client context into a
// list profile. Never called per company. Key and model from the server .env only.
// Also HQ voice (2026-11-28): speech to text for one clip and text to speech for one answer (one mp3,
// or streamed PCM piece by piece while the agent is still writing).
// AI spend (Alex 2026-12-11): every call is recorded in ai_usage like the Claude calls (who, which job, model, the
// tokens from the answer's `usage`, images made, audio seconds, characters spoken). Tokens only, never the text.
// Recording is best effort: it never slows a failure path or breaks a call. Alex was once billed ~$8,000 by OpenAI.
import { PermanentError, RetryableError } from '../errors.js';
import type { ClaudeUsage } from './claude.js';

export interface OpenAIOptions {
  apiKey?: string; model: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch;
  /** Who made the call, for the AI spend report (hq/aiSpend.ts). Untagged calls count as "other". */
  tag?: { agent: string; job: string };
}

/** One OpenAI call as the AI spend report records it: counts only, never prompt, answer, audio or image. */
export interface OpenAIUsageRecord { agent: string; job: string; model: string; usage: ClaudeUsage; webSearches: number; images: number; seconds: number; characters: number }
export type OpenAIUsageSink = (r: OpenAIUsageRecord) => unknown;
let openAiSink: OpenAIUsageSink | null = null;
/** main.ts and cli.ts install the database recorder; tests leave it off (or install a fake). */
export function setOpenAiUsageSink(s: OpenAIUsageSink | null): void { openAiSink = s; }

const whole = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : 0; };
/**
 * An OpenAI `usage` block as token counts (0 when missing). Chat Completions (prompt_tokens / completion_tokens) and the
 * Responses / transcription APIs (input_tokens / output_tokens) both work. Cached input is split out (it is cheaper);
 * OpenAI charges nothing extra to write its cache. Pure.
 */
export function openAiUsageOf(u: any): ClaudeUsage {
  const input = whole(u?.prompt_tokens ?? u?.input_tokens);
  const cached = Math.min(input, whole(u?.prompt_tokens_details?.cached_tokens ?? u?.input_tokens_details?.cached_tokens));
  return { input: input - cached, output: whole(u?.completion_tokens ?? u?.output_tokens), cacheRead: cached, cacheWrite: 0 };
}
/** Images made and web searches run in one Responses answer (its output items). Pure. */
export function responseToolCounts(answer: any): { images: number; webSearches: number } {
  const out = Array.isArray(answer?.output) ? answer.output : [];
  return { images: out.filter((x: any) => x?.type === 'image_generation_call').length, webSearches: out.filter((x: any) => x?.type === 'web_search_call').length };
}

export function createOpenAIClient(o: OpenAIOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const none: ClaudeUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** Record one paid answer. Never throws, never blocks the answer for long (the sink is one INSERT). */
  const record = async (r: { model: unknown; usage?: ClaudeUsage; job?: string; webSearches?: number; images?: number; seconds?: number; characters?: number }) => {
    if (!openAiSink) return;
    try {
      await openAiSink({
        agent: o.tag?.agent ?? 'other', job: r.job ?? o.tag?.job ?? 'other', model: String(r.model || o.model),
        usage: r.usage ?? none, webSearches: r.webSearches ?? 0, images: r.images ?? 0, seconds: Number(r.seconds) > 0 ? Number(r.seconds) : 0, characters: r.characters ?? 0,
      });
    } catch { /* recording never breaks a call */ }
  };
  const voiceJob = (what: string) => (o.tag?.job ? `${o.tag.job} (${what})` : what);
  return {
    configured: Boolean(o.apiKey),
    /** One prompt as a single user message, plain text back (how the old n8n LLM chain nodes called it). */
    async text(prompt: string, model?: string, system?: string): Promise<string> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      let res: Response;
      try {
        res = await f(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: model ?? o.model, messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }] }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 180_000),
        });
      } catch { throw new RetryableError('OpenAI: network error or timeout'); }
      const body = await res.text();
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (res.status === 404) throw new PermanentError(`OpenAI: model "${model ?? o.model}" not found`);
      if (!res.ok) throw new PermanentError(`OpenAI refused the request: HTTP ${res.status} ${body.replace(/\s+/g, ' ').slice(0, 300)}`);
      let j: any;
      try { j = JSON.parse(body); } catch { throw new RetryableError('OpenAI: answer was not JSON'); }
      await record({ model: j?.model ?? model ?? o.model, usage: openAiUsageOf(j?.usage) });
      return String(j?.choices?.[0]?.message?.content ?? '');
    },
    /**
     * One Responses API call (the Content Center's thumbnail and YouTube details, moved from n8n 2026-12-07): the body as
     * given (model, input, tools…); the whole answer back. Long timeout: an image generation takes minutes.
     */
    async responses(body: Record<string, unknown>, timeoutMs = 600_000, job?: string): Promise<any> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      let res: Response;
      try {
        res = await f(`${base}/v1/responses`, { method: 'POST', headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      } catch { throw new RetryableError('OpenAI: network error or timeout'); }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (!res.ok) throw new PermanentError(`OpenAI refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
      let j: any;
      try { j = JSON.parse(text); } catch { throw new RetryableError('OpenAI: answer was not JSON'); }
      await record({ model: j?.model ?? body.model, usage: openAiUsageOf(j?.usage), job, ...responseToolCounts(j) });
      return j;
    },
    /** One chat call that must answer with a JSON object. */
    async json(system: string, user: string): Promise<Record<string, unknown>> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      let res: Response;
      try {
        res = await f(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: o.model, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
        });
      } catch { throw new RetryableError('OpenAI: network error or timeout'); }
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (res.status === 404) throw new PermanentError(`OpenAI: model "${o.model}" not found; set OPENAI_MODEL on the server`);
      if (!res.ok) throw new PermanentError(`OpenAI refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
      let content = '';
      let j: any;
      try { j = JSON.parse(text); content = String(j?.choices?.[0]?.message?.content ?? ''); } catch { throw new RetryableError('OpenAI: answer was not JSON'); }
      await record({ model: j?.model ?? o.model, usage: openAiUsageOf(j?.usage) });
      try { return JSON.parse(content) as Record<string, unknown>; } catch { throw new PermanentError('OpenAI: the profile was not valid JSON'); }
    },
    /**
     * Speech to text for one short clip (HQ voice). The clip is sent once and kept nowhere. The file
     * name's extension tells OpenAI the format (webm, mp4, m4a, ogg, wav, mp3).
     */
    async transcribe(audio: Uint8Array, fileName: string, mime: string, model: string, language?: string): Promise<{ text: string; seconds: number | null }> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      const form = new FormData();
      form.append('file', new Blob([audio as Uint8Array<ArrayBuffer>], { type: mime }), fileName);
      form.append('model', model);
      form.append('response_format', 'json');
      if (language) form.append('language', language);
      let res: Response;
      try {
        res = await f(`${base}/v1/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${o.apiKey}` }, body: form, signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
      } catch { throw new RetryableError('OpenAI speech to text: network error or timeout'); }
      const body = await res.text();
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI speech to text: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (res.status === 404) throw new PermanentError(`OpenAI: speech model "${model}" not found; set OPENAI_STT_MODEL`);
      if (!res.ok) throw new PermanentError(`OpenAI speech to text refused the clip: HTTP ${res.status} ${body.replace(/\s+/g, ' ').slice(0, 200)}`);
      try {
        const j = JSON.parse(body);
        const secs = Number(j?.usage?.seconds ?? j?.duration);
        const seconds = Number.isFinite(secs) && secs > 0 ? secs : null;
        await record({ model, usage: openAiUsageOf(j?.usage), job: voiceJob('speech to text'), seconds: seconds ?? 0 });
        return { text: String(j?.text ?? '').trim(), seconds };
      } catch (e) { if (e instanceof RetryableError || e instanceof PermanentError) throw e; throw new RetryableError('OpenAI speech to text: answer was not JSON'); }
    },
    /** Text to speech: one mp3 for one short answer (HQ voice). */
    async speech(text: string, model: string, voice: string, instructions?: string): Promise<Uint8Array> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      let res: Response;
      try {
        res = await f(`${base}/v1/audio/speech`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
          // `instructions` only works on the gpt-4o TTS models; tts-1 would refuse it.
          body: JSON.stringify({ model, voice, input: text, response_format: 'mp3', ...(instructions && model.startsWith('gpt-') ? { instructions } : {}) }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 60_000),
        });
      } catch { throw new RetryableError('OpenAI text to speech: network error or timeout'); }
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI text to speech: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (res.status === 404) throw new PermanentError(`OpenAI: voice model "${model}" not found; set OPENAI_TTS_MODEL`);
      if (!res.ok) { const t = await res.text().catch(() => ''); throw new PermanentError(`OpenAI text to speech refused: HTTP ${res.status} ${t.replace(/\s+/g, ' ').slice(0, 200)}`); }
      const audio = new Uint8Array(await res.arrayBuffer());
      // The speech API returns no usage block: it is billed by the text it reads, so the characters are recorded.
      await record({ model, job: voiceJob('text to speech'), characters: text.length });
      return audio;
    },
    /**
     * Text to speech, streamed (HQ voice, 2026-11-28: "talk through the sentence as it's being written").
     * One short piece of an answer → raw PCM (24 kHz, 16-bit little-endian, mono: no header, no padding,
     * so pieces join without gaps), handed over as the bytes arrive. Same price as one mp3 of that text.
     * `signal` stops it (Alex talked over the agent): the request is cancelled, nothing more is read.
     */
    async speechStream(text: string, model: string, voice: string, instructions: string | undefined, onBytes: (b: Uint8Array) => void, signal?: AbortSignal): Promise<void> {
      if (!o.apiKey) throw new PermanentError('no OpenAI API key on the server (OPENAI_API_KEY)');
      const timeout = AbortSignal.timeout(o.timeoutMs ?? 60_000);
      let res: Response;
      try {
        res = await f(`${base}/v1/audio/speech`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, voice, input: text, response_format: 'pcm', ...(instructions && model.startsWith('gpt-') ? { instructions } : {}) }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new RetryableError('OpenAI text to speech: network error or timeout');
      }
      if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpenAI text to speech: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`OpenAI refused the key (HTTP ${res.status})`);
      if (res.status === 404) throw new PermanentError(`OpenAI: voice model "${model}" not found; set OPENAI_TTS_MODEL`);
      if (!res.ok) { const t = await res.text().catch(() => ''); throw new PermanentError(`OpenAI text to speech refused: HTTP ${res.status} ${t.replace(/\s+/g, ' ').slice(0, 200)}`); }
      // Billed once the request is accepted, whether or not the stream is read to the end (Alex talking over the agent).
      void record({ model, job: voiceJob('text to speech'), characters: text.length });
      if (!res.body) { const all = new Uint8Array(await res.arrayBuffer()); if (all.length) onBytes(all); return; }
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (value?.length) onBytes(value);
          if (done) break;
        }
      } finally { reader.releaseLock(); }
    },
  };
}
export type OpenAIClient = ReturnType<typeof createOpenAIClient>;
