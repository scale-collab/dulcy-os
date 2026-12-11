// Moving an agent-area table from Airtable to Postgres, and back (step 2, Alex 2026-12-11). Hand-run only:
//   cli.js airtable-area check <table>   read-only: the same formulas the engine uses, answered by Airtable and by
//                                        Postgres (on a throw-away copy), compared. Nothing is saved.
//   cli.js airtable-area move <table>    1. copy every row from Airtable (read-only), same record IDs;
//                                        2. switch the table to Postgres (the engine follows within 10 seconds);
//                                        3. wait 30 seconds, then copy again every row Airtable changed meanwhile
//                                           (written by the engine in the last seconds before the switch).
//   cli.js airtable-area back <table>    the way back: switch to Airtable, wait 30 seconds, write to Airtable every row
//                                        that changed in Postgres (new rows get new Airtable IDs, listed), clear the copy.
//   cli.js airtable-area status          where each table lives, rows, rows still written to Airtable after the move.
// Step 3: a bridged table (Emails, Reply Agent Events) moves differently: see bridge.ts (copy from the Airtable copy,
// reads switch, writes keep going to Airtable first; back = reads switch back, nothing to write).
// After a move the engine also checks every 5 minutes for rows something else still adds in Airtable (a cloud agent
// session, an automation) and copies them in, so nothing is lost; status names them so that writer can be switched.
import type { Db } from '../db/pool.js';
import type { AirtableClient } from '../providers/airtable.js';
import { AREA_TABLES, areaTable, type AreaTable } from './spec.js';
import { AreaStore, normalize, type Q } from './store.js';
import { moveBridged, copyFromMirror } from './bridge.js';

export type RawAt = Pick<AirtableClient, 'listPage' | 'list' | 'create' | 'update'>;
export interface MoveOpts { waitMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => Date; log?: (s: string) => void }
const sleep0 = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ids = (t: AreaTable) => t.fields.map((f) => f.id);


async function readAll(at: RawAt, t: AreaTable, formula: string | undefined, each: (r: { id: string; fields: Record<string, unknown>; createdTime?: string }) => Promise<void>): Promise<number> {
  let offset: string | undefined; let n = 0;
  do {
    const page = await at.listPage(t.id, { fieldIds: ids(t), ...(formula ? { formula } : {}), ...(offset ? { offset } : {}) });
    for (const r of page.records) { await each(r); n++; }
    offset = page.offset;
  } while (offset);
  return n;
}

export async function areaStateOf(db: Q, t: AreaTable): Promise<{ state: string; moved_at: Date | null } | null> {
  return (await db.query(`SELECT state, moved_at FROM agent_area_tables WHERE table_id=$1`, [t.id])).rows[0] ?? null;
}

