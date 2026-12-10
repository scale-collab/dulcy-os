// Content autopilot (Alex 2026-12-09: "right after i upload the video to frame sienna should be able to do the rest. up to
// done edit and thumbnail and then i approve that and it uploads and clips it. and does the posts. thats all i cant click
// all these buttons on all these videos each week"; asked whether clips and posts then go out without more checks: "Yes,
// fully automatic"). Alex's three actions per long video: upload the recording to Frame.io, approve the full video in HQ,
// approve the thumbnail in HQ. The rest, each step once per video and logged in hq_content_log as "Sienna (autopilot)":
//   A. recording found in Frame.io → the full edit starts, exactly as HQ's "Edit full video" (runContentAction editFull);
//   B. both approvals in → the short clips start once (contentActions.ts autoStartClips, called from sheDoesTheRest);
//   C. clips back → Sienna's 17-point check (her editor writes "Sienna QA: passed") + score + spelling → the passing clips
//      are approved (the engine's own review path, reviewClipEngine) → the posts are written (content.distribution) →
//      approved and given their times (the Content Center's suggested times, never before the long video's publish date).
// Only with CONTENT_ENGINE=on; CONTENT_AUTOPILOT=off stops A–C (the buttons work as before).
// Bounded: one tick every 15 minutes, at most 10 Frame.io syncs (one per video) and 20 videos per tick, at most 3 clip-approval tries per video,
// no new paid calls (the same jobs the buttons start), and never anything for videos the autopilot did not start.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { createAirtableClient } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { CF, CONTENT, SETTINGS } from '../agents/sienna.js';
import { nyWallToUtc } from './urgentCalls.js';
import { CHANNELS, CLIPS, KL, SF_CC, XF, _resetContentCache, ccSettingsOf, ideaNeedsApproval, type Channel } from './content.js';
import {
  AUTOPILOT, DEFAULT_POST_CHANNELS, DF, DISTRIBUTION, DRAFT_READ, MAC_QUEUED, PLATFORM_GROUP, READ, draftOf, longFormSubmitted, ranOnce, recOf,
  recordingSynced, runContentAction, shortJob, videoApproved, type Rec,
} from './contentActions.js';
import { JF, contentEngineOn, contentJobActive, startContentJob, usesDavinci } from './contentJobs.js';

/** The autopilot runs: the engine is on (CONTENT_ENGINE=on + Airtable key) and CONTENT_AUTOPILOT is not off. */
export function autopilotOn(cfg: Pick<Config, 'contentEngine' | 'airtableApiKey'> & { contentAutopilot?: boolean }): boolean {
  return contentEngineOn(cfg) && cfg.contentAutopilot !== false;
}
/** Deploy guard for a video with no publish date: only a recording uploaded after this starts an edit by itself. */
export const AUTOPILOT_SINCE_ISO = '2026-12-10T05:00:00Z';
export const nyToday = (now = Date.now()) => new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
type Change = { field: string; from: unknown; to: unknown };
async function log(db: Db, action: string, id: string, title: string, changes: Change[]) {
  await db.query(`INSERT INTO hq_content_log (actor, action, record_id, title, changes) VALUES ($1,$2,$3,$4,$5)`, [AUTOPILOT, action, id, title.slice(0, 200), JSON.stringify(changes)]);
}
async function count(db: Db, id: string, action: string): Promise<number> {
  const q = await db.query(`SELECT count(*)::int AS n FROM hq_content_log WHERE record_id = $1 AND action = $2`, [id, action]);
  return Number(q.rows?.[0]?.n ?? 0);
}

// ---------- A. the full edit starts by itself ----------
/**
 * Why the autopilot does not start the full edit ('' = it does). Pure. Backfill guard (Alex's brief): not on YouTube,
 * not edited or in edit, and the publish date is today or later (no date: only a recording newer than the deploy).
 */
export function editStartRefusal(r: Pick<Rec, 'youtubeUrl' | 'finalAsset' | 'route' | 'channel' | 'message' | 'action' | 'publishDate' | 'shortProjectId' | 'shortState' | 'shortSourceId' | 'finalId'>,
  x: { today: string; recordingAt?: string; already: boolean }): string {
  if (x.already) return 'already';
  if (r.youtubeUrl) return 'it is already on YouTube';
  if (r.finalAsset) return 'the finished video is already in Frame.io';
  if (usesDavinci(r.route)) return 'it is edited in DaVinci Resolve';
  if (!(CHANNELS as readonly string[]).includes(r.channel)) return 'the channel is not set';
  if (longFormSubmitted(r.message)) return 'the full edit is already in progress';
  if (!recordingSynced(r.message)) return 'no recording found in Frame.io yet';
  if (shortJob(r).submitted) return 'it is clips only';
  if (r.action) return 'another automation is running';
  if (r.publishDate) { if (r.publishDate < x.today) return 'its publish date has passed'; }
  else if (!x.recordingAt || !(Date.parse(x.recordingAt) >= Date.parse(AUTOPILOT_SINCE_ISO))) return 'it has no publish date and the recording is older than the autopilot';
  return '';
}
/** The full edit was already sent (read from the message before a sync rewrites it). Pure. */
export const editAlreadySubmitted = (message: string) => longFormSubmitted(message);
/** Frame.io should be checked for this video's recording (the 15-minute tick). Pure. */
export function syncCandidate(r: Pick<Rec, 'youtubeUrl' | 'finalAsset' | 'route' | 'channel' | 'message' | 'action' | 'rawFolder' | 'publishDate' | 'shortProjectId' | 'shortState' | 'shortSourceId' | 'finalId' | 'decision' | 'stage' | 'script'>, today: string): boolean {
  if (ideaNeedsApproval({ decision: r.decision, stage: r.stage, hasScript: !!r.script, youtubeUrl: r.youtubeUrl })) return false;
  if (r.youtubeUrl || r.finalAsset || r.action || usesDavinci(r.route) || !(CHANNELS as readonly string[]).includes(r.channel) || recordingSynced(r.message) || shortJob(r).submitted) return false;
  // Dated from today on: synced (the sync also finds or makes the Frame.io folders). No date: only once its Raw folder exists.
  return r.publishDate ? r.publishDate >= today : !!r.rawFolder;
}
/** Which videos this scan syncs: dated ones first (soonest first), then undated; at most `max`, rotating by `turn` when there are more. Pure. */
export function syncPick<T extends { id: string; publishDate: string }>(rows: T[], max: number, turn: number): T[] {
  const sorted = [...rows].sort((a, b) => (a.publishDate || '9999').localeCompare(b.publishDate || '9999') || a.id.localeCompare(b.id));
  if (sorted.length <= max) return sorted;
  const start = (turn * max) % sorted.length;
  return [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, max);
}
type AtFull = Pick<HqAirtable, 'get' | 'update' | 'list'>;
/**
 * Start the full edit the way HQ's "Edit full video" does (same refusals, same message, Sienna's editor task + start).
 * `recordingAt` is the Frame.io file's time (only needed for a video with no publish date). Returns what happened.
 */
