// The Content Center in the engine, step 4 (Alex 2026-12-07: "get it done"): Instagram Story sequences.
//   content.story  ← [Content OS] Generate Instagram Story Sequence (2O5ubIH_WhisiQcrqBZlo)
// Record id = the Content Story Sequences row; input.video = the video (Parent Content). Same prompt, model (gpt-5,
// JSON), Frame.io photo library, weekly no-reuse rule, scoring, times and fields as the n8n flow, plus:
//   - any failure sets the sequence to Failed with the reason (n8n left it on "Generating");
//   - the photo library and the week's frames are read in full (n8n read 100 photos per folder and 500 frames);
//   - the times are 9:00 AM New York time and on (n8n used the server's clock).
// Changed 2026-12-10 (Alex: "made up results is not optimal"; "it can use any photo in clips we can use just be in
// mind which clips are used"; same photo back to back): numbers only from the video (checked, rewritten once, else
// Failed), the CTA offers only a real thing (the video), photos from the whole library (loose files and folders),
// least recently used first across all time, and no two look-alike shots in one sequence.
// Nothing is posted here: Alex approves each sequence in HQ, then hq/storyPoster.ts posts it at its times.
import sharp from 'sharp';
import type { Stage } from '../stages/index.js';
import { PermanentError, RetryableError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createFrameio, type FrameItem } from '../providers/frameio.js';
import { createOpenAIClient } from '../providers/openai.js';
import { createSheetsClient } from '../providers/google.js';
import { joinLines, renderStoryImage, saveStoryImage, storyImageUrl, type CropBox } from './storyImage.js';
import { ALEX_REFERENCE_PHOTO, checkImage, hasFaces, parsePhotoCheck, photoAllowed, photoCheckPrompt, savedCheck, saveCheck, type PhotoCheck } from './storyPhotoCheck.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { XF, _resetContentCache } from './content.js';
import { FRAME_PROJECT } from './contentJobs.js';
import { CF_STORIES, FR, SQ, STORY_FRAMES, STORY_SEQ } from './contentStories.js';
import { noDashesDeep } from '../noDashes.js';

// gpt-5 was retired by OpenAI (404 model_not_found, 2026-12-11): use the model the posts already use.
export const STORY_MODEL = 'gpt-5.6';
/** In a sequence's notes once its images have the words placed around the photo, off faces (Alex 2026-12-11). */
export const LAYOUT_NOTE = 'Words placed around the photos (layout v4).';
/** v4 (2026-12-11): faces a hard rule; a sentence never split by an empty line. */
export const LAYOUT_DONE = /layout v4/;
/** The approved story photo library (its child folders hold the photos). */
export const STORY_LIBRARY = '23164113-af93-4cb5-beb6-0f5d6413433d';
/** Story Frames → Parent Content (not in FR). */
export const FR_PARENT = 'flddEloSoTunsdvNJ';
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();

export interface StoryPlanFrame { role?: unknown; copy?: unknown; interactiveElement?: unknown; cta?: unknown; visualPrompt?: unknown }
export interface Photo { id: string; name: string; url: string; updated: string }

/** Monday and Sunday (YYYY-MM-DD) of the week a story date is in. Pure. */
export function storyWeek(date: string): { start: string; end: string } {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new PermanentError(`Story Date is not a date: ${date}`);
  const mon = new Date(d); mon.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
  return { start: mon.toISOString().slice(0, 10), end: sun.toISOString().slice(0, 10) };
}

/**
 * The SOP's story type for each day ("When and what type of story sequences to post", Alex 2026-12-11): Mon
 * Credibility, Tue Value + one lifestyle frame, Wed Educational, Thu Mix, Fri none, Sat Credibility + CTA, Sun
 * Educational + talking head. Keyed by weekday (0 = Sunday).
 */
export const DAY_TYPES: Readonly<Record<number, { type: string; how: string }>> = {
  1: { type: 'Credibility', how: 'Show, don\'t tell, why people should trust Alexander: a real thing he did, built, saw or a result from running Dulcy (only what the source says). No tips today.' },
  2: { type: 'Value + lifestyle', how: 'Give one practical tip people can use today. One middle frame is a lifestyle moment from his life (role Personal / BTS).' },
  3: { type: 'Educational', how: 'Teach how one thing works, step by step, in plain words.' },
  4: { type: 'Mix', how: 'Mix a value frame, a personal frame and a credibility frame around one idea.' },
  6: { type: 'Credibility + CTA', how: 'Show credibility, then end with a clear call to action for the asset.' },
  0: { type: 'Educational + talking head', how: 'Teach one clear idea. Frame 2 is a short personal line in Alexander\'s own words, as if he says it to camera (role Personal / BTS). Write only the words; never a label like "Talking head:".' },
};
/**
 * How the stories sound and read (Alex 2026-12-11, 16 screenshots of his coaches' stories: "understand the format,
 * layout, speaking style... combine his speaking style with mine to create whatever is in the middle of the two").
 * Full notes: skills/sienna-social-content/references/story-style.md.
 */
export const STORY_STYLE = [
  'STYLE: FORM ONLY. The way his coaches write stories is the model for where words sit, the line breaks, the rhythm and how a line is said. Nothing else. They sell sales coaching; Alexander does not. Never copy their topics, lessons, claims, phrases, offers or lifestyle. What the story says comes only from the source material below: Alexander\'s own work at Dulcy (cold email that books sales calls for B2B service businesses, and the AI agents he builds to run it). The voice is in between: their rhythm, his plain warm words.',
  '• One story told across the frames, like a short diary: set the scene, what happened, the proof, the lesson. A frame may end with "..." and the next one pick it up.',
  '• Every sentence on its own line with an empty line between lines (write "\\n\\n" between them). Short statements, first person, casual like a text message; starting a line in lowercase is fine.',
  '• Moves that work (the examples show the shape, not words to reuse): set the scene ("Monday morning." "after a long week of building this..."; never invent a place, trip or event); stacked short lines ("One list.\\n\\nOne offer.\\n\\nOne inbox."); a contrast ("Most people think more emails means more calls.\\n\\nBut the real question is: are the right people reading them?"); say the viewer\'s problem back to them ("Your service is great.\\n\\nYou care about your clients.\\n\\nBut you never know where the next client comes from."); a real number said plainly.',
  '• Show proof, don\'t claim it: only real numbers and results from the source. Calm and sure, never bragging; no money or lifestyle talk.',
  '• Mix the length: some frames are ONE short line and let the photo talk; others carry 3 to 5 lines.',
  '• A client or project win in three short lines: what they did, what happened, the result with its number and timeframe (only when the source gives all of it; no names unless the source names them). A ✅ / ❌ list is fine.',
  '• Two more frame kinds when the source has the facts: the funnel in numbers, one step per line with its count (emails sent, replies, calls booked); and a building update, a short numbered list of what was built or changed, then what comes next.',
  '• Alexander\'s side: plain simple words, warm, like he talks to a friend who runs a business. No big words, no motivational quotes, no coaching talk.',
].join('\n');

