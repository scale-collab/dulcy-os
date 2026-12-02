// Requirements are filters (Alex 2026-12-02): "requirements should always be filters". Human Marketing's plan 9 brief
// "US Shopify DTC Brands, $5M-$30M Rev, 1,000+ Reviews, Active Meta Ads": Shopify (hard) becomes a DiscoLike tech_stack
// filter; Meta ads and 1,000+ reviews are soft (counted, nobody cut); a hard requirement DiscoLike can't filter is
// checked per company with DiscoGen before contacts; the cards show only real requirements; requirements-recheck fixes a
// list built before the rule. Plus the leftover old rate phrasings in Atlas's take. Fake data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type pg from 'pg';
import { createPool, migrate } from '../src/db/pool.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { loadConfig, type Config } from '../src/config.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { memAirtable, serveAirtable, type MemAirtable } from './fakes/airtableMem.js';
import { F, LEAD_LISTS } from '../src/airtable/bridge.js';
import { countFilters } from '../src/leadlist/filters.js';
import { checkSignals } from '../src/leadlist/signals.js';
import { discoGenVerdicts, employeeRange, filterRequires, lockedKeys, planRequirements, planSize, requirementFrom, requirementResults, requirementsFromText, requirementsLine, revenueRange, vendorVerdicts, withRequirementFilters, withSizeFilters } from '../src/leadlist/requirements.js';
import { rowDomain, splitFinal, REMOVED_TAB } from '../src/stages/requirementsCheck.js';
import { withRequirementsLine, takeText, planReqs } from '../src/agents/campaignPlan.js';
import { rewriteOldRates, perfLines, pool } from '../src/campaign/perfText.js';

const HUMAN_BRIEF = 'US Shopify DTC Brands, $5M-$30M Rev, 1,000+ Reviews, Active Meta Ads';

// ---------- 1. Requirement detection: required vs merely mentioned ----------
test('requirement detection: Human\'s brief → Shopify hard, Meta ads + 1,000+ reviews soft; a mere mention is nothing', () => {
  const r = planRequirements({ brief: HUMAN_BRIEF, plan: { targeting: 'US DTC e-commerce brands selling on Shopify with $5M-$30M revenue' } });
  assert.deepEqual(r.map((x) => [x.key, x.label, x.hard, x.filterable]), [['meta_pixel', 'Meta pixel', false, true], ['shopify', 'Shopify', true, true], ['reviews', '1,000+ reviews', false, false]]);
  assert.equal(r.find((x) => x.key === 'reviews')!.min, 1000);
  // Scroll Stop Sports (Alex: Shopify is not a requirement there, the word was only mentioned).
  assert.deepEqual(requirementsFromText('Sports and fitness brands that post short videos; many sell through Shopify or Amazon'), [], 'a bare mention is not a requirement');
  assert.deepEqual(requirementsFromText('DTC brands, not Shopify stores'), [], 'negated');
  assert.deepEqual(requirementsFromText('Fitness apparel brands (e.g. Shopify brands like Gymshark)'), [], 'an example');
  assert.deepEqual(requirementsFromText('US apparel brands; exclude brands on Shopify'), [], 'an exclusion');
  assert.deepEqual(requirementsFromText('Sports brands. They are not running Meta ads yet'), [], 'a negated signal');
  // "must" makes a softer signal hard.
  assert.equal(requirementsFromText('Skincare brands that must have 1,000+ reviews').find((x) => x.key === 'reviews')?.hard, true);
  // The angles, the campaign name and the ICP are never read (only the brief, the changes and the targeting).
  assert.deepEqual(planReqs({ brief: 'Sports brands in the US', plan: { targeting: 'US sports brands', icp: 'brands on Shopify', campaign_name: '[Scroll Stop] Shopify sports', angles: [{ name: 'Shopify', tests: 'USP', hypothesis: 'Shopify brands' }] } as any }), []);
});

