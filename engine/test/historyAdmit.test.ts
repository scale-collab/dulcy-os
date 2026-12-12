// Airtable step 4 (2026-12-12): the engine's copy of n8n's history writer (DulcyCanonicalHistoryAdmissionV2).
// Digests below were made by n8n's own node code on the same text (checked side by side 2026-12-12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { validateAdmission, admitHistory, compareForm, snapshotDigest, anchorsFormula, EVENTS, type AdmitDeps } from '../src/agents/historyAdmit.js';
import { parse, pushdown } from '../src/agentArea/formula.js';
import { AREA_BY_KEY } from '../src/agentArea/spec.js';
import { AreaStore } from '../src/agentArea/store.js';

const REC = 'recEMAIL000000001';
const ev = (o: Record<string, unknown> = {}) => ({
  version: 1, key: 'history:v1:emailbison:12:900:1001', fingerprint: 'f00d', provider: 'emailbison', workspace: '12', conversation: '900', messageId: '1001',
  direction: 'outbound', sender: 'Alex <alex@client.co>', clock: { iso: '2026-12-11T15:00:00.000Z', display: 'Dec 11, 2026, 3:00 PM UTC', raw: 'x', kind: 'Sent', source: 'sent_at' }, body: 'Thanks Pat', ...o,
});
const env = (o: Record<string, unknown> = {}, e: Record<string, unknown> = {}) => ({ recordId: REC, historyEvent: ev(e), legacyHistory: 'Old **history**', ...o });

test('validate: the envelope checks n8n makes', () => {
  assert.doesNotThrow(() => validateAdmission(env()));
  assert.throws(() => validateAdmission(env({ recordId: 'nope' })), /Invalid history admission envelope/);
  assert.throws(() => validateAdmission(env({}, { body: '  ' })), /Missing complete history message field: body/);
  assert.throws(() => validateAdmission(env({}, { key: 'history:v1:emailbison:12:900:9' })), /identity mismatch/);
  assert.throws(() => validateAdmission(env({}, { direction: 'sideways' })), /identity mismatch/);
  assert.throws(() => validateAdmission(env({}, { clock: { iso: '2026-10-01T00:00:00.000Z' } })), /Unproven canonical message clock/);
  assert.throws(() => validateAdmission(env({ legacyHistory: undefined })), /Missing original history snapshot/);
});