export async function moveTable(db: Db, at: RawAt, key: string, o: MoveOpts = {}): Promise<{ ok: boolean; message: string; copied?: number; caughtUp?: number; kept?: number }> {
  const t = areaTable(key);
  if (!t) return { ok: false, message: `Unknown table "${key}". Use one of: ${AREA_TABLES.map((x) => x.key).join(', ')}.` };
  if ((await areaStateOf(db, t))?.state === 'postgres') return { ok: false, message: `${t.name} is already in Postgres.` };
  const now = o.now ?? (() => new Date()); const log = o.log ?? (() => undefined);
  if (t.bridge) {
    // Step 3: Emails, Reply Agent Events. Reads move; writes keep going to Airtable first (bridge.ts).
    let r: { copied: number; caughtUp: number };
    try { r = await moveBridged(db, at, t, { now, log }); } catch (e) { return { ok: false, message: String((e as Error).message ?? e) }; }
    return { ok: true, copied: r.copied, caughtUp: r.caughtUp, message: `${t.name} now reads from Postgres (bridged: writes still go to Airtable first, Airtable's changes are pulled in every 30 s): ${r.copied} rows copied, ${r.caughtUp} changed since the copy and read again.` };
  }
  const store = new AreaStore(db, { now });
  const t0 = now();
  // A copy left from an earlier try is replaced by what Airtable has now.
  await db.query(`DELETE FROM agent_area WHERE table_id=$1`, [t.id]);
  await db.query(`DELETE FROM agent_area_gone WHERE table_id=$1`, [t.id]);
  log(`Copying ${t.name} from Airtable…`);
  const copied = await readAll(at, t, undefined, async (r) => { await store.putCopied(t.id, r, 'airtable', true); });
  const movedAt = now();
  await db.query(
    `INSERT INTO agent_area_tables (table_id, state, moved_at, copied, caught_up, late_rows, back_at, updated_at) VALUES ($1,'postgres',$2,$3,0,0,NULL,now())
     ON CONFLICT (table_id) DO UPDATE SET state='postgres', moved_at=$2, copied=$3, caught_up=0, late_rows=0, last_late_at=NULL, back_at=NULL, updated_at=now()`,
    [t.id, movedAt, copied]);
  log(`${copied} rows copied. ${t.name} now reads and writes in Postgres. Waiting ${Math.round((o.waitMs ?? 30_000) / 1000)} s for the last Airtable writes…`);
  await (o.sleep ?? sleep0)(o.waitMs ?? 30_000);
  // Rows Airtable changed since the copy began (2 minutes of margin): Airtable's version wins unless the engine already
  // changed the row in Postgres after the switch.
  let caughtUp = 0, kept = 0;
  const since = new Date(t0.getTime() - 2 * 60_000).toISOString();
  await readAll(at, t, `IS_AFTER(LAST_MODIFIED_TIME(),'${since}')`, async (r) => {
    const cur = (await db.query(`SELECT modified_at, origin FROM agent_area WHERE table_id=$1 AND rec_id=$2`, [t.id, r.id])).rows[0];
    if (cur && cur.origin === 'pg') return;
    if (cur && new Date(cur.modified_at) > movedAt) { kept++; return; }
    await store.putCopied(t.id, r, 'airtable', true);
    caughtUp++;
  });
  await db.query(`UPDATE agent_area_tables SET caught_up=$2, updated_at=now() WHERE table_id=$1`, [t.id, caughtUp]);
  return { ok: true, copied, caughtUp, kept, message: `${t.name} moved to Postgres: ${copied} rows copied, ${caughtUp} changed during the switch and copied again${kept ? `, ${kept} already changed in Postgres (kept)` : ''}.` };
}

export async function moveBack(db: Db, at: RawAt, key: string, o: MoveOpts = {}): Promise<{ ok: boolean; message: string; updated?: number; created?: { from: string; to: string }[] }> {
  const t = areaTable(key);
  if (!t) return { ok: false, message: `Unknown table "${key}".` };
  const st = await areaStateOf(db, t);
  if (st?.state !== 'postgres') return { ok: false, message: `${t.name} is not in Postgres.` };
  const log = o.log ?? (() => undefined);
  if (t.bridge) {
    // Bridged: Airtable already has every write; only the reads go back.
    await db.query(`UPDATE agent_area_tables SET state='airtable', back_at=now(), note='back', updated_at=now() WHERE table_id=$1`, [t.id]);
    await db.query(`DELETE FROM agent_area WHERE table_id=$1`, [t.id]);
    return { ok: true, updated: 0, created: [], message: `${t.name} reads from Airtable again (it was bridged, so Airtable already had every write).` };
  }
  await db.query(`UPDATE agent_area_tables SET state='airtable', back_at=now(), updated_at=now() WHERE table_id=$1`, [t.id]);
  log(`${t.name} switched back to Airtable. Waiting ${Math.round((o.waitMs ?? 30_000) / 1000)} s for the last Postgres writes…`);
  await (o.sleep ?? sleep0)(o.waitMs ?? 30_000);
  const rows = (await db.query(`SELECT rec_id, fields, origin FROM agent_area WHERE table_id=$1 AND (origin <> 'airtable' OR modified_at > $2) ORDER BY created_time`, [t.id, st.moved_at])).rows;
  let updated = 0; const created: { from: string; to: string }[] = [];
  for (const r of rows) {
    const fields: Record<string, unknown> = {};
    for (const f of t.fields) fields[f.id] = r.fields[f.id] ?? null;
    normalize(t, fields); // the same checks as any write
    if (r.origin === 'pg') {
      const to = await at.create(t.id, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)));
      created.push({ from: r.rec_id, to });
    } else { await at.update(t.id, r.rec_id, fields); updated++; }
  }
  await db.query(`DELETE FROM agent_area WHERE table_id=$1`, [t.id]);
  await db.query(`DELETE FROM agent_area_gone WHERE table_id=$1`, [t.id]);
  await db.query(`UPDATE agent_area_tables SET note=$2, updated_at=now() WHERE table_id=$1`, [t.id, created.length ? `back: ${created.map((c) => `${c.from}→${c.to}`).join(' ').slice(0, 4000)}` : 'back']);
  return { ok: true, updated, created, message: `${t.name} is back in Airtable: ${updated} rows updated there, ${created.length} rows made in Postgres added there${created.length ? ' with new record IDs (listed)' : ''}.` };
}

