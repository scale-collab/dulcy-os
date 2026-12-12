// Airtable → Postgres step 3 (Alex 2026-12-11): Emails and Reply Agent Events served from Postgres in "bridged" mode.
// Reads from Postgres; writes go to Airtable first and Airtable's answer is stored; outside changes are pulled every 30 s
// (newest wins on Emails' last_updated_time); deletes are swept against the Airtable copy. Pure tests always run; the
// Postgres ones use TEST_DATABASE_URL (skipped when unset).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { parse, matches, pushdown, type Row } from '../src/agentArea/formula.js';
import { AREA_BY_KEY } from '../src/agentArea/spec.js';
import { AreaStore, setAgentArea } from '../src/agentArea/store.js';
import { checkFormulas, moveTable, moveBack, checkTable, areaStatus } from '../src/agentArea/move.js';
import { bridgePull, bridgeSweep } from '../src/agentArea/bridge.js';

const E = AREA_BY_KEY.get('emails')!, V = AREA_BY_KEY.get('events')!;
const NOW = new Date('2026-12-11T17:00:00.000Z');
const rec = (n: number) => `rec${String(n).padStart(14, '0')}`;
const F = {
  status: 'fldr2uNiscZfeCNiT', latest: 'fldjG76LvUTv60Pzj', latestAt: 'fldb1GEPgDTyJPm2v', lmt: 'fldeZA9SYmNjijDqS', ws: 'fldCjo0mB0snziNZQ',
  state: 'fldOfNaPJfpJLcInm', meeting: 'fld7kOIDWTVycZtdA', now: 'fldqkU3W216f71LhL', since: 'fld6piNCeEc0lAOHf', lastReply: 'fldvaTgxJqILSOuQX',
  oooDate: 'fldu8kQYBvVoqxq9T', oooLeft: 'fld0Kqhru7vqxOuRe', stage: 'fldSuQyvPM3IlS5oD',
};
const row = (fields: Record<string, unknown>, modified = NOW): Row => ({ id: rec(1), fields, createdTime: new Date('2026-12-01T00:00:00.000Z'), modifiedAt: modified });

// ---------- pure ----------

test('Emails: every formula the engine runs on it parses and runs against the table', async () => {
  const qs = await checkFormulas('emails');
  const r = row({ [F.status]: 'Interested', [F.latest]: 'yes please', [F.latestAt]: '2026-12-10T12:00:00.000Z', [F.ws]: '2', [F.lmt]: '2026-12-11T16:00:00.000Z' });
  for (const q of qs) assert.doesNotThrow(() => matches(parse(q.formula), r, { table: E, now: NOW }), q.formula);
  assert.ok(qs.length >= 12);
});

test('Emails: NOW()/TODAY() formulas are worked out at read time, stored lastModifiedTime fields are read as dates', () => {
  const r = row({ [F.lastReply]: '2026-12-11T16:30:00.000Z', [F.oooDate]: '2026-12-14', [F.latestAt]: '2026-12-11T10:00:00.000Z' });
  const ctx = { table: E, now: NOW };
  assert.equal(matches(parse(`{Last Reply Since}=30`), r, ctx), true);
  assert.equal(matches(parse(`{OOO - Back In The Office - Days Left}=3`), r, ctx), true);
  assert.equal(matches(parse(`IS_AFTER({Latest Reply Time},DATEADD(NOW(),-1,'days'))`), r, ctx), true);
  assert.equal(matches(parse(`IS_AFTER({Latest Reply Time},DATEADD(NOW(),-2,'hours'))`), r, ctx), false);
  // LAST_MODIFIED_TIME({Lead Status}) is the table's own "Status timestamp" field.
  const s = row({ 'fldwa9Wrdtu0iJum3': '2026-12-11T15:00:00.000Z' });
  assert.equal(matches(parse(`IS_AFTER(LAST_MODIFIED_TIME({Lead Status}),DATEADD(NOW(),-3,'hours'))`), s, ctx), true);
});

test('Emails and Events are bridged; the agent-area tables are not', () => {
  assert.equal(E.bridge, true); assert.equal(E.lmtField, F.lmt); assert.equal(V.bridge, true);
  assert.equal(AREA_BY_KEY.get('decisions')!.bridge ?? false, false);
  assert.equal(E.fields.length, 140);
});

// ---------- Postgres ----------

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { setAgentArea(null); if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query(`DELETE FROM agent_area; DELETE FROM agent_area_tables; DELETE FROM agent_area_gone;`);
  await db.query(`DELETE FROM at_mirror WHERE table_id = ANY($1::text[])`, [[E.id, V.id]]);
  await db.query(`DELETE FROM at_mirror_tables WHERE table_id = ANY($1::text[])`, [[E.id, V.id]]);
  setAgentArea(null);
});

