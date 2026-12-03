// Lead List SEG filter (Alex 2026-11-30): SEG Rule / SEG Providers on the Lead List now actually filter, at the start of
// Verify and Finalize (before MillionVerifier), with the same mail system classifier as the bounce breakdown.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { mailSystemOf as sharedClassifier, lookupMx, setMxResolver, LIST_EXCLUSION, SEG_PROVIDERS, type MxAnswer } from '../src/campaign/mailSystem.js';
import { bounceBreakdown, mailSystemOf as breakdownClassifier } from '../src/campaign/bounceBreakdown.js';
import { applySegFilter, segDecision, segExcludeFields, segFromBrief, standingSegRules, withoutMailExclusions, segLine, segPlan } from '../src/leadlist/segFilter.js';
import { leadListFields, type PlanT } from '../src/agents/campaignPlan.js';
import { buildInput, F } from '../src/airtable/bridge.js';
import { leadListRow } from '../src/hq/campaigns.js';
import type { InputRow } from '../src/verify/rules.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const REC = 'recSEGSEGSEGSEG01';
const KEY = 'test-key';
let db: Db;
let google: FakeGoogle;

// Fake DNS: domain → MX answer (no network).
const DNS: Record<string, MxAnswer> = {
  'acme.com': { mx: 'aspmx.l.google.com', status: 'ok' },
  'beta.com': { mx: 'beta-com.mail.protection.outlook.com', status: 'ok' },
  'plumbco.com': { mx: 'mail.plumbco.com', status: 'ok' },          // cPanel / Exim on their own domain
  'roofco.com': { mx: 'mx1.antispamcloud.com', status: 'ok' },      // SpamExperts
  'tiny.co.uk': { mx: 'mx.stackcp.com', status: 'ok' },             // StackCP
  'bigco.com': { mx: 'us-smtp-inbound-1.mimecast.com', status: 'ok' },
  'nomx.com': { mx: '', status: 'none' },
  'flaky.com': { mx: '', status: 'fail' },                          // DNS gave no answer
};
let dnsCalls: string[] = [];
const fakeDns = async (d: string): Promise<MxAnswer> => { dnsCalls.push(d); return DNS[d] ?? { mx: '', status: 'none' }; };

