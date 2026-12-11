// The agent area in Postgres (Airtable → Postgres step 2, Alex 2026-12-11). Decisions, Activity Log, System Issues and
// Dulcy Reply Agent Events, kept row by row like Airtable keeps them: the same record IDs (rec…), fields by field ID,
// the same answers to the same formulas. The Airtable client (providers/airtable.ts) sends a moved table's reads and
// writes here, so the ~140 places that use these tables need no change.
//
// One switch per table, default OFF (agent_area_tables.state): until `airtable-area move <table>` is run, nothing here is
// used and every call still goes to Airtable. Rules:
//   • a write is checked like Airtable checks it: an unknown field is refused, a bad date or number is refused, an
//     empty value clears the field, select options are kept by name, links are record IDs;
//   • a table's state is read from Postgres (cached 10 s); if it cannot be read, the call fails rather than guess where
//     the row lives;
//   • in the first 10 minutes after a move, a row the engine had only in Airtable (written just before the switch) is
//     fetched from Airtable once (read-only) instead of failing.
import { randomBytes } from 'node:crypto';
import { PermanentError, RetryableError } from '../errors.js';
import { AREA_BY_ID, areaField, isRecId, type AreaField, type AreaTable } from './spec.js';
import { fieldsUsed, matches, parse, pushdown, safeId, type Node, type Row } from './formula.js';

export interface AreaRecord { id: string; fields: Record<string, unknown>; createdTime?: string }
export interface ListOpts { byName?: boolean; sortField?: string; sortDesc?: boolean }
/** Reads one record from Airtable itself (never routed): the just-moved safety net. */
export type PullOne = (tableId: string, recId: string) => Promise<AreaRecord | null>;

export const AREA = {
  stateCacheMs: 10_000,
  /** A row missing in Postgres this soon after a move is fetched from Airtable once. */
  pullWindowMs: 10 * 60_000,
  /** Most rows one read looks at when part of the formula cannot be done in SQL. */
  scanMax: 250_000,
  maxText: 100_000,
} as const;

const now0 = () => new Date();

// ---------- writes: check and normalize like Airtable (typecast on) ----------

function normValue(t: AreaTable, f: AreaField, v: unknown): unknown | undefined {
  if (v === null || v === undefined) return undefined;
  switch (f.type) {
    case 'singleLineText': case 'multilineText': case 'url': {
      const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
      if (s === null) throw new PermanentError(`Database: ${t.name}.${f.name} takes text`);
      if (s.length > AREA.maxText) throw new PermanentError(`Database: ${t.name}.${f.name} is too long (${s.length} characters, at most ${AREA.maxText})`);
      return s === '' ? undefined : f.type === 'singleLineText' ? s.replace(/[\r\n]+/g, ' ') : s;
    }
    case 'singleSelect': {
      const s = typeof v === 'object' ? String((v as { name?: unknown }).name ?? '') : String(v);
      return s.trim() === '' ? undefined : s.trim();
    }
    case 'dateTime': {
      const d = v instanceof Date ? v : new Date(String(v));
      if (String(v).trim() === '') return undefined;
      if (Number.isNaN(d.getTime())) throw new PermanentError(`Database: ${t.name}.${f.name} is not a date ("${String(v).slice(0, 40)}")`);
      return d.toISOString();
    }
    case 'number': {
      if (v === '') return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) throw new PermanentError(`Database: ${t.name}.${f.name} is not a number ("${String(v).slice(0, 40)}")`);
      return n;
    }
    case 'multipleRecordLinks': {
      const arr = (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'object' && x ? String((x as { id?: unknown }).id ?? '') : String(x)));
      if (arr.some((x) => !isRecId(x))) throw new PermanentError(`Database: ${t.name}.${f.name} takes record IDs (rec…)`);
      const uniq = [...new Set(arr)];
      return uniq.length ? uniq : undefined;
    }
  }
}

/** Fields of a write → the values to set (by field ID) and the fields to clear. Unknown fields are refused. Pure. */
export function normalize(t: AreaTable, fields: Record<string, unknown>): { set: Record<string, unknown>; clear: string[] } {
  const set: Record<string, unknown> = {}; const clear: string[] = [];
  for (const [k, v] of Object.entries(fields ?? {})) {
    const f = areaField(t, k);
    if (!f) throw new PermanentError(`Database: unknown field "${k}" in ${t.name}`);
    const n = normValue(t, f, v);
    if (n === undefined) clear.push(f.id); else set[f.id] = n;
  }
  return { set, clear: clear.filter((id) => !(id in set)) };
}

