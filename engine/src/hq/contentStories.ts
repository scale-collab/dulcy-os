// Instagram Story sequences in HQ (Alex 2026-12-06: "we need to build that"; "5-6 days of the week not
// all 7"; frames "4-5 is okay"). Each main-channel video gets its share of the week's sequences:
// Story Sequences Per Week (Settings, Alex Woung: 6) split over Videos Per Week (2) = 3 per video.
// They start on the publish day and take the next free days (Friday off since 2026-12-10, was Sunday; days another video's stories use are skipped).
// Making them: one Content Story Sequences row per day (Draft → Generating), then the existing n8n
// "[Content OS] Generate Instagram Story Sequence" webhook writes the frames (copy, time, an approved
// Frame.io photo not reused that week) and marks the sequence Needs Review. With CONTENT_ENGINE=on the engine job
// content.story does it instead (contentStoryJob.ts, step 4 of the move, 2026-12-07). Alex approves each one in HQ;
// since 2026-12-10 Sienna posts each approved frame at its time (hq/storyPoster.ts, once IG_USER_ID and
// IG_ACCESS_TOKEN are set). Until then Alex posts it from his phone and presses "Posted".
// When: "Approve & post everywhere" on a main video makes them (once), or the "Make story sequences" button.
// Nothing here posts anything.
import type { Db } from '../db/pool.js';
import type { AirtableRecord } from '../providers/airtable.js';
import type { HqAirtable } from './decisions.js';
import { CF, CONTENT, SETTINGS } from '../agents/sienna.js';
import { SF, XF, _resetContentCache } from './content.js';
import { STUCK_MINUTES, callHook, minutesSince, type ContentEngine, type HookCfg } from './contentActions.js';

export const STORY_SEQ = 'tblB0cnjeIlhW2sSj';
export const STORY_FRAMES = 'tblRks0M8xnNa3XPr';
/** Content Story Sequences field IDs (airtable/SCHEMA.md). */
export const SQ = {
  name: 'fldOeDY58FKp0zUWC', parent: 'fldr0vb0zRN48ZnTL', date: 'flddb77cwRu3smrh7', channel: 'fld3rYpkKvfF9ygzN', mode: 'fldppXKULqgcu2Ogf',
  framework: 'fldTyns5XOze4Nd0m', frames: 'fldCvpJpJ4tqbmuYv', status: 'fldOxWGwPocopZSRq', brief: 'fldKqH5zYqbfsop7q', generate: 'fldgDubOXsbSfFyd4',
  approve: 'fldl9wYDrsLe8GlC9', notes: 'fld7hCtXj44m3NjGP', error: 'fld1VxtiLJnsTB1rU', frameLinks: 'fldSn28Wi98a7grz1',
  /** CTA Asset URL (2026-12-10): the Google Doc the story's CTA sends. */
  asset: 'fldnF5nzV8aoo1Ptv',
} as const;
/** Content Story Frames field IDs. */
export const FR = {
  name: 'fldvGmH6FpnoaATp8', sequence: 'fld5eMYBsNBS93iU6', number: 'fldcirMAvMuIRtrhD', role: 'flddi5I5r0oLyotvs', copy: 'fldW9CGE1B1G5osgG',
  photo: 'fldxxOFQ7CVsGWHFJ', image: 'fld3yZXO98zJxf2Kv', interactive: 'fldgKh7PGR39s0ZX7', cta: 'fldkOtBuazFwU9vqH', at: 'fldjQkw2ckTnqItii', status: 'fldyyFcOaQp90LjqS',
} as const;
/** Settings: Story Sequences Per Week / Story Frames Per Sequence (set 2026-12-06 on Alex Woung: 6 and 5). */
export const STORY_SF = { perWeek: 'fldJ2susPGF7kdZ7z', frames: 'fld0JFUg8FL3qrRFe' } as const;
/** Content Channels → its story sequences. */
export const CF_STORIES = 'fldWz58Mr6ETl0w3r';
/** Stories are for the main Instagram (@alexander.woung) only (Alex 2026-12-06). */
export const STORY_CHANNEL = 'Alex Woung';
/** Frameworks from Alex's "Story Sequences" doc, rotated so the week is not one shape. */
export const FRAMEWORKS = ['High Story View', 'Leadflow', 'Results Reveal', 'Problem Agitation', 'Lifestyle Authority', 'RAPIR'] as const;

