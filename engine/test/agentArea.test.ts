// Airtable → Postgres step 2, "agent area" (Alex 2026-12-11): Decisions, Activity Log, System Issues and Reply Agent
// Events served from Postgres once a table is moved. Pure tests (formulas, write checks) always run; the Postgres tests
// use TEST_DATABASE_URL (skipped when unset): the switch, the store answering like Airtable, move / catch-up / back,
// rows still written to Airtable after the move, the just-moved net, the agent-area link and the read-only check.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { PermanentError } from '../src/errors.js';
import { parse, evaluate, matches, pushdown, truthy, type Row } from '../src/agentArea/formula.js';
import { AREA_BY_KEY, areaTable } from '../src/agentArea/spec.js';
import { AreaStore, normalize, setAgentArea, touchedAt, newRecId } from '../src/agentArea/store.js';
import { moveTable, moveBack, copyLateRows, areaStatus, checkTable, checkFormulas, type RawAt } from '../src/agentArea/move.js';
import { applyAreaLink, areaLinkOk, areaLinkUrl, AREA_LINK } from '../src/agentArea/link.js';
import { fireText } from '../src/agents/fire.js';
import { agentFormula, ACTIVITY, AF } from '../src/activity.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';

const D = AREA_BY_KEY.get('decisions')!, A = AREA_BY_KEY.get('activity')!, I = AREA_BY_KEY.get('issues')!;
const NOW = new Date('2026-12-11T12:00:00.000Z');
const rec = (n: number) => `rec${String(n).padStart(14, '0')}`;
const row = (id: string, fields: Record<string, unknown>, created = '2026-12-01T00:00:00.000Z', modified = created): Row => ({ id, fields, createdTime: new Date(created), modifiedAt: new Date(modified) });
const ev = (src: string, r: Row, t = D, linkName?: (id: string) => string | undefined) => matches(parse(src), r, { table: t, now: NOW, linkName });

// ---------- formulas (pure) ----------

test('formulas the engine uses answer like Airtable', () => {
  const card = row(rec(1), { [DF.status]: 'Waiting', [DF.action]: 'Run Change', [DF.emailsRecord]: rec(9), [DF.actionInput]: '{"campaignId":42,"follows":"x"}' });
  assert.equal(ev(`{Status}='Waiting'`, card), true);
  assert.equal(ev(`{Status}='New'`, card), false);
  assert.equal(ev(`OR({Status}='New',{Status}='Waiting')`, card), true);
  assert.equal(ev(`AND(OR({Status}='New',{Status}='Waiting'),{Action}='Run Change')`, card), true);
  assert.equal(ev(`AND({Emails Record}='${rec(9)}',OR({Status}='New',{Status}='Waiting'))`, card), true);
  assert.equal(ev(`AND({Emails Record}!='',{Status}='Waiting')`, card), true);
  assert.equal(ev(`AND({Action Input}!='',FIND('"campaignId":42,',{Action Input}))`, card), true);
  assert.equal(ev(`AND({Action Input}!='',FIND('"campaignId":4,',{Action Input}))`, card), false);
  assert.equal(ev(`RECORD_ID()='${rec(1)}'`, card), true);
  assert.equal(ev(`OR(RECORD_ID()='${rec(2)}',RECORD_ID()='${rec(1)}')`, card), true);
  // A blank field equals '' and is not != ''.
  const empty = row(rec(2), { [DF.status]: 'New' });
  assert.equal(ev(`{Emails Record}=''`, empty), true);
  assert.equal(ev(`{Emails Record}!=''`, empty), false);
  assert.equal(ev(`{Decided At}=BLANK()`, empty), true);
  // Field names are matched like Airtable's (also by ID inside {}).
  assert.equal(ev(`{fldtrMYNj5kHZgtf2}='New'`, empty), true);
});

