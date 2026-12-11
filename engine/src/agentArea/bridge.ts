// Bridged tables (Airtable → Postgres step 3, Alex 2026-12-11): Emails and Dulcy Reply Agent Events. Reads come from
// Postgres; writes still go to Airtable first (providers/airtable.ts: Airtable gives the record ID and works out the
// formulas, and its answer is stored here), so n8n and the Airtable automations that still use these tables keep
// working unchanged. What they change in Airtable is pulled in here every 30 seconds:
//   • the rows Airtable changed since the last pull (2 minutes of overlap), all fields, newest wins (Emails compares its
//     own "last_updated_time" field, so an older copy never overwrites a newer one);
//   • rows deleted in Airtable are removed here once the Airtable copy (at_mirror) has read the table in full without
//     them (a day of margin; deletes in these tables are rare).
// When the last outside writer of a table is switched to the engine, the bridge for it is turned off (spec.ts) and the
// table is Postgres only, like the agent area.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { AREA_TABLES, type AreaTable } from './spec.js';
import { AreaStore, type AreaRecord, type Q } from './store.js';

export type BridgeAt = Pick<AirtableClient, 'listPage'>;
export const BRIDGE = { everyMs: 30_000, overlapMs: 2 * 60_000, maxPages: 30 } as const;

const fieldIds = (t: AreaTable) => t.fields.filter((f) => f.type !== 'button').map((f) => f.id);

/** One pull of a bridged table. Returns rows applied and whether every changed row was read. */
export async function bridgePull(db: Q, at: BridgeAt, t: AreaTable, o: { since: Date; now?: () => Date; maxPages?: number } ): Promise<{ applied: number; read: number; done: boolean; cursor: Date }> {
  const now = o.now ?? (() => new Date());
  const store = new AreaStore(db, { now });
  const started = now();
  const formula = `IS_AFTER(LAST_MODIFIED_TIME(),'${new Date(o.since.getTime() - BRIDGE.overlapMs).toISOString()}')`;
  let offset: string | undefined; let pages = 0, read = 0, applied = 0; let last: Date | null = null;
  do {
    const page = await at.listPage(t.id, { fieldIds: fieldIds(t), formula, ...(t.lmtField ? { sort: [{ field: t.lmtField, direction: 'asc' as const }] } : {}), ...(offset ? { offset } : {}) });
    for (const r of page.records) {
      read++;
      if (await store.putCopied(t.id, r as AreaRecord, 'bridge', true)) applied++;
      if (t.lmtField) { const ms = Date.parse(String(r.fields[t.lmtField] ?? '')); if (Number.isFinite(ms)) last = new Date(ms); }
    }
    offset = page.offset; pages++;
  } while (offset && pages < (o.maxPages ?? BRIDGE.maxPages));
  const done = !offset;
  // All read: next time from when this pull began. Not all (a bulk change): from the newest change read, when the rows
  // came oldest first; else the same window again.
  const cursor = done ? started : last && last.getTime() > o.since.getTime() ? last : o.since;
  return { applied, read, done, cursor };
}

/** Rows deleted in Airtable: gone from the Airtable copy's last full read (and made more than a day before it). */
export async function bridgeSweep(db: Q, t: AreaTable): Promise<number> {
  const r = await db.query(
    `DELETE FROM agent_area a USING at_mirror_tables mt
      WHERE a.table_id=$1 AND mt.table_id=$1 AND mt.last_full IS NOT NULL AND a.origin <> 'pg'
        AND a.created_time < mt.last_full - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM at_mirror m WHERE m.table_id=a.table_id AND m.rec_id=a.rec_id)`, [t.id]);
  return r.rowCount ?? 0;
}