/**
 * The call to action of each day, as the SOP says ("When and what type of story sequences to post": only Saturday is
 * "Credibility + CTA"; Alex 2026-12-11: "Follow the SOP"). Saturday asks for one thing: the video's free guide in plain
 * words with its own keyword (never "GUIDE"), or Dulcy's offer (DM CALLS) when there is no guide. Every other day has no
 * call to action: frame 1's poll is the only ask. Keyed by weekday (0 = Sunday). Pure.
 */
export function dayCta(date: string, o: { title: string; guide: string }): { kind: 'none' | 'guide' | 'service'; text: string } {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (day !== 6) return { kind: 'none', text: 'None today (the SOP has a call to action only on Saturday). The last frame ends on the point itself: the result, the lesson or the takeaway. Do not ask for a DM, a reply, a click or a follow.' };
  if (o.guide) return { kind: 'guide', text: `Offer the free guide "${o.guide}" in plain words, like you would say it to a friend. Good: "I made a checklist for your next cold email campaign. Want it? Reply CHECKLIST." Bad: "I made a free one-page 'Pre-Launch Checklist Before Any Cold Email Campaign' with these checks." Pick ONE simple keyword that fits the guide (like CHECKLIST, MATH or STEPS), never GUIDE, and return it as "keyword".` };
  return { kind: 'service', text: 'Dulcy\'s real offer in one simple line: we set up and run cold email that books sales calls for you. Example: "Want us to do this for you? DM me CALLS." No price, guarantee or result that is not in the source.' };
}
/** The day type of a story date (YYYY-MM-DD). Pure. */
export const dayType = (date: string) => DAY_TYPES[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? DAY_TYPES[3];

/**
 * The writer's prompt: the n8n prompt with Alex's rules (2026-12-10: numbers only from the source; the CTA offers
 * only `asset`, a real thing. 2026-12-11: each day follows its SOP type, not the video's topic; the video is
 * material; frame 1 is a poll question; no repeat of the days before). Pure.
 */
export function storyPrompt(o: { count: number; mode: string; framework: string; title: string; brief: string; source: string; asset: string; guide?: string; fix?: string[]; date?: string; recent?: string[]; part?: { n: number; of: number } }): string {
  const day = dayType(o.date ?? '2026-12-16');
  const cta = dayCta(o.date ?? '2026-12-16', { title: o.title, guide: o.guide ?? '' });
  return [
    'Create an Instagram Story sequence for Alexander Woung. Return strict JSON only.',
    `Use ${o.count} frames. Mode: ${o.mode}. Framework: ${o.framework}.`,
    `TODAY'S STORY TYPE: ${day.type}. ${day.how}`,
    'The sequence does NOT have to be about the video below: the video is material to draw ideas, lessons and facts from. Write what fits today\'s story type for business owners who want more sales calls.',
    ...(o.part && o.part.of > 1 ? [`This is story ${o.part.n} of ${o.part.of} made from this video; the others go out on other days. Split the video into ${o.part.of} parts in order and use only the ideas, examples, stories and numbers from part ${o.part.n}. Never retell a story or example from another part (Alex 2026-12-11: the same story on two days is terrible).`] : []),
    ...(o.recent?.length ? [`Already covered in the last 4 weeks and this week (newest first): ${o.recent.join(' | ')}. Do not repeat these topics or angles: find a new one.`] : []),
    'FRAME 1 opens a conversation (the SOP: the first story gets the most views). Usually a poll question with two short answers people reply with ("Do you write your own cold emails?"), or a real question ("If you\'re struggling with cold email right now, what\'s the #1 thing?"), or an invite to DM questions about the topic. Never silly. Role "Hook / Poll", interactive element "Question". Start straight with the question or a scene: never "Quick question", "Quick poll" or any warm-up line, and word it unlike the other days. The copy is the question only; how to answer (like "Reply YES or NO") goes in "cta" alone, never in the copy too.',
    'Only the words people see go in "copy": no labels, notes or directions for Alexander (no "Talking head:", "B-roll:", "Note:", "Visual:").',
    'Follow these rules: at most 35 words a frame, 2 to 5 short lines; simple words a 10 year old understands, said the way Alexander talks to a friend; no long titles in quotes; no AI-sounding hype; do not hard sell unless mode is Promotional.',
    STORY_STYLE,
    'NO DASHES, EVER (Alex): never write a long dash, a short dash or " - " between words, and never start a line with "-". Use a full stop or a comma.',
    cta.kind === 'none' ? 'Frame 1\'s "cta" is how to answer the question. Every other frame\'s "cta" is empty: no call to action today.' : 'Frame 1\'s "cta" is how to answer the question. The middle frames\' "cta" is empty. Only the last frame carries the call to action below.',
    'TRUTH RULE: use only facts, numbers, results, examples and stories that are in the source material below. Never invent a number, percentage, result, client, timeframe, price, guarantee or offer (no "$0", "pay nothing", "17 meetings" unless the source says it). If the source has no number for a point, make the point without a number.',
    `TODAY'S CALL TO ACTION (last frame): ${cta.text}`,
    cta.kind === 'none' ? 'Offer nothing: no template, audit, call, guide or freebie.' : `Never offer anything that does not exist: no template, audit, call or freebie except ${cta.kind === 'guide' ? 'that guide' : 'what today\'s call to action says'}.`,
    `Output shape: {"sequenceTitle":"a short topic name",${cta.kind === 'guide' ? '"keyword":"ONEWORD",' : ''}"frames":[{"frameNumber":1,"role":"Hook / Poll","copy":"...","interactiveElement":"Question","cta":"..."}]}`,
    'Allowed roles: Hook / Poll, Context, Proof, Value, Process, Identity, CTA, Personal / BTS. Allowed interactive elements: None, Question, DM Prompt (written in the copy as text: stickers like polls, quizzes and links cannot be added).',
    ...(o.fix?.length ? [`Your last draft used numbers that are not in the source: ${o.fix.join(', ')}. Write it again without them.`] : []),
    `Video: ${o.title}`,
    `Optional brief: ${o.brief}`,
    `Source material: ${o.source.slice(0, 12000)}`,
  ].join('\n');
}

const NUM_WORDS: Record<string, string> = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', fifteen: '15', twenty: '20', thirty: '30', forty: '40', fifty: '50', hundred: '100', thousand: '1000', half: '50' };
/** The numbers in a text, normalized ("$5,000" → 5000, "26%" → 26, "5k" → 5000, "three" → 3). Pure. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/\d[\d,]*(?:\.\d+)?(k|m)?/g)) {
    let n = Number(m[0].replace(/[,km]/g, ''));
    if (!Number.isFinite(n)) continue;
    if (m[1] === 'k') n *= 1000; if (m[1] === 'm') n *= 1_000_000;
    out.push(String(n));
  }
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) if (NUM_WORDS[w]) out.push(NUM_WORDS[w]);
  return out;
}
/** Numbers a frame's copy or CTA uses that the source never says (1 is always fine). Pure. */
export function madeUpNumbers(frames: StoryPlanFrame[], source: string): string[] {
  const have = new Set(numbersIn(source));
  const bad = new Set<string>();
  for (const f of frames) for (const n of numbersIn(`${s(f.copy)} ${s(f.cta)}`)) if (n !== '1' && !have.has(n)) bad.add(n);
  return [...bad];
}

/** The plan OpenAI returned: a title and 4+ frames (cut to count). Pure. */
const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
/** Lines that are a note for the writer, not words to show (Alex 2026-12-11: "I don't need writer notes"). */
const LABEL = /^\s*(talking head|to camera|b-?roll|note|notes|visual|on screen|on-screen text|voice ?over|caption|scene|frame \d+)\s*:\s*/i;
/** A warm-up opener (Alex 2026-12-11: "Quick question." on every day is terrible). */
const WARMUP = /^\s*(quick (question|poll|one|q)|real quick|question for you|honest question|poll)\s*[.:!?,]*\s*/i;
const ASK = /^\s*(reply|answer|dm|comment|vote|tell me)\b/i;
/**
 * A frame's words as they are shown: writer labels taken off, no warm-up opener on frame 1, and the ask written once
 * (Alex 2026-12-11: frame 1 showed "Reply YES or NO." twice). Pure.
 */
export function cleanFrame(x: StoryPlanFrame, first: boolean): StoryPlanFrame {
  let copy = String(x?.copy ?? '');
  let cta = String(x?.cta ?? '').trim();
  const lines = copy.split('\n').map((l) => l.replace(LABEL, ''));
  if (first) {
    const at = lines.findIndex((l) => l.trim());
    if (at >= 0) { lines[at] = lines[at].replace(WARMUP, ''); lines[at] = lines[at].charAt(0).toUpperCase() + lines[at].slice(1); }
  }
  // The ask already in the words: shown once there, not again as the small line under them.
  if (cta && lines.some((l) => l.trim() && (norm(l) === norm(cta) || (ASK.test(l) && ASK.test(cta))))) cta = '';
  copy = joinLines(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim());
  return { ...x, copy, cta };
}
/** Which of a video's stories this is ("… · Story 2" of 3), so each tells a different part of the video. Pure. */
export function storyPart(name: string, siblings: number): { n: number; of: number } | undefined {
  const n = Number(name.match(/Story (\d+)\s*$/i)?.[1]);
  if (!Number.isFinite(n) || n < 1 || siblings < 2) return undefined;
  return { n: Math.min(n, siblings), of: siblings };
}

export function parseStoryPlan(answer: any, count: number, fallbackTitle: string): { sequenceTitle: string; frames: StoryPlanFrame[]; keyword: string } {
  let text = String(answer?.output_text ?? '');
  if (!text) for (const o of Array.isArray(answer?.output) ? answer.output : []) for (const c of Array.isArray(o?.content) ? o.content : []) if (c?.type === 'output_text' && !text) text = String(c.text ?? '');
  let j: any;
  try { j = noDashesDeep(JSON.parse(text)); } catch { throw new PermanentError('The AI did not return valid story JSON.'); }
  const frames = (Array.isArray(j?.frames) ? j.frames.slice(0, count) : []).map((x: StoryPlanFrame, i: number) => cleanFrame(x, i === 0));
  if (frames.length < 4) throw new PermanentError('The generated story plan contains fewer than four frames.');
  const keyword = String(j.keyword ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
  return { sequenceTitle: String(j.sequenceTitle ?? fallbackTitle), frames, keyword: keyword && keyword !== 'GUIDE' ? keyword : '' };
}

/** The guide Sienna makes from the video for the story CTA (Alex 2026-12-10: "it needs to create the asset to send"). Pure. */
export function assetPrompt(o: { title: string; source: string }): string {
  return [
    'Write a short, useful one-page guide for viewers of Alexander Woung\'s video. Return strict JSON only.',
    'Use only what the video says: no number, result, client, price or claim that is not in the source. Plain, simple words.',
    'Output shape: {"title":"...","intro":"one or two sentences","points":[{"heading":"...","text":"two to four sentences"}]} with 3 to 6 points.',
    `Video: ${o.title}`,
    `Source material: ${o.source.slice(0, 12000)}`,
  ].join('\n');
}
export interface Guide { title: string; intro: string; points: { heading: string; text: string }[] }
/** The guide from the AI answer, points with made-up numbers dropped; null if fewer than 2 points are left. Pure. */
export function parseGuide(answer: any, source: string): Guide | null {
  let text = String(answer?.output_text ?? '');
  if (!text) for (const o of Array.isArray(answer?.output) ? answer.output : []) for (const c of Array.isArray(o?.content) ? o.content : []) if (c?.type === 'output_text' && !text) text = String(c.text ?? '');
  let j: any; try { j = noDashesDeep(JSON.parse(text)); } catch { return null; }
  const title = s(j?.title); const intro = s(j?.intro);
  if (!title || madeUpNumbers([{ copy: `${title} ${intro}` }], source).length) return null;
  const points = (Array.isArray(j?.points) ? j.points : []).map((x: any) => ({ heading: s(x?.heading), text: s(x?.text) }))
    .filter((x: { heading: string; text: string }) => x.heading && x.text && !madeUpNumbers([{ copy: `${x.heading} ${x.text}` }], source).length);
  return points.length >= 2 ? { title, intro, points: points.slice(0, 6) } : null;
}
const esc = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** How long a sequence waits for the guide another sequence of the same video is making. */
export let GUIDE_WAIT_MS = 6 * 60_000;
export let GUIDE_POLL_MS = 5_000;
export function _guideTiming(waitMs: number, pollMs: number) { GUIDE_WAIT_MS = waitMs; GUIDE_POLL_MS = pollMs; }
/** The per-video guide claim (story_guides). A claim older than 10 minutes, or a failed one, can be taken over. */
export class GuideClaims {
  constructor(private db: { query: (q: string, p?: unknown[]) => Promise<{ rows: any[] }> }, private video: string) {}
  async read(): Promise<{ status: string; url: string; title: string } | null> {
    return (await this.db.query(`SELECT status, url, title FROM story_guides WHERE video_id=$1`, [this.video])).rows[0] ?? null;
  }
  async claim(): Promise<boolean> {
    return (await this.db.query(`INSERT INTO story_guides (video_id) VALUES ($1) ON CONFLICT (video_id) DO UPDATE SET status='making', updated_at=now()
      WHERE story_guides.status='failed' OR (story_guides.status='making' AND story_guides.updated_at < now() - interval '10 minutes') RETURNING video_id`, [this.video])).rows.length > 0;
  }
  async done(url: string, title: string) { await this.db.query(`UPDATE story_guides SET status='done', url=$2, title=$3, updated_at=now() WHERE video_id=$1`, [this.video, url, title]); }
  async failed() { await this.db.query(`UPDATE story_guides SET status='failed', updated_at=now() WHERE video_id=$1`, [this.video]); }
}

/** The guide as HTML for Google Docs. Pure. */
export function guideHtml(g: Guide, youtube: string): string {
  return `<html><body><h1>${esc(g.title)}</h1><p>${esc(g.intro)}</p>${g.points.map((p) => `<h2>${esc(p.heading)}</h2><p>${esc(p.text)}</p>`).join('')}`
    + `${youtube ? `<p><b>Watch the full video:</b> <a href="${esc(youtube)}">${esc(youtube)}</a></p>` : ''}<p>Alexander Woung</p></body></html>`;
}

/** The photos among Frame.io items: files that are images, with a stable link, each once. Pure. */
export function storyPhotos(items: FrameItem[]): Photo[] {
  const out: Photo[] = [];
  for (const x of items) {
    const type = x.type.toLowerCase();
    if (!((type === 'file' || !type) && (x.mediaType.toLowerCase().startsWith('image') || /\.(png|jpe?g|webp|heic)$/i.test(x.name)))) continue;
    const url = x.viewUrl || (x.id ? `https://next.frame.io/project/${FRAME_PROJECT}/${x.id}` : '');
    if (!x.id || !url || out.some((p) => p.id === x.id)) continue;
    out.push({ id: x.id, name: x.name || 'Approved photo', url, updated: x.updatedAt });
  }
  return out;
}

/** The UTC ISO time of a New York wall-clock time on a date. Pure. */
export function nyIso(date: string, hour: number, minute: number): string {
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hour, minute);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess + (guess - shown)).toISOString();
}

