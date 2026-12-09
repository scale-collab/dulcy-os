// Company expansion (leadlist.expand): rolling exclusion, tiers, master copy in Postgres,
// one sheet write per batch at a fixed place, stop at target / when DiscoLike runs out.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { loadConfig, type Config } from '../src/config.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { fitAi, installFakeFitAi, removeFakeFitAi } from './fakes/fitAi.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recExpandTest0001';
let db: pg.Pool;
let google: FakeGoogle;
let server: http.Server;
const disco = { url: '', pool: [] as any[], lists: new Map<string, Set<string>>(), discoverCalls: 0, lastMax: 0, balancedCap: Infinity, relevances: [] as string[], returned: [] as string[], simCap: Infinity, queries: [] as URLSearchParams[], fail429Filters: 0 };

const co = (i: number) => ({ domain: `co${i}.com`, name: `Co ${i}`, description: i % 10 === 0 ? 'Online directory of suppliers' : 'We manufacture outdoor furniture', keywords: { furniture: 1 }, industry_groups: { MANUFACTURING: 1 } });

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    discoLikeApiKey: 'k', discoLikeBaseUrl: disco.url, googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url,
    dryRun: true, liveStages: ['leadlist.sample', 'leadlist.expand', 'leadlist.refit'], ...over,
  };
}
const FILTERS = { country: ['US'], icp_text: 'Furniture manufacturers', relevance: 'BALANCED' };
const FIT = { targetsBusinessTypes: ['manufacturer'] };
const run = async (kind: string, input: Record<string, unknown>, c = cfg(), dryRun = false) => {
  const q = await enqueue(db, { kind, recordId: REC, dryRun, input, maxAttempts: 5, deadlineMs: 120_000 });
  for (let i = 0; i < 60; i++) {
    await runOnce(db, c);
    const j = await getJob(db, q.job.id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await db.query(`UPDATE jobs SET run_after = now() WHERE id = $1 AND status = 'queued'`, [q.job.id]);
  }
  throw new Error('job did not settle');
};
const sample = () => run('leadlist.sample', { filters: FILTERS, fit: FIT, sampleSize: 20 });
const expand = (over: Record<string, unknown> = {}, c?: Config) => run('leadlist.expand', { filters: FILTERS, fit: FIT, target: 100, batchSize: 40, sampleApproved: true, name: 'Test list', ...over }, c);

before(async () => {
  installFakeFitAi();
  google = await startFakeGoogle();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/v1/count') return res.end(JSON.stringify({ count: disco.pool.length }));
    if (u.pathname === '/v1/queries/exclusion-list' && req.method === 'POST') {
      const b = JSON.parse(Buffer.concat(chunks).toString());
      const id = `q${disco.lists.size + 1}`; disco.lists.set(id, new Set(b.domains));
      return res.end(JSON.stringify({ query_id: id }));
    }
    if (u.pathname === '/v1/discover') {
      disco.discoverCalls++;
      const max = Number(u.searchParams.get('max_records')); disco.lastMax = max;
      const ex = new Set(u.searchParams.getAll('exclusion_query_id').flatMap((id) => [...(disco.lists.get(id) ?? [])]));
      const rel = u.searchParams.get('relevance') ?? ''; disco.relevances.push(rel);
      // BALANCED stops where the fit estimate drops: only the first balancedCap companies exist for it.
      // The similarity (lookalike) search stops at simCap; the plain filter search (no icp_text) reaches the whole pool.
      if (u.searchParams.get('icp_text') === null && disco.fail429Filters > 0) { disco.fail429Filters--; res.statusCode = 429; res.setHeader('retry-after', '1'); return res.end('{"detail":"slow down"}'); }
      disco.queries.push(u.searchParams);
      const base = u.searchParams.get('icp_text') !== null ? disco.pool.slice(0, disco.simCap) : disco.pool;
      const pool = rel === 'BALANCED' ? base.slice(0, disco.balancedCap) : base;
      const out = pool.filter((r) => !ex.has(r.domain)).slice(0, max); disco.returned.push(...out.map((r) => r.domain));
      return res.end(JSON.stringify(out));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  disco.url = `http://127.0.0.1:${(server.address() as any).port}`;
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { removeFakeFitAi(); google.close(); server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  disco.pool = Array.from({ length: 300 }, (_, i) => co(i + 1));
  disco.lists = new Map(); disco.discoverCalls = 0; disco.balancedCap = Infinity; disco.relevances = []; disco.returned = []; disco.simCap = Infinity; disco.queries = []; disco.fail429Filters = 0;
  google.written = {}; google.grid = {}; google.writes = 0; google.creates = 0; google.maxWriteBytes = 0;
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, lead_companies, lead_list_sheets, lead_list_profiles, lead_company_fit RESTART IDENTITY CASCADE');
});

test('expand: batches with a rolling exclusion until the usable target; never pulls a company twice', { skip }, async () => {
  await sample();
  const j = await expand();
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.stoppedBecause, 'target');
  assert.ok(r.list.usable >= 100, `usable ${r.list.usable}`);
  const dupes = await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 GROUP BY domain HAVING COUNT(*) > 1`, [REC]);
  assert.equal(dupes.rowCount, 0);
  assert.ok(r.batches.every((b: any) => b.alreadyInList === 0), 'the exclusion list kept every earlier company out');
  assert.equal(r.list.cut, Math.floor(r.list.total / 10), 'every 10th company (a directory) is Cut');
  assert.match(r.message, /Tier 1 \d+, Tier 2 \d+, Cut \d+/);
});

test('sheet: one header + one write per batch, rows in place, scope is read+write', { skip }, async () => {
  await sample();
  const j = await expand();
  const sheetId = j.job.result.sheet.url.split('/d/')[1];
  const rows = google.written[sheetId]['Engine Companies'];
  assert.equal(rows[0][0], 'Domain');
  assert.equal(rows.filter(Boolean).length - 1, j.job.result.list.total, 'every company is in the sheet exactly once');
  assert.equal(new Set(rows.slice(1).map((x) => x[0])).size, j.job.result.list.total);
  assert.equal(google.writes, 1 + 1 + j.job.result.batches.length, 'header + sample + one per batch');
  assert.equal(google.lastScope, 'https://www.googleapis.com/auth/spreadsheets');
});

test('a re-run never pays again and never writes duplicate rows', { skip }, async () => {
  await sample();
  await expand();
  const calls = disco.discoverCalls;
  const j = await expand();
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(disco.discoverCalls, calls, 'already at the target: no new search');
  const sheetId = j.job.result.sheet.url.split('/d/')[1];
  assert.equal(google.written[sheetId]['Engine Companies'].filter(Boolean).length - 1, j.job.result.list.total);
  assert.equal(google.creates, 1, 'the same sheet is reused');
});

test('raising the target continues from the last batch with new companies only', { skip }, async () => {
  await sample();
  await expand({ target: 100 });
  const j = await expand({ target: 150 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(j.job.result.list.usable >= 150);
  const dupes = await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 GROUP BY domain HAVING COUNT(*) > 1`, [REC]);
  assert.equal(dupes.rowCount, 0);
});

test('SOP ladder (Alex 2026-11-28): sample → rung → rung → TAM; no company is ever searched or paid for twice', { skip }, async () => {
  await sample();
  const rungs: any[] = [];
  for (const target of [60, 150, 1000]) { // 1,000 > what exists (300): the last rung uses up the TAM
    const before = disco.returned.length;
    const j = await expand({ target });
    assert.equal(j.job.status, 'succeeded', j.job.error);
    rungs.push(j.job.result);
    const fresh = disco.returned.slice(before);
    const earlier = new Set(disco.returned.slice(0, before));
    assert.ok(fresh.every((d) => !earlier.has(d)), `rung ${target}: DiscoLike returned a company an earlier rung already had`);
  }
  assert.equal(disco.returned.length, new Set(disco.returned).size, 'every company DiscoLike returned (sample + 3 rungs) is new');
  assert.equal(disco.returned.length, 300, 'the whole pool exactly once');
  assert.deepEqual(rungs.map((r) => r.stoppedBecause), ['target', 'target', 'exhausted']);
  assert.ok(rungs.every((r) => r.batches.every((b: any) => b.alreadyInList === 0)), 'the rolling exclusion kept every earlier company out');
  const dupes = await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 GROUP BY domain HAVING COUNT(*) > 1`, [REC]);
  assert.equal(dupes.rowCount, 0);
  // Re-pressing the last rung finds no company again (the exclusion list holds all 300).
  const again = await expand({ target: 1000 });
  assert.equal(again.job.status, 'succeeded', again.job.error);
  assert.equal(disco.returned.length, 300, 'a re-press never gets an already-searched company');
});

test('a sample below 80% fit is a warning only: once approved, Expand runs (Alex, 2026-11-23)', { skip }, async () => {
  disco.pool = Array.from({ length: 300 }, (_, i) => ({ ...co(i + 1), description: i % 2 ? 'Online directory of suppliers' : 'We manufacture outdoor furniture' }));
  const s = await sample();
  assert.equal(s.job.status, 'succeeded', s.job.error);
  assert.equal(s.job.result.sample.status, 'Failed');
  assert.match(s.job.result.message, /Below 80% fit \(warning\): review before approving/);
  const j = await expand({ target: 30 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(j.job.result.list.usable >= 30, JSON.stringify(j.job.result.list));
});

test('DiscoLike runs out: stops and reports the shortfall', { skip }, async () => {
  disco.pool = disco.pool.slice(0, 90);
  await sample();
  const j = await expand({ target: 500 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.stoppedBecause, 'exhausted');
  assert.equal(j.job.result.list.total, 90);
  assert.ok(j.job.result.shortfall > 0);
});

test('guards: not approved, no sample, client exclusions are never pulled, dry-run spends nothing', { skip }, async () => {
  const a = await expand({ sampleApproved: false });
  assert.match(a.job.error, /not approved/);
  const b = await expand();
  assert.match(b.job.error, /no saved sample/);
  await sample();
  const d = await run('leadlist.expand', { filters: FILTERS, fit: FIT, target: 100, sampleApproved: true }, cfg(), true);
  assert.equal(d.job.status, 'succeeded', d.job.error);
  assert.equal(d.job.result.dryRun, true);
  const callsBefore = disco.discoverCalls;
  assert.equal(google.writes, 0);
  const e = await expand({ excludedDomains: ['https://www.co25.com/', 'co26.com'] });
  assert.equal(e.job.status, 'succeeded', e.job.error);
  assert.ok(disco.discoverCalls > callsBefore);
  const got = await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 AND domain IN ('co25.com','co26.com')`, [REC]);
  assert.equal(got.rowCount, 0);
});

