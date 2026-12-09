// Campaign build tests: rules, plus the stage end to end against fake EmailBison + Google.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { PermanentError } from '../src/errors.js';
import { mergeTags, validateCopy, prepareLeads, senderCap, inboxTarget, defaultSchedule, cleanCompany } from '../src/campaign/rules.js';
import { splitSenders } from '../src/airtable/campaignBuild.js';
import { setConfirmRecheckMs } from '../src/stages/campaignBuild.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import { startFakeBison, type FakeBison, fakeOwnKeys } from './fakes/bison.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recCCCCCCCCCCCCCC';
const SHEET = '1QYLOeUxwDXunQm_KMEYKB_7jW7l47ZQJ8wVVtCZBUd8';
let db: Db;
let google: FakeGoogle;
let bison: FakeBison;

const HEADER = ['Email', 'Verification Provider', 'Verification Status', 'First Name', 'Last Name', 'Company', 'Domain', 'LinkedIn URL', 'Country', 'City', 'Email Type', 'Verification Path', 'Source Version'];
const row = (e: string, first: string, company: string, city = 'Austin') => [e, 'MillionVerifier', 'Good', first, 'Lee', company, 'acme.com', 'linkedin.com/in/x', 'US', city, 'direct', 'MillionVerifier valid', 'mv2-x'];
const TAB = [HEADER, row('ann@acme.com', 'Ann', 'Acme Roofing LLC'), row('bo@beta.com', 'Bo', 'Beta, Inc.'), row('ANN@acme.com', 'Ann', 'Acme Roofing LLC'), row('cy@gamma.com', '', 'Gamma Corp')];
const STEPS = [
  { subject: '{quick|short} question', body: 'Hi {FIRST_NAME},\nsaw {COMPANY} in {CITY}.\nWorth a chat?', variants: [{ subject: 'idea for {COMPANY}', body: 'Hey {FIRST_NAME},\nquick idea.' }] },
  { subject: '', body: 'Following up.' },
];

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url,
    emailBisonKeys: { dulcy: bison.key, ...fakeOwnKeys() }, emailBisonBaseUrl: bison.url, bisonPollMs: 5, dryRun: true, liveStages: ['campaign.build'], ...over,
  };
}
const input = (over: Record<string, unknown> = {}) => ({
  name: 'ENGINE TEST - Direct Emails', workspace: 'dulcy', outputType: 'direct', steps: STEPS,
  source: { sheetId: SHEET }, expectedLeads: 3, senderEmailIds: ['11'], ...over,
});
const queue = (over: Record<string, unknown> = {}, dryRun = false) => enqueue(db, { kind: 'campaign.build', recordId: REC, dryRun, input: input(over), maxAttempts: 5, deadlineMs: 60_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(c: Config, id: number, max = 60) {
  for (let i = 0; i < max; i++) {
    await runOnce(db, c);
    const j = await getJob(db, id);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await db.query(`UPDATE jobs SET run_after = now() WHERE id = $1 AND status = 'queued'`, [id]); // skip retry backoff in tests
    await sleep(8);
  }
  throw new Error('job did not settle');
}

before(async () => { setConfirmRecheckMs(0); google = await startFakeGoogle(); bison = await startFakeBison(); if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { google.close(); bison.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  Object.assign(bison, { campaigns: [], leadLists: [], calls: [], createThen500: false, uploadThen500: false, processAfterChecks: 0, failRowsOnImport: 0, skipRowsOnImport: 0, underReportOnImport: 0, resetLimitsOnSenderAttach: false, customVariables: new Set(['domain']), workspaceSenders: ['11', '12', '13'], currentTeam: 2, otherToolSwitches: false, switches: 0, inSequenceElsewhere: new Set(), forcedParallel: false });
  bison.senderStatus = () => 'connected';
  bison.senderEmail = (id) => `sender${id}@dulcy-mail.com`;
  google.tabs = { 'Final Direct': TAB.map((r) => [...r]) };
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
});

// ---------- rules ----------
test('merge tags: real tags only, never spintax groups', () => {
  assert.deepEqual(mergeTags(STEPS).sort(), ['CITY', 'COMPANY', 'FIRST_NAME']);
});

test('generic copy: the "Hi {FIRST_NAME}," line is removed; any other {FIRST_NAME} is refused', () => {
  const g = validateCopy([{ subject: 'hello', body: 'Hi {FIRST_NAME},\nquick note.' }], 'generic');
  assert.equal(g[0].body, 'quick note.');
  assert.throws(() => validateCopy([{ subject: 'x', body: 'Thanks {FIRST_NAME} for reading' }], 'generic'), PermanentError);
  assert.throws(() => validateCopy([], 'direct'), PermanentError);
  assert.throws(() => validateCopy(Array(5).fill({ subject: 's', body: 'b' }), 'direct'), PermanentError);
});

test('leads: dedupe, company clean-up, first-name fallback, attribution, copy columns must exist', () => {
  const p = prepareLeads(TAB, { campaignId: 77, outputType: 'direct', tags: ['FIRST_NAME', 'CITY'] });
  assert.equal(p.rows.length, 3);
  assert.equal(p.droppedDuplicate, 1);
  const col = (n: string) => p.headers.indexOf(n);
  assert.deepEqual(p.rows.map((r) => r[col('company')]), ['Acme Roofing', 'Beta', 'Gamma']);
  assert.equal(p.rows[2][col('first_name')], 'Gamma', 'empty first name falls back to the company');
  assert.ok(p.headers.includes('DULCY_VERIFICATION_77') && p.headers.includes('CITY') && !p.headers.includes('Country'));
  assert.throws(() => prepareLeads(TAB, { campaignId: 1, outputType: 'direct', tags: ['PHONE'] }), /no such column/);
  assert.throws(() => prepareLeads(TAB, { campaignId: 1, outputType: 'direct', tags: ['Country'] }), /blocked/);
  const bad = [HEADER, ['x@y.com', 'MillionVerifier', 'Risky', 'X', 'Y', 'Z', 'z.com', '', '', '', 'direct', '', '']];
  assert.throws(() => prepareLeads(bad, { campaignId: 1, outputType: 'direct', tags: [] }), /not verified Good/);
  const emptyCity = TAB.map((r, i) => (i === 1 ? r.map((v, k) => (TAB[0][k] === 'City' ? '' : v)) : r));
  assert.throws(() => prepareLeads(emptyCity, { campaignId: 1, outputType: 'direct', tags: ['CITY'] }), /\{CITY\} \(empty for 1 lead\)/, 'a used variable must be filled for every lead');
  const gen = prepareLeads(TAB, { campaignId: 1, outputType: 'generic', tags: [] });
  assert.equal(gen.rows[0][gen.headers.indexOf('first_name')], 'Acme Roofing', 'generic first name = company');
});

test('company names: ALL CAPS gets normal capitalisation; mixed case and acronyms are kept (Alex, 2026-11-24)', () => {
  assert.equal(cleanCompany('APPLE'), 'Apple');
  assert.equal(cleanCompany('ACME ROOFING LLC'), 'Acme Roofing');
  assert.equal(cleanCompany('THE HONEST KITCHEN, INC.'), 'The Honest Kitchen');
  assert.equal(cleanCompany('ABC PLUMBING AND HEATING'), 'ABC Plumbing and Heating');
  assert.equal(cleanCompany('PET SUPPLY PLUS'), 'Pet Supply Plus');
  assert.equal(cleanCompany("O'NEIL'S PET FOOD"), "O'neil's Pet Food");
  assert.equal(cleanCompany('eBay'), 'eBay', 'mixed case kept');
  assert.equal(cleanCompany('Open Farm Pet'), 'Open Farm Pet');
  assert.equal(cleanCompany('IBM'), 'IBM', 'short all-caps name kept');
  assert.equal(cleanCompany('BARK'), 'Bark');
});

test('small rules: sender cap, stable schedule, company names', () => {
  assert.equal(senderCap(3000, 2, 15), 100);
  assert.equal(senderCap(3, 2, 15), 1);
  assert.deepEqual(defaultSchedule('recA'), defaultSchedule('recA'));
  assert.match(defaultSchedule('recA').start_time, /^08:\d\d$/);
  assert.equal(cleanCompany('Smith & Sons, L.L.C.'), 'Smith & Sons');
});

// ---------- stage ----------
test('dry-run: checks the list and reports the plan; nothing is created in EmailBison', { skip }, async () => {
  const q = await queue({}, true);
  const j = await settle(cfg({ liveStages: [] }), q.job.id);
  assert.equal(j.job.status, 'succeeded');
  assert.equal(j.job.result.plan.leads, 3);
  assert.equal(j.job.result.plan.leadsMatchAirtable, true);
  assert.equal(bison.calls.length, 0);
});

test('build: limits EmailBison changes after the inboxes are attached are set again and checked (seen live: 2,500)', { skip }, async () => {
  bison.resetLimitsOnSenderAttach = true;
  const q = await queue({ settings: { max_emails_per_day: 75, max_new_leads_per_day: 60, plain_text: true } });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  const c: any = bison.campaigns[0];
  assert.equal(c.settings.max_emails_per_day, 75);
  assert.equal(c.settings.max_new_leads_per_day, 60);
  assert.equal(c.settings.plain_text, true);
  assert.equal(j.job.result.settingsReapplied, true);
});

test('build: one campaign, sequence + variant, leads checked until processed, exact count, senders verified, not launched', { skip }, async () => {
  bison.processAfterChecks = 2;
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(bison.campaigns.length, 1);
  const c = bison.campaigns[0];
  assert.equal(c.steps.filter((s) => !s.variant).length, 2);
  assert.equal(c.steps.filter((s) => s.variant).length, 1);
  assert.equal(c.steps[0].wait_in_days, 2, 'default 2 days between emails');
  assert.equal(c.steps[1].sent_subject, '{quick|short} question', 'a follow-up with no subject reuses email 1 subject');
  assert.equal(c.steps[1].thread_reply, true);
  assert.equal(c.leads.size, 3);
  assert.deepEqual(c.senders, ['11']);
  assert.equal(j.job.result.launched, false);
  assert.ok(!bison.calls.some((x) => /resume|launch/.test(x)), 'never launches');
  assert.ok(bison.customVariables.has('dulcy_verification_500') && bison.customVariables.has('city'));
});

test('leads already in sequence in another campaign are skipped by EmailBison: reported, not forced, not failed', { skip }, async () => {
  bison.inSequenceElsewhere = new Set(['bo@beta.com']);
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(bison.campaigns[0].leads.size, 2);
  assert.equal(j.job.result.leads.added, 2);
  assert.equal(j.job.result.leads.skippedInOtherCampaigns, 1);
  assert.equal(bison.forcedParallel, false, 'never forces parallel sending');
  assert.match(j.job.result.message, /1 skipped: already in sequence/);
});

test('every lead already in sequence elsewhere: 0 added goes to review', { skip }, async () => {
  bison.inSequenceElsewhere = new Set(['ann@acme.com', 'bo@beta.com', 'cy@gamma.com']);
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /got 0 of 3 leads/);
});

test('re-running the same record never duplicates anything', { skip }, async () => {
  const a = await queue();
  assert.equal((await settle(cfg(), a.job.id)).job.status, 'succeeded');
  const b = await queue();
  assert.equal((await settle(cfg(), b.job.id)).job.status, 'succeeded');
  assert.equal(bison.campaigns.length, 1);
  assert.equal(bison.leadLists.length, 1);
  assert.equal(bison.campaigns[0].steps.length, 3);
});

test('crash after EmailBison created the campaign: the retry finds it by name instead of making a second one', { skip }, async () => {
  bison.createThen500 = true;
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(bison.campaigns.length, 1);
  const r = await db.query(`SELECT error FROM receipts WHERE receipt_key LIKE '%create-campaign'`);
  assert.equal(r.rows[0].error, 'reconciled after an unclear attempt');
});

test('crash after a lead upload was accepted: the retry adopts that import, no second upload', { skip }, async () => {
  bison.uploadThen500 = true;
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(bison.leadLists.length, 1);
  assert.equal(bison.campaigns[0].leads.size, 3);
});

test('a same-name campaign that already exists is never taken over silently', { skip }, async () => {
  bison.campaigns.push({ id: 42, name: 'ENGINE TEST - Direct Emails', leads: new Set(), senders: [], steps: [] });
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'failed');
  assert.match(j.job.error, /already exists .*id 42/);
  assert.equal(bison.campaigns.length, 1);
});

test('lead count differs from Airtable: stops before creating anything', { skip }, async () => {
  const q = await queue({ expectedLeads: 5 });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'failed');
  assert.match(j.job.error, /has 3 uploadable leads but the list record expects 5/);
  assert.equal(bison.campaigns.length, 0);
});