// ---------- fake MillionVerifier (records what was uploaded = what credits are spent on) ----------
const uploads: string[][] = [];
let mvServer: http.Server;
let mvUrl = '';
function startMv(): Promise<void> {
  const jobs = new Map<string, string[]>();
  mvServer = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    if (u.pathname === '/bulkapi/v2/upload') {
      const emails = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l));
      uploads.push(emails);
      const id = `job-${uploads.length}`;
      jobs.set(id, emails);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ file_id: id, status: 'in_progress' }));
    }
    const id = u.searchParams.get('file_id') ?? '';
    if (u.pathname === '/bulkapi/v2/fileinfo') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ file_id: id, status: 'finished', percent: 100 })); }
    if (u.pathname === '/bulkapi/v2/download') { res.writeHead(200, { 'content-type': 'text/csv' }); return res.end(['email,quality,result', ...(jobs.get(id) ?? []).map((e) => `${e},x,ok`)].join('\n')); }
    res.writeHead(404); res.end();
  });
  return new Promise((r) => mvServer.listen(0, () => { mvUrl = `http://localhost:${(mvServer.address() as { port: number }).port}`; r(); }));
}
function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    millionVerifierApiKey: KEY, millionVerifierBaseUrl: mvUrl, verifyPollMs: 5, dryRun: false,
    googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url, ...over,
  };
}
async function settle(c: Config, jobId: number) {
  for (let i = 0; i < 40; i++) {
    await runOnce(db, c);
    const j = await getJob(db, jobId);
    if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not settle');
}

before(async () => { setMxResolver(fakeDns); await startMv(); google = await startFakeGoogle(); if (skip) return; db = createPool(url!); await migrate(db); });
after(async () => { setMxResolver(); mvServer.close(); google.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  uploads.length = 0; dnsCalls = []; setMxResolver(fakeDns);
  if (!skip) await db.query(`TRUNCATE jobs, steps, receipts, events, lead_contacts, lead_list_sheets, mx_cache, lead_list_seg, mv_progress RESTART IDENTITY CASCADE`);
});

const row = (email: string, extra: Partial<InputRow> = {}): InputRow => ({ type: 'direct', email, firstName: email.split('@')[0], lastName: 'X', domain: email.split('@')[1], company: 'Co', ...extra });
const ROWS: InputRow[] = [
  row('ann@acme.com'), row('bo@beta.com'), row('cy@plumbco.com'), row('di@roofco.com'), row('ed@tiny.co.uk'),
  row('fi@bigco.com'), row('gu@flaky.com'), row('ha@nomx.com'),
  { type: 'generic', email: 'info@plumbco.com', domain: 'plumbco.com', company: 'Plumb', footprint: 10 },
];
const lookup = async (d: string[]) => (await lookupMx(d)).answers;

// ---------- the classifier is shared with the bounce breakdown ----------
test('one classifier: the bounce breakdown and the SEG filter use the same function and the SEG Providers words', () => {
  assert.equal(breakdownClassifier, sharedClassifier, 'bounceBreakdown re-exports the shared classifier');
  for (const [mx, choice] of [['mail.plumbco.com', 'Custom Mail Server'], ['mx1.antispamcloud.com', 'Custom Mail Server'], ['mx1.mtaroutes.com', 'Custom Mail Server'], ['inbound.siteprotect.com', 'Custom Mail Server'],
    ['mx.stackcp.com', 'StackCP'], ['eu-smtp-inbound-1.mimecast.com', 'Mimecast'], ['mx0a.pphosted.com', 'Proofpoint'], ['aspmx.l.google.com', 'Google'], ['x.mail.protection.outlook.com', 'Outlook'],
    ['acme.iphmx.com', 'Other'], ['', '']] as const) {
    assert.equal(sharedClassifier(mx).choice, choice, mx);
    if (choice) assert.ok((SEG_PROVIDERS as readonly string[]).includes(choice), `${choice} is a real SEG Providers choice`);
  }
  // What a bounce card says to tick is exactly what the filter cuts for the same MX.
  const SURBL = '554 5.7.1 Message rejected: A URL in this email (dulcy-mail.com) is listed on surbl.org';
  const bd = bounceBreakdown(['p1.com', 'p2.com', 'p3.com'].map((d) => ({ recipient: `x@${d}`, text: SURBL, senderDomain: 'dulcy-mail.com' })), ['dulcy-mail.com'],
    new Map([['p1.com', 'mail.p1.com'], ['p2.com', 'mx1.antispamcloud.com'], ['p3.com', 'mx.stackcp.com']]));
  assert.equal(bd.fix.kind, 'exclude');
  assert.deepEqual(bd.fix.choices, ['Custom Mail Server', 'StackCP']);
  assert.deepEqual(bd.fix.fields, { [LIST_EXCLUSION.ruleId]: 'Exclude Selected', [LIST_EXCLUSION.providersId]: ['Custom Mail Server', 'StackCP'] }, 'the card names exactly the Lead Lists fields');
  assert.equal(LIST_EXCLUSION.ruleId, F.segRule); assert.equal(LIST_EXCLUSION.providersId, F.segProviders);
  assert.match(bd.fix.text, /SEG Rule = Exclude Selected and tick SEG Providers: Custom Mail Server \+ StackCP \(Lead List Center → Exclude SEGs\); the next Verify and Finalize cuts those leads before MillionVerifier/);
});

// ---------- rules ----------
test('SEG Rule choices: Exclude / Include / Review Selected, Allow All; unknown rule or provider = warning, nothing cut', () => {
  assert.deepEqual(segPlan('Exclude Selected', ['Custom Mail Server', 'StackCP']), { rule: 'Exclude Selected', mode: 'exclude', providers: ['Custom Mail Server', 'StackCP'], warnings: [] });
  assert.equal(segPlan({ name: 'Include Selected' }, [{ name: 'Google' }]).mode, 'include', 'Airtable objects with a name work too');
  assert.equal(segPlan('Review Selected', ['Mimecast']).mode, 'review');
  assert.equal(segPlan('Allow All', ['Mimecast']).mode, 'off');
  assert.equal(segPlan('', []).mode, 'off');
  const odd = segPlan('Block Everything', ['Custom Mail Server']);
  assert.equal(odd.mode, 'off'); assert.match(odd.warnings[0], /not a rule the engine knows: nothing cut/);
  const none = segPlan('Exclude Selected', []);
  assert.equal(none.mode, 'off'); assert.match(none.warnings[0], /no SEG Providers are ticked: nothing cut/);
  const unk = segPlan('Exclude Selected', ['Custom Mail Server', 'Yahoo']);
  assert.deepEqual(unk.providers, ['Custom Mail Server']); assert.match(unk.warnings[0], /does not know \(Yahoo\): ignored/);
  const ex = { mode: 'exclude' as const, providers: ['Custom Mail Server'] };
  assert.equal(segDecision(ex, 'Custom Mail Server'), 'cut'); assert.equal(segDecision(ex, 'Google'), 'keep'); assert.equal(segDecision(ex, ''), 'keep', 'unknown is never cut');
  const inc = { mode: 'include' as const, providers: ['Google'] };
  assert.equal(segDecision(inc, 'Outlook'), 'cut'); assert.equal(segDecision(inc, 'Google'), 'keep'); assert.equal(segDecision(inc, ''), 'keep', 'unknown is never cut, even in Include');
});

test('exclusion applied and counted; a DNS failure and a domain with no MX stay in (unknown)', async () => {
  const res = await applySegFilter(ROWS, segPlan('Exclude Selected', ['Custom Mail Server', 'StackCP']), lookup);
  assert.deepEqual(res.cut.map((c) => [c.row.email, c.provider]), [['cy@plumbco.com', 'Custom Mail Server'], ['di@roofco.com', 'Custom Mail Server'], ['ed@tiny.co.uk', 'StackCP'], ['info@plumbco.com', 'Custom Mail Server']]);
  assert.ok(res.kept.some((r) => r.email === 'gu@flaky.com'), 'DNS failure kept');
  assert.ok(res.kept.some((r) => r.email === 'ha@nomx.com'), 'no MX kept');
  assert.equal(res.kept.length, 5);
  assert.equal(res.report.cut, 4); assert.deepEqual(res.report.cutBy, { 'Custom Mail Server': 3, StackCP: 1 });
  assert.equal(res.report.unknown, 2); assert.equal(res.report.dnsFailed, 1);
  assert.equal(res.report.line, 'SEG filter (Exclude Selected: Custom Mail Server, StackCP): 4 cut (Custom Mail Server 3, StackCP 1); 2 unknown mail system kept (1 domain with no DNS answer)');
  assert.equal(res.providerOf.get('ann@acme.com'), 'Google');
  assert.equal(new Set(dnsCalls).size, dnsCalls.length, 'one lookup per domain');
  // The example line from the brief.
  assert.equal(segLine({ mode: 'exclude', rule: 'Exclude Selected', providers: ['Custom Mail Server', 'StackCP'], cut: 312, cutBy: { StackCP: 22, 'Custom Mail Server': 290 }, review: 0, reviewBy: {}, unknown: 0, dnsFailed: 0, warnings: [] }),
    'SEG filter (Exclude Selected: Custom Mail Server, StackCP): 312 cut (Custom Mail Server 290, StackCP 22)');
  // Include Selected keeps only the ticked providers (plus unknown); Review Selected cuts nothing.
  const inc = await applySegFilter(ROWS, segPlan('Include Selected', ['Google', 'Outlook']), lookup);
  assert.deepEqual(inc.kept.map((r) => r.email).sort(), ['ann@acme.com', 'bo@beta.com', 'gu@flaky.com', 'ha@nomx.com']);
  const rev = await applySegFilter(ROWS, segPlan('Review Selected', ['Mimecast']), lookup);
  assert.equal(rev.kept.length, ROWS.length); assert.equal(rev.report.review, 1);
  assert.match(rev.report.line, /^SEG filter \(Review Selected: Mimecast\): 1 to review, none cut \(Mimecast 1\)/);
  // Off: no lookups at all.
  dnsCalls = [];
  const off = await applySegFilter(ROWS, segPlan('Allow All', ['Custom Mail Server']), lookup);
  assert.equal(off.kept.length, ROWS.length); assert.equal(dnsCalls.length, 0); assert.equal(off.report.line, '');
});

test('MX lookups: bounded concurrency, Postgres cache, failures not cached, DNS down = the rest not asked', { skip }, async () => {
  let inFlight = 0, peak = 0;
  setMxResolver(async (d) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 2)); inFlight--; dnsCalls.push(d); return d.startsWith('f') ? { mx: '', status: 'fail' } : { mx: `mail.${d}`, status: 'ok' }; });
  const domains = Array.from({ length: 200 }, (_, i) => `d${i}.com`).concat(['f1.com', 'D0.com']);
  const a = await lookupMx(domains, { db, concurrency: 8 });
  assert.ok(peak <= 8, `at most 8 at a time (peak ${peak})`);
  assert.equal(a.looked, 201); assert.equal(a.answers.get('d0.com')?.mx, 'mail.d0.com');
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM mx_cache`)).rows[0].n), 200, 'ok answers saved; the failure is not');
  setMxResolver(fakeDns); // clears the memory cache: the next answers come from Postgres
  dnsCalls = [];
  const b = await lookupMx(['d1.com', 'd2.com', 'f1.com'], { db });
  assert.deepEqual(dnsCalls, ['f1.com'], 'cached domains are not asked again; the failed one is');
  assert.equal(b.cached, 2);
  setMxResolver(async () => ({ mx: '', status: 'fail' }));
  const c = await lookupMx(Array.from({ length: 100 }, (_, i) => `down${i}.com`), { concurrency: 1, maxConsecutiveFails: 10 });
  assert.equal(c.looked, 10); assert.equal(c.skipped, 90);
  assert.ok([...c.answers.values()].every((x) => x.status === 'fail'));
  // DNS answering "not found" for everything (seen in a sandbox): nothing cached, nothing cut, a warning.
  setMxResolver(async () => ({ mx: '', status: 'none' }));
  const many = Array.from({ length: 25 }, (_, i) => row(`p${i}@nf${i}.com`));
  const before = Number((await db.query(`SELECT COUNT(*)::int AS n FROM mx_cache`)).rows[0].n);
  const res = await applySegFilter(many, segPlan('Include Selected', ['Google']), async (d) => (await lookupMx(d, { db })).answers);
  assert.equal(res.kept.length, 25);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM mx_cache`)).rows[0].n), before, 'not cached');
  assert.match(res.report.line, /no mail system found for any of the 25 domains \(DNS problem\?\): nothing cut/);
});

