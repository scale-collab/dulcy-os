// Airtable attachments onto the server (migration step 1, part 2; Alex 2026-12-10: "yeah you can do that"). Every file in
// an attachment field of the Postgres copy (at_mirror) is downloaded once to AIRTABLE_MIRROR_FILES_DIR (a Docker volume),
// named by its Airtable attachment ID. at_mirror_files keeps the list: where it came from, its name, type and size.
// Nothing serves these files yet: HQ switches to the copy in a later step.
//
// Safe by design:
//   - No Airtable API reads: the list comes from the Postgres copy, the files from Airtable's own file links
//     (https://*.airtableusercontent.com only). Nothing is written to Airtable.
//   - Airtable's file links expire after about 2 hours, so a file is fetched only while its row was read in the last
//     110 minutes. An expired or refused link waits until the copy reads that row again (no retry loop).
//   - Bounded: at most FILES.maxFilesPerRun files and FILES.maxBytesPerRun bytes a run, one file at a time, one run at
//     a time (advisory lock), and nothing is downloaded while the disk has under FILES.minFreeBytes free.
//   - Secret fields and tables are never in the copy, so their files are never fetched.
//   - A file no longer in any copied row (removed in Airtable, or its row deleted) is removed from the server too.
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import type { Db } from '../db/pool.js';

export const FILES = {
  everyMs: 2 * 60_000,
  firstDelayMs: 90_000,
  maxFilesPerRun: 40,
  maxBytesPerRun: 150 * 1024 * 1024,
  /** One file over this is listed but not downloaded. */
  maxFileBytes: 500 * 1024 * 1024,
  /** Airtable's file links last about 2 hours from when the row was read. */
  urlFreshMs: 110 * 60_000,
  /** Leave at least this much disk free (the server ran out once, 2026-12-09). */
  minFreeBytes: 1.5 * 1024 * 1024 * 1024,
  gapMs: 250,
  timeoutMs: 5 * 60_000,
  lockKey: 'dulcy_at_mirror_files',
} as const;

export const FILE_HOST = /(^|\.)airtableusercontent\.com$/i;
const ATT_ID = /^att[A-Za-z0-9]{14}$/;

export interface FilesDeps {
  db: Db; dir: string;
  fetchImpl?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void>;
  /** Free bytes on the disk under dir (tests). Default: statfs. */
  freeBytes?: (dir: string) => Promise<number>;
  /** Allowed file host (tests use a local server). */
  allowHost?: RegExp; allowHttp?: boolean;
  maxFilesPerRun?: number; maxBytesPerRun?: number;
}
export interface FilesRun { busy?: boolean; listed: number; saved: number; bytes: number; removed: number; failed: number; stoppedForDisk: boolean; errors: string[] }

const short = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 300);
let running: Promise<FilesRun> | null = null;
export function _resetMirrorFiles() { running = null; }

/** One run: list every attachment in the copy, download the missing ones (bounded), remove the ones gone. Never throws. */
export function mirrorFilesRun(d: FilesDeps): Promise<FilesRun> {
  if (running) return running;
  running = runOnce(d).finally(() => { running = null; });
  return running;
}

async function runOnce(d: FilesDeps): Promise<FilesRun> {
  const empty = (): FilesRun => ({ listed: 0, saved: 0, bytes: 0, removed: 0, failed: 0, stoppedForDisk: false, errors: [] });
  let c: pg.PoolClient;
  try { c = await d.db.connect(); } catch (e) { return { ...empty(), errors: [short(e)] }; }
  try {
    const got = (await c.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [FILES.lockKey])).rows[0]?.ok;
    if (!got) return { ...empty(), busy: true };
    try { return await runLocked(d); } finally { await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [FILES.lockKey]).catch(() => {}); }
  } catch (e) {
    return { ...empty(), errors: [short(e)] };
  } finally { c.release(); }
}

