// Restart Contacts (leadlist.restartcontacts, HQ task #372): only the contact rows are backed up and
// cleared; companies, deep reviews and the company approval stay; only the contact sheet tabs are emptied.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { loadConfig, type Config } from '../src/config.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { CONTACT_COLUMNS } from '../src/leadlist/contactStore.js';
import { RESTART_FIELDS } from '../src/stages/listControl.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recRestartCts0001';
const SHEET = 'sheet-restart-contacts';
let db: pg.Pool;
let google: FakeGoogle;

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url,
    dryRun: true, liveStages: ['leadlist.restartcontacts'], ...over,
  };
}
const run = async (input: Record<string, unknown> = {}, dryRun = false, rec = REC) => {
  const q = await enqueue(db, { kind: 'leadlist.restartcontacts', recordId: rec, dryRun, input, maxAttempts: 3, deadlineMs: 120_000 });
  for (let i = 0; i < 20; i++) {
    await runOnce(db, cfg());
    const j = await getJob(db, q.job.id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await db.query(`UPDATE jobs SET run_after = now() WHERE id = $1 AND status = 'queued'`, [q.job.id]);
  }
  throw new Error('job did not settle');
};
const count = async (table: string, listId: string) => Number((await db.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE list_id=$1`, [listId])).rows[0].n);

async function seed() {
  for (const d of ['a.com', 'b.com']) {
    await db.query(`INSERT INTO lead_companies (list_id, domain, tier, data, batch) VALUES ($1,$2,'Tier 1','{}',1)`, [REC, d]);
    await db.query(`INSERT INTO lead_contact_domains (list_id, domain, batch, found) VALUES ($1,$2,1,1)`, [REC, d]);
  }
  await db.query(`INSERT INTO lead_deep_reviews (list_id, domain, verdict, row) VALUES ($1,'a.com','Pass','{}')`, [REC]);
  await db.query(`INSERT INTO lead_list_profiles (list_id, profile, inputs_hash) VALUES ($1,'{}','h')`, [REC]);
  await db.query(`INSERT INTO lead_contact_profiles (list_id, profile) VALUES ($1,'{}')`, [REC]);
  for (const [e, d] of [['x@a.com', 'a.com'], ['y@a.com', 'a.com'], ['z@b.com', 'b.com']]) {
    await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ($1,$2,$3,'Tier 1','{}',1)`, [REC, e, d]);
  }
  await db.query(`INSERT INTO lead_contact_reviews (list_id, email, tier, row) VALUES ($1,'x@a.com','Tier 1','{}')`, [REC]);
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab, mirrored_batches) VALUES ($1,'companies',$2,'Engine Companies','{1}'), ($1,'contacts',$2,'Contacts','{1}')`, [REC, SHEET]);
  google.written[SHEET] = {
    'Engine Companies': [['Domain'], ['a.com'], ['b.com']],
    Contacts: [CONTACT_COLUMNS, ['x@a.com'], ['y@a.com'], ['z@b.com']],
    'Final Direct': [['Email'], ['x@a.com']],
  };
}

before(async () => {
  google = await startFakeGoogle();
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { google.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  google.written = {}; google.grid = {}; google.writes = 0;
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, lead_companies, lead_contacts, lead_contact_domains, lead_contact_reviews, lead_contact_profiles, lead_deep_reviews, lead_list_sheets, lead_list_profiles RESTART IDENTITY CASCADE');
});

test('restart contacts: backs up and clears only the contacts; companies, deep reviews and the company approval stay', { skip }, async () => {
  await seed();
  const r = await run();
  assert.equal(r.job.status, 'succeeded', r.job.error);
  const backup = `${REC}~backup~${r.job.id}`;
  assert.equal(r.job.result.backupId, backup);

  assert.equal(await count('lead_contacts', REC), 0, 'contacts cleared');
  assert.equal(await count('lead_contact_domains', REC), 0, 'searched domains cleared: Find Contacts searches every company again');
  assert.equal(await count('lead_contact_reviews', REC), 0);
  assert.equal(await count('lead_contact_profiles', REC), 0);
  assert.equal(await count('lead_companies', REC), 2, 'companies kept');
  assert.equal(await count('lead_deep_reviews', REC), 1, 'company deep reviews kept');
  assert.equal(await count('lead_list_profiles', REC), 1, 'list profile kept');

  assert.equal(await count('lead_contacts', backup), 3, 'every contact in the backup');
  assert.equal(await count('lead_contact_domains', backup), 2);
  assert.equal(await count('lead_contact_reviews', backup), 1);
  assert.equal(await count('lead_contact_profiles', backup), 1);
  assert.equal(await count('lead_companies', backup), 0, 'companies are not copied');

  const sheets = (await db.query(`SELECT kind, mirrored_batches FROM lead_list_sheets WHERE list_id=$1 ORDER BY kind`, [REC])).rows;
  assert.deepEqual(sheets.map((s) => [s.kind, s.mirrored_batches]), [['companies', [1]], ['contacts', []]]);
  const w = google.written[SHEET];
  assert.deepEqual(w['Engine Companies'], [['Domain'], ['a.com'], ['b.com']], 'companies tab untouched');
  assert.deepEqual(w.Contacts, [CONTACT_COLUMNS], 'contacts tab: header only');
  assert.deepEqual(w['Final Direct'], [], 'final tab emptied');
  assert.ok(!r.job.result.sheetTabsCleared.includes('Engine Companies'));

  const f = r.job.result.airtableFields;
  assert.equal(f.fld8nrebRFL0O8kgj, 'Source Imported');
  assert.equal(f.fldVz983EKKiPSzjc, false, 'contact sample approval reset');
  assert.equal(f.fldUB4WsLi5kq6rUy, 'Not Checked', 'QA reset');
  assert.equal(f.fldQZJCpTofahmTkl, null, 'final direct count reset');
  assert.equal(f.fld4B7jLPdcgzdkgF, null, 'MillionVerifier job id reset');
  for (const k of ['fldqGx4RU4zDYxitK', 'fldAWCY4Tl9jpQtYc', 'fldRLtvugIxH9qun1', 'fldiedxTwtn6TikJi', 'fld0KlQqxFEG6wgfU', 'fldaUFUWOLtKIovQE']) assert.ok(!(k in f), `company field ${k} left alone`);
  for (const k of Object.keys(f)) assert.ok(k in RESTART_FIELDS, `${k} is one of the full restart's fields`);
});

test('restart contacts: refused when the list has no companies; dry run changes nothing', { skip }, async () => {
  const none = await run();
  assert.equal(none.job.status, 'failed');
  assert.match(String(none.job.error), /no companies/);

  await seed();
  const d = await run({}, true);
  assert.equal(d.job.status, 'succeeded', d.job.error);
  assert.equal(d.job.result.dryRun, true);
  assert.equal(await count('lead_contacts', REC), 3);
  assert.equal(await count('lead_companies', REC), 2);
  assert.equal(google.written[SHEET].Contacts.length, 4, 'sheet untouched');
});
