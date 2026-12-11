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
import { renderStoryImage, saveStoryImage, storyImageUrl } from './storyImage.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { XF, _resetContentCache } from './content.js';
import { FRAME_PROJECT } from './contentJobs.js';
import { CF_STORIES, FR, SQ, STORY_FRAMES, STORY_SEQ } from './contentStories.js';

export const STORY_MODEL = 'gpt-5';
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
 * The writer's prompt: the n8n prompt with Alex's 2026-12-10 rules (numbers only from the source; the CTA offers
 * only `asset`, a real thing; text-only prompts, as stories are posted automatically and stickers cannot be). Pure.
 */
export function storyPrompt(o: { count: number; mode: string; framework: string; title: string; brief: string; source: string; asset: string; fix?: string[] }): string {
  return [
    'Create an Instagram Story sequence for Alexander Woung. Return strict JSON only.',
    `Use ${o.count} frames. Mode: ${o.mode}. Framework: ${o.framework}.`,
    'Follow these rules: first frame is a strong hook; keep every frame to 1-2 short sentences or at most 3 bullets; avoid AI-sounding hype; do not hard sell unless mode is Promotional; end with a natural reply or DM call to action.',
    'TRUTH RULE: use only facts, numbers, results, examples and stories that are in the source material below. Never invent a number, percentage, result, client, timeframe, price, guarantee or offer (no "$0", "pay nothing", "17 meetings" unless the source says it). If the source has no number for a point, make the point without a number.',
    `CALL TO ACTION: the only thing you may offer is this real asset: ${o.asset}. Never offer a checklist, template, guide, audit, call or anything else that does not exist. Example: "Full breakdown in the video: link in bio" or "Reply VIDEO and I'll send it".`,
    'Use a coherent arc selected from Results-Angle-Process-Identity-Response, problem-agitation, lesson-proof-CTA, or lifestyle-authority.',
    'Output shape: {"sequenceTitle":"...","frames":[{"frameNumber":1,"role":"Hook / Poll","copy":"...","interactiveElement":"Question","cta":"..."}]}',
    'Allowed roles: Hook / Poll, Context, Proof, Value, Process, Identity, CTA, Personal / BTS. Allowed interactive elements: None, Question, DM Prompt (written in the copy as text: stickers like polls, quizzes and links cannot be added).',
    ...(o.fix?.length ? [`Your last draft used numbers that are not in the source: ${o.fix.join(', ')}. Write it again without them.`] : []),
    `Topic: ${o.title}`,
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
export function parseStoryPlan(answer: any, count: number, fallbackTitle: string): { sequenceTitle: string; frames: StoryPlanFrame[] } {
  let text = String(answer?.output_text ?? '');
  if (!text) for (const o of Array.isArray(answer?.output) ? answer.output : []) for (const c of Array.isArray(o?.content) ? o.content : []) if (c?.type === 'output_text' && !text) text = String(c.text ?? '');
  let j: any;
  try { j = JSON.parse(text); } catch { throw new PermanentError('The AI did not return valid story JSON.'); }
  const frames = Array.isArray(j?.frames) ? j.frames.slice(0, count) : [];
  if (frames.length < 4) throw new PermanentError('The generated story plan contains fewer than four frames.');
  return { sequenceTitle: String(j.sequenceTitle ?? fallbackTitle), frames };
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
  let j: any; try { j = JSON.parse(text); } catch { return null; }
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
    ai: createOpenAIClient({ apiKey: cfg.openAiApiKey, model: STORY_MODEL, baseUrl: cfg.openAiBaseUrl }),
    docs: createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl }),
  };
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
          run: () => ai.responses({ model: STORY_MODEL, input: assetPrompt({ title, source }), text: { format: { type: 'json_object' } } }, 300_000),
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
    if (assetUrl) {
      asset += '. Ask viewers to reply GUIDE to get the link';
      assetNote = `Guide: "${guideTitle || 'from this video'}" ${assetUrl} (reply GUIDE → send this link).`;
      await at.update(STORY_SEQ, seqId, { [SQ.asset]: assetUrl });
    }
    const want = Number(s(f[SQ.frames]) || 5);
    const count = Math.max(4, Math.min(6, Number.isFinite(want) ? want : 5));
    const date = s(f[SQ.date]).slice(0, 10) || new Date().toISOString().slice(0, 10);
    storyWeek(date);
    const write = async (callKey: string, fix?: string[]) => parseStoryPlan(await ctx.paid({
      callKey, provider: 'openai', units: 1,
      run: () => ai.responses({ model: STORY_MODEL, input: storyPrompt({ count, mode: s(f[SQ.mode]) || 'Evergreen', framework: s(f[SQ.framework]) || 'Auto', title, brief: s(f[SQ.brief]), source, asset, fix }), text: { format: { type: 'json_object' } } }, 300_000),
      dryRunResult: () => ({}),
    }), count, title);
    // Numbers only from the video: one rewrite, then it stops for Alex (2026-12-10).
    let plan = await write('plan');
    let bad = madeUpNumbers(plan.frames, source);
    if (bad.length) { plan = await write('plan-fix', bad); bad = madeUpNumbers(plan.frames, source); }
    if (bad.length) throw new PermanentError(`The writer used numbers that are not in the video (${bad.join(', ')}), twice. Press Write again, or add a brief.`);
    // The photo library: loose photos and every folder's (two levels), all pages.
    const items: FrameItem[] = [];
    const walk = async (id: string, depth: number) => {
      for (const x of await frame.children(id)) {
        if (x.type.toLowerCase() === 'folder') { if (depth < 2 && x.id) await walk(x.id, depth + 1); } else items.push(x);
      }
    };
    await walk(STORY_LIBRARY, 0);
    const photos = storyPhotos(items);
    // When each photo was last in a story (all time), so the least used go first.
    const lastUsed = new Map<string, string>();
    for (const r of await at.list(STORY_FRAMES, 'TRUE()', [FR.photo, FR.at], 10000)) {
      const k = photoKey(s(r.fields[FR.photo])); const when = s(r.fields[FR.at]) || '0';
      if (k && when > (lastUsed.get(k) ?? '')) lastUsed.set(k, when);
    }
    const bytesOf = new Map<string, Uint8Array | null>();
    const photoBytes = async (p: Photo): Promise<Uint8Array | null> => {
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
    const sigOf = async (p: Photo): Promise<Sig | null> => { const b = await photoBytes(p); try { return b ? await photoSig(b) : null; } catch { return null; } };
    const picked = await pickPhotos(plan.frames.length, photoOrder(photos, lastUsed, seqId), sigOf);
    const frames = assignFrames(plan.frames, picked, date);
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
          await saveStoryImage(ctx.db, String(frameId), await renderStoryImage(b, x.copy, x.cta));
          await at.update(STORY_FRAMES, String(frameId), { [FR.image]: storyImageUrl(ctx.cfg, String(frameId), String(Date.now())) });
          rendered++;
        }
      } catch (e) { await ctx.log('story image not made', { frame: String(frameId), error: String((e as Error)?.message ?? e).slice(0, 200) }).catch(() => {}); }
    }
    await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Needs Review', [SQ.notes]: `Written from the video (numbers checked against it). ${assetNote} Photos: least used first from "Clips We Can Use", no look-alike shots. Finished images: ${rendered} of ${frames.length}.`.slice(0, 1000), [SQ.generate]: false, [SQ.error]: '' });
    _resetContentCache();
    return { message: `${frames.length} story frames written`, frames: frames.length };
  } catch (e) {
    const last = !(e instanceof RetryableError) || ctx.job.attempts >= ctx.job.max_attempts;
    if (last) await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: String((e as Error)?.message ?? e).slice(0, 500) }).catch(() => {});
    _resetContentCache();
    throw e;
  }
};