/** A photo's look: a 64-bit difference hash (shape) and a 4x4 colour grid. */
export interface Sig { bits: number[]; color: number[] }
export async function photoSig(bytes: Uint8Array): Promise<Sig> {
  const g = await sharp(bytes).rotate().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  const bits: number[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits.push(g[y * 9 + x] > g[y * 9 + x + 1] ? 1 : 0);
  const c = await sharp(bytes).rotate().resize(4, 4, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  return { bits, color: [...c] };
}
/**
 * Two shots of the same moment (Alex 2026-12-10: "the same photo back to back"). Set on the library: the dinner
 * pair (shape 8, colour 9), the gym pair (22, 13) and the Kelley pair (11, 16) are look-alikes; different photos
 * were 24+ apart in colour. Pure.
 */
export function lookAlike(a: Sig, b: Sig): boolean {
  let shape = 0; for (let i = 0; i < 64; i++) if (a.bits[i] !== b.bits[i]) shape++;
  let color = 0; const n = Math.min(a.color.length, b.color.length);
  for (let i = 0; i < n; i++) color += Math.abs(a.color[i] - b.color[i]);
  return shape <= 12 || (n > 0 && color / n <= 20);
}
/** The key a stored photo link is matched on: its last path part (the Frame.io file id). Pure. */
export const photoKey = (url: string) => url.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() ?? url;
const hash = (x: string) => { let h = 2166136261; for (let i = 0; i < x.length; i++) h = Math.imul(h ^ x.charCodeAt(i), 16777619); return h >>> 0; };
/**
 * The library in the order to use it: never used first (shuffled by `seed`, so sequences differ), then the least
 * recently used (`lastUsed` = file id → latest story time). Pure.
 */
export function photoOrder(photos: Photo[], lastUsed: ReadonlyMap<string, string>, seed: string): Photo[] {
  return [...photos].sort((a, b) => (lastUsed.get(a.id) ?? '').localeCompare(lastUsed.get(b.id) ?? '') || hash(seed + a.id) - hash(seed + b.id));
}
/**
 * `count` photos in order, skipping one that looks like a photo already picked (its look from `sigOf`, null = not
 * known). After `maxChecks` looks it fills from the rest, so a small library still works.
 */
export async function pickPhotos(count: number, ordered: Photo[], sigOf: (p: Photo) => Promise<Sig | null>, maxChecks = 40): Promise<Photo[]> {
  if (ordered.length < count) throw new PermanentError(`Only ${ordered.length} approved photos are in Frame.io "Clips We Can Use" (${count} needed). Add photos, then press Write again.`);
  const chosen: { p: Photo; sig: Sig | null }[] = [];
  let checks = 0;
  for (const p of ordered) {
    if (chosen.length >= count || checks >= maxChecks) break;
    checks++;
    const sig = await sigOf(p);
    if (sig && chosen.some((c) => c.sig && lookAlike(c.sig, sig))) continue;
    chosen.push({ p, sig });
  }
  for (const p of ordered) if (chosen.length < count && !chosen.some((c) => c.p.id === p.id)) chosen.push({ p, sig: null });
  return chosen.map((c) => c.p);
}

/** A date plus `n` days (YYYY-MM-DD). Pure. */
export const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/**
 * Sienna's pick (2026-12-11): `count` photos in order, each looked at (`checkOf`, saved per photo) and kept only if
 * `allowed`; never a look-alike of a photo used nearby (`avoid`); of two angles of the same moment she keeps the
 * better one (the check's quality). At most `maxChecks` photos are looked at.
 */
export async function pickChecked(count: number, ordered: Photo[], sigOf: (p: Photo) => Promise<Sig | null>, checkOf: (p: Photo) => Promise<PhotoCheck | null>,
  allowed: (c: PhotoCheck | null) => boolean, avoid: Sig[] = [], maxChecks = 60): Promise<{ p: Photo; crop: CropBox | null; faces: CropBox[] }[]> {
  if (ordered.length < count) throw new PermanentError(`Only ${ordered.length} approved photos are in Frame.io "Clips We Can Use" (${count} needed). Add photos, then press Write again.`);
  const chosen: { p: Photo; sig: Sig | null; crop: CropBox | null; faces: CropBox[]; q: number }[] = [];
  let checks = 0;
  for (const p of ordered) {
    if (chosen.length >= count || checks >= maxChecks) break;
    checks++;
    const sig = await sigOf(p);
    if (sig && avoid.some((a) => lookAlike(a, sig))) continue;
    const c = await checkOf(p);
    if (!allowed(c)) continue;
    const q = c?.quality ?? 5;
    const twin = sig ? chosen.findIndex((x) => x.sig && lookAlike(x.sig, sig)) : -1;
    const faces = c?.faces ?? [];
    if (twin >= 0) { if (q > chosen[twin].q) chosen[twin] = { p, sig, crop: c?.crop ?? null, faces, q }; continue; }
    chosen.push({ p, sig, crop: c?.crop ?? null, faces, q });
  }
  if (chosen.length < count) throw new PermanentError(`Sienna found only ${chosen.length} usable photos (${count} needed) in the ${checks} she looked at. Add photos to Frame.io "Clips We Can Use", then press Write again.`);
  return chosen.map(({ p, crop, faces }) => ({ p, crop, faces }));
}

/** Frame i gets photo i, at 9:00 + 2i hours New York time, odd frames at :30 (n8n's times). Pure. */
export function assignFrames(frames: StoryPlanFrame[], photos: Photo[], date: string) {
  return frames.map((frame, i) => ({
    number: i + 1,
    role: s(frame.role) || (i === 0 ? 'Hook / Poll' : i === frames.length - 1 ? 'CTA' : 'Value'),
    copy: s(frame.copy), interactive: s(frame.interactiveElement) || 'None', cta: s(frame.cta),
    at: nyIso(date, 9 + i * 2, i % 2 ? 30 : 0), photo: photos[i],
  }));
}

function deps(ctx: Parameters<Stage>[0]) {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  return {
    at: createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }),
    frame: createFrameio(ctx.db, cfg),
    ai: createOpenAIClient({ tag: { agent: 'Sienna', job: 'story' }, apiKey: cfg.openAiApiKey, model: STORY_MODEL, baseUrl: cfg.openAiBaseUrl }),
    docs: createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl }),
  };
}

