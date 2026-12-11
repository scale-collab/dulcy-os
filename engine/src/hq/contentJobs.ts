// The Content Center's Frame.io and OpusClip work, in the engine (Alex 2026-12-07: "move this in the engine now same for
// the whole content center"). Step 1 of the move: these three jobs replace two n8n workflows
//   content.frame_sync    ← [Content OS] Frame.io Sync (N-QploD9FrfG9ge7iRxWp)
//   content.opus_submit   ← [Content OS] OpusClip Submit and Refresh (AFPqjEesgCtbunQu69Twt), "Submit to OpusClip"
//   content.opus_refresh  ← the same workflow, "Refresh Opus Clips"
// Same fields, same messages (HQ's step logic reads them), with these fixes over the n8n flows:
//   - the full-video (long-form) pass asks OpusClip for 16:9, no captions, filler words removed (n8n sent no shape, so
//     OpusClip used its vertical default and Sienna had to redo it, 2026-12-07);
//   - a failure is written on the video (Automation Error + Last Automation Message), never only emailed;
//   - Production Stage only moves forward (n8n could move a later video back to "Ready for Thumbnail");
//   - a share link is made only when submitting (n8n made a new public link on every refresh too);
//   - folder listings follow Frame.io's pages (n8n read only the first 100 items);
//   - OpusClip is paid once per video pass: the call's receipt is kept per video and source file.
// CONTENT_ENGINE=on switches HQ's buttons to these jobs (contentActions.ts); off = the n8n path, unchanged.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { Stage } from '../stages/index.js';
import { PermanentError, RetryableError } from '../errors.js';
import { createAirtableClient, type AirtableRecord } from '../providers/airtable.js';
import { createFrameio, type FrameItem, type Frameio } from '../providers/frameio.js';
import { createOpusClip, type OpusClip } from '../providers/opusclip.js';
import { enqueue } from '../queue.js';
import { STAGES } from '../stages/index.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { XF, KL, _resetContentCache } from './content.js';

export const CLIPS = 'tblg1Tj9atyxN0piT';
/** Fields the jobs read beyond CF / XF. */
export const JF = { folderName: 'fld0rSelXFRy2hfzq', requestedClipCount: 'fldFyh2QYx2W9NXnM', minimumClipScore: 'fldmKqA7cCbgPUiti', clipTranscript: 'fldL2TMrJ9rnwXltx' } as const;
/** Frame.io constants from the n8n Frame.io Sync workflow. */
export const FRAME_PROJECT = '4dc8ec5f-18e7-4e31-be46-96851ff020c7';
export const CHANNEL_ROOT: Record<string, string> = { 'Alex Woung': 'e9c7e6dc-030c-4d02-8ec3-c89b014dc2ad', 'Alex Woung Raw': 'fb84e208-9762-4252-995b-2f478a0545b6' };
export const CONTENT_JOBS = ['content.frame_sync', 'content.opus_submit', 'content.opus_refresh', 'content.thumbnail', 'content.youtube_details', 'content.distribution', 'content.schedule', 'content.story', 'content.story_layout'] as const;
export type ContentJob = (typeof CONTENT_JOBS)[number];

const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const READ = [CF.title, CF.date, CF.channel, CF.stage, CF.ytTitle, JF.folderName, XF.editingRoute, XF.rawFolderUrl, XF.finalFolderUrl, XF.finalAssetUrl, XF.finalAssetId,
  XF.opusProjectId, XF.opusStatus, XF.shortProjectId, XF.shortSourceAssetId, XF.shortJobState, XF.message, XF.error, XF.clips, JF.requestedClipCount, JF.minimumClipScore];