test('credit cap stops a batch before it is paid (only for a capped provider)', { skip }, async () => {
  await sample();
  const j = await expand({}, cfg({ capPerJob: 30, capFreeProviders: [] }));
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /credit cap/);
});

test('DiscoLike has no cap by default (Alex 2026-11-22): the Expansion Target is the limit', { skip }, async () => {
  await sample();
  const j = await expand({}, cfg({ capPerJob: 30, capPerDay: 30 }));
  assert.notEqual(j.job.status, 'needs_review', j.job.error ?? '');
  assert.doesNotMatch(String(j.job.error ?? ''), /credit cap/);
});

test('scale: 12,000 companies in 2,500 batches to a 10,000 usable target, fast, no duplicates, small sheet writes', { skip }, async () => {
  disco.pool = Array.from({ length: 12_000 }, (_, i) => co(i + 1));
  await sample();
  const t0 = Date.now();
  const j = await expand({ target: 10_000, batchSize: 2500 });
  const ms = Date.now() - t0;
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(j.job.result.list.usable >= 10_000, `usable ${j.job.result.list.usable}`);
  assert.ok(j.job.result.batches.length <= 6, `${j.job.result.batches.length} batches`);
  const dupes = await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 GROUP BY domain HAVING COUNT(*) > 1`, [REC]);
  assert.equal(dupes.rowCount, 0);
  const sheetId = j.job.result.sheet.url.split('/d/')[1];
  assert.equal(google.written[sheetId]['Engine Companies'].filter(Boolean).length - 1, j.job.result.list.total);
  assert.ok(google.maxWriteBytes < 2_000_000, `largest sheet write ${google.maxWriteBytes} bytes`);
  assert.ok(ms < 60_000, `took ${ms} ms`);
  console.log(`scale test: ${j.job.result.list.total} companies, ${j.job.result.batches.length} batches, ${ms} ms, largest sheet write ${google.maxWriteBytes} bytes`);
});

test('refit: re-checks the whole saved list for free with a new rule, sheet rewritten in place', { skip }, async () => {
  await sample();
  const e = await expand({ target: 100 });
  const calls = disco.discoverCalls;
  // 2026-12-09: the AI fit check decides; a new thesis is a new brief, so every company is asked again.
  fitAi.extraCuts = [/outdoor furniture/];
  const asked = fitAi.companies;
  const r = await run('leadlist.refit', { filters: FILTERS, fit: FIT, thesis: 'Indoor furniture makers only' });
  fitAi.extraCuts = [];
  assert.equal(r.job.status, 'succeeded', r.job.error);
  assert.equal(disco.discoverCalls, calls, 'no new search');
  assert.equal(fitAi.companies - asked, r.job.result.changes.checked, 'the new brief asks about every company once');
  assert.equal(r.job.result.list.usable, 0, 'every furniture maker is now Cut by the new thesis');
  assert.match(r.job.result.message, /AI fit check: [\d,]+ companies \(0 already checked/);
  const again = fitAi.companies;
  await run('leadlist.refit', { filters: FILTERS, fit: FIT, thesis: 'Indoor furniture makers only' });
  assert.equal(fitAi.companies, again, 'the same brief again: answers reused, nothing asked');
  assert.ok(r.job.result.changes.changed > 0);
  const sheetId = e.job.result.sheet.url.split('/d/')[1];
  const rows = google.written[sheetId]['Engine Companies'];
  assert.equal(rows.filter(Boolean).length - 1, r.job.result.list.total, 'same rows, no duplicates');
  assert.ok(rows.slice(1).every((x) => x[2] === 'Cut'), 'the sheet shows the new tiers');
});

test('restart (Alex, 2026-11-23): backs up, clears the list and its sheet, resets the record; the next sample pays nothing again', { skip }, async () => {
  await sample();
  const e = await expand();
  const sheetId = e.job.result.sheet.url.split('/d/')[1];
  const before = Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [REC])).rows[0].n);
  assert.ok(before > 100);
  const calls = disco.discoverCalls;

  const r = await run('leadlist.restart', {}, cfg({ liveStages: ['leadlist.sample', 'leadlist.restart'] }));
  assert.equal(r.job.status, 'succeeded', r.job.error);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [REC])).rows[0].n), 0, 'working list cleared');
  const backup = `${REC}~backup~${r.job.id}`;
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [backup])).rows[0].n), before, 'every company kept in the backup');
  assert.equal((await db.query(`SELECT 1 FROM lead_list_profiles WHERE list_id=$1`, [backup])).rowCount, 1, 'profile kept in the backup');
  const rows = google.written[sheetId]['Engine Companies'];
  assert.equal(rows[0][0], 'Domain', 'header written again');
  assert.equal(rows.slice(1).filter(Boolean).length, 0, 'no company rows left in the sheet');
  const f = r.job.result.airtableFields;
  assert.equal(f.fldqGx4RU4zDYxitK, false, 'company sample approval reset');
  assert.equal(f.fldVz983EKKiPSzjc, false, 'contact sample approval reset');
  assert.equal(f.fldAWCY4Tl9jpQtYc, null, 'usable count cleared');
  assert.equal(f.fldUB4WsLi5kq6rUy, 'Not Checked');
  assert.equal(f.fld8nrebRFL0O8kgj, 'Source & ICP');

  // Same filters again: the paid sample result is reused (no new DiscoLike search).
  const s = await sample();
  assert.equal(s.job.status, 'succeeded', s.job.error);
  assert.equal(disco.discoverCalls, calls, 'no new paid search after a restart with the same filters');
  assert.ok(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [REC])).rows[0].n) > 0);
});

test('restart dry run changes nothing', { skip }, async () => {
  await sample();
  const n = Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [REC])).rows[0].n);
  const r = await run('leadlist.restart', {}, cfg(), true);
  assert.equal(r.job.result.dryRun, true);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_companies WHERE list_id=$1`, [REC])).rows[0].n), n);
});

