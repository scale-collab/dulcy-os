// Airtable → Postgres copy (migration step 1, Alex 2026-12-10). A fake Airtable ({tables, listPage}) and a real Postgres
// (TEST_DATABASE_URL; skipped when unset). Covers: first full load, changed rows, deletes only after a full read ends,
// secrets never stored, 429 stops the run, the page budget, the 422 expired-place reset, and one run at a time.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { mirrorRun, mirrorStatus, _resetMirror, MIRROR } from '../src/airtable/mirror.js';
import { BISON_KEY_FIELD, type AirtableRecord } from '../src/providers/airtable.js';
import { PermanentError, RetryableError } from '../src/errors.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });

const MIN = 60_000;
let clock = Date.parse('2026-12-10T12:00:00Z');
const now = () => clock;

type Row = { id: string; fields: Record<string, unknown>; createdTime: string; modified: number };
type Call = { table: string; formula?: string; fieldIds: string[]; offset?: string };

/** A fake Airtable: pages of `pageSize`, offsets are positions, only the asked fields come back (like Airtable). */
class FakeAt {
  pageSize = 2;
  schema: { id: string; name: string; primaryFieldId: string; fields: { id: string; name: string; type: string }[] }[] = [];
  rows = new Map<string, Row[]>();
  calls: Call[] = [];
  schemaReads = 0;
  /** Return an error to throw for this call (checked before answering). */
  fail: (c: Call, n: number) => Error | undefined = () => undefined;

  table(id: string, name: string, fields: [string, string][], rows: Record<string, unknown>[]) {
    this.schema.push({ id, name, primaryFieldId: fields[0][0], fields: fields.map(([fid, fname]) => ({ id: fid, name: fname, type: 'singleLineText' })) });
    this.rows.set(id, rows.map((f, i) => ({ id: `rec${id.slice(3, 6)}${String(i).padStart(11, '0')}`, fields: f, createdTime: '2026-12-01T00:00:00.000Z', modified: clock - 60 * MIN })));
  }
  async tables() { this.schemaReads++; return structuredClone(this.schema); }
  async listPage(tableId: string, o: { formula?: string; fieldIds: string[]; offset?: string }): Promise<{ records: AirtableRecord[]; offset?: string }> {
    const c: Call = { table: tableId, formula: o.formula, fieldIds: [...o.fieldIds], offset: o.offset };
    this.calls.push(c);
    const err = this.fail(c, this.calls.length);
    if (err) throw err;
    let all = this.rows.get(tableId) ?? [];
    const m = /IS_AFTER\(LAST_MODIFIED_TIME\(\),'([^']+)'\)/.exec(o.formula ?? '');
    if (m) all = all.filter((r) => r.modified > Date.parse(m[1]));
    const start = o.offset ? Number(o.offset) : 0;
    const page = all.slice(start, start + this.pageSize);
    const records = page.map((r) => ({ id: r.id, createdTime: r.createdTime, fields: Object.fromEntries(Object.entries(r.fields).filter(([k]) => o.fieldIds.includes(k))) }));
    const next = start + this.pageSize;
    return { records, ...(next < all.length ? { offset: String(next) } : {}) };
  }
  edit(tableId: string, i: number, fields: Record<string, unknown>) {
    const r = this.rows.get(tableId)![i];
    Object.assign(r.fields, fields); r.modified = clock;
  }
}

const sleeps: number[] = [];
const run = (at: FakeAt, pagesPerRun = 40) => mirrorRun({ db, at, gapMs: 1000, pagesPerRun, now, sleep: async (ms) => { sleeps.push(ms); } });
const stored = async (table: string) => (await db.query(`SELECT rec_id, fields FROM at_mirror WHERE table_id=$1 ORDER BY rec_id`, [table])).rows as { rec_id: string; fields: Record<string, unknown> }[];
const meta = async (table: string) => (await db.query(`SELECT * FROM at_mirror_tables WHERE table_id=$1`, [table])).rows[0];

/** Two tables: Clients (5 rows, 3 pages) and Notes (1 row). */
function base(): FakeAt {
  const at = new FakeAt();
  at.table('tblClients000001', 'Clients', [['fldName', 'Name'], ['fldMrr', 'MRR']], [1, 2, 3, 4, 5].map((i) => ({ fldName: `Client ${i}`, fldMrr: i * 100 })));
  at.table('tblNotes00000001', 'Notes', [['fldText', 'Text']], [{ fldText: 'hello' }]);
  return at;
}

beforeEach(async () => {
  _resetMirror(); sleeps.length = 0; clock = Date.parse('2026-12-10T12:00:00Z');
  if (skip) return;
  await db.query(`DELETE FROM at_mirror`); await db.query(`DELETE FROM at_mirror_tables`);
});

