// Thin MillionVerifier bulk API v2 client (the same three endpoints the old workflow used).
// Error rules:
//  - upload is PAID. Only a clear "not accepted" answer is safe to retry or fail cleanly.
//    Anything unclear (network drop, timeout, 5xx) is a plain Error, so the receipt stays
//    'pending' and a person checks MillionVerifier before anything is uploaded again.
//  - fileinfo, download and stop are FREE, so timeouts, 429 and 5xx are retryable.
//  - download: GET <base>/bulkapi/v2/download?key=&file_id=&filter=all (the old n8n workflow's call; MillionVerifier
//    also has filter=ok / ok_and_catch_all / unknown / invalid). "all" is the safe one: every email with its result.
//    The body is read by verify/mvFile.ts, which tolerates header, delimiter and BOM variants and quotes a JSON or
//    text answer. After a stall stop the verify stage tries filter=all, then no filter (stages/verify.ts).
//  - stop (a file stuck near the end, verify stage): MillionVerifier's "stop a file in progress" call,
//    GET <base>/bulkapi/stop?key=&file_id= (their API docs, bulk section; the path is configurable with
//    MV_STOP_PATH and a 404 tries bulkapi/v2/stop next). It never uploads and never pays.
// The API key goes in the query string (MillionVerifier's scheme); it is never put in errors.
import { PermanentError, RetryableError } from '../errors.js';

export interface MvUploadResponse { file_id: string; status: string; [k: string]: unknown }
export interface MvFileInfo { file_id: string; status: string; percent: number; [k: string]: unknown }

export interface MvClient {
  upload(csv: string, fileName: string): Promise<MvUploadResponse>;
  fileInfo(fileId: string): Promise<MvFileInfo>;
  /** Free. filter "all" (default) returns every email with its result; "" leaves the filter out (MillionVerifier's own default). */
  download(fileId: string, filter?: string): Promise<string>;
  /** Stop a file in progress. ok=false only when no stop endpoint answered (every path gave 404). */
  stop(fileId: string): Promise<MvStopResult>;
}

export interface MvStopResult { ok: boolean; endpoint: string; answer: string }

/** Where the stop call goes; MV_STOP_PATH first when set, then the documented path, then the v2 spelling. */
export const MV_STOP_PATHS = ['bulkapi/stop', 'bulkapi/v2/stop'];

export interface MvOptions { apiKey?: string; baseUrl: string; timeoutMs?: number; fetchImpl?: typeof fetch; stopPath?: string }

export function createMvClient(o: MvOptions): MvClient {
  const f = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? 60_000;
  const base = o.baseUrl.replace(/\/+$/, '');
  const key = () => {
    if (!o.apiKey) throw new PermanentError('MILLIONVERIFIER_API_KEY is not set on the server');
    return o.apiKey;
  };
  const at = (fullPath: string, params: Record<string, string>) =>
    `${base}/${fullPath.replace(/^\/+/, '')}?${new URLSearchParams({ key: key(), ...params }).toString()}`;
  const url = (path: string, params: Record<string, string>) => at(`bulkapi/v2/${path}`, params);
  const short = (s: string) => s.replace(/\s+/g, ' ').slice(0, 200);

  async function free(path: string, params: Record<string, string>): Promise<string> {
    let res: Response;
    try {
      res = await f(url(path, params), { signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      if (e instanceof PermanentError) throw e;
      throw new RetryableError(`MillionVerifier ${path}: network error or timeout`);
    }
    const body = await res.text();
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`MillionVerifier ${path}: HTTP ${res.status}`);
    if (!res.ok) throw new PermanentError(`MillionVerifier ${path}: HTTP ${res.status} ${short(body)}`);
    return body;
  }

  function json(path: string, body: string): Record<string, unknown> {
    try { return JSON.parse(body) as Record<string, unknown>; } catch { throw new RetryableError(`MillionVerifier ${path}: answer was not JSON`); }
  }

  return {
    async upload(csv, fileName) {
      const form = new FormData();
      form.append('file_contents', new Blob([csv], { type: 'text/csv' }), fileName);
      let res: Response;
      try {
        res = await f(url('upload', {}), { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        if (e instanceof PermanentError) throw e;
        throw new Error('MillionVerifier upload: network error or timeout; outcome unknown');
      }
      const body = await res.text();
      if (res.status === 429) throw new RetryableError('MillionVerifier upload: rate limited (HTTP 429), not accepted');
      if (res.status >= 500) throw new Error(`MillionVerifier upload: HTTP ${res.status}; outcome unknown`);
      if (!res.ok) throw new PermanentError(`MillionVerifier upload rejected: HTTP ${res.status} ${short(body)}`);
      let r: Record<string, unknown>;
      try { r = JSON.parse(body); } catch { throw new Error('MillionVerifier upload: answer was not JSON; outcome unknown'); }
      const fileId = String(r.file_id ?? r.fileId ?? '').trim();
      if (!fileId) {
        if (r.error) throw new PermanentError(`MillionVerifier upload rejected: ${short(String(r.error))}`);
        throw new Error('MillionVerifier upload: no file_id in the answer; outcome unknown');
      }
      return { ...r, file_id: fileId, status: String(r.status ?? '').toLowerCase() };
    },

    async fileInfo(fileId) {
      const r = json('fileinfo', await free('fileinfo', { file_id: fileId }));
      if (r.error && !r.status) throw new PermanentError(`MillionVerifier fileinfo: ${short(String(r.error))}`);
      return { ...r, file_id: String(r.file_id ?? fileId), status: String(r.status ?? '').toLowerCase(), percent: Number(r.percent ?? r.progress ?? 0) };
    },

    async download(fileId, filter = 'all') {
      return free('download', filter ? { file_id: fileId, filter } : { file_id: fileId });
    },

    async stop(fileId) {
      const paths = [...new Set([o.stopPath, ...MV_STOP_PATHS].map((p) => String(p ?? '').trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))];
      for (const p of paths) {
        let res: Response;
        try {
          res = await f(at(p, { file_id: fileId }), { signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
          if (e instanceof PermanentError) throw e;
          throw new RetryableError('MillionVerifier stop: network error or timeout');
        }
        const body = await res.text();
        if (res.status === 404) continue;
        if (res.status === 429 || res.status >= 500) throw new RetryableError(`MillionVerifier stop: HTTP ${res.status}`);
        if (res.status === 401 || res.status === 403) throw new PermanentError(`MillionVerifier stop: HTTP ${res.status} ${short(body)}`);
        // Any other answer (ok, "already finished", "not in progress") means there is nothing left running to stop.
        return { ok: true, endpoint: p, answer: short(body) || `HTTP ${res.status}` };
      }
      return { ok: false, endpoint: '', answer: 'no stop endpoint answered (404)' };
    },
  };
}