test('too many senders for the leads: stops before creating anything', { skip }, async () => {
  const q = await queue({ senderEmailIds: ['11', '12'] });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'failed');
  assert.match(j.job.error, /most that can be kept busy is 1/);
  assert.equal(bison.campaigns.length, 0);
});

test('an import that silently leaves out a few rows (<= 10%, 0 failed) is accepted and reported (seen live)', { skip }, async () => {
  google.tabs = { 'Final Direct': [HEADER, ...Array.from({ length: 20 }, (_, i) => row(`p${i}@co${i}.com`, `P${i}`, `Co ${i}`))] };
  bison.skipRowsOnImport = 2;
  const j = await settle(cfg(), (await queue({ expectedLeads: 20 })).job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.leads.importReported, 18);
  assert.equal(j.job.result.leads.added, 18);
  assert.equal(bison.leadLists.length, 1, 'never uploaded again');
});

test('import report under-counts but every row reaches the campaign: not a double attach (seen live: 901 reported, 951 added)', { skip }, async () => {
  google.tabs = { 'Final Direct': [HEADER, ...Array.from({ length: 20 }, (_, i) => row(`p${i}@co${i}.com`, `P${i}`, `Co ${i}`))] };
  bison.underReportOnImport = 1;
  const j = await settle(cfg(), (await queue({ expectedLeads: 20 })).job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(j.job.result.leads.importReported, 19);
  assert.equal(j.job.result.leads.added, 20);
  assert.equal(j.job.result.leads.skippedInOtherCampaigns, 0);
});

test('a bigger silent gap still goes to review', { skip }, async () => {
  bison.skipRowsOnImport = 1;
  const j = await settle(cfg(), (await queue()).job.id);
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /sent 3, processed 2/);
});