test('first full load: every table, every row, fields by field ID, one read a gap apart', { skip }, async () => {
  const at = base();
  const r = await run(at);
  assert.deepEqual(r.errors, []);
  assert.equal(r.schema, true);
  assert.equal(r.pages, 1 + 3 + 1, 'schema + 3 pages of Clients + 1 of Notes');
  assert.equal(r.rows, 6);
  assert.equal(sleeps.length, 4, 'a gap before every read but the first');
  assert.ok(sleeps.every((ms) => ms === 1000));
  assert.ok(at.calls.every((c) => !c.formula), 'a full read has no filter');
  const clients = await stored('tblClients000001');
  assert.equal(clients.length, 5);
  assert.deepEqual(clients[0].fields, { fldName: 'Client 1', fldMrr: 100 });
  const m = await meta('tblClients000001');
  assert.equal(m.rows, 5); assert.equal(m.sweep, null); assert.equal(new Date(m.last_full).getTime(), clock); assert.equal(new Date(m.last_sync).getTime(), clock);
  const st = await mirrorStatus(db);
  assert.deepEqual(st.map((t) => [t.name, t.rows, t.inProgress]), [['Clients', 5, false], ['Notes', 1, false]]);
  // A minute later nothing is due: no reads at all.
  at.calls.length = 0; clock += MIN;
  const r2 = await run(at);
  assert.equal(r2.pages, 0); assert.equal(at.calls.length, 0);
});

test('changed-rows run: only rows changed since the last read (2-minute overlap), no full read, no delete', { skip }, async () => {
  const at = base();
  await run(at);
  const firstSync = clock;
  clock += 6 * MIN;
  at.edit('tblClients000001', 2, { fldMrr: 999 });
  at.rows.get('tblClients000001')!.pop(); // deleted in Airtable: a changed read must not remove it
  at.calls.length = 0;
  const r = await run(at);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.tables.map((t) => [t.name, t.mode, t.rows]), [['Clients', 'changed', 1], ['Notes', 'changed', 0]]);
  const since = new Date(firstSync - MIRROR.overlapMs).toISOString();
  assert.ok(at.calls.every((c) => c.formula === `IS_AFTER(LAST_MODIFIED_TIME(),'${since}')`), JSON.stringify(at.calls));
  const clients = await stored('tblClients000001');
  assert.equal(clients.length, 5, 'the deleted row stays until a full read ends');
  assert.equal(clients[2].fields.fldMrr, 999);
  assert.equal(new Date((await meta('tblClients000001')).last_sync).getTime(), clock);
});

test('deleted rows go only after a full read finishes; a broken full read deletes nothing and goes on next run', { skip }, async () => {
  const at = base();
  await run(at);
  at.rows.get('tblClients000001')!.splice(1, 1); // rec ...1 deleted in Airtable
  clock += 16 * MIN; // full re-read due (15 min under 1,000 rows)
  at.calls.length = 0;
  at.fail = (c) => (c.table === 'tblClients000001' && c.offset === '2' ? new RetryableError('Database: HTTP 503') : undefined);
  const r = await run(at);
  assert.equal(r.errors.length, 1);
  assert.equal((await stored('tblClients000001')).length, 5, 'nothing deleted mid-way');
  let m = await meta('tblClients000001');
  assert.ok(m.sweep, 'full read still in progress'); assert.equal(m.sweep_offset, '2'); assert.match(m.error, /503/);
  // Next run: continues from the saved place, finishes, removes the deleted row.
  at.fail = () => undefined; at.calls.length = 0; clock += MIN;
  const r2 = await run(at);
  assert.deepEqual(r2.errors, []);
  assert.equal(at.calls[0].table, 'tblClients000001'); assert.equal(at.calls[0].offset, '2', 'resumed, not restarted');
  const left = (await stored('tblClients000001')).map((x) => x.fields.fldName);
  assert.deepEqual(left, ['Client 1', 'Client 3', 'Client 4', 'Client 5']);
  m = await meta('tblClients000001');
  assert.equal(m.sweep, null); assert.equal(m.rows, 4); assert.equal(m.error, '');
});

test('a full read keeps rows written after it started (another writer), deletes only unseen older ones', { skip }, async () => {
  const at = base();
  await run(at);
  clock += 16 * MIN;
  at.fail = (c) => (c.table === 'tblClients000001' && c.offset === '2' ? new RetryableError('Database: HTTP 503') : undefined);
  await run(at);
  const started = new Date((await meta('tblClients000001')).sweep_started).getTime();
  await db.query(`INSERT INTO at_mirror (table_id, rec_id, fields, synced_at) VALUES ('tblClients000001','recNEWER000000001','{}',$1), ('tblClients000001','recOLDER000000001','{}',$2)`,
    [new Date(started + 1000), new Date(started - 1000)]);
  at.fail = () => undefined; clock += MIN;
  await run(at);
  const ids = (await stored('tblClients000001')).map((x) => x.rec_id);
  assert.ok(ids.includes('recNEWER000000001'), 'written after the read started: kept');
  assert.ok(!ids.includes('recOLDER000000001'), 'not in Airtable and older: deleted');
});