/**
 * Rows something still adds in Airtable after a move (a cloud agent session, an automation): copied in from the Airtable
 * copy (at_mirror, refreshed every 15 minutes) so nothing is lost. Never a row deleted in Postgres. Returns per table.
 */
export async function copyLateRows(db: Q, now = new Date()): Promise<{ table: string; rows: { id: string; title: string }[] }[]> {
  const out: { table: string; rows: { id: string; title: string }[] }[] = [];
  const store = new AreaStore(db, { now: () => now });
  for (const st of (await db.query(`SELECT table_id, moved_at FROM agent_area_tables WHERE state='postgres'`)).rows) {
    const t = areaTable(st.table_id); if (!t || t.bridge) continue; // bridged tables are pulled every 30 s instead
    const late = (await db.query(
      `SELECT m.rec_id, m.fields, m.created_time FROM at_mirror m
        WHERE m.table_id=$1 AND m.created_time > $2::timestamptz - interval '1 hour'
          AND NOT EXISTS (SELECT 1 FROM agent_area a WHERE a.table_id=m.table_id AND a.rec_id=m.rec_id)
          AND NOT EXISTS (SELECT 1 FROM agent_area_gone g WHERE g.table_id=m.table_id AND g.rec_id=m.rec_id)
        ORDER BY m.created_time LIMIT 500`, [t.id, st.moved_at])).rows;
    const rows: { id: string; title: string }[] = [];
    for (const r of late) {
      if (await store.putCopied(t.id, { id: r.rec_id, fields: r.fields ?? {}, createdTime: r.created_time ? new Date(r.created_time).toISOString() : undefined }, 'late')) {
        rows.push({ id: r.rec_id, title: String(r.fields?.[t.fields[0].id] ?? '').slice(0, 80) });
      }
    }
    if (rows.length) {
      await db.query(`UPDATE agent_area_tables SET late_rows=late_rows+$2, last_late_at=now(), updated_at=now() WHERE table_id=$1`, [t.id, rows.length]);
      out.push({ table: t.name, rows });
    }
  }
  return out;
}

/** Every 5 minutes (engine): copy late rows; a found row is logged so its writer can be switched. */
export function startAreaLateRows(db: Db, signal: AbortSignal, everyMs = 5 * 60_000): void {
  const tick = async () => {
    try {
      for (const x of await copyLateRows(db)) {
        console.error(JSON.stringify({ level: 'warn', message: `agent area: ${x.rows.length} row(s) were still written to Airtable ${x.table} after the move; copied to Postgres`, rows: x.rows.slice(0, 10) }));
      }
    } catch (e) { console.error(JSON.stringify({ level: 'error', message: 'agent area late rows failed', err: String((e as Error).message ?? e).slice(0, 300) })); }
  };
  const id = setInterval(() => { void tick(); }, everyMs);
  signal.addEventListener('abort', () => clearInterval(id), { once: true });
}

