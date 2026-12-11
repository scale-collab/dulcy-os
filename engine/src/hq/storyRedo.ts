// Catch-up for stories written before the new writer (Alex 2026-12-10: "make sure its done"). Those drafts had
// made-up numbers, an invented call to action and photos from the deleted "Story Used" folder. Every 5 minutes the
// engine writes such drafts again with the new writer (the same as pressing "Write again"): only main-channel
// sequences waiting for review, not approved or posted, dated today or later, at most MAX_REDO a pass so the paid
// calls stay small. The current writer's notes start with "Written v2" (2026-12-11: Alex's text style, photo check, day
// types; drafts from the older writers are redone once), so a redone sequence is never picked
// again; one the new writer cannot do becomes Failed and is left for Alex. Sequences already written by it whose
// images still have the words in the old fixed spot get only their images made again (layout v3, Alex 2026-12-11:
// words around the picture, never over faces), up to MAX_REDO a pass.
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { createAirtableClient } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { SQ, STORY_CHANNEL, STORY_SEQ, decideStory, type StoryDeps } from './contentStories.js';
import { LAYOUT_DONE } from './contentStoryJob.js';

const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
export const MAX_REDO = 3;
export const NEW_WRITER = /^Written v9/;
/** The error a retired AI model gives. */
export const MODEL_GONE = /model_not_found|has been deprecated/i;

/** The sequences to write again, oldest date first. */
export async function oldStories(at: Pick<HqAirtable, 'list'>, today: string): Promise<string[]> {
  const rows = await at.list(STORY_SEQ, 'TRUE()', [SQ.name, SQ.date, SQ.channel, SQ.status, SQ.notes, SQ.approve, SQ.frameLinks, SQ.error], 2000);
  return rows
    .filter((r) => s(r.fields[SQ.channel]) === STORY_CHANNEL && !/^(live )?test\b|\btest$/i.test(s(r.fields[SQ.name])))
    // A rewrite that failed only because the AI model was retired is tried again (2026-12-11: gpt-5 retired mid-rewrite).
    .filter((r) => (['Needs Review', 'Needs Changes'].includes(s(r.fields[SQ.status])) || (s(r.fields[SQ.status]) === 'Failed' && MODEL_GONE.test(s(r.fields[SQ.error])))) && !r.fields[SQ.approve])
    .filter((r) => !NEW_WRITER.test(s(r.fields[SQ.notes])) && s(r.fields[SQ.date]).slice(0, 10) >= today)
    .sort((a, b) => s(a.fields[SQ.date]).localeCompare(s(b.fields[SQ.date])))
    .map((r) => r.id);
}

/** Sequences by the current writer, not posted yet, whose images still need the new word placement. */
export async function oldLayouts(at: Pick<HqAirtable, 'list'>, today: string): Promise<string[]> {
  const rows = await at.list(STORY_SEQ, 'TRUE()', [SQ.name, SQ.date, SQ.channel, SQ.status, SQ.notes], 2000);
  return rows
    .filter((r) => s(r.fields[SQ.channel]) === STORY_CHANNEL && ['Needs Review', 'Needs Changes', 'Approved'].includes(s(r.fields[SQ.status])))
    .filter((r) => NEW_WRITER.test(s(r.fields[SQ.notes])) && !LAYOUT_DONE.test(s(r.fields[SQ.notes])) && s(r.fields[SQ.date]).slice(0, 10) >= today)
    .sort((a, b) => s(a.fields[SQ.date]).localeCompare(s(b.fields[SQ.date])))
    .map((r) => r.id);
}

/** Write up to `max` old drafts again; returns how many were started. */
export async function redoOldStories(d: StoryDeps, max = MAX_REDO): Promise<number> {
  const today = new Date(d.now ?? Date.now()).toISOString().slice(0, 10);
  let started = 0;
  for (const id of (await oldStories(d.at, today)).slice(0, max)) {
    const r = await decideStory(d, id, 'rewrite');
    if (r.status === 200) started++;
  }
  return started;
}

/** The scheduler's 5-minute pass (CONTENT_ENGINE=on: the engine writes the stories). */
export async function storyRedoTick(db: Db, cfg: Config): Promise<void> {
  const { contentEngineOn, contentJobActive, startContentJob } = await import('./contentJobs.js');
  if (!contentEngineOn(cfg)) return;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey!, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const by = 'Sienna (catch-up)';
  const n = await redoOldStories({ at: at as any, db, cfg, by,
    engine: { start: (kind: any, vid: string, input?: Record<string, unknown>) => startContentJob(db, kind, vid, input ?? {}, by), active: (vid: string) => contentJobActive(db, vid) } });
  if (n) console.log(JSON.stringify({ level: 'info', message: 'old stories written again', started: n }));
  // Then images that still have the words in the old fixed spot (only the images are made again).
  const today = new Date().toISOString().slice(0, 10);
  let placed = 0;
  for (const id of await oldLayouts(at as any, today)) {
    if (placed >= MAX_REDO) break;
    if (await contentJobActive(db, id)) continue;
    if (await startContentJob(db, 'content.story_layout', id, {}, by) === 'queued') placed++;
  }
  if (placed) console.log(JSON.stringify({ level: 'info', message: 'story words placed again', started: placed }));
}
