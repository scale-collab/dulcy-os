// New OpusClip clips put "Check and edit the new clips" on Sienna's list (Alex 2026-12-07), clips-only videos included.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { startClipReview, clipReviewKey } from '../src/hq/contentEditor.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); await db.query(`DELETE FROM hq_agent_tasks WHERE source_key LIKE 'clips:%'`); });
after(async () => { if (db) { await db.query(`DELETE FROM hq_agent_tasks WHERE source_key LIKE 'clips:%'`); await db.end(); } });

test('clip review: one open Sienna task per video, reopened by a new batch', { skip }, async () => {
  const v = { id: 'recCLIPSONLY00001', title: 'Clips only test', count: 5, clipsOnly: true };
  const id = await startClipReview(db, {} as any, v);
  assert.ok(id);
  const row = (await db.query(`SELECT agent, status, title, link FROM hq_agent_tasks WHERE source_key=$1`, [clipReviewKey(v.id)])).rows[0];
  assert.equal(row.agent, 'Sienna');
  assert.equal(row.status, 'open');
  assert.match(row.title, /Check and edit the new clips: Clips only test/);
  await db.query(`UPDATE hq_agent_tasks SET status='done' WHERE id=$1`, [id]);
  assert.equal(await startClipReview(db, {} as any, { ...v, count: 2 }), id, 'same task');
  assert.equal((await db.query(`SELECT status FROM hq_agent_tasks WHERE id=$1`, [id])).rows[0].status, 'open', 'a new batch opens it again');
});
