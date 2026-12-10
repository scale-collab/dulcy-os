// Airtable → Postgres copy (migration step 1, Alex 2026-12-10: "Yes start it"; Airtable costs $54/month and has lost
// saves before, so everything moves to Postgres). Every table of the Dulcy base is copied into at_mirror, one row per
// record, fields keyed by field ID. Nothing reads the copy yet: HQ switches to it in a later step.
//
// Safe by design:
//   - Read-only on Airtable: only the schema read and listRecords. It never writes, deletes or comments.
//   - Paced: one read about every AIRTABLE_MIRROR_GAP_MS (default 1 s) on top of the shared pacer, at most
//     AIRTABLE_MIRROR_PAGES_PER_RUN reads a run (one run a minute), and a 429 stops the run at once. n8n keeps its room.
//   - Secrets are never copied: the EmailBison key field, and any field or table whose name looks like a password,
//     key, token or credential (SECRET_FIELD / SECRET_TABLE). `cli.js airtable-mirror status` lists what was skipped.
//
// How it stays current: every 5 minutes a table's changed rows (LAST_MODIFIED_TIME); a full re-read on a schedule by
// size (15 min under 1,000 rows, 2 h under 5,000, else daily), which also catches formula/rollup changes and removes
// rows deleted in Airtable. A full re-read goes to the end once started (a run can then take minutes; runs never
// overlap) and deletes nothing until it ends.
//
// Review fixes (2026-12-10, before the first deploy):
//   - One run at a time across processes too (a Postgres advisory lock): `cli.js airtable-mirror run` while the engine
//     runs its own could start two full re-reads of one table, and each would delete the other's rows.
//   - A full re-read deletes only rows it did not see AND that were last written before it started.
//   - Too many changes for one run's reads (a bulk edit): the table is read in full instead. Before, the same first pages
//     were read every minute and nothing else (no full re-read of any table) got a turn.
//   - A field that becomes secret is removed from rows already copied at the next schema read, not at the next full read.
//   - A text with a NUL character (Postgres refuses it in JSON) no longer blocks a table forever: NULs are dropped.
//   - An unknown field or table (422/404) reads the schema again on the next run.
import type pg from 'pg';
import type { Db } from '../db/pool.js';
import { BISON_KEY_FIELD, type AirtableClient, type AirtableRecord } from '../providers/airtable.js';
import { RetryableError } from '../errors.js';

export const MIRROR = {
  everyMs: 60_000,
  firstDelayMs: 45_000,
  incrementalEveryMs: 5 * 60_000,
  overlapMs: 2 * 60_000,
  schemaEveryMs: 30 * 60_000,
  /** A full re-read, once started in a run, goes on to the end in that run (Airtable's page place can expire between
   *  runs), up to this many reads (100,000 rows; Emails is about 42,000). It is still one read a gap apart. */
  sweepMaxPages: 1000,
  /** Postgres advisory lock key: one copy run at a time across the engine and the CLI. */
  lockKey: 'dulcy_at_mirror',
} as const;

/** Field names never copied (plain-text secrets in Airtable: passwords, keys, tokens). Skipping too much is the safe side. */
export const SECRET_FIELD = /pass\s*word|passwd|passcode|api[\s_-]*key|\bapi\b|secret|token|credential|private[\s_-]*key|\b2fa\b|totp|recovery\s*code|login\s*(info|details)/i;
/** Whole tables never copied. */
export const SECRET_TABLE = /^\s*api(s|\s*keys?)?\s*$|credential|password/i;

/** Names that match SECRET_FIELD but hold no secret, copied on Alex's word. Onboarding's yes/no "Do you have app based
 *  2FA enabled?" (Alex 2026-12-10: "that question can be okay because its just a yes or no"). */
export const NOT_SECRET_FIELD = /^\s*do you have app based 2fa enabled\??\s*$/i;

export function isSecretField(f: { id: string; name: string }): boolean {
  if (f.id === BISON_KEY_FIELD) return true;
  if (NOT_SECRET_FIELD.test(f.name)) return false;
  return SECRET_FIELD.test(f.name);
}

/** How often a table is read in full, by its size. */
export function fullEveryMs(rows: number): number {
  if (rows <= 1000) return 15 * 60_000;
  if (rows <= 5000) return 2 * 3600_000;
  return 24 * 3600_000;
}

type MirrorAt = Pick<AirtableClient, 'tables' | 'listPage'>;
export interface MirrorDeps { db: Db; at: MirrorAt; gapMs?: number; pagesPerRun?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }
export interface MirrorRun { busy?: boolean; schema: boolean; pages: number; rows: number; tables: { id: string; name: string; mode: 'changed' | 'full' | 'full-part'; rows: number }[]; stoppedBy429: boolean; errors: string[]; ms: number }

