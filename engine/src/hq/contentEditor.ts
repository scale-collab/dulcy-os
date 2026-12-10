// Sienna edits the full video by herself, with a progress bar, then the rest starts (Alex 2026-12-07: "while she
// edits the video, I shouldn't really need to click a button to sync frame.io ... a progress bar ... a rough
// estimate ... when it hits 100% and then it syncs back, and then it could probably do all the rest, start the
// thumbnail, title, description").
//
//   startEditor   "Edit full video" (or "Ask Sienna to edit it now"): a task on Sienna's list, key edit:<rec>, and
//                 her editor routine starts (she edits in AI Producer, 2026-12-07) (agents/sienna-editor.md step 0). She posts her steps and an estimate
//                 through the task link, presses Sync Frame.io herself and marks the task done.
//   editorView    that task with its bar and estimate, for the video page.
//   afterEdit     when she marks it done and the finished video is in Frame.io: Generate thumbnail and the YouTube
//                 title / description start by themselves (both were buttons). Nothing is posted or uploaded.
import type { Db } from '../db/pool.js';
import { toTaskRow, upsertAgentTask, withProgress, type AgentTask } from './agentTasks.js';
import { etaStats } from './taskProgress.js';
import { fireAgentSoon, type FireCfg } from '../agents/fire.js';

