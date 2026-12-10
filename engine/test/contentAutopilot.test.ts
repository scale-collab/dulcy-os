// Content autopilot (Alex 2026-12-09: "right after i upload the video to frame sienna should be able to do the rest";
// clips and posts: "Yes, fully automatic"). Pure parts plus fakes; nothing real is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db/pool.js';
import type { Config } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { CF, CONTENT } from '../src/agents/sienna.js';
import { CLIPS, KL, SF_CC, XF } from '../src/hq/content.js';
import { JF } from '../src/hq/contentJobs.js';
import { AF, AIP_MESSAGE, DF, DISTRIBUTION, MAC_QUEUED, autoStartClips, autopilotEngine, clipStartRefusal, recOf, sheDoesTheRest } from '../src/hq/contentActions.js';
import {
  AUTOPILOT_SINCE_ISO, autoAfterEdit, autoStartEdit, editAlreadySubmitted, clipPattern, patternMisfit, syncPick, wordCount, autopilotClipsAndPosts, autopilotNext, autopilotOn, captionSpelling, clipVerdicts, editStartRefusal, planPostTimes, syncCandidate,
  type AutopilotState, type PlanDraft,
} from '../src/hq/contentAutopilot.js';
import { nyWallToUtc } from '../src/hq/urgentCalls.js';

const ID = 'recAAAAAAAAAAAAAA';
const NOW = Date.parse('2026-12-09T15:00:00Z');
const TODAY = '2026-12-09';

