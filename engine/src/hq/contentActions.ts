// HQ Content, round 5 (Alex, 2026-11-28): "I don't want what's in Airtable to stay in Airtable. I want
// to build the content center inside Dulcy HQ." Every button the Airtable Content Center offers on a
// video is an HQ button here, and each one does exactly what the Content Center's button does
// (airtable/custom-elements/content-center/source.tsx):
//   - a Content Automation Action value (runAction → table.updateRecordAsync({action: {name}})): the
//     Airtable automation "Content OS Action Script" hands it to n8n (Frame.io Sync, OpusClip Submit and
//     Refresh, Generate Distribution Pack). HQ writes the same value through the Airtable API.
//   - an n8n webhook with the same JSON body (Generate Script, Generate Thumbnail, Revise Thumbnail,
//     Prepare YouTube Details, the distribution-pack retry, the Newsletter / Framer approvals, scheduling).
//   - a plain field write (Editing Route, Thumbnail Status "Approved", YouTube URL, the repurposing brief,
//     a draft's Approval Status, Scheduled At, Published URL).
// The same guards: one automation at a time (an action already in the field refuses every runAction
// button), the short-clips job identity check, no thumbnail change once the video is on YouTube.
// Distribution: each platform's generated post, Approve per platform, and where / when it was posted
// with its views, likes and comments (Postgres hq_content_posts; Airtable has no stats fields).
// Draft-only (RULES, Sienna): Approve in HQ writes only Approval Status. It never schedules. Scheduling
// is its own button, for an approved Instagram / YouTube Shorts post with a time Alex picks, and runs the
// Content Center's own scheduling flow ([Content OS] Schedule Approved Social Posts via OpusClip). HQ
// never posts. Every write is logged in hq_content_log. Owner only (the route answers 403 to members).
// The webhook URLs are secret (n8n webhooks without auth): CONTENT_HOOK_<NAME> on the server, or read
// once from n8n's API (N8N_API_KEY). Tests pass a fake fetch; nothing is called from tests.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { CF, CONTENT, SCRIPT_NOTE_LABEL, SETTINGS } from '../agents/sienna.js';
import { n8nClient } from '../agents/rileyN8n.js';
import { nyWallToUtc } from './urgentCalls.js';
import { CHANNELS, CLIPS, KL, SF_CC, XF, _resetContentCache, ccSettingsOf, ideaNeedsApproval, youtubeId, type Channel } from './content.js';

export const DISTRIBUTION = 'tblDWJrmIcBJDykIP';
/** Content Distribution field IDs (the Content Center's DISTRIBUTION_FIELD_IDS + airtable/SCHEMA.md). */
export const DF = {
  parent: 'fldUdKNjcqwvqBzxY', clip: 'fldriLaqCUX3haL1f', platform: 'fldewqlnxtWis5Q5w', outputType: 'fld6lY8PlmVQNZpQS', title: 'fldT93ZRdvNr3rs5H',
  body: 'fldH9ERJJHO2OkMA7', media: 'fldtRc7ET8RnG3N63', approval: 'fld0WhqvYvMkFukhh', publishing: 'fld6epkJRCbu0QAaz', scheduledAt: 'fldMNlwmFKOLBcCUl',
  postUrl: 'fldFZjCNtv9VmPTnI', lastError: 'fldPwxzKoOJL56iv7', channel: 'fld8uc1h8BYjHHjjg', externalId: 'fldZr1Ypb9I9Ik6vg',
  /** Subreddit (2026-12-06): where GPT's daily Reddit poster posts; HQ shows the same one. */
  subreddit: 'fldvRBExnX58Gi5Kk',
} as const;
/** Content Channels fields only the actions read (beyond content.ts XF). */
/** Thumbnail revision claim fields (same as contentThumb.ts TF). */
const REVISE = { previous: 'fldlQMtp6d4MuiiAn', text: 'fldWZV5X4F5d09bP1', id: 'fld5R18BancvpeqKR' } as const;
export const AF = { requestedClipCount: 'fldFyh2QYx2W9NXnM', minimumClipScore: 'fldmKqA7cCbgPUiti', youtubeChapters: 'fld7hWhOY2lNk0AfR' } as const;
/** The Content Center's DISTRIBUTION_CHANNELS. Resource stays off (RESOURCE_AUTOMATION_ENABLED = false: no paid Gamma API yet). */
export const DISTRIBUTION_CHANNELS = ['Instagram', 'YouTube Shorts', 'Reddit', 'X / Twitter', 'LinkedIn', 'Blog', 'Newsletter'] as const;

// ---------- the n8n webhooks the Content Center calls ----------
export type HookKey = 'script' | 'thumbnail' | 'thumbnailRevise' | 'youtube' | 'distribution' | 'schedule' | 'newsletter' | 'framer' | 'clipReview' | 'story';
/** Which n8n workflow and webhook node each Content Center fetch() goes to (automations/n8n-live-2026-11-17/INDEX.md). */
export const HOOKS: Record<HookKey, { env: string; workflow: string; node: string; name: string }> = {
  // Two identical copies of this workflow exist (M6KIF3… and _kaI9…); which one the Content Center calls is UNKNOWN. Both do the same job.
  script: { env: 'SCRIPT', workflow: 'M6KIF3eRsCf3hQTIK3cNI', node: 'Script Webhook', name: '[Content OS] Generate Teleprompter Script' },
  thumbnail: { env: 'THUMBNAIL', workflow: '_gspysiMZKsqCp_-y6c4U', node: 'Thumbnail Webhook', name: '[Content OS] Generate Thumbnail' },
  thumbnailRevise: { env: 'THUMBNAIL_REVISE', workflow: 'j81dfHMkgsyfKFmbwK3PV', node: 'Thumbnail Webhook', name: '[Content OS] Revise Thumbnail' },
  youtube: { env: 'YOUTUBE', workflow: '4lHpW8_Nw-JfSDwK43iwy', node: 'YouTube Details Webhook', name: '[Content OS] Prepare YouTube Details' },
  distribution: { env: 'DISTRIBUTION', workflow: 'yrm5yHj5EJSuQVGVjwUEE', node: 'Distribution Webhook', name: '[Content OS] Generate Distribution Pack' },
  schedule: { env: 'SCHEDULE', workflow: 'oN0UJDUMKr12HMSe3i9lj', node: 'Webhook', name: '[Content OS] Schedule Approved Social Posts' },
  newsletter: { env: 'NEWSLETTER', workflow: 'oBtBDGl7uZ6FR2yUM9qWL', node: 'Newsletter Webhook', name: '[Content OS] Prepare Newsletter Preview' },
  framer: { env: 'FRAMER', workflow: 'mjM9mwPtY8vumhGioR8cQ', node: 'Framer Draft Webhook', name: '[Content OS] Publish Framer Blog Draft' },
  // Final-clip review (contentReview.ts): the Content Center's "Refresh current preview" / "Approve reviewed copy" / "Reject copy".
  clipReview: { env: 'CLIP_REVIEW', workflow: '1IWw0WOC8gwgWvnVZbeKf', node: 'Current Review Wake', name: '[Content OS] Current Clip Review and Preview' },
  // Instagram Story sequences (2026-12-06, contentStories.ts): body {sequenceId, recordId}; writes the frames, marks the sequence Needs Review.
  story: { env: 'STORY', workflow: '2O5ubIH_WhisiQcrqBZlo', node: 'Story Sequence Webhook', name: '[Content OS] Generate Instagram Story Sequence' },
};
export type HookCfg = Pick<Config, 'contentHooks' | 'contentWebhookBase' | 'n8nApiKey' | 'n8nBaseUrl'> & Partial<Pick<Config, 'typefullyApiKey' | 'typefullySocialSetId' | 'closeApiKey' | 'framerRelayUrl' | 'framerRelayAuth' | 'contentAutopilot'>>;
const hookCache = new Map<HookKey, string>();
export function _resetHookCache() { hookCache.clear(); }
const fail = (status: number, error: string) => Object.assign(new Error(error), { status });

/** The webhook URL: CONTENT_HOOK_<NAME>, else the path of the workflow's webhook node read from n8n (cached). */
export async function hookUrl(cfg: HookCfg, key: HookKey, fetchImpl: typeof fetch = fetch): Promise<string> {
  const h = HOOKS[key];
  const set = cfg.contentHooks?.[h.env];
  if (set) return set;
  const hit = hookCache.get(key);
  if (hit) return hit;
  if (!cfg.n8nApiKey) throw fail(503, `The n8n webhook for ${h.name} is not set on this server (CONTENT_HOOK_${h.env}). Nothing was sent.`);
  const wf = await n8nClient(cfg.n8nBaseUrl, cfg.n8nApiKey, fetchImpl).get(h.workflow);
  const node = (wf?.nodes ?? []).find((n: any) => n?.type === 'n8n-nodes-base.webhook' && n?.name === h.node);
  const path = String(node?.parameters?.path ?? '');
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_/-]{0,200}$/.test(path)) throw fail(503, `Could not find the webhook of ${h.name} in n8n. Nothing was sent.`);
  const url = `${cfg.contentWebhookBase}/webhook/${path}`;
  hookCache.set(key, url);
  return url;
}
/** POST the Content Center's JSON body to the webhook. Returns the status and the JSON answer (null when none). */
export async function callHook(cfg: HookCfg, key: HookKey, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<{ status: number; ok: boolean; data: any }> {
  const url = await hookUrl(cfg, key, fetchImpl);
  let r: Response;
  try { r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) }); }
  catch { throw fail(503, `n8n did not answer (${HOOKS[key].name}). It may or may not have started: check before trying again.`); }
  const text = await r.text().catch(() => '');
  let data: any = null; try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, ok: r.ok, data };
}

// ---------- the record, read fresh for every action ----------
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
const names = (v: unknown): string[] => (Array.isArray(v) ? v.map(s).filter(Boolean) : []);
export const READ = [CF.title, CF.channel, CF.script, CF.scriptSkipped, CF.stage, CF.ideaDecision, CF.ytTitle, CF.description, CF.transcript, XF.rawFolderUrl, XF.finalFolderUrl, XF.finalAssetUrl, XF.finalAssetId, XF.publishingStatus, XF.youtubePublishedAt, XF.publishDate,
  XF.message, XF.action, XF.editingRoute, XF.thumbnailStatus, XF.finalThumbnailUrl, XF.youtubeUrl, XF.youtubeDescription, XF.shortProjectId, XF.shortSourceAssetId, XF.shortJobState,
  XF.clips, XF.distributionChannels, XF.distributionRecords, XF.distributionStatus, XF.youtubeUpload, AF.requestedClipCount, AF.minimumClipScore, AF.youtubeChapters];

