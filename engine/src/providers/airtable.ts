// Airtable client for the engine's own token (AIRTABLE_API_KEY, server .env only; scoped to
// the Dulcy base: records read/write, schema read). Field IDs in and out
// (returnFieldsByFieldId), so renaming a field in Airtable never breaks the engine.
// Every read names its fields: the engine never pulls a whole record, so key fields in
// other tables (EmailBison API, passwords) are never read.
// One exception (Alex 2026-12-01): Workspace IDs → "EmailBison API" (a workspace's own EmailBison key) is read by
// exactly one runtime function, workspaceBisonKey(teamId): that one field of that one workspace, when the server has
// no EMAILBISON_KEY_WS<ID> (new clients from onboarding work without bison-keys-sync). The hand-run bison-keys-sync
// command reads it through bisonKeysForSync(). Every other read refuses that field and strips it from any answer.
import { PermanentError, RetryableError } from '../errors.js';
import { areaFor } from '../agentArea/store.js';

export interface AirtableOptions {
  apiKey?: string; baseId: string; baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch; minGapMs?: number;
  /** false = always Airtable, even for a table moved to Postgres (the move itself and the mirror use this). */
  route?: boolean;
}

/**
 * Airtable allows 5 requests a second per base and answers 429 above that, then refuses the base for
 * 30 seconds. On 2026-11-28 the engine's instant kicks hit it in a burst (Echo's drafts, Riley's check and
 * the campaign pipeline failed for 25 minutes). So every client in this process shares one pacer per base:
 * request starts are at least AIRTABLE_GAP_MS apart (about 4.5 a second, leaving room for n8n). Only for the
 * real Airtable; a test server (another base URL) is not paced unless minGapMs says so.
 */
export const AIRTABLE_GAP_MS = 220;
/** Airtable's own wait after a 429. */
export const AIRTABLE_429_WAIT_MS = 30_000;
const nextSlot = new Map<string, number>();
async function paced(key: string, gapMs: number): Promise<void> {
  if (gapMs <= 0) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(key) ?? 0);
  nextSlot.set(key, at + gapMs);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
/** Workspace IDs table and its "EmailBison API" field (a secret: a workspace's own EmailBison key). */
export const BISON_KEY_TABLE = 'tblcjRBGJEWh5KgOt';
export const BISON_KEY_FIELD = 'fld6bFQolVFg4Ub3N';
const BISON_KEY_NAME = /^\s*emailbison\s*api\s*$/i;
const isBisonKeyField = (f: string) => f === BISON_KEY_FIELD || BISON_KEY_NAME.test(f);
/** Remove the key field from an answer (by ID and by name): a read with no field list returns every field. */
function stripBisonKey(fields: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(fields)) if (isBisonKeyField(k)) delete fields[k];
  return fields;
}
export interface AirtableRecord { id: string; fields: Record<string, unknown>; createdTime?: string }