test('dates: IS_AFTER with DATEADD(NOW()), LAST_MODIFIED_TIME, CREATED_TIME, DATETIME_DIFF', () => {
  const recent = row(rec(1), { [AF.when]: '2026-12-11T06:00:00.000Z', [AF.agent]: 'Echo' }, '2026-12-11T06:00:00.000Z', '2026-12-11T07:00:00.000Z');
  const old = row(rec(2), { [AF.when]: '2026-12-09T06:00:00.000Z', [AF.agent]: 'Sean' }, '2026-12-01T00:00:00.000Z');
  assert.equal(ev(`IS_AFTER({When},DATEADD(NOW(),-1,'days'))`, recent, A), true);
  assert.equal(ev(`IS_AFTER({When},DATEADD(NOW(),-1,'days'))`, old, A), false);
  assert.equal(ev(`IS_AFTER(LAST_MODIFIED_TIME(),DATEADD(NOW(),-7,'days'))`, recent, A), true);
  assert.equal(ev(`IS_AFTER(CREATED_TIME(),'2026-12-05T00:00:00Z')`, old, A), false);
  assert.equal(evaluate(parse(`DATETIME_DIFF(NOW(),{When},'hours')`), recent, { table: A, now: NOW }), 6);
  // Sean was renamed Echo: the formula matches both names (activity.agentFormula).
  assert.equal(ev(agentFormula('Agent', 'Echo'), old, A), true);
  assert.equal(ev(`AND(${agentFormula('Agent', 'Echo')},IS_AFTER({When},DATEADD(NOW(),-7,'days')))`, old, A), true);
});

test('link fields read as the linked records\' names (ARRAYJOIN)', () => {
  const r = row(rec(1), { [AF.campaign]: [rec(7), rec(8)] });
  const names = (id: string) => ({ [rec(7)]: 'Acme Q4', [rec(8)]: 'Beta' } as Record<string, string>)[id];
  assert.equal(ev(`FIND('Acme Q4',ARRAYJOIN({Campaign}))`, r, A, names), true);
  assert.equal(ev(`FIND('Gamma',ARRAYJOIN({Campaign}))`, r, A, names), false);
});

test('text functions, numbers and IF', () => {
  const issue = row(rec(1), { [I.fields[3].id]: 'engine:job:42', [I.fields[6].id]: 3 });
  assert.equal(ev(`LEFT({Signature}, 6)='engine'`, issue, I), true);
  assert.equal(ev(`{Occurrences}>2`, issue, I), true);
  assert.equal(ev(`{Occurrences}=3`, issue, I), true);
  assert.equal(ev(`IF({Occurrences}>5,TRUE(),FALSE())`, issue, I), false);
  assert.equal(ev(`SEARCH('JOB',{Signature})`, issue, I), true);
  assert.equal(ev(`LOWER({Signature})&'x'='engine:job:42x'`, issue, I), true);
  assert.equal(ev(`REGEX_MATCH({Signature},'^engine:job:\\\\d+$')`, issue, I), true);
  assert.equal(truthy(evaluate(parse(`TRUE()`), issue, { table: I, now: NOW })), true);
  assert.equal(ev(``, issue, I), true);
});

test('unknown functions, fields and broken formulas are refused, never guessed', () => {
  const r = row(rec(1), {});
  assert.throws(() => ev(`SOMETHING({Status})`, r), PermanentError);
  assert.throws(() => ev(`{No Such Field}='x'`, r), /unknown field/);
  assert.throws(() => parse(`{Status}='New`), /not closed/);
  assert.throws(() => parse(`AND({Status}='New'`), PermanentError);
});

test('pushdown: simple parts become SQL; the whole formula only when every part does', () => {
  let p: unknown[] = ['tbl'];
  let r = pushdown(parse(`OR({Status}='New',{Status}='Waiting')`), D, NOW, p);
  assert.equal(r.complete, true);
  assert.match(r.where[0], /\(fields->>'fldtrMYNj5kHZgtf2'\) = \$2 OR \(fields->>'fldtrMYNj5kHZgtf2'\) = \$3/);
  p = ['tbl'];
  r = pushdown(parse(`AND({Action Input}!='',FIND('"campaignId":1,',{Action Input}))`), D, NOW, p);
  assert.equal(r.complete, false);
  assert.equal(r.where.length, 1);
  p = ['tbl'];
  r = pushdown(parse(`IS_AFTER({When},DATEADD(NOW(),-1,'days'))`), A, NOW, p);
  assert.equal(r.complete, true);
  assert.deepEqual(p.slice(1), ['2026-12-10T12:00:00.000Z']);
  p = ['tbl'];
  r = pushdown(parse(`OR({Status}='New',FIND('x',{Title}))`), D, NOW, p);
  assert.equal(r.complete, false);
  assert.equal(r.where.length, 0);
  assert.deepEqual(p, ['tbl']);
});