export interface Rec {
  id: string; title: string; channel: string; script: string; scriptSkipped: boolean; stage: string; decision: string; ytTitle: string; description: string; transcript: string;
  rawFolder: string; finalFolder: string; finalAsset: string; finalId: string; message: string; action: string; route: string; thumbStatus: string; thumbUrl: string;
  youtubeUrl: string; ytDescription: string; chapters: string; shortProjectId: string; shortSourceId: string; shortState: string; clipIds: string[];
  channels: string[]; distributionIds: string[]; distributionStatus: string; requestedClipCount: number | null; minimumClipScore: number | null;
  publishing: string; publishedAt: string; publishDate: string; youtubeUpload: string;
}
export function recOf(r: AirtableRecord): Rec {
  const f = r.fields;
  const n = (x: unknown) => { const v = Number(s(x)); return s(x) !== '' && Number.isFinite(v) ? v : null; };
  return {
    id: r.id, title: s(f[CF.title]) || 'Untitled', channel: s(f[CF.channel]), script: s(f[CF.script]), scriptSkipped: f[CF.scriptSkipped] === true, stage: s(f[CF.stage]), decision: s(f[CF.ideaDecision]),
    ytTitle: s(f[CF.ytTitle]), description: s(f[CF.description]), transcript: s(f[CF.transcript]),
    rawFolder: s(f[XF.rawFolderUrl]), finalFolder: s(f[XF.finalFolderUrl]), finalAsset: s(f[XF.finalAssetUrl]), finalId: s(f[XF.finalAssetId]), message: s(f[XF.message]),
    action: s(f[XF.action]), route: s(f[XF.editingRoute]) || 'OpusClip', thumbStatus: s(f[XF.thumbnailStatus]), thumbUrl: s(f[XF.finalThumbnailUrl]), youtubeUrl: s(f[XF.youtubeUrl]),
    ytDescription: s(f[XF.youtubeDescription]), chapters: s(f[AF.youtubeChapters]), shortProjectId: s(f[XF.shortProjectId]), shortSourceId: s(f[XF.shortSourceAssetId]),
    shortState: s(f[XF.shortJobState]), clipIds: ids(f[XF.clips]), channels: names(f[XF.distributionChannels]), distributionIds: ids(f[XF.distributionRecords]),
    distributionStatus: s(f[XF.distributionStatus]), requestedClipCount: n(f[AF.requestedClipCount]), minimumClipScore: n(f[AF.minimumClipScore]),
    publishing: s(f[XF.publishingStatus]), publishedAt: s(f[XF.youtubePublishedAt]), publishDate: s(f[XF.publishDate]).slice(0, 10), youtubeUpload: s(f[XF.youtubeUpload]),
  };
}
/** The Content Center's shortClipJob (all three fields are in this base, so "available" is always true here). Pure. */
export function shortJob(r: Pick<Rec, 'shortProjectId' | 'shortState' | 'shortSourceId' | 'finalId'>) {
  const submitted = Boolean(r.shortProjectId || r.shortState || r.shortSourceId);
  // Clips only ("Clip this video", 2026-12-07): no finished video, the clips come from the recording.
  const sourceMatches = r.finalId ? r.finalId === r.shortSourceId : Boolean(r.shortSourceId);
  return { submitted, sourceMatches, projectId: r.shortProjectId, blocked: submitted && (!sourceMatches || !r.shortProjectId || /submitting|error|failed|uncertain/i.test(r.shortState)) };
}
// Once the long-form edit is sent, n8n overwrites the message ("Long-form edit project created…"): the recording
// was found before that, so it counts as synced (2026-12-07 end-to-end test: the page fell back to "Sync Frame.io").
export const recordingSynced = (message: string) => /recorded footage found|recording found|raw video found/i.test(message) || longFormSubmitted(message);
// "editing pass submitted" (2026-12-06 bug check): n8n writes it before the OpusClip Project ID, so a second
// "Edit full video" in that gap used to make a second paid OpusClip project.
/** What "Edit full video" writes on the video (matches longFormSubmitted, so a second press is refused). */
export const AIP_MESSAGE = 'Long-form edit submitted to AI Producer: Sienna is editing the full video, then uploads it to the Frame.io Final folder and syncs.';
export const longFormSubmitted = (message: string) => /long-form edit project (?:created|submitted)|long-form edit (?:submitted|processing)|editing pass submitted|submitted to opusclip/i.test(message);

/**
 * Stuck automations (2026-12-06 bug check): an n8n flow that fails after "Generating" never sets Failed, so HQ waited
 * forever. After STUCK_MINUTES since HQ last started it, the same button may be pressed again.
 */
export const STUCK_MINUTES = 15;
export async function minutesSince(db: Db, recordId: string, actions: string[], now = Date.now()): Promise<number> {
  const q = await db.query(`SELECT max(created_at) AS at FROM hq_content_log WHERE record_id=$1 AND action = ANY($2)`, [recordId, actions]);
  const at = q.rows?.[0]?.at ? new Date(q.rows[0].at).getTime() : NaN;
  return Number.isFinite(at) ? (now - at) / 60_000 : Infinity;
}

/**
 * Posting days and times (Alex 2026-12-06: X, LinkedIn, Reddit 3 a week Mon/Wed/Fri; clips 3 a week per channel;
 * "i rather it be like random. not on an exact time"). The next `count` free days on the weekly pattern from
 * `fromYmd` (New York), skipping days in `taken`, each at a random time between 10:00 and 16:00 New York time
 * (today only when there is still room 15 minutes from now). Pure apart from `rand`.
 */
export const WEEK_DAYS: Record<number, number[]> = { 1: [3], 2: [2, 4], 3: [1, 3, 5], 4: [1, 2, 4, 5], 5: [1, 2, 3, 4, 5], 6: [1, 2, 3, 4, 5, 6], 7: [0, 1, 2, 3, 4, 5, 6] };
export function postSlots(fromYmd: string, count: number, taken: ReadonlySet<string>, perWeek = 3, now = Date.now(), rand: () => number = Math.random): { ymd: string; iso: string }[] {
  const days = WEEK_DAYS[Math.max(1, Math.min(7, Math.round(perWeek) || 3))];
  const out: { ymd: string; iso: string }[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromYmd) || count <= 0) return out;
  const used = new Set(taken);
  let t = Date.parse(`${fromYmd}T12:00:00Z`);
  for (let i = 0; i < 400 && out.length < count; i++, t += 86_400_000) {
    const ymd = new Date(t).toISOString().slice(0, 10);
    if (!days.includes(new Date(t).getUTCDay()) || used.has(ymd)) continue;
    const open = nyWallToUtc(ymd, '10:00').getTime(), close = nyWallToUtc(ymd, '16:00').getTime();
    const start = Math.max(open, now + 15 * 60_000);
    if (start >= close) continue;
    const at = start + Math.floor(rand() * (close - start) / 60_000) * 60_000;
    out.push({ ymd, iso: new Date(at).toISOString() });
    used.add(ymd);
  }
  return out;
}
/** Marks an X / LinkedIn post for the Mac poster (agents/mac-social-poster.md): only rows with this External Post ID are posted. */
export const MAC_QUEUED = 'mac:queued';
export const isDavinci = (route: string) => /manual editor|davinci resolve/i.test(route);

// ---------- the Content Center's YouTube template (its fallback when the n8n flow is unavailable), ported as is ----------
export function conciseVideoSummary(title: string, source: string): string {
  const cleaned = source.replace(/\s+/g, ' ').trim();
  if (cleaned) {
    const sentences = cleaned.match(/[^.!?]+[.!?]+/g)?.slice(0, 3).join(' ').trim();
    return (sentences || cleaned).slice(0, 700).trim();
  }
  return `In this video, I break down ${title || 'the topic'} and show you how to apply it. You will learn the practical steps, avoid the common mistakes, and turn the lesson into a repeatable system that creates better results with less guesswork.`;
}
export function buildYouTubeDescription(channel: string, title: string, source: string, chapters: string): string {
  const summary = conciseVideoSummary(title, source);
  const chapterBlock = chapters.trim() ? `\n\n———\n\nChapters:\n${chapters.trim()}` : '';
  if (channel === 'Alex Woung Raw') {
    return `${summary}${chapterBlock}\n\n———\n\nConnect with me:\n\nInstagram: https://www.instagram.com/alexander.woung\nTwitter: https://x.com/alexwoung\nLinkedIn: https://www.linkedin.com/in/alexanderwoung/\nYoutube Main: https://www.youtube.com/@alexwoung`;
  }
  const bridge = `This is one part of building a predictable growth system. See how it fits into the best way to grow an online business as a beginner: https://www.youtube.com/watch?v=PhPoRP3eyMc`;
  return `${bridge}\n\n———\n\nDo you want done-for-you cold email:\nhttps://dulcy.io\n\nJoin Agency Ignition:\nhttps://agencyignition.io/ (7-day free trial)\n\nWant help to hit a $100k/mo (1:1):\nhttps://dealflux.io/\n\n———\n\n${summary}${chapterBlock}\n\n———\n\nConnect with me:\nInstagram: https://www.instagram.com/alexander.woung\nTwitter: https://x.com/alexwoung\nLinkedIn: https://www.linkedin.com/in/alexanderwoung/`;
}

/** The channel's Minimum Clip Score in Content Automation Settings (the Content Center's settings load; no channel = Alex Woung). */
export async function channelMinClipScore(at: Pick<HqAirtable, 'list'>, channel: string): Promise<number> {
  const rows = await at.list(SETTINGS, 'TRUE()', [SF_CC.channel, SF_CC.minimumClipScore], 20);
  const ch: Channel = (CHANNELS as readonly string[]).includes(channel) ? channel as Channel : 'Alex Woung';
  return ccSettingsOf(rows).settings[ch].minimumClipScore;
}

// ---------- the video buttons ----------
export const RUN_KEYS = ['setupFrame', 'syncFrame', 'routeOpus', 'routeDavinci', 'editFull', 'clipRecording', 'script', 'skipScript', 'unskipScript', 'thumbnail', 'thumbnailRevise', 'thumbnailApprove',
  'youtubeDetails', 'youtubeUrl', 'youtubeUpload', 'youtubeUploadCancel', 'shortClips', 'reclip', 'refreshClips', 'posts', 'postsBrief', 'postsRetry', 'askEditor'] as const;
export type RunKey = (typeof RUN_KEYS)[number];
export const YT_VISIBILITY = ['public', 'private', 'unlisted', 'schedule'] as const;
/** Why "Upload to YouTube" can't be queued now ('' = it can). Pure. YouTube's limits: title 100, description 5000. */
export function youtubeUploadCheck(r: Pick<Rec, 'youtubeUrl' | 'youtubeUpload' | 'finalAsset' | 'ytTitle' | 'ytDescription' | 'thumbStatus' | 'channel'>): string {
  if (r.youtubeUrl) return 'It is already on YouTube (a YouTube link is saved).';
  if (/^queued:/i.test(r.youtubeUpload)) return 'It is already queued for your Mac.';
  if (/^uploading/i.test(r.youtubeUpload)) return 'Your Mac is uploading it now.';
  if (/^done:/i.test(r.youtubeUpload)) return 'Your Mac already uploaded it. Check YouTube Studio.';
  if (r.channel !== 'Alex Woung' && r.channel !== 'Alex Woung Raw') return 'Set the channel first (Alex Woung or Alex Woung Raw).';
  if (!/^https:\/\//.test(r.finalAsset)) return 'There is no finished video yet. Press "Sync Frame.io" first.';
  if (!r.ytTitle) return 'There is no YouTube title yet. Press "Prepare YouTube details" first.';
  if (!r.ytDescription) return 'There is no YouTube description yet. Press "Prepare YouTube details" first.';
  if (r.ytTitle.length > 100) return `The YouTube title is ${r.ytTitle.length} characters; YouTube allows 100.`;
  if (r.ytDescription.length > 5000) return `The YouTube description is ${r.ytDescription.length} characters; YouTube allows 5000.`;
  if (/[<>]/.test(r.ytTitle)) return 'The YouTube title has < or >, which YouTube does not allow.';
  if (!/approved|complete/i.test(r.thumbStatus)) return 'Approve the thumbnail first.';
  return '';
}
/**
 * "Approve edit and thumbnail and she does the rest" (Alex 2026-12-09). Once Alex has approved the full video
 * (HQ's Approve, logged as video_approve) and the thumbnail, Sienna queues the YouTube upload herself: scheduled
 * for the video's planned publish date at 1 PM New York (the YouTube time HQ suggests), never "publish now".
 * Pure: the value to write, or why it can't be queued.
 */
export const AUTO_UPLOAD_TIME = '13:00';
export function autoUploadValue(r: Pick<Rec, 'youtubeUrl' | 'youtubeUpload' | 'finalAsset' | 'ytTitle' | 'ytDescription' | 'thumbStatus' | 'channel' | 'publishDate'>, now: number): { value: string; why: string; when: string } {
  const check = youtubeUploadCheck(r);
  if (check) return { value: '', why: check, when: '' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.publishDate)) return { value: '', why: 'the video has no planned publish date. Set it, or press "Upload to YouTube" and pick a time.', when: '' };
  const t = nyWallToUtc(r.publishDate, AUTO_UPLOAD_TIME).getTime();
  if (t < now + 3 * 3_600_000) return { value: '', why: `the planned publish date (${r.publishDate}) is past or less than 3 hours away. Press "Upload to YouTube" and pick a time.`, when: '' };
  if (t > now + 180 * 86_400_000) return { value: '', why: `the planned publish date (${r.publishDate}) is more than 180 days away.`, when: '' };
  const when = new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  return { value: `queued:schedule:${new Date(t).toISOString()}`, why: '', when };
}
/** Alex's latest verdict on the full video in HQ (Approve / Request changes). */
export async function videoApproved(db: Db, id: string, finalId = ''): Promise<boolean> {
  const q = await db.query(`SELECT action, changes FROM hq_content_log WHERE record_id = $1 AND action IN ('video_approve', 'video_changes') ORDER BY id DESC LIMIT 1`, [id]);
  const row = q.rows[0] as { action?: string; changes?: unknown } | undefined;
  if (row?.action !== 'video_approve') return false;
  // Alex 2026-12-09: an approval is for one cut. A new cut (new Final Asset ID) needs a new approval.
  // Approvals saved before this rule carry no cut id and still count.
  const cut = approvedCut(row.changes);
  return !finalId || !cut || cut === finalId;
}
/** The Final Asset ID an approval row was saved with ('' = none). Pure. */
export function approvedCut(changes: unknown): string {
  let list: unknown = changes;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return ''; } }
  if (!Array.isArray(list)) return '';
  const c = list.find((x) => x && typeof x === 'object' && (x as { field?: unknown }).field === 'Final Asset ID') as { to?: unknown } | undefined;
  return c && typeof c.to === 'string' ? c.to : '';
}
/**
 * After an approval, or once the YouTube details are written: when the edit and the thumbnail are both approved,
 * queue the scheduled upload. With the autopilot (`auto`, CONTENT_AUTOPILOT, Alex 2026-12-09: "Yes, fully automatic")
 * the short clips start too, once per video. Returns one sentence for HQ's message ('' = nothing to say). Never throws.
 */