test('an import with failed rows goes to review with EmailBison\'s reason (no re-upload)', { skip }, async () => {
  bison.failRowsOnImport = 1;
  const q = await queue();
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /failed 1; EmailBison says: First name is a required field/);
  assert.equal(bison.leadLists.length, 1);
});

test('senders: a disconnected sender goes to review after waiting (.info senders are allowed)', { skip }, async () => {
  bison.senderEmail = (id) => `s${id}@outreach.info`;
  bison.senderStatus = () => 'disconnected';
  const q = await queue();
  // Make the 2-minute sender wait limit pass at once.
  const j = await settle(cfg(), q.job.id, 5).catch(async () => {
    await db.query(`UPDATE steps SET output = to_jsonb(0) WHERE step_key = 'wait-start:senders'`);
    return settle(cfg(), q.job.id);
  });
  assert.equal(j.job.status, 'needs_review');
  assert.match(j.job.error, /not connected/);
  assert.doesNotMatch(j.job.error, /\.info/);
});

test('EmailBison error messages are kept (with emails hidden)', { skip }, async () => {
  const { createBisonClient } = await import('../src/providers/emailbison.js');
  const c = createBisonClient({ apiKey: bison.key, baseUrl: bison.url });
  await assert.rejects(c.uploadLeadsCsv('x', { first_name: 'first_name' }, 'first_name\nA\n'), (e: Error) => /HTTP 422 .*l\*\*\*@example\.com/.test(e.message));
});

