// Airtable attachments copied to the server (migration step 1, Alex 2026-12-10). Real Postgres (TEST_DATABASE_URL; skipped
// when unset), a fake fetch for Airtable's file links, a temp folder for the files.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { mirrorFilesRun, filesStatus, _resetMirrorFiles, FILES } from '../src/airtable/mirrorFiles.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
let dir: string;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });

const MIN = 60_000;
let clock = Date.parse('2026-12-10T22:00:00Z');
const now = () => clock;
const GB = 1024 ** 3;
let free = 10 * GB;
const fetched: string[] = [];
const bodies = new Map<string, string | number>(); // url → content, or an HTTP status

const fakeFetch = (async (u: URL | string) => {
  const k = String(u); fetched.push(k);
  const b = bodies.get(k);
  if (b === undefined) return new Response('nope', { status: 404 });
  if (typeof b === 'number') return new Response('', { status: b });
  return new Response(b, { status: 200 });
}) as unknown as typeof fetch;

const run = (o: { maxFilesPerRun?: number } = {}) => mirrorFilesRun({ db, dir, fetchImpl: fakeFetch, now, sleep: async () => {}, freeBytes: async () => free, ...o });
const link = (n: string) => `https://v5.airtableusercontent.com/v3/u/1/${n}?sig=x`;
const att = (id: string, name: string, size?: number, u = link(id)) => ({ id, url: u, filename: name, type: 'application/pdf', ...(size !== undefined ? { size } : {}) });

async function table(id: string, name: string) {
  await db.query(`INSERT INTO at_mirror_tables (table_id, name, schema) VALUES ($1,$2,$3)`,
    [id, name, JSON.stringify([{ id: 'fldName', name: 'Name', type: 'singleLineText' }, { id: 'fldFiles', name: 'Files', type: 'multipleAttachments' }, { id: 'fldLook', name: 'Files (from X)', type: 'multipleLookupValues' }])]);
}
async function row(table: string, rec: string, files: unknown[], syncedAgoMin = 1, extra: Record<string, unknown> = {}) {
  await db.query(`INSERT INTO at_mirror (table_id, rec_id, fields, synced_at) VALUES ($1,$2,$3,$4)
    ON CONFLICT (table_id, rec_id) DO UPDATE SET fields=EXCLUDED.fields, synced_at=EXCLUDED.synced_at`,
    [table, rec, JSON.stringify({ fldName: rec, fldFiles: files, ...extra }), new Date(clock - syncedAgoMin * MIN)]);
}
const A1 = 'attAAAAAAAAAAAAA1', A2 = 'attAAAAAAAAAAAAA2', A3 = 'attAAAAAAAAAAAAA3';

beforeEach(async () => {
  _resetMirrorFiles(); fetched.length = 0; bodies.clear(); free = 10 * GB; clock = Date.parse('2026-12-10T22:00:00Z');
  if (skip) return;
  await db.query(`DELETE FROM at_mirror`); await db.query(`DELETE FROM at_mirror_tables`); await db.query(`DELETE FROM at_mirror_files`);
  dir = await mkdtemp(path.join(tmpdir(), 'atfiles-'));
});

test('every attachment in the copy is saved once, named by its attachment ID; a lookup copy is not a second file', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'contract.pdf', 5), att(A2, 'logo.png', 3)], 1, { fldLook: [att(A1, 'contract.pdf', 5)] });
  bodies.set(link(A1), 'hello'); bodies.set(link(A2), 'png');
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.equal(r.listed, 2); assert.equal(r.saved, 2); assert.equal(r.bytes, 8);
  assert.equal(await readFile(path.join(dir, A1), 'utf8'), 'hello');
  assert.deepEqual((await readdir(dir)).sort(), [A1, A2], 'no .part files left');
  const f = (await db.query(`SELECT * FROM at_mirror_files WHERE att_id=$1`, [A1])).rows[0];
  assert.equal(f.filename, 'contract.pdf'); assert.equal(f.rec_id, 'recDOC00000000001'); assert.equal(f.field_id, 'fldFiles'); assert.equal(Number(f.bytes), 5);
  // Next run: nothing fetched again.
  fetched.length = 0;
  const r2 = await run();
  assert.equal(r2.saved, 0); assert.equal(fetched.length, 0);
  const st = await filesStatus(db, clock);
  assert.deepEqual([st.total, st.saved, st.waiting, st.failed], [2, 2, 0, 0]);
});