test('requirement detection: the planner\'s own list wins (even empty); its hard / filterable tags are kept, never a made-up filter', () => {
  const own = planRequirements({ brief: HUMAN_BRIEF, plan: { requirements: [{ text: 'Shopify store', hard: true, filterable: true }, { text: '1,000+ reviews', hard: false, filterable: true }, { text: 'sells physical products', hard: true, filterable: true }] } });
  assert.deepEqual(own.map((x) => [x.key, x.hard, x.filterable, x.kind]), [['shopify', true, true, 'tech'], ['reviews', false, false, 'reviews'], ['other_sells_physical_products', true, false, 'other']], 'reviews and "other" are never filterable, whatever the planner says');
  assert.deepEqual(planRequirements({ brief: HUMAN_BRIEF, plan: { requirements: [] } }), [], 'the planner looked and found none');
  assert.equal(requirementFrom('Active Meta ads')!.hard, false);
  assert.equal(requirementFrom('Shopify brands')!.hard, true);
});

// ---------- 2. tech_stack in the filters and in the TAM count ----------
test('filters: a hard technology goes into tech_stack as "+<vendor domain>" (required); soft ones never narrow the search', () => {
  const reqs = planRequirements({ brief: HUMAN_BRIEF, plan: null });
  const f = withRequirementFilters({ country: ['US'], phrase_match: ['dtc'] }, reqs);
  assert.deepEqual(f.filters.tech_stack, ['+shopify.com']);
  assert.deepEqual(f.added, ['shopify.com']);
  assert.deepEqual(withRequirementFilters({ tech_stack: ['shopify.com', 'klaviyo.com'] }, reqs).filters.tech_stack, ['+shopify.com', 'klaviyo.com'], 'a plain value of the same vendor becomes required');
  assert.equal(withRequirementFilters(f.filters, reqs).added.length, 0, 'never added twice');
  assert.equal(filterRequires({ tech_stack: ['+shopify.com'] }, reqs[1]), true);
  assert.equal(filterRequires({ tech_stack: ['shopify.com'] }, reqs[1]), true, 'one plain value alone is required too');
  assert.equal(filterRequires({ tech_stack: ['shopify.com', 'wix.com'] }, reqs[1]), false, 'several plain values = any of');
  // The free count (Check TAM) counts with it: "+" kept (live 2026-12-02: plain = any of, "+" = all required).
  assert.deepEqual(countFilters(f.filters)?.params.tech_stack, '+shopify.com');
});

test('Check TAM: Shopify required by the filters; the Meta pixel share is counted ON TOP of the required Shopify', async () => {
  const counts: Record<string, unknown>[] = [];
  const specs = planRequirements({ brief: HUMAN_BRIEF, plan: null }).filter((r) => r.kind === 'tech').map((r) => ({ key: r.key, label: r.label, domains: r.domains }));
  const r = await checkSignals(specs, { country: ['US'], tech_stack: ['+shopify.com'] }, 10_464, async (f) => { counts.push(f); return 3_140; });
  assert.deepEqual(r.map((x) => [x.key, x.status, x.pct ?? null]), [['meta_pixel', 'found', 30], ['shopify', 'required', null]]);
  assert.deepEqual(counts.map((c) => c.tech_stack), [['+shopify.com', '+facebook.com']]);
});

test('size: revenue in raw dollars on DiscoLike\'s buckets (a floor snaps down: £15M+ → $10M+); no employee cap unless Alex asks; the n8n misread is removed', () => {
  assert.deepEqual(revenueRange('$10M+ revenue'), { range: '10000000,1000000000+', from: '$10M+ revenue' });
  assert.equal(revenueRange('brands with £15M+ turnover')?.range, '10000000,1000000000+');
  assert.equal(revenueRange('US Shopify DTC Brands, $5M-$30M Rev')?.range, '1000000,100000000');
  assert.equal(revenueRange('revenue of $2M to $8M')?.range, '1000000,10000000');
  assert.equal(revenueRange('revenue, 11-200 employees'), null, 'an employee range is never revenue');
  assert.deepEqual(employeeRange('11-200 employees'), { range: '11,200', from: '11-200 employees' });
  // Scroll Stop: the client's £15M+ turnover (brief); Atlas's own "11-200 employees" is not an employee cap.
  const s = planSize({ brief: 'Consumer tech brands, £15M+ turnover', plan: { targeting: 'Consumer tech brands with $10M+ revenue, 11-200 employees', campaign_name: '[Scroll Stop] Consumer Tech, $10M+ Rev, 11-200 Empl - DiscoLike' } });
  assert.deepEqual([s.revenue, s.employees], ['10000000,1000000000+', undefined]);
  assert.deepEqual(lockedKeys(s), ['employee_range', 'revenue_range']);
  assert.deepEqual(withSizeFilters({ country: ['US'], revenue_range: '0,100000', employee_range: '1,500' }, s).filters, { country: ['US'], revenue_range: '10000000,1000000000+' });
  // Alex asks for a size: it is used exactly.
  assert.equal(planSize({ brief: 'Roofers, 11-50 employees' }).employees, '11,50');
  // No plan behind the list: the misread revenue goes, a real one stays, the employee range is the sentence's.
  assert.deepEqual(withSizeFilters({ revenue_range: '0,100000', employee_range: '11,200' }, { from: [] }, 'DTC brands, revenue, 11-200 employees').filters, { employee_range: '11,200' });
  assert.deepEqual(withSizeFilters({ revenue_range: '1000000,100000000' }, { from: [] }, 'online stores').filters, { revenue_range: '1000000,100000000' }, 'the e-commerce default stays');
});