test('skip enrichment: a verified list moves to QA; an unverified list is refused', { skip }, async () => {
  const ok = await run('leadlist.skipenrich', { finalDirect: 120, finalGeneric: 0 }, cfg({ liveStages: ['leadlist.skipenrich'] }));
  assert.equal(ok.job.status, 'succeeded', ok.job.error);
  assert.deepEqual(ok.job.result.airtableFields, { fld8nrebRFL0O8kgj: 'QA', fldaUFUWOLtKIovQE: 5 / 6 });
  const no = await run('leadlist.skipenrich', { finalDirect: 0, finalGeneric: 0 }, cfg({ liveStages: ['leadlist.skipenrich'] }));
  assert.equal(no.job.status, 'failed');
  assert.match(String(no.job.error), /run Verify first/);
});

test('BALANCED runs out before the target: Expand continues on MAX_COVERAGE and says so (Alex, 2026-11-24)', { skip }, async () => {
  disco.balancedCap = 60;
  await sample();
  const j = await expand({ target: 100 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(disco.relevances.includes('BALANCED') && disco.relevances.includes('MAX_COVERAGE'), disco.relevances.join(','));
  assert.deepEqual(j.job.result.relevanceWidened, { from: 'BALANCED', to: 'MAX_COVERAGE' });
  assert.ok(j.job.result.list.usable >= 100, `usable ${j.job.result.list.usable}`);
  assert.match(j.job.result.message, /^Search widened from BALANCED to MAX_COVERAGE/);
});

// ---- Past the similarity search (live GMG list recrDyCWeW4DvP2tu, Alex 2026-11-30) ----
const dupes = async () => (await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 GROUP BY domain HAVING COUNT(*) > 1`, [REC])).rowCount;

test('lookalikes stop at 2,533 while the filters match 20,000: lookalikes first, then the filter search reaches 9,400 usable; no company twice', { skip }, async () => {
  disco.pool = Array.from({ length: 20_000 }, (_, i) => co(i + 1)); disco.simCap = 2_533;
  await sample();
  const j = await expand({ target: 9_400, batchSize: 2500 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.stoppedBecause, 'target');
  assert.equal(r.marketExhausted, false);
  assert.ok(r.list.usable >= 9_400, `usable ${r.list.usable}`);
  assert.equal(r.filterSearch.used, true);
  assert.equal(r.filterSearch.matching, 20_000);
  assert.equal(r.filterSearch.lookalikes.companies, 2_533, 'what the lookalikes gave when the filters took over');
  assert.ok(r.batches.some((b: any) => b.search === 'similarity') && r.batches.some((b: any) => b.search === 'filters'));
  const filterQueries = disco.queries.filter((q) => q.get('icp_text') === null);
  assert.ok(filterQueries.length > 0);
  assert.ok(filterQueries.every((q) => q.get('relevance') === null && q.get('domain') === null && q.getAll('country').includes('US')), 'the same filters, without the lookalike parts');
  assert.ok(filterQueries.every((q) => q.getAll('exclusion_query_id').length > 0), 'the rolling exclusion keeps every earlier company out');
  assert.equal(disco.returned.length, new Set(disco.returned).size, 'DiscoLike never returned a company twice');
  assert.equal(await dupes(), 0);
  assert.match(r.message, /\nLookalikes gave 2,533 \(Tier 1 \d[\d,]*\); goal 9,400 → continued with filters \(~20,000 match the filters\)\.$/);
  assert.doesNotMatch(r.message, /used up|exhausted/);
});

test('both truly exhausted (lookalikes 2,533, filters 3,000): only then "market used up", with pulled of matching', { skip }, async () => {
  disco.pool = Array.from({ length: 3_000 }, (_, i) => co(i + 1)); disco.simCap = 2_533;
  await sample();
  const j = await expand({ target: 9_400, batchSize: 2500 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(r.stoppedBecause, 'exhausted');
  assert.equal(r.marketExhausted, true);
  assert.equal(r.list.total, 3_000);
  assert.equal(r.filterSearch.added, 467);
  assert.match(r.message, /short of the 9,400 target: DiscoLike has no more companies matching the filters \(market used up: 3,000 companies pulled of ~3,000 companies matching the filters \(DiscoLike's free count\); the similarity search ran out first, then the filter search\)/);
  // The filters match no more than the list holds: a new press pays for nothing and says so.
  const calls = disco.discoverCalls;
  const again = await expand({ target: 9_400, batchSize: 2500 });
  assert.equal(again.job.status, 'succeeded', again.job.error);
  assert.equal(disco.discoverCalls, calls, 'no paid search: the filter count (3,000) is what the list already has');
  assert.equal(again.job.result.marketExhausted, true);
  assert.match(again.job.result.message, /market used up: the filters match ~3,000 companies and the list already has 3,000/);
});

test('lookalikes reach a small goal by themselves: no filter search, said in one line', { skip }, async () => {
  disco.pool = Array.from({ length: 2_000 }, (_, i) => co(i + 1)); disco.simCap = 1_000;
  await sample();
  const j = await expand({ target: 300 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.filterSearch.used, false);
  assert.ok(disco.queries.every((q) => q.get('icp_text') !== null), 'only the similarity search ran');
  assert.match(j.job.result.message, /\nLookalikes reached the goal \([\d,]+ usable of 300\) → no filter search needed\.$/);
});

test('a retry in the middle of the filter search (DiscoLike 429) never pays a batch twice', { skip }, async () => {
  disco.pool = Array.from({ length: 6_000 }, (_, i) => co(i + 1)); disco.simCap = 500; disco.fail429Filters = 1;
  await sample();
  const j = await expand({ target: 3_000, batchSize: 1000 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.filterSearch.used, true);
  const simCalls = disco.queries.filter((q) => q.get('icp_text') !== null).length;
  assert.equal(disco.returned.length, new Set(disco.returned).size, 'no company returned twice across the wait');
  const r = await db.query(`SELECT receipt_key, status FROM receipts WHERE receipt_key LIKE $1`, [`%${REC}%expand%`]);
  assert.ok(r.rows.every((x) => x.status === 'done'), 'every paid batch finished once');
  assert.equal(new Set(r.rows.map((x) => x.receipt_key)).size, r.rowCount);
  assert.ok(simCalls <= 3, `the similarity batches were not run again after the wait (${simCalls})`);
  assert.equal(await dupes(), 0);
});

test('an earlier expand already used the lookalikes up (the live list, stopped "exhausted" before this fix): the next press starts straight with the filters', { skip }, async () => {
  disco.pool = Array.from({ length: 5_000 }, (_, i) => co(i + 1)); disco.simCap = 400;
  await sample();
  await expand({ target: 1_000 }); // the old behaviour is replayed below as a legacy result
  await db.query(`UPDATE jobs SET result = jsonb_build_object('stoppedBecause','exhausted','list', jsonb_build_object('total', 400, 'tier1', 37)) WHERE kind='leadlist.expand' AND status='succeeded'`);
  disco.queries = [];
  const j = await expand({ target: 2_000 });
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.ok(disco.queries.length > 0 && disco.queries.every((q) => q.get('icp_text') === null), 'no similarity call: straight to the filter search');
  assert.equal(j.job.result.filterSearch.straight, 'an earlier expand stopped when the similarity search ran out (before 2026-11-30 the filter search was never tried)');
  assert.match(j.job.result.message, /\nLookalikes gave 400 \(Tier 1 37\), used up on an earlier expand; goal 2,000 → continued with filters \(~5,000 match the filters\)\.$/);
  assert.ok(j.job.result.list.usable >= 2_000);
});