/** A new record ID, the same shape as Airtable's. */
export const newRecId = () => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return 'rec' + [...randomBytes(14)].map((b) => abc[b % abc.length]).join('');
};

/** A row copied from Airtable: its "last modified" is the latest of its created time and its own date fields. */
export function touchedAt(t: AreaTable, fields: Record<string, unknown>, createdTime: string | undefined, fallback: Date): Date {
  let best = createdTime ? Date.parse(createdTime) : NaN;
  for (const id of t.touchedBy) { const ms = Date.parse(String(fields[id] ?? '')); if (Number.isFinite(ms) && !(ms <= best)) best = ms; }
  return Number.isFinite(best) ? new Date(Math.min(best, fallback.getTime())) : fallback;
}

// ---------- the store ----------

/** What the store needs from Postgres: a pool or one client (the check runs inside a transaction). */
export interface Q { query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> }

export interface AreaState { state: 'airtable' | 'postgres'; movedAt: Date | null }

export class AreaStore {
  private states = new Map<string, AreaState>();
  private statesAt = 0;
  private parsed = new Map<string, Node>();
  constructor(readonly db: Q, readonly o: { now?: () => Date; pull?: PullOne } = {}) {}
  private now() { return (this.o.now ?? now0)(); }

  /** Forget the cached switch states (the move command and tests). */
  forget(): void { this.statesAt = 0; }

  async states_(): Promise<Map<string, AreaState>> {
    if (Date.now() - this.statesAt < AREA.stateCacheMs && this.statesAt) return this.states;
    try {
      const r = await this.db.query(`SELECT table_id, state, moved_at FROM agent_area_tables`);
      const m = new Map<string, AreaState>();
      for (const x of r.rows) m.set(x.table_id, { state: x.state === 'postgres' ? 'postgres' : 'airtable', movedAt: x.moved_at ? new Date(x.moved_at) : null });
      this.states = m; this.statesAt = Date.now();
    } catch (e) {
      // Never guess where a row lives: with no state at all, fail (retryable); with an older answer, keep using it.
      if (!this.statesAt) throw new RetryableError(`Database: could not read which tables moved to Postgres (${String((e as Error).message ?? e).slice(0, 120)})`);
    }
    return this.states;
  }

  /** Is this table served from Postgres now? */
  async routed(tableId: string): Promise<boolean> {
    if (!AREA_BY_ID.has(tableId)) return false;
    return (await this.states_()).get(tableId)?.state === 'postgres';
  }

  private table(tableId: string): AreaTable {
    const t = AREA_BY_ID.get(tableId);
    if (!t) throw new PermanentError(`Database: ${tableId} is not an agent-area table`);
    return t;
  }
  private formula(src: string): Node {
    const key = String(src ?? '');
    let n = this.parsed.get(key);
    if (!n) { n = parse(key); if (this.parsed.size > 500) this.parsed.clear(); this.parsed.set(key, n); }
    return n;
  }