/**
 * A photo's bytes from Frame.io (kept for the job) and Sienna's look at it (once per photo, saved): Alex in it,
 * strangers, trading screenshot, the part to show, and where the faces are. A check made before faces were looked at
 * is done again once (2026-12-11).
 */
export function photoTools(ctx: Parameters<Stage>[0], frame: ReturnType<typeof createFrameio>, ai: ReturnType<typeof createOpenAIClient>) {
  const bytesOf = new Map<string, Uint8Array | null>();
  const photoBytes = async (p: Pick<Photo, 'id'>): Promise<Uint8Array | null> => {
    if (bytesOf.has(p.id)) return bytesOf.get(p.id)!;
    let b: Uint8Array | null = null;
    try {
      const file = await frame.file(p.id);
      if (file.downloadUrl) {
        const res = await fetch(file.downloadUrl, { signal: AbortSignal.timeout(30_000) });
        if (res.ok && Number(res.headers.get('content-length') ?? 0) <= 30_000_000) b = new Uint8Array(await res.arrayBuffer());
      }
    } catch { b = null; }
    bytesOf.set(p.id, b);
    return b;
  };
  let refImage: string | null | undefined;
  const checkOf = async (p: Pick<Photo, 'id'>): Promise<PhotoCheck | null> => {
    const saved = await savedCheck(ctx.db, p.id);
    if (hasFaces(saved) || !ai.configured) return saved;
    if (refImage === undefined) { const rb = await photoBytes({ id: ALEX_REFERENCE_PHOTO }); refImage = rb ? await checkImage(rb).catch(() => null) : null; }
    const b = await photoBytes(p);
    if (!b || !refImage) return saved;
    try {
      const c = parsePhotoCheck(await ctx.paid({
        callKey: `photo-check${saved ? '3' : ''}-${p.id}`, provider: 'openai', units: 1,
        run: async () => ai.responses({ model: STORY_MODEL, reasoning: { effort: 'low' }, input: [{ role: 'user', content: [{ type: 'input_text', text: photoCheckPrompt() }, { type: 'input_image', image_url: refImage }, { type: 'input_image', image_url: await checkImage(b) }] }], text: { format: { type: 'json_object' } } }, 180_000, 'story photo check'),
        dryRunResult: () => ({}),
      }));
      if (c) await saveCheck(ctx.db, p.id, c, null);
      return c ?? saved;
    } catch { return saved; }
  };
  return { photoBytes, checkOf };
}