export interface JobRec {
  id: string; title: string; ytTitle: string; date: string; channel: string; stage: string; folderName: string; route: string; routeChosen?: boolean; rawFolder: string; finalFolder: string;
  finalAsset: string; finalId: string; opusProjectId: string; opusStatus: string; shortProjectId: string; shortSourceId: string; shortState: string; message: string; error: string;
  clipIds: string[]; requested: number | null; minimum: number | null;
}
export function jobRecOf(r: AirtableRecord): JobRec {
  const f = r.fields;
  const n = (x: unknown) => { const v = Number(s(x)); return s(x) !== '' && Number.isFinite(v) ? v : null; };
  return {
    id: r.id, title: s(f[CF.title]), ytTitle: s(f[CF.ytTitle]), date: s(f[CF.date]).slice(0, 10), channel: s(f[CF.channel]), stage: s(f[CF.stage]), folderName: s(f[JF.folderName]),
    route: s(f[XF.editingRoute]) || 'OpusClip', routeChosen: !!s(f[XF.editingRoute]), rawFolder: s(f[XF.rawFolderUrl]), finalFolder: s(f[XF.finalFolderUrl]), finalAsset: s(f[XF.finalAssetUrl]), finalId: s(f[XF.finalAssetId]),
    opusProjectId: s(f[XF.opusProjectId]), opusStatus: s(f[XF.opusStatus]), shortProjectId: s(f[XF.shortProjectId]), shortSourceId: s(f[XF.shortSourceAssetId]), shortState: s(f[XF.shortJobState]),
    message: s(f[XF.message]), error: s(f[XF.error]), clipIds: Array.isArray(f[XF.clips]) ? (f[XF.clips] as unknown[]).map(s).filter(Boolean) : [],
    requested: n(f[JF.requestedClipCount]), minimum: n(f[JF.minimumClipScore]),
  };
}
export const usesDavinci = (route: string) => { const r = route.toLowerCase(); return r === 'manual editor' || r.includes('davinci'); };

// ---------- Frame.io sync (pure parts) ----------
/** n8n's folder name: Frame.io Folder Name, else "<date> - <title>". */
export const folderNameOf = (r: Pick<JobRec, 'folderName' | 'date' | 'title'>) => r.folderName || [r.date, r.title].filter(Boolean).join(' - ');
const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** The one folder child named `name` (normalized, or exact case-insensitive); null when none; throws on duplicates. Pure. */
export function matchFolder(items: FrameItem[], name: string, exact = false): FrameItem | null {
  const want = exact ? name.toLowerCase() : norm(name);
  const hits = items.filter((i) => i.type === 'folder' && (exact ? i.name.toLowerCase() === want : norm(i.name) === want));
  if (hits.length > 1) throw new PermanentError(exact ? `Multiple ${name} folders exist inside this video's Frame.io folder. Remove the duplicate, then sync again.` : `Multiple Frame.io video folders match "${name}". Rename the duplicates, then sync again.`);
  return hits[0] ?? null;
}
/** The first video file in a folder, else the first file. Pure. */
export function pickVideo(items: FrameItem[]): FrameItem | null {
  const files = items.filter((i) => i.type === 'file');
  return files.find((i) => i.mediaType.startsWith('video/')) ?? files[0] ?? null;
}
/**
 * The caption-free copy of a finished video, for clipping (Alex 2026-12-10). The Raw channel's finished video has
 * captions burned in, and the 9:16 crop cuts them off at the sides, so Sienna also exports the same cut without captions
 * to the Final folder as its own file named "... clean for clips" (never stacked on the finished video). Pure.
 */
export const isCleanCopy = (name: string) => /\b(clean|no[ -]?captions?|for clips)\b/i.test(name);
/** The clean copy in a Final folder (a video file whose name marks it), never the registered finished video. Pure. */
export function pickClean(items: FrameItem[], finalId = ''): FrameItem | null {
  return items.find((i) => i.type === 'file' && i.id !== finalId && isCleanCopy(i.name) && (i.mediaType.startsWith('video/') || /\.(mp4|mov|m4v)$/i.test(i.name))) ?? null;
}
/** The newest file of a version stack: latest created_at (ties: first listed, which Frame.io lists newest first). Pure. */
export function headVersion(versions: FrameItem[]): FrameItem | null {
  const files = versions.filter((i) => i.type === 'file');
  return files.reduce<FrameItem | null>((best, x) => (!best || (x.createdAt || '') > (best.createdAt || '') ? x : best), null);
}
/**
 * A folder's children with every version stack replaced by its newest version (Alex stacks a re-edit "v2" on the
 * first file in Final; 2026-12-09 the sync saw no file there, cleared the finished video and could start a second edit).
 */