export const editorKey = (videoId: string) => `edit:${videoId}`;
export const EDITOR_DETAIL = [
  'Alex pressed "Edit full video" in HQ: edit the full recording in AI Producer by OpusClip (agents/sienna-editor.md step 0; Alex 2026-12-07: AI Producer, not the OpusClip API).',
  'Start an AI Producer project from the recording\'s Frame.io download link, edit it to the editing brief for its channel (Alex\'s style wins over AI Producer\'s default style), export it, upload the export to the record\'s Frame.io Final folder, then sync Frame.io by POSTing {"action":"sync_frameio"} to your HQ task update link (the engine syncs it; never write the Content Automation Action field, that goes to n8n) and wait until the record shows the Final asset. Raw only (Alex 2026-12-10): also export the same cut with captions OFF and upload it to the Final folder as its own file named "<title> - clean for clips" (never stacked on the finished video); the short clips are made from it, because the 9:16 crop cuts burned-in captions off. Upload it before you sync.',
  'You are the editor (Alex 2026-12-09: "Sienna is the one that uses AI Producer to do the editing... AI Producer gives you a good foundation to start, and then she tweaks it up, adds things if needed, or removes things if needed"). AI Producer\'s automatic pass is your starting point, not the finished edit: then edit it like a real YouTube editor, start to finish: tighten slow parts, fix the pacing and the hook, add or remove pop-ups, graphics, b-roll and screen moments where they help, fix bad cuts, until it is a video you would publish. Speed (Alex 2026-12-07): use its automatic tools for the cut (silences and retakes; for filler cut only "um", "uh" and "er", never real words like "like", "you know", "so" or "and": Alex 2026-12-09, natural speech stays, and the filler cut has dropped real words), captions (Raw only) and, on Main only, the AI edit (pop-ups and graphics); do not build the cut by hand. Then make your own edits as above.',
  'Main: AI Producer\'s AI edit must add pop-ups and graphics, and there are no captions on Main (captions are Raw only). A cuts-only Main edit is not done; report the pop-up/graphic count before marking it done (Alex 2026-12-07).',
  'Style pack (Alex 2026-12-07: keep strictly to the Main and Raw styles; the same type of style every time, never the same edit): before editing, read the pack for the channel in skills/sienna-social-content/references/style-packs/ (main.md or raw.md, with its "Alex\'s notes"), give AI Producer the pack\'s reference video through its reference-style skill together with the brief (check get_pricing first; skip it if it costs credits), and after the export check the final MP4 against the pack\'s checklist and post the score on this task. After Alex reviews the edit, add his notes to the pack.',
  'Script cues (Alex 2026-12-07): read the video\'s Script field (fldFj3EasjFxxkwCn) before editing. Alex records from it on a teleprompter: each section opens with a MUST HIT line and has [SCREEN] / [B-ROLL] cues (for example "[SCREEN: Bad email #1 on screen, full view]"). Use the cues as the edit plan: put that screen, slide or graphic at the moment he says that part, matched by the transcript (he says the points his own way, so match the words, not the script\'s times). Where a cue has no matching recording, use a simple pop-up of what he says; never invent content.',
  'Spoken cut cues (Alex 2026-12-09): when Alex says "cut this out", "client", "client name here" or similar while recording, cut that moment and the part he means out of the video. Screen demos must show the Dulcy account (e.g. the EmailGuard workspace "Dulcy"), never a client\'s; a client name, email or domain on screen is blurred or cut. Report each cut cue you handled. Do not cut or flag what Alex says for being a claim (services, numbers, opinions): content checks are not the editor\'s job (Alex 2026-12-09).',
  'Several videos waiting: start every AI Producer project first, then edit each while the others process. Wait on AI Producer with its own wait (get_task / wait_task with wait_seconds), never with multi-minute sleeps.',
  'HQ shows Alex a progress bar and an expected finish time from your task link: post your steps as you go (for example 1 Project ready, 2 Auto edit, 3 Review and fixes, 4 Export, 5 Upload to Final and sync) and send "eta_minutes" (minutes left) with every step, so the finish time stays true.',
  'Transcript and chapters (Alex 2026-12-09: the YouTube details must come from what he actually said, with chapters): after the export, read the cut transcript in AI Producer (get_transcript, detail segments, every page; use timeline_in_ms, the cut timeline, and skip segments cut out). POST to your task link {"action":"save_transcript","transcript":"…","chapters":"…"}: transcript = the spoken words in plain paragraphs, each starting with its cut time as [mm:ss], exact words, Dulcy spelled Dulcy; chapters = one "mm:ss Label" per line, first 00:00, at least 3, at least 10 seconds apart, short labels at real topic shifts. Do it BEFORE marking the task done: done starts the YouTube details, which are written from this transcript.',
  'Mark the task done only once the finished video is in Frame.io and the transcript is saved: HQ then starts the thumbnail and the YouTube title and description by itself.',
  'Names (Alex 2026-12-09: "there should be no reason ever in any captions or transcript that Dulcy is spelt wrong"): Dulcy, Agency Ignition and Alex Woung are always spelled exactly so in captions, the transcript, chapters and titles. Fix "Dulcie", "Dulce", "Dulsy" and the like before export.',
  'Check your own cut before you mark it done (Alex 2026-12-09: "Shouldn\'t Sienna look at it and be like, oh, I accidentally clipped half of this sentence off"). Read the cut transcript against the source and fix, then re-export: (1) a single real word cut out between kept words ("I\'ll see [you] in the next one", "if you do [want] to"): put it back; AI Producer\'s filler removal does this, so check every cut, not just filler; (2) a half-word left at a cut edge: move the cut to the word boundary; (3) a sentence you left unfinished at a cut: cut the fragment or keep the full sentence; (4) every spoken cut cue and its flubbed take gone, the retake kept; (5) names spelled right in captions and chapters, and every caption matches what he actually said (fix misheard words such as "an old agency" for "a new agency"); (6) numbers in the YouTube description still said in the cut. Post the result of this check on the task. Alex should only see a cut that already passes it.',
  'One AI Producer project per video, never a loop. Never post, publish or upload to YouTube.',
].join('\n');

/**
 * Alex 2026-12-09: "over time Sienna ... evolves into learning how I like my editing style". Every "Request changes"
 * note on a full video (hq_content_log video_changes) goes into the next edit's brief, newest first, next to the
 * style pack's "Alex's notes" (the lasting lessons). Never throws.
 */
