// The Content Center in the engine, step 4 (Alex 2026-12-07: "get it done"): Instagram Story sequences.
//   content.story  ← [Content OS] Generate Instagram Story Sequence (2O5ubIH_WhisiQcrqBZlo)
// Record id = the Content Story Sequences row; input.video = the video (Parent Content). Same prompt, model (gpt-5,
// JSON), Frame.io photo library, weekly no-reuse rule, scoring, times and fields as the n8n flow, plus:
//   - any failure sets the sequence to Failed with the reason (n8n left it on "Generating");
//   - the photo library and the week's frames are read in full (n8n read 100 photos per folder and 500 frames);
//   - the times are 9:00 AM New York time and on (n8n used the server's clock).
// Nothing is posted: Alex approves each sequence in HQ and posts it from his phone.
import type { Stage } from '../stages/index.js';
import { PermanentError, RetryableError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createFrameio, type FrameItem } from '../providers/frameio.js';
import { createOpenAIClient } from '../providers/openai.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { _resetContentCache } from './content.js';
import { FRAME_PROJECT } from './contentJobs.js';
import { FR, SQ, STORY_FRAMES, STORY_SEQ } from './contentStories.js';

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

/** The n8n prompt, word for word. Pure. */
export function storyPrompt(o: { count: number; mode: string; framework: string; title: string; brief: string; source: string }): string {
  return [
    'Create an Instagram Story sequence for Alexander Woung. Return strict JSON only.',
    `Use ${o.count} frames. Mode: ${o.mode}. Framework: ${o.framework}.`,
    'Follow these rules: first frame is a strong image hook or poll; keep every frame to 1-2 short sentences or at most 3 bullets; use proof and specificity; avoid AI-sounding hype; do not hard sell unless mode is Promotional; end with a natural reply, DM, poll, or link CTA.',
    'Use a coherent arc selected from Results-Angle-Process-Identity-Response, problem-agitation, lesson-proof-CTA, or lifestyle-authority. Space suggested posting times across the day, with frame 1 at 9:00 AM and later frames 2-3 hours apart.',
    'For every frame include a short visualPrompt describing the most appropriate real photo from Alex approved lifestyle and business photo library. Vary settings, poses, and moods across frames.',
    'Output shape: {"sequenceTitle":"...","frames":[{"frameNumber":1,"role":"Hook / Poll","copy":"...","interactiveElement":"Poll","cta":"...","visualPrompt":"...","scheduledTime":"09:00"}]}',
    'Allowed roles: Hook / Poll, Context, Proof, Value, Process, Identity, CTA, Personal / BTS. Allowed interactive elements: None, Poll, Question, Quiz, Countdown, Link, DM Prompt.',
    `Topic: ${o.title}`,
    `Optional brief: ${o.brief}`,
    `Source material: ${o.source.slice(0, 12000)}`,
  ].join('\n');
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

const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const tokens = (x: string) => new Set(norm(x).split(' ').filter((w) => w.length > 2));
/** How well a photo's name matches a frame: 10 per shared word (the n8n score). Pure. */
export function photoScore(photo: Photo, frame: StoryPlanFrame): number {
  const have = tokens(photo.name);
  let n = 0;
  for (const w of tokens([s(frame.visualPrompt), s(frame.copy), s(frame.role)].join(' '))) if (have.has(w)) n += 10;
  return n;
}

/** The UTC ISO time of a New York wall-clock time on a date. Pure. */
export function nyIso(date: string, hour: number, minute: number): string {
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hour, minute);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess + (guess - shown)).toISOString();
}

/**
 * One photo per frame, none used this Monday-Sunday week (`used` = the week's Asset Source URLs), best name match
 * first, then the newest; frame i at 9:00 + 2i hours, odd frames at :30 (n8n's times). Pure.
 */
export function assignFrames(frames: StoryPlanFrame[], photos: Photo[], used: ReadonlySet<string>, date: string, week: { start: string; end: string }) {
  const available = photos.filter((p) => !used.has(p.url));
  if (available.length < frames.length) throw new PermanentError(`Only ${available.length} unused approved Frame.io photos remain for ${week.start} through ${week.end}. Add photos or review the week before generating this sequence.`);
  const chosen = new Set<string>();
  return frames.map((frame, i) => {
    const photo = available.filter((p) => !chosen.has(p.id))
      .sort((a, b) => photoScore(b, frame) - photoScore(a, frame) || b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id))[0];
    chosen.add(photo.id);
    return {
      number: i + 1,
      role: s(frame.role) || (i === 0 ? 'Hook / Poll' : i === frames.length - 1 ? 'CTA' : 'Value'),
      copy: s(frame.copy), interactive: s(frame.interactiveElement) || 'None', cta: s(frame.cta),
      at: nyIso(date, 9 + i * 2, i % 2 ? 30 : 0), photo,
    };
  });
}

