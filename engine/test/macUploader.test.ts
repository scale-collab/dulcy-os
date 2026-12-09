import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameIdOf, frameDownload, parseQueued, resultFields, nextMacJob } from '../src/hq/macUploader.js';
import { CF } from '../src/agents/sienna.js';
import { XF } from '../src/hq/content.js';

const F = '11111111-1111-4111-8111-111111111111', S = '22222222-2222-4222-8222-222222222222', V = '33333333-3333-4333-8333-333333333333';
const view = (id: string, v = '') => `https://next.frame.io/project/4dc8ec5f-18e7-4e31-be46-96851ff020c7/view/${id}${v ? `?version=${v}` : ''}`;

test('the Frame.io id: the ?version= cut first, else the id after /view/', () => {
  assert.deepEqual(frameIdOf(view(S, V)), { id: V, version: true });
  assert.deepEqual(frameIdOf(view(F)), { id: F, version: false });
  assert.deepEqual(frameIdOf('https://evil.example/view/' + F), { id: '', version: false });
});

test('download links: a file, a stack (its newest cut), never a view page', async () => {
  const frame = {
    file: async (id: string) => { if (id === S) throw new Error('not a file'); return { id, downloadUrl: `https://dl/${id}` } as any; },
    versions: async () => [{ id: F, createdAt: '2026-12-01T00:00:00Z', type: 'file' }, { id: V, createdAt: '2026-12-09T00:00:00Z', type: 'file' }] as any,
  };
  assert.equal(await frameDownload(frame, view(F)), `https://dl/${F}`);
  assert.equal(await frameDownload(frame, view(S, V)), `https://dl/${V}`);
  assert.equal(await frameDownload(frame, view(S)), `https://dl/${V}`);
  assert.equal(await frameDownload(frame, 'not a link'), '');
});

test('queued values', () => {
  assert.deepEqual(parseQueued('queued:schedule:2026-12-16T18:00:00.000Z'), { visibility: 'schedule', scheduleAt: '2026-12-16T18:00:00.000Z' });
  assert.deepEqual(parseQueued('queued:private'), { visibility: 'private', scheduleAt: '' });
  assert.equal(parseQueued('queued:schedule:'), null);
  assert.equal(parseQueued('failed: x'), null);
});

test('results are saved as finish.md did', () => {
  const ok = resultFields({ ok: true, url: 'https://youtu.be/abc', visibility: 'schedule' }, '2026-12-16T18:00:00.000Z', 0)!;
  assert.equal(ok[XF.youtubeUrl], 'https://youtu.be/abc');
  assert.equal(ok[XF.publishingStatus], 'Scheduled');
  assert.equal(ok[XF.youtubeUpload], 'done: schedule');
  const bad = resultFields({ ok: false, error: 'boom', mayHaveUploaded: true }, '', 0)!;
  assert.match(String(bad[XF.youtubeUpload]), /^failed: MAY HAVE UPLOADED/);
  assert.equal(resultFields({ ok: true, url: 'https://evil.example/x', visibility: 'public' }, '', 0), null);
});

test('the next job: earliest scheduled first, claimed as uploading, thumbnail as an image link', async () => {
  const writes: [string, Record<string, unknown>][] = [];
  const rec = (id: string, when: string) => ({ id, fields: { [CF.ytTitle]: 'T', [CF.channel]: 'Alex Woung Raw', [XF.youtubeDescription]: 'D', [XF.youtubeUpload]: `queued:schedule:${when}`, [XF.finalAssetUrl]: view(S, V), [XF.finalThumbnailUrl]: view(F) } });
  const at = { list: async () => [rec('recBBBBBBBBBBBBBBB', '2026-12-29T18:00:00.000Z'), rec('recAAAAAAAAAAAAAAA', '2026-12-16T18:00:00.000Z')], get: async () => null, update: async (_t: string, id: string, f: Record<string, unknown>) => { writes.push([id, f]); } } as any;
  const frame = { file: async (id: string) => ({ id, downloadUrl: `https://dl/${id}` }) as any, versions: async () => [] };
  const job = (await nextMacJob({ at, frame }))!;
  assert.equal(job.id, 'recAAAAAAAAAAAAAAA');
  assert.equal(job.videoUrl, `https://dl/${V}`);
  assert.equal(job.thumbnailUrl, `https://dl/${F}`);
  assert.equal(job.channelId, 'UCfXiWoFAPrs2Ll-Ecj-cSJQ');
  assert.deepEqual(writes, [['recAAAAAAAAAAAAAAA', { [XF.youtubeUpload]: 'uploading' }]]);
});

import { uploadFailText } from '../src/hq/content.js';
test('failed uploads read in plain words, no file paths', () => {
  const sips = uploadFailText('failed: Command failed: /usr/bin/sips -s format jpeg /Users/alexwoung/dulcy-agents/youtube-uploader/work/rec1-thumb --out x');
  assert.match(sips, /thumbnail/); assert.doesNotMatch(sips, /\/Users\//);
  assert.match(uploadFailText('failed: MAY HAVE UPLOADED, check YouTube Studio: YouTube did not save it (the upload window stayed open after Done); the video is a Draft in YouTube Studio'), /left as a Draft/);
  assert.match(uploadFailText('failed: something odd at /Users/alexwoung/x.mp4'), /^The upload failed: something odd at …/);
});