/** An Airtable that keeps rows with a last-modified time, filters with the engine's own formula code, sorts by a field. */
class FakeAt {
  rows = new Map<string, { id: string; fields: Record<string, unknown>; createdTime: string; modified: Date }>();
  reads = 0;
  constructor(readonly t = E) {}
  add(id: string, fields: Record<string, unknown>, modified = new Date('2026-12-05T00:00:00.000Z')) {
    this.rows.set(id, { id, fields: { ...fields, ...(this.t.lmtField ? { [this.t.lmtField]: modified.toISOString() } : {}) }, createdTime: '2026-12-01T00:00:00.000Z', modified });
  }
  async listPage(_t: string, o: { formula?: string; fieldIds: string[]; offset?: string; sort?: { field: string; direction: 'asc' | 'desc' }[] }) {
    this.reads++;
    const n = parse(o.formula ?? '');
    let all = [...this.rows.values()].filter((r) => matches(n, { id: r.id, fields: r.fields, createdTime: new Date(r.createdTime), modifiedAt: r.modified }, { table: this.t, now: new Date() }));
    if (o.sort?.[0]) { const k = o.sort[0].field; all = all.sort((a, b) => String(a.fields[k] ?? '').localeCompare(String(b.fields[k] ?? ''))); }
    const at = Number(o.offset ?? 0);
    return { records: all.slice(at, at + 2).map((r) => ({ id: r.id, fields: structuredClone(r.fields), createdTime: r.createdTime })), ...(at + 2 < all.length ? { offset: String(at + 2) } : {}) };
  }
  async list(_t: string, formula: string, fieldIds: string[], max = 100, opts: { sortField?: string; sortDesc?: boolean } = {}) {
    const n = parse(formula);
    let all = [...this.rows.values()].filter((r) => matches(n, { id: r.id, fields: r.fields, createdTime: new Date(r.createdTime), modifiedAt: r.modified }, { table: this.t, now: new Date() }));
    if (opts.sortField) { const k = opts.sortField; all = all.sort((a, b) => String(a.fields[k] ?? '').localeCompare(String(b.fields[k] ?? '')) * (opts.sortDesc ? -1 : 1)); }
    return all.slice(0, max).map((r) => ({ id: r.id, fields: Object.fromEntries(fieldIds.filter((k) => k in r.fields).map((k) => [k, r.fields[k]])), createdTime: r.createdTime }));
  }
  async create() { return rec(999); }
  async update() { /* not used */ }
}

const mirror = async (t: typeof E, rows: { id: string; fields: Record<string, unknown> }[], full = new Date()) => {
  for (const r of rows) await db.query(`INSERT INTO at_mirror (table_id, rec_id, fields, created_time) VALUES ($1,$2,$3,'2026-12-01T00:00:00Z') ON CONFLICT (table_id, rec_id) DO UPDATE SET fields=EXCLUDED.fields`, [t.id, r.id, JSON.stringify(r.fields)]);
  await db.query(`INSERT INTO at_mirror_tables (table_id, name, rows, last_sync, last_full) VALUES ($1,$2,$3,$4,$4) ON CONFLICT (table_id) DO UPDATE SET rows=$3, last_sync=$4, last_full=$4`, [t.id, t.name, rows.length, full]);
};
const pgRow = async (id: string, t = E) => (await db.query(`SELECT fields, origin, modified_at FROM agent_area WHERE table_id=$1 AND rec_id=$2`, [t.id, id])).rows[0];

test('bridged writes go to Airtable; Airtable\'s answer (ID, computed fields) is what Postgres stores', { skip }, async () => {
  const store = new AreaStore(db); setAgentArea(store);
  await db.query(`INSERT INTO agent_area_tables (table_id, state, moved_at) VALUES ($1,'postgres',now())`, [E.id]);
  const calls: { method: string; body: any }[] = [];
  const fetchImpl = (async (_u: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? 'GET', body });
    const r = body?.records?.[0] ?? {};
    return new Response(JSON.stringify({ records: [{ id: r.id ?? rec(77), createdTime: '2026-12-11T16:00:00.000Z', fields: { ...r.fields, [F.lmt]: new Date().toISOString(), [F.since]: 5 } }] }), { status: 200 });
  }) as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appTEST', baseUrl: 'http://fake', fetchImpl });
  const id = await at.create(E.id, { [F.status]: 'Interested', [F.ws]: '2' });
  assert.equal(id, rec(77));
  assert.equal(calls[0].method, 'POST'); assert.equal(calls[0].body.returnFieldsByFieldId, true);
  const got = await pgRow(id);
  assert.equal(got.fields[F.status], 'Interested'); assert.equal(got.origin, 'bridge');
  assert.ok(got.fields[F.lmt], 'computed last_updated_time kept as Airtable gave it');
  await at.update(E.id, id, { [F.state]: 'Needs Approval' });
  assert.equal(calls[1].method, 'PATCH');
  assert.equal((await pgRow(id)).fields[F.state], 'Needs Approval');
  // Reads come from Postgres (no new Airtable call).
  const before = calls.length;
  const rows = await at.list(E.id, `{Dulcy Reply Agent State}='Needs Approval'`, [F.status]);
  assert.deepEqual(rows.map((r) => r.id), [id]);
  assert.equal(calls.length, before);
});