  /** Airtable's list(): rows matching the formula, only the asked fields, sorted, at most maxRecords. */
  async list(tableId: string, formula: string, fieldIds: string[], maxRecords = 100, opts: ListOpts = {}): Promise<AreaRecord[]> {
    const t = this.table(tableId);
    const want = (fieldIds ?? []).length ? fieldIds.map((x) => { const f = areaField(t, x); if (!f) throw new PermanentError(`Database: unknown field "${x}" in ${t.name}`); return f; }) : t.fields;
    const ast = this.formula(formula);
    const used = [...fieldsUsed(ast)].map((x) => { const f = areaField(t, x); if (!f) throw new PermanentError(`Database: unknown field {${x}} in ${t.name}`); return f; });
    const sortF = opts.sortField ? areaField(t, opts.sortField) : undefined;
    if (opts.sortField && !sortF) throw new PermanentError(`Database: unknown sort field "${opts.sortField}" in ${t.name}`);
    const now = this.now();
    const params: unknown[] = [tableId];
    const pd = pushdown(ast, t, now, params);
    const readIds = [...new Set([...want, ...used, ...(sortF ? [sortF] : [])].map((f) => f.id))];
    params.push(readIds);
    const pick = `(SELECT coalesce(jsonb_object_agg(k, fields->k), '{}'::jsonb) FROM unnest($${params.length}::text[]) k WHERE fields ? k)`;
    const dir = opts.sortDesc ? 'DESC NULLS LAST' : 'ASC NULLS FIRST';
    const sortSql = sortF ? `${sortF.type === 'number' ? `(fields->>'${safeId(sortF.id)}')::numeric` : `fields->>'${safeId(sortF.id)}'`} ${dir}, ` : '';
    const limit = pd.complete ? Math.max(1, Math.min(AREA.scanMax, Math.floor(maxRecords) || 100)) : AREA.scanMax + 1;
    const r = await this.db.query(
      `SELECT rec_id, created_time, modified_at, ${pick} AS f FROM agent_area WHERE table_id=$1${pd.where.map((w) => ` AND ${w}`).join('')}
       ORDER BY ${sortSql}created_time, rec_id LIMIT ${limit}`, params);
    if (r.rows.length > AREA.scanMax) throw new PermanentError(`Database: this ${t.name} formula would read more than ${AREA.scanMax} rows; narrow it`);
    const rows: Row[] = r.rows.map((x: any) => ({ id: x.rec_id, createdTime: new Date(x.created_time), modifiedAt: new Date(x.modified_at), fields: x.f ?? {} }));
    const linkName = await this.linkNames(rows, used.filter((f) => f.type === 'multipleRecordLinks'));
    const ctx = { table: t, now, linkName };
    const hit = rows.filter((row) => matches(ast, row, ctx));
    return hit.slice(0, Math.max(1, Math.floor(maxRecords) || 100)).map((row) => this.out(t, row, want, opts.byName));
  }

  /** Names of linked records (their primary field, from the Airtable copy), for formulas on link fields. */
  private async linkNames(rows: Row[], links: AreaField[]): Promise<((id: string) => string | undefined) | undefined> {
    if (!links.length) return undefined;
    const ids = [...new Set(rows.flatMap((r) => links.flatMap((f) => (Array.isArray(r.fields[f.id]) ? (r.fields[f.id] as string[]) : []))))].filter(isRecId);
    if (!ids.length) return () => undefined;
    const m = new Map<string, string>();
    const r = await this.db.query(
      `SELECT m.rec_id, m.fields->>(t.schema->0->>'id') AS name FROM at_mirror m JOIN at_mirror_tables t ON t.table_id=m.table_id WHERE m.rec_id = ANY($1::text[])`, [ids]).catch(() => ({ rows: [] as any[] }));
    for (const x of r.rows) if (x.name) m.set(x.rec_id, String(x.name));
    return (id) => m.get(id);
  }

  private out(t: AreaTable, row: Row, want: AreaField[], byName?: boolean): AreaRecord {
    const fields: Record<string, unknown> = {};
    for (const f of want) if (row.fields[f.id] !== undefined && row.fields[f.id] !== null) fields[byName ? f.name : f.id] = row.fields[f.id];
    return { id: row.id, fields, createdTime: row.createdTime.toISOString() };
  }

  async get(tableId: string, recordId: string, fieldIds: string[]): Promise<AreaRecord | null> {
    if (!isRecId(recordId)) return null;
    const got = (await this.list(tableId, `RECORD_ID()='${recordId}'`, fieldIds, 1))[0];
    if (got) return got;
    return (await this.pulled(tableId, recordId)) ? (await this.list(tableId, `RECORD_ID()='${recordId}'`, fieldIds, 1))[0] ?? null : null;
  }

  /** Just after a move: a row the engine wrote to Airtable in the last seconds before the switch is copied over once. */
  private async pulled(tableId: string, recId: string): Promise<boolean> {
    if (!this.o.pull) return false;
    const st = (await this.states_()).get(tableId);
    if (!st?.movedAt || this.now().getTime() - st.movedAt.getTime() > AREA.pullWindowMs) return false;
    const gone = await this.db.query(`SELECT 1 FROM agent_area_gone WHERE table_id=$1 AND rec_id=$2`, [tableId, recId]);
    if (gone.rows.length) return false;
    const rec = await this.o.pull(tableId, recId).catch(() => null);
    if (!rec) return false;
    await this.putCopied(tableId, rec, 'pulled');
    return true;
  }

