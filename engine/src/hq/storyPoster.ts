// Sienna posts the stories (Alex 2026-12-10: "Sienna's making the whole thing and uploading and scheduling the
// stories"). Every 5 minutes: each story frame that is Approved (Alex approved its sequence in HQ) and whose time has
// come is made into its finished image again (from its current words and photo) and posted to Instagram as a story
// through the Instagram API (container with media_type STORIES, then media_publish). The frame becomes Posted; when
// every frame of a sequence is posted, the sequence does too. A frame more than 6 hours late is not posted (Failed,
// "missed its time"). Each frame is claimed in story_posts first, so it is never posted twice.
// Needs IG_USER_ID and IG_ACCESS_TOKEN; without them nothing happens. Stickers (polls, links) cannot be added this way.
import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createFrameio } from '../providers/frameio.js';
import { FR, SQ, STORY_FRAMES, STORY_SEQ } from './contentStories.js';
import { photoKey } from './contentStoryJob.js';
import { renderStoryImage, saveStoryImage, storyImageUrl } from './storyImage.js';
import { savedCheck } from './storyPhotoCheck.js';
import { _resetContentCache } from './content.js';
import { openSecret, sealSecret } from '../instant/secrets.js';

const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
/** Story Frames → Automation Error. */
export const FR_ERROR = 'fldIa80YArqZD4sRR';
export const LATE_LIMIT_MS = 6 * 3600_000;
export const MAX_PER_TICK = 6;

export interface IgCfg { igUserId?: string; igAccessToken?: string; igApiUrl: string }
export const igReady = (cfg: IgCfg) => !!(cfg.igUserId && cfg.igAccessToken);