// ---------- 3. The verdicts (DiscoGen, DiscoLike vendor data) ----------
test('verdicts: a review count decides 1,000+ (never "yes" without a number); vendor data decides a technology; missing = unknown', () => {
  const rev = requirementFrom('1,000+ reviews')!;
  const v = discoGenVerdicts(rev, ['a.com', 'b.com', 'c.com', 'd.com', 'e.com'], { status: 'completed', results: {
    'a.com': JSON.stringify({ MEETS: 'yes', VALUE: '1,284 reviews', SOURCE: 'https://a.com/pages/reviews' }),
    'b.com': { MEETS: 'yes', VALUE: '412', SOURCE: 'https://b.com' },
    'c.com': { MEETS: 'unknown', VALUE: '', SOURCE: '' },
    'd.com': { MEETS: 'yes', VALUE: 'lots of happy customers' },
  } });
  assert.deepEqual(v.map((x) => [x.domain, x.verdict]), [['a.com', 'pass'], ['b.com', 'fail'], ['c.com', 'unknown'], ['d.com', 'unknown'], ['e.com', 'unknown']]);
  const shop = requirementFrom('Shopify brands')!;
  const t = vendorVerdicts(shop, ['a.com', 'b.com', 'c.com'], [{ domain: 'a.com', vendors: ['cdn.shopify.com', 'klaviyo.com'] }, { domain: 'b.com', vendors: ['wix.com'] }]);
  assert.deepEqual(t.map((x) => [x.domain, x.verdict]), [['a.com', 'pass'], ['b.com', 'fail'], ['c.com', 'unknown']]);
});

