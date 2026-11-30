// leadlist-expand-more (2026-11-30, live GMG Apps list recrDyCWeW4DvP2tu): grow a list an earlier expand ended
// short, through the normal Engine Action press; the campaign plan's ladder re-opens so contacts and verify run on
// the new companies only. Cost from the list's own numbers. Fake Airtable, fake data.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue } from '../src/queue.js';
import { memAirtable, type Tables } from './fakes/airtableMem.js';
import { F, LEAD_LISTS } from '../src/airtable/bridge.js';
import { expandCost, expandMoreInfo, expandMoreText, pressExpandMore } from '../src/leadlist/expandMore.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recExpandMore0001';
let db: pg.Pool;
let tables: Tables;

const LADDER = { type: 'test', goalLeads: 7000, capacity: null, tam: 31_854, label: 'Goal: 7,000+ (new industry test)', target: 9_400, approvedTo: 9_400, ended: 'tam',
  rungs: [{ companies: 9_400, usable: 2_493, leads: 545, yield: 0.219, at: '2026-11-30T00:00:00.000Z' }], est: { yield: 0.5, audience: 'other', why: 'estimate' },
  note: 'DiscoLike has no more matching companies (TAM used up)', flag: "The TAM can't supply more: 545 leads, short of the 7,000 goal" };