test('digest: the same plain-text form and SHA-256 as n8n', () => {
  assert.equal(snapshotDigest(compareForm('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  const md = 'Hello **there**\n\n> quoted\n> more\n\n1. one\n2. two\n\n- a\n- b\n\n[link](https://x.com) [link](https://x.com)';
  assert.equal(compareForm(md), 'Hello there\n\n│ quoted\n│ more\n\n1. one\n2. two\n\n• a\n• b\n\nlink (https://x.com) link (https://x.com)');
  assert.equal(snapshotDigest(compareForm(md)), '65e040993e6900a6f996e56eb0d2b97e14ed5c798a8a712d30d50b7e9103e32b');
  const odd = 'emoji 😀 and lone \ud800 surrogate, [a@b.com](mailto:a@b.com) <c@d.com> \\_esc\\_ \\*star\\*';
  assert.equal(snapshotDigest(compareForm(odd)), 'a501126f76d9d320d9df5616432b2759a3d83867f258406d5e2257a499e98cb2');
});

test('anchors: n8n\'s search, character for character', () => {
  assert.equal(anchorsFormula('history:v1:a:1:2:3', REC), `OR({Event Key}="history:v1:a:1:2:3",AND(LEFT({Event Key},11)="history:v1:",FIND("\\"recordId\\":\\"${REC}\\"",{Payload JSON}&"")>0))`);
});

/** Fake Reply Agent Events: rows by id; list answers the anchor search and RECORD_ID() reads. */
function events(rows: { id: string; key: string; payload: string }[] = []) {
  const created: Record<string, unknown>[] = [];
  const deps: AdmitDeps = {
    live: true, now: () => new Date('2026-12-11T15:00:05.000Z'),
    at: {
      async list(table: string, formula: string) {
        assert.equal(table, EVENTS);
        const m = /^RECORD_ID\(\)='(rec\w+)'$/.exec(formula);
        const all = [...rows, ...created.map((f, i) => ({ id: `recNEW00000000${String(i).padStart(3, '0')}`, key: String(f['Event Key']), payload: String(f['Payload JSON']) }))];
        if (m) return all.filter((r) => r.id === m[1]).map((r) => ({ id: r.id, fields: { 'Payload JSON': r.payload } }));
        return all.filter((r) => formula.includes(JSON.stringify(r.key)) || (r.key.startsWith('history:v1:') && r.payload.includes(`"recordId":"${REC}"`))).map((r) => ({ id: r.id, fields: { 'Event Key': r.key, 'Payload JSON': r.payload } }));
      },
      async create(table: string, fields: Record<string, unknown>) { assert.equal(table, EVENTS); created.push(fields); return `recNEW00000000${String(created.length - 1).padStart(3, '0')}`; },
    },
  };
  return { deps, created };
}

test('first event of a thread: saved with the old history (the baseline); dry run writes nothing', async () => {
  const dry = events(); dry.deps.live = false;
  const d = await admitHistory(dry.deps, env());
  assert.equal(d.action, 'would_admit'); assert.equal(dry.created.length, 0); assert.equal(d.baseline, true);
  const { deps, created } = events();
  const r = await admitHistory(deps, env());
  assert.equal(r.action, 'admitted'); assert.equal(created.length, 1);
  const p = JSON.parse(String(created[0]['Payload JSON']));
  assert.equal(created[0]['Event Key'], 'history:v1:emailbison:12:900:1001');
  assert.equal(created[0]['Reply ID'], '1001'); assert.equal(created[0]['Occurred At'], '2026-12-11T15:00:00.000Z');
  assert.equal(p.legacyHistory, 'Old **history**'); assert.equal(p.baselineEventKey, p.key); assert.equal(p.recordId, REC);
  assert.equal(p.storageVersion, 2); assert.equal(p.admittedAt, '2026-12-11T15:00:05.000Z'); assert.equal(p.priorHistoryDigest, snapshotDigest(compareForm('Old **history**')));
  assert.deepEqual(Object.keys(p), ['version', 'key', 'fingerprint', 'provider', 'workspace', 'conversation', 'messageId', 'direction', 'sender', 'clock', 'body', 'storageVersion', 'recordId', 'baselineEventKey', 'priorHistoryDigest', 'admittedAt', 'cutoff', 'legacyHistory']);
});

test('later event: no second copy of the old history; the same event again is a replay; different content is refused', async () => {
  const first = JSON.stringify({ ...ev({ key: 'history:v1:emailbison:12:900:1000', messageId: '1000' }), recordId: REC, admittedAt: '2026-12-10T00:00:00.000Z' });
  const { deps, created } = events([{ id: 'recOLD0000000001', key: 'history:v1:emailbison:12:900:1000', payload: first }]);
  const r = await admitHistory(deps, env());
  assert.equal(r.action, 'admitted');
  const p = JSON.parse(String(created[0]['Payload JSON']));
  assert.equal(p.legacyHistory, undefined); assert.equal(p.baselineEventKey, 'history:v1:emailbison:12:900:1000');
  const again = await admitHistory(deps, env());
  assert.equal(again.action, 'replayed'); assert.equal(created.length, 1);
  await assert.rejects(admitHistory(deps, env({}, { body: 'Something else' })), /Conflicting history replay/);
  await assert.rejects(admitHistory(deps, env({}, { clock: { iso: '2026-12-11T15:00:01.000Z', kind: 'Sent', source: 'sent_at' } })), /Conflicting history timestamp/);
});

test('refused: a broken matching event, an oversize event, a receipt that does not match', async () => {
  await assert.rejects(admitHistory(events([{ id: 'recBAD0000000001', key: 'history:v1:emailbison:12:900:1001', payload: '{oops' }]).deps, env()), /incomplete; preserve/);
  const big = events();
  await assert.rejects(admitHistory(big.deps, env({ legacyHistory: 'x'.repeat(95_000) })), /exceeds safe storage size/);
  assert.equal(big.created.length, 0);
  const bad = events(); const create = bad.deps.at.create;
  bad.deps.at.create = async (t, f) => create(t, { ...f, 'Payload JSON': JSON.stringify({ ...JSON.parse(String(f['Payload JSON'])), fingerprint: 'other' }) });
  await assert.rejects(admitHistory(bad.deps, env()), /receipt identity mismatch/);
});

test('pushdown: the anchor search runs in SQL (LEFT and FIND), not row by row', () => {
  const params: unknown[] = [];
  const r = pushdown(parse(anchorsFormula('history:v1:a:1:2:3', REC)), AREA_BY_KEY.get('events')!, new Date(), params);
  const sql = r.where.join(' ');
  assert.match(sql, /left\(coalesce\(\(fields->>'fldlKUsURw7f2bSRQ'\),''\), 11\) = \$\d/);
  assert.match(sql, /strpos\(coalesce\(\(fields->>'fld3rX6aky1cc7vli'\),''\), \$\d\) > 0/);
  assert.equal(r.complete, true);
  assert.ok(params.includes(`"recordId":"${REC}"`));
});

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });

test('store: the anchor search and the contact search give the same rows in Postgres as Airtable would', { skip }, async () => {
  const V = AREA_BY_KEY.get('events')!, E = AREA_BY_KEY.get('emails')!;
  await db.query(`DELETE FROM agent_area WHERE table_id = ANY($1)`, [[V.id, E.id]]);
  const store = new AreaStore(db, { now: () => new Date('2026-12-12T15:00:00.000Z') });
  const put = (t: string, id: string, fields: Record<string, unknown>) => store.putCopied(t, { id, fields }, 'bridge', true);
  await put(V.id, 'recEV000000000001', { fldlKUsURw7f2bSRQ: 'history:v1:emailbison:12:900:1000', fld3rX6aky1cc7vli: `{"recordId":"${REC}"}` });
  await put(V.id, 'recEV000000000002', { fldlKUsURw7f2bSRQ: 'history:v1:emailbison:12:900:1001', fld3rX6aky1cc7vli: '{"recordId":"recOTHER000000001"}' });
  await put(V.id, 'recEV000000000003', { fldlKUsURw7f2bSRQ: 'ra:v1:inbound', fld3rX6aky1cc7vli: `{"recordId":"${REC}"}` });
  await put(V.id, 'recEV000000000004', { fldlKUsURw7f2bSRQ: 'history:v1:emailbison:12:901:5', fld3rX6aky1cc7vli: '{"recordId":"recOTHER000000002"}' });
  const got = await store.list(V.id, anchorsFormula('history:v1:emailbison:12:900:1001', REC), ['Event Key'], 1000, { byName: true });
  assert.deepEqual(got.map((r) => r.id).sort(), ['recEV000000000001', 'recEV000000000002']);
  // Manual Emails Sent's contact search: trimmed lower-case email, lead id as text, parent message id.
  await put(E.id, 'recEM000000000001', { fldCjo0mB0snziNZQ: '12', fldVkWkLFCGP9O1Aw: ' Pat@Prospect.com ' });
  await put(E.id, 'recEM000000000002', { fldCjo0mB0snziNZQ: '12', fldv66oGZQQ9Qscmb: 555 });
  await put(E.id, 'recEM000000000003', { fldCjo0mB0snziNZQ: '12', fldvARFWnr4H2wC8V: '900' });
  await put(E.id, 'recEM000000000004', { fldCjo0mB0snziNZQ: '13', fldVkWkLFCGP9O1Aw: 'pat@prospect.com' });
  await put(E.id, 'recEM000000000005', { fldCjo0mB0snziNZQ: '12', fldVkWkLFCGP9O1Aw: 'patrick@prospect.com' });
  await put(E.id, 'recEM000000000006', { fldCjo0mB0snziNZQ: '12', fldVkWkLFCGP9O1Aw: 'PAT@prospect.com ' });
  const f = `AND({Workspace ID (Bison)}='12',OR(LOWER(TRIM({Leads Email}))='pat@prospect.com',({lead_id}&'')='555',({reply_message_id}&'')='900'))`;
  const rows = await store.list(E.id, f, ['Leads Email'], 1000, { byName: true });
  assert.deepEqual(rows.map((r) => r.id).sort(), ['recEM000000000001', 'recEM000000000002', 'recEM000000000003', 'recEM000000000006']);
  await db.query(`DELETE FROM agent_area WHERE table_id = ANY($1)`, [[V.id, E.id]]);
});
