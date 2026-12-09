// Alex's Mac YouTube uploader asks HQ for work (Alex 2026-12-09: "why cant it just be when i click the button").
// HQ can't reach into the Mac, so the Mac asks once a minute (8 AM-10 PM) with a tiny request and no Claude:
//
//   GET  <ENGINE_PUBLIC_URL>/mac/youtube/next     Authorization: Bearer <MAC_UPLOADER_KEY>
//        → {"job":null}  or  {"job":{id,title,description,channelName,channelId,videoUrl,thumbnailUrl,visibility,scheduleAt}}
//        The first queued video is claimed ("uploading", so it is never uploaded twice) and its Frame.io download
//        links are read here: the newest cut of a version stack, and the thumbnail image itself (never a view page).
//   POST <ENGINE_PUBLIC_URL>/mac/youtube/result   {"id":"rec…","result":{ok,url,visibility,note} | {ok:false,error,mayHaveUploaded}}
//        Saves the YouTube link and status, as finish.md did; only for a video that is "uploading".
//
// The key is checked with a timing-safe compare; no key set = both answer 503. Nothing here posts or publishes:
// the Mac uploads only what Alex (or Sienna after his two approvals) queued.
import type http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import type { FrameItem } from '../providers/frameio.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { XF, _resetContentCache } from './content.js';
import { headVersion } from './contentJobs.js';

export const CHANNEL_IDS: Record<string, string> = { 'Alex Woung': 'UCy81ZFFJdQrAZydCV9XJ4kw', 'Alex Woung Raw': 'UCfXiWoFAPrs2Ll-Ecj-cSJQ' };
export interface MacFrame { file(id: string): Promise<FrameItem>; versions(stackId: string): Promise<FrameItem[]> }
export interface MacDeps { at: Pick<HqAirtable, 'list' | 'get' | 'update'>; frame: MacFrame }
export interface MacJob { id: string; title: string; description: string; channelName: string; channelId: string; videoUrl: string; thumbnailUrl: string; visibility: string; scheduleAt: string }

let deps: MacDeps | null = null;
/** server.ts hands over the Airtable and Frame.io clients at start. */
export function onMacUploader(d: MacDeps | null): void { deps = d; }

const READ = [CF.title, CF.ytTitle, CF.channel, XF.youtubeUpload, XF.youtubeDescription, XF.finalAssetUrl, XF.finalThumbnailUrl, XF.youtubeUrl];
const s = (v: unknown) => (typeof v === 'string' ? v : v && typeof v === 'object' && 'name' in (v as object) ? String((v as { name: unknown }).name ?? '') : '').trim();

/** The Frame.io id in a link: the ?version= file when there is one (a newer cut stacked on the old one), else the id after /view/. Pure. */
export function frameIdOf(link: string): { id: string; version: boolean } {
  try {
    const u = new URL(link);
    if (!/(^|\.)frame\.io$/i.test(u.hostname)) return { id: '', version: false };
    const v = u.searchParams.get('version') ?? '';
    if (/^[0-9a-f-]{36}$/i.test(v)) return { id: v, version: true };
    const m = u.pathname.match(/\/view\/([0-9a-f-]{36})/i);
    return { id: m ? m[1] : '', version: false };
  } catch { return { id: '', version: false }; }
}
/** The download link of the file a Frame.io link points at (a stack id → its newest version). '' = none. */
export async function frameDownload(frame: MacFrame, link: string): Promise<string> {
  const { id, version } = frameIdOf(link);
  if (!id) return '';
  try { const f = await frame.file(id); if (f.downloadUrl) return f.downloadUrl; } catch { if (version) return ''; }
  if (version) return '';
  try { const h = headVersion(await frame.versions(id)); if (h) { const f = await frame.file(h.id); return f.downloadUrl || ''; } } catch { /* not a stack */ }
  return '';
}
/** "queued:public" | "queued:schedule:<ISO>" → the visibility and time. Pure. */
export function parseQueued(v: string): { visibility: string; scheduleAt: string } | null {
  const m = v.match(/^queued:(public|private|unlisted|schedule)(?::(.+))?$/);
  if (!m) return null;
  if (m[1] === 'schedule' && !(m[2] && Number.isFinite(Date.parse(m[2])))) return null;
  return { visibility: m[1], scheduleAt: m[1] === 'schedule' ? m[2] : '' };
}
const fail = async (at: MacDeps['at'], id: string, why: string) => { await at.update(CONTENT, id, { [XF.youtubeUpload]: `failed: ${why}`.slice(0, 200) }); _resetContentCache(); };

