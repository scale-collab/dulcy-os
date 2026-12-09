// Frame.io V4 for the Content Center in the engine (Alex 2026-12-07: "move this in the engine now same for the whole
// content center"). Replaces the n8n "Frame.io OAuth2" credential used by [Content OS] Frame.io Sync and OpusClip
// Submit and Refresh.
//   Connect: HQ → Content → "Connect Frame.io" (owner) → Adobe IMS sign-in (OAuth Web App credential in the Adobe
//   Developer Console: FRAMEIO_CLIENT_ID / FRAMEIO_CLIENT_SECRET, redirect <HQ>/hq/api/auth/frameio/callback) → the
//   refresh token is sealed with ENGINE_SECRET (AES-256-GCM, bound to "frameio") into hq_frameio. Never logged or
//   returned. The access token lives in memory only.
//   Adobe's refresh tokens expire when unused for a while: the engine refreshes once a day (frameioKeepAlive) so the
//   connection stays alive, and stores a rotated refresh token whenever Adobe returns one.
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import { OAUTH_COOKIE, cookie, parseCookies, signValue, unsignValue } from '../hq/auth.js';
import { openSecret, sealSecret } from '../instant/secrets.js';
import { PermanentError, RetryableError } from '../errors.js';

/** Frame.io's documented User Authentication scopes (offline_access = a refresh token). */
export const FRAMEIO_SCOPES = ['openid', 'email', 'profile', 'offline_access', 'additional_info.roles'];
const AAD = 'frameio';
export type FrameCfg = Pick<Config, 'frameioClientId' | 'frameioClientSecret' | 'frameioImsUrl' | 'frameioApiUrl' | 'hqPublicUrl' | 'hqSessionSecret' | 'engineSecret'>;

let fFetch: typeof fetch | undefined;
export function _setFrameioFetch(f: typeof fetch | undefined): void { fFetch = f; tokenCache = null; }
const f = () => fFetch ?? fetch;

export const frameioReady = (cfg: Pick<Config, 'frameioClientId' | 'frameioClientSecret'>) => Boolean(cfg.frameioClientId && cfg.frameioClientSecret);
const NOT_SET = 'Frame.io is not set up on this server (FRAMEIO_CLIENT_ID / FRAMEIO_CLIENT_SECRET).';
const NOT_CONNECTED = 'Frame.io is not connected. Alex connects it once in HQ → Content → Connect Frame.io.';
export const frameioRedirectUri = (cfg: Pick<Config, 'hqPublicUrl'>) => `${cfg.hqPublicUrl}/hq/api/auth/frameio/callback`;

/** The Adobe sign-in address and its signed state cookie (owner only; the route checks the role). */
export function frameioConnectStart(cfg: FrameCfg, userId: number): { location: string; setCookie: string } {
  if (!frameioReady(cfg)) throw Object.assign(new Error(NOT_SET), { status: 404 });
  const state = randomBytes(18).toString('base64url');
  const q = new URLSearchParams({ client_id: cfg.frameioClientId!, redirect_uri: frameioRedirectUri(cfg), response_type: 'code', scope: FRAMEIO_SCOPES.join(','), state });
  return { location: `${cfg.frameioImsUrl}/ims/authorize/v2?${q}`, setCookie: cookie(OAUTH_COOKIE, signValue(cfg.hqSessionSecret!, `${state}:${Date.now()}:frameio:${userId}`), 600, 'Lax') };
}

async function tokenCall(cfg: FrameCfg, form: Record<string, string>): Promise<{ ok: boolean; status: number; j: any }> {
  const res = await f()(`${cfg.frameioImsUrl}/ims/token/v3`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.frameioClientId!, client_secret: cfg.frameioClientSecret!, ...form }), signal: AbortSignal.timeout(15_000),
  });
  return { ok: res.ok, status: res.status, j: await res.json().catch(() => ({})) };
}