export async function withStacks(frame: Pick<Frameio, 'versions'>, items: FrameItem[]): Promise<FrameItem[]> {
  const out: FrameItem[] = [];
  for (const i of items) {
    if (i.type !== 'version_stack') { out.push(i); continue; }
    const h = headVersion(await frame.versions(i.id));
    if (h) out.push(h);
  }
  return out;
}
export const STAGE_ORDER = ['Idea Approved', 'Script', 'Script Ready', 'Scheduled to Record', 'Recorded', 'Editing', 'Ready for Thumbnail', 'Ready for Clips', 'Ready to Publish', 'Published'];
/** The stage to write: `want` only when it moves the video forward (or the current one is unknown / Blocked). Pure. */
export function forwardStage(current: string, want: string): string | null {
  const c = STAGE_ORDER.indexOf(current), w = STAGE_ORDER.indexOf(want);
  if (w < 0) return null;
  if (c < 0) return want;
  return w > c ? want : null;
}
export const folderUrl = (folderId: string, viewUrl = '') => viewUrl || `https://next.frame.io/project/${FRAME_PROJECT}/${folderId}`;
/** The fields Frame.io Sync writes (n8n "Prepare Frame Update", stage forward only). Pure. */
export function frameSyncFields(r: Pick<JobRec, 'stage' | 'route' | 'channel'>, x: { folderName: string; rawUrl: string; finalUrl: string; created: boolean; raw: FrameItem | null; final: FrameItem | null }): Record<string, unknown> {
  const dv = usesDavinci(r.route);
  let stage = 'Scheduled to Record';
  let message = x.created ? `${r.channel} Frame.io folder structure created; upload the recording to Raw.` : 'Frame.io folders are ready; upload the recording to Raw.';
  if (x.raw) { stage = 'Recorded'; message = dv ? 'Recording found. Edit it in DaVinci Resolve, then upload the finished video to Final.' : 'Recording found. Press "Edit full video": Sienna edits it in AI Producer.'; }
  if (x.final) { stage = 'Ready for Thumbnail'; message = dv ? 'Finished DaVinci Resolve edit found. It is ready for short clips.' : 'Finished Frame.io video found and linked.'; }
  const fields: Record<string, unknown> = {
    [JF.folderName]: x.folderName, [XF.rawFolderUrl]: x.rawUrl, [XF.finalFolderUrl]: x.finalUrl,
    [XF.finalAssetId]: x.final?.id || null, [XF.finalAssetUrl]: x.final ? (x.final.downloadUrl || x.final.viewUrl || null) : null,
    [XF.message]: message, [XF.error]: '',
  };
  const st = forwardStage(r.stage, stage);
  if (st) fields[CF.stage] = st;
  return fields;
}

// ---------- OpusClip (pure parts) ----------
/** The OpusClip job body. Long form = the full-video edit: 16:9, no captions, filler words removed. Pure. */
/** Short clips (Alex 2026-12-10): no AI headline card (never his words); OpusClip captions off when the source already has
 * them burned in (the Raw channel's finished video), on otherwise (Main finals and raw recordings have none). Pure. */
/** Short-clip template (Alex 2026-12-10): OpusClip's built-in Karaoke preset, not the account default "Preset template 1".
 * The default template adds a QR end card, a stacked same-face layout and stock music to every API clip; the preset gives one
 * full-frame shot, no end card and no music (tested on P3121015vvrE). */