test('a link older than 110 minutes is not tried; it is once the row is read again', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf')], 120);
  bodies.set(link(A1), 'x');
  const r = await run();
  assert.equal(r.saved, 0); assert.equal(fetched.length, 0);
  assert.equal((await filesStatus(db, clock)).waiting, 1);
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf')], 1);
  await run({ maxFilesPerRun: 0 });
  assert.deepEqual([(await filesStatus(db, clock)).queued, (await filesStatus(db, clock)).waiting], [1, 0], 'fresh link: downloading next');
  const r2 = await run();
  assert.equal(r2.saved, 1);
});

test('an expired link (410) is not retried until the row brings a newer link', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf')], 5);
  bodies.set(link(A1), 410);
  const r = await run();
  assert.equal(r.failed, 1); assert.match(r.errors[0], /410.*expired/);
  clock += 2 * MIN; fetched.length = 0;
  await run();
  assert.equal(fetched.length, 0, 'same link: not tried again');
  bodies.set(link(A1), 'ok');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf')], 0);
  const r3 = await run();
  assert.equal(r3.saved, 1);
  const f = (await db.query(`SELECT error, failed_at FROM at_mirror_files WHERE att_id=$1`, [A1])).rows[0];
  assert.equal(f.error, ''); assert.equal(f.failed_at, null);
});

test('only Airtable file links over https are fetched', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf', 1, 'https://evil.example.com/a'), att(A2, 'b.pdf', 1, 'http://v5.airtableusercontent.com/b')]);
  const r = await run();
  assert.equal(fetched.length, 0);
  assert.equal(r.failed, 2);
  assert.ok(r.errors.every((e) => /not an Airtable file link/.test(e)));
});

test('a file gone from the copy is removed from the server; an empty copy removes nothing', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf'), att(A2, 'b.pdf')]);
  bodies.set(link(A1), 'a'); bodies.set(link(A2), 'b');
  await run();
  // Removed from the field in Airtable (the copy read the change). Runs are 2 minutes apart.
  clock += 2 * MIN;
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf')]);
  const r = await run();
  assert.equal(r.removed, 1);
  assert.deepEqual(await readdir(dir), [A1]);
  // The whole copy empty (never expected): nothing is removed.
  await db.query(`DELETE FROM at_mirror`);
  clock += 2 * MIN;
  const r2 = await run();
  assert.equal(r2.listed, 0); assert.equal(r2.removed, 0);
  assert.deepEqual(await readdir(dir), [A1]);
});

test('disk guard: under 1.5 GB free, nothing is downloaded', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf', 100)]);
  bodies.set(link(A1), 'x');
  free = FILES.minFreeBytes + 50;
  const r = await run();
  assert.equal(r.stoppedForDisk, true); assert.equal(r.saved, 0); assert.equal(fetched.length, 0);
});

test('bounded: at most maxFilesPerRun files a run; a file over the size limit is never fetched', { skip }, async () => {
  await table('tblDocs000000001', 'Documents');
  await row('tblDocs000000001', 'recDOC00000000001', [att(A1, 'a.pdf', 1), att(A2, 'b.pdf', 1), att(A3, 'huge.mov', FILES.maxFileBytes + 1)]);
  bodies.set(link(A1), 'a'); bodies.set(link(A2), 'b'); bodies.set(link(A3), 'z');
  const r = await run({ maxFilesPerRun: 1 });
  assert.equal(r.saved, 1);
  const r2 = await run({ maxFilesPerRun: 1 });
  assert.equal(r2.saved, 1);
  const r3 = await run({ maxFilesPerRun: 1 });
  assert.equal(r3.saved, 0);
  assert.ok(!fetched.includes(link(A3)));
  const st = await filesStatus(db, clock);
  assert.deepEqual([st.saved, st.tooBig], [2, 1]);
});

test('one run at a time (advisory lock)', { skip }, async () => {
  const c = await db.connect();
  try {
    await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [FILES.lockKey]);
    const r = await run();
    assert.equal(r.busy, true);
    await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [FILES.lockKey]);
  } finally { c.release(); }
  await rm(dir, { recursive: true, force: true });
});
