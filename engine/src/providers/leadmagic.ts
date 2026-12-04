// LeadMagic client: native bulk queue + single lookups.
// Bulk (checked 2026-11-30 against LeadMagic's own SDK, github.com/LeadMagic/leadmagic-sdk docs/bulk.md + src/bulk):
//   POST /bulk/submit {product, rows, fileName, idempotencyKey}     products: email_finder, email_validation,
//        (+ header Idempotency-Key; server-side dedupe only where     company_finder, company_funding (company_search alias)
//         the gateway advertises idempotentJobSubmissions)            email_validation rows: {email}
//                                                                     email_finder rows: {first_name,last_name,domain}
//   GET  /bulk/jobs/<id>                       status + counters (processed_items, succeeded_items, failed_items, total_rows)
//   GET  /bulk/jobs/<id>/results?limit=<=1000&offset=n[&status=pending|success|failed|skipped]   rows carry row_index + status
//   GET  /bulk/jobs?product=&limit=&offset=    recent jobs (file_name), to find a job whose submit answer was lost
//   409 idempotency_in_progress (+ jobId) = the same submit is already being made; 409 idempotency_key_mismatch = key reused
//   with other rows. A submit is one attempt; only a 4xx answer (429 included) means "not accepted".
// Single (the old n8n path; 300/min per key):
//   POST /email-finder {first_name,last_name,domain}
//   POST /v1/people/email-validation {email}   (valid / invalid cost 0.25 credit, unknown is free)
// Key in the X-API-Key header, server .env only (LEADMAGIC_API_KEY).
import { NeedsReviewError, PermanentError, RetryableError } from '../errors.js';

export type LmProduct = 'email_finder' | 'email_validation';
export interface LeadMagicOptions {
  apiKey?: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch;
  /** Tries per call when LeadMagic answers 429 (rate limited; nothing accepted, nothing charged). Default 4. */
  tries429?: number;
  /** Longest wait between 429 tries (ms). Default 30 s. */
  maxWait429Ms?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Calls per minute for this key, shared by EVERY job in the process (Alex 2026-12-04: 5 jobs at once must stay under
   *  LeadMagic's 300/min). Default 250 (LEADMAGIC_PER_MIN's default). Only the real LeadMagic is paced; a test server is not. */
  perMin?: number;
}
export interface FinderRow { first_name: string; last_name: string; domain: string }
export interface ValidationRow { email: string }
export type BulkRow = FinderRow | ValidationRow;
export interface LmJob { status: string; total: number; processed: number; succeeded: number; failed: number }

/** Retry-After as ms: delta-seconds or an HTTP date. */
export function retryAfterMs(h: string | null, fallback: number): number {
  if (!h) return fallback;
  const s = Number(h);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : fallback;
}

