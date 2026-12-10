// Sienna posts approved Instagram stories at their times (Alex 2026-12-10). Airtable, Frame.io and Instagram are
// fakes: nothing is posted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { FR, SQ, STORY_FRAMES, STORY_SEQ } from '../src/hq/contentStories.js';
import { FR_ERROR, igReady, igToken, postDueStories, postStory } from '../src/hq/storyPoster.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });

const rec = (x: string) => `rec${x.padEnd(14, '0')}`.slice(0, 17);
const cfg = { enginePublicUrl: 'https://engine.test', engineSecret: 'x'.repeat(40) };

test('postStory: container STORIES with the image link, waits for FINISHED, publishes', async () => {
  const calls: string[] = [];
  let checks = 0;
  const f = (async (u: string, init: any) => {
    calls.push(`${init.method} ${u.replace('https://graph.test/v24.0/', '')} ${init.body ?? ''}`);
    if (u.endsWith('/IG1/media')) return new Response(JSON.stringify({ id: 'C1' }));
    if (u.includes('/C1?')) return new Response(JSON.stringify({ status_code: ++checks < 2 ? 'IN_PROGRESS' : 'FINISHED' }));
    if (u.endsWith('/IG1/media_publish')) return new Response(JSON.stringify({ id: 'M1' }));
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const ig = { igUserId: 'IG1', igAccessToken: 'tok', igApiUrl: 'https://graph.test/v24.0' };
  assert.equal(await postStory(ig, 'https://engine.test/story-image/x.jpg?s=1', f, 1), 'M1');
  assert.deepEqual(calls, [
    'POST IG1/media media_type=STORIES&image_url=https%3A%2F%2Fengine.test%2Fstory-image%2Fx.jpg%3Fs%3D1&access_token=tok',
    'GET C1?fields=status_code&access_token=tok ',
    'GET C1?fields=status_code&access_token=tok ',
    'POST IG1/media_publish creation_id=C1&access_token=tok',
  ]);
  const bad = (async () => new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token' } }), { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(postStory(ig, 'https://x', bad, 1), /Instagram media: Invalid OAuth access token/);
  assert.equal(igReady({ igApiUrl: 'x' }), false);
  assert.equal(igReady(ig), true);
});

test('postDueStories: due approved frames posted once, late ones skipped, the sequence Posted when all are', { skip }, async () => {
  await db.query('DELETE FROM story_posts'); await db.query('DELETE FROM story_images');
  const now = Date.parse('2026-12-14T20:00:00Z');
  const SEQ = rec('SEQA');
  const F = [rec('F1'), rec('F2'), rec('F3'), rec('F4')];
  const frames: Record<string, Record<string, unknown>> = {
    [F[0]]: { [FR.sequence]: [SEQ], [FR.copy]: 'one', [FR.photo]: 'https://next.frame.io/project/p/view/PH1', [FR.at]: '2026-12-14T14:00:00.000Z', [FR.status]: 'Approved' },
    [F[1]]: { [FR.sequence]: [SEQ], [FR.copy]: 'two', [FR.cta]: 'Reply GUIDE', [FR.photo]: 'https://next.frame.io/project/p/view/PH2', [FR.at]: '2026-12-14T19:30:00.000Z', [FR.status]: 'Approved' },
    [F[2]]: { [FR.sequence]: [SEQ], [FR.copy]: 'later', [FR.photo]: 'https://next.frame.io/project/p/view/PH3', [FR.at]: '2026-12-14T22:00:00.000Z', [FR.status]: 'Approved' },
    [F[3]]: { [FR.sequence]: [rec('OLD')], [FR.copy]: 'old', [FR.photo]: 'https://next.frame.io/project/p/view/PH4', [FR.at]: '2026-12-13T14:00:00.000Z', [FR.status]: 'Approved' },
  };
  const seqs: Record<string, Record<string, unknown>> = { [SEQ]: { [SQ.frameLinks]: [F[0], F[1], F[2]], [SQ.status]: 'Approved' } };
  const at = {
    async list(table: string, formula: string) {
      const t = table === STORY_FRAMES ? frames : seqs;
      const ids = [...formula.matchAll(/RECORD_ID\(\)='(rec[A-Za-z0-9]{14})'/g)].map((m) => m[1]);
      return Object.entries(t).filter(([id, f]) => (ids.length ? ids.includes(id) : formula.includes("'Approved'") ? f[FR.status] === 'Approved' : true)).map(([id, fields]) => ({ id, fields }));
    },
    async update(table: string, id: string, fields: Record<string, unknown>) { Object.assign((table === STORY_FRAMES ? frames : seqs)[id], fields); return { id, fields }; },
  };
  const photo = await sharp({ create: { width: 300, height: 400, channels: 3, background: '#335577' } }).jpeg().toBuffer();
  const posted: string[] = [];
  const deps = { at: at as any, photo: async () => new Uint8Array(photo), post: async (u: string) => { posted.push(u); return `M${posted.length}`; }, now };
  const r = await postDueStories(db, cfg, deps);
  assert.deepEqual(r, { posted: 2, failed: 0, missed: 1 });
  assert.equal(posted.length, 2);
  assert.match(posted[0], new RegExp(`^https://engine\\.test/story-image/${F[0]}\\.jpg\\?s=`));
  assert.deepEqual([F[0], F[1], F[2], F[3]].map((id) => frames[id][FR.status]), ['Posted', 'Posted', 'Approved', 'Failed']);
  assert.match(String(frames[F[3]][FR_ERROR]), /missed its time/);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM story_images`)).rows[0].n, 2, 'finished images made from the current words');
  assert.equal(seqs[SEQ][SQ.status], 'Approved', 'one frame still to go');
  // Run again: nothing posted twice even if Airtable still said Approved.
  frames[F[0]][FR.status] = 'Approved';
  const again = await postDueStories(db, cfg, deps);
  assert.equal(again.posted, 0);
  assert.equal(posted.length, 2);
  // The last frame's time comes: posted, and the sequence is Posted.
  frames[F[0]][FR.status] = 'Posted';
  const later = await postDueStories(db, cfg, { ...deps, now: Date.parse('2026-12-14T22:05:00Z') });
  assert.equal(later.posted, 1);
  assert.equal(seqs[SEQ][SQ.status], 'Posted');
  // Instagram refuses: the frame is Failed with the reason, and may be tried again later.
  const F5 = rec('F5');
  frames[F5] = { [FR.sequence]: [SEQ], [FR.copy]: 'x', [FR.photo]: 'https://next.frame.io/project/p/view/PH5', [FR.at]: '2026-12-14T21:00:00.000Z', [FR.status]: 'Approved' };
  const fail = await postDueStories(db, cfg, { ...deps, now: Date.parse('2026-12-14T22:05:00Z'), post: async () => { throw new Error('Instagram media: token expired'); } });
  assert.equal(fail.failed, 1);
  assert.equal(frames[F5][FR.status], 'Failed');
  assert.match(String(frames[F5][FR_ERROR]), /token expired/);
  frames[F5][FR.status] = 'Approved';
  assert.equal((await postDueStories(db, cfg, { ...deps, now: Date.parse('2026-12-14T22:10:00Z') })).posted, 1, 'a failed one can be tried again');
});

test('igToken: the Instagram login is renewed weekly and kept sealed; a new .env login wins', { skip }, async () => {
  await db.query('DELETE FROM ig_token');
  const ig = { igUserId: 'IG1', igAccessToken: 'env-1', igApiUrl: 'https://graph.instagram.com/v24.0', engineSecret: 'x'.repeat(40) };
  const asked: string[] = [];
  let n = 0;
  const f = (async (u: string) => { asked.push(new URL(u).searchParams.get('access_token') ?? ''); return new Response(JSON.stringify({ access_token: `new-${++n}`, expires_in: 5184000 })); }) as unknown as typeof fetch;
  const t0 = Date.parse('2026-12-14T00:00:00Z');
  assert.equal(await igToken(db, ig, f, t0), 'new-1', 'renewed at first use');
  assert.equal(await igToken(db, ig, f, t0 + 86_400_000), 'new-1', 'not again within a week');
  assert.equal(await igToken(db, ig, f, t0 + 8 * 86_400_000), 'new-2', 'renewed from the kept login after a week');
  assert.deepEqual(asked, ['env-1', 'new-1']);
  const row = (await db.query('SELECT sealed FROM ig_token')).rows[0];
  assert.ok(!String(row.sealed).includes('new-2'), 'kept sealed');
  assert.equal(await igToken(db, { ...ig, igAccessToken: 'env-2' }, f, t0 + 9 * 86_400_000), 'new-3', 'a new .env login replaces the kept one');
  assert.equal(asked.at(-1), 'env-2');
  const fb = { ...ig, igApiUrl: 'https://graph.facebook.com/v24.0' };
  await db.query('DELETE FROM ig_token');
  assert.equal(await igToken(db, fb, f, t0), 'env-1', 'a Facebook Login token is used as it is');
});
