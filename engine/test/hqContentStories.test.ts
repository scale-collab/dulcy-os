// Instagram Story sequences (Alex 2026-12-06): 6 a week on the main channel, 3 per main video, 5 frames,
// Friday off (was Sunday until 2026-12-10); written by the existing n8n story flow; approved, sent back, rewritten or marked posted in HQ.
// Airtable, n8n and the database are fakes: nothing is called or posted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CF, CONTENT, SETTINGS } from '../src/agents/sienna.js';
import { SF, XF } from '../src/hq/content.js';
import { _resetHookCache } from '../src/hq/contentActions.js';
import { CF_STORIES, FR, SQ, STORY_FRAMES, STORY_SEQ, STORY_SF, decideStory, makeStories, storiesOf, storyDates } from '../src/hq/contentStories.js';

test('stories: they start on the publish day, take the next free days, Friday off (changed 2026-12-10)', () => {
  // 2026-12-08 is a Tuesday, 2026-12-10 a Thursday, 2026-12-12 a Saturday.
  assert.deepEqual(storyDates('2026-12-08', 6, 2), ['2026-12-08', '2026-12-09', '2026-12-10']);
  assert.deepEqual(storyDates('2026-12-10', 6, 2, new Set(['2026-12-08', '2026-12-09', '2026-12-10'])), ['2026-12-12', '2026-12-13', '2026-12-14'], 'days the other video uses are skipped, and Friday');
  assert.deepEqual(storyDates('2026-12-12', 6, 2), ['2026-12-12', '2026-12-13', '2026-12-14'], 'never before the video is out');
  assert.deepEqual(storyDates('2026-12-10', 6, 1).length, 6, 'one video a week: 6');
  assert.deepEqual(storyDates('2026-12-10', 9, 1).length, 6, 'never more than 6');
  assert.deepEqual(storyDates('2026-12-10', 0, 2), []);
  assert.deepEqual(storyDates('Dec 10', 6, 2), []);
});

const rec = (n: string) => `rec${n.padEnd(14, '0')}`;
function fake(tables: Record<string, Record<string, Record<string, unknown>>>) {
  const writes: [string, string, Record<string, unknown>][] = [];
  const created: [string, Record<string, unknown>][] = [];
  let n = 0;
  const row = (t: string, id: string) => ({ id, fields: { ...tables[t][id] } });
  const at = {
    async list(t: string, formula: string) {
      let rows = Object.keys(tables[t] ?? {}).map((id) => row(t, id));
      const only = [...formula.matchAll(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/g)].map((m) => m[1]);
      if (only.length) rows = rows.filter((r) => only.includes(r.id));
      const ch = formula.match(/\{Channel\}='([^']+)'/);
      if (ch) rows = rows.filter((r) => r.fields[SF.channel] === ch[1]);
      return rows;
    },
    async get(t: string, id: string) { return tables[t]?.[id] ? row(t, id) : null; },
    async create(t: string, f: Record<string, unknown>) { const id = rec(`SEQ${++n}`); (tables[t] ??= {})[id] = { ...f }; created.push([t, f]); return id; },
    async update(t: string, id: string, f: Record<string, unknown>) { writes.push([t, id, f]); Object.assign(tables[t][id], f); },
  };
  const fetches: { url: string; body: any }[] = [];
  let status = 200;
  const fetchImpl = (async (u: string, init?: RequestInit) => { fetches.push({ url: String(u), body: JSON.parse(String(init?.body ?? 'null')) }); return new Response('{}', { status }); }) as unknown as typeof fetch;
  const logs: unknown[][] = [];
  const db = { query: async (q: string, p: unknown[]) => {
    if (/max\(created_at\)/.test(q)) return { rows: [{ at: logs.length ? new Date() : null }] };
    logs.push(p); return { rows: [] };
  } };
  const deps = { at, db: db as any, cfg: { contentHooks: { STORY: 'https://n8n.test/webhook/story' }, contentWebhookBase: '', n8nApiKey: '', n8nBaseUrl: '' }, fetchImpl, by: 'Alex' };
  return { deps, writes, created, fetches, logs, fail: () => { status = 500; } };
}
const settings = { [rec('SET')]: { [SF.channel]: 'Alex Woung', [SF.videosPerWeek]: 2, [STORY_SF.perWeek]: 6, [STORY_SF.frames]: 5 } };