function deps(ctx: Parameters<Stage>[0]) {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  return {
    at: createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }),
    frame: createFrameio(ctx.db, cfg),
    ai: createOpenAIClient({ apiKey: cfg.openAiApiKey, model: STORY_MODEL, baseUrl: cfg.openAiBaseUrl }),
  };
}

export const contentStoryStage: Stage = async (ctx) => {
  const { at, frame, ai } = deps(ctx);
  const seqId = String(ctx.job.record_id);
  if (!/^rec[A-Za-z0-9]{14}$/.test(seqId)) throw new PermanentError(`not a story sequence id: ${seqId}`);
  const seq = await at.get(STORY_SEQ, seqId, [SQ.name, SQ.parent, SQ.date, SQ.mode, SQ.framework, SQ.frames, SQ.brief, SQ.status]);
  if (!seq) throw new PermanentError(`story sequence ${seqId} not found`);
  if (ctx.dryRun) return { message: 'Story sequence: dry run (CONTENT_ENGINE is off), nothing done' };
  try {
    const videoId = String(ctx.job.input?.video ?? '') || s(seq.fields[SQ.parent]);
    if (!/^rec[A-Za-z0-9]{14}$/.test(videoId)) throw new PermanentError('A valid parent content record ID is required.');
    const v = await at.get(CONTENT, videoId, [CF.title, CF.transcript, CF.script, CF.description]);
    if (!v) throw new PermanentError('The video of this story sequence was not found.');
    const title = s(v.fields[CF.title]);
    const source = s(v.fields[CF.transcript]) || s(v.fields[CF.script]) || s(v.fields[CF.description]);
    if (!title || !source) throw new PermanentError('The content needs a title and script, transcript, or description before creating stories.');
    const f = seq.fields;
    const want = Number(s(f[SQ.frames]) || 5);
    const count = Math.max(4, Math.min(6, Number.isFinite(want) ? want : 5));
    const date = s(f[SQ.date]).slice(0, 10) || new Date().toISOString().slice(0, 10);
    const week = storyWeek(date);
    if (!ai.configured) throw new PermanentError('No OpenAI key on the server: the story writer needs OPENAI_API_KEY.');
    const answer = await ctx.paid({
      callKey: 'plan', provider: 'openai', units: 1,
      run: () => ai.responses({ model: STORY_MODEL, input: storyPrompt({ count, mode: s(f[SQ.mode]) || 'Evergreen', framework: s(f[SQ.framework]) || 'Auto', title, brief: s(f[SQ.brief]), source }), text: { format: { type: 'json_object' } } }, 300_000),
      dryRunResult: () => ({}),
    });
    const plan = parseStoryPlan(answer, count, title);
    // The photo library: every child folder's photos, all pages.
    const folders = (await frame.children(STORY_LIBRARY)).filter((x) => x.type.toLowerCase() === 'folder' && x.id);
    if (!folders.length) throw new PermanentError('The approved Frame.io photo library has no child folders to scan.');
    const items: FrameItem[] = [];
    for (const x of folders) items.push(...(await frame.children(x.id)));
    const photos = storyPhotos(items);
    // Photos already used this Monday-Sunday week.
    const weekFrames = await at.list(STORY_FRAMES, `AND(IS_AFTER({Scheduled At}, DATEADD('${week.start}', -2, 'days')), IS_BEFORE({Scheduled At}, DATEADD('${week.end}', 2, 'days')))`, [FR.photo, FR.at], 5000);
    const used = new Set(weekFrames.filter((r) => { const t = s(r.fields[FR.at]); return t >= `${week.start}T00:00:00` && t <= `${week.end}T23:59:59`; }).map((r) => s(r.fields[FR.photo])).filter(Boolean));
    const frames = assignFrames(plan.frames, photos, used, date, week);
    // A second attempt starts clean: frames a failed first attempt made are unlinked, never shown twice.
    if (ctx.job.attempts > 1) await at.update(STORY_SEQ, seqId, { [SQ.frameLinks]: [] });
    for (const x of frames) {
      await at.create(STORY_FRAMES, {
        [FR.name]: `${plan.sequenceTitle} · Frame ${x.number}`, [FR.sequence]: [seqId], [FR_PARENT]: [videoId], [FR.number]: x.number, [FR.role]: x.role, [FR.copy]: x.copy,
        [FR.photo]: x.photo.url, [FR.interactive]: x.interactive, [FR.cta]: x.cta, [FR.at]: x.at, [FR.status]: 'Draft',
      });
    }
    await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Needs Review', [SQ.notes]: 'Story copy, schedule, and unique approved Frame.io photo selections created. Photos are not reused within the same Monday-Sunday content week.', [SQ.generate]: false, [SQ.error]: '' });
    _resetContentCache();
    return { message: `${frames.length} story frames written`, frames: frames.length };
  } catch (e) {
    const last = !(e instanceof RetryableError) || ctx.job.attempts >= ctx.job.max_attempts;
    if (last) await at.update(STORY_SEQ, seqId, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: String((e as Error)?.message ?? e).slice(0, 500) }).catch(() => {});
    _resetContentCache();
    throw e;
  }
};