test('bridged get by ID is live from Airtable (send-safety checks never stale) and refreshes the Postgres row', { skip }, async () => {
  const store = new AreaStore(db); setAgentArea(store);
  await db.query(`INSERT INTO agent_area_tables (table_id, state, moved_at) VALUES ($1,'postgres',now())`, [E.id]);
  await store.putCopied(E.id, { id: rec(5), fields: { [F.status]: 'Interested', [F.latest]: 'old', [F.lmt]: '2026-12-11T10:00:00.000Z' } }, 'bridge', true);
  const urls: string[] = [];
  const fetchImpl = (async (u: string | URL) => {
    urls.push(String(u));
    if (String(u).includes(rec(6))) return new Response('{"error":"NOT_FOUND"}', { status: 404 });
    return new Response(JSON.stringify({ id: rec(5), createdTime: '2026-12-01T00:00:00.000Z', fields: { [F.status]: 'Interested', [F.latest]: 'new reply', [F.lmt]: new Date().toISOString() } }), { status: 200 });
  }) as typeof fetch;
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appTEST', baseUrl: 'http://fake', fetchImpl });
  const r = await at.get(E.id, rec(5), [F.latest]);
  assert.deepEqual(r?.fields, { [F.latest]: 'new reply' });
  assert.match(urls[0], /returnFieldsByFieldId=true/);
  assert.equal((await pgRow(rec(5))).fields[F.latest], 'new reply', 'Postgres row refreshed');
  await store.putCopied(E.id, { id: rec(6), fields: { [F.status]: 'Interested' } }, 'bridge', true);
  assert.equal(await at.get(E.id, rec(6), [F.status]), null);
  assert.equal(await pgRow(rec(6)), undefined, 'deleted in Airtable: dropped here');
});

test('bridge pull: outside changes come in, newest wins, an older copy never overwrites a newer one', { skip }, async () => {
  const at = new FakeAt(E);
  const store = new AreaStore(db);
  await store.putCopied(E.id, { id: rec(1), fields: { [F.status]: 'Interested', [F.lmt]: '2026-12-11T16:00:00.000Z' } }, 'bridge', true);
  at.add(rec(1), { [F.status]: 'Not Interested' }, new Date('2026-12-11T15:00:00.000Z')); // older than ours
  at.add(rec(2), { [F.status]: 'Interested' }, new Date(Date.now() - 30_000));
  at.add(rec(3), { [F.status]: 'Meeting Booked' }, new Date(Date.now() - 20_000));
  const r = await bridgePull(db, at, E, { since: new Date(Date.now() - 60_000) });
  assert.equal(r.done, true);
  assert.equal((await pgRow(rec(1))).fields[F.status], 'Interested', 'kept the newer row');
  assert.equal((await pgRow(rec(2))).fields[F.status], 'Interested');
  assert.equal((await pgRow(rec(3))).fields[F.status], 'Meeting Booked');
  // A later change to row 1 in Airtable wins.
  at.add(rec(1), { [F.status]: 'Not Interested' }, new Date());
  await bridgePull(db, at, E, { since: r.cursor });
  assert.equal((await pgRow(rec(1))).fields[F.status], 'Not Interested');
});

test('bridge pull: a bulk change bigger than one pull continues from the newest row read', { skip }, async () => {
  const at = new FakeAt(E);
  const base = Date.now() - 50_000;
  for (let i = 1; i <= 7; i++) at.add(rec(i), { [F.status]: 'Interested' }, new Date(base + i * 1000));
  const r = await bridgePull(db, at, E, { since: new Date(base - 1000), maxPages: 2 });
  assert.equal(r.done, false); assert.equal(r.read, 4);
  assert.equal(r.cursor.getTime(), base + 4000);
  const r2 = await bridgePull(db, at, E, { since: r.cursor });
  assert.equal(r2.done, true);
  assert.equal((await db.query(`SELECT count(*)::int n FROM agent_area WHERE table_id=$1`, [E.id])).rows[0].n, 7);
});