export async function sheDoesTheRest(d: { at: Pick<HqAirtable, 'get' | 'update'> & Partial<Pick<HqAirtable, 'list'>>; db: Db; auto?: ContentEngine }, id: string, now = Date.now()): Promise<string> {
  try {
    const raw = await d.at.get(CONTENT, id, READ);
    if (!raw) return '';
    const r = recOf(raw);
    if (!/approved|complete/i.test(r.thumbStatus)) return '';
    const upload = async (): Promise<string> => {
      if (r.youtubeUrl || r.youtubeUpload) return '';
      if (!(await videoApproved(d.db, id, r.finalId))) return 'Approve the full video too; then Sienna schedules the YouTube upload.';
      if (!r.ytTitle || !r.ytDescription) return 'Sienna schedules the YouTube upload once the title and description are written.';
      const a = autoUploadValue(r, now);
      if (!a.value) return `Sienna could not schedule the YouTube upload: ${a.why}`;
      await d.at.update(CONTENT, id, { [XF.youtubeUpload]: a.value });
      await log(d.db, 'Sienna (after your approvals)', 'auto_youtubeUpload', id, r.title, [{ field: 'YouTube Upload (Mac)', from: '', to: a.value }]);
      _resetContentCache();
      return `Sienna scheduled the YouTube upload: it goes live ${a.when} ET. Your Mac uploads it before then; "Cancel upload" stops it.`;
    };
    const up = await upload();
    let clips = '';
    // Clips start only once BOTH approvals are in (the video and the thumbnail).
    if (d.auto && await videoApproved(d.db, id, r.finalId)) clips = await autoStartClips({ at: d.at, db: d.db, engine: d.auto }, r).catch(() => '');
    return [up, clips].filter(Boolean).join(' ');
  } catch { return ''; }
}

// ---------- the autopilot's clip start (Alex 2026-12-09: "i approve that and it uploads and clips it. and does the posts") ----------
export const AUTOPILOT = 'Sienna (autopilot)';
/** The places every video was posted to so far (Airtable, all 12 videos with posts, Nov 2026): the default when none is chosen. */
export const DEFAULT_POST_CHANNELS = ['Instagram', 'YouTube Shorts', 'Reddit', 'X / Twitter', 'LinkedIn'] as const;
/** Clips per video when the channel's Settings row has no Clips Per Week (CC_DEFAULT_SETTINGS: 3 a week, both channels). */
export const DEFAULT_CLIP_COUNT = 3;
/** The engine, when the autopilot is on for these deps (engine on and CONTENT_AUTOPILOT not off). */
export const autopilotEngine = (d: { engine?: unknown; cfg?: { contentAutopilot?: boolean } }): ContentEngine | undefined =>
  (d.engine && d.cfg?.contentAutopilot !== false ? d.engine as ContentEngine : undefined);