export async function editLessons(db: Db, limit = 15): Promise<string> {
  try {
    const q = await db.query(`SELECT title, changes, created_at FROM hq_content_log WHERE action = 'video_changes' ORDER BY id DESC LIMIT $1`, [limit]);
    const lines = (q.rows ?? []).map((x: any) => {
      const ch = Array.isArray(x.changes) ? x.changes : JSON.parse(String(x.changes ?? '[]'));
      const note = String(ch[ch.length - 1]?.to ?? '').replace(/^Changes:\s*/, '').trim();
      return note ? `- ${new Date(x.created_at).toISOString().slice(0, 10)} "${String(x.title ?? '').slice(0, 80)}": ${note}` : '';
    }).filter(Boolean);
    return lines.length ? `Alex's latest edit feedback (newest first). It shows how he likes his videos edited: apply it to this edit too, and add any lasting lesson to the style pack's "Alex's notes":\n${lines.join('\n')}` : '';
  } catch { return ''; }
}

/** Put the full edit on Sienna's list and start her editor. A task already being worked keeps its status. */
export async function startEditor(db: Db, cfg: FireCfg, v: { id: string; title: string }, by: string): Promise<number | null> {
  const key = editorKey(v.id);
  const lessons = await editLessons(db);
  const detail = lessons ? `${EDITOR_DETAIL}\n${lessons}` : EDITOR_DETAIL;
  const old = (await db.query(`SELECT status FROM hq_agent_tasks WHERE source_key=$1`, [key])).rows[0];
  const r = await upsertAgentTask(db, {
    agent: 'Sienna', key, title: `Finish the full-video edit: ${v.title}`.slice(0, 200), details: detail, priority: 'high', link: `content/items/${v.id}`,
    ...(!old || old.status === 'done' ? { status: 'open' as const, note: `Asked in HQ by ${by}: Edit full video` } : {}),
  });
  if ('error' in r) return null;
  fireAgentSoon(db, cfg, 'Sienna', `${by} pressed Edit full video: Finish the full-video edit: ${v.title} (HQ task #${r.id})`,
    `${detail}\nHQ link: content/items/${v.id}\nDo this now and say in your report what you did and what is left (HQ task #${r.id}).`, `editor:${v.id}`);
  return r.id;
}

export const clipReviewKey = (videoId: string) => `clips:${videoId}`;
export const CLIP_REVIEW_DETAIL = [
  'New short clips came in from OpusClip for this video (agents/sienna-editor.md steps 1-6).',
  'Review every clip (all OpusClip made, usually 10-20) with the 17-point checklist (real frames, captions, opening, end card). Value test first (Alex 2026-12-10): keep only clips that give the viewer one useful thing on their own (a lesson, a step to take, or a real example with a result); a clip of Alex just talking with no point is rejected however clean. Pick the best 4-6 by that test, then hook; OpusClip\'s score is only a hint. How many (Alex 2026-12-10): aim for 4-6 per video, fewer when the video is short or thin: about one clip per 1.5-2 minutes of video (a 5-minute video gives 2-3), Raw usually a bit fewer than Main. Never pad the count with a weak clip. Fix them in OpusClip so they are ready to post: check the last frame for a QR end card (new clips have none; on an older clip drop the last section only when it is the QR, never Alex talking), remove an OpusClip headline not in his words, keep exactly one caption layer (Raw clips are made from the clean copy, so OpusClip captions stay on; only an older Raw clip made from the captioned video needs them off, and if its burned-in captions are cut off at the sides reject it), fix titles and hashtags. Reject only what no edit can fix. Pass the 4-6, then export each passed clip once with the OpusClip MCP (opusclip_export_clip, target hd, after your last fix): OpusClip only renders the final file on export, and the engine approves only rendered clips (Alex 2026-12-10). Never export spare or rejected clips. Then mark other good ones spare. Do not post a Decisions card for finished clips (Alex 2026-12-10): put the summary in your task report; the engine then approves, schedules and writes the other posts. Only if no clip is good enough, post one Decisions row for that video.',
  'Clips already on hold from an earlier check: check them again under the current rules (since 2026-12-10 a split during a screen share is fine in either order) and pass or reject each one; leave none on hold unless it truly needs Alex.',
  'After you fix clips in OpusClip, sync with {"action":"sync_frameio"} on your HQ task update link only if a Frame.io file changed; never write the Content Automation Action field (that goes to n8n).',
  'Clips-only videos (Alex 2026-12-07: "Clip this video") have no full edit or thumbnail: the clips are the whole deliverable, so review and edit them the same way. YouTube Shorts and Instagram are posted from OpusClip after Alex approves. Never post, schedule or publish.',
].join('\n');
/** New clips were imported: put the review on Sienna's list and start her (Alex 2026-12-07: she reviews and edits the clips). */
export async function startClipReview(db: Db, cfg: FireCfg, v: { id: string; title: string; count: number; clipsOnly: boolean; batch?: string }): Promise<number | null> {
  const key = clipReviewKey(v.id);
  const r = await upsertAgentTask(db, {
    agent: 'Sienna', key, title: `Check and edit the new clips: ${v.title}`.slice(0, 200), details: CLIP_REVIEW_DETAIL, priority: 'high', link: `content/items/${v.id}`,
    status: 'open', note: `${v.count} clip${v.count === 1 ? '' : 's'} imported from OpusClip${v.clipsOnly ? ' (clips only)' : ''}`,
  });
  if ('error' in r) return null;
  fireAgentSoon(db, cfg, 'Sienna', `New clips to check: ${v.title} (${v.count}, HQ task #${r.id})`,
    `${CLIP_REVIEW_DETAIL}\nHQ link: content/items/${v.id}\nDo this now and say in your report what you did and what is left (HQ task #${r.id}).`,
    // One start per clip batch (2026-12-10: the key was per video, so a re-clip's start was silently skipped).
    `clips:${v.id}${v.batch ? `:${v.batch}` : ''}`);
  return r.id;
}