// ---------- the Verify stage ----------
const SEG = { rule: 'Exclude Selected', providers: ['Custom Mail Server', 'StackCP'] };

test('verify: SEG-cut contacts are never sent to MillionVerifier (no credits); counts in the Engine Message', { skip }, async () => {
  const q = await enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: false, input: { rows: ROWS, seg: SEG }, maxAttempts: 5, deadlineMs: 60_000 });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].sort(), ['ann@acme.com', 'bo@beta.com', 'fi@bigco.com', 'gu@flaky.com', 'ha@nomx.com'], 'only kept contacts are uploaded');
  const units = (await db.query(`SELECT units FROM receipts WHERE provider='millionverifier'`)).rows.map((r) => Number(r.units));
  assert.deepEqual(units, [5], 'credits paid for 5 emails, not 9');
  assert.equal(j.job.result.seg.cut, 4);
  assert.match(j.job.result.message, /^SEG filter \(Exclude Selected: Custom Mail Server, StackCP\): 4 cut \(Custom Mail Server 3, StackCP 1\); 2 unknown mail system kept/);
  assert.equal(j.job.result.finalGenericCount, 0, 'the custom-server company inbox was cut too');
  // Without a SEG setting the stage is unchanged: everything is verified, no DNS asked.
  dnsCalls = [];
  const q2 = await enqueue(db, { kind: 'leadlist.verify', recordId: 'recNOSEGNOSEG0001', dryRun: false, input: { rows: ROWS }, maxAttempts: 5, deadlineMs: 60_000 });
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.job.result.finalDirectCount + j2.job.result.finalGenericCount, 9);
  assert.equal(dnsCalls.length, 0); assert.equal(j2.job.result.seg, undefined);
});

