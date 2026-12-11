// Catch-up (Alex 2026-12-10 "make sure its done"): story drafts from the old writer are written again by the engine,
// at most 3 a pass; drafts the new writer made, approved/posted ones, tests, past dates and other channels are left alone.
// Airtable and the engine are fakes: nothing is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SQ, STORY_FRAMES, STORY_SEQ } from '../src/hq/contentStories.js';
import { oldLayouts, oldStories, redoOldStories } from '../src/hq/storyRedo.js';

const rec = (n: string) => `rec${n.padEnd(14, '0')}`;
const OLD = 'Story copy, schedule, and unique approved Frame.io photo selections created.';
const seq = (name: string, date: string, status: string, notes = OLD, extra: Record<string, unknown> = {}) =>
  ({ [SQ.name]: name, [SQ.date]: date, [SQ.channel]: 'Alex Woung', [SQ.status]: status, [SQ.notes]: notes, [SQ.parent]: [rec('VID')], [SQ.frameLinks]: [rec('F' + name)], ...extra });

test('story catch-up: old-writer drafts are written again, oldest date first, 3 a pass, never twice', async () => {
  const tables: Record<string, Record<string, Record<string, unknown>>> = {
    [STORY_SEQ]: {
      [rec('A')]: seq('A', '2026-12-15', 'Needs Review'),
      [rec('B')]: seq('B', '2026-12-14', 'Needs Review'),
      [rec('C')]: seq('C', '2026-12-16', 'Needs Changes'),
      [rec('D')]: seq('D', '2026-12-17', 'Needs Review'),
      [rec('NEW')]: seq('NEW', '2026-12-14', 'Needs Review', 'Written v9 (Credibility day; numbers checked against the video).'),
      [rec('APP')]: seq('APP', '2026-12-14', 'Approved', OLD, { [SQ.approve]: true }),
      [rec('PAST')]: seq('PAST', '2026-12-01', 'Needs Review'),
      [rec('T')]: seq('TEST - Cold email follow-up story', '2026-12-20', 'Needs Review'),
      [rec('LT')]: seq('LIVE TEST - Story sequence', '2026-12-20', 'Needs Review'),
      [rec('GEN')]: seq('GEN', '2026-12-14', 'Generating'),
      [rec('OTHER')]: seq('OTHER', '2026-12-14', 'Needs Review', OLD, { [SQ.channel]: 'Dulcy' }),
      [rec('GONE')]: seq('GONE', '2026-12-18', 'Failed', OLD, { [SQ.error]: 'OpenAI refused the request: HTTP 404 { "error": { "message": "The model `gpt-5` has been deprecated", "code": "model_not_found" } }' }),
      [rec('FAIL')]: seq('FAIL', '2026-12-18', 'Failed', OLD, { [SQ.error]: 'Too few photos.' }),
    },
    [STORY_FRAMES]: {},
  };
  const at = {
    async list(t: string) { return Object.entries(tables[t] ?? {}).map(([id, f]) => ({ id, fields: { ...f } })); },
    async get(t: string, id: string) { return tables[t]?.[id] ? { id, fields: { ...tables[t][id] } } : null; },
    async create() { return ''; },
    async update(t: string, id: string, f: Record<string, unknown>) { Object.assign((tables[t][id] ??= {}), f); },
  };
  const db = { query: async () => ({ rows: [] }) } as any;
  const started: [string, string, unknown][] = [];
  const engine = { start: async (kind: any, id: string, input?: Record<string, unknown>) => { started.push([kind, id, input]); return 'queued' as const; }, active: async () => null };
  const deps = { at, db, cfg: { contentHooks: {}, contentWebhookBase: '', n8nApiKey: '', n8nBaseUrl: '' } as any, by: 'Sienna (catch-up)', engine, now: Date.parse('2026-12-11T12:00:00Z') };

  assert.deepEqual(await oldStories(at, '2026-12-11'), [rec('B'), rec('A'), rec('C'), rec('D'), rec('GONE')], 'a model-retired failure is tried again; other failures are left for Alex');
  assert.equal(await redoOldStories(deps), 3);
  assert.deepEqual(started.map(([k, id, inp]) => [k, id, inp]), [rec('B'), rec('A'), rec('C')].map((id) => ['content.story', id, { video: rec('VID') }]));
  assert.deepEqual([tables[STORY_SEQ][rec('B')][SQ.status], tables[STORY_SEQ][rec('B')][SQ.frameLinks]], ['Generating', []], 'old frames unlinked');
  // Next pass: the 3 being written are not picked again; the 4th is.
  assert.equal(await redoOldStories(deps), 2);
  assert.deepEqual(started.slice(3).map((x) => x[1]), [rec('D'), rec('GONE')]);
  // The new writer finishes: its notes mark them done, so nothing is left.
  for (const id of ['A', 'B', 'C', 'D', 'GONE']) Object.assign(tables[STORY_SEQ][rec(id)], { [SQ.status]: 'Needs Review', [SQ.notes]: 'Written v9 (Credibility day; numbers checked against the video).' });
  assert.equal(await redoOldStories(deps), 0);
  assert.equal(started.length, 5);
});

test('story catch-up: v2 sequences not posted yet get their words placed again once (layout v4, Alex 2026-12-11)', async () => {
  const V2 = 'Written v9 (Mix day). Finished images: 5 of 5.';
  const rows: Record<string, Record<string, unknown>> = {
    [rec('A')]: seq('A', '2026-12-15', 'Needs Review', V2),
    [rec('B')]: seq('B', '2026-12-14', 'Approved', V2),
    [rec('DONE')]: seq('DONE', '2026-12-14', 'Needs Review', `${V2} Words placed around the photos (layout v4).`),
    [rec('OLD')]: seq('OLD', '2026-12-14', 'Needs Review'),
    [rec('POSTED')]: seq('POSTED', '2026-12-14', 'Posted', V2),
    [rec('PAST')]: seq('PAST', '2026-12-01', 'Needs Review', V2),
  };
  const at = { async list() { return Object.entries(rows).map(([id, fields]) => ({ id, fields })); } };
  assert.deepEqual(await oldLayouts(at as any, '2026-12-11'), [rec('B'), rec('A')]);
});
