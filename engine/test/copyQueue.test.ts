// 2026-11-30: one plan's Scribe job in needs review held up every plan after it (planWork took the lowest queued plan
// and its requestId was a duplicate forever). A blocked plan is now skipped; planStateAfter maps a list step to its state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig } from '../src/config.js';
import { planWork } from '../src/instant/afterJob.js';
import { planStateAfter } from '../src/agents/campaignPlan.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
let db: Db;
before(async () => { if (!skip) { db = createPool(url!); await migrate(db); } });
after(async () => { if (!skip) await db.end(); });

test('planStateAfter: the plan state that waits for each list step (pure)', () => {
  assert.equal(planStateAfter('leadlist.verify'), 'verify');
  assert.equal(planStateAfter('leadlist.qa'), 'qa');
  assert.equal(planStateAfter('leadlist.contacts'), 'contacts');
  assert.equal(planStateAfter('scribe.copy'), undefined);
});

test('a plan whose copy job needs review does not block the next plan\'s copy', { skip }, async () => {
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url!, ATLAS_CAMPAIGNS: 'on' } as NodeJS.ProcessEnv), atlasCampaignsOn: true };
  const tag = `cq-${Date.now()}`;
  await db.query(`UPDATE campaign_plans SET copy_state='ready' WHERE copy_state='queued'`); // only this test's plans queue
  const a = (await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, state, copy_state, copy_round) VALUES ($1,'recWSAAAAAAAAAAAA','verify','queued',1) RETURNING id`, [`${tag}-a`])).rows[0].id;
  const b = (await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, state, copy_state, copy_round) VALUES ($1,'recWSAAAAAAAAAAAA','verify','queued',1) RETURNING id`, [`${tag}-b`])).rows[0].id;
  await db.query(`INSERT INTO jobs (kind, record_id, input, request_id, dry_run, status) VALUES ('scribe.copy',$1,'{}',$2,false,'needs_review')`, [`scribe-copy-${a}`, `scribe-copy:${a}:1`]);
  await planWork(db, cfg);
  const queued = (await db.query(`SELECT record_id FROM jobs WHERE kind='scribe.copy' AND status='queued' AND record_id IN ($1,$2)`, [`scribe-copy-${a}`, `scribe-copy-${b}`])).rows.map((r) => r.record_id);
  assert.deepEqual(queued, [`scribe-copy-${b}`], 'plan B gets its copy job; plan A (needs review) is skipped');
  await db.query(`DELETE FROM jobs WHERE record_id IN ($1,$2)`, [`scribe-copy-${a}`, `scribe-copy-${b}`]);
  await db.query(`DELETE FROM campaign_plans WHERE id IN ($1,$2)`, [a, b]);
});

// 2026-12-02: plans 19-24 sat at 'planning' after their planning jobs ended, and plan 25 (XLR8) never got a turn, even
// after campaign-plan-retry 25. An ended planning job now sets its plan aside as stuck (with why) and the next plan runs.
test('a plan whose planning job already ended is set aside as stuck; the next plan is planned', { skip }, async () => {
  const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url!, ATLAS_CAMPAIGNS: 'on' } as NodeJS.ProcessEnv), atlasCampaignsOn: true };
  const tag = `pq-${Date.now()}`;
  await db.query(`UPDATE campaign_plans SET state='rejected' WHERE state='planning'`); // only this test's plans plan
  const a = (await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, state, plan_round) VALUES ($1,'recWSAAAAAAAAAAAA','planning',1) RETURNING id`, [`${tag}-a`])).rows[0].id;
  const b = (await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, state, plan_round) VALUES ($1,'recWSAAAAAAAAAAAA','planning',2) RETURNING id`, [`${tag}-b`])).rows[0].id;
  await db.query(`INSERT INTO jobs (kind, record_id, input, request_id, dry_run, status, error) VALUES ('atlas.plan',$1,'{}',$2,false,'failed','cut off by a deploy')`, [`atlas-plan-${a}`, `atlas-plan:${a}:1`]);
  // plan B's round 1 job ended earlier; it was retried into round 2, so that old job must not set it aside
  await db.query(`INSERT INTO jobs (kind, record_id, input, request_id, dry_run, status) VALUES ('atlas.plan',$1,'{}',$2,false,'failed')`, [`atlas-plan-${b}`, `atlas-plan:${b}:1`]);
  await planWork(db, cfg);
  const pa = (await db.query(`SELECT state, plan_error FROM campaign_plans WHERE id=$1`, [a])).rows[0];
  assert.equal(pa.state, 'stuck');
  assert.match(pa.plan_error, /ended failed: cut off by a deploy/);
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE id=$1`, [b])).rows[0].state, 'planning');
  const queued = (await db.query(`SELECT request_id FROM jobs WHERE kind='atlas.plan' AND status='queued' AND record_id IN ($1,$2)`, [`atlas-plan-${a}`, `atlas-plan-${b}`])).rows.map((r) => r.request_id);
  assert.deepEqual(queued, [`atlas-plan:${b}:2`], 'plan B gets its planning job; plan A is set aside');
  await db.query(`DELETE FROM jobs WHERE record_id IN ($1,$2)`, [`atlas-plan-${a}`, `atlas-plan-${b}`]);
  await db.query(`DELETE FROM campaign_plans WHERE id IN ($1,$2)`, [a, b]);
});