/** Adobe's redirect back: check the signed state (it names the owner who started), swap the code, keep the refresh token sealed. */
export async function frameioConnectFinish(db: Db, cfg: FrameCfg, query: URLSearchParams, cookieHeader: string | undefined): Promise<{ ok: boolean; message: string }> {
  if (!frameioReady(cfg)) return { ok: false, message: NOT_SET };
  const saved = unsignValue(cfg.hqSessionSecret!, parseCookies(cookieHeader)[OAUTH_COOKIE]);
  const [state, at, mode, uid] = String(saved ?? '').split(':');
  if (!state || mode !== 'frameio' || state !== query.get('state') || Date.now() - Number(at) > 600_000) return { ok: false, message: 'Connecting Frame.io expired. Try again.' };
  const who = (await db.query(`SELECT name, email, role FROM hq_users WHERE id=$1`, [Number(uid) || 0])).rows[0];
  if (!who || who.role !== 'owner') return { ok: false, message: 'Only the owner connects Frame.io.' };
  const code = query.get('code');
  if (!code) return { ok: false, message: `Connecting Frame.io was cancelled${query.get('error') ? ` (${String(query.get('error')).slice(0, 60)})` : ''}.` };
  let t: Awaited<ReturnType<typeof tokenCall>>;
  try { t = await tokenCall(cfg, { grant_type: 'authorization_code', code }); } catch { return { ok: false, message: 'Could not reach Adobe. Try again.' }; }
  // Adobe's own error code (invalid_client = wrong secret…), never a secret.
  if (!t.ok) return { ok: false, message: `Adobe did not accept the connection (${String(t.j?.error ?? `HTTP ${t.status}`).slice(0, 60)}${t.j?.error === 'invalid_client' ? ': check FRAMEIO_CLIENT_ID / FRAMEIO_CLIENT_SECRET' : ''}).` };
  if (!t.j.refresh_token) return { ok: false, message: 'Adobe sent no refresh token: the credential needs the offline_access scope. Add it in the Adobe Developer Console and connect again.' };
  // Prove the token reaches Frame.io (a valid Adobe login without a Frame.io account answers 401 here).
  let account: { id: string; name: string } | null = null;
  try { account = pickAccount(await listAccounts(cfg, String(t.j.access_token))); } catch (e) { return { ok: false, message: `Adobe signed you in, but Frame.io refused the token (${String((e as Error).message).slice(0, 80)}). Sign in with the Adobe ID that owns the Frame.io account.` }; }
  if (!account) return { ok: false, message: 'Signed in, but this login has no Frame.io account.' };
  await db.query(`INSERT INTO hq_frameio (id, sealed_token, account_id, account_name, connected_by) VALUES (1,$1,$2,$3,$4)
    ON CONFLICT (id) DO UPDATE SET sealed_token=EXCLUDED.sealed_token, account_id=EXCLUDED.account_id, account_name=EXCLUDED.account_name, connected_by=EXCLUDED.connected_by, connected_at=now(), refreshed_at=NULL`,
  [sealSecret(cfg.engineSecret, AAD, String(t.j.refresh_token)), account.id, account.name.slice(0, 120), String(who.name || who.email).slice(0, 80)]);
  tokenCache = { token: String(t.j.access_token), until: Date.now() + Number(t.j.expires_in ?? 3000) * 1000 };
  return { ok: true, message: `Frame.io connected: ${account.name}` };
}

export async function frameioStatus(db: Db, cfg: Pick<Config, 'frameioClientId' | 'frameioClientSecret'>) {
  const r = (await db.query(`SELECT account_name, connected_by, connected_at, refreshed_at FROM hq_frameio WHERE id=1`)).rows[0];
  return { available: frameioReady(cfg), connected: Boolean(r), account: r?.account_name ?? null, connectedBy: r?.connected_by ?? null, connectedAt: r?.connected_at ? new Date(r.connected_at).toISOString() : null };
}
export async function frameioDisconnect(db: Db): Promise<void> {
  await db.query(`DELETE FROM hq_frameio WHERE id=1`);
  tokenCache = null;
}