test('verify dry run: reports what SEG would cut and the credits for the rest; nothing stored', { skip }, async () => {
  const q = await enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: true, input: { rows: ROWS, seg: SEG }, maxAttempts: 5, deadlineMs: 60_000 });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded');
  assert.equal(uploads.length, 0);
  assert.equal(j.job.result.wouldSpendCredits, 5);
  assert.match(j.job.result.message, /^SEG filter .*: 4 cut .*\nWould verify 5 emails/);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_list_seg`)).rows[0].n), 0);
});

test('verify from the sheet: provider stored per contact, SEG-cut contacts go to Contacts (Cut) with the reason; Allow All puts them back', { skip }, async () => {
  const SHEET = '1SEGsheetSEGsheetSEGsheetSEGsheet01';
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab) VALUES ($1,'companies',$2,'Engine Companies'), ($1,'contacts',$2,'Contacts')`, [REC, SHEET]);
  const people = [['ann', 'acme.com'], ['cy', 'plumbco.com'], ['ed', 'tiny.co.uk'], ['gu', 'flaky.com']];
  for (const [i, [n, d]] of people.entries()) {
    await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ($1,$2,$3,'Tier 1',$4::jsonb,1)`,
      [REC, `${n}@${d}`, d, JSON.stringify({ email: `${n}@${d}`, first_name: n, last_name: 'X', company_name: `Co${i}`, domain: d })]);
  }
  google.tabs = { Contacts: [['Email', 'First Name', 'Last Name', 'Company', 'Domain'], ...people.map(([n, d], i) => [`${n}@${d}`, n, 'X', `Co${i}`, d])] };
  google.written = {}; google.grid = {};
  const source = { sheetId: SHEET, contactsTab: 'Contacts' };
  const q = await enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: false, input: { source, includeDirect: true, includeGeneric: false, seg: SEG }, maxAttempts: 5, deadlineMs: 60_000 });
  const j = await settle(cfg(), q.job.id);
  assert.equal(j.job.status, 'succeeded', j.job.error);
  assert.deepEqual(uploads[0].sort(), ['ann@acme.com', 'gu@flaky.com']);
  const saved = Object.fromEntries((await db.query(`SELECT email, mail_provider, seg_cut FROM lead_contacts WHERE list_id=$1`, [REC])).rows.map((r) => [r.email, [r.mail_provider, r.seg_cut]]));
  assert.deepEqual(saved, { 'ann@acme.com': ['Google', null], 'cy@plumbco.com': ['Custom Mail Server', 'Custom Mail Server'], 'ed@tiny.co.uk': ['StackCP', 'StackCP'], 'gu@flaky.com': ['', null] });
  const cutTab = google.written[SHEET]['Contacts (Cut)'];
  assert.deepEqual(cutTab.slice(1).map((r) => [r[0], r[11]]), [['cy@plumbco.com', 'SEG excluded: Custom Mail Server'], ['ed@tiny.co.uk', 'SEG excluded: StackCP']]);
  assert.deepEqual(google.written[SHEET]['Contacts'].slice(1).map((r) => r[0]), ['ann@acme.com', 'gu@flaky.com']);
  assert.match(String((await db.query(`SELECT line FROM lead_list_seg WHERE list_id=$1`, [REC])).rows[0].line), /^SEG filter .*: 2 cut \(Custom Mail Server 1, StackCP 1\)/);

  // The sheet's Contacts tab now holds the kept ones only; Alex switches the rule to Allow All and presses Verify again.
  google.tabs = { Contacts: [['Email', 'First Name', 'Last Name', 'Company', 'Domain'], ['ann@acme.com', 'ann', 'X', 'Co0', 'acme.com'], ['gu@flaky.com', 'gu', 'X', 'Co3', 'flaky.com']] };
  const q2 = await enqueue(db, { kind: 'leadlist.verify', recordId: REC, dryRun: false, input: { source, includeDirect: true, includeGeneric: false, seg: { rule: 'Allow All', providers: ['Custom Mail Server'] } }, maxAttempts: 5, deadlineMs: 60_000 });
  const j2 = await settle(cfg(), q2.job.id);
  assert.equal(j2.job.status, 'succeeded', j2.job.error);
  assert.deepEqual(uploads[1].sort(), ['cy@plumbco.com', 'ed@tiny.co.uk'], 'only the 2 put back are paid for; the earlier 2 are reused');
  assert.equal(j2.job.result.finalDirectCount, 4);
  assert.equal(Number((await db.query(`SELECT COUNT(*)::int AS n FROM lead_contacts WHERE list_id=$1 AND seg_cut IS NOT NULL`, [REC])).rows[0].n), 0);
  assert.deepEqual(google.written[SHEET]['Contacts'].slice(1).map((r) => r[0]), ['ann@acme.com', 'cy@plumbco.com', 'ed@tiny.co.uk', 'gu@flaky.com']);
  assert.equal(google.written[SHEET]['Contacts (Cut)'].length, 1, 'header only');
});

test('bridge: Verify and Finalize reads SEG Rule / SEG Providers from the Lead List', { skip }, async () => {
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab) VALUES ($1,'companies','sheet123','Engine Companies')`, [REC]);
  const input = await buildInput(db, {} as any, { id: REC, fields: { [F.includeDirect]: true, [F.segRule]: 'Exclude Selected', [F.segProviders]: ['Custom Mail Server'] } } as any, 'leadlist.verify');
  assert.deepEqual(input.seg, { rule: 'Exclude Selected', providers: ['Custom Mail Server'] });
});