/** Has this step already run for this video (the autopilot does each step once)? */
export async function ranOnce(db: Db, id: string, action: string): Promise<boolean> {
  const q = await db.query(`SELECT 1 FROM hq_content_log WHERE record_id = $1 AND action = $2 LIMIT 1`, [id, action]);
  return (q.rows?.length ?? 0) > 0;
}
/** Why the autopilot can't start the short clips ('' = it can; 'already' = they were started before). Pure. */
export function clipStartRefusal(r: Pick<Rec, 'channel' | 'finalAsset' | 'finalId' | 'shortProjectId' | 'shortState' | 'shortSourceId' | 'clipIds'>): string {
  if (shortJob(r).submitted || r.clipIds.length) return 'already';
  if (!(CHANNELS as readonly string[]).includes(r.channel)) return 'the channel is not set (Alex Woung or Alex Woung Raw)';
  if (!/^https:\/\//.test(r.finalAsset) || !r.finalId) return 'the finished video is not synced from Frame.io yet';
  return '';
}
/**
 * Both approvals are in: the short clips start once, as "Create short clips" does (engine content.opus_submit, short
 * pass). The count and minimum score come from the channel's Settings every time; empty places to post get the usual ones.
 */
export async function autoStartClips(d: { at: Pick<HqAirtable, 'update'> & Partial<Pick<HqAirtable, 'list'>>; db: Db; engine: ContentEngine }, r: Rec): Promise<string> {
  const why = clipStartRefusal(r);
  if (why === 'already' || await ranOnce(d.db, r.id, 'auto_shortClips')) return '';
  if (why) return `Sienna could not start the short clips: ${why}.`;
  const fields: Record<string, unknown> = {};
  const changes: Change[] = [];
  // Alex 2026-12-09: "We look for the same number of clips": the channel's Settings (Clips Per Week, Minimum Clip
  // Score) every time, not what was typed on one video.
  const ch: Channel = (CHANNELS as readonly string[]).includes(r.channel) ? r.channel as Channel : 'Alex Woung';
  const set = ccSettingsOf(d.at.list ? await d.at.list(SETTINGS, 'TRUE()', [SF_CC.channel, SF_CC.clipsPerWeek, SF_CC.minimumClipScore], 20).catch(() => []) : []).settings[ch];
  const want = Math.max(1, Math.min(50, Math.round(set.clipsPerWeek) || DEFAULT_CLIP_COUNT));
  const min = Math.max(0, Math.min(100, Math.round(set.minimumClipScore) || 85));
  if (r.requestedClipCount !== want) { fields[AF.requestedClipCount] = want; changes.push({ field: 'Requested Clip Count', from: r.requestedClipCount ?? '', to: want }); }
  if (r.minimumClipScore !== min) { fields[AF.minimumClipScore] = min; changes.push({ field: 'Minimum Clip Score', from: r.minimumClipScore ?? '', to: min }); }
  if (!r.channels.length) { fields[XF.distributionChannels] = [...DEFAULT_POST_CHANNELS]; changes.push({ field: 'Distribution Channels', from: '', to: DEFAULT_POST_CHANNELS.join(', ') }); }
  if (changes.length) await d.at.update(CONTENT, r.id, fields);
  const started = await d.engine.start('content.opus_submit', r.id, { pass: 'short' });
  await log(d.db, AUTOPILOT, 'auto_shortClips', r.id, r.title, [...changes, { field: 'engine content.opus_submit', from: '', to: started }]);
  _resetContentCache();
  return started === 'queued' ? 'Sienna started the short clips in OpusClip: she checks each clip, then approves and schedules the posts herself.' : '';
}
/** Every clip was rejected (the "Clip it again" condition). Pure. */
export const allRejected = (statuses: string[]) => statuses.length > 0 && statuses.every((x) => /^rejected$/i.test(x.trim()));
export const isRunKey = (x: unknown): x is RunKey => (RUN_KEYS as readonly string[]).includes(String(x));
/** Content Automation Action values (the field's 4 choices). */
const FIELD_ACTION: Partial<Record<RunKey, string>> = { setupFrame: 'Sync Frame.io', syncFrame: 'Sync Frame.io', shortClips: 'Submit to OpusClip', refreshClips: 'Refresh Opus Clips', posts: 'Generate Distribution Pack' };
/** The Content Center's runAction buttons refuse while another automation runs (the action field is set). */
// 'script' is not here (2026-12-04): it is the engine's job now, not a Content Automation Action.
const RUN_ACTION: ReadonlySet<RunKey> = new Set<RunKey>(['setupFrame', 'syncFrame', 'editFull', 'clipRecording', 'shortClips', 'reclip', 'refreshClips', 'posts', 'thumbnail', 'youtubeDetails']);

const ENGINE_LABEL: Record<string, string> = { 'content.frame_sync': 'Sync Frame.io', 'content.opus_submit': 'Sending to OpusClip', 'content.opus_refresh': 'Checking OpusClip for clips',
  'content.thumbnail': 'A thumbnail', 'content.youtube_details': 'Writing the YouTube details', 'content.distribution': 'Making the posts' };
/** startScript: queue Sienna's script writer (engine sienna.prep) for one video now (instant/hq.ts scriptJob). */
/**
 * The Content Center in the engine (Alex 2026-12-07, contentJobs.ts): with CONTENT_ENGINE=on, Sync Frame.io / Edit full video /
 * Create short clips / Check clip status queue engine jobs instead of writing the Content Automation Action field for n8n.
 */
export type ContentKind = 'content.frame_sync' | 'content.opus_submit' | 'content.opus_refresh' | 'content.thumbnail' | 'content.youtube_details' | 'content.distribution' | 'content.schedule' | 'content.story';
export interface ContentEngine { start: (kind: ContentKind, id: string, input?: Record<string, unknown>) => Promise<string>; active: (id: string) => Promise<string | null> }
export interface RunDeps { at: Pick<HqAirtable, 'get' | 'update' | 'list'>; db: Db; cfg: HookCfg; fetchImpl?: typeof fetch; by: string; now?: number; startScript?: (videoId: string, regenerate?: boolean) => Promise<string>; engine?: ContentEngine }
export interface RunResult { status: number; error?: string; message?: string; askSienna?: { title: string; detail: string }; startEditor?: { title: string } }
type Change = { field: string; from: unknown; to: unknown };

async function log(db: Db, by: string, action: string, id: string, title: string, changes: Change[]) {
  await db.query(`INSERT INTO hq_content_log (actor, action, record_id, title, changes) VALUES ($1,$2,$3,$4,$5)`, [by, action, id, title.slice(0, 200), JSON.stringify(changes)]);
}

/**
 * One Content Center button on one video, done the same way the Content Center does it. Fresh read of the
 * record first (never the cache); refuses (409) when the Content Center would not offer the button.
 */
/** Script notes (Alex 2026-12-07): a note Alex gives the script writer lives at the end of the video's Description. */
export const SCRIPT_NOTE_MAX = 4000;
export function withScriptNote(description: string, note: string, now: number): string {
  const day = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const line = `**${SCRIPT_NOTE_LABEL} (${day}):** ${note.trim()}`;
  const base = (description ?? '').trimEnd();
  return base ? `${base}\n\n${line}` : line;
}

export async function runContentAction(d: RunDeps, id: string, key: RunKey, body: Record<string, unknown> = {}): Promise<RunResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a content record id' };
  const raw = await d.at.get(CONTENT, id, READ);
  if (!raw) return { status: 404, error: 'video not found' };
  const r = recOf(raw);
  if (ideaNeedsApproval({ decision: r.decision, stage: r.stage, hasScript: !!r.script, youtubeUrl: r.youtubeUrl })) return { status: 409, error: 'Approve the idea first.' };
  if (RUN_ACTION.has(key) && r.action) return { status: 409, error: `"${r.action}" is still running for this video. Wait for it to finish (Refresh), then try again.` };
  if (RUN_ACTION.has(key) && d.engine) {
    const running = await d.engine.active(id);
    // After Sienna's edit the thumbnail starts first; the YouTube details may run beside it (they write other
    // fields). Without this they were refused and 3 videos got no title or description (2026-12-09).
    const besideThumb = key === 'youtubeDetails' && body.afterEdit === true && running === 'content.thumbnail';
    if (running && !besideThumb) return { status: 409, error: `${ENGINE_LABEL[running] ?? running} is still running for this video. Wait for it to finish (Refresh), then try again.` };
  }
  const job = shortJob(r);
  const clipCount = r.clipIds.length;
  const refuse = (error: string): RunResult => ({ status: 409, error });
  const writeField = async (fields: Record<string, unknown>, changes: Change[], message: string): Promise<RunResult> => {
    await d.at.update(CONTENT, id, fields);
    await log(d.db, d.by, `run_${key}`, id, r.title, changes);
    _resetContentCache();
    return { status: 200, message };
  };
  const n8nField = (action: string, message: string) => writeField({ [XF.action]: action }, [{ field: 'Content Automation Action', from: r.action, to: action }], message);
  // Engine path: the same button queues the engine job (the field stays empty, so n8n's automation never starts too).
  const ENGINE_JOB: Partial<Record<RunKey, { kind: ContentKind; input?: Record<string, unknown> }>> = {
    setupFrame: { kind: 'content.frame_sync' }, syncFrame: { kind: 'content.frame_sync' },
    shortClips: { kind: 'content.opus_submit', input: { pass: 'short' } }, clipRecording: { kind: 'content.opus_submit', input: { pass: 'short', from: 'raw' } }, refreshClips: { kind: 'content.opus_refresh' },
    thumbnail: { kind: 'content.thumbnail', input: { mode: 'new' } }, youtubeDetails: { kind: 'content.youtube_details' }, posts: { kind: 'content.distribution' },
  };
  const field = async (action: string, message: string): Promise<RunResult> => {
    const ej = d.engine ? ENGINE_JOB[key] : undefined;
    if (!d.engine || !ej) return n8nField(action, message);
    const started = await d.engine.start(ej.kind, id, ej.input);
    await log(d.db, d.by, `run_${key}`, id, r.title, [{ field: `engine ${ej.kind}`, from: '', to: started }]);
    _resetContentCache();
    return { status: 200, message: started === 'queued' ? message : 'That is already running for this video. Refresh in a minute.' };
  };
  const stillWorking = async (actions: string[]) => (await minutesSince(d.db, id, actions, d.now ?? Date.now())) < STUCK_MINUTES;
  const hook = async (hk: HookKey, payload: Record<string, unknown>) => {
    const res = await callHook(d.cfg, hk, payload, d.fetchImpl);
    await log(d.db, d.by, `run_${key}`, id, r.title, [{ field: `n8n ${HOOKS[hk].name}`, from: '', to: `HTTP ${res.status}${res.ok ? '' : ' (not accepted)'}` }]);
    _resetContentCache();
    return res;
  };

  switch (key) {
    case 'setupFrame':
      if (r.rawFolder) return refuse('The Frame.io folders already exist. Use "Sync Frame.io".');
      return field('Sync Frame.io', 'Setting up the Frame.io folders. Refresh in a minute.');
    case 'syncFrame':
      return field('Sync Frame.io', 'Sync Frame.io started. Refresh in a minute.');
    case 'routeOpus':
    case 'routeDavinci': {
      if (r.finalAsset) return refuse('The finished video is already in Frame.io; the editing route no longer matters.');
      const route = key === 'routeOpus' ? 'OpusClip' : 'Manual Editor'; // the field's choices: OpusClip, Manual Editor (= DaVinci Resolve)
      return writeField({ [XF.editingRoute]: route }, [{ field: 'Editing Route', from: r.route, to: route }], `${key === 'routeOpus' ? 'OpusClip' : 'DaVinci Resolve'} selected.`);
    }
    // AI Producer does the full-video edit (Alex 2026-12-07: "it should be the producer because the editing is not that
    // good on the api"). No OpusClip API project any more: the button marks the video and starts Sienna's editor.
    case 'editFull':
      if (r.finalAsset) return refuse('The finished video is already in Frame.io.');
      if (r.route !== 'OpusClip') return refuse('Choose OpusClip (AI Producer) as the editing route first.');
      if (!recordingSynced(r.message)) return refuse('Sync Frame.io first so Sienna can find the recording.');
      if (longFormSubmitted(r.message)) return refuse('Sienna is already editing the full video. Press "Ask Sienna to edit it now" if she has not started.');
      if (job.submitted) return refuse('This video is clips only: its short clips are made from the recording.');
      return { ...(await writeField({ [XF.message]: AIP_MESSAGE }, [{ field: 'Content Automation Message', from: r.message, to: AIP_MESSAGE }],
        'Sienna is editing the full video in AI Producer. Her progress shows here.')), startEditor: { title: r.title } };
    // "Clip this video" (Alex 2026-12-07: "edit full video like a normal video or clip this video"): short clips straight
    // from the recording in OpusClip, no full edit and no YouTube upload. The engine job only (n8n would make a long-form project).
    case 'clipRecording':
      if (r.finalAsset) return refuse('The finished video is already in Frame.io: use "Create short clips" on the clips step.');
      if (r.route !== 'OpusClip') return refuse('Choose OpusClip as the editing route first.');
      if (!recordingSynced(r.message) && !job.submitted) return refuse('Sync Frame.io first so OpusClip can find the recording.');
      if (longFormSubmitted(r.message)) return refuse('Sienna is already editing the full video; its clips come from the finished video.');
      if (job.submitted) return refuse('The short clips were already sent to OpusClip. Press "Check clip status".');
      if (!d.engine) return refuse('"Clip this video" needs the engine (CONTENT_ENGINE=on).');
      return field('Submit to OpusClip', 'Making short clips from the recording in OpusClip. Sienna checks each clip before it comes to you.');
    // Sienna's editor does the AI Producer edit (2026-12-07: nothing started her after "Edit full video").
    case 'askEditor':
      if (r.finalAsset) return refuse('The finished video is already in Frame.io.');
      if (r.route !== 'OpusClip' || !longFormSubmitted(r.message)) return refuse('Press "Edit full video" first.');
      return { status: 200, message: 'Sienna\'s editor is starting on it. Her progress shows here.', startEditor: { title: r.title } };
    case 'shortClips':
      if (!r.finalAsset || !r.finalId || job.blocked || job.submitted) return refuse('Short-clips job identity must be verified before this action. No duplicate project was submitted.');
      return field('Submit to OpusClip', 'Creating short clips in OpusClip. Sienna checks each clip before it comes to you.');
    case 'reclip': {
      // Alex 2026-12-10: every clip was rejected (old OpusClip template): make a fresh set from the same finished video.
      if (!d.engine) return refuse('Clip it again needs the content engine.');
      if (!r.finalAsset || !r.finalId) return refuse('Sync Frame.io to register the finished video first.');
      if (!job.submitted || /processing|submitting/i.test(r.shortState)) return refuse('OpusClip is still making this video\'s clips. Wait for them, then check them.');
      const ids = r.clipIds.slice(0, 50);
      const rows = ids.length ? await d.at.list(CLIPS, `OR(${ids.map((x) => `RECORD_ID()='${x}'`).join(',')})`, [KL.status], 50) : [];
      if (!rows.length || !allRejected(rows.map((c) => String((c.fields as Record<string, unknown>)[KL.status] ?? '')))) return refuse('Only when every clip of this video was rejected. Approve or reject the waiting clips first.');
      const prior = await d.db.query(`SELECT COUNT(*)::int AS n FROM hq_content_log WHERE record_id = $1 AND action = 'run_reclip'`, [id]);
      const attempt = 2 + Number(prior.rows?.[0]?.n ?? 0);
      await d.at.update(CONTENT, id, { [XF.shortProjectId]: '', [XF.shortSourceAssetId]: '', [XF.shortJobState]: '', [XF.error]: '' });
      const started = await d.engine.start('content.opus_submit', id, { pass: 'short', attempt });
      await log(d.db, d.by, 'run_reclip', id, r.title, [{ field: 'Short clips', from: r.shortProjectId, to: `new set (try ${attempt}): ${started}` }]);
      _resetContentCache();
      return { status: 200, message: 'Making a new set of clips in OpusClip (uses OpusClip time). Sienna checks each clip before it comes to you.' };
    }
    case 'refreshClips':
      if (r.finalAsset && (job.blocked || !job.projectId || !job.sourceMatches)) return refuse('Short-clips job identity must be verified before this action. No duplicate project was submitted.');
      return field('Refresh Opus Clips', 'Checking OpusClip for finished clips. Refresh in a minute.');
    case 'posts':
      if (!clipCount) return refuse('There are no clips yet: create the short clips first.');
      if (!r.channels.length) return refuse('Choose where the posts go first.');
      {
        // The pack stops without the video's transcript (2026-12-06 bug check); a DaVinci edit never fills it. The
        // script is the closest thing: it is copied in when the transcript is empty (logged).
        const fill = !r.transcript && r.script ? { [CF.transcript]: r.script } : null;
        if (!r.transcript && !r.script) return refuse('The posts are written from the video\'s transcript, and this video has none (and no script). Paste the transcript into "YouTube Transcript" or ask Sienna, then press Generate posts.');
        if (d.engine) {
          if (fill) { await d.at.update(CONTENT, id, fill); await log(d.db, d.by, 'run_posts', id, r.title, [{ field: 'YouTube Transcript', from: '', to: '(the script)' }]); }
          return field('', 'Making the posts (captions, Reddit drafts, newsletter). They come back here for your review; nothing is posted.');
        }
        return writeField({ ...(fill ?? {}), [XF.action]: 'Generate Distribution Pack' },
          [...(fill ? [{ field: 'YouTube Transcript', from: '', to: '(the script)' }] : []), { field: 'Content Automation Action', from: r.action, to: 'Generate Distribution Pack' }],
          'Making the posts (captions, Reddit drafts, newsletter). They come back here for your review; nothing is posted.');
      }
    case 'postsBrief': {
      const count = Math.max(1, Math.min(50, Math.round(Number(body.count) || 3)));
      // HQ's "Lowest clip score" box wins when filled (it was ignored before 2026-12-04); empty = the channel's
      // Minimum Clip Score from Settings, as the Content Center does (a record with no channel uses Alex Woung's).
      const typedScore = body.minScore === undefined || body.minScore === null || body.minScore === '' ? NaN : Number(body.minScore);
      const minimumScore = Math.max(0, Math.min(100, Math.round(Number.isFinite(typedScore) ? typedScore : (await channelMinClipScore(d.at, r.channel) || 85))));
      const want = Array.isArray(body.channels) ? body.channels.map(String) : [];
      const channels = DISTRIBUTION_CHANNELS.filter((c) => want.includes(c));
      if (!channels.length) return { status: 400, error: 'Pick at least one place for the posts.' };
      const fields: Record<string, unknown> = { [AF.requestedClipCount]: count, [AF.minimumClipScore]: minimumScore, [XF.distributionChannels]: [...channels] };
      const changes: Change[] = [{ field: 'Requested Clip Count', from: r.requestedClipCount, to: count }, { field: 'Minimum Clip Score', from: r.minimumClipScore, to: minimumScore }, { field: 'Distribution Channels', from: r.channels.join(', '), to: channels.join(', ') }];
      if (d.engine) {
        await d.at.update(CONTENT, id, fields);
        await log(d.db, d.by, 'run_postsBrief', id, r.title, changes);
        _resetContentCache();
        if (clipCount > 0 && !(await d.engine.active(id))) await d.engine.start('content.distribution', id);
        return { status: 200, message: clipCount > 0 ? `Saved. The posts are being made from clips scoring ${minimumScore} or higher.` : `Saved. Only clips scoring ${minimumScore} or higher will be used once clips are ready.` };
      }
      if (!r.action && clipCount > 0) { fields[XF.action] = 'Generate Distribution Pack'; changes.push({ field: 'Content Automation Action', from: '', to: 'Generate Distribution Pack' }); }
      return writeField(fields, changes, clipCount > 0 ? `Saved. The posts are being made from clips scoring ${minimumScore} or higher.` : `Saved. Only clips scoring ${minimumScore} or higher will be used once clips are ready.`);
    }
    case 'postsRetry': {
      if (r.action !== 'Generate Distribution Pack') return refuse('Retry is only for a posts run that is stuck.');
      const res = await hook('distribution', { recordId: id, action: 'Generate Distribution Pack' });
      return res.ok ? { status: 200, message: 'Retry accepted, not completed. Check the drafts before approving. Do not retry while this run is working.' } : { status: 502, error: 'Retry outcome not confirmed. Check the existing run before trying again.' };
    }
    // Scripts are on demand and instant (Alex 2026-12-04): Generate runs Sienna's writer for this video now
    // (engine sienna.prep, record id = the video); Skip says this video needs none and it moves on; undo reopens it.
    case 'script': {
      // A video with a script: the same button is "Regenerate script" (a fresh one over the old one).
      // Optional note (Alex 2026-12-07): "Tell Sienna what you want in this script". Saved at the end of the
      // video's Description (the writer reads it, top priority), then the writer starts at once.
      const note = String(body.note ?? '').trim();
      if (note.length > SCRIPT_NOTE_MAX) return { status: 400, error: `The note is ${note.length} characters; keep it under ${SCRIPT_NOTE_MAX.toLocaleString('en-US')}.` };
      if (!d.startScript) return { status: 503, error: 'The script writer is not connected on this server.' };
      if (note) {
        await d.at.update(CONTENT, id, { [CF.description]: withScriptNote(r.description, note, d.now ?? Date.now()) });
        await log(d.db, d.by, 'script_note', id, r.title, [{ field: 'Description', from: '', to: `+ ${SCRIPT_NOTE_LABEL}: ${note.slice(0, 200)}` }]);
      }
      const started = await d.startScript(id, !!r.script);
      if (started === 'unknown_kind') return { status: 503, error: 'The script writer is not set up on this server.' };
      await log(d.db, d.by, 'run_script', id, r.title, [{ field: 'Sienna script', from: '', to: `queued (${started})` }]);
      _resetContentCache();
      return { status: 200, message: `${note ? 'Note saved. ' : ''}Sienna is ${r.script ? 'rewriting' : 'writing'} the script now (about a minute). It shows here when it is ready.` };
    }
    case 'skipScript':
      if (r.script) return refuse('This video already has a script.');
      if (r.scriptSkipped) return refuse('The script is already skipped for this video.');
      return writeField({ [CF.scriptSkipped]: true }, [{ field: 'Script Skipped', from: false, to: true }], 'Skipped: no script for this video. It moves on to the next step.');
    case 'unskipScript':
      if (!r.scriptSkipped) return refuse('The script is not skipped for this video.');
      return writeField({ [CF.scriptSkipped]: false }, [{ field: 'Script Skipped', from: true, to: false }], 'The script step is open again. Press Generate script when you want one.');
    case 'thumbnail': {
      if (r.youtubeUrl) return refuse('The video is already on YouTube; the thumbnail is final.');
      // The thumbnail flow reads the finished video: before the edit it started, then failed in n8n (2026-12-06 bug check).
      if (!r.finalAsset) return refuse('Finish the edit first: the thumbnail is made once the finished video is in Frame.io (Sync Frame.io).');
      if (/generating/i.test(r.thumbStatus) && await stillWorking(['run_thumbnail', 'run_thumbnailRevise'])) return refuse(`A thumbnail is already being made. If nothing shows ${STUCK_MINUTES} minutes after you pressed it, press Generate thumbnail again.`);
      if (d.engine) return field('', 'Thumbnail generation started. It shows here for review when it is ready.');
      const res = await hook('thumbnail', { recordId: id, action: 'Generate Thumbnail' });
      return res.ok ? { status: 200, message: 'Thumbnail generation started. It shows here for review when it is ready.' } : { status: 502, error: s(res.data?.message) || `Thumbnail request was not accepted (${res.status}).` };
    }
    case 'thumbnailRevise': {
      if (r.youtubeUrl) return refuse('The video is already on YouTube; the thumbnail is final.');
      if (/generating/i.test(r.thumbStatus) && await stillWorking(['run_thumbnail', 'run_thumbnailRevise'])) return refuse('A thumbnail is already being made.');
      if (!r.thumbUrl) return refuse('Generate a thumbnail before requesting changes.');
      const changes = String(body.changes ?? '').trim();
      if (!changes || changes.length > 2000) return { status: 400, error: 'Describe the thumbnail changes (1–2,000 characters).' };
      const requestId = randomUUID();
      if (d.engine) {
        // Engine path (step 2): the claim is written now, the job checks it is still current before it saves.
        const running = await d.engine.active(id);
        if (running) return refuse(`${ENGINE_LABEL[running] ?? running} is still running for this video. Wait for it to finish (Refresh), then try again.`);
        await d.at.update(CONTENT, id, { [XF.thumbnailStatus]: 'Generating', [REVISE.previous]: r.thumbUrl, [REVISE.text]: changes, [REVISE.id]: requestId, [XF.error]: '',
          [XF.message]: 'Thumbnail revision accepted. Your previous image is preserved while a new version is generated.' });
        const started = await d.engine.start('content.thumbnail', id, { mode: 'revise', requestId });
        await log(d.db, d.by, 'run_thumbnailRevise', id, r.title, [{ field: 'Thumbnail Status', from: r.thumbStatus, to: 'Generating' }, { field: 'engine content.thumbnail', from: '', to: started }]);
        _resetContentCache();
        return { status: 200, message: 'Request accepted. The new thumbnail shows here for review when it is ready.' };
      }
      const res = await hook('thumbnailRevise', { recordId: id, action: 'Revise Thumbnail', changes, requestId, expectedThumbnailUrl: r.thumbUrl });
      if (res.status !== 202 || res.data?.accepted !== true || res.data?.requestId !== requestId) return { status: 502, error: s(res.data?.message) || `Thumbnail request was not accepted (${res.status}).` };
      return { status: 200, message: 'Request accepted. The new thumbnail shows here for review when it is ready.' };
    }
    case 'thumbnailApprove':
      if (r.youtubeUrl) return refuse('The video is already on YouTube; the thumbnail is final.');
      if (/generating/i.test(r.thumbStatus) && await stillWorking(['run_thumbnail', 'run_thumbnailRevise'])) return refuse('A thumbnail is still being made.');
      if (!r.thumbUrl) return refuse('There is no thumbnail to approve yet.');
      {
        const res = await writeField({ [XF.thumbnailStatus]: 'Approved' }, [{ field: 'Thumbnail Status', from: r.thumbStatus, to: 'Approved' }], 'Thumbnail approved.');
        const rest = await sheDoesTheRest({ at: d.at, db: d.db, auto: autopilotEngine(d) }, id, d.now);
        return { ...res, message: rest ? `${res.message} ${rest}` : res.message };
      }
    case 'youtubeDetails': {
      if (d.engine) {
        // Engine path (step 2): typed chapters are saved first so the description keeps them.
        const ch = typeof body.chapters === 'string' ? String(body.chapters).slice(0, 20_000).trim() : '';
        if (ch && ch !== r.chapters.trim()) await d.at.update(CONTENT, id, { [AF.youtubeChapters]: ch });
        return field('', 'Writing the YouTube title and description. vidIQ scores and refines them when YouTube Studio opens.');
      }
      // No webhook set up on this server = nothing sent: use the template below (it used to stop with a 503).
      const ready = await hookUrl(d.cfg, 'youtube', d.fetchImpl).then(() => true, () => false);
      const res = ready ? await hook('youtube', { recordId: id, action: 'Prepare YouTube Details' }) : { ok: false };
      if (res.ok) return { status: 200, message: 'Writing the YouTube title and description. vidIQ scores and refines them when YouTube Studio opens.' };
      // The Content Center's fallback when the n8n flow answers with an error: its own channel template, from
      // what is typed in the YouTube boxes (each box starts as the saved value), chapters only when typed.
      const typed = (k: string, saved: string) => (typeof body[k] === 'string' ? String(body[k]).slice(0, 20_000) : saved);
      const chapters = typed('chapters', r.chapters).trim();
      const title = typed('title', r.ytTitle || r.title).trim() || r.title;
      const description = typed('description', r.ytDescription).trim() || buildYouTubeDescription(r.channel, title, r.description || r.script || r.transcript, chapters);
      const fields: Record<string, unknown> = { [CF.ytTitle]: title, [XF.youtubeDescription]: description };
      if (chapters) fields[AF.youtubeChapters] = chapters;
      await d.at.update(CONTENT, id, fields);
      await log(d.db, d.by, 'run_youtubeDetails_template', id, r.title, [{ field: 'YouTube Title', from: r.ytTitle, to: title }, { field: 'YouTube Description', from: r.ytDescription ? '(kept)' : '', to: r.ytDescription ? '(kept)' : '(channel template)' }]);
      _resetContentCache();
      return { status: 200, message: 'Prepared with the channel template: the AI flow was unavailable, so review them before uploading.' };
    }
    case 'youtubeUrl': {
      const url = String(body.url ?? '').trim();
      if (!youtubeId(url)) return { status: 400, error: 'Paste the video\'s YouTube link (youtube.com/watch?v=… or youtu.be/…).' };
      // Saving the link is the proof it is posted (2026-12-06 bug check: nothing set Publishing Status, so no video ever
      // counted as posted or complete). Published At = now, unless already set.
      const fields: Record<string, unknown> = { [XF.youtubeUrl]: url, [XF.publishingStatus]: 'Published' };
      const changes: Change[] = [{ field: 'YouTube URL', from: r.youtubeUrl, to: url }, { field: 'Publishing Status', from: r.publishing, to: 'Published' }];
      if (!r.publishedAt) { fields[XF.youtubePublishedAt] = new Date(d.now ?? Date.now()).toISOString(); changes.push({ field: 'YouTube Published At', from: '', to: fields[XF.youtubePublishedAt] }); }
      return writeField(fields, changes, 'YouTube link saved: the video counts as posted. Next: the short clips.');
    }
    // Upload to YouTube from Alex's Mac (2026-12-07): HQ only queues it after Alex reviewed the title, description,
    // thumbnail and video here. The Mac uploader (agents/mac-youtube-uploader) checks every minute, 8 AM-10 PM ET (2026-12-09).
    case 'youtubeUpload': {
      const check = youtubeUploadCheck(r);
      if (check) return refuse(check);
      const vis = String(body.visibility ?? '').trim();
      if (!(YT_VISIBILITY as readonly string[]).includes(vis)) return { status: 400, error: 'Pick Public, Private, Unlisted or Schedule.' };
      let value = `queued:${vis}`, note = '';
      if (vis === 'schedule') {
        const when = String(body.when ?? '').trim();
        const wall = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(when);
        const t = wall ? nyWallToUtc(wall[1], wall[2]).getTime() : Date.parse(when);
        const now = d.now ?? Date.now();
        if (!Number.isFinite(t) || t < now + 3 * 3_600_000) return { status: 400, error: 'Pick a publish time at least 3 hours from now (YouTube needs some lead time).' };
        if (t > now + 180 * 86_400_000) return { status: 400, error: 'Pick a publish time within the next 180 days.' };
        value = `queued:schedule:${new Date(t).toISOString()}`;
        note = ` It goes live ${new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET.`;
      }
      return writeField({ [XF.youtubeUpload]: value }, [{ field: 'YouTube Upload (Mac)', from: r.youtubeUpload, to: value }],
        `Queued: your Mac starts the upload within a minute (8 AM-10 PM ET) and saves the YouTube link here.${note}`);
    }
    case 'youtubeUploadCancel': {
      if (!/^queued:/i.test(r.youtubeUpload)) return refuse(/^uploading/i.test(r.youtubeUpload) ? 'It is uploading now and cannot be stopped from HQ.' : 'Nothing is queued.');
      return writeField({ [XF.youtubeUpload]: '' }, [{ field: 'YouTube Upload (Mac)', from: r.youtubeUpload, to: '' }], 'Upload cancelled. Nothing was sent to YouTube.');
    }
  }
  return { status: 400, error: 'unknown action' };
}