/** A Raw video reached the clips step with no clean copy (Alex 2026-12-10): Sienna exports one, then syncs; the sync restarts the clips. */
export const CLEAN_COPY_DETAIL = [
  'This Raw video\'s short clips are waiting for a clean copy: its finished video has captions burned in, and the 9:16 clips would cut them off (Alex 2026-12-10).',
  'In the video\'s AI Producer project, turn the captions off, export the same cut, check it matches the finished video (same length, same cut), and upload it to the record\'s Frame.io Final folder as its own file named "<title> - clean for clips" (never a new version on the finished video). Then put the captions back on in the project.',
  'Then POST {"action":"sync_frameio"} to your HQ task update link: the sync sees the clean copy and starts the short clips by itself. Never write the Content Automation Action field.',
].join('\n');
export async function askCleanCopy(db: Db, cfg: FireCfg, v: { id: string; title: string }): Promise<number | null> {
  const r = await upsertAgentTask(db, {
    agent: 'Sienna', key: clipReviewKey(v.id), title: `Export the clean copy for clips: ${v.title}`.slice(0, 200), details: CLEAN_COPY_DETAIL, priority: 'high', link: `content/items/${v.id}`,
    status: 'open', note: 'Raw video: no "clean for clips" copy in the Final folder yet',
  });
  if ('error' in r) return null;
  fireAgentSoon(db, cfg, 'Sienna', `Clean copy needed: ${v.title} (HQ task #${r.id})`,
    `${CLEAN_COPY_DETAIL}\nHQ link: content/items/${v.id}\nDo this now and say in your report what you did (HQ task #${r.id}).`, `clean:${v.id}:${new Date().toISOString().slice(0, 10)}`);
  return r.id;
}

/** Sienna's edit task for this video with its bar and estimate, or null when there is none. */
export async function editorView(db: Db, videoId: string, now = new Date()): Promise<AgentTask | null> {
  const x = (await db.query(`SELECT *, to_char(due_date,'YYYY-MM-DD') AS due FROM hq_agent_tasks WHERE source_key=$1`, [editorKey(videoId)])).rows[0];
  if (!x) return null;
  return withProgress(toTaskRow(x), await etaStats(db, now), now);
}

/** The steps that start once the finished video is in (each one of the video's own HQ buttons). */
export type AfterEditRun = (videoId: string, key: 'thumbnail' | 'youtubeDetails', body?: Record<string, unknown>) => Promise<{ status: number; error?: string; message?: string }>;
const afterEditHandlers: AfterEditRun[] = [];
/** HQ registers how to press the video's buttons (it holds Airtable and the n8n hooks). */
export function onEditDone(run: AfterEditRun): void { afterEditHandlers.length = 0; afterEditHandlers.push(run); }

