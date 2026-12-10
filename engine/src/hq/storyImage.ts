// Finished Instagram story images (Alex 2026-12-10: "Sienna's making the whole thing and uploading and scheduling
// the stories"). Each frame becomes one 1080x1920 JPEG: its photo filling the screen, a soft dark fade, and the
// frame's words (and CTA line) in white on a dark panel. Kept in the database (story_images) and served at a signed
// public link on the engine host, so HQ can show it and Instagram can fetch it when it is posted.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import sharp from 'sharp';
import type { Db } from '../db/pool.js';

export const STORY_W = 1080;
export const STORY_H = 1920;

const here = path.dirname(fileURLToPath(import.meta.url));
/** The bundled font (Inter, OFL): engine/assets/fonts in dev, /app/assets/fonts in the image. */
export function fontFile(weight: 'Bold' | 'Regular'): string {
  const name = `Inter-${weight}.otf`;
  for (const p of [path.join(here, '..', '..', 'assets', 'fonts', name), path.join(here, '..', '..', '..', 'assets', 'fonts', name), path.join(process.cwd(), 'assets', 'fonts', name)]) if (existsSync(p)) return p;
  return '';
}

const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Text as a transparent PNG, wrapped to `width` px. */
async function textPng(text: string, weight: 'Bold' | 'Regular', size: number, width: number): Promise<{ png: Buffer; w: number; h: number }> {
  const fontfile = fontFile(weight);
  const png = await sharp({ text: { text: `<span foreground="white">${esc(text)}</span>`, font: `Inter ${weight === 'Bold' ? 'Bold ' : ''}${size}`, ...(fontfile ? { fontfile } : {}), width, rgba: true, wrap: 'word', align: 'left', dpi: 72, spacing: Math.round(size * 0.25) } }).png().toBuffer();
  const m = await sharp(png).metadata();
  return { png, w: m.width ?? width, h: m.height ?? size };
}

/** One finished story frame: 1080x1920 JPEG. `copy` is the main words; `cta` an optional last line. */
export async function renderStoryImage(photo: Uint8Array, copy: string, cta = ''): Promise<Buffer> {
  const base = await sharp(photo).rotate().resize(STORY_W, STORY_H, { fit: 'cover', position: 'attention' }).toBuffer();
  const fade = Buffer.from(`<svg width="${STORY_W}" height="${STORY_H}" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">`
    + `<stop offset="0" stop-color="#000" stop-opacity="0.25"/><stop offset="0.45" stop-color="#000" stop-opacity="0.1"/><stop offset="1" stop-color="#000" stop-opacity="0.65"/></linearGradient></defs>`
    + `<rect width="100%" height="100%" fill="url(#g)"/></svg>`);
  const pad = 56, inner = STORY_W - 2 * 72 - 2 * pad;
  // Long copy gets a smaller size so it always fits.
  let size = copy.length > 220 ? 44 : copy.length > 140 ? 52 : 60;
  let main = await textPng(copy.trim() || ' ', 'Bold', size, inner);
  while (main.h > 900 && size > 36) { size -= 6; main = await textPng(copy.trim(), 'Bold', size, inner); }
  const line = cta.trim() ? await textPng(cta.trim(), 'Regular', Math.round(size * 0.7), inner) : null;
  const gap = line ? 36 : 0;
  const boxH = pad * 2 + main.h + gap + (line?.h ?? 0);
  const boxW = STORY_W - 2 * 72;
  const top = Math.max(260, Math.round(STORY_H * 0.62 - boxH / 2));
  const box = Buffer.from(`<svg width="${boxW}" height="${boxH}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="36" fill="#000" fill-opacity="0.7"/></svg>`);
  return sharp(base).composite([
    { input: fade, left: 0, top: 0 },
    { input: box, left: 72, top },
    { input: main.png, left: 72 + pad, top: top + pad },
    ...(line ? [{ input: line.png, left: 72 + pad, top: top + pad + main.h + gap }] : []),
  ]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

/** The signature in a story image link (ENGINE_SECRET). Pure. */
export function storyImageSig(secret: string, frameId: string): string {
  return createHmac('sha256', secret).update(`story-image:${frameId}`).digest('base64url').slice(0, 32);
}
/** The public link of a frame's finished image (engine host). Pure. */
export function storyImageUrl(cfg: { enginePublicUrl: string; engineSecret: string }, frameId: string, version = ''): string {
  return `${cfg.enginePublicUrl}/story-image/${frameId}.jpg?s=${storyImageSig(cfg.engineSecret, frameId)}${version ? `&v=${encodeURIComponent(version)}` : ''}`;
}

export async function saveStoryImage(db: Db, frameId: string, jpeg: Buffer): Promise<void> {
  await db.query(`INSERT INTO story_images (frame_id, jpeg, updated_at) VALUES ($1,$2,now()) ON CONFLICT (frame_id) DO UPDATE SET jpeg=EXCLUDED.jpeg, updated_at=now()`, [frameId, jpeg]);
}

/** GET /story-image/<frameId>.jpg?s=<sig>: the finished image, for HQ and for Instagram to fetch. */
export async function handleStoryImage(db: Db, cfg: { engineSecret: string }, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const m = url.pathname.match(/^\/story-image\/(rec[A-Za-z0-9]{14})\.jpg$/);
  if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const want = Buffer.from(storyImageSig(cfg.engineSecret, m[1]));
  const got = Buffer.from(url.searchParams.get('s') ?? '');
  if (got.length !== want.length || !timingSafeEqual(got, want)) { res.writeHead(404); res.end(); return true; }
  const row = (await db.query(`SELECT jpeg FROM story_images WHERE frame_id=$1`, [m[1]])).rows[0];
  if (!row) { res.writeHead(404); res.end(); return true; }
  const jpeg = row.jpeg as Buffer;
  res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(jpeg.length), 'cache-control': 'public, max-age=300' });
  res.end(req.method === 'HEAD' ? undefined : jpeg);
  return true;
}