// ---------- writes (pure) ----------

test('writes are checked like Airtable: unknown field refused, empty clears, dates and numbers normalized', () => {
  assert.throws(() => normalize(D, { Nope: 'x' }), /unknown field "Nope"/);
  const n = normalize(D, { Title: 'Hi', [DF.status]: { name: 'New' }, Result: '', 'Decided At': '2026-12-11T07:00:00-05:00', Details: null });
  assert.deepEqual(n.set, { [DF.title]: 'Hi', [DF.status]: 'New', [DF.decidedAt]: '2026-12-11T12:00:00.000Z' });
  assert.deepEqual(n.clear.sort(), [DF.result, DF.details].sort());
  assert.throws(() => normalize(D, { 'Decided At': 'not a date' }), /not a date/);
  assert.deepEqual(normalize(A, { 'EmailBison Campaign ID': '42' }).set, { [AF.bisonCampaignId]: 42 });
  assert.throws(() => normalize(A, { Campaign: ['Acme'] }), /record IDs/);
  assert.deepEqual(normalize(A, { Campaign: [rec(1), rec(1)] }).set, { [AF.campaign]: [rec(1)] });
  assert.deepEqual(normalize(A, { Campaign: [] }).clear, [AF.campaign]);
  assert.match(newRecId(), /^rec[A-Za-z0-9]{14}$/);
  // A row copied from Airtable: "last modified" = its latest date field.
  assert.equal(touchedAt(D, { [DF.decidedAt]: '2026-12-05T00:00:00.000Z' }, '2026-12-01T00:00:00.000Z', NOW).toISOString(), '2026-12-05T00:00:00.000Z');
});

test('fire text carries the agent-area link only when given', () => {
  const t0 = fireText('Riley', [{ reason: 'x', details: '' }], NOW);
  assert.doesNotMatch(t0, /agent-area/);
  const link = areaLinkUrl({ engineSecret: 's', enginePublicUrl: 'https://e.x' }, 'Riley', NOW.getTime());
  assert.match(fireText('Riley', [{ reason: 'x', details: '' }], NOW, link), /through this link, not Airtable/);
});

test('agent-area link: signed per agent, 72 hours', () => {
  const cfg = { engineSecret: 'sec', enginePublicUrl: 'https://e.x' };
  const u = new URL(areaLinkUrl(cfg, 'Riley', NOW.getTime()));
  const [a, e, s] = ['a', 'e', 's'].map((k) => u.searchParams.get(k));
  assert.equal(areaLinkOk(cfg, a, e, s, NOW.getTime()), true);
  assert.equal(areaLinkOk(cfg, 'Sienna', e, s, NOW.getTime()), false);
  assert.equal(areaLinkOk({ engineSecret: 'other' }, a, e, s, NOW.getTime()), false);
  assert.equal(areaLinkOk(cfg, a, e, s, NOW.getTime() + AREA_LINK.ttlMs + 120_000), false);
  assert.equal(areaLinkOk({ engineSecret: '' }, a, e, s, NOW.getTime()), false);
});

// ---------- Postgres ----------

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { setAgentArea(null); if (!skip) await db.end(); });
beforeEach(async () => {
  if (skip) return;
  await db.query(`DELETE FROM agent_area; DELETE FROM agent_area_tables; DELETE FROM agent_area_gone; DELETE FROM agent_area_comments; DELETE FROM agent_area_calls;`);
  await db.query(`DELETE FROM at_mirror WHERE table_id = ANY($1::text[]) OR table_id='tblAVAA6uBPaMj28P'`, [[D.id, A.id, I.id, AREA_BY_KEY.get('events')!.id]]);
  setAgentArea(null);
});
const moved = async (t = D) => db.query(`INSERT INTO agent_area_tables (table_id, state, moved_at) VALUES ($1,'postgres',$2) ON CONFLICT (table_id) DO UPDATE SET state='postgres', moved_at=$2`, [t.id, new Date()]);