test('bridge sweep: rows gone from the Airtable copy\'s full read are removed; rows made in Postgres stay', { skip }, async () => {
  const store = new AreaStore(db);
  await mirror(E, [{ id: rec(1), fields: {} }]);
  await store.putCopied(E.id, { id: rec(1), fields: { [F.status]: 'Interested' }, createdTime: '2026-11-01T00:00:00.000Z' }, 'bridge');
  await store.putCopied(E.id, { id: rec(2), fields: { [F.status]: 'Interested' }, createdTime: '2026-11-01T00:00:00.000Z' }, 'bridge');
  await store.putCopied(E.id, { id: rec(3), fields: { [F.status]: 'Interested' }, createdTime: new Date().toISOString() }, 'bridge'); // too new to judge
  assert.equal(await bridgeSweep(db, E), 1);
  assert.ok(await pgRow(rec(1))); assert.equal(await pgRow(rec(2)), undefined); assert.ok(await pgRow(rec(3)));
});

test('move emails: copies from the Airtable copy, catches up from Airtable, reads switch; back switches reads back', { skip }, async () => {
  const at = new FakeAt(E);
  assert.equal((await moveTable(db, at, 'emails', { waitMs: 0 })).ok, false, 'no full read of the Airtable copy yet');
  await mirror(E, [
    { id: rec(1), fields: { [F.status]: 'Interested', [F.lmt]: '2026-12-05T00:00:00.000Z' } },
    { id: rec(2), fields: { [F.status]: 'Interested', [F.lmt]: '2026-12-05T00:00:00.000Z' } },
  ], new Date(Date.now() - 60_000));
  at.add(rec(2), { [F.status]: 'Meeting Booked' }, new Date()); // changed in Airtable after the copy
  at.add(rec(3), { [F.status]: 'Interested' }, new Date());     // new in Airtable after the copy
  const r = await moveTable(db, at, 'emails', { waitMs: 0 });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.copied, 2);
  assert.equal((await pgRow(rec(2))).fields[F.status], 'Meeting Booked');
  assert.ok(await pgRow(rec(3)));
  assert.equal((await pgRow(rec(1))).modified_at.toISOString(), '2026-12-05T00:00:00.000Z');
  const st = (await areaStatus(db)).find((x) => x.key === 'emails')!;
  assert.equal(st.state, 'postgres'); assert.equal(st.rows, 3);
  const b = await moveBack(db, at as any, 'emails', {});
  assert.equal(b.ok, true, b.message);
  assert.equal((await areaStatus(db)).find((x) => x.key === 'emails')!.state, 'airtable');
  assert.equal((await db.query(`SELECT count(*)::int n FROM agent_area WHERE table_id=$1`, [E.id])).rows[0].n, 0, 'copy cleared; nothing written to Airtable');
});

test('check emails: the engine\'s formulas give the same rows on the Postgres copy as on Airtable', { skip }, async () => {
  const at = new FakeAt(E);
  const rows: { id: string; fields: Record<string, unknown> }[] = [];
  const statuses = ['Interested', 'Not Interested', 'Meeting Booked', 'Out Of Office', 'Bounced'];
  for (let i = 1; i <= 12; i++) {
    const m = new Date(Date.now() - i * 3_600_000 * 7);
    const f = { [F.status]: statuses[i % 5], [F.ws]: String(i % 3 === 0 ? 66 : 2), [F.latest]: i % 2 ? `reply ${i}` : undefined, [F.latestAt]: i % 2 ? m.toISOString() : undefined, [F.state]: i % 4 === 0 ? 'Needs Approval' : undefined, [F.lmt]: m.toISOString() };
    for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
    at.add(rec(i), f, m); rows.push({ id: rec(i), fields: at.rows.get(rec(i))!.fields });
  }
  await mirror(E, rows);
  const r = await checkTable(db, at as any, 'emails');
  assert.equal(r.ok, true, r.message + JSON.stringify(r.lines.filter((l) => l.airtable !== l.postgres)));
  assert.equal(r.lines.length, (await checkFormulas('emails')).length);
});

