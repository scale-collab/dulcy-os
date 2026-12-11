// Sienna's look at a story photo before she uses it (Alex 2026-12-11): is Alex in it, does a stranger's face show,
// is it a trading screenshot, and which part to show ("crop to me, not my friends or my dad's family"; "avoid
// strangers' faces"; trading screenshots "only if necessary"). One AI look per photo, kept in story_photo_checks
// with the photo's look-alike signature, so a photo is never paid for twice.
import sharp from 'sharp';
import type { CropBox } from './storyImage.js';

/** A solo selfie of Alex in Frame.io "Clips We Can Use" (the reference the check compares faces with). */
export const ALEX_REFERENCE_PHOTO = 'fa8e70be-c6cf-4d25-a42a-978de36df63a';

/** `faces`: every face or head in the photo, as fractions of its width and height, so the words never cover one
 * (Alex 2026-12-11: "why are you going to use a text to block the entire faces?"). Missing on checks made before that. */
export interface PhotoCheck { kind: 'personal' | 'trading' | 'screenshot' | 'other'; alex: boolean; use: boolean; crop: CropBox | null; quality: number; reason: string; faces?: CropBox[] }

/** The check's instructions. Pure. */
export function photoCheckPrompt(): string {
  return [
    'Image 1 is a reference photo of Alexander Woung, the account owner. Image 2 is a photo he may use in his Instagram story. Return strict JSON only:',
    '{"kind":"personal|trading|screenshot|other","alex":true,"use":true,"crop":{"x":0,"y":0,"w":1,"h":1},"faces":[{"x":0.4,"y":0.1,"w":0.2,"h":0.2}],"quality":7,"reason":"few words"}',
    'kind: "trading" for a screenshot of trades, stock or crypto charts, a brokerage or bank balance; "screenshot" for any other screenshot or text image; "personal" for a photo from his life; else "other".',
    'alex: true if Alexander (image 1) is in image 2.',
    'use: false when the main subject is a person who is not Alexander, when a stranger\'s face is clear and cannot be cropped out, when the photo is blurry, very dark or ugly, or when it shows private details (addresses, emails, phone or account numbers). Otherwise true.',
    'crop: the part of image 2 to show, as fractions of its width and height (x, y = top-left corner), or null to show the whole photo. Show the whole photo for scenery, objects and for a group of friends having fun together with Alexander. When Alexander is with family, with older adults, or the others fill most of the frame, crop to Alexander. When a stranger (a passenger, a passer-by, anyone not posing with him) is visible, crop them out, for example show more of the seat or the floor. A crop keeps at least 40% of the width and 40% of the height.',
    'faces: a box around every human face or head in image 2 (forehead to chin, ear to ear, including hair), as fractions of the WHOLE image 2 (not the crop); [] when there are none. Words will be placed so they never cover these.',
    'quality: 1 to 10, how good it looks as a story photo (sharp, well lit, interesting).',
  ].join('\n');
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
/** The check from the AI answer; null if it cannot be read. Pure. */
export function parsePhotoCheck(answer: any): PhotoCheck | null {
  let text = String(answer?.output_text ?? '');
  if (!text) for (const o of Array.isArray(answer?.output) ? answer.output : []) for (const c of Array.isArray(o?.content) ? o.content : []) if (c?.type === 'output_text' && !text) text = String(c.text ?? '');
  let j: any; try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const kind = (['personal', 'trading', 'screenshot', 'other'] as const).find((k) => k === j.kind) ?? 'other';
  const c = j.crop && typeof j.crop === 'object' ? j.crop : null;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  let crop: CropBox | null = c ? { x: clamp(num(c.x, 0)), y: clamp(num(c.y, 0)), w: clamp(num(c.w, 1)), h: clamp(num(c.h, 1)) } : null;
  if (crop && crop.w >= 0.97 && crop.h >= 0.97) crop = null;
  const faces = (Array.isArray(j.faces) ? j.faces : []).filter((b: any) => b && typeof b === 'object').slice(0, 12)
    .map((b: any) => ({ x: clamp(num(b.x, 0)), y: clamp(num(b.y, 0)), w: clamp(num(b.w, 0)), h: clamp(num(b.h, 0)) }))
    .filter((b: CropBox) => b.w > 0.005 && b.h > 0.005);
  return { kind, alex: j.alex === true, use: j.use !== false, crop, faces, quality: Math.min(10, Math.max(1, Math.round(num(j.quality, 5)))), reason: String(j.reason ?? '').slice(0, 200) };
}

/** A photo made small for the check (768 px, JPEG), as a data link. */
export async function checkImage(bytes: Uint8Array): Promise<string> {
  const jpg = await sharp(bytes).rotate().resize(768, 768, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

/** Trading screenshots only for a money or results topic (Alex 2026-12-11: "only if necessary"). Pure. */
export const moneyTopic = (text: string) => /\b(trad(e|es|ing)|stocks?|invest\w*|financ\w*|money|portfolio|wealth|nvidia)\b/i.test(text);

/** May this photo go in a story on this topic? A photo never checked (null) may. Pure. */
export function photoAllowed(c: PhotoCheck | null, topic: string): boolean {
  if (!c) return true;
  if (!c.use) return false;
  if (c.kind === 'trading') return moneyTopic(topic);
  return true;
}

type Q = { query: (q: string, p?: unknown[]) => Promise<{ rows: any[] }> };
/** A check made before faces were looked at (2026-12-11) is done again once, so the words can avoid them. Pure. */
export const hasFaces = (c: PhotoCheck | null): c is PhotoCheck => !!c && Array.isArray(c.faces);
/** The saved check of a photo (null = not checked yet). */
export async function savedCheck(db: Q, photoId: string): Promise<PhotoCheck | null> {
  const r = (await db.query(`SELECT result FROM story_photo_checks WHERE photo_id=$1`, [photoId])).rows[0];
  return r?.result && typeof r.result === 'object' && 'use' in r.result ? r.result as PhotoCheck : null;
}
export async function saveCheck(db: Q, photoId: string, result: PhotoCheck | null, sig: unknown): Promise<void> {
  await db.query(`INSERT INTO story_photo_checks (photo_id, result, sig, checked_at) VALUES ($1,$2,$3,now())
    ON CONFLICT (photo_id) DO UPDATE SET result=COALESCE(EXCLUDED.result, story_photo_checks.result), sig=COALESCE(EXCLUDED.sig, story_photo_checks.sig), checked_at=now()`,
  [photoId, result ? JSON.stringify(result) : null, sig ? JSON.stringify(sig) : null]);
}