export const CLIP_TEMPLATE = 'preset-fancy-Karaoke';
export function opusBody(pass: 'long' | 'short', videoUrl: string, jobTitle: string, o: { captions?: boolean } = {}): Record<string, unknown> {
  if (pass === 'long') {
    return { videoUrl, uploadedVideoAttr: { title: jobTitle }, curationPref: { skipCurate: true },
      renderPref: { layoutAspectRatio: 'landscape', enableCaption: false, enableEmoji: false, quickstartConfig: { enableRemoveFillerWords: true } } };
  }
  return { videoUrl, uploadedVideoAttr: { title: jobTitle }, brandTemplateId: CLIP_TEMPLATE, curationPref: { model: 'ClipBasic', genre: 'Auto', enableAutoHook: false },
    renderPref: { layoutAspectRatio: 'portrait', enableCaption: o.captions !== false, quickstartConfig: { enableRemoveFillerWords: true } } };
}
/** Does this source already carry captions? Only the Raw channel's finished video does (Alex 2026-12-10). Pure. */
export function sourceHasCaptions(channel: string, fromRaw: boolean): boolean {
  return !fromRaw && /\braw\b/i.test(channel);
}
/** Why this pass can't be submitted ('' = it can). The n8n guards. Pure. */
export function submitRefusal(r: JobRec, pass: 'long' | 'short', fromRaw = false): string {
  if (!(r.ytTitle || r.title)) return 'Add a content title before sending this video to OpusClip.';
  // "Clip this video" (2026-12-07): short clips straight from the recording, no finished video.
  if (pass === 'short' && fromRaw) {
    if (r.finalAsset) return 'The finished video is already in Frame.io: make the short clips from it ("Create short clips").';
    if (usesDavinci(r.route)) return 'DaVinci Resolve is selected: edit the recording, then make the clips from the finished video.';
    if (r.shortProjectId || r.shortState) return 'A short-clips job is already recorded. Check its clips instead of submitting again.';
    if (!r.rawFolder) return 'The Frame.io Raw folder is missing. Run Sync Frame.io first.';
    return '';
  }
  if (pass === 'long') {
    if (r.finalAsset) return 'The finished video is already in Frame.io; the full edit is done.';
    if (usesDavinci(r.route)) return 'DaVinci Resolve is selected. Edit the raw recording in DaVinci Resolve, upload it to the Frame.io Final folder, then Sync Frame.io.';
    if (r.opusProjectId) return 'A long-form project already exists in OpusClip. Reuse it instead of submitting again.';
    if (!r.rawFolder) return 'The Frame.io Raw folder is missing. Run Sync Frame.io first.';
    return '';
  }
  if (!r.finalAsset || !r.finalId) return 'Sync Frame.io to register the finished video before making short clips.';
  if (r.shortProjectId || r.shortState) return 'A short-clips job is already recorded. Check its clips instead of submitting again.';
  if (!r.finalFolder) return 'The Frame.io Final folder is missing. Run Sync Frame.io first.';
  return '';
}
/** The Content Clips rows to create from a project's clips (n8n "Build Airtable Clip Batches"). Pure. */
export function clipRows(parentId: string, projectId: string, clips: OpusClip[], requested: number | null, minimum: number | null): { rows: Record<string, unknown>[]; qualifying: number; min: number } {
  const want = Math.max(1, Math.min(50, Math.round(requested ?? 5)));
  const min = minimum ?? 85;
  for (const c of clips) {
    if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?$/.test(c.id)) throw new PermanentError('OpusClip returned a clip ID in an unexpected format; nothing was imported.');
    if (c.projectId && c.projectId !== projectId) throw new PermanentError('An OpusClip clip does not belong to this video\'s short-clips project; nothing was imported.');
  }
  const seen = new Set<string>();
  const good = clips.filter((c) => (c.score ?? -1) >= min).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  const rows = good.slice(0, want).map((c) => ({
    [KL.name]: c.title || c.id, [KL.opusId]: c.id, [KL.media]: c.url || null, [KL.score]: c.score, [KL.hook]: c.text, [JF.clipTranscript]: c.text,
    [KL.caption]: [c.description, c.hashtags].filter(Boolean).join('\n\n'), [KL.status]: 'Needs Review', [KL.parent]: [parentId],
  }));
  return { rows, qualifying: good.length, min };
}