export async function autoStartEdit(d: { at: AtFull; db: Db; cfg: Config; now?: number }, id: string, recordingAt = ''): Promise<string> {
  const raw = await d.at.get(CONTENT, id, READ);
  if (!raw) return 'not found';
  const r = recOf(raw);
  // Already started once by the autopilot, or by hand (Sienna's edit task exists): a Frame.io sync rewrites the
  // "edit submitted" message to "Recording found", so the message alone must never start a second (paid) edit.
  const editTask = await d.db.query(`SELECT 1 FROM hq_agent_tasks WHERE source_key = $1 LIMIT 1`, [`edit:${id}`]);
  const already = (await ranOnce(d.db, id, 'auto_editFull')) || (editTask.rows?.length ?? 0) > 0;
  const why = editStartRefusal(r, { today: nyToday(d.now), recordingAt, already });
  if (why) return why;
  if (!s(raw.fields[XF.editingRoute])) {
    // The field's default (contentJobs.ts reads an empty route as OpusClip); "Edit full video" needs it written.
    await d.at.update(CONTENT, id, { [XF.editingRoute]: 'OpusClip' });
    await log(d.db, 'auto_route', id, r.title, [{ field: 'Editing Route', from: '', to: 'OpusClip' }]);
  }
  // No engine here on purpose: called from inside the Frame.io sync job, whose own job would refuse the button.
  const res = await runContentAction({ at: d.at, db: d.db, cfg: d.cfg, by: AUTOPILOT, now: d.now }, id, 'editFull');
  if (res.status !== 200 || !res.startEditor) return res.error ?? 'refused';
  const { startEditor } = await import('./contentEditor.js');
  const task = await startEditor(d.db, d.cfg, { id, title: res.startEditor.title }, AUTOPILOT);
  await log(d.db, 'auto_editFull', id, r.title, [{ field: 'Edit full video', from: '', to: task ? `Sienna's task #${task}` : 'started' }]);
  return 'started';
}

/**
 * The finished video turned up in Frame.io and Sienna has no edit task for it (an edit made elsewhere, e.g. DaVinci or
 * by hand): the thumbnail and the YouTube details start once, exactly as after her edit (contentEditor.ts afterEdit).
 * Not when they already ran, and not while Sienna's task exists (her "done" starts them after the transcript is saved).
 */
export async function autoAfterEdit(d: { at: Pick<HqAirtable, 'get'>; db: Db }, id: string): Promise<string> {
  if (await ranOnce(d.db, id, 'auto_afterEdit')) return 'already';
  const q = await d.db.query(`SELECT 1 FROM hq_content_log WHERE record_id = $1 AND action IN ('run_thumbnail', 'run_youtubeDetails') LIMIT 1`, [id]);
  if ((q.rows?.length ?? 0) > 0) return 'already ran';
  // Sienna's edit task: her "done" starts them, after she saved the cut transcript the details are written from.
  const t = await d.db.query(`SELECT status FROM hq_agent_tasks WHERE source_key = $1`, [`edit:${id}`]);
  if ((t.rows?.length ?? 0) > 0) return 'Sienna\'s edit task starts them';
  const raw = await d.at.get(CONTENT, id, READ);
  if (!raw) return 'not found';
  const r = recOf(raw);
  if (!r.finalAsset || r.youtubeUrl || r.thumbUrl || /generating|approved|complete/i.test(r.thumbStatus)) return 'not needed';
  const { afterEdit } = await import('./contentEditor.js');
  const out = await afterEdit(id);
  await log(d.db, 'auto_afterEdit', id, r.title, [{ field: 'Thumbnail and YouTube details', from: '', to: out.join('; ').slice(0, 300) }]);
  return 'started';
}

// ---------- C. Sienna's checks, the clip approvals, the posts and their times ----------
/**
 * Clear misspellings of the names Sienna's caption check fixes (agents/sienna-editor.md step 3: Alex Woung, Dulcy,
 * EmailBison, DiscoLike, LeadMagic, MillionVerifier, Smartlead). Returns the wrong spellings found. Pure.
 */