export const contentStoryStage: Stage = async (ctx) => {
  const { at, frame, ai, docs } = deps(ctx);
  const seqId = String(ctx.job.record_id);
  if (!/^rec[A-Za-z0-9]{14}$/.test(seqId)) throw new PermanentError(`not a story sequence id: ${seqId}`);
  const seq = await at.get(STORY_SEQ, seqId, [SQ.name, SQ.parent, SQ.date, SQ.mode, SQ.framework, SQ.frames, SQ.brief, SQ.status]);
  if (!seq) throw new PermanentError(`story sequence ${seqId} not found`);
  if (ctx.dryRun) return { message: 'Story sequence: dry run (CONTENT_ENGINE is off), nothing done' };
  try {
    const videoId = String(ctx.job.input?.video ?? '') || s(seq.fields[SQ.parent]);
    if (!/^rec[A-Za-z0-9]{14}$/.test(videoId)) throw new PermanentError('A valid parent content record ID is required.');
    const v = await at.get(CONTENT, videoId, [CF.title, CF.transcript, CF.script, CF.description, XF.youtubeUrl]);
    if (!v) throw new PermanentError('The video of this story sequence was not found.');
    const title = s(v.fields[CF.title]);
    const source = s(v.fields[CF.transcript]) || s(v.fields[CF.script]) || s(v.fields[CF.description]);
    if (!title || !source) throw new PermanentError('The content needs a title and script, transcript, or description before creating stories.');
    const youtube = s(v.fields[XF.youtubeUrl]);
    const f = seq.fields;
    if (!ai.configured) throw new PermanentError('No OpenAI key on the server: the story writer needs OPENAI_API_KEY.');
    // The real thing the CTA offers: a Google Doc guide made from the video, one per video (its other sequences'
    // doc is reused). If it cannot be made, the video itself (Alex 2026-12-10: "starting with the YouTube link is fine").
    let assetUrl = '';
    let asset = `the full video "${title}" on YouTube${youtube ? ` (${youtube})` : ''}`;
    let assetNote = 'CTA offers the video (no guide doc).';
    const siblings = (await at.get(CONTENT, videoId, [CF_STORIES]))?.fields[CF_STORIES];
    const sibIds = (Array.isArray(siblings) ? siblings : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x)).slice(0, 20);
    if (sibIds.length) for (const r of await at.list(STORY_SEQ, `OR(${sibIds.map((x) => `RECORD_ID()='${x}'`).join(',')})`, [SQ.asset, SQ.notes], 20)) {
      const u = s(r.fields[SQ.asset]);
      if (u && !assetUrl) { assetUrl = u; const m = s(r.fields[SQ.notes]).match(/Guide: "([^"]+)"/); asset = `a free one-page guide${m ? ` "${m[1]}"` : ''} with the key points from this video`; }
    }
    let guideTitle = '';
    // One guide per video even when its sequences are written at the same time (2026-12-11: one video got 3 docs).
    // The first claims it in story_guides; the others wait for its link (up to GUIDE_WAIT_MS, then they offer the video).
    const guides = new GuideClaims(ctx.db, videoId);
    for (const until = Date.now() + GUIDE_WAIT_MS; docs.createDoc && !assetUrl && Date.now() < until;) {
      const row = await guides.read();
      if (row?.status === 'done' && row.url) {
        assetUrl = row.url; guideTitle = row.title;
        asset = `a free one-page guide "${row.title}" with the key points from this video`;
        break;
      }
      if (!await guides.claim()) { await new Promise((r) => setTimeout(r, GUIDE_POLL_MS)); continue; }
      try {
        const g = parseGuide(await ctx.paid({
          callKey: 'guide', provider: 'openai', units: 1,
          run: () => ai.responses({ model: STORY_MODEL, input: assetPrompt({ title, source }), text: { format: { type: 'json_object' } } }, 300_000, 'story video asset'),
          dryRunResult: () => ({}),
        }), source);
        if (g && docs.createDoc) {
          const id = await docs.createDoc(`${g.title} (Alexander Woung)`.slice(0, 200), guideHtml(g, youtube));
          assetUrl = `https://docs.google.com/document/d/${id}/view`;
          guideTitle = g.title;
          asset = `a free one-page guide "${g.title}" with the key points from this video`;
          await guides.done(assetUrl, g.title);
        } else { await guides.failed(); assetNote = 'CTA offers the video: the video has too little in it for a guide.'; }
      } catch (e) {
        await guides.failed();
        assetNote = `CTA offers the video: the guide doc was not made (${String((e as Error)?.message ?? e).slice(0, 160)}).`;
      }
      break;
    }
    const guideName = assetUrl ? (guideTitle || asset.match(/"([^"]+)"/)?.[1] || 'the key points from this video') : '';
    const video = `the full video "${title}" on YouTube${youtube ? ` (${youtube})` : ''}`;
    if (assetUrl) await at.update(STORY_SEQ, seqId, { [SQ.asset]: assetUrl });
    const want = Number(s(f[SQ.frames]) || 5);
    const count = Math.max(4, Math.min(6, Number.isFinite(want) ? want : 5));
    const date = s(f[SQ.date]).slice(0, 10) || new Date().toISOString().slice(0, 10);
    storyWeek(date);
    // What the stories of the last 4 weeks (and the rest of this week) were about, so the weekly job never writes the
    // same thing again (Alex 2026-12-11: "I don't want it to create the same stuff over and over").
    const from = addDays(date, -28), to = addDays(date, 6);
    const recent = (await at.list(STORY_SEQ, 'TRUE()', [SQ.name, SQ.notes, SQ.date, SQ.status], 2000))
      .filter((r) => { const d = s(r.fields[SQ.date]).slice(0, 10); return r.id !== seqId && d >= from && d <= to && s(r.fields[SQ.status]) !== 'Failed'; })
      .sort((a, b) => s(b.fields[SQ.date]).localeCompare(s(a.fields[SQ.date])))
      .map((r) => s(r.fields[SQ.notes]).match(/Topic: "([^"]+)"/)?.[1] ?? '').filter(Boolean).slice(0, 30);
    const part = storyPart(s(f[SQ.name]), sibIds.length);
    const write = async (callKey: string, fix?: string[]) => parseStoryPlan(await ctx.paid({
      callKey, provider: 'openai', units: 1,
      run: () => ai.responses({ model: STORY_MODEL, input: storyPrompt({ count, mode: s(f[SQ.mode]) || 'Evergreen', framework: s(f[SQ.framework]) || 'Auto', title, brief: s(f[SQ.brief]), source, asset: video, guide: guideName, fix, date, recent, part }), text: { format: { type: 'json_object' } } }, 300_000, 'story'),
      dryRunResult: () => ({}),
    }), count, title);
    // Numbers only from the video: one rewrite, then it stops for Alex (2026-12-10).
    let plan = await write('plan');
    let bad = madeUpNumbers(plan.frames, source);
    if (bad.length) { plan = await write('plan-fix', bad); bad = madeUpNumbers(plan.frames, source); }
    if (bad.length) throw new PermanentError(`The writer used numbers that are not in the video (${bad.join(', ')}), twice. Press Write again, or add a brief.`);
    // What the last frame asks for, so whoever answers the DMs knows what to send (Alex 2026-12-11: Saturday only, as the SOP says).
    const cta = dayCta(date, { title, guide: guideName });
    const guideFail = cta.kind !== 'none' && /^CTA offers the video: /.test(assetNote) ? `${assetNote.replace(/^CTA offers the video: /, 'No guide: ')} ` : '';
    if (cta.kind === 'guide') assetNote = `Guide: "${guideName}" ${assetUrl} (reply ${plan.keyword || 'the word in the last frame'} → send this link).`;
    else assetNote = cta.kind === 'service' ? 'Ask: DM CALLS for Dulcy to do it for them.' : 'Ask: none today (SOP: a call to action only on Saturday).';
    assetNote = guideFail + assetNote;
    // The photo library: loose photos and every folder's (two levels), all pages.
    const items: FrameItem[] = [];
    const walk = async (id: string, depth: number) => {
      for (const x of await frame.children(id)) {
        if (x.type.toLowerCase() === 'folder') { if (depth < 2 && x.id) await walk(x.id, depth + 1); } else items.push(x);
      }
    };
    await walk(STORY_LIBRARY, 0);
    const photos = storyPhotos(items);
    // When each photo was last in a story (all time), so the least used go first, and the photos stories within
    // 4 weeks of this date use (Alex 2026-12-11: ~30 photos a week, so no photo again within about a month).
    const lastUsed = new Map<string, string>();
    const nearKeys = new Set<string>();
    for (const r of await at.list(STORY_FRAMES, 'TRUE()', [FR.photo, FR.at, FR.status, FR.sequence], 10000)) {
      const k = photoKey(s(r.fields[FR.photo])); const when = s(r.fields[FR.at]) || '0';
      if (!k) continue;
      if (when > (lastUsed.get(k) ?? '')) lastUsed.set(k, when);
      // A frame that was replaced (Needs Changes) or belongs to this sequence's old draft does not hold its photo.
      if (s(r.fields[FR.status]) !== 'Needs Changes' && s(r.fields[FR.sequence]) !== seqId && when.length >= 10) nearKeys.add(`${k}|${when.slice(0, 10)}`);
    }
    const { photoBytes, checkOf } = photoTools(ctx, frame, ai);
    const sigOf = async (p: Photo): Promise<Sig | null> => {
      const saved = (await ctx.db.query(`SELECT sig FROM story_photo_checks WHERE photo_id=$1`, [p.id])).rows[0]?.sig;
      if (saved?.bits) return saved as Sig;
      const b = await photoBytes(p);
      try { const sig = b ? await photoSig(b) : null; if (sig) await saveCheck(ctx.db, p.id, null, sig); return sig; } catch { return null; }
    };
    const topic = `${title} ${plan.sequenceTitle} ${s(f[SQ.brief])}`;
    if (photos.length < plan.frames.length) throw new PermanentError(`Only ${photos.length} approved photos are in Frame.io "Clips We Can Use" (${plan.frames.length} needed). Add photos, then press Write again.`);
    // One sequence picks at a time (a lock), and claims its photos, so stories written together never share one.
    const lock = await ctx.db.connect();
    let picked: { p: Photo; crop: CropBox | null; faces: CropBox[] }[] = [];
    let windowDays = 28;
    try {
      await lock.query('SELECT pg_advisory_lock(771202)');
      const claims = (await lock.query(`SELECT photo_id, to_char(story_date,'YYYY-MM-DD') AS d FROM story_photo_claims WHERE seq_id<>$1 AND story_date BETWEEN $2::date - 28 AND $2::date + 28`, [seqId, date])).rows;
      const usedWithin = (days: number) => {
        const out = new Set<string>();
        const near = (d: string) => Math.abs(Date.parse(`${d}T12:00:00Z`) - Date.parse(`${date}T12:00:00Z`)) <= days * 86_400_000;
        for (const x of nearKeys) { const [k, d] = x.split('|'); if (near(d)) out.add(k); }
        for (const c of claims) if (near(c.d)) out.add(c.photo_id);
        return out;
      };
      // ~4 weeks; if the library ever runs short, 3 weeks, then 2 (never the same week).
      for (const days of [28, 21, 14]) {
        windowDays = days;
        const used = usedWithin(days);
        const free = photos.filter((p) => !used.has(p.id));
        if (free.length < plan.frames.length) continue;
        const usedSigs = (await Promise.all([...used].slice(0, 200).map(async (id) => (await ctx.db.query(`SELECT sig FROM story_photo_checks WHERE photo_id=$1`, [id])).rows[0]?.sig as Sig | undefined))).filter((x): x is Sig => !!x?.bits);
        picked = await pickChecked(plan.frames.length, photoOrder(free, lastUsed, seqId), sigOf, checkOf, (c) => photoAllowed(c, topic), usedSigs);
        break;
      }
      if (!picked.length) throw new PermanentError(`Not enough photos in Frame.io "Clips We Can Use" that were not used in the last 2 weeks (${plan.frames.length} needed). Add photos, then press Write again.`);
      await lock.query(`DELETE FROM story_photo_claims WHERE seq_id=$1`, [seqId]);
      for (const x of picked) await lock.query(`INSERT INTO story_photo_claims (photo_id, seq_id, story_date) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [x.p.id, seqId, date]);
    } finally {
      await lock.query('SELECT pg_advisory_unlock(771202)').catch(() => {});
      lock.release();
    }
    const frames = assignFrames(plan.frames, picked.map((x) => x.p), date);
    const cropOf = new Map(picked.map((x) => [x.p.id, x.crop]));
    const facesOf = new Map(picked.map((x) => [x.p.id, x.faces]));
    // A second attempt starts clean: frames a failed first attempt made are unlinked, never shown twice.
    if (ctx.job.attempts > 1) await at.update(STORY_SEQ, seqId, { [SQ.frameLinks]: [] });
    let rendered = 0;
    for (const x of frames) {
      const frameId = await at.create(STORY_FRAMES, {
        [FR.name]: `${plan.sequenceTitle} · Frame ${x.number}`, [FR.sequence]: [seqId], [FR_PARENT]: [videoId], [FR.number]: x.number, [FR.role]: x.role, [FR.copy]: x.copy,
        [FR.photo]: x.photo.url, [FR.interactive]: x.interactive, [FR.cta]: x.cta, [FR.at]: x.at, [FR.status]: 'Draft',
      });
      // The finished image (photo + words), Sienna's story as it will be posted. A failed render never stops the story.
      try {
        const b = await photoBytes(x.photo);
        if (b && /^rec[A-Za-z0-9]{14}$/.test(String(frameId))) {
          await saveStoryImage(ctx.db, String(frameId), await renderStoryImage(b, x.copy, x.cta, cropOf.get(x.photo.id), { faces: facesOf.get(x.photo.id), frame: x.number }));
          await at.update(STORY_FRAMES, String(frameId), { [FR.image]: storyImageUrl(ctx.cfg, String(frameId), String(Date.now())) });
          rendered++;
        }
      } catch (e) { await ctx.log('story image not made', { frame: String(frameId), error: String((e as Error)?.message ?? e).slice(0, 200) }).catch(() => {}); }
    }
    await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Needs Review', [SQ.notes]: `Written v9 (${dayType(date).type} day; numbers checked against the video). Topic: "${plan.sequenceTitle.replace(/"/g, "'")}". ${assetNote} Photos: checked by Sienna, none used within ${windowDays} days, no look-alikes. ${LAYOUT_NOTE} Finished images: ${rendered} of ${frames.length}.`.slice(0, 1000), [SQ.generate]: false, [SQ.error]: '' });
    _resetContentCache();
    return { message: `${frames.length} story frames written`, frames: frames.length };
  } catch (e) {
    const last = !(e instanceof RetryableError) || ctx.job.attempts >= ctx.job.max_attempts;
    if (last) await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: String((e as Error)?.message ?? e).slice(0, 500) }).catch(() => {});
    _resetContentCache();
    throw e;
  }
};