/** A fake Airtable for one table: list / listPage answer formulas with the same evaluator; modified times kept. */
class FakeAt implements RawAt {
  rows = new Map<string, { id: string; fields: Record<string, unknown>; createdTime: string; modified: Date }>();
  creates: { table: string; fields: Record<string, unknown> }[] = [];
  updates: { id: string; fields: Record<string, unknown> }[] = [];
  constructor(readonly t = D) {}
  add(id: string, fields: Record<string, unknown>, created = '2026-12-01T00:00:00.000Z', modified = new Date(created)) { this.rows.set(id, { id, fields, createdTime: created, modified }); }
  private all(formula?: string) {
    const n = parse(formula ?? '');
    return [...this.rows.values()].filter((r) => matches(n, { id: r.id, fields: r.fields, createdTime: new Date(r.createdTime), modifiedAt: r.modified }, { table: this.t, now: new Date() }));
  }
  async listPage(_t: string, o: { formula?: string; fieldIds: string[]; offset?: string }) {
    const all = this.all(o.formula); const at = Number(o.offset ?? 0);
    const page = all.slice(at, at + 2).map((r) => ({ id: r.id, fields: structuredClone(r.fields), createdTime: r.createdTime }));
    return { records: page, ...(at + 2 < all.length ? { offset: String(at + 2) } : {}) };
  }
  async list(_t: string, formula: string, fieldIds: string[], max = 100, opts: { sortField?: string; sortDesc?: boolean } = {}) {
    let all = this.all(formula);
    if (opts.sortField) all = [...all].sort((a, b) => String(a.fields[opts.sortField!] ?? '').localeCompare(String(b.fields[opts.sortField!] ?? '')) * (opts.sortDesc ? -1 : 1));
    return all.slice(0, max).map((r) => ({ id: r.id, fields: Object.fromEntries(fieldIds.filter((k) => k in r.fields).map((k) => [k, r.fields[k]])), createdTime: r.createdTime }));
  }
  async create(table: string, fields: Record<string, unknown>) { this.creates.push({ table, fields }); const id = rec(900 + this.creates.length); this.add(id, fields); return id; }
  async update(_t: string, id: string, fields: Record<string, unknown>) { this.updates.push({ id, fields }); const r = this.rows.get(id); if (r) { Object.assign(r.fields, fields); r.modified = new Date(); } }
}