// ---------- Distribution: per platform, review, approve, schedule (explicit), record where / when / stats ----------
export interface Draft {
  id: string; platform: string; outputType: string; title: string; body: string; media: string; approval: string; publishing: string;
  scheduledAt: string; postUrl: string; lastError: string; hasClip: boolean; canSchedule: boolean; subreddit: string;
}
export interface PostStats { slot: string; platform: string; url: string; postedOn: string; views: number | null; likes: number | null; comments: number | null; by: string; at: string }
export const DRAFT_READ = Object.values(DF);
export function draftOf(x: AirtableRecord): Draft & { parents: string[] } {
  const f = x.fields;
  const platform = s(f[DF.platform]);
  return {
    id: x.id, platform, outputType: s(f[DF.outputType]), title: s(f[DF.title]).slice(0, 500), body: s(f[DF.body]).slice(0, 20_000), media: /^https:\/\//.test(s(f[DF.media])) ? s(f[DF.media]) : '',
    approval: s(f[DF.approval]), publishing: s(f[DF.publishing]), scheduledAt: s(f[DF.scheduledAt]), postUrl: /^https:\/\//.test(s(f[DF.postUrl])) ? s(f[DF.postUrl]) : '',
    lastError: s(f[DF.lastError]).slice(0, 500), hasClip: ids(f[DF.clip]).length > 0, canSchedule: /^(Instagram|YouTube)$/.test(platform) && ids(f[DF.clip]).length > 0,
    subreddit: /^[A-Za-z0-9_]{2,21}$/.test(s(f[DF.subreddit])) ? s(f[DF.subreddit]) : '',
    parents: ids(f[DF.parent]),
  };
}
/** The Content Center's draft platform → the HQ platform group (one row per platform; TikTok has no draft in the Content OS). */
export const PLATFORM_GROUP = (platform: string, outputType: string): string =>
  /^YouTube$/.test(platform) ? 'YouTube Shorts' : /^X$/.test(platform) ? 'X' : /framer/i.test(platform) || /blog/i.test(outputType) ? 'Blog' : platform || 'Other';
