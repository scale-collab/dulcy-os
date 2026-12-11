// The Content Center in the engine, step 3 (Alex 2026-12-07): posts, scheduling and clip review, moved from n8n.
//   content.distribution  ← [Content OS] Generate Distribution Pack (yrm5yHj5EJSuQVGVjwUEE)
//   content.schedule      ← [Content OS] Schedule Approved Social Posts (oN0UJDUMKr12HMSe3i9lj), record id 'opusclip'
//   reviewClipEngine      ← [Content OS] Current Clip Review and Preview (1IWw0WOC8gwgWvnVZbeKf), done in HQ directly
// n8n kept its state in one Data Table row (U36c3kBS8OtIjnyD: a global lock + a JSON ledger) and mirrored it to
// Airtable after every write. The engine uses those Airtable copies as the truth, so nothing is migrated by hand:
//   - a clip's review = its "Review Snapshot JSON" (the ledger's clip entry, word for word) + Clip Status;
//   - a post's schedule = Publishing Status + External Post ID (an unclear n8n send is already "Publishing").
// The job queue (one active job per video, one scheduler at a time) replaces the lock, so nothing ends silently.
// Fixed on the way: a failure is written on the video or the post (n8n wrote nothing); a post is marked
// "Publishing" BEFORE it is sent, so a crash or a timeout never posts twice; HQ can approve clips (n8n only took a
// request written by Alex's own Airtable login, so HQ's approvals were blocked).
import { randomUUID } from 'node:crypto';
import type { Stage } from '../stages/index.js';
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { AirtableRecord } from '../providers/airtable.js';
import { PermanentError, RetryableError } from '../errors.js';
import { createAirtableClient } from '../providers/airtable.js';
import { createOpenAIClient } from '../providers/openai.js';
import { createOpusClip } from '../providers/opusclip.js';
import { n8nClient } from '../agents/rileyN8n.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { CLIPS, KL, XF, _resetContentCache } from './content.js';
import { DF, DISTRIBUTION } from './contentActions.js';
import { JF } from './contentJobs.js';
import { RF, currentReview, defaultFinalClipId, type Snapshot } from './contentReview.js';
import { noDashes } from '../noDashes.js';

export const MODEL = 'gpt-5.6';
export const SCHEDULE_RECORD = 'opusclip';
export const N8N_SCHEDULER = 'oN0UJDUMKr12HMSe3i9lj';
const DEDUP = 'fld0oIDz5WT2Q7vjm';
const ITEM = 'fldnBQLFJf1Lo1zRU';
const CLIP_TRANSCRIPT = JF.clipTranscript;
/** OpusClip post accounts (n8n's channels map). */
export const ACCOUNTS: Record<string, { Instagram: string; YouTube: string }> = {
  'Alex Woung': { Instagram: '691526d4d5e738e964057498', YouTube: '688ccc931ceff674de37516d' },
  'Alex Woung Raw': { Instagram: '6938e9b201af1ddee6ad025d', YouTube: '69152738d5e738e9640574bf' },
};
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => s(x)).filter(Boolean) : s(v) ? [s(v)] : []);
const http = (u: string) => /^https?:\/\//.test(u);