/** One pacer per API key for the whole process: request starts at least 60 s / perMin apart, whichever job sends them. */
const nextSlot = new Map<string, number>();
export async function lmPaced(key: string, gapMs: number): Promise<void> {
  if (gapMs <= 0) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(key) ?? 0);
  nextSlot.set(key, at + gapMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export function createLeadMagicClient(o: LeadMagicOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? 120_000;
  const tries429 = Math.max(1, o.tries429 ?? 4);
  const maxWait = o.maxWait429Ms ?? 30_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let rateLimited = 0;
  const realLm = /^https:\/\/api\.leadmagic\.io/.test(base);
  const perMin = realLm ? (o.perMin ?? 250) : 0;
  const gapMs = perMin > 0 ? 60_000 / perMin : 0;

  async function call(path: string, paid: boolean, body?: unknown, extra: Record<string, string> = {}): Promise<any> {
    if (!o.apiKey) throw new PermanentError('no LeadMagic API key on the server (LEADMAGIC_API_KEY)');
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      await lmPaced(o.apiKey, gapMs);
      try {
        const headers: Record<string, string> = { 'X-API-Key': o.apiKey, accept: 'application/json', ...extra };
        if (body !== undefined) headers['content-type'] = 'application/json';
        res = await f(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        if (paid) throw new Error('LeadMagic: network error or timeout; outcome unknown');
        throw new RetryableError('LeadMagic: network error or timeout');
      }
      const text = await res.text();
      if (res.status === 429) {
        // Rate limited: the request was not accepted (a 4xx), so trying again never pays twice. Wait as told, a few times.
        rateLimited++;
        const wait = retryAfterMs(res.headers.get('retry-after'), 2_000 * attempt);
        if (attempt < tries429) { await sleep(Math.min(maxWait, wait)); continue; }
        // Still limited: the job waits (without using an attempt, worker.ts) and comes back; still never paid twice.
        throw new RetryableError(`LeadMagic: rate limited (HTTP 429) ${attempt} times; nothing was accepted or charged`, Math.max(wait, 30_000));
      }
      if (res.status === 401 || res.status === 403) throw new PermanentError(`LeadMagic refused the key (HTTP ${res.status})`);
      if (res.status === 402) throw new NeedsReviewError('LeadMagic: not enough credits (HTTP 402); nothing was charged for this submit');
      if (res.status >= 500) {
        if (paid) throw new Error(`LeadMagic: HTTP ${res.status}; outcome unknown`);
        throw new RetryableError(`LeadMagic: HTTP ${res.status}`);
      }
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = null; }
      if (res.status === 409) {
        const code = String(parsed?.code ?? parsed?.error?.code ?? parsed?.error ?? '').toLowerCase();
        const jobId = String(parsed?.jobId ?? parsed?.job_id ?? parsed?.error?.jobId ?? parsed?.context?.jobId ?? '').trim();
        // The same submit (same key, same rows) is already accepted: use its job, never a second one.
        if (code.includes('idempotency_in_progress') && jobId) return { jobId, adopted: true };
        if (code.includes('idempotency_key_mismatch')) throw new NeedsReviewError('LeadMagic: this submit key was already used with other rows (HTTP 409 idempotency_key_mismatch); nothing new was submitted');
        throw new NeedsReviewError(`LeadMagic: HTTP 409 ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      if (!res.ok) throw new PermanentError(`LeadMagic refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
      if (parsed === null) {
        if (paid) throw new Error('LeadMagic: answer was not JSON; outcome unknown');
        throw new RetryableError('LeadMagic: answer was not JSON');
      }
      return parsed;
    }
  }
  const jobIdOf = (b: any) => String(b?.jobId ?? b?.job_id ?? b?.id ?? b?.data?.jobId ?? b?.data?.job_id ?? '').trim();

  return {
    configured: !!o.apiKey,
    /** How many 429 answers this client has seen (for the speed report). */
    get rateLimited() { return rateLimited; },
    /**
     * Paid: one bulk job. Returns the job ID. `fileName` is the human name (the lead list's name, Alex 2026-11-23);
     * `idempotencyKey` is 1–200 visible ASCII characters without spaces, sent as the Idempotency-Key header and in the body.
     */
    async submitBulk(product: LmProduct, rows: BulkRow[], o2: { idempotencyKey: string; fileName?: string }): Promise<string> {
      if (!/^[!-~]{1,200}$/.test(o2.idempotencyKey)) throw new PermanentError('LeadMagic: the submit key must be 1-200 visible characters without spaces');
      const b = await call('/bulk/submit', true, { product, rows, idempotencyKey: o2.idempotencyKey, ...(o2.fileName ? { fileName: o2.fileName } : {}) }, { 'Idempotency-Key': o2.idempotencyKey });
      const id = jobIdOf(b);
      if (!id) throw new Error('LeadMagic did not return a job ID; outcome unknown (a job may still be running)');
      return id;
    },
    /** Free: recent jobs of one product (to find a submit whose answer was lost, by its file name). */
    async listJobs(product: LmProduct, offset = 0, limit = 100): Promise<{ jobId: string; fileName: string; status: string; total: number }[]> {
      const b = await call(`/bulk/jobs?product=${product}&limit=${limit}&offset=${offset}`, false);
      const jobs = Array.isArray(b?.jobs) ? b.jobs : Array.isArray(b?.data?.jobs) ? b.data.jobs : Array.isArray(b?.data) ? b.data : [];
      return jobs.map((j: any) => ({ jobId: jobIdOf(j), fileName: String(j?.file_name ?? j?.fileName ?? ''), status: String(j?.status ?? '').toLowerCase(), total: Number(j?.total_rows ?? j?.totalRows ?? 0) }));
    },
    /** Paid: one person. Returns LeadMagic's answer as-is (email, email_status / status). */
    async findOne(row: FinderRow): Promise<any> {
      return call('/email-finder', true, row);
    },
    /** Paid (0.25 credit for valid / invalid; unknown is free): one existing email. */
    async validateOne(email: string): Promise<any> {
      return call('/v1/people/email-validation', true, { email });
    },
    /**
     * Paid: one person's mobile (personal) phone number (LeadMagic Mobile Finder, POST /mobile-finder). LeadMagic's bulk
     * queue has no mobile product (SDK bulk products: email_finder, email_validation, company_finder, company_funding,
     * company_search), so a list runs this one call per person, in parallel (leadlist/phones.ts). Give the work email
     * and/or the LinkedIn URL. Answer as-is (mobile_number, message, credits_consumed).
     */
    async findMobile(body: { work_email?: string; profile_url?: string }): Promise<any> {
      return call('/mobile-finder', true, body);
    },
    /** Free: job status and counters. */
    async job(id: string): Promise<LmJob> {
      const b0 = await call(`/bulk/jobs/${encodeURIComponent(id)}`, false);
      const b = b0?.data && typeof b0.data === 'object' && !Array.isArray(b0.data) ? b0.data : b0;
      return {
        status: String(b?.status ?? '').toLowerCase(),
        total: Number(b?.total_rows ?? b?.totalRows ?? 0),
        processed: Number(b?.processed_items ?? b?.processedItems ?? 0),
        succeeded: Number(b?.succeeded_items ?? b?.succeededItems ?? 0),
        failed: Number(b?.failed_items ?? b?.failedItems ?? 0),
      };
    },
    /** Free: one page of results (LeadMagic allows up to 1,000 a page). Rows still running come back with status "pending". */
    async results(id: string, offset: number, limit = 200): Promise<any[]> {
      const b = await call(`/bulk/jobs/${encodeURIComponent(id)}/results?limit=${limit}&offset=${offset}`, false);
      const rows = Array.isArray(b?.rows) ? b.rows : Array.isArray(b?.data?.rows) ? b.data.rows : Array.isArray(b?.data) ? b.data : Array.isArray(b?.results) ? b.results : null;
      if (!rows) throw new NeedsReviewError('LeadMagic: unexpected results format');
      return rows;
    },
  };
}
export type LeadMagicClient = ReturnType<typeof createLeadMagicClient>;