before(async () => { if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { if (!skip) await db.end(); });
beforeEach(async () => {
  tables = { [LEAD_LISTS]: { [REC]: { [F.name]: 'GMG Apps test', [F.sampleApproved]: true, [F.expansionTarget]: 9_400, [F.sourceCount]: 2_533, [F.companyGood]: 2_493, [F.contactGood]: 1_200, [F.leads]: 545,
    [F.tamCheck]: JSON.stringify({ version: 1, status: 'complete', count: 31_854 }) } } };
  if (skip) return;
  await db.query(`DELETE FROM jobs WHERE record_id=$1`, [REC]);
  await db.query(`DELETE FROM receipts WHERE receipt_key LIKE $1`, [`%${REC}%`]);
  await db.query(`DELETE FROM campaign_plans WHERE lead_list_rec=$1`, [REC]);
  // The live list's last expand, from before the fix: "exhausted" after the similarity search only.
  const q = await enqueue(db, { kind: 'leadlist.expand', recordId: REC, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded', result=$2 WHERE id=$1`, [q.job.id, JSON.stringify({ stoppedBecause: 'exhausted', list: { total: 2_533, usable: 2_493, tier1: 241 } })]);
});
const addPlan = (state: string) => db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, plan, ladder) VALUES ($1,'recW0000000000009','GMG',$2,$3,'{}',$4)`, [`expand-more-test:${state}`, state, REC, JSON.stringify(LADDER)]);

test('cost (unit): new companies at the list\'s usable rate, capped by what the filters match; contacts and leads at its measured rates', () => {
  const c = expandCost({ target: 9_400, usable: 2_493, companies: 2_533, contacts: 1_200, leads: 545, matching: 31_854, tuneSamples: 75 });
  assert.equal(c.newCompanies, Math.ceil((9_400 - 2_493) / (2_493 / 2_533)));
  assert.equal(c.companiesUsd, Math.round(c.newCompanies * 2) / 1000);
  assert.ok(c.newContacts! > 3_000 && c.newContacts! < 3_400, String(c.newContacts));
  assert.ok(c.expectedLeads! > 1_400 && c.expectedLeads! < 1_600, String(c.expectedLeads));
  const capped = expandCost({ target: 50_000, usable: 2_493, companies: 2_533, contacts: 0, leads: 0, matching: 31_854 });
  assert.equal(capped.newCompanies, 31_854 - 2_533, 'never more than the filters match');
  assert.equal(capped.newContacts, null, 'no contacts measured yet: UNKNOWN');
});

test('the live case: a plan at approval 2 with its ladder ended "TAM used up" → target from the ladder (capped by the filter count), cost, then the press re-opens the plan', { skip }, async () => {
  await addPlan('approval2');
  const at = memAirtable(tables);
  const info = await expandMoreInfo(db, at, REC, { tuneSamples: 75 });
  assert.equal(info.blocked, null);
  assert.equal(info.plan?.rewind, true);
  assert.equal(info.now.tier1, 241);
  assert.equal(info.lastStop, 'exhausted');
  assert.ok(info.target > 9_400 && info.target <= 31_854, `target ${info.target}`);
  const text = expandMoreText(info).join('\n');
  assert.match(text, /GMG Apps test \(recExpandMore0001\): 2,493 usable of 2,533 companies \(Tier 1 241\), 545 verified leads\./);
  assert.match(text, /Cost \(DiscoLike, Company plan\): ~[\d,]+ new company records ≈ \$\d+\.\d\d \(\$2 per 1,000\); ~[\d,]+ contacts with a checked email ≈ \$\d+\.\d\d \(\$10 per 1,000, Contacts Run\); filter tune: up to 75 sample records ≈ \$0\.15/);
  assert.match(text, /Campaign plan \d+ \("approval2"\): goes back to "expand"/);
  const said = await pressExpandMore(db, at, info);
  assert.match(said, /Pressed Expand Companies on GMG Apps test/);
  assert.equal(tables[LEAD_LISTS][REC][F.engineAction], 'Expand Companies', 'the normal Engine Action press');
  assert.equal(tables[LEAD_LISTS][REC][F.expansionTarget], info.target);
  const p = (await db.query(`SELECT state, ladder FROM campaign_plans WHERE lead_list_rec=$1`, [REC])).rows[0];
  assert.equal(p.state, 'expand');
  assert.equal(p.ladder.ended, undefined, 'the ladder is open again');
  assert.equal(p.ladder.target, info.target);
  assert.ok(p.ladder.approvedTo >= info.target);
  assert.equal(p.ladder.rungs.length, 1, 'the measured rung is kept');
  // Pressed again while the press is pending: refused (one press at a time).
  const again = await expandMoreInfo(db, at, REC);
  assert.match(String(again.blocked), /an Engine Action is already pressed/);
});

test('guards: a plan with the client is not moved (unless --list-only); no plan needs a target; a target at or below the list; sample not approved', { skip }, async () => {
  await addPlan('client_review');
  const at = memAirtable(tables);
  const b = await expandMoreInfo(db, at, REC, { target: 9_400 });
  assert.match(String(b.blocked), /"client_review" \(past approval 2 \/ with the client\): not moved\. Use --list-only/);
  const lo = await expandMoreInfo(db, at, REC, { target: 9_400, listOnly: true });
  assert.equal(lo.blocked, null); assert.equal(lo.plan?.rewind, false);
  await pressExpandMore(db, at, lo);
  assert.equal((await db.query(`SELECT state FROM campaign_plans WHERE lead_list_rec=$1`, [REC])).rows[0].state, 'client_review', 'never moved');
  await db.query(`DELETE FROM campaign_plans WHERE lead_list_rec=$1`, [REC]);
  tables[LEAD_LISTS][REC][F.engineAction] = null;
  assert.match(String((await expandMoreInfo(db, at, REC)).blocked), /give a target/);
  assert.match(String((await expandMoreInfo(db, at, REC, { target: 2_000 })).blocked), /already has 2,493 usable companies/);
  assert.match(expandMoreText(await expandMoreInfo(db, at, REC, { target: 9_400 })).join('\n'), /No campaign plan: after Expand, press Find Contacts and then Verify and Finalize/);
  tables[LEAD_LISTS][REC][F.sampleApproved] = false;
  assert.match(String((await expandMoreInfo(db, at, REC, { target: 9_400 })).blocked), /sample is not approved/);
});

test('leadlist.tune on the saved GMG filters: counts + at most 3 samples; the App Store / Google Play variant wins and becomes the list\'s filters (old ones kept in the result); a re-run pays nothing again', { skip }, async () => {
  const { serveAirtable } = await import('./fakes/airtableMem.js');
  const { runOnce } = await import('../src/worker.js');
  const { getJob } = await import('../src/queue.js');
  const { loadConfig } = await import('../src/config.js');
  const http = await import('node:http');
  const GMG = { phrase_match: ['mobile game studio', 'mobile game developer', 'consumer mobile app', 'mobile games publisher'], country: ['US', 'GB'], revenue_range: '0,100000', employee_range: '1,500',
    negate_sub_industry: ['MARKETING/MARKETING_AGENCY', 'GAMBLING/ONLINE_CASINO'], icp_text: 'Mobile game studios and consumer app makers', relevance: 'MAX_COVERAGE', exclude_leadgen: true };
  tables[LEAD_LISTS][REC][F.filtersJson] = JSON.stringify(GMG);
  tables[LEAD_LISTS][REC][F.icp] = 'US/UK Mobile Apps & Games, $10M+, 11-200 Empl';
  const queries: URLSearchParams[] = [];
  const row = (i: number, dir: boolean) => ({ domain: `${dir ? 'appdir' : 'studio'}${i}.com`, name: dir ? `App Directory ${i}` : `Studio ${i}`, description: dir ? 'Online directory of mobile apps.' : 'Mobile game studio; get our games on the App Store and Google Play.' });
  const disco = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); res.setHeader('content-type', 'application/json');
    const ph = u.pathname === '/v1/count' ? (u.searchParams.get('phrase_match') ?? '') : u.searchParams.getAll('phrase_match').join(',');
    if (u.pathname === '/v1/count') return res.end(JSON.stringify({ count: ph.includes('app store') ? (ph.includes('our app') ? 60_000 : 12_122) : 31_854 }));
    if (u.pathname === '/v1/discover') { queries.push(u.searchParams); const n = Number(u.searchParams.get('max_records')); return res.end(JSON.stringify(Array.from({ length: n }, (_, i) => row(i, !ph.includes('app store') && i % 2 === 1)))); }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => disco.listen(0, () => r()));
  const mem = memAirtable(tables); const srv = await serveAirtable(mem);
  try {
    const cfg = { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url } as NodeJS.ProcessEnv), dryRun: false, liveStages: [], airtableApiKey: 'k', airtableBaseId: 'appTest', airtableBaseUrl: srv.url,
      discoLikeApiKey: 'k', discoLikeBaseUrl: `http://127.0.0.1:${(disco.address() as any).port}` };
    const go = async (requestId: string) => {
      const q = await enqueue(db, { kind: 'leadlist.tune', recordId: REC, input: { target: 31_854 }, requestId, dryRun: false, maxAttempts: 2, deadlineMs: 60_000 });
      for (let i = 0; i < 10; i++) { await runOnce(db, cfg); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
      throw new Error('did not settle');
    };
    const j = await go('tune-1');
    assert.equal(j.job.status, 'succeeded', j.job.error);
    const r = j.job.result;
    assert.equal(r.chosen, 'app-store-broad', JSON.stringify(r.tried.map((t: any) => [t.key, t.count, t.usable])));
    assert.ok(queries.length <= 3, `${queries.length} samples`);
    assert.ok(queries.every((q) => q.get('icp_text') === null && q.get('tech_stack') === null));
    const saved = JSON.parse(String(tables[LEAD_LISTS][REC][F.filtersJson]));
    assert.equal(saved.phrase_match[0], '+app store|google play');
    assert.deepEqual(saved.country, ['US', 'GB'], 'geography kept');
    assert.equal(saved.icp_text, GMG.icp_text, 'the lookalike text stays: lookalikes still go first');
    assert.deepEqual(r.before, GMG, 'the old filters are kept in the job result');
    assert.match(r.message, /^Filters tuned: App Store \/ Google Play on the site required \+ broad app \/ game wording/);
    // Same filters again (the tuned ones are now saved, so the variants differ): the earlier samples are never paid twice.
    tables[LEAD_LISTS][REC][F.filtersJson] = JSON.stringify(GMG);
    const before = queries.length;
    const again = await go('tune-2');
    assert.equal(again.job.status, 'succeeded', again.job.error);
    assert.equal(queries.length, before, 'receipts on the list: no sample paid again');
  } finally { srv.close(); disco.close(); }
});