test('422 expired place: the full read starts again from the top next run', { skip }, async () => {
  const at = base();
  await run(at);
  clock += 16 * MIN;
  at.fail = (c) => (c.table === 'tblClients000001' && c.offset === '2' ? new RetryableError('Database: HTTP 503') : undefined);
  await run(at);
  const oldSweep = (await meta('tblClients000001')).sweep;
  clock += 30 * MIN; at.calls.length = 0;
  at.fail = (c) => (c.offset ? new PermanentError('The database refused the request: HTTP 422 {"error":{"type":"LIST_RECORDS_ITERATOR_NOT_AVAILABLE"}}') : undefined);
  const r = await run(at);
  assert.match(r.errors.join(' '), /ITERATOR/);
  let m = await meta('tblClients000001');
  assert.equal(m.sweep, null, 'reset'); assert.equal(m.sweep_offset, null);
  assert.equal((await stored('tblClients000001')).length, 5, 'nothing deleted');
  at.fail = () => undefined; at.calls.length = 0; clock += MIN;
  await run(at);
  const c = at.calls.filter((x) => x.table === 'tblClients000001');
  assert.equal(c[0].offset, undefined, 'a fresh read from the top');
  m = await meta('tblClients000001');
  assert.equal(m.sweep, null); assert.ok(oldSweep); assert.equal(new Date(m.last_full).getTime(), clock);
});

test('secrets are never read or stored: key field, secret-named fields, secret tables; a field renamed secret is wiped', { skip }, async () => {
  const at = new FakeAt();
  at.table('tblcjRBGJEWh5KgOt', 'Workspace IDs', [['fldWsName', 'Name'], [BISON_KEY_FIELD, 'EmailBison API'], ['fldPw', 'Password'], ['fldNote', 'Notes']],
    [{ fldWsName: 'Dulcy', [BISON_KEY_FIELD]: 'bison-SECRET', fldPw: 'hunter2', fldNote: 'ok' }]);
  at.table('tblApiKeys000001', 'API Keys', [['fldK', 'Key']], [{ fldK: 'sk-SECRET' }]);
  at.table('tblCreds00000001', 'Client Credentials', [['fldU', 'User']], [{ fldU: 'x' }]);
  at.table('tblTools00000001', 'Tools', [['fldTool', 'Tool'], ['fldTok', 'Access Token'], ['fldLogin', 'Login Details']], [{ fldTool: 'Slack', fldTok: 'xoxb-SECRET', fldLogin: 'a/b' }]);
  const r = await run(at);
  assert.deepEqual(r.errors, []);
  const read = new Set(at.calls.map((c) => c.table));
  assert.ok(!read.has('tblApiKeys000001') && !read.has('tblCreds00000001'), 'secret tables never read');
  for (const c of at.calls) for (const f of [BISON_KEY_FIELD, 'fldPw', 'fldTok', 'fldLogin']) assert.ok(!c.fieldIds.includes(f), `${f} asked for`);
  const dump = JSON.stringify((await db.query(`SELECT * FROM at_mirror`)).rows);
  assert.ok(!/SECRET|hunter2/.test(dump), dump);
  assert.equal((await stored('tblApiKeys000001')).length, 0);
  const st = await mirrorStatus(db);
  assert.deepEqual(st.find((t) => t.name === 'Workspace IDs')!.skipped, ['EmailBison API', 'Password']);
  assert.deepEqual(st.find((t) => t.name === 'API Keys')!.skipped, ['(whole table)']);
  assert.deepEqual(st.find((t) => t.name === 'Tools')!.skipped, ['Access Token', 'Login Details']);
  // "Notes" renamed to "Recovery Codes" in Airtable: its copied values go at the next schema read.
  assert.equal((await stored('tblcjRBGJEWh5KgOt'))[0].fields.fldNote, 'ok');
  at.schema[0].fields[3].name = 'Recovery Codes';
  _resetMirror(); clock += MIN;
  await run(at);
  assert.deepEqual((await stored('tblcjRBGJEWh5KgOt'))[0].fields, { fldWsName: 'Dulcy' });
});