const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
const isYmd = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x);
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/**
 * The story days for one video. Pure. Changed 2026-12-06 (bug check: a Tue/Wed video got Monday stories, before it
 * was out; a Sunday video got days already past): they start ON the publish day and take the next free days,
 * Friday off (Alex 2026-12-10: "Monday, Tuesday, Wednesday, Thursday, skip Friday, Saturday, Sunday"; was Sunday), skipping days another main video's stories already use (`taken`). Its share: perWeek sequences a week
 * (at most 6) over videosPerWeek videos, rounded up (6 and 2 → 3).
 */
export function storyDates(publishYmd: string, perWeek: number, videosPerWeek: number, taken: ReadonlySet<string> = new Set()): string[] {
  if (!isYmd(publishYmd)) return [];
  const week = Math.max(0, Math.min(6, Math.round(perWeek)));
  if (!week) return [];
  const per = Math.min(6, Math.ceil(week / Math.max(1, Math.round(videosPerWeek) || 1)));
  const out: string[] = [];
  for (let i = 0; i < 21 && out.length < per; i++) {
    const day = addDays(publishYmd, i);
    if (new Date(`${day}T12:00:00Z`).getUTCDay() === 5 || taken.has(day)) continue;
    out.push(day);
  }
  return out;
}

export interface StoryFrame { id: string; number: number; role: string; copy: string; photo: string; image: string; interactive: string; cta: string; at: string; status: string }
export interface StorySeq { id: string; name: string; date: string; status: string; framework: string; approved: boolean; notes: string; error: string; asset: string; frames: StoryFrame[] }

const SEQ_READ = [SQ.name, SQ.parent, SQ.date, SQ.status, SQ.framework, SQ.approve, SQ.notes, SQ.error, SQ.frameLinks, SQ.asset];
const FRAME_READ = [FR.sequence, FR.number, FR.role, FR.copy, FR.photo, FR.image, FR.interactive, FR.cta, FR.at, FR.status];
export function seqOf(r: AirtableRecord, frames: AirtableRecord[]): StorySeq {
  const f = r.fields;
  return {
    id: r.id, name: s(f[SQ.name]), date: s(f[SQ.date]).slice(0, 10), status: s(f[SQ.status]) || 'Draft', framework: s(f[SQ.framework]),
    approved: f[SQ.approve] === true, notes: s(f[SQ.notes]), error: s(f[SQ.error]), asset: /^https:\/\//.test(s(f[SQ.asset])) ? s(f[SQ.asset]) : '',
    frames: frames.filter((x) => ids(x.fields[FR.sequence]).includes(r.id)).map((x) => ({
      id: x.id, number: Number(s(x.fields[FR.number])) || 0, role: s(x.fields[FR.role]), copy: s(x.fields[FR.copy]),
      photo: /^https:\/\//.test(s(x.fields[FR.photo])) ? s(x.fields[FR.photo]) : '', image: /^https:\/\//.test(s(x.fields[FR.image])) ? s(x.fields[FR.image]) : '', interactive: s(x.fields[FR.interactive]), cta: s(x.fields[FR.cta]),
      at: s(x.fields[FR.at]), status: s(x.fields[FR.status]),
    })).sort((a, b) => a.number - b.number),
  };
}
const byIds = (list: string[]) => `OR(${list.map((x) => `RECORD_ID()='${x}'`).join(',')})`;

/** The video's story sequences with their frames (HQ video page). */
export async function storiesOf(at: Pick<HqAirtable, 'get' | 'list'>, videoId: string): Promise<StorySeq[]> {
  const v = await at.get(CONTENT, videoId, [CF_STORIES]);
  const seqIds = ids(v?.fields[CF_STORIES]).slice(0, 30);
  if (!seqIds.length) return [];
  const seqs = await at.list(STORY_SEQ, byIds(seqIds), SEQ_READ, 30);
  const frameIds = seqs.flatMap((x) => ids(x.fields[SQ.frameLinks])).slice(0, 100);
  const frames = frameIds.length ? await at.list(STORY_FRAMES, byIds(frameIds), FRAME_READ, 100) : [];
  return seqs.map((x) => seqOf(x, frames)).filter((x) => !/^test\b|\btest$/i.test(x.name)).sort((a, b) => a.date.localeCompare(b.date));
}

export interface StoryDeps { at: Pick<HqAirtable, 'get' | 'list' | 'create' | 'update'>; db: Db; cfg: HookCfg; fetchImpl?: typeof fetch; by: string; now?: number; engine?: ContentEngine }
/**
 * Start the writer for one sequence: the engine job content.story when CONTENT_ENGINE=on (step 4, 2026-12-07),
 * else the n8n webhook. ok = it started.
 */