  /** Copy one Airtable row in as it is (move, catch-up, late rows). Returns false when Postgres already has it. */
  async putCopied(tableId: string, rec: AreaRecord, origin: 'airtable' | 'pulled' | 'late', overwrite = false): Promise<boolean> {
    const t = this.table(tableId);
    if (!isRecId(rec.id)) return false;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec.fields ?? {})) {
      const f = areaField(t, k);
      if (!f) continue; // a field added in Airtable later: not part of the agent area
      try { const n = normValue(t, f, v); if (n !== undefined) fields[f.id] = n; } catch { if (typeof v === 'string' && v) fields[f.id] = v; }
    }
    const now = this.now();
    const created = rec.createdTime && !Number.isNaN(Date.parse(rec.createdTime)) ? new Date(rec.createdTime) : now;
    const touched = touchedAt(t, fields, rec.createdTime, now);
    const r = await this.db.query(
      `INSERT INTO agent_area (table_id, rec_id, fields, created_time, modified_at, origin) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (table_id, rec_id) DO ${overwrite ? `UPDATE SET fields=EXCLUDED.fields, modified_at=EXCLUDED.modified_at, origin=EXCLUDED.origin` : 'NOTHING'}`,
      [tableId, rec.id, JSON.stringify(fields), created, touched, origin]);
    return (r.rowCount ?? 0) > 0;
  }

  async create(tableId: string, fields: Record<string, unknown>): Promise<string> {
    const t = this.table(tableId);
    const { set } = normalize(t, fields);
    const now = this.now();
    for (let i = 0; i < 5; i++) {
      const id = newRecId();
      const r = await this.db.query(
        `INSERT INTO agent_area (table_id, rec_id, fields, created_time, modified_at, origin) VALUES ($1,$2,$3,$4,$4,'pg') ON CONFLICT DO NOTHING`,
        [tableId, id, JSON.stringify(set), now]);
      if (r.rowCount) return id;
    }
    throw new RetryableError('Database: could not make a new record ID');
  }

  async update(tableId: string, recordId: string, fields: Record<string, unknown>): Promise<void> {
    const t = this.table(tableId);
    if (!isRecId(recordId)) throw new PermanentError('Database: not a record id');
    const { set, clear } = normalize(t, fields);
    const run = () => this.db.query(
      `UPDATE agent_area SET fields = (fields || $3::jsonb) - $4::text[], modified_at=$5 WHERE table_id=$1 AND rec_id=$2`,
      [tableId, recordId, JSON.stringify(set), clear, this.now()]);
    let r = await run();
    if (!r.rowCount && await this.pulled(tableId, recordId)) r = await run();
    if (!r.rowCount) throw new PermanentError(`Database: ${t.name} record ${recordId} does not exist`);
  }

  async updateMany(tableId: string, records: { id: string; fields: Record<string, unknown> }[]): Promise<void> {
    if (records.length > 10) throw new PermanentError('Database: at most 10 records per update');
    for (const r of records) await this.update(tableId, r.id, r.fields);
  }

  async remove(tableId: string, recordId: string): Promise<void> {
    if (!isRecId(recordId)) throw new PermanentError('Database: not a record id');
    const r = await this.db.query(`DELETE FROM agent_area WHERE table_id=$1 AND rec_id=$2`, [tableId, recordId]);
    if (!r.rowCount) throw new PermanentError(`Database: ${this.table(tableId).name} record ${recordId} does not exist`);
    // Remembered, so the copy of Airtable never brings it back.
    await this.db.query(`INSERT INTO agent_area_gone (table_id, rec_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [tableId, recordId]);
  }

  async comment(tableId: string, recordId: string, text: string): Promise<string> {
    if (!isRecId(recordId)) throw new PermanentError('Database: not a record id');
    const id = 'com' + newRecId().slice(3);
    await this.db.query(`INSERT INTO agent_area_comments (id, table_id, rec_id, text) VALUES ($1,$2,$3,$4)`, [id, tableId, recordId, String(text).slice(0, 10_000)]);
    return id;
  }

  async deleteComment(tableId: string, recordId: string, commentId: string): Promise<void> {
    await this.db.query(`DELETE FROM agent_area_comments WHERE id=$1 AND table_id=$2 AND rec_id=$3`, [commentId, tableId, recordId]);
  }
}

// ---------- the one store the Airtable client uses ----------

let active: AreaStore | null = null;
/** Set at start (main.ts, cli.ts). null = every call goes to Airtable, as before step 2. */
export function setAgentArea(s: AreaStore | null): void { active = s; }
/** The store for this table if the table has moved to Postgres, else null. */
export async function areaFor(tableId: string): Promise<AreaStore | null> {
  if (!active || !AREA_BY_ID.has(tableId)) return null;
  return (await active.routed(tableId)) ? active : null;
}
