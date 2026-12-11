// Finished Instagram story images (Alex 2026-12-10: "Sienna's making the whole thing and uploading and scheduling
// the stories"). Each frame becomes one 1080x1920 JPEG: its photo (whole, over a blurred fill, unless it is a tall
// shot) and the frame's words (and CTA line) in white with a black outline (Alex's style, 2026-12-11). Kept in the database (story_images) and served at a signed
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

/** Text as a transparent PNG, wrapped to `width` px and centred, in one colour. */
async function textPng(text: string, weight: 'Bold' | 'Regular', size: number, width: number, color = 'white'): Promise<{ png: Buffer; w: number; h: number }> {
  const fontfile = fontFile(weight);
  const png = await sharp({ text: { text: `<span foreground="${color}">${esc(text)}</span>`, font: `Inter ${weight === 'Bold' ? 'Bold ' : ''}${size}`, ...(fontfile ? { fontfile } : {}), width, rgba: true, wrap: 'word', align: 'centre', dpi: 72, spacing: Math.round(size * 0.22) } }).png().toBuffer();
  const m = await sharp(png).metadata();
  return { png, w: m.width ?? width, h: m.height ?? size };
}

/**
 * Alex's story text (2026-12-11: "white text with black outline… easy to read"): white words with a solid black
 * outline `stroke` px thick, as one transparent PNG (the outline is the black text drawn around a circle).
 */
export async function outlinedText(text: string, weight: 'Bold' | 'Regular', size: number, width: number, stroke: number): Promise<{ png: Buffer; w: number; h: number }> {
  const white = await textPng(text, weight, size, width, 'white');
  const black = await textPng(text, weight, size, width, 'black');
  const w = white.w + 2 * stroke, h = white.h + 2 * stroke;
  const ring: { input: Buffer; left: number; top: number }[] = [];
  for (const r of [stroke, Math.round(stroke * 0.55)]) for (let i = 0; i < 24; i++) {
    const a = (i / 24) * 2 * Math.PI;
    ring.push({ input: black.png, left: stroke + Math.round(Math.cos(a) * r), top: stroke + Math.round(Math.sin(a) * r) });
  }
  const png = await sharp({ create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([...ring, { input: white.png, left: stroke, top: stroke }]).png().toBuffer();
  return { png, w, h };
}

/** A part of the photo to show, as fractions of its width and height (from the photo check). */
export interface CropBox { x: number; y: number; w: number; h: number }
/** The pixel area of a crop box, kept inside the photo and at least 35% of each side (so it never gets blurry). Pure. */
export function cropArea(box: CropBox | null | undefined, W: number, H: number): { left: number; top: number; width: number; height: number } {
  if (!box || ![box.x, box.y, box.w, box.h].every((n) => Number.isFinite(n))) return { left: 0, top: 0, width: W, height: H };
  const cw = Math.min(1, Math.max(0.35, box.w)), ch = Math.min(1, Math.max(0.35, box.h));
  const cx = Math.min(1 - cw, Math.max(0, box.x - (cw - box.w) / 2)), cy = Math.min(1 - ch, Math.max(0, box.y - (ch - box.h) / 2));
  const left = Math.round(cx * W), top = Math.round(cy * H);
  return { left, top, width: Math.max(1, Math.min(W - left, Math.round(cw * W))), height: Math.max(1, Math.min(H - top, Math.round(ch * H))) };
}

/** Instagram covers about this much at the top (name bar) and bottom (reply bar) of a story. */
const SAFE_TOP = 250, SAFE_BOTTOM = STORY_H - 300;

/**
 * One finished story frame: 1080x1920 JPEG. `copy` is the main words; `cta` an optional last line; `crop` the part
 * of the photo to show (whole photo when empty). A photo that is not a tall 9:16 shot is shown whole, over a soft
 * blurred copy of itself (Alex 2026-12-11: "zooming it out with the blurred bottom and top looks a lot better"),
 * with the words in the free space above it when they fit there.
 */
export async function renderStoryImage(photo: Uint8Array, copy: string, cta = '', crop?: CropBox | null): Promise<Buffer> {
  const upright = await sharp(photo).rotate().toBuffer();
  const meta = await sharp(upright).metadata();
  const area = cropArea(crop, meta.width ?? STORY_W, meta.height ?? STORY_H);
  const pic = await sharp(upright).extract(area).toBuffer();
  const ratio = area.width / area.height;
  // Text first: its height decides where the photo goes.
  const inner = STORY_W - 2 * 90;
  let size = copy.length > 220 ? 46 : copy.length > 140 ? 54 : 62;
  let main = await outlinedText(copy.trim() || ' ', 'Bold', size, inner, 8);
  while (main.h > 820 && size > 36) { size -= 6; main = await outlinedText(copy.trim(), 'Bold', size, inner, 8); }
  const line = cta.trim() ? await outlinedText(cta.trim(), 'Bold', Math.round(size * 0.66), inner, 6) : null;
  const gap = line ? 28 : 0;
  const textH = main.h + gap + (line?.h ?? 0);
  const layers: { input: Buffer; left: number; top: number }[] = [];
  let base: Buffer;
  let textTop: number;
  if (ratio >= 0.5 && ratio <= 0.62) {
    // A tall photo fills the screen; the words sit in the lower middle.
    base = await sharp(pic).resize(STORY_W, STORY_H, { fit: 'cover', position: 'attention' }).toBuffer();
    textTop = Math.min(SAFE_BOTTOM - textH, Math.round(STORY_H * 0.64 - textH / 2));
  } else {
    // The whole photo, over a blurred, darker copy of itself filling the screen.
    base = await sharp(pic).resize(STORY_W, STORY_H, { fit: 'cover' }).blur(40).modulate({ brightness: 0.6 }).toBuffer();
    const fitW = ratio > STORY_W / STORY_H ? STORY_W : Math.round(STORY_H * ratio);
    const fitH = ratio > STORY_W / STORY_H ? Math.round(STORY_W / ratio) : STORY_H;
    const fg = await sharp(pic).resize(fitW, fitH).toBuffer();
    let top = Math.round((STORY_H - fitH) / 2);
    const above = SAFE_TOP + textH + 60;
    if (above + fitH <= STORY_H - 120) {
      top = Math.max(top, above);
      textTop = Math.max(SAFE_TOP, Math.round((SAFE_TOP + top - 60 - textH) / 2));
    } else textTop = Math.min(SAFE_BOTTOM - textH, Math.round(STORY_H * 0.64 - textH / 2));
    layers.push({ input: fg, left: Math.round((STORY_W - fitW) / 2), top });
  }
  textTop = Math.max(SAFE_TOP - 60, textTop);
  layers.push({ input: main.png, left: Math.round((STORY_W - main.w) / 2), top: textTop });
  if (line) layers.push({ input: line.png, left: Math.round((STORY_W - line.w) / 2), top: textTop + main.h + gap });
  return sharp(base).composite(layers).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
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