let tokenCache: { token: string; until: number } | null = null;
/** A Frame.io access token: from memory, else refreshed under a row lock (a rotated refresh token is saved). */
export async function frameioToken(db: Db, cfg: FrameCfg): Promise<string> {
  if (tokenCache && tokenCache.until > Date.now() + 60_000) return tokenCache.token;
  if (!frameioReady(cfg)) throw new PermanentError(NOT_SET);
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = (await c.query(`SELECT sealed_token FROM hq_frameio WHERE id=1 FOR UPDATE`)).rows[0];
    if (!r) throw new PermanentError(NOT_CONNECTED);
    let t: Awaited<ReturnType<typeof tokenCall>>;
    try { t = await tokenCall(cfg, { grant_type: 'refresh_token', refresh_token: openSecret(cfg.engineSecret, AAD, r.sealed_token) }); } catch { throw new RetryableError('Could not reach Adobe to renew the Frame.io login'); }
    if (!t.ok || !t.j.access_token) {
      if (t.status >= 500) throw new RetryableError(`Adobe could not renew the Frame.io login (HTTP ${t.status})`);
      throw new PermanentError(`Adobe refused the Frame.io login (${String(t.j?.error ?? `HTTP ${t.status}`).slice(0, 60)}). Connect Frame.io again in HQ → Content.`);
    }
    await c.query(`UPDATE hq_frameio SET refreshed_at=now()${t.j.refresh_token ? ', sealed_token=$1' : ''} WHERE id=1`, t.j.refresh_token ? [sealSecret(cfg.engineSecret, AAD, String(t.j.refresh_token))] : []);
    await c.query('COMMIT');
    tokenCache = { token: String(t.j.access_token), until: Date.now() + Number(t.j.expires_in ?? 3000) * 1000 };
    return tokenCache.token;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

/** Once a day: renew the login so Adobe never expires an unused refresh token. Quiet when not connected. */
export async function frameioKeepAlive(db: Db, cfg: FrameCfg): Promise<boolean> {
  if (!frameioReady(cfg)) return false;
  const r = (await db.query(`SELECT 1 FROM hq_frameio WHERE id=1 AND COALESCE(refreshed_at, connected_at) < now() - interval '20 hours'`)).rows[0];
  if (!r) return false;
  tokenCache = null;
  await frameioToken(db, cfg);
  return true;
}

// ---------- the API ----------
export interface FrameItem { id: string; name: string; type: string; status: string; mediaType: string; viewUrl: string; downloadUrl: string; updatedAt: string; createdAt?: string }
const itemOf = (x: any): FrameItem => ({
  id: String(x?.id ?? ''), name: String(x?.name ?? ''), type: String(x?.type ?? ''), status: String(x?.status ?? ''), updatedAt: String(x?.updated_at ?? x?.created_at ?? ''), createdAt: String(x?.created_at ?? ''),
  mediaType: String(x?.media_type ?? x?.media_type_name ?? ''), viewUrl: String(x?.view_url ?? ''),
  downloadUrl: String(x?.media_links?.original?.download_url ?? x?.download_url ?? ''),
});
/** The account the n8n flows used: the first whose name contains "alexander", else the first. Pure. */
export function pickAccount(accounts: any[]): { id: string; name: string } | null {
  const a = accounts.find((x) => /alexander/i.test(String(x?.name ?? x?.display_name ?? ''))) ?? accounts[0];
  return a?.id ? { id: String(a.id), name: String(a.name ?? a.display_name ?? a.id) } : null;
}
const arr = (j: any): any[] => (Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.items) ? j.items : Array.isArray(j?.accounts) ? j.accounts : []);

