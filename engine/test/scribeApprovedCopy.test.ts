// 2026-12-06 (Alex): "match the Private-Pay Medical structure" failed because Scribe could not see that copy.
// Scribe now reads the same client's other campaigns whose copy was approved (never another client's).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { approvedClientCopy } from '../src/agents/scribe.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

const copy = (subject: string) => JSON.stringify({ email1: [{ angle: 'A (tests offer)', subject, body: 'Hey {FIRST_NAME},\n\nBody.' }], followups: [{ step: 2, thread_reply: true, subject: '', purpose: 'how it works', body: 'How it works:' }], custom_variables: [] });

test('approvedClientCopy: same client, approved copy only, not the plan itself', { skip }, async () => {
  const tag = `sac-${Date.now()}`; const ws = `recWS${String(Date.now()).slice(-12)}`;
  const ins = (key: string, wsRec: string, state: string, subject: string | null, name: string) => db.query(
    `INSERT INTO campaign_plans (trigger_key, ws_rec, state, copy, plan) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [`${tag}-${key}`, wsRec, state, subject ? copy(subject) : null, JSON.stringify({ campaign_name: name })]).then((r) => r.rows[0].id as number);
  const self = await ins('self', ws, 'approval2_wait', 'self copy', 'Vocational');
  await ins('med', ws, 'client_review', 'our consults', 'Private-Pay Medical');
  await ins('draft', ws, 'approval2', 'unapproved draft', 'Hair');
  await ins('other', 'recWSOTHERCLIENT0', 'live', 'other client copy', 'Other client');
  const out = await approvedClientCopy(db, ws, self);
  assert.match(out, /## Private-Pay Medical/);
  assert.match(out, /Subject: our consults/);
  assert.doesNotMatch(out, /unapproved draft/, 'a draft still waiting for ✅ is not approved copy');
  assert.doesNotMatch(out, /other client copy/, 'never another client');
  assert.doesNotMatch(out, /self copy/, 'not the plan being rewritten');
  assert.equal(await approvedClientCopy(db, '', self), '');
});