export const PLATFORM_ORDER = ['Instagram', 'TikTok', 'YouTube Shorts', 'Reddit', 'X', 'LinkedIn', 'Blog', 'Newsletter'];
const CHANNEL_GROUP: Record<string, string> = { Instagram: 'Instagram', 'YouTube Shorts': 'YouTube Shorts', Reddit: 'Reddit', 'X / Twitter': 'X', LinkedIn: 'LinkedIn', Blog: 'Blog', Newsletter: 'Newsletter' };

async function postsOf(db: Db, id: string): Promise<PostStats[]> {
  const q = await db.query(`SELECT slot, platform, post_url, posted_on::text AS posted_on, views, likes, comments, updated_by, updated_at FROM hq_content_posts WHERE content_id=$1 ORDER BY id`, [id]);
  return q.rows.map((x) => ({ slot: x.slot, platform: x.platform, url: x.post_url, postedOn: x.posted_on ?? '', views: x.views, likes: x.likes, comments: x.comments, by: x.updated_by, at: new Date(x.updated_at).toISOString() }));
}

/** GET /content/items/<rec>: what the video page needs beyond the list (YouTube copy, the posts brief, Distribution). Fresh reads. */
export async function contentItemDetail(at: Pick<HqAirtable, 'get' | 'list'>, db: Db, id: string) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a content record id' };
  const raw = await at.get(CONTENT, id, READ);
  if (!raw) return { status: 404, error: 'video not found' };
  const r = recOf(raw);
  const drafts = r.distributionIds.length
    ? (await at.list(DISTRIBUTION, `OR(${r.distributionIds.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')})`, DRAFT_READ, 100)).map(draftOf).filter((x) => x.parents.includes(id))
    : [];
  const stats = await postsOf(db, id);
  // One group per platform: the platforms chosen for this video, the platforms with a draft, and TikTok (posted by hand; no draft in the Content OS).
  const groups = new Set<string>(['TikTok', ...r.channels.map((c) => CHANNEL_GROUP[c]).filter(Boolean), ...drafts.map((x) => PLATFORM_GROUP(x.platform, x.outputType))]);
  const platforms = PLATFORM_ORDER.filter((p) => groups.has(p)).concat([...groups].filter((p) => !PLATFORM_ORDER.includes(p)))
    .map((p) => {
      const mine = drafts.filter((x) => PLATFORM_GROUP(x.platform, x.outputType) === p).map(({ parents: _p, ...x }) => ({ ...x, stats: stats.find((st) => st.slot === x.id) ?? null }));
      return { platform: p, drafts: mine, manual: p === 'TikTok' ? (stats.find((st) => st.slot === 'TikTok') ?? null) : null, chosen: r.channels.some((c) => CHANNEL_GROUP[c] === p) };
    });
  const posted = platforms.filter((p) => p.drafts.some((x) => x.publishing === 'Published' || x.stats?.url) || p.manual?.url).length;
  return {
    status: 200,
    item: {
      id, title: r.title, running: r.action,
      youtube: { title: r.ytTitle, description: r.ytDescription, chapters: r.chapters, url: /^https:\/\//.test(r.youtubeUrl) ? r.youtubeUrl : '', upload: r.youtubeUpload, video: /^https:\/\//.test(r.finalAsset) ? r.finalAsset : '' },
      thumbnail: { url: /^https:\/\//.test(r.thumbUrl) ? r.thumbUrl : '', status: r.thumbStatus },
      brief: { channels: r.channels.filter((c) => (DISTRIBUTION_CHANNELS as readonly string[]).includes(c)), count: r.requestedClipCount ?? 3, minScore: r.minimumClipScore ?? 85, options: [...DISTRIBUTION_CHANNELS], clips: r.clipIds.length },
      distribution: { status: r.distributionStatus, platforms, posted, totals: totalsOf(stats) },
    },
  };
}
export function totalsOf(stats: PostStats[]) {
  const sum = (k: 'views' | 'likes' | 'comments') => stats.reduce((a, x) => a + (x[k] ?? 0), 0);
  return { posts: stats.filter((x) => x.url || x.postedOn).length, views: sum('views'), likes: sum('likes'), comments: sum('comments') };
}

/** Approval Status choices in this base: Needs Review, Approved, Rejected (the Content Center's "Needs changes" lands on Rejected). */
export async function decideDraft(d: RunDeps, draftId: string, verdict: 'approve' | 'changes'): Promise<RunResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(draftId)) return { status: 400, error: 'not a draft id' };
  const raw = await d.at.get(DISTRIBUTION, draftId, DRAFT_READ);
  if (!raw) return { status: 404, error: 'draft not found' };
  const x = draftOf(raw);
  if (/resource/i.test(x.outputType) || /gamma|resource/i.test(x.platform)) return { status: 409, error: 'Resources are coming soon: the Gamma automation is paused until the Gamma API plan is connected.' };
  if (/^(Scheduled|Publishing|Published)$/.test(x.publishing)) return { status: 409, error: `Already ${x.publishing.toLowerCase()}.` };
  const to = verdict === 'approve' ? 'Approved' : 'Rejected';
  const newsletter = /newsletter/i.test(x.outputType) || /newsletter/i.test(x.platform);
  const framer = /framer/i.test(x.platform) && /blog/i.test(x.outputType);
  // Content Center step 4 (2026-12-07): with the engine on, HQ prepares the newsletter (Close) and the Framer draft (the
  // relay) itself; the Framer draft still goes through n8n until FRAMER_RELAY_AUTH is set.
  const pub = await import('./contentPublish.js');
  const ownNews = newsletter && !!d.engine, ownFramer = framer && !!d.engine && pub.framerReady(d.cfg);
  if (verdict === 'approve' && ownNews && !d.cfg.closeApiKey) return { status: 503, error: 'Close is not connected on this server (CLOSE_API_KEY): the newsletter audience comes from Close. Nothing was changed.' };
  if (verdict === 'approve' && ((newsletter && !ownNews) || (framer && !ownFramer))) await hookUrl(d.cfg, newsletter ? 'newsletter' : 'framer', d.fetchImpl); // 503 before any write
  await d.at.update(DISTRIBUTION, draftId, { [DF.approval]: to });
  await log(d.db, d.by, verdict === 'approve' ? 'draft_approve' : 'draft_changes', x.parents[0] ?? draftId, `${x.platform} ${x.outputType}: ${x.title}`.slice(0, 200), [{ field: 'Approval Status', from: x.approval, to }]);
  _resetContentCache();
  if (verdict !== 'approve') return { status: 200, message: 'Saved: this draft needs changes.' };
  // The Content Center's approve for a newsletter / Framer blog: a preview or an unpublished draft. Nothing is sent or published.
  if (ownNews) {
    const r = await pub.newsletterPreview({ at: d.at, cfg: d.cfg, fetchImpl: d.fetchImpl }, draftId);
    await log(d.db, d.by, 'draft_newsletter_preview', x.parents[0] ?? draftId, x.title.slice(0, 200), [{ field: 'Newsletter preview (engine)', from: '', to: r.ok ? `${r.subscriberCount} subscribers` : r.error }]);
    if (!r.ok) return { status: 502, error: r.error };
    const n = r.subscriberCount ?? 0;
    return { status: 200, message: `Approved: branded HTML prepared for ${n} subscribed email${n === 1 ? '' : 's'} from Close. Nothing was sent.` };
  }
  if (ownFramer) {
    const r = await pub.framerDraft({ at: d.at, cfg: d.cfg, fetchImpl: d.fetchImpl }, draftId);
    await log(d.db, d.by, 'draft_framer_draft', x.parents[0] ?? draftId, x.title.slice(0, 200), [{ field: 'Framer draft (engine)', from: '', to: r.ok ? `item ${r.itemId}` : r.error }]);
    if (!r.ok) return { status: 502, error: 'Approved, but its Framer draft could not be created.' };
    return { status: 200, message: 'Approved: an unpublished Framer draft was created for your final review.' };
  }
  if (newsletter) {
    const res = await callHook(d.cfg, 'newsletter', { recordId: draftId }, d.fetchImpl);
    await log(d.db, d.by, 'draft_newsletter_preview', x.parents[0] ?? draftId, x.title.slice(0, 200), [{ field: `n8n ${HOOKS.newsletter.name}`, from: '', to: `HTTP ${res.status}` }]);
    if (!res.ok || !res.data?.ok) return { status: 502, error: s(res.data?.message) || 'Approved, but the newsletter preview could not be prepared.' };
    const n = Number(res.data.subscriberCount ?? 0);
    return { status: 200, message: `Approved: branded HTML prepared for ${n} subscribed email${n === 1 ? '' : 's'} from Close. Nothing was sent.` };
  }
  if (framer) {
    const res = await callHook(d.cfg, 'framer', { recordId: draftId }, d.fetchImpl);
    await log(d.db, d.by, 'draft_framer_draft', x.parents[0] ?? draftId, x.title.slice(0, 200), [{ field: `n8n ${HOOKS.framer.name}${d.engine ? ' (FRAMER_RELAY_AUTH not set)' : ''}`, from: '', to: `HTTP ${res.status}` }]);
    if (!res.ok) return { status: 502, error: 'Approved, but its Framer draft could not be created.' };
    return { status: 200, message: 'Approved: an unpublished Framer draft was created for your final review.' };
  }
  return { status: 200, message: x.canSchedule ? 'Approved. Nothing is scheduled yet: pick a time and press Schedule, or post it by hand and record it below.' : 'Approved. Post it by hand, then record where it went below.' };
}

