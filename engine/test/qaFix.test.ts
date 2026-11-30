// Automated QA fixes a few broken rows instead of failing the whole list (2026-11-30, live: Dulcy manufacturers test,
// 1 of 2,104 rows with no Company). A missing Company is looked up (the sheet, then the company's website; never made
// up); a row still broken is set aside to Contacts (Cut), at most max(5, 1% of rows). Anything else fails as before.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { loadConfig, type Config } from '../src/config.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { siteRuntime, companyFromHtml, cleanSiteName, rowDomain, cutLimit, cutReason, planQaFix } from '../src/leadlist/qaFix.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recQaFixList00001';
const CAMP = 'recQaFixCamp00001';
const SHEET = 'sheet-qafix';
let db: pg.Pool; let google: FakeGoogle;

const HEAD = ['Email', 'First Name', 'Last Name', 'Title', 'Company', 'Domain', 'LinkedIn URL', 'Country', 'State', 'Email Type', 'Verification Status', 'Verification Provider', 'Verification Path', 'Original Email'];
const direct = (email: string, first: string, company: string, domain = 'acme.com') => [email, first, 'Lee', 'Owner', company, domain, '', 'US', '', 'Direct', 'Good', 'MillionVerifier', 'MillionVerifier valid', ''];
const generic = (email: string, company: string) => [email, '', '', '', company, 'beta.com', '', '', '', 'Generic', 'Good', 'MillionVerifier', 'MillionVerifier valid', ''];
const BAD = direct('d.mcdaniel@oandmcompany.com', 'Dan', '', 'oandmcompany.com');
const CONTACT_HEAD = ['Email', 'First Name', 'Last Name', 'Name', 'Title', 'Company', 'Domain', 'LinkedIn URL', 'Country', 'State', 'Tier', 'Cut Reasons', 'Signals', 'Seniority', 'Department', 'Batch'];
const project = { id: REC, fields: { 'Name of the Lead List': 'QA fix test', 'Lead List Link': `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, 'Which Campaign?': [CAMP] } };
const campaign = (body = 'Hey {FIRST_NAME},\n\nA quick idea for {COMPANY}.') => ({ id: CAMP, fields: { Name: '[Dulcy] QA fix test', 'Lead List': [REC], 'Campaign Email 1 Subject Version 1': 'Idea for {COMPANY}', 'Campaign Body 1 Version 1': body } });

/** A list of `total` rows (one generic), with `bad` rows put in place of the first direct ones. */
function list(total: number, bad: string[][] = [BAD]) {
  const rows = Array.from({ length: total - 1 - bad.length }, (_, i) => direct(`p${i}@acme.com`, `P${i}`, 'Acme'));
  return { 'Final Direct': [HEAD, ...bad.map((r) => [...r]), ...rows], 'Final Generic': [HEAD, generic('info@beta.com', 'Beta')] };
}
let fetched: string[] = [];
let site: (url: string) => Response = () => new Response('', { status: 404 });

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url, dryRun: false, liveStages: [], ...over };
}
async function settle(id: number) {
  for (let i = 0; i < 10; i++) {
    await runOnce(db, cfg());
    const j = await getJob(db, id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
  }
  throw new Error('did not settle');
}
async function run(body?: string, dryRun = false) {
  const q = await enqueue(db, { kind: 'leadlist.qa', recordId: REC, dryRun, input: { project, campaigns: { records: [campaign(body)] } }, requestId: String(Math.random()), maxAttempts: 3, deadlineMs: 60_000 });
  return { id: q.job.id, ...(await settle(q.job.id)) };
}
const tab = (t: string) => (google.written[SHEET]?.[t] ?? []).filter((r) => r.some((c) => String(c ?? '').trim()));

before(async () => {
  google = await startFakeGoogle();
  siteRuntime.fetch = (async (u: string | URL | Request) => { fetched.push(String(u)); return site(String(u)); }) as typeof fetch;
  if (skip) return; db = createPool(url!); await migrate(db);
});
after(async () => { google.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  google.tabs = {}; google.writes = 0; (google as any).rangeWrites = [];
  google.written = { [SHEET]: { ...list(2104), Contacts: [CONTACT_HEAD, ['d.mcdaniel@oandmcompany.com', 'Dan', 'Lee', 'Dan Lee', 'Owner', '', 'oandmcompany.com', '', 'US', '', 'Tier 1', '', '', '', '', '1']], 'Contacts (Cut)': [CONTACT_HEAD] } };
  fetched = []; site = () => new Response('', { status: 404 });
  if (!skip) {
    await db.query(`DELETE FROM jobs WHERE record_id=$1`, [REC]);
    await db.query(`DELETE FROM lead_contacts WHERE list_id=$1`, [REC]);
    await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, reasons, signals, data, batch) VALUES ($1, 'd.mcdaniel@oandmcompany.com', 'oandmcompany.com', 'Tier 1', '[]', '[]', $2, 1)`,
      [REC, JSON.stringify({ email: 'd.mcdaniel@oandmcompany.com', first_name: 'Dan', last_name: 'Lee', company_name: '', domain: 'oandmcompany.com' })]);
  }
});