// ---------- 4. Card lines: only real requirements ----------
test('cards: "Required (filter)" / "Checked: X of Y companies match" / soft counts / "Can\'t check: why"; Scroll Stop\'s stale Shopify line goes away', () => {
  const reqs = planRequirements({ brief: HUMAN_BRIEF, plan: null });
  const filters = { tech_stack: ['+shopify.com'] };
  const one = requirementResults(reqs, { filters, stage: 1 });
  assert.equal(requirementsLine(one), "Requirements: Meta pixel: counted per company before contacts (not a filter; nobody is cut for it) · Shopify: Required (filter) · 1,000+ reviews: counted per company before contacts (not a filter; nobody is cut for it)");
  const two = requirementResults(reqs, { filters, stage: 2, checks: { meta_pixel: { pass: 1240, fail: 5600, unknown: 193, cut: 0 }, reviews: { pass: 2100, fail: 3900, unknown: 1033, cut: 0 } } });
  assert.equal(requirementsLine(two), "Requirements: Meta pixel: 1,240 of 7,033 companies (193 can't be verified) · Shopify: Required (filter) · 1,000+ reviews: 2,100 of 7,033 companies (1,033 can't be verified)");
  // An older list (Shopify not in its filters): checked per company, the fails cut.
  const old = requirementResults(reqs.filter((r) => r.hard), { filters: { country: ['US'] }, stage: 2, checks: { shopify: { pass: 6200, fail: 700, unknown: 133, cut: 700 } } });
  assert.equal(requirementsLine(old), "Requirements: Shopify: Required · Checked: 6,200 of 7,033 companies match · 700 don't (cut) · 133 can't be verified (kept, marked)");
  assert.match(requirementsLine(requirementResults(reqs.filter((r) => r.hard), { filters: null, stage: 2 })), /^Requirements: Shopify: Can't check: not in this list's filters and its companies were not checked yet \(requirements-recheck\)$/);
  const hardReviews = requirementResults([requirementFrom('must have 1,000+ reviews')!], { stage: 1 });
  assert.equal(requirementsLine(hardReviews), "Requirements: 1,000+ reviews: Required; can't be filtered, so checked per company with DiscoGen before contacts");
  assert.equal(requirementsLine(requirementResults([], { stage: 2 })), '', 'no requirement: no line');
  // A stored card (Scroll Stop Sports) loses its "Signals checked: Shopify: UNKNOWN" line; a real one replaces it in place.
  const stored = "Atlas's take: x\nCompanies: 900 found → 800 usable (89%) · Good\nSignals checked: Shopify: UNKNOWN (no tech stack data from DiscoLike yet)\nGoal 2,000";
  assert.equal(withRequirementsLine(stored, ''), "Atlas's take: x\nCompanies: 900 found → 800 usable (89%) · Good\nGoal 2,000");
  assert.equal(withRequirementsLine(stored, 'Requirements: Shopify: Required (filter)'), "Atlas's take: x\nCompanies: 900 found → 800 usable (89%) · Good\nRequirements: Shopify: Required (filter)\nGoal 2,000");
});

test('Final tabs: rows split by the company domain (Domain column, else the email domain); removed rows say why', () => {
  assert.equal(rowDomain(['Email', 'Domain'], ['a@x.com', 'https://www.Shop.com/']), 'shop.com');
  assert.equal(rowDomain(['Email', 'Name'], ['a@Brand.co', 'A']), 'brand.co');
  const s = splitFinal([['Email', 'Domain'], ['a@a.com', 'a.com'], ['b@b.com', 'b.com'], ['', '']], new Map([['b.com', 'Requirement not met: Shopify']]));
  assert.deepEqual(s, { kept: [['Email', 'Domain'], ['a@a.com', 'a.com']], removed: [['b@b.com', 'b.com', 'Requirement not met: Shopify']] });
});

// ---------- 5. The leftover old rate phrasings (Atlas's take) and the two-number results ----------
test('old rates: "current 0.10%" and "hit 0.28% on 719" become emails per interested; reply, bounce, open and "of replies" are never a per-email rate', () => {
  assert.equal(rewriteOldRates("This should beat Human's current 0.10%."), "This should beat Human's current 1 interested per 1,000 emails.");
  assert.equal(rewriteOldRates('the generic version hit 0.28% on 719 before bounce passed 4.95%'), 'the generic version got 1 interested per 357 emails (2 of 719) before bounce passed 4.95%', 'counts derivable: 0.28% of 719 = 2');
  assert.equal(rewriteOldRates('the direct version hit 0.33% on 700 sent'), 'the direct version got 1 interested per ~303 emails on 700 sent', 'not derivable (0.33% of 700 = 2.31): an estimate, marked ~');
  assert.equal(takeText("This should beat Human's current 0.10%… the generic version hit 0.28% on 719 before bounce passed 4.95%."),
    "This should beat Human's current 1 interested per 1,000 emails… the generic version got 1 interested per 357 emails (2 of 719) before bounce passed 4.95%.");
  for (const keep of ['Reply rate was 1.8% on 900 sent', 'bounce at 1.2% is fine', 'open rate is 1.5%', 'reply rate 4.2% (12 of 286)', 'it grew to 1.5%'])
    assert.equal(rewriteOldRates(keep), keep, keep);
  // Interested % of replies is not shown as a result any more (Alex 2026-12-02): counts when given, else the % goes.
  assert.equal(rewriteOldRates('Skincare Generic hit 34% of replies interested.'), 'Skincare Generic got interested replies.');
  assert.equal(rewriteOldRates('Skincare Generic hit 34% of replies interested (12 of 35).'), 'Skincare Generic got 12 of 35 replies interested.');
  assert.equal(rewriteOldRates('12% of replies interested (target 15%) on Direct'), 'interested replies on Direct');
  // The shown results: two numbers only.
  assert.deepEqual(perfLines(pool([{ sent: 10_000, interested: 40, replies: 300, meetings: 10 }]), { perInterested: 588, perMeeting: 3400 }), ['1 interested per 250 emails (agency: 1 per 588)', '1 meeting per 1,000 emails (agency: 1 per 3,400)']);
});