/** createAirtableClient with a fetch that counts calls (and answers like Airtable). */
function countingClient() {
  const calls: string[] = [];
  const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(u)}`);
    const body = init?.method === 'POST' ? { records: [{ id: rec(555), fields: {} }] } : { records: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, at: createAirtableClient({ apiKey: 'k', baseId: 'appTEST', baseUrl: 'http://fake', fetchImpl }) };
}

test('the switch: Airtable until moved, then Postgres for that table only', { skip }, async () => {
  const store = new AreaStore(db); setAgentArea(store);
  const { calls, at } = countingClient();
  await at.list(DECISIONS, `{Status}='New'`, [DF.title]);
  assert.equal(calls.length, 1, 'not moved: Airtable');
  await moved(D); store.forget();
  const id = await at.create(DECISIONS, { [DF.title]: 'Pause Acme', [DF.status]: 'New', [DF.agent]: 'Atlas' });
  const got = await at.list(DECISIONS, `{Status}='New'`, [DF.title, DF.agent]);
  assert.deepEqual(got.map((r) => [r.id, r.fields]), [[id, { [DF.title]: 'Pause Acme', [DF.agent]: 'Atlas' }]]);
  assert.equal(calls.length, 1, 'moved: no Airtable call');
  await at.list(ACTIVITY, `TRUE()`, [AF.event]);
  assert.equal(calls.length, 2, 'another table still goes to Airtable');
  // route:false (the move itself, the just-moved net) always reads Airtable.
  const raw = createAirtableClient({ apiKey: 'k', baseId: 'appTEST', baseUrl: 'http://fake', route: false, fetchImpl: (async () => new Response('{"records":[]}')) as any });
  assert.deepEqual(await raw.list(DECISIONS, `TRUE()`, []), []);
  // No store set at all (tests, old behaviour): Airtable.
  setAgentArea(null);
  await at.list(DECISIONS, `TRUE()`, [DF.title]);
  assert.equal(calls.length, 3);
});

test('the store answers like Airtable: get, update merge and clear, sort, limit, byName, remove, notes', { skip }, async () => {
  const s = new AreaStore(db); await moved(A); await moved(D);
  const ids: string[] = [];
  for (const [i, ag] of ['Atlas', 'Echo', 'Atlas', 'Riley'].entries()) ids.push(await s.create(A.id, { [AF.event]: `e${i}`, [AF.agent]: ag, [AF.type]: 'Info', [AF.when]: new Date(NOW.getTime() - (4 - i) * 3_600_000).toISOString() }));
  const desc = await s.list(A.id, `{Agent}='Atlas'`, [AF.event, AF.when], 1, { sortField: AF.when, sortDesc: true });
  assert.deepEqual(desc.map((r) => r.fields[AF.event]), ['e2']);
  const named = await s.list(A.id, `TRUE()`, ['Agent', 'Event'], 10, { byName: true, sortField: AF.when });
  assert.deepEqual(named.map((r) => r.fields), [{ Agent: 'Atlas', Event: 'e0' }, { Agent: 'Echo', Event: 'e1' }, { Agent: 'Atlas', Event: 'e2' }, { Agent: 'Riley', Event: 'e3' }]);
  assert.ok(named.every((r) => typeof r.createdTime === 'string'));
  await assert.rejects(s.list(A.id, `TRUE()`, ['Nope']), /unknown field/);

  const c = await s.create(D.id, { [DF.title]: 'Card', [DF.status]: 'New', [DF.details]: 'long' });
  await s.update(D.id, c, { [DF.status]: 'Approved', [DF.details]: '' });
  const g = await s.get(D.id, c, []);
  assert.deepEqual(g?.fields, { [DF.title]: 'Card', [DF.status]: 'Approved' });
  assert.equal(await s.get(D.id, rec(404), []), null);
  await assert.rejects(s.update(D.id, rec(404), { [DF.status]: 'Done' }), /does not exist/);
  const recent = await s.list(D.id, `AND({Status}='Approved',IS_AFTER(LAST_MODIFIED_TIME(),DATEADD(NOW(),-1,'days')))`, [DF.title]);
  assert.deepEqual(recent.map((r) => r.id), [c]);
  await s.updateMany(D.id, [{ id: c, fields: { [DF.result]: 'ok' } }]);
  assert.equal((await s.get(D.id, c, [DF.result]))?.fields[DF.result], 'ok');
  const note = await s.comment(D.id, c, 'hello');
  assert.match(note, /^com[A-Za-z0-9]{14}$/);
  await s.deleteComment(D.id, c, note);
  await s.remove(D.id, c);
  assert.equal(await s.get(D.id, c, []), null);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM agent_area_gone WHERE rec_id=$1`, [c])).rows[0].n, 1);
});

test('every formula the engine uses gives the same rows in Postgres as the evaluator over all rows', { skip }, async () => {
  const s = new AreaStore(db, { now: () => NOW });
  const statuses = ['New', 'Waiting', 'Approved', 'Rejected', 'Done', 'Failed'];
  const actions = ['None', 'Run Change', 'Approve Purchase', 'Approve Reply', 'Switch Off n8n Workflows'];
  const rows: Row[] = [];
  for (let i = 0; i < 60; i++) {
    const fields: Record<string, unknown> = { [DF.title]: `c${i}`, [DF.status]: statuses[i % 6], [DF.action]: actions[i % 5] };
    if (i % 3 === 0) fields[DF.emailsRecord] = rec(1000 + (i % 7));
    if (i % 4 === 0) fields[DF.actionInput] = `{"campaignId":${i % 5},"list":"k${i % 3}"}`;
    if (i % 2 === 0) fields[DF.decidedAt] = new Date(NOW.getTime() - i * 3_600_000 * 5).toISOString();
    const created = new Date(NOW.getTime() - i * 3_600_000 * 3).toISOString();
    await s.putCopied(D.id, { id: rec(i + 1), fields, createdTime: created }, 'airtable');
  }
  for (const r of (await db.query(`SELECT rec_id, fields, created_time, modified_at FROM agent_area WHERE table_id=$1`, [D.id])).rows) rows.push(row(r.rec_id, r.fields, r.created_time, r.modified_at));
  const formulas = [
    ...(await checkFormulas('decisions')).map((x) => x.formula),
    `AND({Emails Record}='${rec(1003)}',OR({Status}='New',{Status}='Waiting'))`, `{Emails Record}='${rec(1000)}'`,
    `AND({Action}='Switch Off n8n Workflows',FIND('"list":"k1"',{Action Input}))`, `OR(RECORD_ID()='${rec(3)}',RECORD_ID()='${rec(9)}')`,
    `AND(OR({Status}='Approved',{Status}='Rejected'),IS_AFTER(LAST_MODIFIED_TIME(),DATEADD(NOW(),-3,'days')))`,
    `AND({Action Input}!='',FIND('"campaignId":2,',{Action Input}))`, `{Result}=''`, `NOT({Status}='Done')`,
  ];
  for (const f of formulas) {
    const want = rows.filter((r) => matches(parse(f), r, { table: D, now: NOW })).map((r) => r.id).sort();
    const got = (await s.list(D.id, f, [DF.title], 1000)).map((r) => r.id).sort();
    assert.deepEqual(got, want, f);
  }
});

