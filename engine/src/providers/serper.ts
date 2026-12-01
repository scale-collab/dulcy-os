// Serper (google.serper.dev): Google search results as JSON. Used by "Get phone numbers" to find a person's LinkedIn
// profile before LeadMagic's Mobile Finder (Alex 2026-11-30: the mobile finder works from the LinkedIn profile).
//   POST /search {q, num}  header X-API-KEY  →  { organic: [{ title, link, snippet, position }] }
// About $0.001 per search (SERPER_COST_PER_SEARCH). Key in the server .env only: SERPER_API_KEY.
// A search is one paid call: an answer we cannot read (network cut, 5xx) is "outcome unknown" and never retried by
// itself (the receipt stays pending); 429 = not accepted, waited out a few times.
import { NeedsReviewError, PermanentError, RetryableError } from '../errors.js';

export interface SerperOptions { apiKey?: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch; tries429?: number; sleep?: (ms: number) => Promise<void> }
export interface SerperResult { title: string; link: string; snippet: string }

export function createSerperClient(o: SerperOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tries = Math.max(1, o.tries429 ?? 3);
  return {
    configured: !!o.apiKey,
    /** Paid: one Google search. The organic results in order. */
    async search(q: string, num = 10): Promise<SerperResult[]> {
      if (!o.apiKey) throw new PermanentError('no Serper API key on the server (SERPER_API_KEY)');
      for (let attempt = 1; ; attempt++) {
        let res: Response;
        try {
          res = await f(`${base}/search`, { method: 'POST', headers: { 'X-API-KEY': o.apiKey, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ q, num }), signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
        } catch { throw new Error('Serper: network error or timeout; outcome unknown'); }
        const text = await res.text();
        if (res.status === 429) {
          if (attempt < tries) { await sleep(2_000 * attempt); continue; }
          throw new RetryableError('Serper: rate limited (HTTP 429); nothing was accepted or charged', 30_000);
        }
        if (res.status === 401 || res.status === 403) throw new PermanentError(`Serper refused the key (HTTP ${res.status})`);
        if (res.status === 402) throw new NeedsReviewError('Serper: out of credits (HTTP 402)');
        if (res.status >= 500) throw new Error(`Serper: HTTP ${res.status}; outcome unknown`);
        if (!res.ok) throw new PermanentError(`Serper refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
        let b: any;
        try { b = JSON.parse(text); } catch { throw new Error('Serper: answer was not JSON; outcome unknown'); }
        const organic = Array.isArray(b?.organic) ? b.organic : [];
        return organic.map((r: any) => ({ title: String(r?.title ?? ''), link: String(r?.link ?? ''), snippet: String(r?.snippet ?? '') }));
      }
    },
  };
}
export type SerperClient = ReturnType<typeof createSerperClient>;