export async function startWriter(d: StoryDeps, seqId: string, videoId: string): Promise<{ ok: boolean; status: number; via: string }> {
  if (d.engine) {
    const r = await d.engine.start('content.story', seqId, { video: videoId }).catch(() => 'failed');
    return { ok: r === 'queued' || r === 'already_active', status: r === 'queued' || r === 'already_active' ? 200 : 0, via: `engine content.story: ${r}` };
  }
  const res = await callHook(d.cfg, 'story', { sequenceId: seqId, recordId: videoId }, d.fetchImpl).catch(() => ({ status: 0, ok: false, data: null }));
  return { ok: res.ok, status: res.status, via: `n8n HTTP ${res.status}` };
}
export interface StoryResult { status: number; error?: string; message?: string; created?: number }
async function log(db: Db, by: string, action: string, id: string, title: string, changes: { field: string; from: unknown; to: unknown }[]) {
  await db.query(`INSERT INTO hq_content_log (actor, action, record_id, title, changes) VALUES ($1,$2,$3,$4,$5)`, [by, action, id, title.slice(0, 200), JSON.stringify(changes)]);
}

/** Settings for the main channel: sequences a week, frames each (4-6, the n8n flow's range), videos a week. */
export async function storySettings(at: Pick<HqAirtable, 'list'>): Promise<{ perWeek: number; frames: number; videosPerWeek: number }> {
  const rows = await at.list(SETTINGS, `{Channel}='${STORY_CHANNEL}'`, [SF.channel, SF.videosPerWeek, STORY_SF.perWeek, STORY_SF.frames], 1);
  const f = rows[0]?.fields ?? {};
  const n = (k: string, dflt: number) => { const x = Number(s(f[k])); return s(f[k]) !== '' && Number.isFinite(x) ? x : dflt; };
  return { perWeek: n(STORY_SF.perWeek, 6), frames: Math.max(4, Math.min(6, Math.round(n(STORY_SF.frames, 5)))), videosPerWeek: n(SF.videosPerWeek, 2) };
}

/**
 * Make this video's story sequences (once). Main channel only; needs a publish date and something to write
 * from (transcript, script or description). Creates the rows, then starts the n8n writer for each.
 */