// ---------- campaign plans ----------
const PLAN: PlanT = {
  move: 'new_vertical', why_move: 'x', campaign_name: '[MJJ] UK Builders', icp: 'UK builders', targeting: 'UK builders 11-50', persona: 'Owners', pain: 'p', dream_outcome: 'd',
  proof: 'UNKNOWN: ask Alex for proof', structure: 'Question → Proof → CTA', angles: [{ name: 'a', tests: 'pain point', hypothesis: 'h' }, { name: 'b', tests: 'USP', hypothesis: 'h' }],
  objections_to_preempt: [], lead_goal: 2000, questions_for_alex: [],
};

test('plan: a brief that says "exclude custom mail servers" sets SEG Rule = Exclude Selected + SEG Providers on the new Lead List', () => {
  const f = leadListFields(PLAN, 'recW', 'recC', 'UK builders again. Exclude custom mail servers, they bounced last time.');
  assert.equal(f[F.segRule], 'Exclude Selected');
  assert.deepEqual(f[F.segProviders], ['Custom Mail Server']);
  const g = leadListFields({ ...PLAN, exclude_mail_systems: ['Mimecast'] }, 'recW', 'recC');
  assert.deepEqual([g[F.segRule], g[F.segProviders]], ['Exclude Selected', ['Mimecast']], 'Atlas\'s plan field works on its own');
  const none = leadListFields(PLAN, 'recW', 'recC', 'Target companies that run Google Ads; exclude franchises.');
  assert.equal(none[F.segRule], undefined, 'no mail exclusion asked = the fields are left alone');
  assert.deepEqual(segFromBrief('no SEGs please'), ['Mimecast', 'Proofpoint', 'Barracuda', 'Other']);
  assert.deepEqual(segFromBrief('Skip self-hosted email and StackCP hosts'), ['Custom Mail Server', 'StackCP']);
  assert.deepEqual(segFromBrief('Exclude companies using Google Ads'), []);
  assert.deepEqual(segExcludeFields(['Nope']), {});
});