test('stories: a main video gets 3 sequences on its days, each written by the n8n story flow', async () => {
  _resetHookCache();
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [CONTENT]: { [rec('VID')]: { [CF.title]: 'Cold email offers', [CF.channel]: 'Alex Woung', [XF.publishDate]: '2026-12-10', [CF.script]: 'the script' } },
    [SETTINGS]: settings, [STORY_SEQ]: {},
  };
  const f = fake(tables);
  const r = await makeStories(f.deps, rec('VID'));
  assert.equal(r.status, 200, r.error);
  assert.equal(r.created, 3);
  assert.match(r.message!, /Thu, Sat, Sun/);
  assert.deepEqual(f.created.map(([t, x]) => [t, x[SQ.date], x[SQ.frames], x[SQ.channel], x[SQ.status], x[SQ.parent]]), [
    [STORY_SEQ, '2026-12-10', 5, 'Alex Woung', 'Generating', [rec('VID')]],
    [STORY_SEQ, '2026-12-12', 5, 'Alex Woung', 'Generating', [rec('VID')]],
    [STORY_SEQ, '2026-12-13', 5, 'Alex Woung', 'Generating', [rec('VID')]],
  ]);
  assert.equal(new Set(f.created.map(([, x]) => x[SQ.framework])).size, 3, 'the frameworks rotate');
  assert.deepEqual(f.fetches.map((x) => [x.url, x.body.recordId]), Array(3).fill(['https://n8n.test/webhook/story', rec('VID')]));
  assert.deepEqual(f.fetches.map((x) => x.body.sequenceId), [rec('SEQ1'), rec('SEQ2'), rec('SEQ3')]);
  // A second main video the same week: its stories skip the days these use (and Friday).
  tables[CONTENT][rec('VID2')] = { [CF.title]: 'Second', [CF.channel]: 'Alex Woung', [XF.publishDate]: '2026-12-10', [CF.script]: 'x' };
  await makeStories(f.deps, rec('VID2'));
  assert.deepEqual(f.created.slice(3).map(([, x]) => x[SQ.date]), ['2026-12-14', '2026-12-15', '2026-12-16']);
});

test('stories: refused for Raw, without a publish date or source, or when they exist; a writer that does not start is marked Failed', async () => {
  _resetHookCache();
  const base = { [CF.title]: 'T', [CF.channel]: 'Alex Woung', [XF.publishDate]: '2026-12-08', [CF.transcript]: 'words' };
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [CONTENT]: {
      [rec('RAW')]: { ...base, [CF.channel]: 'Alex Woung Raw' },
      [rec('NODATE')]: { ...base, [XF.publishDate]: '' },
      [rec('NOSRC')]: { ...base, [CF.transcript]: '' },
      [rec('HAS')]: { ...base, [CF_STORIES]: [rec('OLD')] },
      [rec('OK')]: base,
    },
    [SETTINGS]: settings, [STORY_SEQ]: {},
  };
  const f = fake(tables);
  for (const [id, re] of [['RAW', /main channel/], ['NODATE', /publish date/], ['NOSRC', /script, transcript/], ['HAS', /already/]] as const) {
    const r = await makeStories(f.deps, rec(id));
    assert.equal(r.status, 409, id);
    assert.match(r.error!, re);
  }
  assert.deepEqual([f.created, f.fetches], [[], []], 'nothing made, nothing called');
  f.fail();
  const r = await makeStories(f.deps, rec('OK'));
  assert.equal(r.status, 200);
  assert.match(r.message!, /3 did not start/);
  assert.ok(f.writes.every(([t, , x]) => t === STORY_SEQ && x[SQ.status] === 'Failed'));
});