// ---------- the posts pack (pure) ----------
export interface Spec { platform: string; outputType: string; scope: 'clip' | 'long-form' }
/** Distribution Channels → what to write (n8n's mapping). Pure. */
export function specsFor(channels: string[], contentChannel: string): Spec[] {
  const out: Spec[] = [];
  for (const c of channels) {
    if (c === 'Instagram') out.push({ platform: 'Instagram', outputType: 'Reel', scope: 'clip' });
    else if (c === 'YouTube Shorts') out.push({ platform: 'YouTube', outputType: 'Short', scope: 'clip' });
    else if (c === 'Reddit') out.push({ platform: 'Reddit', outputType: 'Discussion Draft', scope: 'long-form' });
    else if (c === 'X / Twitter') out.push({ platform: 'X', outputType: 'Value Post', scope: 'long-form' }, { platform: 'X', outputType: 'Thread', scope: 'long-form' });
    else if (c === 'LinkedIn') out.push({ platform: 'LinkedIn', outputType: 'Value Post', scope: 'long-form' });
    else if (c === 'Blog') out.push({ platform: 'Framer', outputType: 'Framer Blog', scope: 'long-form' });
    else if (c === 'Resource') out.push({ platform: 'Framer', outputType: 'Resource', scope: 'long-form' });
    else if (c === 'Newsletter') out.push({ platform: 'Newsletter', outputType: contentChannel === 'Alex Woung' ? 'Dulcy Newsletter' : 'Client Newsletter', scope: 'long-form' });
  }
  return out;
}
export interface PackClip { recordId: string; clipId: string; name: string; url: string; hook: string; caption: string; transcript: string; score: number }
/** One approved clip as the pack sees it: the reviewed copy (snapshot) wins over the imported one. Pure. */
export function packClipOf(r: AirtableRecord): PackClip {
  const f = r.fields;
  const snap = currentReview({ id: r.id, snapshot: s(f[RF.snapshot]), opusId: s(f[KL.opusId]), parents: ids(f[KL.parent]) });
  return {
    recordId: r.id, clipId: snap ? `${snap.projectId}.${snap.final.clipId}` : s(f[KL.opusId]), name: s(f[KL.name]),
    url: snap?.final.url || s(f[KL.media]), hook: s(f[KL.hook]), caption: s(f[KL.caption]),
    transcript: snap?.final.transcript || s(f[CLIP_TRANSCRIPT]), score: Number(s(f[KL.score])) || 0,
  };
}
/** The clips the pack uses: best first, at least the minimum score, one per OpusClip clip, at most `count`. Pure. */
export function selectClips(clips: PackClip[], minimumScore: number, count: number): PackClip[] {
  const byId = new Map<string, PackClip>();
  for (const c of clips) { const k = c.clipId || c.recordId; const old = byId.get(k); if (!old || (!old.transcript && c.transcript)) byId.set(k, c); }
  const picked = [...byId.values()].filter((c) => c.score >= minimumScore).sort((a, b) => b.score - a.score).slice(0, count);
  if (!picked.length) throw new PermanentError('Approve at least one qualifying clip before generating this distribution pack.');
  if (picked.some((c) => !c.transcript || !http(c.url))) throw new PermanentError('Every selected clip needs its actual transcript and valid media URL before generating.');
  return picked;
}
export function distributionPrompt(specs: Spec[], context: Record<string, unknown>): string {
  return `You are Dulcy's content distribution editor. Generate only the outputs listed in OUTPUT SPECS. Do not create any unselected platform or output type. Return valid JSON only with one top-level key named drafts containing a non-empty array.

For clip-scoped outputs, create the requested platform row for each supplied clip and preserve that clip's recordId and media URL. For long-form outputs, use an empty clipRecordId. Every draft object must contain exactly: clipRecordId, platform, outputType, title, body, mediaUrl. Platform and outputType must exactly match OUTPUT SPECS. Use the actual video transcript and the actual selected clip transcripts as factual authority. Title, description, script and existing captions are secondary labels or drafts, never independent evidence for metrics, results, quotes, promises, or facts. Resolve any disagreement in favor of the actual transcripts. If a title contains a metric absent from the transcripts, do not repeat it. Clip-scoped posts must accurately describe that specific clip, not another clip or a broader unsupported parent claim. Use only evidence in the supplied context. Do not invent results, quotes, statistics, links, assets, giveaways, or client facts. Do not include markdown fences.

X / TWITTER VOICE AND SOP:
- Write as Alexander Woung (@alexwoung), not as a generic brand or content marketer.
- The purpose of X is fast ideas + a different angle + proof: sharpen thinking, test hooks, find winning angles, and turn winners into larger content.
- Match Alexander's observed voice: blunt, direct, compact, conversational, confident, occasionally lowercase, and willing to make a sharp comparison. It should sound typed by a founder, not polished by a corporate copywriter.
- Strong examples of the voice are: a clear contrast, an earned opinion, a specific bottleneck, a short reaction to proof, or a direct question.
- Never write generic tip-list filler, motivational-speaker language, engagement bait, fake controversy, AI-sounding transitions, hashtags, or unnecessary emojis.
- Do not over-explain. The first line must work alone, and the post must be interesting by line 3.
- Standalone Value Posts should normally fit within 280 characters. Prefer one strong idea over multiple weak ideas.
- Create one strong Value Post: choose a sharp opinion, specific earned lesson, proof/reaction, one-liner/pulse check, or compact story angle only as supported by the actual transcripts.
- A proof/case-study post may use a metric or result only when it appears in CONTENT CONTEXT. Format it as receipt + brief reaction + takeaway.
- Use a personal story only when the source contains a real situation, tension, and lesson. Keep the ending clean.
- Use a giveaway format only when CONTENT CONTEXT contains a real asset that can actually be delivered. Never invent a giveaway.
- A Thread should contain 3-6 short posts, each useful on its own, clearly separated with numbered labels such as "1/" and "2/". Do not stretch a single idea into filler.
- Titles are internal review labels, not text to publish. Keep each title short and descriptive.
- The operating cadence is 3-5 solid posts per week, Monday-Friday. Consistency and value matter more than trying to force one viral moment.
- Across an ongoing content mix, favor proof/case studies when supported, then personal stories, with occasional value posts, one-liners, or genuine giveaways. For this individual source, choose only formats supported by its evidence.

LINKEDIN VOICE AND SOP:
- Write as Alexander Woung for a professional audience that may be validating him after finding him through cold email, X, YouTube, Instagram, a referral, or search. LinkedIn is part of the trust funnel.
- LinkedIn is not X. Keep the post short, clean, straightforward, lead-focused, and credible. The goal is not to be the funniest person; it is to be the person the reader trusts.
- Every post must deliver real value and clarity. Use one point, one stance, and one clear takeaway. Do not turn a post into a blog or a generic list of 12 tips.
- Choose only one of three formats supported by CONTENT CONTEXT:
  1. Giveaway: a pain- or curiosity-led hook, three specific value bullets, real proof if available, and a CTA to comment a word and connect. Use this only when a genuinely valuable asset exists and can actually be delivered. Never invent an asset or recycled PDF.
  2. Story: a real moment, mistake or tension, lesson, and clean takeaway. A CTA is optional. Write it like a lesson, not a journal entry.
  3. Value post: teach one specific lesson with a clear stance and practical takeaway. Favor topics such as offer positioning, outreach bottlenecks, specific mistakes, or useful frameworks when supported by the source.
- The first two lines must establish the pain, curiosity, tension, or contrarian stance. Avoid vague openings, corporate throat-clearing, and AI-sounding transitions.
- Use short paragraphs with whitespace. Keep bullets tactical and specific. Do not use hashtags, fake vulnerability, invented dialogue, unsupported proof, or engagement bait.
- When CONTENT CONTEXT includes a clip or relevant media URL, preserve it in mediaUrl. Media should feel real: a video, personal photo, result screenshot, or simple one-idea graphic, not a generic template.
- Rough ongoing mix: about 75% of LinkedIn posts should use relevant media and 25% may be text-only. Do not invent a media URL when none is supplied.
- Titles are internal review labels, not copy to publish. Keep them short and descriptive.

OUTPUT SPECS:
${JSON.stringify(specs)}

CONTENT CONTEXT:
${JSON.stringify(context)}`;
}
/** The model's text answer (Responses API). Pure. */
export function answerText(answer: any): string {
  // No dashes in any post (Alex 2026-12-11).
  if (typeof answer?.output_text === 'string' && answer.output_text) return noDashes(answer.output_text);
  for (const o of Array.isArray(answer?.output) ? answer.output : []) for (const c of Array.isArray(o?.content) ? o.content : []) if (c?.type === 'output_text' && c.text) return noDashes(String(c.text));
  return '';
}
export interface DraftOut { clipRecordId: string; platform: string; outputType: string; title: string; body: string; mediaUrl: string }
/** n8n's forgiving parse: fences stripped, the first JSON object or array, the drafts array found anywhere. Pure. */
export function parseDrafts(text: string): DraftOut[] {
  const t = text.replace(/```(?:json)?/gi, '').trim();
  const tryParse = (x: string) => { try { return JSON.parse(x); } catch { return undefined; } };
  let j = tryParse(t);
  if (j === undefined) { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a >= 0 && b > a) j = tryParse(t.slice(a, b + 1)); }
  if (j === undefined) { const a = t.indexOf('['), b = t.lastIndexOf(']'); if (a >= 0 && b > a) j = tryParse(t.slice(a, b + 1)); }
  const isDraft = (x: any) => x && typeof x === 'object' && (x.platform || x.outputType || x.output_type) && (x.body || x.copy || x.caption);
  const find = (x: any, depth = 0): any[] | null => {
    if (depth > 5 || !x || typeof x !== 'object') return null;
    if (Array.isArray(x)) return x.some(isDraft) ? x : null;
    if (Array.isArray(x.drafts)) return x.drafts;
    for (const v of Object.values(x)) { const r = find(v, depth + 1); if (r) return r; }
    return null;
  };
  const arr = find(j);
  if (!arr?.length) throw new PermanentError(`AI returned no usable distribution drafts. AI response preview: ${text.slice(0, 900)}`);
  return arr.filter((x) => x && typeof x === 'object').map((x: any) => ({
    clipRecordId: String(x.clipRecordId ?? '').trim(), platform: String(x.platform ?? '').trim(), outputType: String(x.outputType ?? x.output_type ?? '').trim(),
    title: String(x.title ?? '').trim(), body: String(x.body ?? x.copy ?? x.caption ?? '').trim(), mediaUrl: String(x.mediaUrl ?? x.media_url ?? '').trim(),
  }));
}
/** The Content Distribution rows to create (n8n's checks and messages). `existing` = Deduplication Keys already there. Pure. */
export function buildRecords(p: { parentId: string; channel: string; specs: Spec[]; clips: PackClip[]; drafts: DraftOut[]; existing: Set<string>; allowedMedia: string[] }): { records: Record<string, unknown>[]; covered: number } {
  const key = (sp: { platform: string; outputType: string }, clip?: string) => `${p.parentId}|${clip ?? 'long-form'}|${sp.platform}|${sp.outputType}`;
  const expected = new Set<string>();
  for (const sp of p.specs) if (sp.scope === 'clip') for (const c of p.clips) expected.add(key(sp, c.recordId)); else expected.add(key(sp));
  const byId = new Map(p.clips.map((c) => [c.recordId, c]));
  const seen = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (const d of p.drafts) {
    const sp = p.specs.find((x) => x.platform === d.platform && x.outputType === d.outputType);
    if (!sp) throw new PermanentError('AI returned an unselected platform/output type. Nothing will be written.');
    if (!d.body) throw new PermanentError('AI returned an empty draft body.');
    if (sp.scope === 'clip' && !byId.has(d.clipRecordId)) throw new PermanentError('Clip-scoped draft must reference the exact selected Airtable clip record ID.');
    if (sp.scope === 'long-form' && d.clipRecordId) throw new PermanentError('Long-form draft unexpectedly references a clip.');
    const k = sp.scope === 'clip' ? key(sp, d.clipRecordId) : key(sp);
    if (!expected.has(k)) throw new PermanentError('Unexpected distribution identity.');
    if (seen.has(k) || p.existing.has(k)) continue;
    seen.add(k);
    let media = d.mediaUrl;
    if (sp.scope === 'clip') media = byId.get(d.clipRecordId)!.url;
    else if (media && !p.allowedMedia.includes(media)) throw new PermanentError('Draft contains a media URL not in the verified source context.');
    records.push({
      [ITEM]: `${sp.platform} - ${sp.outputType} - ${d.title || 'long-form'}`.slice(0, 250), [DF.parent]: [p.parentId], [DF.channel]: p.channel, [DEDUP]: k,
      [DF.platform]: sp.platform, [DF.outputType]: sp.outputType, [DF.title]: d.title, [DF.body]: d.body, ...(media ? { [DF.media]: media } : {}),
      [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft', [DF.lastError]: '', ...(sp.scope === 'clip' ? { [DF.clip]: [d.clipRecordId] } : {}),
    });
  }
  const missing = [...expected].filter((k) => !seen.has(k) && !p.existing.has(k));
  if (missing.length) throw new PermanentError('AI omitted a required selected output. Nothing will be written.');
  return { records, covered: expected.size };
}

// ---------- the OpusClip schedule (pure) ----------
export interface ScheduleIn { platform: string; channel: string; title: string; body: string; publishAt: string; clipIdent: string; accounts: { postAccountId: string; subAccountId: string }[]; now: number }
/** The OpusClip publish-schedules body, or why not (n8n's checks). Pure. */
export function scheduleBody(x: ScheduleIn): { body: Record<string, unknown> } | { error: string } {
  const m = /^(P?[A-Za-z0-9]+)\.([A-Za-z0-9]+)$/.exec(x.clipIdent);
  if (!m) return { error: 'The linked Content Clip is missing a valid OpusClip Clip ID.' };
  if (x.platform !== 'Instagram' && x.platform !== 'YouTube') return { error: 'Only Instagram and YouTube Shorts are scheduled through OpusClip.' };
  const acc = ACCOUNTS[x.channel];
  if (!acc) return { error: 'Choose Alex Woung or Alex Woung Raw as the channel.' };
  const t = Date.parse(x.publishAt);
  if (!Number.isFinite(t) || t <= x.now) return { error: 'The time passed before it was scheduled. Pick a new time.' };
  const want = acc[x.platform as 'Instagram' | 'YouTube'];
  const found = x.accounts.find((a) => a.postAccountId === want);
  if (!found) return { error: `The ${x.channel} ${x.platform} account is not connected in OpusClip.` };
  if (x.platform === 'Instagram' && !found.subAccountId) return { error: 'The connected Instagram account is missing its required Opus subAccountId. Reconnect the Instagram account in OpusClip, then try again.' };
  return {
    body: {
      projectId: m[1], clipId: m[2], postAccountId: want, ...(found.subAccountId ? { subAccountId: found.subAccountId } : {}),
      postDetail: { title: x.title, custom: { description: x.body, privacy: 'public' }, mediaType: 'video' }, publishAt: new Date(t).toISOString(),
    },
  };
}

// ---------- the jobs ----------
function airtable(cfg: Config) {
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  return createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
}
const opus = (cfg: Config) => createOpusClip({ apiKey: cfg.opusclipApiKey, baseUrl: cfg.opusclipApiUrl });
const PARENT = [CF.title, CF.ytTitle, CF.description, CF.script, CF.transcript, CF.channel, XF.youtubeUrl, XF.finalAssetUrl, XF.finalFolderUrl, XF.rawFolderUrl,
  XF.clips, XF.distributionChannels, JF.requestedClipCount, JF.minimumClipScore];
const CLIP_READ = [KL.name, KL.opusId, KL.media, KL.hook, KL.caption, KL.score, KL.parent, KL.status, RF.snapshot, CLIP_TRANSCRIPT];

export const contentDistributionStage: Stage = async (ctx) => {
  const at = airtable(ctx.cfg);
  const id = String(ctx.job.record_id);
  const r = await at.get(CONTENT, id, PARENT);
  if (!r) throw new PermanentError(`video ${id} not found in Content`);
  if (ctx.dryRun) return { message: 'Posts: dry run (CONTENT_ENGINE is off), nothing done' };
  const f = r.fields;
  try {
    const channel = s(f[CF.channel]);
    if (!ACCOUNTS[channel]) throw new PermanentError('Choose Alex Woung or Alex Woung Raw in the Content Channel field before generating the distribution pack.');
    const wanted = list(f[XF.distributionChannels]);
    if (!wanted.length) throw new PermanentError('Choose at least one Distribution Channel before generating the distribution pack.');
    const specs = specsFor(wanted, channel);
    if (!specs.length) throw new PermanentError('None of the selected Distribution Channels have a configured output mapping.');
    const transcript = s(f[CF.transcript]);
    if (!transcript) throw new PermanentError('The actual parent video transcript is required before generating distribution drafts.');
    const count = Math.max(1, Math.min(50, Math.round(Number(s(f[JF.requestedClipCount])) || 3)));
    const minScore = Math.max(0, Math.min(100, Math.round(s(f[JF.minimumClipScore]) === '' ? 85 : Number(s(f[JF.minimumClipScore])) || 0)));
    const linked = ids(f[XF.clips]);
    const rows = linked.length ? await at.list(CLIPS, `AND(OR(${linked.slice(0, 100).map((x) => `RECORD_ID()='${x}'`).join(',')}),{Clip Status}='Approved')`, CLIP_READ, 100) : [];
    const needClips = specs.some((x) => x.scope === 'clip');
    const clips = needClips ? selectClips(rows.filter((x) => ids(x.fields[KL.parent]).includes(id)).map(packClipOf), minScore, count) : [];
    const youtubeUrl = s(f[XF.youtubeUrl]);
    const videoUrl = [youtubeUrl, s(f[XF.finalAssetUrl]), s(f[XF.finalFolderUrl]), s(f[XF.rawFolderUrl])].find(http) ?? '';
    const context = {
      parentRecordId: id, contentChannel: channel, title: s(f[CF.ytTitle]) || s(f[CF.title]) || id, description: s(f[CF.description]), script: s(f[CF.script]),
      youtubeUrl, videoUrl, transcript, clips: clips.map((c) => ({ recordId: c.recordId, clipId: c.clipId, name: c.name, url: c.url, hook: c.hook, caption: c.caption, transcript: c.transcript, score: c.score })),
      requestedChannels: wanted, specs, minimumScore: minScore, requestedCount: count,
    };
    const ai = createOpenAIClient({ tag: { agent: 'Sienna', job: 'distribution posts' }, apiKey: ctx.cfg.openAiApiKey, model: MODEL, baseUrl: ctx.cfg.openAiBaseUrl });
    const answer = await ctx.paid({ callKey: 'drafts', provider: 'openai', units: 1, run: () => ai.responses({ model: MODEL, input: distributionPrompt(specs, context) }, 600_000), dryRunResult: () => ({}) });
    const drafts = parseDrafts(answerText(answer));
    const existing = new Set((await at.list(DISTRIBUTION, `LEFT({Deduplication Key},${id.length + 1})="${id}|"`, [DEDUP], 500)).map((x) => s(x.fields[DEDUP])));
    const { records } = buildRecords({ parentId: id, channel, specs, clips, drafts, existing, allowedMedia: [youtubeUrl, videoUrl, ...clips.map((c) => c.url)].filter(Boolean) });
    for (const rec of records) await at.create(DISTRIBUTION, rec);
    const message = records.length ? 'Distribution drafts created for approval.' : 'Distribution drafts were already created for approval.';
    await at.update(CONTENT, id, { [XF.distributionStatus]: 'Drafts Ready', [XF.message]: message, [XF.error]: '' });
    _resetContentCache();
    return { message, created: records.length };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 1000);
    await at.update(CONTENT, id, { [XF.error]: `Generate posts failed: ${msg}`, [XF.message]: `Generate posts failed: ${msg}` }).catch(() => {});
    _resetContentCache();
    throw e;
  }
};

/** True while n8n's own hourly scheduler is still on (both running could post a draft twice). Unknown = true. */
export async function n8nSchedulerOn(cfg: Config, fetchImpl?: typeof fetch): Promise<boolean> {
  if (!cfg.n8nApiKey) return true;
  try { const wf = await n8nClient(cfg.n8nBaseUrl, cfg.n8nApiKey, fetchImpl).get(N8N_SCHEDULER); return wf?.active !== false; } catch { return true; }
}

const SCHEDULE_FORMULA = `AND({Approval Status}='Approved',OR({Publishing Status}='Draft',{Publishing Status}=''),{Scheduled At}!='',{External Post ID}='',OR({Platform}='Instagram',{Platform}='YouTube'))`;
export const contentScheduleStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  const at = airtable(cfg);
  const rows = await at.list(DISTRIBUTION, SCHEDULE_FORMULA, [DF.clip, DF.platform, DF.channel, DF.title, DF.body, DF.scheduledAt, DF.parent], 500);
  if (!rows.length) return { message: 'nothing to schedule', scheduled: 0 };
  if (ctx.dryRun) return { message: `Scheduling: dry run, ${rows.length} posts waiting, nothing sent` };
  if (await n8nSchedulerOn(cfg)) throw new PermanentError('n8n\'s "Schedule Approved Social Posts" is still on. Turn it off in n8n first so a post is never sent twice; nothing was sent.');
  const op = opus(cfg);
  const accounts = await op.socialAccounts();
  let scheduled = 0, held = 0;
  for (const d of rows) {
    const f = d.fields;
    const clipIds = ids(f[DF.clip]);
    const refuse = async (error: string) => { held++; await at.update(DISTRIBUTION, d.id, { [DF.approval]: 'Needs Review', [DF.lastError]: error.slice(0, 5000) }); };
    if (clipIds.length !== 1) { await refuse('The post must be linked to exactly one clip.'); continue; }
    const c = await at.get(CLIPS, clipIds[0], [KL.opusId, KL.parent, KL.status, RF.snapshot]);
    if (!c) { await refuse('The linked clip was not found.'); continue; }
    if (s(c.fields[KL.status]) === 'Rejected') { await refuse('The clip was rejected; this post was not scheduled.'); continue; }
    const snap = currentReview({ id: c.id, snapshot: s(c.fields[RF.snapshot]), opusId: s(c.fields[KL.opusId]), parents: ids(c.fields[KL.parent]) });
    const built = scheduleBody({
      platform: s(f[DF.platform]), channel: s(f[DF.channel]), title: s(f[DF.title]), body: s(f[DF.body]), publishAt: s(f[DF.scheduledAt]),
      clipIdent: snap ? `${snap.projectId}.${snap.final.clipId}` : s(c.fields[KL.opusId]), accounts, now: Date.now(),
    });
    if ('error' in built) { await refuse(built.error); continue; }
    // Claimed first: from here a crash or a timeout leaves it "Publishing", never picked again, never sent twice.
    await at.update(DISTRIBUTION, d.id, { [DF.publishing]: 'Publishing', [DF.lastError]: 'Sending to OpusClip…' });
    let scheduleId = '';
    try { scheduleId = await op.schedule(built.body); }
    catch (e) {
      if (e instanceof PermanentError) { // OpusClip said no: it was not scheduled; back to Alex.
        held++;
        await at.update(DISTRIBUTION, d.id, { [DF.publishing]: 'Draft', [DF.approval]: 'Needs Review', [DF.lastError]: String(e.message).slice(0, 5000) });
        continue;
      }
      scheduleId = '';
    }
    if (scheduleId) { scheduled++; await at.update(DISTRIBUTION, d.id, { [DF.publishing]: 'Scheduled', [DF.externalId]: scheduleId, [DF.lastError]: '' }); }
    else { held++; await at.update(DISTRIBUTION, d.id, { [DF.lastError]: 'OpusClip did not confirm. Check its schedule before trying again (it may already be scheduled).' }); }
  }
  _resetContentCache();
  return { message: `${scheduled} scheduled in OpusClip, ${held} need a look`, scheduled, held };
};

/** Every hour (CONTENT_ENGINE=on): approved posts with a time go to OpusClip (n8n's hourly scheduler). */
export async function contentScheduleTick(db: Db, cfg: Config): Promise<string> {
  const { contentEngineOn, startContentJob } = await import('./contentJobs.js');
  if (!contentEngineOn(cfg) || !cfg.opusclipApiKey) return 'off';
  return startContentJob(db, 'content.schedule', SCHEDULE_RECORD, { auto: true }, 'hourly OpusClip schedule');
}

// ---------- clip review, in HQ (pure + one write) ----------
/** The OpusClip render checked the way n8n checked it ("freshMedia"). Pure. */
export function freshMedia(x: any, projectId: string, finalClipId: string, nonce: string): Snapshot['final'] {
  if (!x || String(x.id ?? '') !== `${projectId}.${finalClipId}` || (x.projectId && String(x.projectId) !== projectId)) throw new PermanentError('Wrong rendered clip.');
  if (x.renderAsVideoFile?.pending !== false) throw new RetryableError('OpusClip has not finished rendering this copy yet. Try again in a few minutes.'); // 2026-12-10: a render in progress is a wait, not a hold
  const text = String(x.text ?? '').trim();
  if (!text) throw new PermanentError('OpusClip returned no transcript for this copy.');
  const url = String(x.uriForExport ?? '');
  if (url.length > 16_384 || /[\s\\#]/.test(url)) throw new PermanentError('Invalid media URL.');
  if (!url.startsWith('https://signed-ext.cdn.opus.pro/') || !url.includes(`/${projectId}/c.${finalClipId}/`)) throw new PermanentError('Wrong media origin/path.');
  return { clipId: finalClipId, reviewGeneration: nonce, renderReady: true, url, transcript: text };
}
export interface EngineReviewDeps { at: { get: (t: string, id: string, f: string[]) => Promise<AirtableRecord | null>; update: (t: string, id: string, f: Record<string, unknown>) => Promise<void> }; cfg: Pick<Config, 'opusclipApiKey' | 'opusclipApiUrl'>; by: string; fetchImpl?: typeof fetch }
/**
 * One final clip, in HQ (Alex is the owner, so no signed request is needed): "Get the current copy" reads it from
 * OpusClip; Approve / Request changes record the decision. The snapshot on the clip is the record; the version
 * check stops two decisions on the same copy.
 */
export async function reviewClipEngine(d: EngineReviewDeps, clipId: string, verb: 'refresh' | 'approve' | 'changes', finalClipIdIn?: string): Promise<{ status: number; error?: string; name: string; finalClipId: string; parentId: string }> {
  const read = async () => d.at.get(CLIPS, clipId, [KL.name, KL.opusId, KL.parent, RF.snapshot]);
  const raw = await read();
  if (!raw) return { status: 404, error: 'clip not found', name: '', finalClipId: '', parentId: '' };
  const f = raw.fields;
  const clip = { id: clipId, snapshot: s(f[RF.snapshot]), opusId: s(f[KL.opusId]), parents: ids(f[KL.parent]) };
  const name = s(f[KL.name]) || 'Untitled clip';
  const original = /^(P[A-Za-z0-9]+)\.([A-Za-z0-9]+)$/.exec(clip.opusId);
  const finalClipId = String(finalClipIdIn ?? defaultFinalClipId(clip)).trim();
  const out = (status: number, error?: string) => ({ status, ...(error ? { error } : {}), name, finalClipId, parentId: clip.parents[0] ?? '' });
  if (!original || clip.parents.length !== 1 || !/^[A-Za-z0-9]+$/.test(finalClipId)) return out(409, 'Choose the exact final clip ID within this original project.');
  const snap = currentReview(clip);
  if (clip.snapshot && !snap) return out(409, 'Review snapshot is inconsistent. Reconcile it before requesting changes.');
  const parent = await d.at.get(CONTENT, clip.parents[0], [XF.shortProjectId]);
  if (!parent || s(parent.fields[XF.shortProjectId]) !== original[1]) return out(409, 'This clip is not from the video\'s current OpusClip project.');
  let next: Record<string, unknown>;
  if (verb === 'refresh') {
    let final: Snapshot['final'];
    try { final = freshMedia(await createOpusClip({ apiKey: d.cfg.opusclipApiKey, baseUrl: d.cfg.opusclipApiUrl, fetchImpl: d.fetchImpl }).exportable(`${original[1]}.${finalClipId}`), original[1], finalClipId, randomUUID()); }
    catch (e) { return out(e instanceof RetryableError ? 503 : 409, String((e as Error).message)); }
    next = { id: clipId, parentId: clip.parents[0], projectId: original[1], originalClipId: original[2], mode: 'current-render-v1', version: (snap?.version ?? 0) + 1, status: 'Needs Review', final };
  } else {
    if (!snap || snap.final.clipId !== finalClipId) return out(409, 'Refresh and review this selected copy before deciding.');
    if (verb === 'approve') {
      if (snap.status !== 'Needs Review') return out(409, snap.status === 'Approved' ? 'This copy is already approved.' : 'Get the current copy again before approving.');
      if (!snap.final.transcript || !/^https:\/\//.test(snap.final.url)) return out(409, 'Ready media and transcript required.');
      next = { ...snap, status: 'Approved', version: snap.version + 1, approval: { projectId: snap.projectId, clipId: snap.final.clipId, reviewGeneration: snap.final.reviewGeneration, actor: `hq:${d.by}` } };
    } else next = { ...snap, status: 'Rejected', version: snap.version + 1, approval: null };
  }
  // Nothing changed since the read (another decision on the same copy wins; this one stops).
  const again = await read();
  if (s(again?.fields[RF.snapshot]) !== clip.snapshot) return out(409, 'Another review changed this clip. Refresh and try again.');
  const fin = (next as any).final as Snapshot['final'];
  await d.at.update(CLIPS, clipId, { [KL.media]: fin.url, [CLIP_TRANSCRIPT]: fin.transcript ?? '', [KL.status]: String(next.status), [RF.snapshot]: JSON.stringify(next) });
  _resetContentCache();
  return out(200);
}