// ---------- the jobs ----------
function deps(ctx: Parameters<Stage>[0]) {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  return { at, frame: createFrameio(ctx.db, cfg), opus: createOpusClip({ apiKey: cfg.opusclipApiKey, baseUrl: cfg.opusclipApiUrl }) };
}
async function load(at: ReturnType<typeof createAirtableClient>, id: string): Promise<JobRec> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) throw new PermanentError(`not a content record id: ${id}`);
  const r = await at.get(CONTENT, id, READ);
  if (!r) throw new PermanentError(`video ${id} not found in Content`);
  return jobRecOf(r);
}
/** Run one job; any failure is written on the video (Automation Error + message) before the job fails. */
async function onVideo(ctx: Parameters<Stage>[0], what: string, body: (d: ReturnType<typeof deps>, r: JobRec) => Promise<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const d = deps(ctx);
  const r = await load(d.at, String(ctx.job.record_id));
  // Dry run (CONTENT_ENGINE off, e.g. the CLI): read only, nothing made, sent or written.
  if (ctx.dryRun) return { message: `${what}: dry run (CONTENT_ENGINE is off), nothing done`, title: r.title };
  try {
    const out = await body(d, r);
    _resetContentCache();
    return out;
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 500);
    // A retryable failure with attempts left says nothing yet: the next attempt may work.
    const last = !(e instanceof RetryableError) || ctx.job.attempts >= ctx.job.max_attempts;
    if (last) await d.at.update(CONTENT, r.id, { [XF.error]: `${what} failed: ${msg}`, [XF.message]: `${what} failed: ${msg}`, ...extra }).catch(() => {});
    _resetContentCache();
    throw e;
  }
}

export const contentFrameSyncStage: Stage = (ctx) => onVideo(ctx, 'Sync Frame.io', async ({ at, frame }, r) => {
  const root = CHANNEL_ROOT[r.channel];
  if (!root) throw new PermanentError('Choose Alex Woung or Alex Woung Raw as the channel before syncing Frame.io.');
  const folderName = folderNameOf(r);
  if (!folderName) throw new PermanentError('A Frame.io folder name, or a date and title, is needed before syncing.');
  let created = false;
  let video = matchFolder(await frame.children(root), folderName);
  if (!video) { video = await frame.createFolder(root, folderName); created = true; }
  const kids = await frame.children(video.id);
  let raw = matchFolder(kids, 'Raw', true), fin = matchFolder(kids, 'Final', true);
  if (!raw) { raw = await frame.createFolder(video.id, 'Raw'); created = true; }
  if (!fin) { fin = await frame.createFolder(video.id, 'Final'); created = true; }
  let [rawFiles, finalFiles] = await Promise.all([frame.children(raw.id).then((x) => withStacks(frame, x)), frame.children(fin.id).then((x) => withStacks(frame, x))]);
  // The clean-for-clips copy is never the finished video.
  const cleanNow = pickClean(finalFiles, r.finalId);
  finalFiles = finalFiles.filter((x) => !isCleanCopy(x.name));
  const fields = frameSyncFields(r, { folderName, rawUrl: folderUrl(raw.id, raw.viewUrl), finalUrl: folderUrl(fin.id, fin.viewUrl), created, raw: pickVideo(rawFiles), final: pickVideo(finalFiles) });
  // Alex 2026-12-09: "the default's going to be Opus Clip": an empty Editing Route is written as OpusClip (DaVinci stays a hand pick).
  if (r.routeChosen === false) fields[XF.editingRoute] = 'OpusClip';
  await at.update(CONTENT, r.id, fields);
  // Content autopilot (Alex 2026-12-09): the recording is there and nothing is edited yet → the full edit starts by itself,
  // as "Edit full video" does (contentAutopilot.ts; its own guards; never fails the sync).
  const rec = pickVideo(rawFiles);
  let auto = '';
  const ap = await import('./contentAutopilot.js');
  if (ap.autopilotOn(ctx.cfg)) {
    // r.message is the message before this sync rewrote it: an edit already submitted is never started again.
    if (rec && !pickVideo(finalFiles) && !ap.editAlreadySubmitted(r.message)) auto = await ap.autoStartEdit({ at, db: ctx.db, cfg: ctx.cfg }, r.id, rec.updatedAt).catch(() => '');
    // A finished video found: the thumbnail and YouTube details start once, as after Sienna's edit.
    if (pickVideo(finalFiles)) auto = await ap.autoAfterEdit({ at, db: ctx.db }, r.id).catch(() => '');
  }
  // A Raw video whose clips waited for the clean copy: it is here now, so the clips start (Alex 2026-12-10).
  if (cleanNow && !r.shortProjectId && /clean for clips/i.test(r.error)) auto = (await startContentJob(ctx.db, 'content.opus_submit', r.id, { pass: 'short' }, 'clean copy found')) === 'queued' ? 'Clean copy found: short clips started.' : auto;
  return { message: String(fields[XF.message]), created, raw: !!rec, final: !!pickVideo(finalFiles), ...(auto ? { autopilot: auto } : {}) };
});

