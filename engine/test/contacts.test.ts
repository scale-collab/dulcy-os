// Contacts: Tier 1/2 companies only (Tier 1 first), one AI call per list for the contact
// profile, fit in code, Contacts tab in Verify's columns, re-runs only search new companies.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { loadConfig, type Config } from '../src/config.js';
import { checkContactFit, cleanContactProfile, codeContactProfile, toContacts, type Contact } from '../src/leadlist/contacts.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { startFakeOpenAI, type FakeOpenAI } from './fakes/openai.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recContactsTest01';
let db: pg.Pool; let google: FakeGoogle; let ai: FakeOpenAI; let server: http.Server;
const disco = { url: '', calls: 0, lastBody: {} as any, people: {} as Record<string, any[]> };
const runApi = { starts: 0, keys: [] as string[], lastBody: {} as any, polls: 0, pendingPolls: 1, status: 'completed', pages: [] as string[] };
const cg = { submits: 0, lastBody: {} as any, polls: 0, pendingPolls: 1, fail: false, results: {} as Record<string, any[]> };

const person = (first: string, title: string, domain: string, extra: Record<string, unknown> = {}) => ({ persona_id: Math.floor(Math.random() * 1e9), first_name: first, last_name: 'Lee', title, email: `${first.toLowerCase()}@${domain}`, person_country: 'US', department: 'Operations', ...extra });
const C = (over: Partial<Contact>): Contact => ({ domain: 'a.com', name: '', first_name: 'A', last_name: 'B', title: '', seniority: '', department: '', email: 'a@a.com', linkedin_url: '', person_country: 'US', person_state: '', company_name: '', ...over });

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), discoLikeApiKey: 'k', discoLikeBaseUrl: disco.url, googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url, dryRun: true, liveStages: ['leadlist.contacts'],
    // The old contact paths are retired for real lists (Alex, 2026-11-24); their tests keep the code covered.
    legacyContactsEnd: '2099-01-01T00:00:00Z', ...over };
}
const run = async (input: Record<string, unknown>, c = cfg()) => {
  const q = await enqueue(db, { kind: 'leadlist.contacts', recordId: REC, dryRun: false, input, maxAttempts: 3, deadlineMs: 120_000 });
  for (let i = 0; i < 40; i++) {
    await runOnce(db, c);
    const j = await getJob(db, q.job.id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await db.query(`UPDATE jobs SET run_after = now() WHERE id = $1 AND status = 'queued'`, [q.job.id]);
  }
  throw new Error('job did not settle');
};
const PERSONA = 'Find owners, founders and operations leaders. Exclude sales associates, customer service, HR and finance.';

test('contacts parse, and the code profile reads the persona\'s own "Exclude" list', () => {
  const rows = toContacts({ results: { 'acme.com': { company: { name: 'Acme' }, contacts: [{ persona_id: 1, first_name: 'Ann', last_name: 'Lee', title: 'Owner', email: 'Ann@Acme.com', person_country: 'US' }] } } });
  assert.equal(rows[0].email, 'ann@acme.com'); assert.equal(rows[0].company_name, 'Acme');
  const p = codeContactProfile(PERSONA);
  assert.ok(p.excludeTitleWords.includes('sales associates') && p.excludeTitleWords.includes('customer service'));
});

test('contact fit: no email, excluded country (person, not company) and excluded titles are cut; owners are Tier 1; unclear is Tier 2', () => {
  const p = cleanContactProfile({ targetTitleWords: ['owner', 'operations manager'], excludeTitleWords: ['sales associate', 'manager', 'intern'] }, {});
  assert.deepEqual(p.excludeTitleWords, ['sales associate', 'manager', 'intern']);
  assert.equal(checkContactFit(C({ email: '' }), p).tier, 'Cut');
  assert.equal(checkContactFit(C({ title: 'Owner', person_country: 'IN' }), p).tier, 'Cut');
  assert.equal(checkContactFit(C({ title: 'Owner', person_country: 'Nigeria' }), p).tier, 'Cut');
  assert.equal(checkContactFit(C({ title: 'Senior Sales Associate' }), p).tier, 'Cut');
  assert.equal(checkContactFit(C({ title: 'Operations Manager' }), p).tier, 'Tier 1', 'a target title is never cut by a broader excluded word');
  assert.equal(checkContactFit(C({ title: 'Owner & CEO' }), p).tier, 'Tier 1');
  assert.equal(checkContactFit(C({ title: 'Brand Lead' }), p).tier, 'Tier 2');
  assert.equal(checkContactFit(C({ title: 'Internal Auditor' }), p).tier, 'Tier 2', 'whole words only: "internal" is not "intern"');
});

before(async () => {
  google = await startFakeGoogle(); ai = await startFakeOpenAI();
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/contacts/discover' && req.method === 'POST') {
      disco.calls++; disco.lastBody = JSON.parse(Buffer.concat(chunks).toString());
      const results: Record<string, any> = {};
      for (const d of disco.lastBody.domain) if (disco.people[d]) results[d] = { company: { name: d }, contacts: disco.people[d].slice(0, disco.lastBody.results_by_company) };
      return res.end(JSON.stringify({ results }));
    }
    if (req.url === '/v1/contacts/discover/generate' && req.method === 'POST') {
      cg.submits++; cg.lastBody = JSON.parse(Buffer.concat(chunks).toString());
      return res.end(JSON.stringify({ task_id: `task-${cg.submits}` }));
    }
    if (req.url === '/v1/contacts/run' && req.method === 'POST') {
      runApi.lastBody = JSON.parse(Buffer.concat(chunks).toString());
      // Same create_key = the same run (DiscoLike's idempotency).
      if (!runApi.keys.includes(runApi.lastBody.create_key)) { runApi.keys.push(runApi.lastBody.create_key); runApi.starts++; }
      res.statusCode = 202;
      return res.end(JSON.stringify({ id: `run-${runApi.keys.indexOf(runApi.lastBody.create_key) + 1}`, status: 'running', kind: 'contacts', generation: 1 }));
    }
    if (req.url?.startsWith('/v1/contacts/run/') && req.method === 'GET') {
      const u = new URL(req.url, 'http://x');
      const off = Number(u.searchParams.get('rows_offset') ?? 0), lim = Number(u.searchParams.get('rows_limit') ?? 10);
      const domains: string[] = runApi.lastBody.companies.domains;
      const companies = domains.map((d) => ({ domain: d, status: 'validated', company: { name: d.toUpperCase() }, contacts: (disco.people[d] ?? []).slice(0, runApi.lastBody.per_company).map((p, i) => ({ row_key: `${d}-${i}`, domain: d, name: `${p.first_name} ${p.last_name}`, title: p.title, email: p.email, persona_id: p.persona_id, email_status: i ? 'Validated (catch-all resolved)' : 'Validated' })) }));
      if (lim > 1) runApi.pages.push(`${off}:${lim}`); else runApi.polls++;
      const st = lim === 1 && runApi.polls <= runApi.pendingPolls ? 'running' : runApi.status;
      return res.end(JSON.stringify({ id: 'run-1', status: st, created_at: new Date().toISOString(), companies_total: companies.length, contacts_total: companies.reduce((n, c) => n + c.contacts.length, 0), companies: companies.slice(off, off + lim), summary: st === 'completed' ? { companies_delivered: 3, validated_contacts: 6, spent_usd: '0.06' } : null }));
    }
    if (req.url?.startsWith('/v1/discogen/status/')) {
      cg.polls++;
      if (cg.fail) return res.end(JSON.stringify({ status: 'failed', error: 'provider down' }));
      if (cg.polls <= cg.pendingPolls) return res.end(JSON.stringify({ status: 'running' }));
      const results: Record<string, any> = {};
      for (const d of cg.lastBody.domains) if (cg.results[d]) results[d] = cg.results[d];
      return res.end(JSON.stringify({ status: 'completed', results }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  disco.url = `http://127.0.0.1:${(server.address() as any).port}`;
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { google.close(); ai.close(); server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  disco.calls = 0; disco.people = {
    't1.com': [person('Ann', 'Owner', 't1.com'), person('Bo', 'Sales Associate', 't1.com'), person('Cy', 'Brand Lead', 't1.com')],
    't2.com': [person('Di', 'Operations Director', 't2.com'), person('Ed', 'Owner', 't2.com', { person_country: 'PK' })],
    't3.com': [person('Fay', 'Founder', 't3.com')],
    'cut.com': [person('Gus', 'Owner', 'cut.com')],
  };
  Object.assign(runApi, { starts: 0, keys: [], lastBody: {}, polls: 0, pendingPolls: 1, status: 'completed', pages: [] });
  Object.assign(cg, { submits: 0, lastBody: {}, polls: 0, pendingPolls: 1, fail: false, results: {
    't1.com': [{ name: 'Ann Lee', title: 'Owner', email: 'ann.other@t1.com' }, { name: 'Hal Moss', title: 'Managing Director', email: 'hal@t1.com', email_status: 'found', linkedin_url: 'https://www.linkedin.com/in/halmoss/' }, { name: 'No Mail', title: 'Founder', email: 'x@t1.com', email_status: 'not_found' }],
    't2.com': [{ name: 'Ida Ray', title: 'Founder', email: 'ida@t2.com' }],
    'other.com': [{ name: 'Not Asked', title: 'Owner', email: 'n@other.com' }],
  } });
  google.written = {}; google.grid = {}; ai.calls = 0; ai.status = 200;
  ai.answer = { summary: 'Owners and operations leaders.', targetTitleWords: ['owner', 'founder', 'operations director'], excludeTitleWords: ['sales associate'] };
  if (skip) return;
  await db.query('TRUNCATE jobs, steps, receipts, events, lead_companies, lead_list_sheets, lead_list_profiles, lead_contacts, lead_contact_domains, lead_contact_profiles RESTART IDENTITY CASCADE');
  for (const [d, tier, batch] of [['t2.com', 'Tier 2', 0], ['t1.com', 'Tier 1', 0], ['cut.com', 'Cut', 0], ['t3.com', 'Tier 2', 1]] as const) {
    await db.query(`INSERT INTO lead_companies (list_id, domain, tier, data, batch) VALUES ($1,$2,$3,'{}',$4)`, [REC, d, tier, batch]);
  }
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab) VALUES ($1,'companies','sheet-c','Engine Companies')`, [REC]);
});

test('contacts: Tier 1 companies first, Cut never searched, country exclusion sent, one AI call, Contacts tab in Verify columns', { skip }, async () => {
  const c = cfg({ openAiApiKey: 'sk', openAiBaseUrl: ai.url });
  const j = await run({ contactFilters: { results_by_company: 5 }, personaDna: PERSONA, companies: 2 }, c);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.deepEqual(disco.lastBody.domain, ['t1.com', 't2.com'], 'Tier 1 first, then Tier 2; Cut never');
  assert.ok(disco.lastBody.negate_person_country.includes('IN') && disco.lastBody.has_email === true);
  assert.equal(disco.lastBody.icp_text, undefined, 'the persona is applied by the engine, not sent as a DiscoLike filter (default)');
  assert.equal(ai.calls, 1);
  const r = j.job.result.contacts;
  // t1: Ann Owner = Tier 1, Bo Sales Associate = Cut, Cy Brand Lead = Tier 2; t2: Di Operations Director = Tier 1, Ed in Pakistan = Cut.
  assert.deepEqual([r.tier1, r.tier2, r.cut], [2, 1, 2]);
  assert.equal(r.companiesSearched, 2);
  const usable = google.written['sheet-c']['Contacts'];
  assert.deepEqual(usable[0].slice(0, 7), ['Email', 'First Name', 'Last Name', 'Name', 'Title', 'Company', 'Domain'], 'the columns Verify reads');
  assert.equal(usable.filter(Boolean).length - 1, 3, 'only usable contacts in Contacts');
  assert.equal(google.written['sheet-c']['Contacts (Cut)'].filter(Boolean).length - 1, 2);
});

test('a re-run searches only companies not searched yet; the same companies are never paid twice', { skip }, async () => {
  await run({ personaDna: PERSONA, companies: 2 });
  const j = await run({ personaDna: PERSONA });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.deepEqual(disco.lastBody.domain, ['t3.com'], 'only the new company');
  assert.equal(disco.calls, 2);
  assert.equal(j.job.result.contacts.companiesSearched, 3);
  const again = await run({ personaDna: PERSONA });
  assert.equal(disco.calls, 2, 'nothing left to search: no call');
  assert.match(again.job.result.message, /already been searched/);
  const usable = google.written['sheet-c']['Contacts'];
  assert.equal(new Set(usable.slice(1).filter(Boolean).map((x) => x[0])).size, usable.filter(Boolean).length - 1, 'no duplicate rows');
});

test('personaToDiscoLike: true sends the persona as icp_text (old behaviour)', { skip }, async () => {
  await run({ personaDna: PERSONA, companies: 1, personaToDiscoLike: true });
  assert.equal(disco.lastBody.icp_text, PERSONA);
});

test('guards: own person countries replace the default exclusion; bad filter refused; dry-run spends nothing; credit cap', { skip }, async () => {
  await run({ contactFilters: { person_country: ['US'] }, companies: 1 });
  assert.equal(disco.lastBody.negate_person_country, undefined);
  assert.deepEqual(disco.lastBody.person_country, ['US']);
  const bad = await run({ contactFilters: { favourite_colour: 'blue' } });
  assert.match(bad.job.error, /unsupported DiscoLike contact filter/);
  const calls = disco.calls;
  const q = await enqueue(db, { kind: 'leadlist.contacts', recordId: REC, dryRun: true, input: {}, maxAttempts: 1, deadlineMs: 60_000 });
  await runOnce(db, cfg()); const d = await getJob(db, q.job.id);
  assert.equal(d!.job.result.dryRun, true); assert.equal(disco.calls, calls);
  const capped = await run({}, cfg({ capPerJob: 3, capFreeProviders: [] })); // a capped provider
  assert.equal(capped.job.status, 'needs_review'); assert.match(capped.job.error, /credit cap/);
});

test('no OpenAI key: code-only contact profile from the persona; the list still runs', { skip }, async () => {
  const j = await run({ personaDna: PERSONA });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.profile.source, 'code');
  assert.equal(ai.calls, 0);
});

test('contact profile (Alex 2026-12-04): reused while the persona is the same; a changed Contact Persona DNA builds a new one', { skip }, async () => {
  const c = cfg({ openAiApiKey: 'sk', openAiBaseUrl: ai.url });
  const key = async () => (await db.query(`SELECT profile FROM lead_contact_profiles WHERE list_id=$1`, [REC])).rows[0]?.profile?.personaKey as string | undefined;
  assert.equal((await run({ personaDna: PERSONA, companies: 1 }, c)).job.status, 'succeeded');
  assert.equal(ai.calls, 1);
  const first = await key();
  assert.match(String(first), /^[0-9a-f]{12}$/, 'the profile is stored with its persona key');
  // Same persona, next company: the stored profile is reused (no second AI call).
  assert.equal((await run({ personaDna: PERSONA, companies: 1 }, c)).job.status, 'succeeded');
  assert.equal(ai.calls, 1);
  assert.equal(await key(), first);
  // Sales leaders added to the persona: a new profile is built and stored under the new key.
  ai.answer = { summary: 'Owners and sales leaders.', targetTitleWords: ['owner', 'founder', 'vp sales'], excludeTitleWords: ['sales associate'] };
  const j = await run({ personaDna: `${PERSONA} Also VP of Sales and Head of Marketing.`, companies: 1 }, c);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(ai.calls, 2);
  assert.notEqual(await key(), first);
  assert.equal((await db.query(`SELECT profile FROM lead_contact_profiles WHERE list_id=$1`, [REC])).rows[0].profile.summary, 'Owners and sales leaders.');
});

test('ContraGen (DiscoLike + ContraGen): runs on every company under the target, not only empty ones; same body as n8n; waits for the task; no duplicates; once per company', { skip }, async () => {
  const j = await run({ personaDna: PERSONA, targeting: 'B2B agencies', companies: 2, contraGen: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  // t1 has 2 usable, t2 has 1 usable: both under 5, both get ContraGen even though DiscoLike found people.
  assert.equal(cg.submits, 1);
  assert.deepEqual(cg.lastBody.domains, ['t1.com', 't2.com']);
  assert.equal(cg.lastBody.icp_text, PERSONA + '\n\nCompany context: B2B agencies');
  assert.deepEqual([cg.lastBody.context_mode, cg.lastBody.search_context_size, cg.lastBody.max_contacts_per_domain, cg.lastBody.find_emails], ['website', 'low', 5, true]);
  assert.equal(cg.lastBody.integration_id, 'e6adab07-e444-471c-9c85-11ec34110ce4');
  assert.ok(cg.polls >= 2, 'waited while the task was running');
  const r = j.job.result.contraGen;
  // Ann Lee at t1 is a duplicate (same name, same company); "No Mail" has no found email (cut);
  // other.com was never asked for: ignored. New: Hal (t1), Ida (t2).
  assert.equal(r.duplicates, 1);
  assert.equal(r.added, 2);
  assert.match(j.job.result.message, /ContraGen: 2 new usable contacts from 2 companies under 5/);
  const rows = (await db.query(`SELECT email, data->>'source' AS source FROM lead_contacts WHERE list_id=$1 AND data->>'source'='ContraGen' AND tier <> 'Cut' ORDER BY email`, [REC])).rows;
  assert.deepEqual(rows.map((x) => x.email), ['hal@t1.com', 'ida@t2.com']);
  assert.ok(google.written['sheet-c']['Contacts'].some((row: any) => row?.[0] === 'hal@t1.com'), 'ContraGen contacts reach the Contacts tab for Verify');
  // Next run (after approval): only the new company goes to ContraGen; t1/t2 never again.
  await run({ personaDna: PERSONA, contraGen: true });
  assert.equal(cg.submits, 2);
  assert.deepEqual(cg.lastBody.domains, ['t3.com']);
  const again = await run({ personaDna: PERSONA, contraGen: true });
  assert.equal(cg.submits, 2, 'nothing left: no third ContraGen call');
  assert.match(again.job.result.message, /already been searched/);
});

test('ContraGen switched on after the contacts were found: runs on the searched companies without searching DiscoLike again', { skip }, async () => {
  await run({ personaDna: PERSONA });
  const calls = disco.calls;
  const j = await run({ personaDna: PERSONA, contraGen: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(disco.calls, calls, 'no new DiscoLike contact search');
  assert.equal(cg.submits, 1);
  assert.deepEqual(cg.lastBody.domains, ['t1.com', 't2.com', 't3.com']);
});

test('ContraGen: a failed task stops for review and is never resubmitted; DiscoLike only (no ContraGen) never calls it', { skip }, async () => {
  await run({ personaDna: PERSONA, companies: 1 });
  assert.equal(cg.submits, 0, 'Contact Source DiscoLike: no ContraGen');
  cg.fail = true;
  const j = await run({ personaDna: PERSONA, contraGen: true });
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /ContraGen task failed.*task-1/);
  assert.equal(cg.submits, 1);
});

test('DiscoLike Contacts run (new API): our Tier 1/2 domains + persona in one run, waits, reads it page by page, same contact check; a re-press never pays again', { skip }, async () => {
  const j = await run({ contactFilters: { results_by_company: 5, relevance: 'max_coverage' }, personaDna: PERSONA, contactsRun: true, contraGen: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(runApi.starts, 1); assert.equal(disco.calls, 0, 'the legacy contact search is not used'); assert.equal(cg.submits, 0, 'no ContraGen with a Contacts run');
  assert.deepEqual(runApi.lastBody.companies, { source: 'domains', domains: ['t1.com', 't2.com', 't3.com'] }, 'Tier 1 first, Cut never');
  assert.equal(runApi.lastBody.people.fit, PERSONA);
  assert.equal(runApi.lastBody.per_company, 5); assert.equal(runApi.lastBody.relevance, 'max_coverage'); assert.match(runApi.lastBody.create_key, /^dulcy-os:recContactsTest01:/);
  assert.ok(runApi.polls >= 2, 'waited while the run was running');
  const r = j.job.result.contacts;
  // Same engine check as before: Ann Owner T1, Bo Sales Associate Cut, Cy Brand Lead T2, Di Ops Director T1, Ed (Pakistan) unknown country here -> usable, Fay Founder.
  assert.equal(r.companiesSearched, 3);
  assert.equal(r.total, 6);
  assert.ok(r.cut >= 1, 'excluded titles are still cut');
  assert.equal(j.job.result.contactsRuns[0].runId, 'run-1');
  const st = (await db.query(`SELECT data->>'email_status' AS s, data->>'source' AS src FROM lead_contacts WHERE list_id=$1 AND email='ann@t1.com'`, [REC])).rows[0];
  assert.deepEqual(st, { s: 'Validated', src: 'DiscoLike Contacts run' }, 'DiscoLike\'s own email check is kept on each contact (to compare with MillionVerifier)');
  assert.equal(google.written['sheet-c']['Contacts'][0][0], 'Email');
  const again = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(again.job.status, 'succeeded', again.job.error);
  assert.equal(runApi.starts, 1, 'every company already searched: no new run');
  const later = await run({ personaDna: PERSONA, contraGen: true });
  assert.equal(later.job.status, 'succeeded', later.job.error);
  assert.equal(cg.submits, 0, 'switching to DiscoLike + ContraGen later never pays ContraGen again for companies the Contacts run researched');
  assert.equal(disco.calls, 0);
  const d = await run({ personaDna: PERSONA, contactsRun: true }, cfg({ dryRun: true, liveStages: [] }));
  assert.equal(d.job.status, 'succeeded');
});

test('SOP ladder (Alex 2026-11-28): each rung\'s contacts run searches only the new companies; no company is searched or paid for twice', { skip }, async () => {
  const sent: string[][] = [];
  // Rung 1: the 3 usable companies the list has now.
  let j = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'succeeded', j.job.error); sent.push(runApi.lastBody.companies.domains);
  // Rung 2: Expand added 2 more companies (a later batch); the next press sends only those.
  for (const [d, batch] of [['t4.com', 2], ['t5.com', 2]] as const) await db.query(`INSERT INTO lead_companies (list_id, domain, tier, data, batch) VALUES ($1,$2,'Tier 1','{}',$3)`, [REC, d, batch]);
  disco.people['t4.com'] = [person('Gil', 'Owner', 't4.com')]; disco.people['t5.com'] = [person('Hana', 'Founder', 't5.com')];
  j = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'succeeded', j.job.error); sent.push(runApi.lastBody.companies.domains);
  assert.deepEqual(sent, [['t1.com', 't2.com', 't3.com'], ['t4.com', 't5.com']]);
  assert.equal(runApi.starts, 2, 'one paid run per rung');
  const all = sent.flat();
  assert.equal(all.length, new Set(all).size, 'no company in two runs');
  // Rung 3 with nothing new: the second search (max coverage) runs ONCE on the companies under the target.
  j = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(runApi.starts, 3); assert.equal(runApi.lastBody.relevance, 'max_coverage');
  assert.match(j.job.result.message, /Second search \(max coverage\) on 5 companies/);
  // Rung 4: nothing new and every company had its second search: no run, nothing paid.
  j = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(runApi.starts, 3); assert.match(j.job.result.message, /already been searched/);
});

test('second contact search (Alex 2026-12-04): only companies under the people-per-company target, max coverage, once; new people are added without duplicates', { skip }, async () => {
  let j = await run({ contactFilters: { results_by_company: 1 }, personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(runApi.starts, 1); assert.equal(runApi.lastBody.relevance, 'balanced');
  const before = (await db.query(`SELECT COUNT(*)::int AS n FROM lead_contacts WHERE list_id=$1`, [REC])).rows[0].n;
  // Target 2 per company: the companies with fewer than 2 usable contacts get the second search.
  j = await run({ contactFilters: { results_by_company: 2 }, personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(runApi.starts, 2); assert.equal(runApi.lastBody.relevance, 'max_coverage');
  assert.ok(runApi.lastBody.companies.domains.length >= 1);
  const after = (await db.query(`SELECT COUNT(*)::int AS n FROM lead_contacts WHERE list_id=$1`, [REC])).rows[0].n;
  assert.ok(after > before, 'the second search added people');
  const dup = (await db.query(`SELECT email FROM lead_contacts WHERE list_id=$1 GROUP BY email HAVING COUNT(*) > 1`, [REC])).rowCount;
  assert.equal(dup, 0);
  // Pressed again: never a third search of the same companies.
  j = await run({ contactFilters: { results_by_company: 2 }, personaDna: PERSONA, contactsRun: true });
  assert.equal(runApi.starts, 2); assert.match(j.job.result.message, /already been searched/);
});

test('DiscoLike Contacts run: a failed run stops for review and is not restarted', { skip }, async () => {
  runApi.status = 'failed'; runApi.pendingPolls = 0;
  const j = await run({ personaDna: PERSONA, contactsRun: true });
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /Contacts run run-1 is "failed"/);
  assert.equal(runApi.starts, 1);
});

test('a run that saved contacts but failed at the sheet write: the next press writes them to the sheet without searching again', { skip }, async () => {
  const first = await run({ personaDna: PERSONA });
  assert.equal(first.job.status, 'succeeded', first.job.error);
  const calls = disco.calls;
  // Simulate the failed sheet write: the sheet never got the contacts.
  await db.query(`UPDATE lead_list_sheets SET mirrored_batches='{}' WHERE list_id=$1 AND kind='contacts'`, [REC]);
  google.written = {};
  const again = await run({ personaDna: PERSONA });
  assert.equal(again.job.status, 'succeeded', again.job.error);
  assert.equal(disco.calls, calls, 'nothing searched again');
  assert.match(again.job.result.message, /already been searched/);
  assert.ok((google.written['sheet-c']?.['Contacts'] ?? []).filter(Boolean).length > 1, 'saved contacts written to the Contacts tab');
});

test('the Contacts tab always matches the engine exactly: DiscoLike, then ContraGen, then a newly added company, then a re-tiered contact', { skip }, async () => {
  // 1. DiscoLike on two companies, 2. ContraGen on them, 3. a new company (expansion) searched.
  assert.equal((await run({ personaDna: PERSONA, companies: 2 })).job.status, 'succeeded');
  assert.equal((await run({ personaDna: PERSONA, companies: 2, contraGen: true })).job.status, 'succeeded');
  const third = await run({ personaDna: PERSONA });
  assert.equal(third.job.status, 'succeeded', third.job.error);
  const batches = (await db.query(`SELECT batch, COUNT(*)::int AS n FROM lead_contacts WHERE list_id=$1 GROUP BY batch ORDER BY batch`, [REC])).rows;
  assert.equal(new Set(batches.map((b) => b.batch)).size, batches.length);
  assert.ok(batches.length >= 3, 'DiscoLike, ContraGen and the new company each got their own batch number');
  const tab = (name: string) => (google.written['sheet-c'][name] ?? []).slice(1).filter((r) => r && r[0]).map((r) => r[0]).sort();
  const db_ = async (cond: string) => (await db.query(`SELECT email FROM lead_contacts WHERE list_id=$1 AND ${cond} ORDER BY email`, [REC])).rows.map((r) => r.email);
  assert.deepEqual(tab('Contacts'), await db_(`tier <> 'Cut'`), 'every usable contact, once, no gaps');
  assert.deepEqual(tab('Contacts (Cut)'), await db_(`tier = 'Cut'`));
  // 4. A contact is cut later (e.g. by a deep review); the next press rewrites the tabs cleanly.
  await db.query(`UPDATE lead_contacts SET tier='Cut' WHERE list_id=$1 AND email = (SELECT email FROM lead_contacts WHERE list_id=$1 AND tier <> 'Cut' ORDER BY batch, seq LIMIT 1)`, [REC]);
  assert.equal((await run({ personaDna: PERSONA })).job.status, 'succeeded');
  assert.deepEqual(tab('Contacts'), await db_(`tier <> 'Cut'`));
  assert.deepEqual(tab('Contacts (Cut)'), await db_(`tier = 'Cut'`));
});

test('a list still set to an old option (DiscoLike / ContraGen) uses the Contacts run: retired 2026-11-24, the default config (never the retired endpoints)', { skip }, async () => {
  assert.equal(loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv).legacyContactsEnd, '2026-11-24T00:00:00Z', 'retired by default (Alex)');
  const j = await run({ personaDna: PERSONA, contraGen: true }, cfg({ legacyContactsEnd: '2020-01-01T00:00:00Z' }));
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(disco.calls, 0, 'no legacy contact search');
  assert.equal(cg.submits, 0, 'no ContraGen');
  assert.equal(runApi.starts, 1, 'the Contacts run instead');
  assert.match(j.job.result.message, /Legacy DiscoLike contact options are retired/);
});