interface TableRow { table_id: string; name: string; schema: { id: string; name: string; type: string }[]; skipped: string[]; rows: number; last_sync: Date | null; last_full: Date | null; sweep: string | null; sweep_offset: string | null; sweep_started: Date | null }

let lastSchemaAt = 0;
let running: Promise<MirrorRun> | null = null;
export function _resetMirror() { lastSchemaAt = 0; running = null; }

const short = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 300);

/** Re-read the base's tables and fields (one Airtable read). Tables gone from Airtable leave the copy. */
async function refreshSchema(db: Db, at: MirrorAt): Promise<void> {
  const tables = await at.tables();
  if (!tables.length) return; // an empty answer never wipes the copy
  for (const t of tables) {
    const fields = (t.fields ?? []).map((f) => ({ id: f.id, name: f.name, type: f.type }));
    const secretIds = fields.filter(isSecretField).map((f) => f.id);
    const skipped = SECRET_TABLE.test(t.name) ? ['(whole table)'] : fields.filter(isSecretField).map((f) => f.name);
    await db.query(
      `INSERT INTO at_mirror_tables (table_id, name, schema, skipped, updated_at) VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (table_id) DO UPDATE SET name=EXCLUDED.name, schema=EXCLUDED.schema, skipped=EXCLUDED.skipped, updated_at=now()`,
      [t.id, t.name, JSON.stringify(fields), skipped]);
    // A field renamed into a secret one: its values already copied go now, not at the next full read.
    if (secretIds.length) {
      await db.query(`UPDATE at_mirror SET fields = fields - $2::text[] WHERE table_id=$1 AND fields ?| $2::text[]`, [t.id, secretIds]);
    }
  }
  const ids = tables.map((t) => t.id);
  await db.query(`DELETE FROM at_mirror WHERE NOT (table_id = ANY($1::text[]))`, [ids]);
  await db.query(`DELETE FROM at_mirror_tables WHERE NOT (table_id = ANY($1::text[]))`, [ids]);
  // A table that became secret by name: its copied rows go.
  await db.query(`DELETE FROM at_mirror WHERE table_id IN (SELECT table_id FROM at_mirror_tables WHERE '(whole table)' = ANY(skipped))`);
}

/** Postgres refuses NUL (\u0000) inside JSON text: drop it rather than fail the page forever. */
const noNul = (_k: string, v: unknown) => (typeof v === 'string' && v.includes('\0') ? v.replace(/\0/g, '') : v);

/** synced_at comes from the run's clock, the same one a full re-read's start uses (the delete guard compares them). */
async function upsert(db: Db, tableId: string, recs: AirtableRecord[], sweep: string | null, at: Date): Promise<void> {
  if (!recs.length) return;
  await db.query(
    `INSERT INTO at_mirror (table_id, rec_id, fields, created_time, sweep, synced_at)
     SELECT $1, r, f, c, $5, $6 FROM unnest($2::text[], $3::jsonb[], $4::timestamptz[]) AS x(r, f, c)
     ON CONFLICT (table_id, rec_id) DO UPDATE SET fields=EXCLUDED.fields, created_time=COALESCE(EXCLUDED.created_time, at_mirror.created_time),
       sweep=COALESCE(EXCLUDED.sweep, at_mirror.sweep), synced_at=EXCLUDED.synced_at`,
    [tableId, recs.map((r) => r.id), recs.map((r) => JSON.stringify(r.fields, noNul)), recs.map((r) => r.createdTime ?? null), sweep, at]);
}