/** Every attachment in the copy's attachment fields (newest read of each), into at_mirror_files. Returns how many. */
async function listFiles(db: Db, at: Date): Promise<number> {
  const r = await db.query(
    `INSERT INTO at_mirror_files (att_id, table_id, rec_id, field_id, filename, type, size, url, url_at, seen_at)
     SELECT DISTINCT ON (a->>'id') a->>'id', m.table_id, m.rec_id, f.id, COALESCE(a->>'filename',''), COALESCE(a->>'type',''),
            CASE WHEN (a->>'size') ~ '^[0-9]+$' THEN (a->>'size')::bigint END, a->>'url', m.synced_at, $1
       FROM at_mirror_tables t
       CROSS JOIN LATERAL jsonb_to_recordset(t.schema) AS f(id text, name text, type text)
       JOIN at_mirror m ON m.table_id = t.table_id AND m.fields ? f.id
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.fields->f.id) = 'array' THEN m.fields->f.id ELSE '[]'::jsonb END) AS a
      WHERE f.type = 'multipleAttachments' AND jsonb_typeof(a) = 'object' AND a->>'id' ~ '^att[A-Za-z0-9]{14}$' AND COALESCE(a->>'url','') <> ''
      ORDER BY a->>'id', m.synced_at DESC
     ON CONFLICT (att_id) DO UPDATE SET table_id=EXCLUDED.table_id, rec_id=EXCLUDED.rec_id, field_id=EXCLUDED.field_id,
       filename=EXCLUDED.filename, type=EXCLUDED.type, size=EXCLUDED.size, url=EXCLUDED.url, url_at=EXCLUDED.url_at, seen_at=EXCLUDED.seen_at`,
    [at]);
  return r.rowCount ?? 0;
}