const SPELLING: { re: RegExp; right: string }[] = [
  { re: /\b(?:dulcey|dulsey|dulsy|dulsie|dulci|dulcie|dulcee|dulce|dolci|dolce|dolcy|dolcey|dulcey's|dulcie's|dulce's|dolci's|dolce's)\b/gi, right: 'Dulcy' },
  { re: /\bagency ignitions?(?!['’])\b|\bAgency Ignitions\b/gi, right: 'Agency Ignition' },
  { re: /\bAlex (?:Wong|Wang|Woong|Wung|Whong|Chuong|Chung)\b/gi, right: 'Alex Woung' },
  { re: /\b(?:Email Bison|Email Bisson|EmailBisson|E-mail Bison)\b/g, right: 'EmailBison' },
  { re: /\b(?:Disco Like|DiscoLite|Disco Lite|Disko Like)\b/g, right: 'DiscoLike' },
  { re: /\b(?:Lead Magic|Elite Magic)\b/g, right: 'LeadMagic' },
  { re: /\bMillion Verifier\b/g, right: 'MillionVerifier' },
  { re: /\bSmart Lead\b/g, right: 'Smartlead' },
];
/** The same names written right (Alex 2026-12-09: transcripts, chapters and YouTube details never misspell Dulcy or Agency Ignition). Pure. */
export function fixNames(text: string): string {
  let t = String(text ?? '');
  for (const { re, right } of SPELLING) {
    t = t.replace(re, (m) => {
      if (right === 'Dulcy') return /['’]s$/i.test(m) ? "Dulcy's" : 'Dulcy';
      if (right === 'Agency Ignition') return /ignitions$/i.test(m) ? "Agency Ignition's" : 'Agency Ignition';
      return right;
    });
  }
  return t;
}
export function captionSpelling(text: string): string[] {
  const out = new Set<string>();
  for (const { re, right } of SPELLING) for (const m of String(text ?? '').matchAll(re)) out.add(`"${m[0]}" (${right})`);
  return [...out];
}
export interface AutoClip { id: string; name: string; status: string; notes: string; score: number | null }
/**
 * What the autopilot does with each clip. Pure. Approved → done; Rejected → skip; no "Sienna QA" note yet → wait
 * (her editor has not checked it); "Sienna QA: passed" in Needs Review with a score at or above the minimum → approve;
 * anything else (spare, rejected by her, low score, held before) → skip.
 */
export function clipVerdicts(clips: AutoClip[], minScore: number, held: ReadonlySet<string> = new Set()) {
  const v = { approved: [] as AutoClip[], approve: [] as AutoClip[], wait: [] as AutoClip[], skip: [] as { clip: AutoClip; why: string }[] };
  for (const c of clips) {
    if (c.status === 'Approved') v.approved.push(c);
    else if (c.status === 'Rejected') v.skip.push({ clip: c, why: 'rejected' });
    else if (held.has(c.id)) v.skip.push({ clip: c, why: 'held by the autopilot' });
    else if (!/^Sienna QA:/i.test(c.notes)) v.wait.push(c);
    else if (!/^Sienna QA:\s*passed/i.test(c.notes) || c.status !== 'Needs Review') v.skip.push({ clip: c, why: 'Sienna did not pass it' });
    else if (c.score === null || c.score < minScore) v.skip.push({ clip: c, why: `score ${c.score ?? 'none'} is below ${minScore}` });
    else v.approve.push(c);
  }
  return v;
}

/**
 * "Clips like before" (Alex 2026-12-09: "I only want posting clips that are similar to the ones that we posted before, in
 * style and format"). The pattern of the channel's clips already approved, scheduled or published (other videos): the
 * spoken length (words in the clip transcript, about 2.5 words a second, so it stands in for the duration, which the
 * clip rows do not keep), whether the caption has hashtags, and how long the caption is. Fewer than 3 such clips = no
 * pattern yet (only Sienna's check, the score and the spelling apply). Pure.
 */
export interface PastClip { transcript: string; caption: string }
export interface ClipPattern { n: number; minWords: number; maxWords: number; hashtags: boolean | null; maxCaption: number }
export const wordCount = (t: string) => (String(t ?? '').match(/\S+/g) ?? []).length;
const hasTags = (caption: string) => /(^|\s)#[A-Za-z0-9_]+/.test(caption);
export function clipPattern(past: PastClip[]): ClipPattern | null {
  const p = past.filter((x) => wordCount(x.transcript) > 0);
  if (p.length < 3) return null;
  const words = p.map((x) => wordCount(x.transcript));
  const tags = p.filter((x) => hasTags(x.caption)).length;
  return {
    n: p.length, minWords: Math.floor(Math.min(...words) * 0.8), maxWords: Math.ceil(Math.max(...words) * 1.2),
    hashtags: tags === p.length ? true : tags === 0 ? false : null, maxCaption: Math.max(300, Math.ceil(Math.max(...p.map((x) => x.caption.length)) * 1.5)),
  };
}
/** '' when the clip fits the pattern of the clips posted before, else why not. Pure. */
export function patternMisfit(c: PastClip, p: ClipPattern | null): string {
  if (!p) return '';
  const w = wordCount(c.transcript);
  if (w < p.minWords || w > p.maxWords) return `${w} words spoken; the ${p.n} clips posted before have ${p.minWords}-${p.maxWords}`;
  if (p.hashtags === true && !hasTags(c.caption)) return 'no hashtags in the caption; the clips posted before have them';
  if (p.hashtags === false && hasTags(c.caption)) return 'hashtags in the caption; the clips posted before have none';
  if (c.caption.length > p.maxCaption) return `caption of ${c.caption.length} characters; the clips posted before are under ${p.maxCaption}`;
  return '';
}
/** The channel's clips already approved, scheduled or published, from other videos (newest 100 videos with clips). */
export async function pastClips(at: Pick<HqAirtable, 'list'>, channel: string, exceptVideo: string): Promise<PastClip[]> {
  if (!(CHANNELS as readonly string[]).includes(channel)) return [];
  const videos = await at.list(CONTENT, `AND({Content Channel}='${channel}',{Content Clips}!='',RECORD_ID()!='${exceptVideo}')`, [XF.clips], 100);
  const clipIds = videos.flatMap((v) => ids(v.fields[XF.clips])).slice(0, 100);
  if (!clipIds.length) return [];
  const rows = await at.list(CLIPS, `AND(OR(${clipIds.map((x) => `RECORD_ID()='${x}'`).join(',')}),OR({Clip Status}='Approved',{Clip Status}='Scheduled',{Clip Status}='Published'))`, [JF.clipTranscript, KL.caption], 100);
  return rows.map((x) => ({ transcript: s(x.fields[JF.clipTranscript]), caption: s(x.fields[KL.caption]) }));
}

export interface PlanDraft { id: string; platform: string; outputType: string; approval: string; publishing: string; postUrl: string; canSchedule: boolean }
export type PlanStep = { id: string; kind: 'opus' | 'mac'; iso: string; ymd: string } | { id: string; kind: 'reddit' | 'hold' | 'skip'; why: string };
/**
 * When each post goes out. Pure. The Content Center's suggested times (ContentCenterParts.tsx suggestedTime): from the
 * later of the publish date and today, the n-th post of a platform goes on day 1 + spread over the week (Clips Per Week
 * for Instagram / YouTube Shorts, 3 for X / LinkedIn), YouTube at 13:00 and the rest at 11:30 New York time, so never
 * before the long video's publish date. A day already used in the same lane moves to the next free day.
 * Instagram / YouTube Shorts with a clip → OpusClip (Scheduled At); X / LinkedIn → the Mac poster; Reddit → approved the
 * day after the video is live (GPT's poster posts the oldest approved one); Blog / Newsletter → left for Alex.
 */
export function planPostTimes(drafts: PlanDraft[], x: { publishDate: string; today: string; clipsPerWeek: number; channel: string; taken: Map<string, Set<string>> }): PlanStep[] {
  const base = x.publishDate && x.publishDate > x.today ? x.publishDate : x.today;
  const index = new Map<string, number>();
  const out: PlanStep[] = [];
  for (const d of drafts) {
    if (/^(Scheduled|Publishing|Published)$/.test(d.publishing) || d.approval === 'Rejected' || d.postUrl) { out.push({ id: d.id, kind: 'skip', why: d.approval === 'Rejected' ? 'rejected' : 'already out' }); continue; }
    const group = PLATFORM_GROUP(d.platform, d.outputType);
    if (group === 'Reddit') { out.push({ id: d.id, kind: 'reddit', why: 'approved the day after the video is live' }); continue; }
    const opus = (group === 'Instagram' || group === 'YouTube Shorts') && d.canSchedule;
    const mac = group === 'X' || group === 'LinkedIn';
    if (!opus && !mac) { out.push({ id: d.id, kind: 'hold', why: /resource|gamma/i.test(`${d.platform} ${d.outputType}`) ? 'resources are paused' : `${group} stays with Alex` }); continue; }
    const weekly = Math.max(1, Math.min(7, Math.round(opus ? x.clipsPerWeek : 3) || 3));
    const i = index.get(group) ?? 0;
    index.set(group, i + 1);
    const offset = 1 + Math.floor(i / weekly) * 7 + Math.floor((i % weekly) * 7 / weekly);
    const lane = mac ? group : `${d.platform}|${x.channel}`;
    const used = x.taken.get(lane) ?? x.taken.set(lane, new Set()).get(lane)!;
    let t = Date.parse(`${base}T12:00:00Z`) + offset * 86_400_000;
    for (let k = 0; k < 60 && used.has(new Date(t).toISOString().slice(0, 10)); k++) t += 86_400_000;
    const ymd = new Date(t).toISOString().slice(0, 10);
    used.add(ymd);
    out.push({ id: d.id, kind: opus ? 'opus' : 'mac', ymd, iso: nyWallToUtc(ymd, /youtube/i.test(d.platform) ? '13:00' : '11:30').toISOString() });
  }
  return out;
}

const CLIP_READ = [KL.name, KL.status, KL.notes, KL.score, KL.parent];
const clipOf = (r: AirtableRecord): AutoClip & { parents: string[] } => {
  const n = Number(s(r.fields[KL.score]));
  return { id: r.id, name: s(r.fields[KL.name]) || 'Untitled clip', status: s(r.fields[KL.status]), notes: s(r.fields[KL.notes]), score: s(r.fields[KL.score]) !== '' && Number.isFinite(n) ? n : null, parents: ids(r.fields[KL.parent]) };
};
/** Approve tries for this clip batch (OpusClip project); tries logged before batches were recorded count only when there is no batch. */
async function batchTries(db: Db, id: string, batch: string): Promise<number> {
  if (!batch) return count(db, id, 'auto_clipApproveTry');
  const q = await db.query(`SELECT count(*)::int AS n FROM hq_content_log WHERE record_id = $1 AND action = 'auto_clipApproveTry' AND changes::text LIKE $2`, [id, `%"batch"%"${batch.replace(/[%_"\\]/g, '')}"%`]);
  return Number(q.rows?.[0]?.n ?? 0);
}
async function heldClips(db: Db, id: string): Promise<Set<string>> {
  const q = await db.query(`SELECT changes FROM hq_content_log WHERE record_id = $1 AND action = 'auto_clipHeld'`, [id]);
  const out = new Set<string>();
  // A clip held only because OpusClip had not rendered it yet is not held (2026-12-10: 46 passed clips were held for good that way).
  for (const row of q.rows ?? []) for (const c of (Array.isArray(row.changes) ? row.changes : JSON.parse(String(row.changes ?? '[]'))) as Change[]) if (c.field === 'clip' && !/finished rendering/i.test(String(c.to))) out.add(String(c.from));
  return out;
}
/** The posts job really started (2026-12-10: a "not started: no transcript" line used to count as started, so 4 videos never got posts). */
async function postsStarted(db: Db, id: string): Promise<boolean> {
  const q = await db.query(`SELECT 1 FROM hq_content_log WHERE record_id = $1 AND action = $2 AND changes::text NOT LIKE '%not started%' LIMIT 1`, [id, 'auto_posts']);
  return (q.rows?.length ?? 0) > 0;
}
export interface PostsDeps { at: AtFull; db: Db; cfg: Config; now?: number; fetchImpl?: typeof fetch }
export const MAX_APPROVE_TRIES = 3;
export const MAX_STORY_TRIES = 3;
/**
 * C, one step per call (the tick calls it again every 15 minutes): approve the clips Sienna passed, then start the posts,
 * then give the posts their times, then (the day after the video is live) approve the Reddit post. Only for videos whose
 * short clips the autopilot started (no backfill), and only while the edit and the thumbnail are still approved.
 */
export async function autopilotClipsAndPosts(d: PostsDeps, id: string): Promise<string> {
  const raw = await d.at.get(CONTENT, id, READ);
  if (!raw) return 'not found';
  const r = recOf(raw);
  const today = nyToday(d.now);
  // Clips started by hand (a re-clip) count too when the video is not out yet (2026-12-10: 11 re-clipped videos with
  // 46 clips Sienna passed sat still because only autopilot-started clips moved). Past videos stay out (no backfill).
  if (!autopilotOwnsClips(await ranOnce(d.db, id, 'auto_shortClips'), r.publishDate, today)) return 'not started by the autopilot';
  if (!(await videoApproved(d.db, id, r.finalId)) || !/approved|complete/i.test(r.thumbStatus)) return 'waiting for both approvals';
  // The edit is approved: Sienna's edit task is finished (2026-12-10: done tasks stayed open on her list).
  await import('./agentTasks.js').then((m) => m.closeAgentTask(d.db, `edit:${id}`, 'Done: Alex approved the video')).catch(() => false);
  // 1. The clips.
  if (!r.distributionIds.length && !await postsStarted(d.db, id)) {
    if (!/clips ready/i.test(r.shortState) || !r.clipIds.length) return 'waiting for the clips';
    const rows = (await d.at.list(CLIPS, `OR(${r.clipIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, CLIP_READ, 100)).map(clipOf).filter((c) => c.parents.includes(id));
    const min = r.minimumClipScore ?? 85;
    const v = clipVerdicts(rows, min, await heldClips(d.db, id));
    if (v.wait.length) return `waiting for Sienna's check of ${v.wait.length} clip${v.wait.length === 1 ? '' : 's'}`;
    if (v.approve.length) {
      // Tries are counted per clip batch (2026-12-10: a re-clip found the video's 3 tries used up on the old clips, so its
      // 46 passed clips were never approved).
      const tries = await batchTries(d.db, id, r.shortProjectId);
      if (tries < MAX_APPROVE_TRIES) {
        if (!d.cfg.opusclipApiKey) return 'OPUSCLIP_API_KEY is not set: the clips cannot be checked';
        const { reviewClipEngine } = await import('./contentPosts.js');
        const rd = { at: d.at, cfg: d.cfg, by: AUTOPILOT, fetchImpl: d.fetchImpl };
        let approved = 0, retry = 0, held = 0;
        // The same number every time: the channel's Clips Per Week (Requested Clip Count), best scores first.
        const room = Math.max(0, (r.requestedClipCount ?? 3) - v.approved.length);
        const pattern = clipPattern(await pastClips(d.at, r.channel, id).catch(() => []));
        for (const c of [...v.approve].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 10)) {
          if (approved >= room) { held++; await log(d.db, 'auto_clipHeld', id, c.name, [{ field: 'clip', from: c.id, to: `not needed: ${r.requestedClipCount ?? 3} clips per video are approved` }]); continue; }
          const fresh = await reviewClipEngine(rd, c.id, 'refresh');
          if (fresh.status === 503) { retry++; continue; } // OpusClip busy or still rendering: next tick tries again
          if (fresh.status !== 200) { held++; await log(d.db, 'auto_clipHeld', id, c.name, [{ field: 'clip', from: c.id, to: fresh.error ?? 'refresh refused' }]); continue; }
          const now = await d.at.get(CLIPS, c.id, [JF.clipTranscript, KL.caption, KL.hook]);
          const wrong = captionSpelling([JF.clipTranscript, KL.caption, KL.hook].map((f) => s(now?.fields[f])).join('\n'));
          if (wrong.length) { held++; await log(d.db, 'auto_clipHeld', id, c.name, [{ field: 'clip', from: c.id, to: `spelling: ${wrong.join(', ')}` }]); continue; }
          const misfit = patternMisfit({ transcript: s(now?.fields[JF.clipTranscript]), caption: s(now?.fields[KL.caption]) }, pattern);
          if (misfit) { held++; await log(d.db, 'auto_clipHeld', id, c.name, [{ field: 'clip', from: c.id, to: `not like the clips posted before: ${misfit}` }]); continue; }
          const ok = await reviewClipEngine(rd, c.id, 'approve', fresh.finalClipId);
          if (ok.status === 200) { approved++; await log(d.db, 'auto_clip_approve', id, c.name, [{ field: 'Clip Status', from: 'Needs Review', to: 'Approved' }, { field: 'clip', from: c.id, to: fresh.finalClipId }]); }
          else { held++; await log(d.db, 'auto_clipHeld', id, c.name, [{ field: 'clip', from: c.id, to: ok.error ?? 'approve refused' }]); }
        }
        // A pass that only found clips still rendering is not a try (they get approved once OpusClip is done).
        if (approved || held || !retry) await log(d.db, 'auto_clipApproveTry', id, r.title, [{ field: 'try', from: tries, to: tries + 1 }, { field: 'batch', from: '', to: r.shortProjectId }]);
        _resetContentCache();
        if (retry) return `approved ${approved} clip${approved === 1 ? '' : 's'}; ${retry} still rendering in OpusClip`;
        if (v.approve.length > 10) return `approved ${approved} clips; more next time`;
      }
    }
    // 2. The posts (the same job as "Generate posts", once): approved clips are needed.
    const approvedNow = (await d.at.list(CLIPS, `OR(${r.clipIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, CLIP_READ, 100)).map(clipOf).filter((c) => c.parents.includes(id) && c.status === 'Approved');
    if (!approvedNow.length) {
      if (!await ranOnce(d.db, id, 'auto_noClips')) await log(d.db, 'auto_noClips', id, r.title, [{ field: 'Posts', from: '', to: 'no clip passed every check; nothing to post' }]);
      return 'no clip passed every check';
    }
    const fields: Record<string, unknown> = {};
    const changes: Change[] = [];
    if (!r.channels.length) { fields[XF.distributionChannels] = [...DEFAULT_POST_CHANNELS]; changes.push({ field: 'Distribution Channels', from: '', to: DEFAULT_POST_CHANNELS.join(', ') }); }
    // As "Generate posts" does: no transcript → the script is copied in (logged).
    if (!r.transcript && r.script) { fields[CF.transcript] = r.script; changes.push({ field: 'YouTube Transcript', from: '', to: '(the script)' }); }
    // No transcript and no script (Raw videos): use the video's own words from all its OpusClip clips, in order. Real words only.
    if (!r.transcript && !r.script) {
      const words = (await d.at.list(CLIPS, `OR(${r.clipIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, [JF.clipTranscript, KL.parent], 100))
        .filter((x) => (Array.isArray(x.fields[KL.parent]) ? (x.fields[KL.parent] as unknown[]).map(String) : []).includes(id))
        .map((x) => s(x.fields[JF.clipTranscript]).trim()).filter(Boolean);
      if (!words.length) {
        if (!await ranOnce(d.db, id, 'auto_postsWait')) await log(d.db, 'auto_postsWait', id, r.title, [{ field: 'Posts', from: '', to: 'waiting: the video has no transcript, no script and no clip transcripts' }]);
        return 'no transcript';
      }
      fields[CF.transcript] = `[From the video's clips]\n\n${[...new Set(words)].join('\n\n')}`.slice(0, 90000);
      changes.push({ field: 'YouTube Transcript', from: '', to: `(the words of ${words.length} clips)` });
    }
    if (changes.length) await d.at.update(CONTENT, id, fields);
    const started = await startContentJob(d.db, 'content.distribution', id, {}, AUTOPILOT);
    await log(d.db, 'auto_posts', id, r.title, [...changes, { field: 'engine content.distribution', from: '', to: started }]);
    _resetContentCache();
    return 'posts started';
  }
  if (!await postsStarted(d.db, id)) return 'the posts were made by hand';
  // 3. The posts' times, once they are written.
  if (!r.distributionIds.length) return 'waiting for the posts';
  if (!r.publishDate && !r.youtubeUrl) return 'waiting for a publish date';
  const drafts = (await d.at.list(DISTRIBUTION, `OR(${r.distributionIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, DRAFT_READ, 100)).map(draftOf).filter((x) => x.parents.includes(id));
  if (!await ranOnce(d.db, id, 'auto_schedule')) {
    const channel = ((CHANNELS as readonly string[]).includes(r.channel) ? r.channel : 'Alex Woung') as Channel;
    const clipsPerWeek = ccSettingsOf(await d.at.list(SETTINGS, 'TRUE()', [SF_CC.channel, SF_CC.clipsPerWeek], 20)).settings[channel].clipsPerWeek;
    const busy = await d.at.list(DISTRIBUTION, `AND(OR({Publishing Status}='Scheduled',{Publishing Status}='Publishing',{Publishing Status}='Published'),IS_AFTER({Scheduled At},DATEADD(NOW(),-1,'days')))`, [DF.platform, DF.channel, DF.scheduledAt], 1000);
    const taken = new Map<string, Set<string>>();
    for (const b of busy) {
      const t = Date.parse(s(b.fields[DF.scheduledAt]));
      if (!Number.isFinite(t)) continue;
      const platform = s(b.fields[DF.platform]);
      const k = /^(X|LinkedIn)$/.test(platform) ? platform : `${platform}|${s(b.fields[DF.channel])}`;
      (taken.get(k) ?? taken.set(k, new Set()).get(k)!).add(new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
    }
    const plan = planPostTimes(drafts, { publishDate: r.publishDate, today, clipsPerWeek, channel, taken });
    let out = 0, held = 0;
    for (const step of plan) {
      const x = drafts.find((y) => y.id === step.id)!;
      const name = `${x.platform} ${x.outputType}: ${x.title}`.slice(0, 200);
      if (step.kind !== 'opus' && step.kind !== 'mac') continue;
      const wrong = captionSpelling(`${x.title}\n${x.body}`);
      if (wrong.length) {
        held++;
        await d.at.update(DISTRIBUTION, x.id, { [DF.lastError]: `Sienna's autopilot held this post: spelling ${wrong.join(', ')}. Fix it, then approve it.` });
        await log(d.db, 'auto_postHeld', id, name, [{ field: 'draft', from: x.id, to: `spelling: ${wrong.join(', ')}` }]);
        continue;
      }
      if (step.kind === 'opus') {
        await d.at.update(DISTRIBUTION, x.id, { [DF.approval]: 'Approved', [DF.scheduledAt]: step.iso, [DF.lastError]: '' });
        await log(d.db, 'auto_post_schedule', id, name, [{ field: 'Approval Status', from: x.approval, to: 'Approved' }, { field: 'Scheduled At', from: x.scheduledAt, to: step.iso }]);
      } else {
        await d.at.update(DISTRIBUTION, x.id, { [DF.approval]: 'Approved', [DF.publishing]: 'Scheduled', [DF.scheduledAt]: step.iso, [DF.externalId]: MAC_QUEUED, [DF.lastError]: '' });
        await log(d.db, 'auto_post_schedule', id, name, [{ field: 'Approval Status', from: x.approval, to: 'Approved' }, { field: 'Publishing Status', from: x.publishing, to: 'Scheduled' },
          { field: 'Scheduled At', from: x.scheduledAt, to: step.iso }, { field: 'External Post ID', from: '', to: MAC_QUEUED }]);
      }
      out++;
    }
    await log(d.db, 'auto_schedule', id, r.title, [{ field: 'Posts', from: '', to: `${out} scheduled, ${held} held` }]);
    _resetContentCache();
    return `${out} posts scheduled${held ? `, ${held} held` : ''}`;
  }
  // 3b. Story sequences (Alex 2026-12-10: the stories are part of the same process every time). Main videos only; once.
  // Before, only HQ's "Approve & post everywhere" made them, so the autopilot's videos got none.
  // A failed try (no transcript yet, writer down) is retried next tick, at most MAX_STORY_TRIES, and never blocks Reddit.
  if (r.channel === 'Alex Woung' && typeof (d.at as any).create === 'function' && !await ranOnce(d.db, id, 'auto_stories')
    && await count(d.db, id, 'auto_storiesTry') < MAX_STORY_TRIES) {
    const { makeStories } = await import('./contentStories.js');
    const engine = contentEngineOn(d.cfg) ? { start: (kind: any, vid: string, input?: Record<string, unknown>) => startContentJob(d.db, kind, vid, input ?? {}, AUTOPILOT), active: (vid: string) => contentJobActive(d.db, vid) } : undefined;
    const st = await makeStories({ at: d.at as any, db: d.db, cfg: d.cfg, fetchImpl: d.fetchImpl, by: AUTOPILOT, engine }, id, { auto: true })
      .catch((e) => ({ status: 500, error: String((e as Error).message ?? e) } as { status: number; error?: string; message?: string }));
    const done = st.status === 200 || /already has story sequences/i.test(st.error ?? '');
    await log(d.db, done ? 'auto_stories' : 'auto_storiesTry', id, r.title, [{ field: 'Story sequences', from: '', to: st.status === 200 ? (st.message ?? 'made') : `not made: ${st.error ?? st.status}` }]);
    _resetContentCache();
    if (st.status === 200) return 'story sequences started';
  }
  // 4. Reddit: approved only once the video is live (the day after the publish date), so GPT's poster never posts it early.
  if (!await ranOnce(d.db, id, 'auto_reddit') && (r.publishDate ? today > r.publishDate : !!r.youtubeUrl)) {
    let n = 0;
    for (const x of drafts.filter((y) => PLATFORM_GROUP(y.platform, y.outputType) === 'Reddit' && y.approval === 'Needs Review' && !y.postUrl && !/^(Scheduled|Publishing|Published)$/.test(y.publishing))) {
      const wrong = captionSpelling(`${x.title}\n${x.body}`);
      if (wrong.length) { await log(d.db, 'auto_postHeld', id, `Reddit: ${x.title}`, [{ field: 'draft', from: x.id, to: `spelling: ${wrong.join(', ')}` }]); continue; }
      await d.at.update(DISTRIBUTION, x.id, { [DF.approval]: 'Approved' });
      n++;
    }
    await log(d.db, 'auto_reddit', id, r.title, [{ field: 'Reddit', from: '', to: `${n} approved` }]);
    _resetContentCache();
    return `${n} Reddit post${n === 1 ? '' : 's'} approved`;
  }
  return 'done';
}

/** The autopilot moves a video's clips when it started them, or (a re-clip by hand) when the video's publish date is today or later. Pure. */
export function autopilotOwnsClips(startedByAutopilot: boolean, publishDate: string, today: string): boolean {
  return startedByAutopilot || (/^\d{4}-\d{2}-\d{2}$/.test(publishDate) && publishDate >= today);
}

// ---------- the 15-minute tick ----------
/**
 * Every 15 minutes (scheduler.ts): (a) videos with a Frame.io Raw folder, no finished video and a publish date from
 * today on get a Frame.io sync (at most 10; the sync job starts the edit when it finds the recording) — or the edit
 * directly when the recording was already found; (b) videos whose clips the autopilot started move one step (C).
 */
export async function autopilotTick(db: Db, cfg: Config, now = Date.now()): Promise<{ synced: number; edits: number; videos: number }> {
  const out = { synced: 0, edits: 0, videos: 0 };
  if (!autopilotOn(cfg)) return out;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey!, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const today = nyToday(now);
  // (a) Videos waiting for a recording (Alex 2026-12-09: found "as soon as" it is uploaded): one sync per video per scan.
  const rows = (await at.list(CONTENT, `AND({Frame.io Final Asset URL}='',{YouTube URL}='',{Content Automation Action}='',{Automation Error}='',OR({Publish Date}='',NOT(IS_BEFORE({Publish Date},TODAY()))))`, READ, 200).catch(() => [])).map(recOf);
  // The recording was already found (synced by hand before): start the edit now (same guards).
  for (const r of rows) if (!editStartRefusal(r, { today, already: false }) && (await autoStartEdit({ at, db, cfg, now }, r.id).catch(() => '')) === 'started') out.edits++;
  const waiting = rows.filter((r) => syncCandidate(r, today));
  for (const r of syncPick(waiting, 10, Math.floor(now / (15 * 60_000)))) {
    if (await contentJobActive(db, r.id)) continue;
    if ((await startContentJob(db, 'content.frame_sync', r.id, {}, AUTOPILOT)) === 'queued') out.synced++;
  }
  const ready = await at.list(CONTENT, `AND({OpusClip Short Job State}='Clips Ready',{Content Clips}!='')`, [XF.shortJobState, XF.publishDate], 100).catch(() => []);
  for (const row of ready) {
    if (!autopilotOwnsClips(await ranOnce(db, row.id, 'auto_shortClips'), String(row.fields[XF.publishDate] ?? '').slice(0, 10), today)) continue;
    out.videos++;
    await autopilotClipsAndPosts({ at, db, cfg, now }, row.id).catch(() => '');
  }
  return out;
}

// ---------- E. what the video page says ----------
export interface AutopilotState {
  on: boolean; finalAsset: boolean; recordingFound: boolean; editing: boolean; videoApproved: boolean; thumbApproved: boolean; clipsStarted: boolean; clipsByHand: boolean;
  shortState: string; waitingQa: number; postsStarted: boolean; postsReady: boolean; scheduled: boolean; redditDone: boolean; publishDate: string; youtubeUrl: boolean;
}
/** The next thing, in plain words. Pure. */
export function autopilotNext(x: AutopilotState): string {
  if (!x.on) return 'Sienna\'s autopilot is off (CONTENT_AUTOPILOT=off): use the buttons.';
  if (!x.finalAsset) {
    if (x.editing) return 'Sienna is editing the full video. Next, you approve the edit and the thumbnail here.';
    if (x.recordingFound) return 'The recording is in Frame.io: Sienna starts the full edit on her next check (every 15 minutes).';
    return 'Upload the recording to the Frame.io Raw folder. Sienna checks every 15 minutes and starts the full edit herself.';
  }
  if (!x.videoApproved || !x.thumbApproved) {
    const left = [!x.videoApproved && 'the full video', !x.thumbApproved && 'the thumbnail'].filter(Boolean).join(' and ');
    return `Your turn: approve ${left}. Then Sienna schedules the upload, makes the short clips, approves the good ones and schedules their posts.`;
  }
  if (!x.clipsStarted) return x.clipsByHand ? 'The short clips were started by hand, so the clips and posts stay with you.' : 'Sienna starts the short clips next.';
  if (!/clips ready/i.test(x.shortState) && !x.postsStarted) return 'OpusClip is making the short clips. When they arrive Sienna checks each one.';
  if (x.waitingQa) return `Sienna is checking ${x.waitingQa} clip${x.waitingQa === 1 ? '' : 's'} (17-point check). She approves the ones that pass, then writes the posts.`;
  if (!x.postsStarted) return 'Sienna approves the clips that passed her check, then writes the posts.';
  if (!x.postsReady) return 'Sienna is writing the posts. She schedules them when they are ready.';
  if (!x.scheduled) return x.publishDate || x.youtubeUrl ? 'Sienna schedules the posts on her next check.' : 'Set a publish date: the posts are scheduled after it.';
  if (!x.redditDone) return 'Posts are scheduled. The Reddit post is approved the day after the video goes live.';
  return 'Done: the clips that passed are approved and every post is scheduled.';
}
const DONE_TEXT: Record<string, (title: string, to: string) => string> = {
  auto_route: () => 'Set the editing route to OpusClip.',
  auto_editFull: () => 'Started the full edit in AI Producer.',
  auto_youtubeUpload: (_t, to) => `Scheduled the YouTube upload (${to}).`,
  auto_shortClips: () => 'Started the short clips in OpusClip.',
  auto_clip_approve: (t) => `Approved clip "${t}".`,
  auto_clipHeld: (t, to) => `Did not approve clip "${t}": ${to}.`,
  auto_noClips: () => 'No clip passed every check, so no posts were made.',
  auto_posts: (_t, to) => (to.startsWith('not started') ? `Posts ${to}.` : 'Started writing the posts.'),
  auto_post_schedule: (t, to) => `Scheduled ${t} for ${new Date(to).toLocaleString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET.`,
  auto_postHeld: (t, to) => `Held ${t}: ${to}.`,
  auto_schedule: (_t, to) => `Posts: ${to}.`,
  auto_reddit: (_t, to) => `Reddit: ${to}.`,
  auto_stories: (_t, to) => `Story sequences: ${to}.`,
  auto_postsWait: (_t, to) => `Posts: ${to}.`,
  auto_storiesTry: (_t, to) => `Story sequences: ${to}.`,
};
/** The autopilot box on the video page: what Sienna did (from the log) and what she does next. */
export async function autopilotView(at: Pick<HqAirtable, 'get' | 'list'>, db: Db, cfg: Pick<Config, 'contentEngine' | 'airtableApiKey'> & { contentAutopilot?: boolean }, id: string) {
  const on = autopilotOn(cfg);
  const raw = await at.get(CONTENT, id, READ);
  if (!raw) return null;
  const r = recOf(raw);
  const q = await db.query(`SELECT action, title, changes, created_at FROM hq_content_log WHERE record_id = $1 AND (actor = $2 OR actor = 'Sienna (after your approvals)') AND action LIKE 'auto\\_%' AND action NOT IN ('auto_clipApproveTry') ORDER BY id DESC LIMIT 30`, [id, AUTOPILOT]);
  const rows = q.rows ?? [];
  const has = (a: string) => rows.some((x: any) => x.action === a);
  const done = rows.map((x: any) => {
    const ch = (Array.isArray(x.changes) ? x.changes : JSON.parse(String(x.changes ?? '[]'))) as Change[];
    const to = String((x.action === 'auto_post_schedule' ? ch.find((c) => c.field === 'Scheduled At')?.to : ch[ch.length - 1]?.to) ?? '');
    const text = DONE_TEXT[x.action]?.(String(x.title ?? ''), to);
    return text ? { at: new Date(x.created_at).toISOString(), text } : null;
  }).filter((x): x is { at: string; text: string } => !!x);
  let waitingQa = 0;
  if (/clips ready/i.test(r.shortState) && r.clipIds.length && has('auto_shortClips') && !has('auto_posts')) {
    waitingQa = (await at.list(CLIPS, `OR(${r.clipIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, CLIP_READ, 100).catch(() => [] as AirtableRecord[]))
      .map(clipOf).filter((c) => c.parents.includes(id) && !/^(Approved|Rejected)$/.test(c.status) && !/^Sienna QA:/i.test(c.notes)).length;
  }
  const vOk = await videoApproved(db, id, r.finalId), tOk = /approved|complete/i.test(r.thumbStatus);
  const next = autopilotNext({
    on, finalAsset: !!r.finalAsset, recordingFound: recordingSynced(r.message), editing: longFormSubmitted(r.message), videoApproved: vOk,
    thumbApproved: tOk, clipsStarted: has('auto_shortClips'), clipsByHand: shortJob(r).submitted && !has('auto_shortClips'), shortState: r.shortState,
    waitingQa, postsStarted: has('auto_posts'), postsReady: /drafts ready/i.test(r.distributionStatus) || r.distributionIds.length > 0, scheduled: has('auto_schedule'), redditDone: has('auto_reddit'),
    publishDate: r.publishDate, youtubeUrl: !!r.youtubeUrl,
  });
  // Alex 2026-12-09 ("should I not be at the top?"): what Alex has to approve now, for the page's Next step box.
  const you = { video: on && !!r.finalAsset && !vOk && !r.youtubeUrl, thumbnail: on && !!r.finalAsset && !tOk && !!r.thumbUrl && !r.youtubeUrl };
  return { on, next, you, done: done.slice(0, 12) };
}