/**
 * Schedule an approved Instagram / YouTube Shorts post at the time Alex picks: Scheduled At, then the
 * Content Center's scheduling flow (the same webhook and body its approve calls). Only on Alex's press.
 */
export async function scheduleDraft(d: RunDeps, draftId: string, when: string): Promise<RunResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(draftId)) return { status: 400, error: 'not a draft id' };
  // A time with no zone ("2026-12-08T13:00", the box's value) is New York time, whatever the device's zone (2026-12-04).
  const wall = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(when.trim());
  const t = wall ? nyWallToUtc(wall[1], wall[2]).getTime() : Date.parse(when);
  const now = d.now ?? Date.now();
  if (!Number.isFinite(t) || t < now + 10 * 60_000) return { status: 400, error: 'Pick a time at least 10 minutes from now.' };
  if (t > now + 120 * 86_400_000) return { status: 400, error: 'Pick a time within the next 120 days.' };
  const raw = await d.at.get(DISTRIBUTION, draftId, DRAFT_READ);
  if (!raw) return { status: 404, error: 'draft not found' };
  const x = draftOf(raw);
  if (!x.canSchedule) return { status: 409, error: 'Only Instagram and YouTube Shorts posts with a clip are scheduled through OpusClip. Post this one by hand.' };
  if (x.approval !== 'Approved') return { status: 409, error: 'Approve the post first.' };
  // An empty Publishing Status is a draft too (HQ shows Schedule for it; it used to refuse with "Already in progress").
  if ((x.publishing || 'Draft') !== 'Draft') return { status: 409, error: `Already ${x.publishing.toLowerCase()}.` };
  const iso = new Date(t).toISOString();
  if (d.engine) {
    await d.at.update(DISTRIBUTION, draftId, { [DF.scheduledAt]: iso });
    const started = await d.engine.start('content.schedule', 'opusclip', { draft: draftId });
    await log(d.db, d.by, 'draft_schedule', x.parents[0] ?? draftId, `${x.platform} ${x.outputType}: ${x.title}`.slice(0, 200), [{ field: 'Scheduled At', from: x.scheduledAt, to: iso }, { field: 'engine content.schedule', from: '', to: started }]);
    _resetContentCache();
    return { status: 200, message: started === 'queued' ? 'Sending it to OpusClip for that time. Refresh in a minute to see it Scheduled.' : 'Saved. OpusClip scheduling is already running; this post goes in the next run (within the hour).' };
  }
  await hookUrl(d.cfg, 'schedule', d.fetchImpl); // not set up on this server = 503 before anything is written
  await d.at.update(DISTRIBUTION, draftId, { [DF.scheduledAt]: iso });
  const res = await callHook(d.cfg, 'schedule', { distributionRecordId: draftId }, d.fetchImpl).catch(() => ({ status: 0, ok: false, data: null }));
  await log(d.db, d.by, 'draft_schedule', x.parents[0] ?? draftId, `${x.platform} ${x.outputType}: ${x.title}`.slice(0, 200), [{ field: 'Scheduled At', from: x.scheduledAt, to: iso }, { field: `n8n ${HOOKS.schedule.name}`, from: '', to: `HTTP ${res.status}` }]);
  _resetContentCache();
  if (!res.ok) return { status: 502, error: 'The time is saved, but the scheduling flow did not confirm. The hourly scheduler picks it up; check it before trying again.' };
  return { status: 200, message: 'Scheduling started in OpusClip for that time.' };
}

/** X / LinkedIn text → Typefully posts: one post when it fits, else one per paragraph (X: 280 characters a post). Pure. */
export function typefullyPosts(platform: 'x' | 'linkedin', body: string): { text: string }[] {
  const t = String(body ?? '').trim();
  if (!t) return [];
  if (platform === 'linkedin' || t.length <= 280) return [{ text: t }];
  const out: string[] = [];
  for (const para of t.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean)) {
    let rest = para;
    while (rest.length > 280) { const cut = rest.lastIndexOf(' ', 277); const at = cut > 100 ? cut : 277; out.push(rest.slice(0, at).trim()); rest = rest.slice(at).trim(); }
    if (rest) out.push(rest);
  }
  return out.slice(0, 25).map((text) => ({ text }));
}