async function call(cfg: Pick<Config, 'frameioApiUrl'>, token: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const url = /^https:\/\//.test(path) ? path : `${cfg.frameioApiUrl}${path}`;
  let res: Response;
  try {
    res = await f()(url, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  } catch { throw new RetryableError(`Frame.io did not answer (${method} ${path.split('?')[0]})`); }
  const text = await res.text().catch(() => '');
  let j: any = null; try { j = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (res.status === 429 || res.status >= 500) throw new RetryableError(`Frame.io ${method} ${path.split('?')[0]}: HTTP ${res.status}`);
  if (!res.ok) {
    const why = String(j?.errors?.[0]?.detail ?? j?.errors?.[0]?.title ?? j?.message ?? '').slice(0, 160);
    throw new PermanentError(`Frame.io ${method} ${path.split('?')[0]}: HTTP ${res.status}${why ? ` (${why})` : ''}${res.status === 401 ? '. Connect Frame.io again in HQ → Content.' : ''}`);
  }
  return j;
}
async function listAccounts(cfg: Pick<Config, 'frameioApiUrl'>, token: string): Promise<any[]> {
  return arr(await call(cfg, token, 'GET', '/accounts?page_size=100'));
}

export function createFrameio(db: Db, cfg: FrameCfg) {
  const tok = () => frameioToken(db, cfg);
  let acct: string | null = null;
  return {
    /** The account id (saved at connect; else looked up). */
    async account(): Promise<string> {
      if (acct) return acct;
      const saved = String((await db.query(`SELECT account_id FROM hq_frameio WHERE id=1`)).rows[0]?.account_id ?? '');
      if (saved) return (acct = saved);
      const a = pickAccount(await listAccounts(cfg, await tok()));
      if (!a) throw new PermanentError('The connected Frame.io login has no accessible accounts. Connect Frame.io again in HQ → Content.');
      return (acct = a.id);
    },
    /** Every child of a folder (follows links.next, at most 10 pages of 100). */
    async children(folderId: string): Promise<FrameItem[]> {
      const a = await this.account();
      const out: FrameItem[] = [];
      let path: string | null = `/accounts/${a}/folders/${folderId}/children?page_size=100&include_total_count=true`;
      for (let i = 0; path && i < 10; i++) {
        const j = await call(cfg, await tok(), 'GET', path);
        out.push(...arr(j).map(itemOf));
        const next = String(j?.links?.next ?? '');
        path = next ? (next.startsWith('http') ? next : next.startsWith('/v4') ? next.slice(3) : next) : null;
      }
      return out;
    },
    /** The files of a version stack (2026-12-09: a stacked v2 in Final was invisible to the sync). */
    async versions(stackId: string): Promise<FrameItem[]> {
      const a = await this.account();
      return arr(await call(cfg, await tok(), 'GET', `/accounts/${a}/version_stacks/${stackId}/children?page_size=100`)).map(itemOf);
    },
    async createFolder(parentId: string, name: string): Promise<FrameItem> {
      const a = await this.account();
      const j = await call(cfg, await tok(), 'POST', `/accounts/${a}/folders/${parentId}/folders`, { data: { name } });
      const item = itemOf(j?.data ?? j);
      if (!item.id) throw new PermanentError(`Frame.io did not return an ID for the new folder "${name}".`);
      return item;
    },
    /** The files of a folder with their download links (thumbnail portraits and style references). */
    async files(folderId: string): Promise<FrameItem[]> {
      const a = await this.account();
      return arr(await call(cfg, await tok(), 'GET', `/accounts/${a}/folders/${folderId}/files?include=media_links.original&page_size=100`)).map(itemOf).map((i) => ({ ...i, type: i.type || 'file' }));
    },
    /** One file with its download link. */
    async file(fileId: string): Promise<FrameItem> {
      const a = await this.account();
      const j = await call(cfg, await tok(), 'GET', `/accounts/${a}/files/${fileId}?include=media_links.original`);
      return itemOf(j?.data ?? j);
    },
    /** Upload bytes as a new file in a folder (local_upload, then PUT each part to its presigned URL). Returns the file and its review link. */
    async upload(folderId: string, name: string, bytes: Uint8Array, mime: string): Promise<{ id: string; viewUrl: string }> {
      const a = await this.account();
      const j = await call(cfg, await tok(), 'POST', `/accounts/${a}/folders/${folderId}/files/local_upload`, { data: { name, file_size: bytes.length } });
      const d = j?.data ?? j;
      const parts: { url: string; size?: number }[] = Array.isArray(d?.upload_urls) ? d.upload_urls : [];
      if (!parts.length || !d?.id) throw new PermanentError('Frame.io did not return an upload address for the new file.');
      let at = 0;
      for (const p of parts) {
        const size = Number(p.size) > 0 ? Number(p.size) : bytes.length - at;
        const chunk = bytes.subarray(at, at + size);
        at += size;
        let res: Response;
        try { res = await f()(String(p.url), { method: 'PUT', headers: { 'x-amz-acl': 'private', 'content-type': mime }, body: Buffer.from(chunk), signal: AbortSignal.timeout(120_000) }); }
        catch { throw new RetryableError('Frame.io upload did not answer'); }
        if (!res.ok) throw new PermanentError(`Frame.io upload refused the file (HTTP ${res.status}).`);
      }
      return { id: String(d.id), viewUrl: String(d.view_url ?? '') };
    },
    /** A public share link to one file (OpusClip only accepts f.io share links). Returns the short URL. */
    async shareFile(projectId: string, assetId: string, name: string): Promise<string> {
      const a = await this.account();
      const j = await call(cfg, await tok(), 'POST', `/accounts/${a}/projects/${projectId}/shares`,
        { data: { type: 'asset', enabled: true, access: 'public', asset_ids: [assetId], downloading_enabled: true, name: name.slice(0, 250) } });
      const url = String(j?.data?.short_url ?? j?.short_url ?? j?.data?.shortUrl ?? '');
      if (!/^https?:\/\//.test(url)) throw new PermanentError('Frame.io made the share link but returned no public f.io URL.');
      return url;
    },
  };
}
export type Frameio = ReturnType<typeof createFrameio>;