// ---------- 6. The check stage and requirements-recheck (DB) ----------
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const LIST = 'recReqCheckList01';
const SHEET = '1ReqCheckSheetAbcdefghijklmnop';
let db: pg.Pool; let google: FakeGoogle; let server: http.Server; let mem: MemAirtable; let airtable: { url: string; close: () => void };
const dl = { url: '', appends: 0, appendDomains: [] as string[], submits: 0, polls: 0, vendors: {} as Record<string, string[]>, reviews: {} as Record<string, unknown> };
const DOMAINS = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com', 'f.com'];

function cfg(over: Partial<Config> = {}): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv), googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url,
    discoLikeApiKey: 'k', discoLikeBaseUrl: dl.url, airtableApiKey: 'at-key', airtableBaseId: 'appTest', airtableBaseUrl: airtable.url, dryRun: false, liveStages: [], ...over };
}
async function run(input: Record<string, unknown>, id: string) {
  const q = await enqueue(db, { kind: 'leadlist.requirements', recordId: LIST, dryRun: false, input, requestId: `req-test:${id}:${Date.now()}`, maxAttempts: 5, deadlineMs: 60_000 });
  for (let i = 0; i < 30; i++) {
    await runOnce(db, cfg());
    const j = await getJob(db, q.job.id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await db.query(`UPDATE jobs SET run_after=now() WHERE id=$1 AND status='queued'`, [q.job.id]);
  }
  throw new Error('did not settle');
}
async function seed(brief: string, plan: Record<string, unknown> = { campaign_name: 'Human test', targeting: 'US DTC brands' }) {
  await db.query(`DELETE FROM campaign_plans WHERE trigger_key='req-test'`);
  const id = (await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, plan, lead_list_rec, brief) VALUES ('req-test','recWsReqTest00001','Human','approval2',$1,$2,$3) RETURNING id`, [JSON.stringify(plan), LIST, brief])).rows[0].id;
  return Number(id);
}

before(async () => {
  google = await startFakeGoogle();
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const u = new URL(req.url ?? '/', 'http://x');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && u.pathname === '/v1/append') {
      dl.appends++;
      assert.equal(u.searchParams.get('dataset'), 'vendors');
      const domains = (/domain\r?\n([\s\S]*?)\r?\n--/.exec(body)?.[1] ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      dl.appendDomains.push(...domains);
      return res.end(JSON.stringify(domains.filter((d) => dl.vendors[d]).map((d) => ({ domain: d, vendors: dl.vendors[d] }))));
    }
    if (req.method === 'POST' && u.pathname === '/v1/discogen/process') { dl.submits++; return res.end(JSON.stringify({ task_id: `dg-${dl.submits}` })); }
    if (u.pathname.startsWith('/v1/discogen/status/')) { dl.polls++; return res.end(JSON.stringify({ status: 'completed', results: dl.reviews })); }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  dl.url = `http://127.0.0.1:${(server.address() as any).port}`;
  mem = memAirtable({});
  airtable = await serveAirtable(mem);
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { google.close(); server.close(); airtable.close(); if (!skip) { await db.query(`DELETE FROM campaign_plans WHERE trigger_key='req-test'`); await db.end(); } });
beforeEach(async () => {
  Object.assign(dl, { appends: 0, appendDomains: [], submits: 0, polls: 0,
    vendors: { 'a.com': ['shopify.com', 'facebook.com'], 'b.com': ['cdn.shopify.com'], 'c.com': ['wix.com', 'facebook.com'], 'd.com': ['squarespace.com'], 'e.com': ['shopify.com'] },
    reviews: { 'a.com': { MEETS: 'yes', VALUE: '2,410' }, 'b.com': { MEETS: 'no', VALUE: '85' }, 'c.com': { MEETS: 'yes', VALUE: '1,050' }, 'd.com': { MEETS: 'unknown', VALUE: '' } } });
  mem.tables[LEAD_LISTS] = { [LIST]: { [F.filtersJson]: JSON.stringify({ country: ['US'], phrase_match: ['dtc'] }), [F.sheetLink]: `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, [F.sourceCount]: 10, [F.companyGood]: 6, [F.leads]: 9, [F.finalDirect]: 5, [F.finalGeneric]: 4 } };
  google.written[SHEET] = {
    'Final Direct': [['Email', 'First Name', 'Domain'], ['ann@a.com', 'Ann', 'a.com'], ['bob@b.com', 'Bob', 'b.com'], ['cy@c.com', 'Cy', 'c.com'], ['dee@d.com', 'Dee', 'd.com'], ['flo@f.com', 'Flo', 'f.com']],
    'Final Generic': [['Email', 'First Name', 'Domain'], ['info@c.com', '', 'c.com'], ['hi@c.com', '', 'c.com'], ['team@d.com', '', 'd.com'], ['shop@e.com', '', 'e.com']],
  };
  if (skip) return;
  for (const t of ['lead_companies', 'lead_contacts', 'lead_requirement_checks', 'lead_requirement_notes']) await db.query(`DELETE FROM ${t} WHERE list_id=$1`, [LIST]);
  await db.query(`DELETE FROM jobs WHERE record_id=$1`, [LIST]);
  await db.query(`DELETE FROM receipts WHERE receipt_key LIKE $1`, [`rec:leadlist.requirements:${LIST}:%`]);
  for (const [i, d] of DOMAINS.entries()) await db.query(`INSERT INTO lead_companies (list_id, domain, tier, data, batch) VALUES ($1,$2,$3,$4,1)`, [LIST, d, i % 2 ? 'Tier 2' : 'Tier 1', JSON.stringify({ name: d.split('.')[0].toUpperCase() })]);
  await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ($1,'cy@c.com','c.com','Tier 1','{}',1), ($1,'dee@d.com','d.com','Tier 1','{}',1)`, [LIST]);
});

test('requirements-recheck dry run (Human\'s list): Shopify checked (hard), Meta + reviews counted only; prints what it would remove with before / after; nothing changes', { skip }, async () => {
  const planId = await seed(HUMAN_BRIEF);
  const j = await run({ planId, mode: 'recheck', apply: false }, 'dry');
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const r = j.job.result;
  assert.equal(dl.appends, 1, 'one DiscoLike vendor call for both technologies');
  assert.deepEqual(dl.appendDomains, DOMAINS);
  assert.equal(dl.submits, 1, 'one DiscoGen task for the reviews (6 companies)');
  const lines = String(r.message).split('\n');
  assert.deepEqual(lines, [
    "Meta pixel (counted only, not a filter, nobody cut): 2 of 6 companies · 1 can't be verified",
    "Shopify: 3 of 6 checked companies match · 2 don't → would remove 2 companies (5 leads) · 1 can't be verified (kept, marked)",
    "1,000+ reviews (counted only, not a filter, nobody cut): 2 of 6 companies · 3 can't be verified",
    'Before: 6 usable companies, 9 leads → after: 4 companies, 4 leads.',
    'Nothing changed on the list.',
  ]);
  assert.deepEqual([r.wouldCut, r.wouldRemoveLeads, r.usableAfter, r.leadsAfter], [2, 5, 4, 4]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM lead_companies WHERE list_id=$1 AND tier='Cut'`, [LIST])).rows[0].n, 0, 'no company cut');
  assert.equal(google.written[SHEET]['Final Direct'].length, 6, 'the sheet is untouched');
  assert.equal(mem.tables[LEAD_LISTS][LIST][F.companyGood], 6);

  // --yes: the stored checks are used (nothing paid again); c.com and d.com fail Shopify and leave the Final tabs.
  const y = await run({ planId, mode: 'recheck', apply: true }, 'yes');
  assert.equal(y.job.status, 'succeeded', y.job.error);
  assert.equal(dl.appends, 1, 'never paid twice'); assert.equal(dl.submits, 1, 'never paid twice');
  assert.deepEqual((await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 AND tier='Cut' ORDER BY domain`, [LIST])).rows.map((x) => x.domain), ['c.com', 'd.com']);
  assert.deepEqual((await db.query(`SELECT email FROM lead_contacts WHERE list_id=$1 AND tier='Cut' ORDER BY email`, [LIST])).rows.map((x) => x.email), ['cy@c.com', 'dee@d.com']);
  assert.deepEqual(google.written[SHEET]['Final Direct'].map((x) => x[0]), ['Email', 'ann@a.com', 'bob@b.com', 'flo@f.com']);
  assert.deepEqual(google.written[SHEET]['Final Generic'].map((x) => x[0]), ['Email', 'shop@e.com']);
  const removed = google.written[SHEET][REMOVED_TAB];
  assert.deepEqual(removed[0], ['Email', 'First Name', 'Domain', 'Tab', 'Removed because']);
  assert.deepEqual(removed.slice(1).map((x) => [x[0], x[3], x[4]]), [['cy@c.com', 'Final Direct', 'Requirement not met: Shopify'], ['dee@d.com', 'Final Direct', 'Requirement not met: Shopify'],
    ['info@c.com', 'Final Generic', 'Requirement not met: Shopify'], ['hi@c.com', 'Final Generic', 'Requirement not met: Shopify'], ['team@d.com', 'Final Generic', 'Requirement not met: Shopify']]);
  const ll = mem.tables[LEAD_LISTS][LIST];
  assert.deepEqual([ll[F.companyGood], ll[F.companyBad], ll[F.companyFitRate], ll[F.finalDirect], ll[F.finalGeneric], ll[F.leads]], [4, 6, 0.4, 3, 1, 4], 'Companies: 10 found → 4 usable; Final leads 4');
  assert.match(String(y.job.result.message), /Final tabs rewritten; 5 leads moved to "Removed \(requirements\)"\./);
  // f.com had no vendor data: kept and marked.
  assert.deepEqual((await db.query(`SELECT signals FROM lead_companies WHERE list_id=$1 AND domain='f.com'`, [LIST])).rows[0].signals, ['Not verified: Shopify']);
});

