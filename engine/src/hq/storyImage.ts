// Finished Instagram story images (Alex 2026-12-10: "Sienna's making the whole thing and uploading and scheduling
// the stories"). Each frame becomes one 1080x1920 JPEG: its photo (whole, over a blurred fill, unless it is a tall
// shot) and the frame's words (and CTA line) in white with a black outline (Alex's style, 2026-12-11), placed around
// the picture and off faces, in a different spot slide to slide. Kept in the database (story_images) and served at a signed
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

/** Where each frame's words would rather sit, as a fraction of the height (frame 1 high, frame 2 low, …), so the
 * words are not in the same spot on every slide (Alex 2026-12-11). Pure. */
export function preferredSpot(frame: number): number {
  const spots = [0.24, 0.74, 0.36, 0.64, 0.28, 0.78];
  return spots[(Math.max(1, Math.floor(frame || 1)) - 1) % spots.length];
}

interface Rect { x: number; y: number; w: number; h: number }
const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Luminance sums of an image (4x smaller), to measure how busy and how bright any box of it is. */
async function lumaMap(img: Buffer): Promise<(r: Rect) => { mean: number; sd: number }> {
  const k = 4, w = STORY_W / k, h = STORY_H / k;
  const raw = await sharp(img).resize(w, h, { fit: 'fill' }).greyscale().raw().toBuffer();
  const S = new Float64Array((w + 1) * (h + 1)), Q = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = raw[y * w + x], i = (y + 1) * (w + 1) + x + 1;
    S[i] = v + S[i - 1] + S[i - w - 1] - S[i - w - 2];
    Q[i] = v * v + Q[i - 1] + Q[i - w - 1] - Q[i - w - 2];
  }
  return (r) => {
    const x0 = Math.max(0, Math.floor(r.x / k)), y0 = Math.max(0, Math.floor(r.y / k));
    const x1 = Math.min(w, Math.ceil((r.x + r.w) / k)), y1 = Math.min(h, Math.ceil((r.y + r.h) / k));
    const n = Math.max(1, (x1 - x0) * (y1 - y0));
    const at = (A: Float64Array, x: number, y: number) => A[y * (w + 1) + x];
    const sum = (A: Float64Array) => at(A, x1, y1) - at(A, x0, y1) - at(A, x1, y0) + at(A, x0, y0);
    const mean = sum(S) / n;
    return { mean, sd: Math.sqrt(Math.max(0, sum(Q) / n - mean * mean)) };
  };
}

/** A spot for the words: lower is better. Faces are never covered; calm, darker parts and the blurred fill beat a
 * busy or bright part of the photo; the frame's preferred height breaks ties so the spot changes slide to slide. Pure. */
export function spotScore(o: { text: Rect; faces: Rect[]; mean: number; sd: number; onFill: boolean; frame: number }): number {
  const pad = 24;
  const box = { x: o.text.x - pad, y: o.text.y - pad, w: o.text.w + 2 * pad, h: o.text.h + 2 * pad };
  let s = 0;
  for (const f of o.faces) { const a = overlap(box, f); if (a > 0) s += 1000 + 2000 * a / Math.max(1, f.w * f.h); }
  s += o.sd * 2.2 + Math.max(0, o.mean - 150) * 1.2;
  if (o.onFill) s -= 25;
  s += Math.abs((o.text.y + o.text.h / 2) / STORY_H - preferredSpot(o.frame)) * 90;
  return s;
}

/**
 * One finished story frame: 1080x1920 JPEG. `copy` is the main words; `cta` an optional last line; `crop` the part
 * of the photo to show (whole photo when empty). A photo that is not a tall 9:16 shot is shown whole, over a soft
 * blurred copy of itself (Alex 2026-12-11: "zooming it out with the blurred bottom and top looks a lot better").
 * The words go around the picture (Alex 2026-12-11: "you see how I put the text like around the picture… it shouldn't
 * be in the same spot for every picture"): above or below the photo in the blurred fill, or on a calm part of it,
 * never over a face (`faces`, from the photo check, as fractions of the whole photo); `frame` (1, 2, …) moves the
 * preferred spot from slide to slide.
 */