export function createAirtableClient(o: AirtableOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = `${(o.baseUrl ?? 'https://api.airtable.com').replace(/\/+$/, '')}/v0/${o.baseId}`;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const realAirtable = /^https:\/\/api\.airtable\.com/.test(o.baseUrl ?? 'https://api.airtable.com');
  const gapMs = o.minGapMs ?? (realAirtable ? AIRTABLE_GAP_MS : 0);

  async function call(method: string, path: string, body?: unknown, root = base): Promise<any> {
    if (!o.apiKey) throw new PermanentError('the database is not connected on this server (no API key)');
    let res: Response;
    await paced(base, gapMs);
    try {
      res = await f(`${root}${path}`, {
        method,
        headers: { authorization: `Bearer ${o.apiKey}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch { throw new RetryableError('Database: network error or timeout'); }
    const text = await res.text();
    if (res.status === 429) throw new RetryableError('Database: HTTP 429 (too many requests)', AIRTABLE_429_WAIT_MS);
    if (res.status >= 500) throw new RetryableError(`Database: HTTP ${res.status}`);
    if (res.status === 401 || res.status === 403) throw new PermanentError(`The database refused the token (HTTP ${res.status})`);
    if (!res.ok) throw new PermanentError(`The database refused the request: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
    try { return text ? JSON.parse(text) : {}; } catch { throw new RetryableError('Database: answer was not JSON'); }
  }

  async function rawList(tableId: string, formula: string, fieldIds: string[], maxRecords: number, opts: { byName?: boolean; sortField?: string; sortDesc?: boolean }): Promise<AirtableRecord[]> {
    const out: AirtableRecord[] = [];
    let offset: string | undefined;
    do {
      // byName: fields come back keyed by name (for tables whose field IDs we do not keep).
      const q = new URLSearchParams({ filterByFormula: formula, returnFieldsByFieldId: opts.byName ? 'false' : 'true', pageSize: '100', maxRecords: String(maxRecords) });
      for (const id of fieldIds) q.append('fields[]', id);
      if (opts.sortField) { q.set('sort[0][field]', opts.sortField); q.set('sort[0][direction]', opts.sortDesc ? 'desc' : 'asc'); }
      if (offset) q.set('offset', offset);
      const r = await call('GET', `/${tableId}?${q}`);
      out.push(...(r.records ?? []).map((x: any) => ({ id: String(x.id), fields: x.fields ?? {}, ...(x.createdTime ? { createdTime: String(x.createdTime) } : {}) })));
      offset = r.offset;
    } while (offset && out.length < maxRecords);
    return out;
  }

  // Airtable → Postgres step 2 (Alex 2026-12-11): a table moved to Postgres (Decisions, Activity Log, System Issues,
  // one switch each) is read and written there instead; every other table is untouched. Step 3: a bridged table
  // (Emails, Reply Agent Events) is read from Postgres, but written to Airtable first and Airtable's answer stored.
  const pg = (tableId: string) => (o.route === false ? Promise.resolve(null) : areaFor(tableId));

  return {
    /** Records matching a formula, only the named fields (all pages). Never the "EmailBison API" key field (refused, and stripped). */
    async list(tableId: string, formula: string, fieldIds: string[], maxRecords = 100, opts: { byName?: boolean; sortField?: string; sortDesc?: boolean } = {}): Promise<AirtableRecord[]> {
      const s = await pg(tableId); if (s) return s.list(tableId, formula, fieldIds, maxRecords, opts);
      if (fieldIds.some(isBisonKeyField) || formula.includes(BISON_KEY_FIELD) || /\{\s*emailbison\s*api\s*\}/i.test(formula)) {
        throw new PermanentError('Database: the "EmailBison API" field is never read here (a workspace key)');
      }
      const rows = await rawList(tableId, formula, fieldIds, maxRecords, opts);
      for (const r of rows) stripBisonKey(r.fields);
      return rows;
    },
    /**
     * THE one runtime read of a workspace's own EmailBison key (Alex 2026-12-01): only the "EmailBison API" field, only
     * of the Active Workspace IDs record whose ID is this workspace. undefined when there is none, or when two records
     * disagree. The value is returned to the caller only: never logged, quoted in an error or stored.
     */
    async workspaceBisonKey(teamId: number, opts: { anyStatus?: boolean } = {}): Promise<string | undefined> {
      if (!(Number.isSafeInteger(teamId) && teamId > 0)) return undefined;
      // anyStatus: read-only HQ chat look-ups only (Alex 2026-12-10: "search all records"), so a past client's
      // (Inactive) workspace can be read. Every write still uses the Active record only.
      const rows = await rawList(BISON_KEY_TABLE, opts.anyStatus ? `{ID}=${teamId}` : `AND({ID}=${teamId},{Status}='Active')`, [BISON_KEY_FIELD], opts.anyStatus ? 3 : 2, {});
      const keys = [...new Set(rows.map((r) => String(r.fields[BISON_KEY_FIELD] ?? '').trim()).filter(Boolean))];
      return keys.length === 1 ? keys[0] : undefined;
    },
    /** For the hand-run `cli.js bison-keys-sync` command only: Workspace IDs rows with these fields, the key field included. */
    async bisonKeysForSync(formula: string, fieldIds: string[], maxRecords = 300): Promise<AirtableRecord[]> {
      return rawList(BISON_KEY_TABLE, formula, fieldIds, maxRecords, {});
    },
    /** One record, only the named fields (a list call by RECORD_ID, so no other field is read). */
    async get(tableId: string, recordId: string, fieldIds: string[]): Promise<AirtableRecord | null> {
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) return null;
      const s = await pg(tableId);
      if (s && s.bridged(tableId)) {
        // Bridged (step 3): one row by ID is read live from Airtable, so the send-safety checks ("did the prospect write
        // again?", "did someone already answer?") are never up to 30 s old; the whole row refreshes the Postgres copy.
        let r: any;
        try { r = await call('GET', `/${tableId}/${recordId}?returnFieldsByFieldId=true`); } catch (e) {
          if (/HTTP 404/.test(String((e as Error).message))) { await s.dropBridged(tableId, recordId); return null; }
          throw e;
        }
        await s.putBridged(tableId, [r]);
        const all = stripBisonKey(r?.fields ?? {});
        const fields = fieldIds.length ? Object.fromEntries(fieldIds.filter((k) => k in all).map((k) => [k, all[k]])) : all;
        return { id: String(r.id), fields, ...(r.createdTime ? { createdTime: String(r.createdTime) } : {}) };
      }
      if (s) return s.get(tableId, recordId, fieldIds);
      return (await this.list(tableId, `RECORD_ID()='${recordId}'`, fieldIds, 1))[0] ?? null;
    },
    /**
     * The base's tables and fields (names, IDs, types), read-only (Airtable's schema read). HQ chat's
     * airtable_lookup uses it to turn field names into IDs (2026-11-30); it reads no records.
     */
    async tables(): Promise<{ id: string; name: string; primaryFieldId: string; fields: { id: string; name: string; type: string; options?: any }[] }[]> {
      const root = `${(o.baseUrl ?? 'https://api.airtable.com').replace(/\/+$/, '')}/v0/meta/bases/${o.baseId}`;
      const r = await call('GET', '/tables', undefined, root);
      return Array.isArray(r?.tables) ? r.tables : [];
    },
    /**
     * ONE page (up to 100 records) for the Postgres copy (airtable/mirror.ts, Alex 2026-12-10). POST listRecords, so a
     * 300-field table's field list does not overflow the URL. Read-only. Same key-field rule as list(): refused, and stripped.
     */
    async listPage(tableId: string, o: { formula?: string; fieldIds: string[]; offset?: string; sort?: { field: string; direction: 'asc' | 'desc' }[] }): Promise<{ records: AirtableRecord[]; offset?: string }> {
      if (o.fieldIds.some(isBisonKeyField) || (o.formula ?? '').includes(BISON_KEY_FIELD) || /\{\s*emailbison\s*api\s*\}/i.test(o.formula ?? '')) {
        throw new PermanentError('Database: the "EmailBison API" field is never read here (a workspace key)');
      }
      const body: Record<string, unknown> = { returnFieldsByFieldId: true, pageSize: 100, fields: o.fieldIds };
      if (o.formula) body.filterByFormula = o.formula;
      if (o.sort?.length) body.sort = o.sort;
      if (o.offset) body.offset = o.offset;
      const r = await call('POST', `/${tableId}/listRecords`, body);
      const records = (r.records ?? []).map((x: any) => ({ id: String(x.id), fields: stripBisonKey(x.fields ?? {}), ...(x.createdTime ? { createdTime: String(x.createdTime) } : {}) }));
      return { records, ...(r.offset ? { offset: String(r.offset) } : {}) };
    },
    /** Create one record (fields by ID); returns its record ID. */
    async create(tableId: string, fields: Record<string, unknown>): Promise<string> {
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.create(tableId, fields);
      const r = await call('POST', `/${tableId}`, { records: [{ fields }], typecast: true, ...(s ? { returnFieldsByFieldId: true } : {}) });
      const id = String(r.records?.[0]?.id ?? '');
      if (!id) throw new RetryableError('Database: no record ID returned for the new record');
      if (s) await s.putBridged(tableId, r.records ?? []); // bridged (step 3): Airtable's answer is the Postgres row
      return id;
    },
    /** Update fields by ID. Select options are given by name (typecast). */
    async update(tableId: string, recordId: string, fields: Record<string, unknown>): Promise<void> {
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.update(tableId, recordId, fields);
      const r = await call('PATCH', `/${tableId}`, { records: [{ id: recordId, fields }], typecast: true, ...(s ? { returnFieldsByFieldId: true } : {}) });
      if (s) await s.putBridged(tableId, r?.records ?? []);
    },
    /**
     * Delete one record by ID. Only HQ Content's "Delete this content record" uses it (the Airtable Content
     * Center's trash button, 2026-11-28 parity): Alex presses Delete and confirms, for that one record.
     */
    async remove(tableId: string, recordId: string): Promise<void> {
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) throw new PermanentError('Database: not a record id');
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.remove(tableId, recordId);
      await call('DELETE', `/${tableId}/${recordId}`);
      if (s) await s.dropBridged(tableId, recordId);
    },
    /**
     * Add a comment to one record (HQ chat's add_note, 2026-11-30: an internal note that changes no field). Returns the
     * comment id, kept so the note can be removed again (deleteComment).
     */
    async comment(tableId: string, recordId: string, text: string): Promise<string> {
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) throw new PermanentError('Database: not a record id');
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.comment(tableId, recordId, text);
      const r = await call('POST', `/${tableId}/${recordId}/comments`, { text: String(text).slice(0, 10_000) });
      const id = String(r?.id ?? '');
      if (!id) throw new RetryableError('Database: no comment id returned');
      return id;
    },
    /** Remove one comment (undo of add_note). */
    async deleteComment(tableId: string, recordId: string, commentId: string): Promise<void> {
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId) || !/^com[A-Za-z0-9]{14}$/.test(commentId)) throw new PermanentError('Database: not a record or comment id');
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.deleteComment(tableId, recordId, commentId);
      await call('DELETE', `/${tableId}/${recordId}/comments/${commentId}`);
    },
    /** Update up to 10 records in one call (Airtable's limit). HQ round 2: bulk inbox limits mirror. */
    async updateMany(tableId: string, records: { id: string; fields: Record<string, unknown> }[]): Promise<void> {
      if (records.length > 10) throw new PermanentError('Database: at most 10 records per update');
      const s = await pg(tableId); if (s && !s.bridged(tableId)) return s.updateMany(tableId, records);
      if (!records.length) return;
      const r = await call('PATCH', `/${tableId}`, { records, typecast: true, ...(s ? { returnFieldsByFieldId: true } : {}) });
      if (s) await s.putBridged(tableId, r?.records ?? []);
    },
  };
}

export type AirtableClient = ReturnType<typeof createAirtableClient>;
