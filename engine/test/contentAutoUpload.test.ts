// "Approve edit and thumbnail and she does the rest" (Alex 2026-12-09): Sienna schedules the YouTube upload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db/pool.js';
import { CF } from '../src/agents/sienna.js';
import { XF } from '../src/hq/content.js';
import { autoUploadValue, sheDoesTheRest } from '../src/hq/contentActions.js';

const NOW = Date.parse('2026-12-09T03:00:00Z');
const ready = { youtubeUrl: '', youtubeUpload: '', finalAsset: 'https://next.frame.io/x', ytTitle: 'T', ytDescription: 'D', thumbStatus: 'Approved', channel: 'Alex Woung Raw', publishDate: '2026-12-16' };

test('autoUploadValue: planned date at 1 PM New York, scheduled (never publish now)', () => {
  const a = autoUploadValue(ready, NOW);
  assert.equal(a.value, 'queued:schedule:2026-12-16T18:00:00.000Z');
  assert.match(a.when, /12\/16/);
  assert.equal(autoUploadValue({ ...ready, publishDate: '2026-12-08' }, NOW).value, '');
  assert.match(autoUploadValue({ ...ready, publishDate: '' }, NOW).why, /no planned publish date/);
  assert.match(autoUploadValue({ ...ready, thumbStatus: 'Ready' }, NOW).why, /Approve the thumbnail/);
  assert.match(autoUploadValue({ ...ready, youtubeUpload: 'queued:public' }, NOW).why, /already queued/);
});

function fakes(fields: Record<string, unknown>, verdict: string | null) {
  const writes: Record<string, unknown>[] = [];
  const at = { get: async (_t: string, id: string) => ({ id, fields }), update: async (_t: string, _id: string, f: Record<string, unknown>) => { writes.push(f); } };
  const db = { query: async (sql: string) => (/FROM hq_content_log/.test(sql) ? { rows: verdict ? [{ action: verdict }] : [] } : { rows: [] }) } as unknown as Db;
  return { at, db, writes };
}
const rec = { [CF.title]: 'Pay', [CF.channel]: 'Alex Woung Raw', [CF.ytTitle]: 'T', [XF.youtubeDescription]: 'D', [XF.finalAssetUrl]: 'https://next.frame.io/x', [XF.thumbnailStatus]: 'Approved', [XF.publishDate]: '2026-12-16' };

test('sheDoesTheRest: both approved → scheduled upload written', async () => {
  const f = fakes(rec, 'video_approve');
  const msg = await sheDoesTheRest(f as any, 'recAAAAAAAAAAAAAA', NOW);
  assert.match(msg, /Sienna scheduled the YouTube upload/);
  assert.deepEqual(f.writes, [{ [XF.youtubeUpload]: 'queued:schedule:2026-12-16T18:00:00.000Z' }]);
});
test('sheDoesTheRest: edit not approved, changes requested, or no details → nothing written', async () => {
  for (const [v, re] of [[null, /Approve the full video/], ['video_changes', /Approve the full video/]] as const) {
    const f = fakes(rec, v);
    assert.match(await sheDoesTheRest(f as any, 'recAAAAAAAAAAAAAA', NOW), re);
    assert.equal(f.writes.length, 0);
  }
  const f = fakes({ ...rec, [CF.ytTitle]: '' }, 'video_approve');
  assert.match(await sheDoesTheRest(f as any, 'recAAAAAAAAAAAAAA', NOW), /once the title and description are written/);
  assert.equal(f.writes.length, 0);
  const g = fakes({ ...rec, [XF.thumbnailStatus]: 'Ready' }, 'video_approve');
  assert.equal(await sheDoesTheRest(g as any, 'recAAAAAAAAAAAAAA', NOW), '');
  const h = fakes({ ...rec, [XF.youtubeUpload]: 'queued:public' }, 'video_approve');
  assert.equal(await sheDoesTheRest(h as any, 'recAAAAAAAAAAAAAA', NOW), '');
  assert.equal(h.writes.length, 0);
});