/** Sienna marked edit:<rec> done: start the thumbnail and the YouTube details. Errors are logged, never thrown. */
export async function afterEdit(videoId: string): Promise<string[]> {
  const run = afterEditHandlers[0];
  if (!run) return ['no HQ on this server'];
  const out: string[] = [];
  for (const key of ['thumbnail', 'youtubeDetails'] as const) {
    try {
      // afterEdit: true lets the YouTube details start while the thumbnail it just started is still running
      // (2026-12-09: they were refused "A thumbnail is still running", so 3 videos got no title or description).
      const r = await run(videoId, key, { afterEdit: true });
      out.push(`${key}: ${r.error ?? r.message ?? r.status}`);
    } catch (e) { out.push(`${key}: ${String((e as Error).message ?? e).slice(0, 200)}`); }
  }
  console.log(JSON.stringify({ level: 'info', message: 'content after edit', videoId, results: out }));
  return out;
}

/**
 * Sienna's "Sync Frame.io" without n8n (step 4, 2026-12-07): her task link takes {"action":"sync_frameio"} on an
 * edit:<rec> or clips:<rec> task. HQ registers the engine job here; nothing registered (or the engine off) = refused.
 */
export type FrameSyncRun = (videoId: string) => Promise<'queued' | 'already_active' | 'engine_off'>;
const frameSyncHandlers: FrameSyncRun[] = [];
export function onFrameSyncRequest(run: FrameSyncRun): void { frameSyncHandlers.length = 0; frameSyncHandlers.push(run); }
export async function requestFrameSync(videoId: string): Promise<{ ok: boolean; message: string }> {
  const run = frameSyncHandlers[0];
  const r = run ? await run(videoId).catch(() => 'engine_off' as const) : 'engine_off';
  if (r === 'engine_off') return { ok: false, message: 'The engine does not run Frame.io sync on this server (CONTENT_ENGINE is off): press "Sync Frame.io" in HQ instead.' };
  return { ok: true, message: r === 'queued' ? 'Frame.io sync started' : 'Frame.io sync already running' };
}

/**
 * Sienna saves the cut transcript and chapters from her edit task link (2026-12-09): {"action":"save_transcript",
 * "transcript", "chapters"}. HQ registers the Airtable write here; nothing registered = refused.
 */
export const TRANSCRIPT_MAX = 150_000;
/** YouTube's chapter rules: "mm:ss Label" lines (h:mm:ss too), the first at 00:00, at least 3, 10+ seconds apart. Pure. */
export function checkChapters(text: string): string | { error: string } {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return { error: 'chapters: at least 3 lines' };
  let last = -10; const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+(\S.{0,99})$/.exec(l);
    if (!m) return { error: `chapters line ${i + 1} must be "mm:ss Label"` };
    const sec = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (Number(m[3]) > 59) return { error: `chapters line ${i + 1}: seconds over 59` };
    if (i === 0 && sec !== 0) return { error: 'chapters must start at 00:00' };
    if (i > 0 && sec - last < 10) return { error: `chapters line ${i + 1} is less than 10 seconds after the one before` };
    last = sec; out.push(l);
  }
  return out.join('\n');
}
export type TranscriptSaveRun = (videoId: string, transcript: string, chapters: string) => Promise<void>;
const transcriptHandlers: TranscriptSaveRun[] = [];
export function onTranscriptSave(run: TranscriptSaveRun): void { transcriptHandlers.length = 0; transcriptHandlers.push(run); }
export async function saveTranscript(videoId: string, transcript: string, chapters: string): Promise<{ ok: boolean; message: string }> {
  const run = transcriptHandlers[0];
  if (!run) return { ok: false, message: 'This server cannot save the transcript (no database connected).' };
  try { await run(videoId, transcript, chapters); return { ok: true, message: 'Transcript and chapters saved' }; }
  catch (e) { return { ok: false, message: `Saving the transcript failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` }; }
}