/** A fake engine DB: which autopilot steps already ran, whether the video is approved, and the log written. */
function fakeDb(o: { ran?: string[]; approved?: boolean } = {}) {
  const logs: { actor: string; action: string; changes: unknown[] }[] = [];
  const ran = new Set(o.ran ?? []);
  const db = {
    query: async (sql: string, p: unknown[] = []) => {
      if (/^INSERT INTO hq_content_log/.test(sql)) { logs.push({ actor: String(p[0]), action: String(p[1]), changes: JSON.parse(String(p[4])) }); ran.add(String(p[1])); return { rows: [] }; }
      if (/action IN \('video_approve'/.test(sql)) return { rows: o.approved ? [{ action: 'video_approve' }] : [] };
      if (/SELECT 1 FROM hq_content_log/.test(sql)) return { rows: ran.has(String(p[1])) ? [{ '?column?': 1 }] : [] };
      if (/count\(\*\)/.test(sql)) return { rows: [{ n: logs.filter((l) => l.action === p[1]).length }] };
      if (/FROM hq_content_log/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  } as unknown as Db;
  return { db, logs };
}

test('autopilotOn: needs the engine; CONTENT_AUTOPILOT=off is the stop button (default on)', () => {
  const base = { contentEngine: true, airtableApiKey: 'x' };
  assert.equal(autopilotOn(base), true);
  assert.equal(autopilotOn({ ...base, contentAutopilot: true }), true);
  assert.equal(autopilotOn({ ...base, contentAutopilot: false }), false);
  assert.equal(autopilotOn({ ...base, contentEngine: false }), false);
  const env = { ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' };
  assert.equal(loadConfig(env as NodeJS.ProcessEnv).contentAutopilot, true);
  assert.equal(loadConfig({ ...env, CONTENT_AUTOPILOT: 'off' } as NodeJS.ProcessEnv).contentAutopilot, false);
  assert.equal(autopilotEngine({ engine: { a: 1 }, cfg: { contentAutopilot: false } }), undefined);
  assert.ok(autopilotEngine({ engine: { a: 1 }, cfg: { contentAutopilot: true } }));
  assert.equal(autopilotEngine({ cfg: { contentAutopilot: true } }), undefined);
});

// ---------- A ----------
const found = {
  youtubeUrl: '', finalAsset: '', route: 'OpusClip', channel: 'Alex Woung Raw', message: 'Recording found. Press "Edit full video": Sienna edits it in AI Producer.', action: '',
  publishDate: '2026-12-12', shortProjectId: '', shortState: '', shortSourceId: '', finalId: '', rawFolder: 'https://next.frame.io/project/p/raw',
  decision: 'Approved', stage: 'Scheduled to Record', script: 'x',
};
test('editStartRefusal: starts only for a found recording, nothing edited, date today or later', () => {
  const x = { today: TODAY, already: false };
  assert.equal(editStartRefusal(found, x), '');
  assert.equal(editStartRefusal({ ...found, publishDate: TODAY }, x), '');
  assert.equal(editStartRefusal(found, { ...x, already: true }), 'already');
  assert.match(editStartRefusal({ ...found, youtubeUrl: 'https://youtu.be/x' }, x), /YouTube/);
  assert.match(editStartRefusal({ ...found, finalAsset: 'https://f' }, x), /finished video/);
  assert.match(editStartRefusal({ ...found, route: 'Manual Editor' }, x), /DaVinci/);
  assert.match(editStartRefusal({ ...found, channel: '' }, x), /channel/);
  // The 4 videos started by hand on 2026-12-09 carry the "Edit full video" message: never a second start.
  assert.match(editStartRefusal({ ...found, message: AIP_MESSAGE }, x), /in progress/);
  assert.match(editStartRefusal({ ...found, message: 'Frame.io folders ready. Upload the recording.' }, x), /no recording/);
  assert.match(editStartRefusal({ ...found, shortState: 'Processing', shortProjectId: 'P1' }, x), /clips only/);
  assert.match(editStartRefusal({ ...found, publishDate: '2026-12-08' }, x), /publish date has passed/);
  // No publish date: only a recording uploaded after the autopilot went live.
  assert.match(editStartRefusal({ ...found, publishDate: '' }, { ...x, recordingAt: '2026-12-01T00:00:00Z' }), /no publish date/);
  assert.match(editStartRefusal({ ...found, publishDate: '' }, x), /no publish date/);
  assert.equal(editStartRefusal({ ...found, publishDate: '' }, { ...x, recordingAt: new Date(Date.parse(AUTOPILOT_SINCE_ISO) + 60_000).toISOString() }), '');
});
test('syncCandidate: idea approved, no recording yet, dated today or later (or undated with its Raw folder), not DaVinci', () => {
  const waiting = { ...found, message: 'Frame.io folders ready.' };
  assert.equal(syncCandidate(waiting, TODAY), true);
  assert.equal(syncCandidate(found, TODAY), false);
  assert.equal(syncCandidate({ ...waiting, rawFolder: '' }, TODAY), true, 'dated: the sync finds or makes the folders');
  assert.equal(syncCandidate({ ...waiting, publishDate: '' }, TODAY), true, 'undated with a Raw folder');
  assert.equal(syncCandidate({ ...waiting, publishDate: '', rawFolder: '' }, TODAY), false);
  assert.equal(syncCandidate({ ...waiting, decision: 'Needs Review' }, TODAY), false, 'idea not approved');
  assert.equal(syncCandidate({ ...waiting, youtubeUrl: 'https://youtu.be/x' }, TODAY), false);
  assert.equal(syncCandidate({ ...waiting, publishDate: '2026-12-01' }, TODAY), false);
  assert.equal(syncCandidate({ ...waiting, route: 'Manual Editor' }, TODAY), false);
  assert.equal(syncCandidate({ ...waiting, action: 'Sync Frame.io' }, TODAY), false);
});
test('syncPick: at most 10 a scan, soonest first, the rest in later scans', () => {
  const rows = Array.from({ length: 13 }, (_, i) => ({ id: `rec${String(i).padStart(14, '0')}`, publishDate: i < 3 ? '' : `2026-12-${String(10 + i).padStart(2, '0')}` }));
  const a = syncPick(rows, 10, 0), b = syncPick(rows, 10, 1);
  assert.equal(a.length, 10);
  assert.equal(a[0].publishDate, '2026-12-13');
  assert.ok(b.some((x) => x.publishDate === ''), 'undated ones get their turn');
  assert.deepEqual(syncPick(rows.slice(0, 4), 10, 5).length, 4);
});
test('autoStartEdit: a hand-started video or a past date is left alone (nothing written)', async () => {
  for (const fields of [
    { [CF.title]: 'V', [CF.channel]: 'Alex Woung Raw', [XF.editingRoute]: 'OpusClip', [XF.message]: AIP_MESSAGE, [XF.publishDate]: '2026-12-12', [XF.rawFolderUrl]: 'https://r' },
    { [CF.title]: 'V', [CF.channel]: 'Alex Woung Raw', [XF.editingRoute]: 'OpusClip', [XF.message]: found.message, [XF.publishDate]: '2026-12-01', [XF.rawFolderUrl]: 'https://r' },
  ]) {
    const writes: unknown[] = [];
    const at = { get: async () => ({ id: ID, fields }), update: async (...a: unknown[]) => { writes.push(a); }, list: async () => [] };
    const { db, logs } = fakeDb();
    assert.notEqual(await autoStartEdit({ at: at as any, db, cfg: {} as Config, now: NOW }, ID), 'started');
    assert.equal(writes.length, 0);
    assert.equal(logs.length, 0);
  }
});

test('autoStartEdit: a sync rewrote the message to "Recording found" but Sienna already has the edit task: no second edit', async () => {
  const fields = { [CF.title]: 'V', [CF.channel]: 'Alex Woung Raw', [XF.editingRoute]: 'OpusClip', [XF.message]: found.message, [XF.publishDate]: '2026-12-24', [XF.rawFolderUrl]: 'https://r' };
  const writes: unknown[] = [];
  const at = { get: async () => ({ id: ID, fields }), update: async (...a: unknown[]) => { writes.push(a); }, list: async () => [] };
  const db = { query: async (sql: string) => ({ rows: /hq_agent_tasks/.test(sql) ? [{}] : [] }) } as unknown as Db;
  assert.equal(await autoStartEdit({ at: at as any, db, cfg: {} as Config, now: NOW }, ID), 'already');
  assert.equal(writes.length, 0);
  assert.equal(editAlreadySubmitted(AIP_MESSAGE), true);
  assert.equal(editAlreadySubmitted(found.message), false);
});

// ---------- B ----------
const edited = {
  [CF.title]: 'Pay', [CF.channel]: 'Alex Woung Raw', [CF.ytTitle]: 'T', [XF.youtubeDescription]: 'D', [XF.finalAssetUrl]: 'https://next.frame.io/x', [XF.finalAssetId]: 'f-1',
  [XF.thumbnailStatus]: 'Approved', [XF.publishDate]: '2026-12-16', [XF.youtubeUpload]: 'queued:schedule:2026-12-16T18:00:00.000Z',
};
function engine() {
  const starts: unknown[][] = [];
  return { starts, start: async (...a: unknown[]) => { starts.push(a); return 'queued'; }, active: async () => null };
}
test('clipStartRefusal: once per video, needs the channel and the finished video', () => {
  const r = recOf({ id: ID, fields: edited } as any);
  assert.equal(clipStartRefusal(r), '');
  assert.equal(clipStartRefusal({ ...r, shortProjectId: 'P1' }), 'already');
  assert.equal(clipStartRefusal({ ...r, clipIds: ['recBBBBBBBBBBBBBB'] }), 'already');
  assert.match(clipStartRefusal({ ...r, channel: '' }), /channel/);
  assert.match(clipStartRefusal({ ...r, finalId: '' }), /not synced/);
});
test('sheDoesTheRest with the autopilot: both approvals → the short clips start once, with the defaults', async () => {
  const writes: Record<string, unknown>[] = [];
  const at = { get: async () => ({ id: ID, fields: edited }), update: async (_t: string, _i: string, f: Record<string, unknown>) => { writes.push(f); }, list: async () => [] };
  const { db, logs } = fakeDb({ approved: true });
  const e = engine();
  const msg = await sheDoesTheRest({ at, db, auto: e as any }, ID, NOW);
  assert.match(msg, /Sienna started the short clips/);
  assert.deepEqual(e.starts, [['content.opus_submit', ID, { pass: 'short' }]]);
  // The channel's Settings (no row here = the defaults: 3 a week, score 85).
  assert.deepEqual(writes, [{ [AF.requestedClipCount]: 30, [AF.minimumClipScore]: 0, [XF.distributionChannels]: ['Instagram', 'YouTube Shorts', 'Reddit', 'X / Twitter', 'LinkedIn'] }]);
  assert.equal(logs[0].actor, 'Sienna (autopilot)');
  assert.equal(logs[0].action, 'auto_shortClips');
  // A second approval press: nothing again.
  assert.equal(await sheDoesTheRest({ at, db, auto: e as any }, ID, NOW), '');
  assert.equal(e.starts.length, 1);
});
test('sheDoesTheRest with the autopilot: no clips before the full video is approved, or with the autopilot off', async () => {
  const at = { get: async () => ({ id: ID, fields: edited }), update: async () => {}, list: async () => [] };
  const e = engine();
  await sheDoesTheRest({ at, db: fakeDb({ approved: false }).db, auto: e as any }, ID, NOW);
  await sheDoesTheRest({ at, db: fakeDb({ approved: true }).db }, ID, NOW);
  assert.equal(e.starts.length, 0);
});
test('autoStartClips: every clip OpusClip makes comes in for Sienna (2026-12-10); chosen places kept; clips started by hand are left alone', async () => {
  const writes: unknown[] = [];
  const settings = [{ id: 'recSSSSSSSSSSSSSS', fields: { [SF_CC.channel]: 'Alex Woung Raw', [SF_CC.clipsPerWeek]: 4, [SF_CC.minimumClipScore]: 80 } }];
  const at = { update: async (_t: string, _i: string, f: unknown) => { writes.push(f); }, list: async () => settings };
  const r = { ...recOf({ id: ID, fields: edited } as any), requestedClipCount: 6, minimumClipScore: 90, channels: ['Instagram'] };
  const e = engine();
  await autoStartClips({ at: at as any, db: fakeDb().db, engine: e as any }, r);
  assert.deepEqual(writes, [{ [AF.requestedClipCount]: 30, [AF.minimumClipScore]: 0 }]);
  assert.equal(e.starts.length, 1);
  const e2 = engine();
  assert.equal(await autoStartClips({ at, db: fakeDb().db, engine: e2 as any }, { ...r, shortProjectId: 'P1', shortState: 'Processing' }), '');
  assert.equal(e2.starts.length, 0);
});

// ---------- C ----------
test('captionSpelling: catches the names Sienna fixes, leaves the right ones', () => {
  assert.deepEqual(captionSpelling('Dulcy and EmailBison and Alex Woung, Smartlead, LeadMagic'), []);
  const bad = captionSpelling('At Dulsey we use Email Bison. I am Alex Wong. Lead Magic, Disco Like, Million Verifier, Smart Lead, dulcie');
  for (const want of ['Dulcy', 'EmailBison', 'Alex Woung', 'LeadMagic', 'DiscoLike', 'MillionVerifier', 'Smartlead']) assert.ok(bad.some((b) => b.includes(`(${want})`)), want);
  assert.deepEqual(captionSpelling('a smart lead list'), []);
});
test('clipVerdicts: waits for Sienna, approves only what she passed with the score, skips the rest', () => {
  const c = (id: string, status: string, notes: string, score: number | null) => ({ id, name: id, status, notes, score });
  const v = clipVerdicts([
    c('a', 'Needs Review', 'Sienna QA: passed 17/17 (fixed: none)', 91),
    c('b', 'Needs Review', 'Sienna QA: passed 17/17', 70),
    c('c', 'Proposed', 'Sienna QA: spare', 95),
    c('d', 'Rejected', 'Sienna QA: rejected – silent opening', 90),
    c('e', 'Approved', 'Sienna QA: passed', 88),
    c('f', 'Needs Review', '', 90),
    c('g', 'Needs Review', 'Sienna QA: passed', 99),
  ], 85, new Set(['g']));
  assert.deepEqual(v.approve.map((x) => x.id), ['a']);
  assert.deepEqual(v.approved.map((x) => x.id), ['e']);
  assert.deepEqual(v.wait.map((x) => x.id), ['f']);
  assert.deepEqual(v.skip.map((x) => x.clip.id).sort(), ['b', 'c', 'd', 'g']);
});
test('clipPattern / patternMisfit: only clips like the ones posted before (length, hashtags, caption size)', () => {
  const words = (n: number) => Array.from({ length: n }, () => 'w').join(' ');
  assert.equal(clipPattern([{ transcript: words(60), caption: '#a' }, { transcript: words(80), caption: '#b' }]), null, 'fewer than 3: no pattern yet');
  const p = clipPattern([{ transcript: words(60), caption: 'Cold email tip #coldemail' }, { transcript: words(80), caption: 'x #a #b' }, { transcript: words(100), caption: 'y #sales' }])!;
  assert.deepEqual([p.n, p.minWords, p.maxWords, p.hashtags], [3, 48, 120, true]);
  assert.equal(patternMisfit({ transcript: words(70), caption: 'ok #coldemail' }, p), '');
  assert.match(patternMisfit({ transcript: words(20), caption: 'ok #coldemail' }, p), /20 words spoken; the 3 clips posted before have 48-120/);
  assert.match(patternMisfit({ transcript: words(200), caption: 'ok #coldemail' }, p), /200 words/);
  assert.match(patternMisfit({ transcript: words(70), caption: 'no tags' }, p), /no hashtags/);
  assert.match(patternMisfit({ transcript: words(70), caption: `#a ${'x'.repeat(400)}` }, p), /caption of/);
  assert.equal(patternMisfit({ transcript: words(5), caption: '' }, null), '');
  assert.equal(wordCount('  a b\nc '), 3);
});
test('autoAfterEdit: a finished video found without Sienna\'s task → thumbnail + YouTube details once; not when they ran', async () => {
  const fields = { [CF.title]: 'V', [XF.finalAssetUrl]: 'https://f', [XF.thumbnailStatus]: '' };
  const at = { get: async () => ({ id: ID, fields }) };
  const ranThumb = { query: async (sql: string) => ({ rows: /run_thumbnail/.test(sql) ? [{}] : [] }) } as unknown as Db;
  assert.equal(await autoAfterEdit({ at: at as any, db: ranThumb }, ID), 'already ran');
  const { db } = fakeDb({ ran: ['auto_afterEdit'] });
  assert.equal(await autoAfterEdit({ at: at as any, db }, ID), 'already');
  const approved = { get: async () => ({ id: ID, fields: { ...fields, [XF.thumbnailStatus]: 'Approved' } }) };
  assert.equal(await autoAfterEdit({ at: approved as any, db: fakeDb().db }, ID), 'not needed');
  const withTask = { query: async (sql: string) => ({ rows: /hq_agent_tasks/.test(sql) ? [{ status: 'in_progress' }] : [] }) } as unknown as Db;
  assert.match(await autoAfterEdit({ at: at as any, db: withTask }, ID), /edit task/);
  const f = fakeDb();
  assert.equal(await autoAfterEdit({ at: at as any, db: f.db }, ID), 'started');
  assert.equal(f.logs[0].action, 'auto_afterEdit');
});
const draft = (id: string, platform: string, outputType = 'Post', extra: Partial<PlanDraft> = {}): PlanDraft =>
  ({ id, platform, outputType, approval: 'Needs Review', publishing: 'Draft', postUrl: '', canSchedule: /^(Instagram|YouTube)$/.test(platform), ...extra });
test('planPostTimes: the Content Center times, never before the publish date, one per lane per day', () => {
  const drafts = [draft('ig1', 'Instagram', 'Reel'), draft('ig2', 'Instagram', 'Reel'), draft('ig3', 'Instagram', 'Reel'), draft('ig4', 'Instagram', 'Reel'),
    draft('yt1', 'YouTube', 'Short'), draft('x1', 'X'), draft('li1', 'LinkedIn'), draft('rd1', 'Reddit'), draft('bl1', 'Framer', 'Blog Post'), draft('nl1', 'Email', 'Newsletter'),
    draft('done', 'Instagram', 'Reel', { publishing: 'Scheduled' }), draft('no', 'X', 'Post', { approval: 'Rejected' })];
  const taken = new Map([['YouTube|Alex Woung Raw', new Set(['2026-12-17'])]]);
  const plan = planPostTimes(drafts, { publishDate: '2026-12-16', today: TODAY, clipsPerWeek: 3, channel: 'Alex Woung Raw', taken });
  const by = Object.fromEntries(plan.map((p) => [p.id, p]));
  const at = (id: string) => (by[id] as { iso: string; ymd: string });
  // 3 a week from the day after the publish date: +1, +3, +5, then +8.
  assert.deepEqual(['ig1', 'ig2', 'ig3', 'ig4'].map((i) => at(i).ymd), ['2026-12-17', '2026-12-19', '2026-12-21', '2026-12-24']);
  assert.equal(at('ig1').iso, nyWallToUtc('2026-12-17', '11:30').toISOString());
  // YouTube at 13:00; its first day was taken in the lane, so the next free day.
  assert.equal(at('yt1').ymd, '2026-12-18');
  assert.equal(at('yt1').iso, nyWallToUtc('2026-12-18', '13:00').toISOString());
  assert.equal(by.x1.kind, 'mac');
  assert.equal(by.li1.kind, 'mac');
  assert.equal(by.rd1.kind, 'reddit');
  assert.equal(by.bl1.kind, 'hold');
  assert.equal(by.nl1.kind, 'hold');
  assert.equal(by.done.kind, 'skip');
  assert.equal(by.no.kind, 'skip');
  for (const p of plan) if ('ymd' in p) assert.ok(p.ymd > '2026-12-16', `${p.id} is after the publish date`);
  // A publish date in the past: from today (tomorrow first).
  const late = planPostTimes([draft('ig', 'Instagram', 'Reel')], { publishDate: '2026-12-01', today: TODAY, clipsPerWeek: 3, channel: 'Alex Woung', taken: new Map() });
  assert.equal((late[0] as { ymd: string }).ymd, '2026-12-10');
});
test('autopilotClipsAndPosts: never for a past video whose clips the autopilot did not start', async () => {
  const at = { get: async () => ({ id: ID, fields: { ...edited, [XF.publishDate]: '2026-12-01' } }), update: async () => { throw new Error('write'); }, list: async () => { throw new Error('list'); } };
  assert.equal(await autopilotClipsAndPosts({ at: at as any, db: fakeDb().db, cfg: {} as Config, now: NOW }, ID), 'not started by the autopilot');
});
test('autopilotClipsAndPosts: waits while Sienna has not checked every clip', async () => {
  const video = { ...edited, [XF.shortJobState]: 'Clips Ready', [XF.shortProjectId]: 'P1', [XF.clips]: ['recCCCCCCCCCCCCCC'] };
  const at = {
    get: async () => ({ id: ID, fields: video }), update: async () => { throw new Error('no write expected'); },
    list: async (t: string) => (t === CLIPS ? [{ id: 'recCCCCCCCCCCCCCC', fields: { [KL.name]: 'c', [KL.status]: 'Needs Review', [KL.notes]: '', [KL.score]: 92, [KL.parent]: [ID] } }] : []),
  };
  const { db } = fakeDb({ ran: ['auto_shortClips'], approved: true });
  assert.match(await autopilotClipsAndPosts({ at: at as any, db, cfg: {} as Config, now: NOW }, ID), /waiting for Sienna's check of 1 clip/);
});
test('autopilotClipsAndPosts: written posts are approved and timed; Reddit, Blog and a misspelled post wait', async () => {
  const D = ['recD1AAAAAAAAAAAA', 'recD2AAAAAAAAAAAA', 'recD3AAAAAAAAAAAA', 'recD4AAAAAAAAAAAA', 'recD5AAAAAAAAAAAA'];
  const video = { ...edited, [XF.shortJobState]: 'Clips Ready', [XF.distributionRecords]: D, [XF.distributionStatus]: 'Drafts Ready' };
  const row = (id: string, platform: string, outputType: string, body: string) => ({ id, fields: { [DF.platform]: platform, [DF.outputType]: outputType, [DF.title]: 't', [DF.body]: body,
    [DF.approval]: 'Needs Review', [DF.publishing]: 'Draft', [DF.parent]: [ID], ...(platform === 'Instagram' ? { [DF.clip]: ['recCCCCCCCCCCCCCC'] } : {}) } });
  const drafts = [row(D[0], 'Instagram', 'Reel', 'Cold email at Dulcy'), row(D[1], 'X', 'Post', 'Plain post'), row(D[2], 'Reddit', 'Post', 'r post'),
    row(D[3], 'Framer', 'Blog Post', 'blog'), row(D[4], 'LinkedIn', 'Post', 'We use Email Bison')];
  const writes: { table: string; id: string; f: Record<string, unknown> }[] = [];
  const at = {
    get: async () => ({ id: ID, fields: video }),
    update: async (table: string, id: string, f: Record<string, unknown>) => { writes.push({ table, id, f }); },
    list: async (t: string, formula: string) => (t === DISTRIBUTION && formula.startsWith('OR(RECORD_ID') ? drafts : []),
  };
  const { db, logs } = fakeDb({ ran: ['auto_shortClips', 'auto_posts'], approved: true });
  const msg = await autopilotClipsAndPosts({ at: at as any, db, cfg: {} as Config, now: NOW }, ID);
  assert.match(msg, /2 posts scheduled, 1 held/);
  const ig = writes.find((w) => w.id === D[0])!.f;
  assert.equal(ig[DF.approval], 'Approved');
  assert.equal(ig[DF.scheduledAt], nyWallToUtc('2026-12-17', '11:30').toISOString());
  const x = writes.find((w) => w.id === D[1])!.f;
  assert.equal(x[DF.externalId], MAC_QUEUED);
  assert.equal(x[DF.publishing], 'Scheduled');
  assert.ok(!writes.some((w) => w.id === D[2] || w.id === D[3]), 'Reddit and Blog untouched');
  const li = writes.find((w) => w.id === D[4])!.f;
  assert.equal(li[DF.approval], undefined);
  assert.match(String(li[DF.lastError]), /EmailBison/);
  assert.ok(logs.every((l) => l.actor === 'Sienna (autopilot)'));
  assert.ok(logs.some((l) => l.action === 'auto_schedule'));
  // Once only: the next tick does not schedule again (Reddit waits for the day after the publish date).
  writes.length = 0;
  assert.equal(await autopilotClipsAndPosts({ at: at as any, db, cfg: {} as Config, now: NOW }, ID), 'done');
  assert.equal(writes.length, 0);
  // The day after the video is live: the Reddit post is approved.
  const msg2 = await autopilotClipsAndPosts({ at: at as any, db, cfg: {} as Config, now: Date.parse('2026-12-17T15:00:00Z') }, ID);
  assert.match(msg2, /1 Reddit post approved/);
  assert.deepEqual(writes, [{ table: DISTRIBUTION, id: D[2], f: { [DF.approval]: 'Approved' } }]);
  assert.equal(CONTENT.length > 0, true);
});

test('autopilotClipsAndPosts: a main video gets its story sequences once after the posts are timed; a failed try retries 3 times and never blocks', async () => {
  const main = (extra: Record<string, unknown>) => ({ ...edited, [CF.channel]: 'Alex Woung', [XF.shortJobState]: 'Clips Ready', [XF.distributionRecords]: ['recD1AAAAAAAAAAAA'], ...extra });
  const fakeAt = (video: Record<string, unknown>) => {
    const created: string[] = [];
    return { created, at: {
      get: async () => ({ id: ID, fields: video }), update: async () => {}, list: async () => [],
      create: async () => { const id = `recS${String(created.length).padStart(13, '0')}`; created.push(id); return id; },
    } };
  };
  const ran = ['auto_shortClips', 'auto_posts', 'auto_schedule'];
  const ok = fakeAt(main({ [CF.transcript]: 'We talk about cold email.' }));
  const { db, logs } = fakeDb({ ran, approved: true });
  const fetchImpl = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
  assert.equal(await autopilotClipsAndPosts({ at: ok.at as any, db, cfg: {} as Config, now: NOW, fetchImpl }, ID), 'story sequences started');
  assert.ok(ok.created.length >= 1);
  assert.ok(logs.some((l) => l.action === 'auto_stories'));
  const n = ok.created.length;
  assert.equal(await autopilotClipsAndPosts({ at: ok.at as any, db, cfg: {} as Config, now: NOW, fetchImpl }, ID), 'done');
  assert.equal(ok.created.length, n, 'made once only');
  // Nothing to write from yet: no rows, the flow goes on, tried again next tick, at most 3 times.
  const bare = fakeAt(main({}));
  const f2 = fakeDb({ ran, approved: true });
  for (let i = 0; i < 5; i++) assert.equal(await autopilotClipsAndPosts({ at: bare.at as any, db: f2.db, cfg: {} as Config, now: NOW }, ID), 'done');
  assert.equal(bare.created.length, 0);
  assert.equal(f2.logs.filter((l) => l.action === 'auto_storiesTry').length, 3);
  // A raw video never gets stories.
  const raw = fakeAt({ ...main({ [CF.transcript]: 'x' }), [CF.channel]: 'Alex Woung Raw' });
  assert.equal(await autopilotClipsAndPosts({ at: raw.at as any, db: fakeDb({ ran, approved: true }).db, cfg: {} as Config, now: NOW }, ID), 'done');
  assert.equal(raw.created.length, 0);
});

test('autopilotClipsAndPosts: no transcript or script → the words of the video\'s clips are used, and an old "not started" line does not block the posts', async () => {
  const C = ['recC1AAAAAAAAAAAA', 'recC2AAAAAAAAAAAA'];
  const video = { ...edited, [XF.shortJobState]: 'Clips Ready', [XF.clips]: C, [XF.distributionChannels]: ['Instagram'] };
  const clip = (id: string, status: string, words: string) => ({ id, fields: { [KL.name]: id, [KL.status]: status, [KL.notes]: '', [KL.score]: 90, [KL.parent]: [ID], [JF.clipTranscript]: words } });
  const writes: Record<string, unknown>[] = [];
  const at = {
    get: async () => ({ id: ID, fields: video }), update: async (_t: string, _id: string, f: Record<string, unknown>) => { writes.push(f); },
    list: async (t: string) => (t === CLIPS ? [clip(C[0], 'Approved', 'First words.'), clip(C[1], 'Rejected', 'Second words.')] : []),
  };
  const { db, logs } = fakeDb({ ran: ['auto_shortClips', 'auto_clipApproveTry'], approved: true });
  const realQuery = db.query;
  // An old line from before the fix: "auto_posts … not started". It must not count as started.
  (db as any).query = async (sql: string, p: unknown[] = []) => (/NOT LIKE '%not started%'/.test(sql) ? { rows: [] } : realQuery(sql, p));
  const msg = await autopilotClipsAndPosts({ at: at as any, db, cfg: { contentEngine: true, airtableApiKey: 'x' } as unknown as Config, now: NOW }, ID);
  assert.equal(msg, 'posts started');
  const t = String(writes.find((w) => CF.transcript in w)?.[CF.transcript]);
  assert.match(t, /First words\.[\s\S]*Second words\./);
  assert.ok(logs.some((l) => l.action === 'auto_posts'));
});

// ---------- E ----------
test('autopilotNext: plain words for each point of the flow', () => {
  const s: AutopilotState = { on: true, finalAsset: false, recordingFound: false, editing: false, videoApproved: false, thumbApproved: false, clipsStarted: false, clipsByHand: false,
    shortState: '', waitingQa: 0, postsStarted: false, postsReady: false, scheduled: false, redditDone: false, publishDate: '2026-12-16', youtubeUrl: false };
  assert.match(autopilotNext({ ...s, on: false }), /off/);
  assert.match(autopilotNext(s), /Upload the recording/);
  assert.match(autopilotNext({ ...s, recordingFound: true }), /starts the full edit/);
  assert.match(autopilotNext({ ...s, editing: true }), /editing the full video/);
  assert.match(autopilotNext({ ...s, finalAsset: true, videoApproved: true }), /approve the thumbnail/);
  assert.match(autopilotNext({ ...s, finalAsset: true }), /approve the full video and the thumbnail/);
  const ok = { ...s, finalAsset: true, videoApproved: true, thumbApproved: true };
  assert.match(autopilotNext({ ...ok, clipsByHand: true }), /by hand/);
  assert.match(autopilotNext({ ...ok, clipsStarted: true, shortState: 'Processing' }), /OpusClip is making/);
  assert.match(autopilotNext({ ...ok, clipsStarted: true, shortState: 'Clips Ready', waitingQa: 2 }), /checking 2 clips/);
  assert.match(autopilotNext({ ...ok, clipsStarted: true, shortState: 'Clips Ready', postsStarted: true, postsReady: true, scheduled: true }), /Reddit/);
  assert.match(autopilotNext({ ...ok, clipsStarted: true, shortState: 'Clips Ready', postsStarted: true, postsReady: true, scheduled: true, redditDone: true }), /Done/);
});

test('fixNames spells Dulcy and Agency Ignition right (Alex 2026-12-09)', async () => {
  const { fixNames } = await import('../src/hq/contentAutopilot.js');
  assert.equal(fixNames('I founded Dulcie at 16. Dulce is mine.'), 'I founded Dulcy at 16. Dulcy is mine.');
  assert.equal(fixNames("check out agency ignition, Agency Ignitions free course"), "check out Agency Ignition, Agency Ignition's free course");
  assert.equal(fixNames("Dulcie's clients"), "Dulcy's clients");
  assert.equal(fixNames('Dulcy and Agency Ignition'), 'Dulcy and Agency Ignition');
});

import { approvedCut, videoApproved } from '../src/hq/contentActions.js';
test('a video approval is for one cut (Alex 2026-12-09)', async () => {
  assert.equal(approvedCut(JSON.stringify([{ field: 'Full video (HQ only)', from: '', to: 'Approved' }, { field: 'Final Asset ID', from: '', to: 'v2' }])), 'v2');
  assert.equal(approvedCut([{ field: 'Full video (HQ only)', from: '', to: 'Approved' }]), '');
  assert.equal(approvedCut('not json'), '');
  const db = (action: string, changes: unknown) => ({ query: async () => ({ rows: [{ action, changes }] }) }) as any;
  const v2 = JSON.stringify([{ field: 'Final Asset ID', from: '', to: 'v2' }]);
  assert.equal(await videoApproved(db('video_approve', v2), 'rec1', 'v2'), true);
  assert.equal(await videoApproved(db('video_approve', v2), 'rec1', 'v3'), false); // a new cut asks again
  assert.equal(await videoApproved(db('video_approve', '[]'), 'rec1', 'v3'), true); // older approvals still count
  assert.equal(await videoApproved(db('video_changes', v2), 'rec1', 'v2'), false);
});