test('stories: approve, send back, posted, write again; the HQ list shows frames in order', async () => {
  _resetHookCache();
  const seq = rec('S1'), f1 = rec('F1'), f2 = rec('F2');
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [CONTENT]: { [rec('VID')]: { [CF.title]: 'V', [CF_STORIES]: [seq, rec('TEST')] } },
    [STORY_SEQ]: {
      [seq]: { [SQ.name]: 'V · Story 1', [SQ.parent]: [rec('VID')], [SQ.date]: '2026-12-07', [SQ.status]: 'Needs Review', [SQ.frameLinks]: [f1, f2] },
      [rec('TEST')]: { [SQ.name]: 'TEST', [SQ.parent]: [rec('VID')], [SQ.status]: 'Needs Review' },
    },
    [STORY_FRAMES]: {
      [f2]: { [FR.sequence]: [seq], [FR.number]: 2, [FR.copy]: 'second', [FR.photo]: 'https://next.frame.io/p/2', [FR.status]: 'Draft' },
      [f1]: { [FR.sequence]: [seq], [FR.number]: 1, [FR.copy]: 'Poll: cold email or ads?', [FR.photo]: 'javascript:alert(1)', [FR.interactive]: 'Poll', [FR.status]: 'Draft' },
    },
  };
  const f = fake(tables);
  const list = await storiesOf(f.deps.at, rec('VID'));
  assert.equal(list.length, 1, 'TEST sequences are hidden');
  assert.deepEqual(list[0].frames.map((x) => [x.number, x.copy, x.photo]), [[1, 'Poll: cold email or ads?', ''], [2, 'second', 'https://next.frame.io/p/2']], 'in order; only https photo links');
  assert.equal((await decideStory(f.deps, seq, 'posted')).status, 409, 'approve first');
  let r = await decideStory(f.deps, seq, 'approve');
  assert.equal(r.status, 200);
  assert.deepEqual([tables[STORY_SEQ][seq][SQ.status], tables[STORY_SEQ][seq][SQ.approve], tables[STORY_FRAMES][f1][FR.status]], ['Approved', true, 'Approved']);
  r = await decideStory(f.deps, seq, 'posted');
  assert.deepEqual([r.status, tables[STORY_SEQ][seq][SQ.status], tables[STORY_FRAMES][f2][FR.status]], [200, 'Posted', 'Posted']);
  assert.equal((await decideStory(f.deps, seq, 'rewrite')).status, 409, 'a posted story is not rewritten');
  tables[STORY_SEQ][seq][SQ.status] = 'Needs Review';
  r = await decideStory(f.deps, seq, 'changes', 'More personal, less salesy');
  assert.deepEqual([tables[STORY_SEQ][seq][SQ.status], tables[STORY_SEQ][seq][SQ.brief]], ['Needs Changes', 'More personal, less salesy']);
  r = await decideStory(f.deps, seq, 'rewrite');
  assert.equal(r.status, 200);
  assert.deepEqual([tables[STORY_SEQ][seq][SQ.status], tables[STORY_SEQ][seq][SQ.frameLinks]], ['Generating', []], 'old frames unlinked');
  assert.deepEqual(f.fetches.map((x) => x.body), [{ sequenceId: seq, recordId: rec('VID') }]);
  assert.equal((await decideStory(f.deps, seq, 'rewrite')).status, 409, 'not twice while writing');
  // Still "Generating" 15+ minutes later (the n8n writer failed): Write again works.
  assert.equal((await decideStory({ ...f.deps, now: Date.now() + 16 * 60_000 }, seq, 'rewrite')).status, 200, 'stuck: try again');
});