test('the company name comes only from real page text, cleaned; never from the domain letters (pure)', () => {
  assert.equal(companyFromHtml('<html><head><meta property="og:site_name" content="O&amp;M Company"><title>Home</title></head></html>'), 'O&M Company');
  assert.equal(companyFromHtml("<title>Home | O&amp;M Company</title>"), 'O&M Company');
  assert.equal(companyFromHtml('<title>Welcome to Acme Pumps - Industrial pumps since 1952</title>'), 'Acme Pumps');
  assert.equal(companyFromHtml('<title>oandmcompany.com</title>'), '', 'a bare domain is not a name');
  assert.equal(companyFromHtml('<title>Home</title>'), '');
  assert.equal(companyFromHtml('<title>404 Not Found</title>'), '');
  assert.equal(companyFromHtml('<title>This domain is for sale</title>'), '');
  assert.equal(companyFromHtml('<p>O and M Company</p>'), '', 'no title, no og:site_name: nothing');
  assert.equal(cleanSiteName('N/A'), '');
  assert.equal(rowDomain({ domain: 'https://www.OandMcompany.com/about', email: 'x@y.com' }), 'oandmcompany.com');
  assert.equal(rowDomain({ domain: '', email: 'bob@gmail.com' }), '', 'never a personal mailbox domain');
  assert.equal(rowDomain({ email: 'bob@acme.io' }), 'acme.io');
  assert.equal(cutLimit(2104, 1), 21); assert.equal(cutLimit(100, 1), 5);
  assert.equal(cutReason(['Invalid required value: Company'], true), 'QA: missing Company, not found on the website');
  assert.equal(cutReason(['Invalid required value: First Name', 'Invalid Email format'], false), 'QA: missing First Name, invalid email');
  assert.equal(planQaFix({ structuralPass: false, deliveryPass: true, duplicateCount: 1, configurationIssues: [] }).ok, false);
});