/** The next queued video, claimed and ready for the Mac; null = nothing due. Never throws for one bad record. */
export async function nextMacJob(d: MacDeps): Promise<MacJob | null> {
  const rows = await d.at.list(CONTENT, `LEFT({YouTube Upload (Mac)}, 7) = 'queued:'`, READ, 20);
  const queued = rows.map((r) => ({ r, q: parseQueued(s(r.fields[XF.youtubeUpload])) }))
    .sort((a, b) => (Date.parse(a.q?.scheduleAt || '') || 0) - (Date.parse(b.q?.scheduleAt || '') || 0));
  for (const { r, q } of queued) {
    const f = r.fields;
    const title = s(f[CF.ytTitle]), description = s(f[XF.youtubeDescription]), channelName = s(f[CF.channel]);
    if (!q) { await fail(d.at, r.id, 'the queued value is not readable; press Upload again'); continue; }
    if (s(f[XF.youtubeUrl])) { await fail(d.at, r.id, 'it is already on YouTube (a YouTube link is saved)'); continue; }
    const missing = !title ? 'the YouTube title' : !description ? 'the YouTube description' : !s(f[XF.finalAssetUrl]) ? 'the finished video' : !CHANNEL_IDS[channelName] ? 'the channel' : '';
    if (missing) { await fail(d.at, r.id, `${missing} is missing`); continue; }
    await d.at.update(CONTENT, r.id, { [XF.youtubeUpload]: 'uploading' });
    _resetContentCache();
    const videoUrl = await frameDownload(d.frame, s(f[XF.finalAssetUrl]));
    if (!videoUrl) { await fail(d.at, r.id, 'Frame.io gave no download link for the finished video'); continue; }
    const thumbnailUrl = s(f[XF.finalThumbnailUrl]) ? await frameDownload(d.frame, s(f[XF.finalThumbnailUrl])) : '';
    return { id: r.id, title, description, channelName, channelId: CHANNEL_IDS[channelName], videoUrl, thumbnailUrl, visibility: q.visibility, scheduleAt: q.scheduleAt };
  }
  return null;
}

export type MacResult = { ok: true; url: string; visibility: string; note?: string; scheduleAt?: string } | { ok: false; error: string; mayHaveUploaded?: boolean };
/** The fields to save for one upload result (finish.md's rules). Pure; null = not a valid result. */
export function resultFields(res: unknown, scheduleAt: string, now: number): Record<string, unknown> | null {
  if (!res || typeof res !== 'object') return null;
  const o = res as Record<string, unknown>;
  if (o.ok === true) {
    const url = String(o.url ?? '');
    if (!/^https:\/\/(youtu\.be|(www\.|studio\.)?youtube\.com)\//.test(url)) return null;
    const vis = String(o.visibility ?? '');
    const note = String(o.note ?? '').trim();
    const fields: Record<string, unknown> = { [XF.youtubeUrl]: url, [XF.youtubeUpload]: `done: ${vis}${note ? ` · ${note}` : ''}`.slice(0, 200) };
    if (vis === 'public') { fields[XF.publishingStatus] = 'Published'; fields[XF.youtubePublishedAt] = new Date(now).toISOString(); }
    if (vis === 'schedule' && Number.isFinite(Date.parse(scheduleAt))) { fields[XF.publishingStatus] = 'Scheduled'; fields[XF.youtubePublishedAt] = new Date(scheduleAt).toISOString(); }
    return fields;
  }
  if (o.ok === false) {
    const err = String(o.error ?? 'no reason given').replace(/\s+/g, ' ').trim();
    return { [XF.youtubeUpload]: `failed: ${o.mayHaveUploaded ? 'MAY HAVE UPLOADED, check YouTube Studio: ' : ''}${err}`.slice(0, 200) };
  }
  return null;
}

const keyOk = (cfg: Pick<Config, 'macUploaderKey'>, header: unknown): boolean => {
  const got = String(header ?? '').replace(/^Bearer\s+/i, '');
  if (!cfg.macUploaderKey || !got) return false;
  const a = createHash('sha256').update(got).digest(), b = createHash('sha256').update(cfg.macUploaderKey).digest();
  return timingSafeEqual(a, b);
};
const answer = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
async function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  let n = 0; const parts: Buffer[] = [];
  for await (const c of req) { n += (c as Buffer).length; if (n > max) throw new Error('too large'); parts.push(c as Buffer); }
  return Buffer.concat(parts).toString('utf8');
}

/** GET /mac/youtube/next and POST /mac/youtube/result on the engine host. */
export async function handleMacUploader(cfg: Pick<Config, 'macUploaderKey'>, req: http.IncomingMessage, res: http.ServerResponse, url: URL, now = Date.now()): Promise<boolean> {
  if (url.pathname !== '/mac/youtube/next' && url.pathname !== '/mac/youtube/result') return false;
  if (!cfg.macUploaderKey || !deps) { answer(res, 503, { error: 'the Mac uploader is not set up on this server (MAC_UPLOADER_KEY)' }); return true; }
  if (!keyOk(cfg, req.headers.authorization)) { answer(res, 401, { error: 'bad key' }); return true; }
  try {
    if (url.pathname === '/mac/youtube/next' && req.method === 'GET') { answer(res, 200, { job: await nextMacJob(deps) }); return true; }
    if (url.pathname === '/mac/youtube/result' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req, 8_000)) as { id?: unknown; result?: unknown };
      const id = String(b?.id ?? '');
      if (!/^rec[A-Za-z0-9]{14}$/.test(id)) { answer(res, 400, { error: 'bad record id' }); return true; }
      const r = await deps.at.get(CONTENT, id, READ);
      if (!r) { answer(res, 404, { error: 'no such video' }); return true; }
      if (s(r.fields[XF.youtubeUpload]) !== 'uploading') { answer(res, 409, { error: 'that video is not being uploaded' }); return true; }
      const q = (b?.result as { scheduleAt?: unknown } | undefined)?.scheduleAt;
      const fields = resultFields(b?.result, typeof q === 'string' ? q : '', now);
      if (!fields) { answer(res, 400, { error: 'bad result' }); return true; }
      await deps.at.update(CONTENT, id, fields);
      _resetContentCache();
      answer(res, 200, { ok: true });
      return true;
    }
    answer(res, 405, { error: 'wrong method' });
  } catch (e) {
    console.log(JSON.stringify({ level: 'warn', message: 'mac uploader request failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
    answer(res, 500, { error: 'HQ could not answer; the Mac tries again next minute' });
  }
  return true;
}