/**
 * Place the words again on every frame of one sequence (Alex 2026-12-11: "it shouldn't be in the same spot for every
 * picture"; never over faces). Same words and photos; only the finished images change. A photo checked before faces
 * were looked at is looked at once more (one small paid call per photo). Frames already posted are left alone.
 */
export const storyLayoutStage: Stage = async (ctx) => {
  const { at, frame, ai } = deps(ctx);
  const seqId = String(ctx.job.record_id);
  if (!/^rec[A-Za-z0-9]{14}$/.test(seqId)) throw new PermanentError(`not a story sequence id: ${seqId}`);
  const seq = await at.get(STORY_SEQ, seqId, [SQ.frameLinks, SQ.notes]);
  if (!seq) throw new PermanentError(`story sequence ${seqId} not found`);
  if (ctx.dryRun) return { message: 'Story layout: dry run (CONTENT_ENGINE is off), nothing done' };
  const ids = (Array.isArray(seq.fields[SQ.frameLinks]) ? seq.fields[SQ.frameLinks] as unknown[] : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x)).slice(0, 12);
  const rows = (await Promise.all(ids.map((id) => at.get(STORY_FRAMES, id, [FR.number, FR.copy, FR.cta, FR.photo, FR.status])))).filter((r): r is NonNullable<typeof r> => !!r);
  const { photoBytes, checkOf } = photoTools(ctx, frame, ai);
  let done = 0;
  for (const r of rows) {
    if (['Posted', 'Posting'].includes(s(r.fields[FR.status]))) continue;
    const key = photoKey(s(r.fields[FR.photo]));
    const b = key ? await photoBytes({ id: key }) : null;
    if (!b) continue;
    const c = await checkOf({ id: key });
    await saveStoryImage(ctx.db, r.id, await renderStoryImage(b, s(r.fields[FR.copy]), s(r.fields[FR.cta]), c?.crop, { faces: c?.faces, frame: Number(s(r.fields[FR.number])) || 1 }));
    await at.update(STORY_FRAMES, r.id, { [FR.image]: storyImageUrl(ctx.cfg, r.id, String(Date.now())) });
    done++;
  }
  const notes = s(seq.fields[SQ.notes]);
  if (!LAYOUT_DONE.test(notes)) {
    const clean = notes.replace(/ ?Words placed around the photos \(layout v\d+\)\./g, '');
    await at.update(STORY_SEQ, seqId, { [SQ.notes]: (/Finished images:/.test(clean) ? clean.replace(/ ?Finished images:/, ` ${LAYOUT_NOTE} Finished images:`) : `${clean} ${LAYOUT_NOTE}`).slice(0, 1000) });
  }
  _resetContentCache();
  return { message: `${done} of ${rows.length} story images placed again`, frames: done };
};