test('check: a formula Airtable does not answer is retried, then shown as ERROR; the others still run', { skip }, async () => {
  const at = new FakeAt(E);
  at.add(rec(1), { [F.status]: 'Interested', [F.state]: 'Needs Approval' }, new Date());
  await mirror(E, [{ id: rec(1), fields: at.rows.get(rec(1))!.fields }]);
  let calls = 0;
  const flaky = Object.assign(Object.create(Object.getPrototypeOf(at)), at, {
    list: async (...a: any[]) => { if (String(a[1]).startsWith(`{Dulcy Reply Agent State}='Needs Approval'`)) { calls++; throw new Error('Database: network error or timeout'); } return (at.list as any)(...a); },
  });
  const seen: string[] = [];
  const r = await checkTable(db, flaky, 'emails', new Date(), { log: (l) => seen.push(l.formula), tries: 2, retryWaitMs: 1 });
  assert.equal(calls, 2, 'tried twice');
  assert.equal(r.ok, false);
  assert.equal(r.lines.filter((l) => l.error).length, 1);
  assert.equal(seen.length, (await checkFormulas('emails')).length, 'every formula ran and was shown');
  assert.match(r.message, /could not be read from Airtable/);
});

test('a cleared rich-text cell ("\\n") is empty, as Airtable counts it (seen 2026-12-11: 11 Latest Reply rows)', () => {
  const t = AREA_BY_KEY.get('emails')!;
  const row = (v: string): Row => ({ id: 'rec1', createdTime: new Date(), modifiedAt: new Date(), fields: { fldjG76LvUTv60Pzj: v } });
  const notEmpty = parse(`{Latest Reply}!=''`), empty = parse(`{Latest Reply}=''`);
  const ctx = { table: t, now: new Date() };
  assert.equal(matches(notEmpty, row('\n'), ctx), false);
  assert.equal(matches(empty, row('\n'), ctx), true);
  assert.equal(matches(notEmpty, row('Tuesday works.\n'), ctx), true);
  const params: unknown[] = [];
  const sql = pushdown(notEmpty, t, new Date(), params).where.join(' ');
  assert.match(sql, /btrim\(coalesce\(\(fields->>'fldjG76LvUTv60Pzj'\),''\), E'\\n'\) <> ''/);
});

test('LAST_MODIFIED_TIME({Opportunity Status}) reads "Opp Last Modified" in Postgres too, not the row\'s last change', () => {
  const t = AREA_BY_KEY.get('emails')!;
  const params: unknown[] = [];
  const r = pushdown(parse(`AND({Opportunity Status}='WON',IS_AFTER(LAST_MODIFIED_TIME({Opportunity Status}),DATEADD(NOW(),-2,'days')))`), t, new Date('2026-12-12T15:00:00Z'), params);
  assert.match(r.where.join(' '), /\(fields->>'fldyV4GjdXt6vadxb'\) > \$2/);
  assert.equal(r.complete, true);
  // A row changed today whose status went WON 5 days ago is not in the list.
  const row: Row = { id: 'rec1', createdTime: new Date(), modifiedAt: new Date('2026-12-12T14:00:00Z'), fields: { fldfPPfvAoXw04LVs: 'WON', fldyV4GjdXt6vadxb: '2026-12-07T10:00:00.000Z' } };
  assert.equal(matches(parse(`IS_AFTER(LAST_MODIFIED_TIME({Opportunity Status}),DATEADD(NOW(),-2,'days'))`), row, { table: t, now: new Date('2026-12-12T15:00:00Z') }), false);
});

test('store: a WON row from yesterday is in the 2-day list (the "Opp Last Modified" field is read from Postgres, 2026-12-12)', { skip }, async () => {
  const store = new AreaStore(db, { now: () => new Date('2026-12-12T15:00:00.000Z') });
  await store.putCopied(E.id, { id: rec(7), fields: { fldfPPfvAoXw04LVs: 'WON', fldyV4GjdXt6vadxb: '2026-12-11T19:03:00.000Z', [F.lmt]: '2026-12-11T19:11:21.000Z' } }, 'bridge', true);
  await store.putCopied(E.id, { id: rec(8), fields: { fldfPPfvAoXw04LVs: 'WON', fldyV4GjdXt6vadxb: '2026-12-01T10:00:00.000Z', [F.lmt]: '2026-12-12T14:00:00.000Z' } }, 'bridge', true);
  const got = await store.list(E.id, `OR(IS_AFTER({Meeting Booked At},DATEADD(NOW(),-2,'days')),AND({Opportunity Status}='WON',IS_AFTER(LAST_MODIFIED_TIME({Opportunity Status}),DATEADD(NOW(),-2,'days'))))`, [F.status], 100);
  assert.deepEqual(got.map((r) => r.id), [rec(7)]);
});