test('move: copies every row, switches, then copies again what Airtable changed during the switch', { skip }, async () => {
  const at = new FakeAt(D);
  for (let i = 1; i <= 5; i++) at.add(rec(i), { [DF.title]: `c${i}`, [DF.status]: 'Waiting', [DF.decidedAt]: i === 1 ? '2026-12-05T00:00:00.000Z' : undefined });
  const store = new AreaStore(db); setAgentArea(store);
  const r = await moveTable(db, at, 'decisions', {
    waitMs: 0,
    // During the wait: the engine's last Airtable write lands (row 2 changed, row 6 added), and the engine has already
    // changed row 3 in Postgres after the switch (Postgres wins for that one).
    sleep: async () => {
      at.add(rec(6), { [DF.title]: 'c6', [DF.status]: 'New' }, new Date().toISOString());
      at.rows.get(rec(2))!.fields[DF.status] = 'Approved'; at.rows.get(rec(2))!.modified = new Date();
      store.forget();
      await new Promise((r) => setTimeout(r, 5)); // a change made after the switch (not in the same millisecond)
      await store.update(D.id, rec(3), { [DF.status]: 'Rejected' });
      at.rows.get(rec(3))!.fields[DF.status] = 'Approved'; at.rows.get(rec(3))!.modified = new Date();
    },
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.copied, 5);
  assert.equal(r.caughtUp, 2);
  assert.equal(r.kept, 1);
  const st = async (id: string) => (await db.query(`SELECT fields->>$3 AS s FROM agent_area WHERE table_id=$1 AND rec_id=$2`, [D.id, id, DF.status])).rows[0]?.s;
  assert.equal(await st(rec(2)), 'Approved');
  assert.equal(await st(rec(3)), 'Rejected');
  assert.equal(await st(rec(6)), 'New');
  // The copied row keeps its record ID and created time; its "last modified" is its Decided At.
  const one = (await db.query(`SELECT created_time, modified_at, origin FROM agent_area WHERE rec_id=$1`, [rec(1)])).rows[0];
  assert.equal(new Date(one.created_time).toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(new Date(one.modified_at).toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(one.origin, 'airtable');
  assert.equal((await moveTable(db, at, 'decisions', { waitMs: 0 })).ok, false, 'already moved');
  assert.equal((await moveTable(db, at, 'nope', { waitMs: 0 })).ok, false);
  // Events and Emails move bridged (they need the Airtable copy's last full read first).
  const ev = await moveTable(db, new FakeAt(AREA_BY_KEY.get('events')!), 'events', { waitMs: 0 });
  assert.equal(ev.ok, false); assert.match(ev.message, /mirror/i);
  const status = await areaStatus(db);
  assert.equal(status.find((x) => x.key === 'decisions')?.state, 'postgres');
  assert.equal(status.find((x) => x.key === 'decisions')?.rows, 6);
  assert.equal(status.find((x) => x.key === 'activity')?.state, 'airtable');
});

test('back: rows changed in Postgres are written to Airtable, new ones get new IDs, the copy is cleared', { skip }, async () => {
  const at = new FakeAt(D);
  at.add(rec(1), { [DF.title]: 'c1', [DF.status]: 'Waiting' });
  at.add(rec(2), { [DF.title]: 'c2', [DF.status]: 'Waiting' });
  const store = new AreaStore(db); setAgentArea(store);
  await moveTable(db, at, 'decisions', { waitMs: 0 });
  store.forget();
  await new Promise((r) => setTimeout(r, 5));
  await store.update(D.id, rec(1), { [DF.status]: 'Approved', [DF.decidedBy]: 'Alex' });
  const made = await store.create(D.id, { [DF.title]: 'new card', [DF.status]: 'New' });
  const r = await moveBack(db, at, 'decisions', { waitMs: 0 });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.updated, 1);
  assert.deepEqual(r.created?.map((c) => c.from), [made]);
  assert.equal(at.rows.get(rec(1))!.fields[DF.status], 'Approved');
  assert.equal(at.creates[0].fields[DF.title], 'new card');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM agent_area WHERE table_id=$1`, [D.id])).rows[0].n, 0);
  store.forget();
  assert.equal(await store.routed(D.id), false);
});

test('rows still written to Airtable after the move are copied in; a row deleted in Postgres is not brought back', { skip }, async () => {
  const movedAt = new Date(Date.now() - 10 * 60_000);
  await db.query(`INSERT INTO agent_area_tables (table_id, state, moved_at) VALUES ($1,'postgres',$2)`, [D.id, movedAt]);
  const ins = (id: string, created: Date) => db.query(`INSERT INTO at_mirror (table_id, rec_id, fields, created_time) VALUES ($1,$2,$3,$4)`, [D.id, id, JSON.stringify({ [DF.title]: `t ${id}`, [DF.status]: 'New' }), created]);
  await ins(rec(1), new Date());                                  // a cloud session still wrote here
  await ins(rec(2), new Date());                                  // … but it was deleted in Postgres
  await ins(rec(3), new Date(movedAt.getTime() - 5 * 3_600_000)); // old: copied at the move, not "late"
  await db.query(`INSERT INTO agent_area_gone (table_id, rec_id) VALUES ($1,$2)`, [D.id, rec(2)]);
  const r = await copyLateRows(db);
  assert.deepEqual(r.map((x) => [x.table, x.rows.map((y) => y.id)]), [['Decisions', [rec(1)]]]);
  assert.deepEqual(await copyLateRows(db), [], 'only once');
  const s = (await areaStatus(db)).find((x) => x.key === 'decisions')!;
  assert.equal(s.late, 1);
});

test('just after a move, a row only Airtable has is fetched once instead of failing', { skip }, async () => {
  await moved(D);
  let pulls = 0;
  const s = new AreaStore(db, { pull: async (_t, id) => { pulls++; return id === rec(5) ? { id, fields: { [DF.title]: 'late', [DF.status]: 'Waiting' }, createdTime: new Date().toISOString() } : null; } });
  await s.update(D.id, rec(5), { [DF.status]: 'Approved' });
  assert.equal((await s.get(D.id, rec(5), [DF.status]))?.fields[DF.status], 'Approved');
  assert.equal(pulls, 1);
  assert.equal(await s.get(D.id, rec(6), []), null);
  // Past the window: no Airtable read.
  await db.query(`UPDATE agent_area_tables SET moved_at = now() - interval '1 hour'`); s.forget();
  await assert.rejects(s.update(D.id, rec(7), { [DF.status]: 'Done' }), /does not exist/);
  assert.equal(pulls, 2);
});

test('agent-area link: cards are made as the agent with Status New; only the maker may change them, never approve', { skip }, async () => {
  const store = new AreaStore(db); setAgentArea(store); await moved(D); await moved(A); await moved(I);
  const at = createAirtableClient({ apiKey: 'k', baseId: 'appTEST', baseUrl: 'http://unused' });
  const call = (agent: string, body: unknown) => applyAreaLink(db, at, agent, body, NOW);
  let r = await call('Riley', { op: 'create', table: 'decisions', fields: { Title: 'Fix the n8n error', Agent: 'Atlas', 'Proposed Fix': 'retry', Action: 'None' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = String(r.body.id);
  r = await call('Riley', { op: 'get', table: 'decisions', id });
  assert.deepEqual([(r.body.record as any).fields.Agent, (r.body.record as any).fields.Status], ['Riley', 'New']);
  assert.equal((await call('Riley', { op: 'create', table: 'decisions', fields: { Title: 'x', Status: 'Approved' } })).status, 400);
  assert.equal((await call('Riley', { op: 'create', table: 'decisions', fields: { Title: 'x', 'Decided By': 'Alex' } })).status, 400);
  assert.equal((await call('Riley', { op: 'update', table: 'decisions', id, fields: { Status: 'Approved' } })).status, 400);
  assert.equal((await call('Sienna', { op: 'update', table: 'decisions', id, fields: { Details: 'mine now' } })).status, 403);
  assert.equal((await call('Riley', { op: 'update', table: 'decisions', id, fields: { Details: 'more' } })).status, 200);
  await store.update(D.id, id, { [DF.status]: 'Approved' });
  assert.equal((await call('Riley', { op: 'update', table: 'decisions', id, fields: { Details: 'late' } })).status, 409);
  r = await call('Riley', { op: 'list', table: 'decisions', formula: `{Agent}='Riley'`, fields: ['Title', 'Status'] });
  assert.deepEqual((r.body.records as any[]).map((x) => x.fields), [{ Title: 'Fix the n8n error', Status: 'Approved' }]);
  // System Issues: Riley adds and changes; the Activity Log: add only, as the agent.
  r = await call('Riley', { op: 'create', table: 'issues', fields: { Title: 'n8n 500', Source: 'n8n', Status: 'New' } });
  assert.equal((await call('Riley', { op: 'update', table: 'issues', id: r.body.id, fields: { Status: 'Applied' } })).status, 200);
  r = await call('Sienna', { op: 'create', table: 'activity', fields: { Event: 'clips posted', Type: 'Info', Agent: 'Atlas' } });
  const line = await store.get(A.id, String(r.body.id), []);
  assert.equal(line?.fields[AF.agent], 'Sienna');
  assert.equal(line?.fields[AF.when], NOW.toISOString());
  assert.equal((await call('Sienna', { op: 'update', table: 'activity', id: r.body.id, fields: { Event: 'x' } })).status, 400);
  assert.equal((await call('Riley', { op: 'list', table: 'events' })).status, 400);
  assert.equal((await call('Riley', { op: 'create', table: 'decisions', fields: { Nope: 1 } })).status, 400);
  // At most 200 calls an hour per agent.
  await db.query(`INSERT INTO agent_area_calls (agent, at) SELECT 'Cole', $1 FROM generate_series(1, ${AREA_LINK.perHour})`, [NOW]);
  assert.equal((await call('Cole', { op: 'list', table: 'decisions' })).status, 429);
});

test('check: the same formulas against Airtable and a throw-away Postgres copy; nothing is kept', { skip }, async () => {
  const at = new FakeAt(D);
  for (let i = 1; i <= 8; i++) {
    const fields = { [DF.title]: `c${i}`, [DF.status]: ['New', 'Waiting', 'Approved', 'Rejected'][i % 4], [DF.action]: i % 2 ? 'Run Change' : 'Approve Purchase', ...(i % 3 ? { [DF.emailsRecord]: rec(50 + i) } : {}) };
    at.add(rec(i), fields);
    await db.query(`INSERT INTO at_mirror (table_id, rec_id, fields, created_time) VALUES ($1,$2,$3,$4)`, [D.id, rec(i), JSON.stringify(fields), '2026-12-01T00:00:00.000Z']);
  }
  const r = await checkTable(db, at, 'decisions', NOW);
  assert.equal(r.ok, true, JSON.stringify(r.lines.filter((l) => l.onlyAirtable.length || l.onlyPostgres.length)));
  assert.equal(r.lines.length, (await checkFormulas('decisions')).length);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM agent_area`)).rows[0].n, 0, 'rolled back');
  // A row Airtable has and the copy does not is reported.
  at.add(rec(99), { [DF.title]: 'only airtable', [DF.status]: 'New' });
  const r2 = await checkTable(db, at, 'decisions', NOW);
  assert.equal(r2.ok, false);
  assert.ok(r2.lines.some((l) => l.onlyAirtable.includes(rec(99))));
  assert.equal(areaTable('Decisions')?.id, D.id);
});