test('a 429 stops the run at once: no other table is read', { skip }, async () => {
  const at = base();
  at.fail = (c) => (c.table === 'tblClients000001' ? new RetryableError('Database: HTTP 429 (too many requests)', 30_000) : undefined);
  const r = await run(at);
  assert.equal(r.stoppedBy429, true);
  assert.equal(at.calls.length, 1, 'one read, then stop');
  assert.ok(!at.calls.some((c) => c.table === 'tblNotes00000001'));
  assert.match(r.errors[0], /429/);
  // A 429 on the schema read stops it too.
  _resetMirror(); at.calls.length = 0;
  const r2 = await mirrorRun({ db, at: { tables: async () => { throw new RetryableError('Database: HTTP 429 (too many requests)', 30_000); }, listPage: at.listPage.bind(at) }, now, sleep: async () => {} });
  assert.equal(r2.stoppedBy429, true); assert.equal(at.calls.length, 0);
});

test('page budget: changed reads stop at the budget; a full read once started ends, then nothing new starts', { skip }, async () => {
  const at = base();
  at.table('tblThird00000001', 'Third', [['fldX', 'X']], [{ fldX: 1 }]);
  // Budget 2: schema read + ... a full read once started goes to its end (Clients: 3 pages), then no new table starts.
  const r = await run(at, 2);
  assert.deepEqual(r.tables.map((t) => [t.name, t.mode]), [['Clients', 'full']]);
  assert.equal(r.pages, 4);
  // Next runs load the rest.
  clock += MIN; await run(at, 2); clock += MIN; await run(at, 2);
  assert.equal((await stored('tblThird00000001')).length, 1);
  // Changed reads, one change per table, budget 2 and no schema read (read under 30 min ago): exactly 2 reads.
  clock += 6 * MIN;
  for (const t of ['tblClients000001', 'tblNotes00000001', 'tblThird00000001']) at.edit(t, 0, {});
  at.calls.length = 0;
  const r2 = await run(at, 2);
  assert.equal(r2.schema, false);
  assert.equal(at.calls.length, 2);
  assert.equal(r2.tables.length, 2);
});

test('too many changes for one run (bulk edit): the table is read in full next run instead of looping', { skip }, async () => {
  const at = base();
  await run(at);
  clock += 6 * MIN;
  for (let i = 0; i < 5; i++) at.edit('tblClients000001', i, { fldMrr: 7 }); // 3 pages of changes
  at.calls.length = 0;
  const r = await run(at, 2); // no schema read: 2 reads for changes, not enough
  assert.equal(r.pages, 2);
  let m = await meta('tblClients000001');
  assert.ok(m.sweep, 'a full read is queued'); assert.equal(new Date(m.last_sync).getTime(), clock - 6 * MIN, 'changes not marked read');
  clock += MIN; at.calls.length = 0;
  const r2 = await run(at, 2);
  assert.deepEqual(r2.tables[0], { id: 'tblClients000001', name: 'Clients', mode: 'full', rows: 5 });
  assert.ok(at.calls.every((c) => !c.formula));
  m = await meta('tblClients000001');
  assert.equal(m.sweep, null);
  assert.ok((await stored('tblClients000001')).every((x) => x.fields.fldMrr === 7));
});

test('one run at a time across processes (advisory lock): a second run reads nothing', { skip }, async () => {
  const at = base();
  const c = await db.connect();
  try {
    await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIRROR.lockKey]);
    const r = await run(at);
    assert.equal(r.busy, true); assert.equal(at.calls.length, 0); assert.equal(at.schemaReads, 0);
    await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIRROR.lockKey]);
  } finally { c.release(); }
  const r2 = await run(at);
  assert.ok(!r2.busy); assert.equal(r2.rows, 6);
});

test('a NUL character in a text does not block the table', { skip }, async () => {
  const at = new FakeAt();
  at.table('tblNul0000000001', 'Nul', [['fldT', 'Text']], [{ fldT: 'a\u0000b' }]);
  const r = await run(at);
  assert.deepEqual(r.errors, []);
  assert.equal((await stored('tblNul0000000001'))[0].fields.fldT, 'ab');
});

test('Onboarding\'s yes/no "Do you have app based 2FA enabled?" is copied; the 2FA secret key never is (Alex 2026-12-10)', async () => {
  const { isSecretField } = await import('../src/airtable/mirror.js');
  assert.equal(isSecretField({ id: 'fldQ', name: 'Do you have app based 2FA enabled?' }), false);
  assert.equal(isSecretField({ id: 'fldK', name: '2FA secret key' }), true);
  assert.equal(isSecretField({ id: 'fldP', name: 'LinkedIn Password' }), true);
  assert.equal(isSecretField({ id: BISON_KEY_FIELD, name: 'Do you have app based 2FA enabled?' }), true, 'the key field by ID, whatever its name');
});