export interface AreaStatusLine { key: string; name: string; state: string; movedAt: string | null; rows: number; madeHere: number; late: number; lastLate: string | null; airtableCopyRows: number; bridge: boolean; bridgeAt: string | null; bridgePulled: number; bridgeError: string }
export async function areaStatus(db: Q): Promise<AreaStatusLine[]> {
  const st = new Map((await db.query(`SELECT * FROM agent_area_tables`)).rows.map((r: any) => [r.table_id, r]));
  const counts = new Map((await db.query(`SELECT table_id, count(*)::int AS n, count(*) FILTER (WHERE origin='pg')::int AS pg FROM agent_area GROUP BY table_id`)).rows.map((r: any) => [r.table_id, r]));
  const mirror = new Map((await db.query(`SELECT table_id, count(*)::int AS n FROM at_mirror WHERE table_id = ANY($1::text[]) GROUP BY table_id`, [AREA_TABLES.map((t) => t.id)])).rows.map((r: any) => [r.table_id, r.n]));
  return AREA_TABLES.map((t) => {
    const s: any = st.get(t.id); const c: any = counts.get(t.id);
    return { key: t.key, name: t.name, state: s?.state ?? 'airtable', movedAt: s?.moved_at ? new Date(s.moved_at).toISOString() : null, rows: c?.n ?? 0, madeHere: c?.pg ?? 0, late: s?.late_rows ?? 0, lastLate: s?.last_late_at ? new Date(s.last_late_at).toISOString() : null, airtableCopyRows: mirror.get(t.id) ?? 0,
      bridge: t.bridge === true, bridgeAt: s?.bridge_at ? new Date(s.bridge_at).toISOString() : null, bridgePulled: s?.bridge_pulled ?? 0, bridgeError: s?.bridge_error ?? '' };
  });
}

export type CheckFormula = { formula: string; sortField?: string; sortDesc?: boolean };
export type CheckLine = { formula: string; airtable: number; postgres: number; onlyAirtable: string[]; onlyPostgres: string[]; orderSame?: boolean; error?: string };
/** The formulas the engine uses on each table (with sample values), for the check. The Emails ones are built by the
 *  engine's own code (checkEmails.ts, loaded only here: those modules import half the engine). */
export async function checkFormulas(key: string): Promise<CheckFormula[]> {
  if (key === 'emails') return (await import('./checkEmails.js')).emailsCheckFormulas();
  return CHECK_FORMULAS[key] ?? [];
}

const CHECK_FORMULAS: Record<string, CheckFormula[]> = {
  decisions: [
    { formula: `{Status}='New'` }, { formula: `{Status}='Waiting'` }, { formula: `{Status}='Approved'` },
    { formula: `OR({Status}='New',{Status}='Waiting')` },
    { formula: `AND(OR({Status}='New',{Status}='Waiting'),{Action}='Run Change')` },
    { formula: `AND(OR({Status}='Waiting',{Status}='New'),{Action}='Approve Purchase')` },
    { formula: `AND({Emails Record}!='',OR({Status}='New',{Status}='Waiting'))` },
    { formula: `AND({Action Input}!='',FIND('"campaignId":',{Action Input}))` },
    { formula: `AND(OR({Status}='Approved',{Status}='Rejected'),IS_AFTER({Decided At},DATEADD(NOW(),-7,'days')))` },
    { formula: `IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-3,'days'))` },
  ],
  activity: [
    { formula: `IS_AFTER({When},DATEADD(NOW(),-1,'days'))` },
    { formula: `OR({Agent}='Echo',{Agent}='Sean')`, sortField: 'fldZ6krYaZOeCmaxK', sortDesc: true },
    { formula: `AND({Agent}='Atlas',IS_AFTER({When},DATEADD(NOW(),-7,'days')))`, sortField: 'fldZ6krYaZOeCmaxK', sortDesc: true },
    { formula: 'TRUE()', sortField: 'fldZ6krYaZOeCmaxK', sortDesc: true },
    { formula: `{Type}='Step failed'` },
  ],
  issues: [
    { formula: `AND({Source}='n8n', OR({Status}='New', {Status}='Waiting for Alex', {Status}='Approved', {Status}='Applied'))` },
    { formula: `AND({Status}='Waiting for Alex',{Fix Type}='Manual (Alex)')` },
    { formula: `{Status}='Fixed'` }, { formula: `LEFT({Signature}, 6)='engine'` }, { formula: `{Source}='Engine'` },
  ],
  events: [
    { formula: `{Event Type}='Sent'` }, { formula: `IS_AFTER({Occurred At},DATEADD(NOW(),-7,'days'))` }, { formula: `{Event Key}!=''` },
  ],
};