test('senders by email address: resolved to EmailBison\'s current IDs; unknown addresses stop before attaching', { skip }, async () => {
  const q = await queue({ senderEmailIds: undefined, senderEmails: ['Sender12@dulcy-mail.com'] });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.deepEqual(bison.campaigns[0].senders, ['12']);
  await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  Object.assign(bison, { campaigns: [], leadLists: [] });
  const q2 = await queue({ senderEmailIds: undefined, senderEmails: ['nobody@dulcy-mail.com'] });
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.job.status, 'failed');
  assert.match(j2.job.error, /not in this EmailBison workspace: nobody@dulcy-mail.com \(the workspace has 3 sender inboxes, 3 connected/);
});

test('stale sender IDs: EmailBison refuses and the job fails cleanly with its reason', { skip }, async () => {
  const q = await queue({ senderEmailIds: ['999'] });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'failed');
  assert.match(j.job.error, /sender_email_ids.0 is invalid/);
});

test('2026-12-01 no switching: the build uses workspace 2\'s own key, never a switch call, even while another tool keeps moving the shared key', { skip }, async () => {
  bison.otherToolSwitches = true; bison.keyed = [];
  const j = await settle(cfg(), (await queue({ workspaceId: 2 })).job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal((bison.campaigns[0] as any).team, 2, 'the campaign was created in workspace 2');
  assert.equal(bison.campaigns[0].leads.size, 3);
  assert.equal(bison.switches, 0, 'no switch-workspace call');
  assert.deepEqual(bison.keyed.filter((k) => !k.startsWith('own:2 ')), [], 'every call with the own key');
});

test('2026-12-01 no own key for the job\'s workspace: refused with the clear message, nothing created, no switch', { skip }, async () => {
  const j = await settle(cfg({ emailBisonKeys: { dulcy: bison.key } }), (await queue({ workspaceId: 2 })).job.id);
  assert.notEqual(j.job.status, 'succeeded');
  assert.match(String(j.job.error), /no own EmailBison key for workspace 2 on the server: run bison-keys-sync/);
  assert.equal(bison.campaigns.length, 0);
  assert.equal(bison.switches, 0);
});

test('without a workspace ID, a key left on another workspace is refused and nothing is written there', { skip }, async () => {
  bison.campaigns.push({ id: 600, name: 'other', leads: new Set(), senders: [], steps: [], team: 2 } as any);
  bison.currentTeam = 9;
  const j = await settle(cfg(), (await queue({ existingCampaignId: 600 })).job.id);
  assert.notEqual(j.job.status, 'succeeded');
  assert.match(String(j.job.error), /another workspace/);
  assert.equal(bison.campaigns[0].leads.size, 0);
});

test('a campaign created while the key pointed at another workspace is caught right after creating', { skip }, async () => {
  // The key is on workspace 41 and the job gives no workspace ID: the campaign lands in 41.
  bison.currentTeam = 41;
  const j = await settle(cfg(), (await queue({ workspaceId: undefined })).job.id);
  assert.equal(j.job.status, 'succeeded', 'without a workspace ID there is nothing to check against');
  await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  Object.assign(bison, { campaigns: [], leadLists: [] });
  bison.currentTeam = 41;
  // With a workspace ID, a campaign that exists elsewhere (adopted by id) is refused.
  bison.campaigns.push({ id: 700, name: 'x', leads: new Set(), senders: [], steps: [], team: 41 } as any);
  const k = await settle(cfg(), (await queue({ workspaceId: 2, existingCampaignId: 700 })).job.id);
  assert.equal(k.job.status, 'needs_review');
  // Riley 2026-12-09: the card names where it really is (read-only lists with each workspace's own key).
  assert.match(k.job.error, /campaign 700 is in workspace 41 \("x", [^)]*\), not in workspace 2\. Check it and delete it there/);
  assert.doesNotMatch(k.job.error, /Nothing was added/, 'an adopted campaign is not claimed untouched');
  assert.equal(bison.switches, 0);
  const { findCampaignWorkspace } = await import('../src/providers/emailbison.js');
  assert.deepEqual((await findCampaignWorkspace({ emailBisonKeys: { dulcy: bison.key, ...fakeOwnKeys() }, emailBisonBaseUrl: bison.url }, 'dulcy', 700, [2, 41])).map((f) => f.teamId), [41]);

  // In no workspace at all (deleted): says so.
  await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
  Object.assign(bison, { campaigns: [], leadLists: [] });
  const m = await settle(cfg(), (await queue({ workspaceId: 2, existingCampaignId: 701 })).job.id);
  assert.equal(m.job.status, 'needs_review');
  assert.match(m.job.error, /campaign 701 is not in workspace 2 nor in the \d+ other workspaces the server has keys for; it was probably deleted/);
});