const newSweep = (now: number) => `s${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** One run: at most pagesPerRun Airtable reads. One run at a time; never throws. */
export function mirrorRun(d: MirrorDeps): Promise<MirrorRun> {
  if (running) return running;
  running = runOnce(d).finally(() => { running = null; });
  return running;
}

/** Holds a Postgres advisory lock for the run, so the engine's runs and `cli.js airtable-mirror run` never overlap. */
async function runOnce(d: MirrorDeps): Promise<MirrorRun> {
  const now = d.now ?? Date.now;
  let c: pg.PoolClient;
  try { c = await d.db.connect(); } catch (e) { return { schema: false, pages: 0, rows: 0, tables: [], stoppedBy429: false, errors: [short(e)], ms: 0 }; }
  try {
    const got = (await c.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [MIRROR.lockKey])).rows[0]?.ok;
    if (!got) return { busy: true, schema: false, pages: 0, rows: 0, tables: [], stoppedBy429: false, errors: [], ms: 0 };
    try { return await runLocked(d, now); } finally { await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIRROR.lockKey]).catch(() => {}); }
  } catch (e) {
    return { schema: false, pages: 0, rows: 0, tables: [], stoppedBy429: false, errors: [short(e)], ms: 0 };
  } finally { c.release(); }
}

async function runLocked(d: MirrorDeps, now: () => number): Promise<MirrorRun> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const gapMs = d.gapMs ?? 1000;
  const budget = d.pagesPerRun ?? 40;
  const t0 = now();
  const res: MirrorRun = { schema: false, pages: 0, rows: 0, tables: [], stoppedBy429: false, errors: [], ms: 0 };
  let first = true;
  const page = async (tableId: string, o: { formula?: string; fieldIds: string[]; offset?: string }) => {
    if (!first) await sleep(gapMs);
    first = false;
    res.pages++;
    return d.at.listPage(tableId, o);
  };
  try {
    const known = await d.db.query(`SELECT count(*)::int AS n FROM at_mirror_tables`);
    if (!known.rows[0].n || now() - lastSchemaAt > MIRROR.schemaEveryMs) {
      await refreshSchema(d.db, d.at); res.pages++; first = false;
      lastSchemaAt = now(); res.schema = true;
    }
    const all = (await d.db.query(`SELECT * FROM at_mirror_tables ORDER BY name`)).rows as TableRow[];
    const tables = all.filter((t) => !t.skipped.includes('(whole table)'));
    const ms = (x: Date | null) => (x ? new Date(x).getTime() : 0);
    // Order: full re-reads already under way, then changed rows (oldest first), then new full re-reads (oldest first).
    // A table due for a full re-read is not also read for changes (the full read covers them).
    const going = tables.filter((t) => t.sweep);
    const due = tables.filter((t) => !t.sweep && (!t.last_full || now() - ms(t.last_full) >= fullEveryMs(t.rows))).sort((a, b) => ms(a.last_full) - ms(b.last_full));
    const dueIds = new Set(due.map((t) => t.table_id));
    const changed = tables.filter((t) => !t.sweep && t.last_full && !dueIds.has(t.table_id) && now() - ms(t.last_sync) >= MIRROR.incrementalEveryMs).sort((a, b) => ms(a.last_sync) - ms(b.last_sync));
    const plan: { t: TableRow; mode: 'changed' | 'full' }[] = [...going.map((t) => ({ t, mode: 'full' as const })), ...changed.map((t) => ({ t, mode: 'changed' as const })), ...due.map((t) => ({ t, mode: 'full' as const }))];
    const done = new Set<string>();
    for (const { t, mode } of plan) {
      if (res.pages >= budget) break;
      if (done.has(t.table_id)) continue;
      done.add(t.table_id);
      const fieldIds = t.schema.filter((f) => !isSecretField(f)).map((f) => f.id);
      if (!fieldIds.length) continue;
      try {
        if (mode === 'changed') {
          const started = new Date(now());
          const since = new Date(ms(t.last_sync) - MIRROR.overlapMs).toISOString();
          let offset: string | undefined; let n = 0; let finished = false;
          while (res.pages < budget) {
            const p = await page(t.table_id, { formula: `IS_AFTER(LAST_MODIFIED_TIME(),'${since}')`, fieldIds, offset });
            await upsert(d.db, t.table_id, p.records, null, new Date(now()));
            n += p.records.length; offset = p.offset;
            if (!offset) { finished = true; break; }
          }
          if (finished) await d.db.query(`UPDATE at_mirror_tables SET last_sync=$2, error='', updated_at=now() WHERE table_id=$1`, [t.table_id, started]);
          // Out of reads mid-way (a bulk edit): reading the same changes again each run would never end and would starve
          // every other table, so this table is read in full from the next run on (a full read covers every change).
          else await d.db.query(`UPDATE at_mirror_tables SET sweep=$2, sweep_offset=NULL, sweep_started=$3, updated_at=now() WHERE table_id=$1 AND sweep IS NULL`, [t.table_id, newSweep(now()), started]);
          res.rows += n; res.tables.push({ id: t.table_id, name: t.name, mode, rows: n });
        } else {
          let sweep = t.sweep; let offset = t.sweep_offset ?? undefined; let started = t.sweep_started ? new Date(t.sweep_started) : null;
          if (!sweep) {
            sweep = newSweep(now()); started = new Date(now()); offset = undefined;
            await d.db.query(`UPDATE at_mirror_tables SET sweep=$2, sweep_offset=NULL, sweep_started=$3, updated_at=now() WHERE table_id=$1`, [t.table_id, sweep, started]);
          }
          let n = 0; let finished = false;
          while (res.pages < MIRROR.sweepMaxPages) {
            const p = await page(t.table_id, { fieldIds, offset });
            await upsert(d.db, t.table_id, p.records, sweep, new Date(now()));
            n += p.records.length; offset = p.offset;
            await d.db.query(`UPDATE at_mirror_tables SET sweep_offset=$2, updated_at=now() WHERE table_id=$1`, [t.table_id, offset ?? null]);
            if (!offset) { finished = true; break; }
          }
          if (finished) {
            // Every row was seen in this re-read: rows not seen were deleted in Airtable. A row written after the re-read
            // started (by anything) existed then, so it stays; if it was deleted later, the next full read removes it.
            await d.db.query(`DELETE FROM at_mirror WHERE table_id=$1 AND sweep IS DISTINCT FROM $2 AND synced_at < $3`, [t.table_id, sweep, started]);
            const c = await d.db.query(`SELECT count(*)::int AS n FROM at_mirror WHERE table_id=$1`, [t.table_id]);
            await d.db.query(`UPDATE at_mirror_tables SET rows=$2, last_full=$3, last_sync=GREATEST(COALESCE(last_sync, $3), $3), sweep=NULL, sweep_offset=NULL, sweep_started=NULL, error='', updated_at=now() WHERE table_id=$1`,
              [t.table_id, c.rows[0].n, started]);
          }
          res.rows += n; res.tables.push({ id: t.table_id, name: t.name, mode: finished ? 'full' : 'full-part', rows: n });
        }
      } catch (e) {
        const msg = short(e);
        if (e instanceof RetryableError && /429/.test(msg)) { res.stoppedBy429 = true; res.errors.push(`${t.name}: ${msg}`); break; }
        // An expired place in a full re-read (Airtable's 422 iterator error): start that table's re-read again next time.
        // A 422 or 404 can also be a field or table removed since the last schema read: read the schema again next run.
        const reset = /422|ITERATOR|offset/i.test(msg);
        if (/HTTP (422|404)/.test(msg)) lastSchemaAt = 0;
        await d.db.query(`UPDATE at_mirror_tables SET error=$2, ${reset ? 'sweep=NULL, sweep_offset=NULL, sweep_started=NULL,' : ''} updated_at=now() WHERE table_id=$1`, [t.table_id, msg]);
        res.errors.push(`${t.name}: ${msg}`);
      }
    }
  } catch (e) {
    if (e instanceof RetryableError && /429/.test(short(e))) res.stoppedBy429 = true;
    res.errors.push(short(e));
  }
  res.ms = now() - t0;
  return res;
}

/** Every MIRROR.everyMs while the engine runs. Returns the stop. */
export function startMirror(d: MirrorDeps, signal?: AbortSignal): () => void {
  const tick = () => {
    if (signal?.aborted) return;
    void mirrorRun(d).then((r) => {
      if (r.busy) return; // a CLI run holds the lock: this minute is skipped
      if (r.errors.length || r.rows) console.log(JSON.stringify({ level: r.errors.length ? 'warn' : 'info', message: 'airtable mirror', pages: r.pages, rows: r.rows, tables: r.tables.length, ...(r.stoppedBy429 ? { stoppedBy429: true } : {}), ...(r.errors.length ? { errors: r.errors.slice(0, 5) } : {}), ms: r.ms }));
    });
  };
  const first = setTimeout(tick, MIRROR.firstDelayMs); first.unref?.();
  const t = setInterval(tick, MIRROR.everyMs); t.unref?.();
  const stop = () => { clearTimeout(first); clearInterval(t); };
  signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

/** For `cli.js airtable-mirror status`: one line per table. */
export async function mirrorStatus(db: Db): Promise<{ name: string; id: string; rows: number; lastSync: string; lastFull: string; inProgress: boolean; skipped: string[]; error: string }[]> {
  const r = await db.query(`SELECT t.*, (SELECT count(*)::int FROM at_mirror m WHERE m.table_id=t.table_id) AS have FROM at_mirror_tables t ORDER BY t.name`);
  const iso = (x: Date | null) => (x ? new Date(x).toISOString().slice(0, 16).replace('T', ' ') : '-');
  return (r.rows as any[]).map((t) => ({ name: t.name, id: t.table_id, rows: t.have, lastSync: iso(t.last_sync), lastFull: iso(t.last_full), inProgress: !!t.sweep, skipped: t.skipped, error: t.error }));
}