/** Publish one X or LinkedIn post now through Typefully. The key only goes in the Authorization header. */
export async function typefullyPublish(cfg: HookCfg, platform: 'x' | 'linkedin', body: string, title: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; id: string; error: string }> {
  if (!cfg.typefullyApiKey || !cfg.typefullySocialSetId) return { ok: false, id: '', error: 'Typefully is not connected on the server' };
  const posts = typefullyPosts(platform, body);
  if (!posts.length) return { ok: false, id: '', error: 'the post is empty' };
  try {
    const r = await fetchImpl(`https://api.typefully.com/v2/social-sets/${cfg.typefullySocialSetId}/drafts`, {
      method: 'POST', headers: { authorization: `Bearer ${cfg.typefullyApiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ platforms: { [platform]: { enabled: true, posts } }, publish_at: 'now', draft_title: title.slice(0, 200) }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await r.json().catch(() => ({}))) as { id?: unknown; detail?: unknown; error?: unknown; message?: unknown };
    if (!r.ok) return { ok: false, id: '', error: `Typefully HTTP ${r.status}: ${String(data.detail ?? data.error ?? data.message ?? '').slice(0, 200)}` };
    return { ok: true, id: String(data.id ?? ''), error: '' };
  } catch (e) { return { ok: false, id: '', error: `Typefully did not answer (${(e as Error).name})` }; }
}

/**
 * "Approve & post everywhere" (Alex 2026-12-06: "approve posts everywhere, the same exact ones in the old
 * Content Center"). Alex's one press on a video approves every open draft and gives each its place in the week
 * (fixed 2026-12-06 after the bug check: it used to send every clip out 10 minutes later, all at once):
 *   Instagram / YouTube Shorts (with a clip) → OpusClip, each on the channel's next free clip day (Clips Per Week,
 *     3 = Mon/Wed/Fri) from the publish date, at a random time 10 AM-4 PM; one OpusClip call after all are saved;
 *   X / LinkedIn → Typefully when connected; otherwise queued for the Mac poster (agents/mac-social-poster.md) on the
 *     next free Mon/Wed/Fri, random time: Publishing Status Scheduled + External Post ID "mac:queued";
 *   Blog → the Framer draft;  Newsletter → the branded preview (no send path yet);
 *   Reddit → approved; GPT's Mon/Wed/Fri poster posts it (agents/gpt-reddit-poster.md).
 * A draft already scheduled, publishing, published or rejected is left alone, so a second press never posts twice.
 */
export async function postEverywhere(d: RunDeps, videoId: string): Promise<RunResult & { results?: { platform: string; title: string; outcome: string; ok: boolean }[] }> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(videoId)) return { status: 400, error: 'not a content record id' };
  const detail = await contentItemDetail(d.at, d.db, videoId);
  if (detail.status !== 200 || !('item' in detail) || !detail.item) return { status: detail.status, error: (detail as { error?: string }).error ?? 'video not found' };
  const drafts = detail.item.distribution.platforms.flatMap((p) => p.drafts.map((x) => ({ ...x, group: p.platform })));
  const open = drafts.filter((x) => !/^(Scheduled|Publishing|Published)$/.test(x.publishing) && x.approval !== 'Rejected' && !x.postUrl
    && !/resource/i.test(x.outputType) && !/gamma|resource/i.test(x.platform));
  if (!open.length) return { status: 409, error: drafts.length ? 'Nothing left to post: every draft is already posted, scheduled or rejected.' : 'No posts yet: press "Generate posts" first.' };
  const now = d.now ?? Date.now();
  const vraw = await d.at.get(CONTENT, videoId, READ);
  const v = vraw ? recOf(vraw) : null;
  const channel: Channel = v && (CHANNELS as readonly string[]).includes(v.channel) ? v.channel as Channel : 'Alex Woung';
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const from = v?.publishDate && v.publishDate > today ? v.publishDate : today;
  const clipsPerWeek = ccSettingsOf(await d.at.list(SETTINGS, 'TRUE()', [SF_CC.channel, SF_CC.clipsPerWeek], 20)).settings[channel].clipsPerWeek;
  // The days already used, per lane (IG / YT per channel account; X and LinkedIn are one account each).
  const busy = await d.at.list(DISTRIBUTION, `AND(OR({Publishing Status}='Scheduled',{Publishing Status}='Publishing',{Publishing Status}='Published'),IS_AFTER({Scheduled At},DATEADD(NOW(),-1,'days')))`, [DF.platform, DF.channel, DF.scheduledAt], 1000);
  const lane = (platform: string, account: string) => (/^(X|LinkedIn)$/.test(platform) ? platform : `${platform}|${account}`);
  const taken = new Map<string, Set<string>>();
  for (const b of busy) {
    const at = Date.parse(s(b.fields[DF.scheduledAt]));
    if (!Number.isFinite(at)) continue;
    const k = lane(s(b.fields[DF.platform]), s(b.fields[DF.channel]));
    (taken.get(k) ?? taken.set(k, new Set()).get(k)!).add(new Date(at).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
  }
  const slot = (platform: string, perWeek: number) => {
    const k = lane(platform, channel);
    const used = taken.get(k) ?? taken.set(k, new Set()).get(k)!;
    const next = postSlots(from, 1, used, perWeek, now)[0];
    if (next) used.add(next.ymd);
    return next;
  };
  const when = (iso: string) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const results: { platform: string; title: string; outcome: string; ok: boolean }[] = [];
  let scheduled = 0;
  for (const x of open) {
    const title = `${x.platform} ${x.outputType}: ${x.title}`.slice(0, 200);
    const done = (outcome: string, ok: boolean) => results.push({ platform: x.group, title: x.title.slice(0, 120), outcome, ok });
    try {
      if (x.approval !== 'Approved') {
        await d.at.update(DISTRIBUTION, x.id, { [DF.approval]: 'Approved' });
        await log(d.db, d.by, 'draft_approve', videoId, title, [{ field: 'Approval Status', from: x.approval, to: 'Approved' }]);
      }
      if (x.canSchedule) {
        const at = slot(x.platform, clipsPerWeek);
        if (!at) { done('Approved, but no free day was found in the next year: pick a time on the post.', false); continue; }
        await d.at.update(DISTRIBUTION, x.id, { [DF.scheduledAt]: at.iso });
        await log(d.db, d.by, 'draft_schedule', videoId, title, [{ field: 'Scheduled At', from: x.scheduledAt, to: at.iso }]);
        scheduled++;
        done(`Posts through OpusClip ${when(at.iso)}.`, true);
      } else if (x.group === 'X' || x.group === 'LinkedIn') {
        if (d.cfg.typefullyApiKey && d.cfg.typefullySocialSetId) {
          const r = await typefullyPublish(d.cfg, x.group === 'X' ? 'x' : 'linkedin', x.body, x.title, d.fetchImpl);
          if (r.ok) await d.at.update(DISTRIBUTION, x.id, { [DF.publishing]: 'Publishing', [DF.externalId]: `typefully:${r.id}`.slice(0, 100), [DF.lastError]: '' });
          else await d.at.update(DISTRIBUTION, x.id, { [DF.lastError]: r.error.slice(0, 500) });
          await log(d.db, d.by, 'draft_typefully', videoId, title, [{ field: 'Typefully', from: '', to: r.ok ? `published ${r.id}` : r.error }]);
          done(r.ok ? 'Posting now through Typefully.' : `Not posted: ${r.error}`, r.ok);
          continue;
        }
        const at = slot(x.group, 3);
        if (!at) { done('Approved, but no free Mon/Wed/Fri was found: post it by hand.', false); continue; }
        await d.at.update(DISTRIBUTION, x.id, { [DF.publishing]: 'Scheduled', [DF.scheduledAt]: at.iso, [DF.externalId]: MAC_QUEUED, [DF.lastError]: '' });
        await log(d.db, d.by, 'draft_mac_queue', videoId, title, [{ field: 'Publishing Status', from: x.publishing, to: 'Scheduled' }, { field: 'Scheduled At', from: x.scheduledAt, to: at.iso }, { field: 'External Post ID', from: '', to: MAC_QUEUED }]);
        done(`Your Mac posts it ${when(at.iso)} (Chrome, your logged-in account).`, true);
      } else if (/framer/i.test(x.platform) && /blog/i.test(x.outputType)) {
        const pub = await import('./contentPublish.js');
        if (d.engine && pub.framerReady(d.cfg)) {
          const r = await pub.framerDraft({ at: d.at, cfg: d.cfg, fetchImpl: d.fetchImpl }, x.id);
          await log(d.db, d.by, 'draft_framer_draft', videoId, title, [{ field: 'Framer draft (engine)', from: '', to: r.ok ? `item ${r.itemId}` : r.error }]);
          done(r.ok ? 'Framer blog draft made (publish it in Framer, then record the link).' : 'Framer draft could not be made.', false);
        } else {
          const res = await callHook(d.cfg, 'framer', { recordId: x.id }, d.fetchImpl).catch(() => ({ status: 0, ok: false, data: null }));
          await log(d.db, d.by, 'draft_framer_draft', videoId, title, [{ field: `n8n ${HOOKS.framer.name}${d.engine ? ' (FRAMER_RELAY_AUTH not set)' : ''}`, from: '', to: `HTTP ${res.status}` }]);
          done(res.ok ? 'Framer blog draft made (publish it in Framer, then record the link).' : 'Framer draft could not be made.', false);
        }
      } else if (/newsletter/i.test(x.outputType) || /newsletter/i.test(x.platform)) {
        if (d.engine) {
          const r = await (await import('./contentPublish.js')).newsletterPreview({ at: d.at, cfg: d.cfg, fetchImpl: d.fetchImpl }, x.id);
          await log(d.db, d.by, 'draft_newsletter_preview', videoId, title, [{ field: 'Newsletter preview (engine)', from: '', to: r.ok ? `${r.subscriberCount} subscribers` : r.error }]);
          done(r.ok ? `Newsletter prepared for ${r.subscriberCount} subscribers, not sent (send it, then record the link).` : `Newsletter preview could not be prepared: ${r.error}`, false);
        } else {
          const res = await callHook(d.cfg, 'newsletter', { recordId: x.id }, d.fetchImpl).catch(() => ({ status: 0, ok: false, data: null }));
          await log(d.db, d.by, 'draft_newsletter_preview', videoId, title, [{ field: `n8n ${HOOKS.newsletter.name}`, from: '', to: `HTTP ${res.status}` }]);
          done(res.ok ? 'Newsletter prepared, not sent (send it, then record the link).' : 'Newsletter preview could not be prepared.', false);
        }
      } else if (x.group === 'Reddit') {
        done('Approved. GPT posts it at its next Mon/Wed/Fri run (1 per run) and saves the link. Don\'t post it by hand.', true);
      } else {
        done('Approved. Post it by hand, then record the link.', false);
      }
    } catch (e) { done(`Failed: ${(e as Error).message.slice(0, 200)}`, false); }
  }
  // One call to OpusClip's scheduling flow after every time is saved: one call per draft clashed on its lock, and
  // the drafts it skipped waited an hour (2026-12-06 bug check). The flow takes every approved draft with a time.
  if (scheduled && d.engine) {
    const started = await d.engine.start('content.schedule', 'opusclip', { video: videoId });
    await log(d.db, d.by, 'draft_schedule_run', videoId, `OpusClip scheduling (${scheduled} posts)`, [{ field: 'engine content.schedule', from: '', to: started }]);
  } else if (scheduled) {
    const res = await callHook(d.cfg, 'schedule', { distributionRecordId: open.find((x) => x.canSchedule)?.id ?? '' }, d.fetchImpl).catch(() => ({ status: 0, ok: false, data: null }));
    await log(d.db, d.by, 'draft_schedule_run', videoId, `OpusClip scheduling (${scheduled} posts)`, [{ field: `n8n ${HOOKS.schedule.name}`, from: '', to: `HTTP ${res.status}` }]);
    if (!res.ok) results.push({ platform: 'OpusClip', title: '', outcome: 'The times are saved; OpusClip\'s hourly scheduler picks them up.', ok: false });
  }
  _resetContentCache();
  const going = results.filter((r) => r.ok).length;
  return { status: 200, message: `${going} of ${results.length} posts are set to go out on their own.`, results };
}

/** A post URL for the platform (the Content Center checks Reddit, X and LinkedIn this way; HQ adds the others). Pure. */
export function postUrlOk(platform: string, url: string): boolean {
  const u = url.trim();
  const re: Record<string, RegExp> = {
    Reddit: /^https:\/\/(www\.|old\.)?reddit\.com\/r\//i, X: /^https:\/\/(www\.)?(x\.com|twitter\.com)\//i, LinkedIn: /^https:\/\/(www\.)?linkedin\.com\/(feed\/update|posts)\//i,
    Instagram: /^https:\/\/(www\.)?instagram\.com\/(p|reel|reels)\//i, TikTok: /^https:\/\/(www\.|vm\.|m\.)?tiktok\.com\//i, 'YouTube Shorts': /^https:\/\/(www\.|m\.)?(youtube\.com\/(shorts\/|watch\?)|youtu\.be\/)/i,
    Blog: /^https:\/\/[^\s/]+\.[^\s/]+\//i, Newsletter: /^https:\/\/[^\s/]+\.[^\s/]+\//i,
  };
  return !!re[platform]?.test(u) && u.length <= 500;
}

/**
 * "Complete distribution stats": where and when one platform's post went, with its views, likes and
 * comments. For a draft: the Content Center's "mark as published" write (Approval Status Approved,
 * Publishing Status Published, Published URL) when a new URL is given, plus the stats in HQ. TikTok has
 * no draft: HQ only. Recording a post never posts anything.
 */
export async function recordPost(d: RunDeps, id: string, b: Record<string, unknown>): Promise<RunResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(id)) return { status: 400, error: 'not a content record id' };
  const slot = String(b.slot ?? '');
  const url = String(b.url ?? '').trim();
  const postedOn = String(b.postedOn ?? '').trim();
  if (postedOn && (!/^\d{4}-\d{2}-\d{2}$/.test(postedOn) || !Number.isFinite(Date.parse(`${postedOn}T12:00:00Z`)))) return { status: 400, error: 'The posted date is not a date.' };
  const num = (k: string) => { const v = b[k]; if (v === '' || v === null || v === undefined) return null; const n = Number(v); return Number.isInteger(n) && n >= 0 && n < 2_000_000_000 ? n : NaN; };
  const views = num('views'), likes = num('likes'), comments = num('comments');
  if ([views, likes, comments].some((x) => Number.isNaN(x))) return { status: 400, error: 'Views, likes and comments are whole numbers.' };
  let platform = 'TikTok';
  let title = '';
  if (slot !== 'TikTok') {
    if (!/^rec[A-Za-z0-9]{14}$/.test(slot)) return { status: 400, error: 'unknown platform slot' };
    const raw = await d.at.get(DISTRIBUTION, slot, DRAFT_READ);
    if (!raw) return { status: 404, error: 'draft not found' };
    const x = draftOf(raw);
    if (!x.parents.includes(id)) return { status: 400, error: 'This draft belongs to another video.' };
    // A draft marked "Needs changes" is not approved: posting it would flip it to Approved + Published (2026-12-04).
    if (x.approval === 'Rejected' && x.publishing !== 'Published') return { status: 409, error: 'This draft was marked "Needs changes". Approve it first, then record where it went.' };
    platform = PLATFORM_GROUP(x.platform, x.outputType);
    title = `${x.platform} ${x.outputType}: ${x.title}`;
    if (url && !postUrlOk(platform, url)) return { status: 400, error: `Paste the published ${platform} post link.` };
    if (url && url !== x.postUrl) {
      await d.at.update(DISTRIBUTION, slot, { [DF.approval]: 'Approved', [DF.publishing]: 'Published', [DF.postUrl]: url });
      await log(d.db, d.by, 'draft_published', id, title.slice(0, 200), [{ field: 'Approval Status', from: x.approval, to: 'Approved' }, { field: 'Publishing Status', from: x.publishing, to: 'Published' }, { field: 'Published URL', from: x.postUrl, to: url }]);
    }
  } else {
    const v = await d.at.get(CONTENT, id, [CF.title]);
    if (!v) return { status: 404, error: 'video not found' };
    title = `TikTok: ${s(v.fields[CF.title])}`;
    if (url && !postUrlOk('TikTok', url)) return { status: 400, error: 'Paste the TikTok post link.' };
  }
  await d.db.query(`INSERT INTO hq_content_posts (content_id, slot, platform, post_url, posted_on, views, likes, comments, updated_by, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
    ON CONFLICT (content_id, slot) DO UPDATE SET platform=EXCLUDED.platform, post_url=EXCLUDED.post_url, posted_on=EXCLUDED.posted_on, views=EXCLUDED.views, likes=EXCLUDED.likes, comments=EXCLUDED.comments, updated_by=EXCLUDED.updated_by, updated_at=now()`,
  [id, slot, platform, url, postedOn || null, views, likes, comments, d.by]);
  await log(d.db, d.by, 'post_stats', id, title.slice(0, 200), [{ field: `${platform} post`, from: '', to: [url, postedOn, views !== null ? `${views} views` : '', likes !== null ? `${likes} likes` : '', comments !== null ? `${comments} comments` : ''].filter(Boolean).join(' · ') }]);
  _resetContentCache();
  return { status: 200, message: `${platform} saved.` };
}