test('1 row of 2,104 with no Company, found on its website: filled (Final + Contacts + saved contact), QA passes, nothing cut', { skip }, async () => {
  site = (u) => (u === 'https://oandmcompany.com/' ? new Response('<html><head><title>Home | O&amp;M Company</title></head></html>', { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('', { status: 404 }));
  const j = await run();
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.qa.passed, true, r.summary);
  assert.equal(r.qa.rows, 2104);
  assert.deepEqual(fetched, ['https://oandmcompany.com/']);
  assert.equal(r.message.split(' QA Review:')[0], 'QA passed after filling 1 missing company name from its website (oandmcompany.com → O&M Company). 2,104 rows.');
  assert.equal(r.airtableFields.fldUB4WsLi5kq6rUy, 'Passed'); assert.equal(r.airtableFields.fld8nrebRFL0O8kgj, 'Ready');
  assert.equal(tab('Final Direct').find((x) => x[0] === 'd.mcdaniel@oandmcompany.com')?.[4], 'O&M Company');
  assert.equal(tab('Contacts')[1][5], 'O&M Company');
  assert.equal(tab('Contacts (Cut)').length, 1, 'nothing set aside');
  const saved = (await db.query(`SELECT data->>'company_name' AS c, qa_cut FROM lead_contacts WHERE list_id=$1`, [REC])).rows[0];
  assert.deepEqual([saved.c, saved.qa_cut], ['O&M Company', null]);
  assert.ok(tab('QA Review').some((x) => x[0] === 'Engine fixes'));
});

test('the same domain named elsewhere in the sheet: that name is used, no website call', { skip }, async () => {
  google.written[SHEET]['Final Direct'].push(direct('kim@oandmcompany.com', 'Kim', 'O and M Co.', 'oandmcompany.com'));
  const j = await run();
  assert.equal(j.job.result.qa.passed, true, j.job.result.summary);
  assert.deepEqual(fetched, []);
  assert.match(j.job.result.message, /^QA passed after filling 1 missing company name from the list's own data \(oandmcompany\.com → O and M Co\.\)/);
});

test('no name found: the row is set aside to Contacts (Cut), QA passes with 2,103 rows; a retry writes nothing twice', { skip }, async () => {
  const j = await run();
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.qa.passed, true, r.summary);
  assert.equal(r.qa.rows, 2103);
  assert.equal(r.message.split(' QA Review:')[0], 'QA passed after setting aside 1 row (missing Company, not found on the website) → Contacts (Cut). 2,103 rows.');
  assert.equal(r.airtableFields.fldUB4WsLi5kq6rUy, 'Passed'); assert.equal(r.airtableFields.fld8nrebRFL0O8kgj, 'Ready');
  assert.equal(tab('Final Direct').length, 2103, 'header + 2,102 direct rows');
  assert.ok(!tab('Final Direct').some((x) => x[0] === 'd.mcdaniel@oandmcompany.com'));
  const cut = tab('Contacts (Cut)');
  assert.equal(cut.length, 2);
  assert.deepEqual([cut[1][0], cut[1][5], cut[1][6], cut[1][10], cut[1][11], cut[1][15]], ['d.mcdaniel@oandmcompany.com', '', 'oandmcompany.com', 'Tier 1', 'QA: missing Company, not found on the website', '1']);
  assert.equal(tab('Final Generic').length, 2, 'rows that passed are untouched');
  assert.equal((await db.query(`SELECT qa_cut FROM lead_contacts WHERE list_id=$1`, [REC])).rows[0].qa_cut, 'QA: missing Company, not found on the website');
  // A retry from the write step on: the rows are already moved, nothing is written twice.
  await db.query(`DELETE FROM steps WHERE job_id=$1 AND step_key IN ('qa-fix-write','analyze-after-fix','write-review','airtable-fields')`, [j.id]);
  await db.query(`UPDATE jobs SET status='queued', attempts=0, run_after=now() WHERE id=$1`, [j.id]);
  const again = await settle(j.id);
  assert.equal(again.job.result.qa.passed, true);
  assert.equal(tab('Contacts (Cut)').length, 2, 'still one set-aside row');
  assert.equal(tab('Final Direct').length, 2103);
});

test('over the limit (6 rows missing First Name in 100; limit max(5, 1%) = 5): QA fails as today, nothing changed', { skip }, async () => {
  const bad = Array.from({ length: 6 }, (_, i) => direct(`nofirst${i}@acme.com`, '', 'Acme'));
  google.written[SHEET] = { ...list(100, bad), 'Contacts (Cut)': [CONTACT_HEAD] };
  const j = await run();
  const r = j.job.result;
  assert.equal(r.qa.passed, false);
  assert.equal(r.airtableFields.fldUB4WsLi5kq6rUy, 'Failed'); assert.equal(r.airtableFields.fld8nrebRFL0O8kgj, 'QA');
  assert.match(r.message, /Not fixed by the engine: 6 rows would have to be set aside, more than the 5 allowed/);
  assert.equal(tab('Final Direct').length, 100); assert.equal(tab('Contacts (Cut)').length, 1);
});

test('5 rows missing First Name in 100 (at the limit): set aside, QA passes', { skip }, async () => {
  const bad = Array.from({ length: 5 }, (_, i) => direct(`nofirst${i}@acme.com`, '', 'Acme'));
  google.written[SHEET] = { ...list(100, bad), 'Contacts (Cut)': [CONTACT_HEAD] };
  const j = await run();
  assert.equal(j.job.result.qa.passed, true, j.job.result.summary);
  assert.match(j.job.result.message, /^QA passed after setting aside 5 rows \(missing First Name\) → Contacts \(Cut\)\. 95 rows\./);
  assert.equal(tab('Contacts (Cut)').length, 6);
});

test('a duplicate email next to the bad row: QA fails as today, no lookup, nothing changed', { skip }, async () => {
  google.written[SHEET]['Final Direct'].push(direct('p1@acme.com', 'P1', 'Acme'));
  const j = await run();
  assert.equal(j.job.result.qa.passed, false);
  assert.equal(j.job.result.qa.duplicates, 1);
  assert.equal(j.job.result.airtableFields.fldUB4WsLi5kq6rUy, 'Failed');
  assert.deepEqual(fetched, []);
  assert.ok(tab('Final Direct').some((x) => x[0] === 'd.mcdaniel@oandmcompany.com'));
  assert.equal(tab('Contacts (Cut)').length, 1);
});

test('a configuration issue next to the bad row: QA fails as today, nothing changed', { skip }, async () => {
  const j = await run('Hey {{FIRST_NAME}},\n\nA quick idea for {COMPANY}.');
  assert.equal(j.job.result.qa.passed, false);
  assert.ok(j.job.result.qa.configurationIssues.length > 0);
  assert.deepEqual(fetched, []);
  assert.equal(tab('Final Direct').length, 2104); assert.equal(tab('Contacts (Cut)').length, 1);
});

test('dry run: says what it would fix, writes nothing', { skip }, async () => {
  const j = await run(undefined, true);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.dryRun, true);
  assert.equal(j.job.result.message, 'dry run: QA would pass after setting aside 1 row (missing Company, not found on the website) → Contacts (Cut). 2,103 rows. Nothing written.');
  assert.equal(google.writes, 0);
  assert.equal(tab('Final Direct').length, 2104); assert.equal(tab('Contacts (Cut)').length, 1);
  assert.equal((await db.query(`SELECT qa_cut FROM lead_contacts WHERE list_id=$1`, [REC])).rows[0].qa_cut, null);
});