const notReady = (f: FrameItem | null) => !!f && /uploading|processing|transcoding/i.test(f.status);

export const contentOpusSubmitStage: Stage = (ctx) => {
  const pass: 'long' | 'short' = ctx.job.input?.pass === 'short' ? 'short' : 'long';
  const fromRaw = pass === 'short' && ctx.job.input?.from === 'raw';
  const useRaw = pass === 'long' || fromRaw;
  return onVideo(ctx, pass === 'long' ? 'Sending the full video to OpusClip' : 'Making short clips in OpusClip', async ({ at, frame, opus }, r) => {
    const why = submitRefusal(r, pass, fromRaw);
    if (why) throw new PermanentError(why);
    const folderId = [...(useRaw ? r.rawFolder : r.finalFolder).matchAll(UUID)].map((m) => m[0]).pop();
    if (!folderId) throw new PermanentError(`The Frame.io ${useRaw ? 'Raw' : 'Final'} folder link is invalid. Run Sync Frame.io first.`);
    const files = await withStacks(frame, await frame.children(folderId));
    const src = useRaw ? pickVideo(files) : files.find((x) => x.type === 'file' && x.id === r.finalId) ?? null;
    // Clips come from the clean copy when there is one (OpusClip then adds its own 9:16 captions); the Raw channel's
    // finished video has captions burned in, so it is never clipped without one (Alex 2026-12-10: "I will look crappy").
    const clean = pass === 'short' && !fromRaw ? pickClean(files, r.finalId) : null;
    if (pass === 'short' && !fromRaw && !clean && sourceHasCaptions(r.channel, false)) {
      await import('./contentEditor.js').then((m) => m.askCleanCopy(ctx.db, ctx.cfg, { id: r.id, title: r.ytTitle || r.title })).catch(() => null);
      throw new PermanentError('This Raw video has captions burned in, and the 9:16 clips would cut them off. Export the same cut without captions, upload it to the Frame.io Final folder as its own file named "<title> - clean for clips", Sienna has been asked to do it; her sync starts the clips again.');
    }
    const send = clean ?? src;
    if (!src) throw new PermanentError(useRaw ? 'No video file is in the Frame.io Raw folder. Upload the recording and wait for Frame.io to finish processing.' : 'The registered finished video is not in the Final folder. Sync Frame.io, then try again.');
    if (notReady(src) || notReady(clean)) throw new RetryableError('The video is still processing in Frame.io.');
    const title = r.ytTitle || r.title;
    const jobTitle = `${title} - ${pass === 'long' ? 'Long-form Edit' : 'Short Clips'}`;
    // One paid project per video pass and source file: a retry or a second press reuses the first answer.
    const projectId = await ctx.paid({
      callKey: `${pass}:${send!.id}`, provider: 'opusclip', units: 1, scope: 'record',
      run: async () => opus.submit(opusBody(pass, await frame.shareFile(FRAME_PROJECT, send!.id, `OpusClip - ${title} - ${pass === 'long' ? 'Long-form Edit' : 'Short Clips'}`), jobTitle, { captions: clean ? true : !sourceHasCaptions(r.channel, fromRaw) })),
      dryRunResult: () => 'DRYRUN',
    });
    const fields: Record<string, unknown> = pass === 'long'
      ? { [XF.opusProjectId]: projectId, [XF.opusStatus]: 'Processing', [XF.error]: '', [XF.message]: 'Long-form edit project created in OpusClip (16:9, no captions). Complete the full edit, export it, upload it to the Frame.io Final folder, then Sync Frame.io.' }
      : { [XF.shortProjectId]: projectId, [XF.shortSourceAssetId]: src.id, [XF.shortJobState]: 'Processing', [XF.opusStatus]: 'Processing', [XF.error]: '',
        [XF.message]: fromRaw ? 'Short-clips project created in OpusClip from the recording (clips only, no full edit). Waiting for clips.' : clean ? 'Short-clips project created in OpusClip from the clean copy (no burned-in captions; OpusClip adds 9:16 captions). Waiting for clips.' : 'Short-clips project created in OpusClip. Waiting for clips.' };
    await at.update(CONTENT, r.id, fields);
    return { message: String(fields[XF.message]), projectId, pass };
  });
};