test('HQ list view: the SEG setting shows until Verify applies it', () => {
  const r = leadListRow({ id: 'recL', createdTime: '2026-11-30T00:00:00Z', fields: { fldbg5PAnKyFHc3uy: 'MJJ list', fld8nrebRFL0O8kgj: 'Contacts Ready', [F.segRule]: 'Exclude Selected', [F.segProviders]: ['Custom Mail Server'] } } as any, new Map(), new Map());
  assert.equal(r?.seg, 'SEG Rule: Exclude Selected (Custom Mail Server); applied at Verify and Finalize');
  const off = leadListRow({ id: 'recL', createdTime: '2026-11-30T00:00:00Z', fields: { fld8nrebRFL0O8kgj: 'Contacts Ready', [F.segRule]: 'Allow All' } } as any, new Map(), new Map());
  assert.equal(off?.seg, '');
});

test('standingSegRules: only "Standing list rule:" lines of a client file count (Alex 2026-12-03, Cartel)', () => {
  const file = [
    '# Client: The Marketing Cartel',
    '- Past note: we may exclude custom mail servers later.',
    '- **Standing list rule:** exclude custom / small mail servers on every new list (domains on SURBL).',
  ].join('\n');
  assert.deepEqual(standingSegRules(file), ['Custom Mail Server']);
  assert.deepEqual(standingSegRules('- we may exclude custom mail servers later'), []);
  assert.deepEqual(standingSegRules(null), []);
});

test('withoutMailExclusions: the mail-server exclusion leaves the targeting text (plan 33, 2026-12-03)', () => {
  const t = 'US fine jewelry brands using 14K or 18K gold and precious stones. Exclude recipients on Custom Mail Servers. No fashion jewelry.';
  assert.equal(withoutMailExclusions(t), 'US fine jewelry brands using 14K or 18K gold and precious stones. No fashion jewelry.');
  assert.deepEqual(segFromBrief(t), ['Custom Mail Server'], 'it still becomes the SEG exclusion');
  assert.equal(withoutMailExclusions('Exclude companies on Google Ads.'), 'Exclude companies on Google Ads.');
  const one = 'US fine jewelry brands outside Florida; exclude fashion jewelry, sterling silver, Shy Creation and Catbird, and recipients on Custom Mail Servers.';
  assert.equal(withoutMailExclusions(one), 'US fine jewelry brands outside Florida; exclude fashion jewelry, sterling silver, Shy Creation and Catbird.', 'one long sentence: only the mail item goes');
  assert.equal(withoutMailExclusions('Skip small mail servers; target jewelers.'), 'target jewelers.');
});