export async function makeStories(d: StoryDeps, videoId: string, o: { auto?: boolean } = {}): Promise<StoryResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(videoId)) return { status: 400, error: 'not a content record id' };
  const v = await d.at.get(CONTENT, videoId, [CF.title, CF.channel, XF.publishDate, CF.transcript, CF.script, CF.description, CF_STORIES]);
  if (!v) return { status: 404, error: 'video not found' };
  const title = s(v.fields[CF.title]) || 'Untitled';
  if (s(v.fields[CF.channel]) !== STORY_CHANNEL) return { status: 409, error: 'Story sequences are for the main channel (Alex Woung) only.' };
  if (ids(v.fields[CF_STORIES]).length) return { status: 409, error: 'This video already has story sequences.' };
  const publish = s(v.fields[XF.publishDate]).slice(0, 10);
  if (!isYmd(publish)) return { status: 409, error: 'Set the publish date first: the stories go on that week.' };
  if (![CF.transcript, CF.script, CF.description].some((k) => s(v.fields[k]))) return { status: 409, error: 'The video needs a script, transcript or description to write stories from.' };
  const set = await storySettings(d.at);
  // Days another main video's stories already use (not TEST rows, not failed ones).
  const others = await d.at.list(STORY_SEQ, 'TRUE()', [SQ.name, SQ.date, SQ.channel, SQ.status], 2000);
  const taken = new Set(others.filter((x) => s(x.fields[SQ.channel]) === STORY_CHANNEL && !/^test\b|\btest$/i.test(s(x.fields[SQ.name])) && s(x.fields[SQ.status]) !== 'Failed')
    .map((x) => s(x.fields[SQ.date]).slice(0, 10)).filter(isYmd));
  const dates = storyDates(publish, set.perWeek, set.videosPerWeek, taken);
  if (!dates.length) return { status: 409, error: 'Story Sequences Per Week is 0 in Settings.' };
  let started = 0;
  const made: string[] = [];
  for (const [i, date] of dates.entries()) {
    const framework = FRAMEWORKS[(new Date(`${date}T12:00:00Z`).getUTCDay() + i) % FRAMEWORKS.length];
    const seqId = await d.at.create(STORY_SEQ, {
      [SQ.name]: `${title} · Story ${i + 1}`.slice(0, 200), [SQ.parent]: [videoId], [SQ.date]: date, [SQ.channel]: STORY_CHANNEL,
      [SQ.mode]: 'Evergreen', [SQ.framework]: framework, [SQ.frames]: set.frames, [SQ.status]: 'Generating', [SQ.generate]: true,
    });
    made.push(seqId);
    const res = await startWriter(d, seqId, videoId);
    if (res.ok) started++;
    else await d.at.update(STORY_SEQ, seqId, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: `The story writer did not start (HTTP ${res.status}). Press "Write again".`.slice(0, 500) });
  }
  await log(d.db, d.by, o.auto ? 'stories_auto' : 'stories_make', videoId, title, [{ field: 'Story sequences', from: 0, to: `${made.length} (${dates.join(', ')}), writer started for ${started}` }]);
  _resetContentCache();
  return { status: 200, created: made.length, message: `${made.length} story sequences (${dates.map((x) => new Date(`${x}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })).join(', ')}). ${started === made.length ? 'Being written now; they come back here for your OK.' : `${made.length - started} did not start: see each one.`}` };
}

export type StoryVerdict = 'approve' | 'changes' | 'posted' | 'rewrite';
/** One sequence: approve it (Sienna then posts it at its times), send it back, mark it posted by hand, or write it again. */
export async function decideStory(d: StoryDeps, seqId: string, verdict: StoryVerdict, note = ''): Promise<StoryResult> {
  if (!/^rec[A-Za-z0-9]{14}$/.test(seqId)) return { status: 400, error: 'not a story sequence id' };
  const r = await d.at.get(STORY_SEQ, seqId, SEQ_READ);
  if (!r) return { status: 404, error: 'story sequence not found' };
  const seq = seqOf(r, []);
  const parent = ids(r.fields[SQ.parent])[0] ?? '';
  const frameIds = ids(r.fields[SQ.frameLinks]);
  const setFrames = async (status: string) => { for (const id of frameIds.slice(0, 10)) await d.at.update(STORY_FRAMES, id, { [FR.status]: status }); };
  const done = async (fields: Record<string, unknown>, from: string, to: string, message: string) => {
    await d.at.update(STORY_SEQ, seqId, fields);
    await log(d.db, d.by, `story_${verdict}`, parent || seqId, seq.name, [{ field: 'Story status', from, to }]);
    return { status: 200, message };
  };
  switch (verdict) {
    case 'approve':
      if (!frameIds.length) return { status: 409, error: 'No frames yet: wait for the writer, then Refresh.' };
      if (seq.status === 'Posted') return { status: 409, error: 'Already posted.' };
      await setFrames('Approved');
      return done({ [SQ.approve]: true, [SQ.status]: 'Approved' }, seq.status, 'Approved', 'Approved. Sienna posts each frame at its time once Instagram is connected; until then post it from your phone and press "Posted".');
    case 'changes':
      return done({ [SQ.approve]: false, [SQ.status]: 'Needs Changes', ...(note.trim() ? { [SQ.brief]: note.trim().slice(0, 2000) } : {}) }, seq.status, 'Needs Changes', 'Marked "needs changes". Press "Write again" to redo it with your note.');
    case 'posted':
      if (!seq.approved && seq.status !== 'Approved') return { status: 409, error: 'Approve it first.' };
      await setFrames('Posted');
      return done({ [SQ.status]: 'Posted' }, seq.status, 'Posted', 'Marked as posted.');
    case 'rewrite': {
      if (seq.status === 'Posted') return { status: 409, error: 'Already posted.' };
      if (!parent) return { status: 409, error: 'This sequence has no video.' };
      // A writer that fails in n8n never sets Failed (2026-12-06 bug check): after 15 minutes "Write again" works.
      if (seq.status === 'Generating' && (await minutesSince(d.db, parent, ['stories_make', 'stories_auto', 'story_rewrite'], d.now ?? Date.now())) < STUCK_MINUTES)
        return { status: 409, error: `It is being written now. Refresh in a minute; if it is still not back ${STUCK_MINUTES} minutes after it started, press Write again.` };
      // The writer adds new frames; the old ones are unlinked so the sequence shows only the new set.
      await d.at.update(STORY_SEQ, seqId, { [SQ.frameLinks]: [], [SQ.status]: 'Generating', [SQ.generate]: true, [SQ.approve]: false, [SQ.error]: '' });
      for (const id of frameIds.slice(0, 10)) await d.at.update(STORY_FRAMES, id, { [FR.status]: 'Needs Changes' });
      const res = await startWriter(d, seqId, parent);
      if (!res.ok) await d.at.update(STORY_SEQ, seqId, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: `The story writer did not start (HTTP ${res.status}).` });
      await log(d.db, d.by, 'story_rewrite', parent, seq.name, [{ field: 'Story status', from: seq.status, to: res.ok ? 'Generating' : 'Failed' }]);
      return res.ok ? { status: 200, message: 'Being written again. Refresh in a minute.' } : { status: 502, error: 'The story writer did not start. Try again later.' };
    }
  }
}