/** Every 30 s (engine): pull each moved, bridged table; every 10 minutes the delete sweep. */
export function startAreaBridge(db: Db, at: BridgeAt, signal: AbortSignal, everyMs = BRIDGE.everyMs): void {
  let running = false; let lastSweep = 0;
  const tick = async () => {
    if (running) return; running = true;
    try {
      const moved = (await db.query(`SELECT table_id, bridge_cursor, moved_at FROM agent_area_tables WHERE state='postgres'`)).rows;
      for (const st of moved) {
        const t = AREA_TABLES.find((x) => x.id === st.table_id);
        if (!t?.bridge) continue;
        try {
          const since = new Date(st.bridge_cursor ?? st.moved_at ?? Date.now() - 10 * 60_000);
          const r = await bridgePull(db, at, t, { since });
          await db.query(`UPDATE agent_area_tables SET bridge_cursor=$2, bridge_pulled=bridge_pulled+$3, bridge_at=now(), bridge_error='', updated_at=now() WHERE table_id=$1`, [t.id, r.cursor, r.applied]);
          if (!r.done) console.error(JSON.stringify({ level: 'warn', message: `bridge: ${t.name} had more changes than one pull reads (${r.read}); continuing next pull` }));
        } catch (e) {
          const msg = String((e as Error).message ?? e).slice(0, 300);
          await db.query(`UPDATE agent_area_tables SET bridge_error=$2, updated_at=now() WHERE table_id=$1`, [t.id, msg]).catch(() => undefined);
          console.error(JSON.stringify({ level: 'error', message: `bridge pull failed: ${t.name}`, err: msg }));
        }
      }
      if (Date.now() - lastSweep > 10 * 60_000) {
        lastSweep = Date.now();
        for (const st of moved) {
          const t = AREA_TABLES.find((x) => x.id === st.table_id);
          if (!t?.bridge) continue;
          const n = await bridgeSweep(db, t).catch(() => 0);
          if (n) console.error(JSON.stringify({ level: 'info', message: `bridge: ${n} row(s) deleted in Airtable ${t.name} removed from Postgres` }));
        }
      }
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', message: 'bridge failed', err: String((e as Error).message ?? e).slice(0, 300) }));
    } finally { running = false; }
  };
  const id = setInterval(() => { void tick(); }, everyMs);
  signal.addEventListener('abort', () => clearInterval(id), { once: true });
}

/** Every row of the Airtable copy (at_mirror) into agent_area in one SQL statement, values as Airtable gave them. Its
 *  "last modified" is the table's last_updated_time field when it has one (Emails), else its created time. */
export async function copyFromMirror(db: Q, t: AreaTable): Promise<number> {
  const lmt = t.lmtField ?? t.touchedBy[0];
  const r = await db.query(
    `INSERT INTO agent_area (table_id, rec_id, fields, created_time, modified_at, origin)
     SELECT table_id, rec_id, fields, coalesce(created_time, now()),
            least(now(), greatest(coalesce(created_time, now()), coalesce(CASE WHEN (fields->>$2) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (fields->>$2)::timestamptz END, created_time, now()))), 'airtable'
       FROM at_mirror WHERE table_id=$1
     ON CONFLICT DO NOTHING`, [t.id, lmt]);
  return r.rowCount ?? 0;
}

/**
 * Move a bridged table: copy every row from the Airtable copy in Postgres (at_mirror: no Airtable reads for 42k rows),
 * read from Airtable what changed since that copy was last refreshed, switch reads to Postgres, read the changes once
 * more. Writes keep going to Airtable, so nothing has to wait.
 */
export async function moveBridged(db: Q, at: BridgeAt, t: AreaTable, o: { now?: () => Date; log?: (s: string) => void } = {}): Promise<{ copied: number; caughtUp: number }> {
  const now = o.now ?? (() => new Date()); const log = o.log ?? (() => undefined);
  const mt = (await db.query(`SELECT rows, last_sync, last_full FROM at_mirror_tables WHERE table_id=$1`, [t.id])).rows[0];
  if (!mt?.last_full) throw new Error(`${t.name} has not been read in full into the Airtable copy yet (airtable-mirror status); try again after it has`);
  await db.query(`DELETE FROM agent_area WHERE table_id=$1`, [t.id]);
  await db.query(`DELETE FROM agent_area_gone WHERE table_id=$1`, [t.id]);
  log(`Copying ${t.name} from the Postgres copy of Airtable…`);
  const ins = { rowCount: await copyFromMirror(db, t) };
  const copied = ins.rowCount ?? 0;
  const since = new Date(Math.min(new Date(mt.last_sync ?? mt.last_full).getTime(), now().getTime()) - 10 * 60_000);
  log(`${copied} rows copied. Reading what changed in Airtable since ${since.toISOString()}…`);
  let caughtUp = 0; let cursor = since;
  for (let i = 0; i < 20; i++) { const r = await bridgePull(db, at, t, { since: cursor, now }); caughtUp += r.applied; cursor = r.cursor; if (r.done) break; }
  await db.query(
    `INSERT INTO agent_area_tables (table_id, state, moved_at, copied, caught_up, late_rows, back_at, bridge_cursor, updated_at) VALUES ($1,'postgres',$2,$3,$4,0,NULL,$5,now())
     ON CONFLICT (table_id) DO UPDATE SET state='postgres', moved_at=$2, copied=$3, caught_up=$4, late_rows=0, last_late_at=NULL, back_at=NULL, bridge_cursor=$5, bridge_error='', updated_at=now()`,
    [t.id, now(), copied, caughtUp, cursor]);
  const r = await bridgePull(db, at, t, { since: cursor, now });
  caughtUp += r.applied;
  await db.query(`UPDATE agent_area_tables SET caught_up=$2, bridge_cursor=$3, updated_at=now() WHERE table_id=$1`, [t.id, caughtUp, r.cursor]);
  return { copied, caughtUp };
}
