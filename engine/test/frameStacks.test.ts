import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headVersion, withStacks, pickVideo } from '../src/hq/contentJobs.js';

const f = (id: string, createdAt: string, type = 'file') => ({ id, name: id, type, status: 'transcoded', mediaType: 'video/mp4', viewUrl: '', downloadUrl: '', updatedAt: createdAt, createdAt });

test('headVersion picks the newest file of a stack', () => {
  assert.equal(headVersion([f('v2', '2026-12-09T03:29:34Z'), f('v1', '2026-12-09T03:21:15Z')])?.id, 'v2');
  assert.equal(headVersion([f('v1', '2026-12-09T03:21:15Z'), f('v2', '2026-12-09T03:29:34Z')])?.id, 'v2');
  assert.equal(headVersion([]), null);
});

test('withStacks: a stacked finished video is seen by the sync (was invisible, 2026-12-09)', async () => {
  const items = [f('stack1', '2026-12-09T03:00:00Z', 'version_stack')];
  assert.equal(pickVideo(items), null);
  const frame = { versions: async () => [f('v2', '2026-12-09T03:29:34Z'), f('v1', '2026-12-09T03:21:15Z')] };
  assert.equal(pickVideo(await withStacks(frame as any, items))?.id, 'v2');
  const loose = [f('a', '2026-12-08T00:00:00Z')];
  assert.deepEqual(await withStacks(frame as any, loose), loose);
});