test('Build Campaign queued message: one line per campaign, warns when many leads share few inboxes (Alex, 2026-11-24)', async () => {
  const { buildQueuedMessage } = await import('../src/airtable/campaignBuild.js');
  const msg = buildQueuedMessage({ outputs: [
    { outputType: 'generic', recordId: 'r1', name: 'X - Generic Emails', leads: 277, senderEmailIds: ['a'] },
    { outputType: 'direct', recordId: 'r2', name: 'X - Direct Emails', leads: 850, senderEmailIds: ['b'] },
  ] }, [{ id: 120, status: 'queued' }, { id: 121, status: 'queued' }], false);
  assert.equal(msg.split('\n')[0], 'Build Campaign queued (job 120, 121) · drafts only, never launched');
  assert.match(msg, /\n• Generic emails: 277 leads, 1 inbox\n• Direct emails: 850 leads, 1 inbox/);
  assert.match(msg, /⚠ 850 leads on 1 inbox \(direct\): this will send slowly/);
  assert.doesNotMatch(msg, /277 leads on 1 inbox/, 'under 300 leads per inbox: no warning');
});


test('inboxTarget: each part up to its own cap, as the old Campaign Center (Dulcy test: 401 Direct + 196 Generic = 14 + 7 = 21)', () => {
  assert.deepEqual(inboxTarget(196, 401), { generic: 7, direct: 14, total: 21 });
  const split = splitSenders(21, 196, 401);
  assert.ok(split.direct <= 14 && split.generic <= 7, `split ${JSON.stringify(split)} stays within each cap`);
  assert.deepEqual(inboxTarget(0, 3761), { generic: 0, direct: 126, total: 126 });
  assert.equal(inboxTarget(0, 0).total, 0, 'no leads known: no target');
  for (const [g, d] of [[10, 990], [500, 500], [1, 2000], [333, 777]]) {
    const t = inboxTarget(g, d); const sp = splitSenders(t.total, g, d);
    assert.ok(sp.generic <= t.generic && sp.direct <= t.direct, `${g}/${d}: ${JSON.stringify(sp)} within ${JSON.stringify(t)}`);
  }
});