async function runLocked(d: FilesDeps): Promise<FilesRun> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const f = d.fetchImpl ?? fetch;
  const freeBytes = d.freeBytes ?? (async (dir: string) => { const s = await statfs(dir); return Number(s.bavail) * Number(s.bsize); });
  const allowHost = d.allowHost ?? FILE_HOST;
  const maxFiles = d.maxFilesPerRun ?? FILES.maxFilesPerRun;
  const maxBytes = d.maxBytesPerRun ?? FILES.maxBytesPerRun;
  const res: FilesRun = { listed: 0, saved: 0, bytes: 0, removed: 0, failed: 0, stoppedForDisk: false, errors: [] };
  await mkdir(d.dir, { recursive: true });
  const runAt = new Date(now());
  res.listed = await listFiles(d.db, runAt);

  // Gone: in no copied row any more. Only when the list found something (an empty copy never wipes the files).
  if (res.listed > 0) {
    const gone = (await d.db.query(`DELETE FROM at_mirror_files WHERE seen_at < $1 RETURNING att_id, path`, [runAt])).rows as { att_id: string; path: string | null }[];
    for (const g of gone) if (g.path && ATT_ID.test(g.att_id)) await rm(path.join(d.dir, g.att_id), { force: true }).catch(() => {});
    res.removed = gone.length;
  }

  // To fetch: not saved, link read in the last 110 min, not already refused for this same link, not too big.
  const todo = (await d.db.query(
    `SELECT att_id, url, size FROM at_mirror_files
      WHERE path IS NULL AND url_at > $1 AND (failed_at IS NULL OR url_at > failed_at) AND (size IS NULL OR size <= $2)
      ORDER BY url_at DESC, att_id LIMIT $3`,
    [new Date(now() - FILES.urlFreshMs), FILES.maxFileBytes, maxFiles])).rows as { att_id: string; url: string; size: string | null }[];
  // Too big: said once, never fetched.
  await d.db.query(`UPDATE at_mirror_files SET error=$2 WHERE path IS NULL AND size > $1 AND error <> $2`, [FILES.maxFileBytes, `over ${FILES.maxFileBytes / 1048576} MB: not copied`]);

  let first = true;
  for (const t of todo) {
    const size = t.size == null ? 0 : Number(t.size);
    if (res.bytes + size > maxBytes && res.saved > 0) break;
    if ((await freeBytes(d.dir)) - size < FILES.minFreeBytes) { res.stoppedForDisk = true; res.errors.push('disk: under 1.5 GB free, no file copied'); break; }
    if (!first) await sleep(FILES.gapMs);
    first = false;
    const file = path.join(d.dir, t.att_id);
    const part = `${file}.part`;
    try {
      if (!ATT_ID.test(t.att_id)) throw new Error('bad attachment id');
      const u = new URL(t.url);
      if (!(u.protocol === 'https:' || (d.allowHttp && u.protocol === 'http:')) || !allowHost.test(u.hostname)) throw new Error(`not an Airtable file link (${u.hostname})`);
      const r = await f(u, { signal: AbortSignal.timeout(FILES.timeoutMs), redirect: 'follow' });
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}${r.status === 403 || r.status === 410 ? ' (link expired: waits for the next read of the row)' : ''}`);
      let n = 0;
      const count = new Transform({ transform(chunk, _e, cb) { n += chunk.length; cb(n > FILES.maxFileBytes ? new Error('file over the size limit') : null, chunk); } });
      await pipeline(Readable.fromWeb(r.body as any), count, createWriteStream(part));
      await rename(part, file);
      await d.db.query(`UPDATE at_mirror_files SET path=$2, bytes=$3, saved_at=$4, error='', failed_at=NULL WHERE att_id=$1`, [t.att_id, t.att_id, n, new Date(now())]);
      res.saved++; res.bytes += n;
    } catch (e) {
      await rm(part, { force: true }).catch(() => {});
      const msg = short(e);
      await d.db.query(`UPDATE at_mirror_files SET error=$2, failed_at=$3, tries=tries+1 WHERE att_id=$1`, [t.att_id, msg, new Date(now())]);
      res.failed++; res.errors.push(`${t.att_id}: ${msg}`);
    }
  }
  return res;
}

/** Every FILES.everyMs while the engine runs. Returns the stop. */
export function startMirrorFiles(d: FilesDeps, signal?: AbortSignal): () => void {
  const tick = () => {
    if (signal?.aborted) return;
    void mirrorFilesRun(d).then((r) => {
      if (r.busy || (!r.saved && !r.removed && !r.errors.length)) return;
      console.log(JSON.stringify({ level: r.errors.length ? 'warn' : 'info', message: 'airtable files', saved: r.saved, mb: Math.round(r.bytes / 1048576), removed: r.removed, failed: r.failed, ...(r.stoppedForDisk ? { stoppedForDisk: true } : {}), ...(r.errors.length ? { errors: r.errors.slice(0, 5) } : {}) }));
    });
  };
  const first = setTimeout(tick, FILES.firstDelayMs); first.unref?.();
  const t = setInterval(tick, FILES.everyMs); t.unref?.();
  const stop = () => { clearTimeout(first); clearInterval(t); };
  signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

/** For `cli.js airtable-mirror status`: how many files, how many on the server, size, waiting, failed. */
export async function filesStatus(db: Db, now = Date.now()): Promise<{ total: number; saved: number; savedMb: number; queued: number; waiting: number; failed: number; tooBig: number; errors: { error: string; n: number }[] }> {
  // queued: link still fresh, downloads on the next runs (40 every 2 min). waiting: link expired, comes after the
  // copy reads that row in full again (big tables: every 2 h or daily).
  const r = (await db.query(
    `SELECT count(*)::int AS total, count(path)::int AS saved, COALESCE(sum(bytes) FILTER (WHERE path IS NOT NULL),0)::bigint AS bytes,
            count(*) FILTER (WHERE path IS NULL AND error = '' AND url_at > $1)::int AS queued,
            count(*) FILTER (WHERE path IS NULL AND error = '' AND (url_at IS NULL OR url_at <= $1))::int AS waiting,
            count(*) FILTER (WHERE path IS NULL AND error <> '' AND error NOT LIKE 'over %')::int AS failed,
            count(*) FILTER (WHERE path IS NULL AND error LIKE 'over %')::int AS too_big
       FROM at_mirror_files`, [new Date(now - FILES.urlFreshMs)])).rows[0];
  const errs = (await db.query(`SELECT regexp_replace(error, '^HTTP ([0-9]+).*', 'HTTP \\1') AS error, count(*)::int AS n FROM at_mirror_files WHERE path IS NULL AND error <> '' GROUP BY 1 ORDER BY 2 DESC LIMIT 5`)).rows;
  return { total: r.total, saved: r.saved, savedMb: Math.round(Number(r.bytes) / 1048576), queued: r.queued, waiting: r.waiting, failed: r.failed, tooBig: r.too_big, errors: errs };
}