export const contentOpusRefreshStage: Stage = (ctx) => {
  const auto = ctx.job.input?.auto === true;
  return onVideo(ctx, 'Checking OpusClip for clips', async ({ at, opus }, r) => {
    if (!r.shortProjectId) throw new PermanentError('There is no short-clips project yet. Press "Create short clips" first.');
    // Clips only (no finished video): the clips come from the recording the job was made from.
    if (r.finalId ? r.shortSourceId !== r.finalId : !r.shortSourceId) throw new PermanentError('The short-clips project was made from a different video file than the current finished video. Nothing was imported.');
    if (r.clipIds.length) throw new PermanentError('This video already has imported clips. Review them; nothing was imported again.');
    const clips = await opus.clips(r.shortProjectId);
    if (!clips.length) {
      // Still being made: the automatic check stays quiet; a press says so.
      if (!auto) await at.update(CONTENT, r.id, { [XF.message]: 'OpusClip is still making the clips. They are checked again automatically.', [XF.error]: '' });
      return { message: 'no clips yet', imported: 0 };
    }
    const { rows, qualifying, min } = clipRows(r.id, r.shortProjectId, clips, r.requested, r.minimum);
    if (!rows.length) throw new PermanentError(`No clip scores ${min} or higher (${clips.length} made). Lower the minimum clip score, or keep the project; do not resubmit.`);
    for (const row of rows) await at.create(CLIPS, row);
    const fields: Record<string, unknown> = { [XF.opusStatus]: 'Clips Ready', [XF.shortJobState]: 'Clips Ready', [XF.error]: '', [XF.message]: `${qualifying} qualifying OpusClip clips available for review; ${rows.length} newly imported.` };
    const st = forwardStage(r.stage, 'Ready for Clips');
    if (st) fields[CF.stage] = st;
    await at.update(CONTENT, r.id, fields);
    // Sienna reviews and edits every new batch, clips-only videos included (Alex 2026-12-07). Never blocks the import.
    await import('./contentEditor.js').then((m) => m.startClipReview(ctx.db, ctx.cfg, { id: r.id, title: r.ytTitle || r.title, count: rows.length, clipsOnly: !r.finalId, batch: r.shortProjectId })).catch(() => null);
    return { message: String(fields[XF.message]), imported: rows.length };
  });
};

// ---------- starting them ----------
/** HQ uses these jobs instead of n8n: CONTENT_ENGINE=on and the keys a job needs are set. */
export function contentEngineOn(cfg: Pick<Config, 'contentEngine' | 'airtableApiKey'>): boolean { return !!cfg.contentEngine && !!cfg.airtableApiKey; }
/** A job of this kind is queued or running for this video. */
export async function contentJobActive(db: Db, id: string): Promise<string | null> {
  const r = (await db.query(`SELECT kind FROM jobs WHERE kind = ANY($1) AND record_id=$2 AND status IN ('queued','running') LIMIT 1`, [[...CONTENT_JOBS], id])).rows[0];
  return r ? String(r.kind) : null;
}
/** Queue one content job for one video now (HQ press or the automatic clip check). Live: the press is the approval. */
export async function startContentJob(db: Db, kind: ContentJob, id: string, input: Record<string, unknown> = {}, reason = 'HQ'): Promise<'queued' | 'already_active'> {
  const def = STAGES[kind];
  const r = await enqueue(db, { kind, recordId: id, input: { ...input, reason }, dryRun: false, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs, requestId: `content:${kind}:${id}:${Date.now()}` });
  return r.status === 'queued' ? 'queued' : 'already_active';
}