/**
 * One sentence stays on one line: a line that does not end a sentence (no . ? ! or …) is joined to the next one, so a
 * sentence is never split by an empty line (Alex 2026-12-11 drafts: "Would you trust AI" [gap] "to check your campaign
 * data?"). Lines ending in "..." are kept apart on purpose. Pure.
 */
export function joinLines(copy: string): string {
  const parts = copy.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    const prev = out.at(-1);
    if (prev !== undefined && !/[.?!…:"”')\]]$/.test(prev)) out[out.length - 1] = `${prev} ${p}`;
    else out.push(p);
  }
  return out.join('\n\n');
}

export async function renderStoryImage(photo: Uint8Array, copy: string, cta = '', crop?: CropBox | null, opts: { faces?: CropBox[] | null; frame?: number } = {}): Promise<Buffer> {
  const upright = await sharp(photo).rotate().toBuffer();
  const meta = await sharp(upright).metadata();
  const W = meta.width ?? STORY_W, H = meta.height ?? STORY_H;
  const area = cropArea(crop, W, H);
  const pic = await sharp(upright).extract(area).toBuffer();
  const ratio = area.width / area.height;
  const frame = opts.frame ?? 1;
  copy = joinLines(copy);
  const inner = STORY_W - 2 * 90;
  // Faces in the photo's own pixels (inside the crop), made a third bigger each way: the AI's boxes are rough, and
  // words must never touch a face (Alex 2026-12-11: "shouldn't ever be over faces").
  const faces = (opts.faces ?? []).filter((f) => [f.x, f.y, f.w, f.h].every(Number.isFinite)).slice(0, 12)
    .map((f) => ({ x: (f.x - f.w / 3) * W - area.left, y: (f.y - f.h / 3) * H - area.top, w: f.w * W * 5 / 3, h: f.h * H * 5 / 3 }));
  const placed = (left: number, top: number, scale: number): Rect[] => faces.map((f) => ({ x: left + f.x * scale, y: top + f.y * scale, w: f.w * scale, h: f.h * scale }));
  const fill = await sharp(pic).resize(STORY_W, STORY_H, { fit: 'cover' }).blur(40).modulate({ brightness: 0.6 }).toBuffer();
  const full = Math.min(STORY_W / area.width, STORY_H / area.height);
  const steps = (from: number, to: number) => { const out: number[] = []; for (let y = from; y <= to; y += 30) out.push(y); if (!out.length) out.push(Math.max(SAFE_TOP - 60, Math.min(from, to))); return out; };
  type Place = { base: Buffer; faces: Rect[]; photo: Rect | null; spots: number[]; shrink: number; escape?: boolean };

  // Lay the words out at one size; returns the best spot. Smaller sizes are tried only when every spot touches a face.
  const layout = async (size: number) => {
    let main = await outlinedText(copy.trim() || ' ', 'Bold', size, inner, 8);
    while (main.h > 820 && size > 36) { size -= 6; main = await outlinedText(copy.trim(), 'Bold', size, inner, 8); }
    const line = cta.trim() ? await outlinedText(cta.trim(), 'Bold', Math.round(size * 0.66), inner, 6) : null;
    const gap = line ? 28 : 0;
    const textH = main.h + gap + (line?.h ?? 0);
    const textW = Math.max(main.w, line?.w ?? 0);
    const textX = Math.round((STORY_W - textW) / 2);
    const places: Place[] = [];
    const tallShot = ratio >= 0.5 && ratio <= 0.62;
    const put = async (scale: number, top: number, spots: number[]) => {
      const w = Math.round(area.width * scale), h = Math.round(area.height * scale), left = Math.round((STORY_W - w) / 2);
      const base = await sharp(fill).composite([{ input: await sharp(pic).resize(w, h).toBuffer(), left, top }]).toBuffer();
      // A tall shot is made smaller only to keep the words off a face.
      places.push({ base, faces: placed(left, top, scale), photo: { x: left, y: top, w, h }, spots, shrink: 1 - scale / full, escape: tallShot });
    };
    if (tallShot) {
      // A tall shot fills the screen.
      const scale = Math.max(STORY_W / area.width, STORY_H / area.height);
      const left = Math.round((STORY_W - area.width * scale) / 2), top = Math.round((STORY_H - area.height * scale) / 2);
      const base = await sharp(pic).resize(Math.round(area.width * scale), Math.round(area.height * scale)).extract({ left: -left, top: -top, width: STORY_W, height: STORY_H }).toBuffer();
      places.push({ base, faces: placed(left, top, scale), photo: null, spots: steps(SAFE_TOP - 60, SAFE_BOTTOM - textH), shrink: 0 });
    } else {
      // The whole photo in the middle, words on it.
      const h = Math.round(area.height * full);
      await put(full, Math.round((STORY_H - h) / 2), steps(SAFE_TOP - 60, SAFE_BOTTOM - textH));
    }
    // Words in the blurred fill above or below the photo, the photo made smaller as far as it has to be (any shot).
    const room = SAFE_BOTTOM - SAFE_TOP;
    const scale = Math.min(full, (STORY_H - 80 - SAFE_TOP - textH - 50) / area.height, STORY_W / area.width);
    if (scale >= full * 0.35) {
      const h = area.height * scale, group = textH + 50 + h;
      const y0 = Math.max(SAFE_TOP - 40, Math.round(SAFE_TOP + (room - group) / 2));
      await put(scale, Math.round(Math.min(STORY_H - 40 - h, y0 + textH + 50)), [y0]);
      const yTop = Math.max(40, Math.round(SAFE_BOTTOM - group - Math.max(0, (room - group) / 2)));
      const textTop = Math.min(SAFE_BOTTOM - textH, Math.round(yTop + h + 50));
      await put(scale, yTop, [textTop]);
    }
    let best: { place: Place; top: number; score: number; hit: boolean } | null = null;
    for (const place of places) {
      const luma = await lumaMap(place.base);
      for (const top of place.spots) {
        const text = { x: textX, y: top, w: textW, h: textH };
        const { mean, sd } = luma(text);
        const onFill = !!place.photo && overlap(text, place.photo) < text.w * text.h * 0.05;
        const hit = coversFace(text, place.faces);
        // A smaller photo costs a little; a face costs more than anything else.
        const score = spotScore({ text, faces: place.faces, mean, sd, onFill, frame }) + Math.max(0, place.shrink - 0.28) * 250 + (place.escape ? 300 : 0);
        if (!best || (best.hit && !hit) || (best.hit === hit && score < best.score)) best = { place, top, score, hit };
      }
    }
    return { ...best!, main, line, gap };
  };
  let size = copy.length > 220 ? 46 : copy.length > 140 ? 54 : 62;
  let out = await layout(size);
  while (out.hit && size > 36) { size -= 8; out = await layout(size); }
  const { place, top, main, line, gap } = out;
  const layers = [{ input: main.png, left: Math.round((STORY_W - main.w) / 2), top }];
  if (line) layers.push({ input: line.png, left: Math.round((STORY_W - line.w) / 2), top: top + main.h + gap });
  return sharp(place.base).composite(layers).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

/** Do the words (with a margin) touch any face? Pure. */
export function coversFace(text: Rect, faces: Rect[]): boolean {
  const pad = 24;
  const box = { x: text.x - pad, y: text.y - pad, w: text.w + 2 * pad, h: text.h + 2 * pad };
  return faces.some((f) => overlap(box, f) > 0);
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