test('pipeline (before contacts): a hard requirement DiscoLike can\'t filter is checked with DiscoGen, its fails cut, the usable count updated; the filtered one needs nothing', { skip }, async () => {
  mem.tables[LEAD_LISTS][LIST][F.filtersJson] = JSON.stringify({ country: ['US'], tech_stack: ['+shopify.com'] });
  const planId = await seed('Shopify brands (skincare) that must have 1,000+ reviews');
  const j = await run({ planId, mode: 'pipeline' }, 'pipe');
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(dl.appends, 0, 'Shopify is in the filters: no vendor check');
  assert.equal(dl.submits, 1);
  assert.deepEqual((await db.query(`SELECT domain FROM lead_companies WHERE list_id=$1 AND tier='Cut'`, [LIST])).rows.map((x) => x.domain), ['b.com'], '85 reviews: cut; unknown kept');
  assert.equal(mem.tables[LEAD_LISTS][LIST][F.companyGood], 5, 'Companies: … → 5 usable');
  assert.match(String(j.job.result.message), /^1,000\+ reviews: 2 of 6 checked companies match · 1 don't → removed 1 companies · 3 can't be verified \(kept, marked\)\nShopify: required by the company filters \(every company has it\); nothing to check/);
  // The card line, from what was stored.
  const { cardRequirements } = await import('../src/agents/campaignPlan.js');
  const p = (await db.query(`SELECT brief, plan_feedback, plan, lead_list_rec FROM campaign_plans WHERE id=$1`, [planId])).rows[0];
  assert.equal(requirementsLine(await cardRequirements(db, p, 2, { filters: { tech_stack: ['+shopify.com'] } })), "Requirements: Shopify: Required (filter) · 1,000+ reviews: Required · Checked: 2 of 6 companies match · 1 don't (cut) · 3 can't be verified (kept, marked)");
  // A list whose plan has no requirement: nothing to do, nothing paid.
  const none = await seed('US sports brands');
  const n = await run({ planId: none, mode: 'pipeline' }, 'none');
  assert.equal(n.job.result.message, 'No requirements in this plan: nothing to check.');
});