/**
 * Every 10 minutes (CONTENT_ENGINE=on): short-clips projects still Processing with no clips and no error get checked,
 * so clips arrive without a press (OpusClip's callback went nowhere in n8n). One check per video at a time.
 */
export async function contentClipsTick(db: Db, cfg: Config): Promise<number> {
  if (!contentEngineOn(cfg) || !cfg.opusclipApiKey) return 0;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey!, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const rows = await at.list(CONTENT, `AND({OpusClip Short Job State}='Processing',{OpusClip Short Project ID}!='',{Automation Error}='',{Content Clips}='')`, [XF.shortProjectId], 20).catch(() => []);
  let n = 0;
  for (const row of rows) if ((await startContentJob(db, 'content.opus_refresh', row.id, { auto: true }, 'automatic clip check')) === 'queued') n++;
  // Clips that came in but Sienna never checked (Alex 2026-12-10: no babysitting): start her once per clip batch.
  await clipsWaitingForSienna(db, cfg, at).catch(() => 0);
  return n;
}
/** Unchecked = Needs Review with no "Sienna QA:" note. Pure. */
export const uncheckedClip = (c: { status: string; notes: string }) => c.status === 'Needs Review' && !/^Sienna QA:/i.test(c.notes.trim());
/** Each recent video whose clips are in but has unchecked clips (or a held one): Sienna's review starts once for that batch. */
export async function clipsWaitingForSienna(db: Db, cfg: Config, at: ReturnType<typeof createAirtableClient>): Promise<number> {
  const vids = await at.list(CONTENT, `AND({OpusClip Short Job State}='Clips Ready',{OpusClip Short Project ID}!='',{Content Clips}!='',IS_AFTER(LAST_MODIFIED_TIME(),DATEADD(NOW(),-3,'days')))`, [CF.title, CF.ytTitle, XF.shortProjectId, XF.clips, XF.finalAssetId], 30);
  let n = 0;
  for (const v of vids) {
    const ids = (Array.isArray(v.fields[XF.clips]) ? v.fields[XF.clips] as unknown[] : []).map((x: any) => String(x?.id ?? x)).filter((x) => /^rec/.test(x)).slice(0, 100);
    if (!ids.length) continue;
    const clips = await at.list(CLIPS, `OR(${ids.map((x) => `RECORD_ID()='${x}'`).join(',')})`, [KL.status, KL.notes], 100);
    const st = (c: AirtableRecord) => { const s = c.fields[KL.status] as any; return String(s?.name ?? s ?? ''); };
    const waiting = clips.filter((c) => uncheckedClip({ status: st(c), notes: String(c.fields[KL.notes] ?? '') }) || (st(c) === 'Needs Review' && /^Sienna QA:\s*(on )?hold/i.test(String(c.fields[KL.notes] ?? ''))));
    if (!waiting.length) {
      // Every clip is checked: Sienna's clip task is finished (2026-12-10: done tasks stayed open on her list).
      await import('./agentTasks.js').then((m) => m.closeAgentTask(db, `clips:${v.id}`, 'Done: every clip is checked')).catch(() => false);
      continue;
    }
    const title = String(v.fields[CF.ytTitle] || v.fields[CF.title] || '');
    const id = await import('./contentEditor.js').then((m) => m.startClipReview(db, cfg, { id: v.id, title, count: waiting.length, clipsOnly: !v.fields[XF.finalAssetId], batch: String(v.fields[XF.shortProjectId] ?? '') })).catch(() => null);
    if (id) n++;
  }
  return n;
}
export type { Frameio };