/** Post one image as an Instagram story; returns the published media id. `token` = the current login. */
export async function postStory(cfg: IgCfg, imageUrl: string, f: typeof fetch = fetch, waitMs = 2_000, token = cfg.igAccessToken ?? ''): Promise<string> {
  const call = async (method: 'GET' | 'POST', path: string, params: Record<string, string> = {}) => {
    const q = new URLSearchParams({ ...params, access_token: token }).toString();
    const res = await f(`${cfg.igApiUrl}/${path}${method === 'GET' ? `?${q}` : ''}`, {
      method, headers: method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
      body: method === 'POST' ? q : undefined, signal: AbortSignal.timeout(60_000),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || j?.error) throw new Error(`Instagram ${path.split('/').pop()}: ${String(j?.error?.message ?? `HTTP ${res.status}`).slice(0, 200)}`);
    return j;
  };
  const container = String((await call('POST', `${cfg.igUserId}/media`, { media_type: 'STORIES', image_url: imageUrl })).id ?? '');
  if (!container) throw new Error('Instagram media: no container id');
  for (let i = 0; i < 15; i++) {
    const st = String((await call('GET', container, { fields: 'status_code' })).status_code ?? '');
    if (st === 'FINISHED') break;
    if (st === 'ERROR' || st === 'EXPIRED') throw new Error(`Instagram could not take the image (${st})`);
    if (i === 14) throw new Error('Instagram was still processing the image after 15 checks');
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const id = String((await call('POST', `${cfg.igUserId}/media_publish`, { creation_id: container })).id ?? '');
  if (!id) throw new Error('Instagram media_publish: no media id');
  return id;
}

export interface PosterDeps {
  at: Pick<ReturnType<typeof createAirtableClient>, 'list' | 'update'>;
  photo: (url: string) => Promise<Uint8Array | null>;
  post: (imageUrl: string) => Promise<string>;
  now?: number;
}

/** One pass: post the frames that are due. Returns what happened. */
export async function postDueStories(db: Db, cfg: Pick<Config, 'enginePublicUrl' | 'engineSecret'>, d: PosterDeps): Promise<{ posted: number; failed: number; missed: number }> {
  const now = d.now ?? Date.now();
  const rows = await d.at.list(STORY_FRAMES, `{Status}='Approved'`, [FR.sequence, FR.number, FR.copy, FR.cta, FR.photo, FR.at, FR.status], 500);
  const due = rows.map((r) => ({ r, t: Date.parse(s(r.fields[FR.at])) })).filter((x) => Number.isFinite(x.t) && x.t <= now).sort((a, b) => a.t - b.t).slice(0, MAX_PER_TICK);
  const out = { posted: 0, failed: 0, missed: 0 };
  const seqs = new Set<string>();
  for (const { r, t } of due) {
    const id = r.id;
    const seq = s(r.fields[FR.sequence]);
    if (now - t > LATE_LIMIT_MS) {
      await d.at.update(STORY_FRAMES, id, { [FR.status]: 'Failed', [FR_ERROR]: `Not posted: it missed its time (${new Date(t).toISOString()}) by more than 6 hours.` });
      out.missed++; continue;
    }
    const claim = await db.query(`INSERT INTO story_posts (frame_id) VALUES ($1) ON CONFLICT (frame_id) DO UPDATE SET status='posting', error='', updated_at=now() WHERE story_posts.status='failed' RETURNING frame_id`, [id]);
    if (!claim.rowCount) continue; // already posted, or being posted
    try {
      // The finished image from the frame's current words and photo; the saved one if the photo cannot be read.
      const bytes = await d.photo(s(r.fields[FR.photo])).catch(() => null);
      const chk = bytes ? await savedCheck(db, photoKey(s(r.fields[FR.photo]))).catch(() => null) : null;
      if (bytes) await saveStoryImage(db, id, await renderStoryImage(bytes, s(r.fields[FR.copy]), s(r.fields[FR.cta]), chk?.crop, { faces: chk?.faces, frame: Number(s(r.fields[FR.number])) || 1 }));
      else if (!(await db.query(`SELECT 1 FROM story_images WHERE frame_id=$1`, [id])).rowCount) throw new Error('No image: the photo could not be read from Frame.io.');
      const url = storyImageUrl(cfg, id, String(now));
      const media = await d.post(url);
      await db.query(`UPDATE story_posts SET status='posted', media_id=$2, updated_at=now() WHERE frame_id=$1`, [id, media]);
      await d.at.update(STORY_FRAMES, id, { [FR.status]: 'Posted', [FR.image]: url, [FR_ERROR]: '' });
      out.posted++;
      if (seq) seqs.add(seq);
    } catch (e) {
      const why = String((e as Error)?.message ?? e).slice(0, 500);
      await db.query(`UPDATE story_posts SET status='failed', error=$2, updated_at=now() WHERE frame_id=$1`, [id, why]);
      await d.at.update(STORY_FRAMES, id, { [FR.status]: 'Failed', [FR_ERROR]: why }).catch(() => {});
      out.failed++;
    }
  }
  // A sequence whose frames are all posted is Posted.
  for (const seq of seqs) {
    const links = (await d.at.list(STORY_SEQ, `RECORD_ID()='${seq}'`, [SQ.frameLinks], 1))[0]?.fields[SQ.frameLinks];
    const ids = (Array.isArray(links) ? links : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x)).slice(0, 20);
    if (!ids.length) continue;
    const frames = await d.at.list(STORY_FRAMES, `OR(${ids.map((x) => `RECORD_ID()='${x}'`).join(',')})`, [FR.status], 20);
    if (frames.length && frames.every((x) => s(x.fields[FR.status]) === 'Posted')) await d.at.update(STORY_SEQ, seq, { [SQ.status]: 'Posted' });
  }
  if (out.posted || out.failed || out.missed) _resetContentCache();
  return out;
}

/**
 * The Instagram login in use: IG_ACCESS_TOKEN at first, then the renewed one kept (sealed) in ig_token. A login from
 * Instagram Login lasts 60 days; it is renewed once it is a week old (graph.instagram.com refresh_access_token), so
 * it never runs out while the engine runs. A new IG_ACCESS_TOKEN in .env replaces the kept one.
 */
export async function igToken(db: Db, cfg: IgCfg & { engineSecret: string }, f: typeof fetch = fetch, now = Date.now()): Promise<string> {
  const envTok = cfg.igAccessToken ?? '';
  const row = (await db.query(`SELECT sealed, seed, refreshed_at FROM ig_token WHERE id=1`)).rows[0];
  let tok = envTok;
  let refreshed = 0;
  if (row && row.seed === sealSeed(cfg.engineSecret, envTok)) { try { tok = openSecret(cfg.engineSecret, 'instagram', row.sealed); refreshed = new Date(row.refreshed_at).getTime(); } catch { tok = envTok; } }
  if (!/graph\.instagram\.com/.test(cfg.igApiUrl) || (refreshed && now - refreshed < 7 * 86_400_000)) return tok;
  try {
    const res = await f(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(tok)}`, { signal: AbortSignal.timeout(30_000) });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && j?.access_token) {
      tok = String(j.access_token);
      await db.query(`INSERT INTO ig_token (id, sealed, seed, refreshed_at) VALUES (1,$1,$2,to_timestamp($3/1000.0)) ON CONFLICT (id) DO UPDATE SET sealed=EXCLUDED.sealed, seed=EXCLUDED.seed, refreshed_at=EXCLUDED.refreshed_at`,
        [sealSecret(cfg.engineSecret, 'instagram', tok), sealSeed(cfg.engineSecret, envTok), now]);
    }
  } catch { /* the current login still works until it runs out */ }
  return tok;
}
/** Which .env login the kept one came from (a hash, never the login itself). Pure. */
export const sealSeed = (secret: string, envTok: string) => createHash('sha256').update(`${secret}:ig:${envTok}`).digest('hex').slice(0, 32);

/** The scheduler's 5-minute pass (CONTENT_ENGINE=on, Instagram connected). */
export async function storyPostTick(db: Db, cfg: Config): Promise<void> {
  if (!cfg.contentEngine || !cfg.airtableApiKey || !igReady(cfg)) return;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const frame = createFrameio(db, cfg);
  const photo = async (url: string) => {
    const file = await frame.file(photoKey(url));
    if (!file.downloadUrl) return null;
    const res = await fetch(file.downloadUrl, { signal: AbortSignal.timeout(30_000) });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  };
  const token = await igToken(db, cfg);
  const r = await postDueStories(db, cfg, { at, photo, post: (u) => postStory(cfg, u, fetch, 2_000, token) });
  if (r.posted || r.failed || r.missed) console.log(JSON.stringify({ level: 'info', message: 'instagram stories', ...r }));
}
