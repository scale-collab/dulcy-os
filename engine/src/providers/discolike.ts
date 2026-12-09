// DiscoLike client: free company count and the paid company search (same calls the old
// n8n lead-list workflows made). Key in the x-discolike-key header, server .env only.
import { PermanentError, RetryableError, WaitError } from '../errors.js';
import { countFilters, toQuery, type Filters } from '../leadlist/filters.js';

export interface DiscoLikeOptions { apiKey?: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch }

const warned = new Set<string>();
/** Endpoints DiscoLike has told us it is retiring (path -> Sunset/Deprecation value), this process. */
export const deprecatedSeen = new Map<string, string>();
function warnDeprecated(path: string, when: string) {
  deprecatedSeen.set(path, when);
  if (warned.has(path)) return;
  warned.add(path);
  console.log(JSON.stringify({ t: new Date().toISOString(), level: 'warn', message: 'DiscoLike says this endpoint is being retired: move off it', path, sunset: when }));
}

export function createDiscoLikeClient(o: DiscoLikeOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? 120_000;

  async function get(path: string, paid: boolean, post?: unknown): Promise<{ status: number; body: any }> {
    if (!o.apiKey) throw new PermanentError('no DiscoLike API key on the server (DISCOLIKE_API_KEY)');
    let res: Response;
    try {
      const headers: Record<string, string> = { 'x-discolike-key': o.apiKey, accept: 'application/json' };
      const form = post instanceof FormData;
      if (post !== undefined && !form) headers['content-type'] = 'application/json';
      res = await f(`${base}${path}`, { method: post === undefined ? 'GET' : 'POST', headers, body: post === undefined ? undefined : form ? post : JSON.stringify(post), signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      // A paid search that timed out may still have been charged: outcome unknown.
      if (paid) throw new Error('DiscoLike: network error or timeout; outcome unknown');
      throw new RetryableError('DiscoLike: network error or timeout');
    }
    const text = await res.text();
    // DiscoLike marks endpoints it is retiring with Deprecation / Sunset headers (2026-11: the
    // legacy contact endpoints). Warn once per endpoint so the next change is seen early.
    const sunset = res.headers.get('sunset') ?? res.headers.get('deprecation');
    if (sunset) warnDeprecated(path.split('?')[0], sunset);
    // Rate limited: nothing was charged. Wait and carry on (Retry-After, else 60 s) instead of
    // failing a long run (live 2026-11-22: a 30,088-company contact search hit 429 and failed).
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      // DiscoLike says why (per-minute rate, or "3 tasks are already running"): show it.
      let why = '';
      try { const d = JSON.parse(text)?.detail; why = typeof d === 'string' ? d : String(d?.message ?? ''); } catch { /* not JSON */ }
      throw new WaitError(`DiscoLike: rate limited (HTTP 429)${why ? `: ${why.replace(/\s+/g, ' ').slice(0, 200)}` : ''}; waiting and continuing`, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 600) * 1000 : 60_000);
    }
    if (res.status >= 500) {
      if (paid) throw new Error(`DiscoLike: HTTP ${res.status}; outcome unknown`);
      throw new RetryableError(`DiscoLike: HTTP ${res.status}`);
    }
    if (res.status === 401 || res.status === 403) throw new PermanentError(`DiscoLike refused the key (HTTP ${res.status})`);
    if (res.status === 204) return { status: 204, body: null };
    if (!res.ok) throw new PermanentError(`DiscoLike refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
    try { return { status: res.status, body: text ? JSON.parse(text) : null }; } catch {
      if (paid) throw new Error('DiscoLike: answer was not JSON; outcome unknown');
      throw new RetryableError('DiscoLike: answer was not JSON');
    }
  }

  return {
    /**
     * The site's homepage text that DiscoLike already holds (GET /v1/extract?domain=, "hits the cached page when
     * available"). Used by the AI fit check (2026-12-09). Not a paid search. '' = DiscoLike has no text for it.
     */
    async homepageText(domain: string): Promise<string> {
      const d = String(domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
      if (!d) return '';
      const r = await get(`/v1/extract?domain=${encodeURIComponent(d)}`, false);
      const t = r.body?.text ?? r.body?.data?.text ?? '';
      return typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : '';
    },
    /** Save a list of domains to exclude from later searches; returns its query ID (old workflow call). */
    async exclusionList(name: string, domains: string[], tags: string[]): Promise<string> {
      const r = await get('/v1/queries/exclusion-list', false, { query_name: name, domains, tags });
      const id = String(r.body?.query_id ?? r.body?.id ?? r.body?.data?.query_id ?? r.body?.data?.id ?? '').trim();
      if (!id) throw new RetryableError('DiscoLike did not return an exclusion query ID');
      return id;
    },
    /** Paid: people at these companies (one call per batch of domains). Returns the raw answer. */
    async discoverContacts(body: Record<string, unknown>): Promise<any> {
      const r = await get('/v1/contacts/discover', true, body);
      return r.body ?? {};
    },
    /** Paid: start a Contacts run (POST /v1/contacts/run, DiscoLike's replacement for contact
     *  search + ContaGen + email checks, 2026-11). Returns the run ID. The body's create_key makes
     *  a repeat return the SAME run, so a repeat after an unclear outcome never pays twice. */
    async contactsRunStart(body: Record<string, unknown>): Promise<string> {
      const r = await get('/v1/contacts/run', true, body);
      const id = String(r.body?.id ?? r.body?.run_id ?? '').trim();
      if (!id) throw new Error('DiscoLike Contacts run did not return a run ID; outcome unknown');
      return id;
    },
    /** Free: a Contacts run's status, totals and one page of companies (each with its validated contacts). */
    async contactsRunGet(runId: string, rowsOffset = 0, rowsLimit = 100): Promise<any> {
      const r = await get(`/v1/contacts/run/${encodeURIComponent(runId)}?rows_offset=${rowsOffset}&rows_limit=${rowsLimit}`, false);
      return r.body ?? {};
    },
    /** Paid: ContraGen (old "Generate ContraGen Contacts"): web-research decision makers at these
     *  domains. Async: returns the task ID to poll with discoGenStatus. */
    async contraGenSubmit(body: Record<string, unknown>): Promise<string> {
      const r = await get('/v1/contacts/discover/generate', true, body);
      const id = String(r.body?.task_id ?? r.body?.data?.task_id ?? '').trim();
      if (!id) throw new Error('ContraGen did not return a task ID; outcome unknown (a task may still be running)');
      return id;
    },
    /** Paid: a DiscoGen research task (process = per domain, process-personas = per person). Raw answer. */
    async discoGenSubmit(endpoint: 'process' | 'process-personas', body: Record<string, unknown>): Promise<any> {
      const r = await get(`/v1/discogen/${endpoint}`, true, body);
      return r.body ?? {};
    },
    /** Paid: an ICP validation task (n8n "Validate Companies Against ICP"; web search when deep review is on). Raw answer. */
    async validateIcpSubmit(body: Record<string, unknown>): Promise<any> {
      const r = await get('/v1/validate/icp', true, body);
      return r.body ?? {};
    },
    /** Free: status (and, when completed, results) of a DiscoGen / ContraGen task. */
    async discoGenStatus(taskId: string): Promise<any> {
      const r = await get(`/v1/discogen/status/${encodeURIComponent(taskId)}`, false);
      return r.body ?? {};
    },
    /**
     * Paid (prepaid credits): the vendor / technology domains each company uses (POST /v1/append, dataset vendors, the
     * domains as a one-column CSV file; up to 10,000 rows; billed one record per row that returns data). Returns rows
     * like { domain, vendors: ["shopify.com", ...] }. Requirements are filters, 2026-12-02 (requirements-recheck).
     */
    async appendVendors(domains: string[]): Promise<any[]> {
      if (!domains.length) return [];
      if (domains.length > 10_000) throw new PermanentError('DiscoLike append takes at most 10,000 domains per call');
      const form = new FormData();
      form.append('file', new Blob([`domain\n${domains.join('\n')}\n`], { type: 'text/csv' }), 'domains.csv');
      const r = await get('/v1/append?dataset=vendors&domain_column=domain', true, form);
      if (r.status === 204 || r.body === null) return [];
      const b = r.body;
      const rows = Array.isArray(b) ? b : Array.isArray(b?.data) ? b.data : Array.isArray(b?.results) ? b.results : null;
      if (!rows) throw new PermanentError('DiscoLike append: unexpected answer format');
      return rows;
    },
    /** Free: about how many companies match (count-compatible filters only; null = not countable). */
    async count(filters: Filters): Promise<{ count: number; ignored: string[] } | null> {
      const c = countFilters(filters);
      if (!c) return null;
      const r = await get(`/v1/count?${toQuery(c.params)}`, false);
      const n = Number(r.body?.count);
      if (!Number.isSafeInteger(n) || n < 0) throw new RetryableError('DiscoLike did not return a valid count (this is not a zero result)');
      return { count: n, ignored: c.ignored };
    },
    /** Paid: up to maxRecords companies for these filters. Returns the raw rows. */
    async discover(filters: Filters, maxRecords: number): Promise<any[]> {
      const r = await get(`/v1/discover?${toQuery({ ...filters, max_records: maxRecords, offset: Math.max(0, Math.round(Number((filters as any).offset ?? 0)) || 0) })}`, true);
      if (r.status === 204 || r.body === null) return [];
      const b = r.body;
      const rows = Array.isArray(b) ? b : Array.isArray(b?.data) ? b.data : Array.isArray(b?.results) ? b.results : null;
      if (!rows) throw new PermanentError('DiscoLike: unexpected answer format; no result count confirmed');
      return rows;
    },
  };
}

export type DiscoLikeClient = ReturnType<typeof createDiscoLikeClient>;
