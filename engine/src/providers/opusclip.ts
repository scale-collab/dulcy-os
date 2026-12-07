// OpusClip API for the Content Center in the engine (Alex 2026-12-07). Replaces the n8n OpusClip API key credential.
// Bearer key (OPUSCLIP_API_KEY, OpusClip dashboard → API). Prepaid credits: one project per video pass, never a loop.
import { PermanentError, RetryableError } from '../errors.js';

export interface OpusClipCfg { apiKey?: string; baseUrl: string; fetchImpl?: typeof fetch }
export interface OpusClip { id: string; projectId: string; title: string; score: number | null; text: string; description: string; hashtags: string; url: string; durationSec: number | null }

/** One exportable clip from GET /api/exportable-clips. Pure. */
export function clipOf(x: any): OpusClip {
  const n = (v: unknown) => { const k = Number(v); return v === undefined || v === null || v === '' || !Number.isFinite(k) ? null : k; };
  const tags = Array.isArray(x?.hashtags) ? x.hashtags.join(' ') : String(x?.hashtags ?? '');
  return {
    id: String(x?.id ?? x?.clipId ?? ''), projectId: String(x?.projectId ?? ''), title: String(x?.title ?? ''),
    score: n(x?.viralityScore ?? x?.score), text: String(x?.text ?? x?.promptName ?? ''), description: String(x?.description ?? ''), hashtags: tags.trim(),
    url: String(x?.uriForExport ?? x?.uriForPreview ?? ''), durationSec: n(x?.durationMs) !== null ? Math.round(Number(x.durationMs) / 1000) : n(x?.duration),
  };
}

export function createOpusClip(o: OpusClipCfg) {
  const f = o.fetchImpl ?? fetch;
  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    if (!o.apiKey) throw new PermanentError('OpusClip is not set up on this server (OPUSCLIP_API_KEY).');
    let res: Response;
    try {
      res = await f(`${o.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${o.apiKey}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    } catch { throw new RetryableError(`OpusClip did not answer (${method} ${path.split('?')[0]})`); }
    const text = await res.text().catch(() => '');
    let j: any = null; try { j = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`OpusClip ${method} ${path.split('?')[0]}: HTTP ${res.status}`);
    if (!res.ok) throw new PermanentError(`OpusClip ${method} ${path.split('?')[0]}: HTTP ${res.status}${j?.message || j?.error ? ` (${String(j.message ?? j.error).slice(0, 160)})` : ''}${res.status === 401 || res.status === 403 ? '. Check OPUSCLIP_API_KEY.' : ''}`);
    return j;
  }
  return {
    /** POST /api/clip-projects. Returns the new project id. */
    async submit(body: Record<string, unknown>): Promise<string> {
      const j = await call('POST', '/api/clip-projects', body);
      const id = String(j?.projectId ?? j?.id ?? j?.data?.projectId ?? j?.data?.id ?? '');
      if (!id) throw new PermanentError('OpusClip accepted the request but returned no project ID.');
      return id;
    },
    /** One exportable clip by its full id "<projectId>.<clipId>" (the raw answer: id, text, uriForExport, renderAsVideoFile). */
    async exportable(fullId: string): Promise<any> {
      const j = await call('GET', `/api/exportable-clips/${encodeURIComponent(fullId)}`);
      const d = j?.data ?? j;
      return Array.isArray(d) ? d[0] ?? null : d;
    },
    /** The connected social accounts (postAccountId, subAccountId, platform). */
    async socialAccounts(): Promise<{ postAccountId: string; subAccountId: string }[]> {
      const j = await call('GET', '/api/social-accounts?q=mine');
      const rows = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : null;
      if (!rows) throw new PermanentError('OpusClip did not list the connected social accounts.');
      return rows.map((x: any) => ({ postAccountId: String(x?.postAccountId ?? ''), subAccountId: String(x?.subAccountId ?? '') })).filter((x: any) => x.postAccountId);
    },
    /** POST /api/publish-schedules. Returns the schedule id ('' when OpusClip answered without one). */
    async schedule(body: Record<string, unknown>): Promise<string> {
      const j = await call('POST', '/api/publish-schedules', body);
      return String(j?.data?.scheduleId ?? j?.scheduleId ?? '').trim();
    },
    /** Every exportable clip of a project (pages of 100, at most 5). */
    async clips(projectId: string): Promise<OpusClip[]> {
      const out: OpusClip[] = [];
      for (let page = 1; page <= 5; page++) {
        const j = await call('GET', `/api/exportable-clips?q=findByProjectId&projectId=${encodeURIComponent(projectId)}&pageNum=${page}&pageSize=100`);
        const rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.clips) ? j.clips : [];
        out.push(...rows.map(clipOf));
        if (rows.length < 100) break;
      }
      return out;
    },
  };
}