/**
 * Read-only check before a move: each formula answered by Airtable (live) and by Postgres (on a throw-away copy of the
 * Airtable copy, at_mirror, inside a transaction that is rolled back). Rows changed in the last 15 minutes can differ
 * (the copy is that old); anything else that differs is a bug to fix before moving.
 */
export async function checkTable(db: Db, at: RawAt, key: string, now = new Date(), o: { log?: (l: CheckLine) => void; tries?: number; retryWaitMs?: number } = {}): Promise<{ ok: boolean; message: string; lines: CheckLine[] }> {
  const t = areaTable(key);
  if (!t) return { ok: false, message: `Unknown table "${key}".`, lines: [] };
  if ((await areaStateOf(db, t))?.state === 'postgres') return { ok: false, message: `${t.name} is already in Postgres (nothing to compare).`, lines: [] };
  const c = await db.connect();
  const lines: CheckLine[] = [];
  try {
    await c.query('BEGIN');
    await c.query(`DELETE FROM agent_area WHERE table_id=$1`, [t.id]);
    const store = new AreaStore(c as unknown as Q, { now: () => now });
    if (t.bridge) await copyFromMirror(c as unknown as Q, t); // 42k Emails rows: one SQL copy, as Airtable stored them
    else {
      const rows = (await c.query(`SELECT rec_id, fields, created_time FROM at_mirror WHERE table_id=$1`, [t.id])).rows;
      for (const r of rows) await store.putCopied(t.id, { id: r.rec_id, fields: r.fields ?? {}, createdTime: r.created_time ? new Date(r.created_time).toISOString() : undefined }, 'airtable', true);
    }
    for (const q of await checkFormulas(t.key)) {
      // Emails formulas can match thousands of its 42k rows: read them all, or two different first-10,000s get compared.
      const max = t.bridge ? 50_000 : 1000;
      // Airtable can be slow on a big table: a formula it does not answer is tried again, then shown as ERROR (the
      // check goes on with the next one instead of stopping).
      let a: { id: string }[] | null = null; let err = '';
      for (let i = 0; i < (o.tries ?? 3) && !a; i++) {
        try { a = await at.list(t.id, q.formula, [t.fields[0].id], max, { sortField: q.sortField, sortDesc: q.sortDesc }); }
        catch (e) { err = String((e as Error).message ?? e).slice(0, 200); if (i + 1 < (o.tries ?? 3)) await new Promise((r) => setTimeout(r, o.retryWaitMs ?? 5000)); }
      }
      const p = await store.list(t.id, q.formula, [t.fields[0].id], max, { sortField: q.sortField, sortDesc: q.sortDesc });
      let line: CheckLine;
      if (!a) line = { formula: q.formula, airtable: -1, postgres: p.length, onlyAirtable: [], onlyPostgres: [], error: `Airtable did not answer: ${err}` };
      else {
        const A = new Set(a.map((x) => x.id)), P = new Set(p.map((x) => x.id));
        line = { formula: q.formula, airtable: a.length, postgres: p.length, onlyAirtable: [...A].filter((x) => !P.has(x)).slice(0, 10), onlyPostgres: [...P].filter((x) => !A.has(x)).slice(0, 10) };
        if (q.sortField) { const n = Math.min(a.length, p.length, 50); line.orderSame = a.slice(0, n).every((x, i) => x.id === p[i]?.id); }
      }
      lines.push(line); o.log?.(line);
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
  const diff = lines.filter((l) => l.onlyAirtable.length || l.onlyPostgres.length || l.orderSame === false).length;
  const errs = lines.filter((l) => l.error).length;
  const parts = [diff ? `${diff} of ${lines.length} formulas differ (rows changed in the last 15 minutes can; check the IDs)` : '', errs ? `${errs} of ${lines.length} could not be read from Airtable (run the check again; not a Postgres problem)` : ''].filter(Boolean);
  return { ok: !diff && !errs, lines, message: parts.length ? `${t.name}: ${parts.join('; ')}.` : `${t.name}: all ${lines.length} formulas give the same rows in Postgres as in Airtable.` };
}
