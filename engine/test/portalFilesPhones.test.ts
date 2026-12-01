// 2026-11-30: (A) the old Softr portal's files read in place by the new portal, checked per client (portal-files-check),
// on HQ's client page and in the agents' client facts; (B) "Get phone numbers" for a lead list (LeadMagic Mobile Finder):
// preview, never paid twice, Phone + Phone Verified columns, the contact store, "Phones found: N of M (X%)".
// Fakes only (an in-memory Airtable, a fake Google Sheets, a tiny LeadMagic); no real credits.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { _resetPortalCache } from '../src/hq/portal.js';
import { DOC, T, TASK, ONB_CLIENT } from '../src/hq/portalFields.js';
import { attribute, documentsText, filesCheckText, groupDocuments, ONB_FILES, portalFilesCheck, staffDocuments } from '../src/hq/portalFiles.js';
import { clientDocsFor } from '../src/hq/clientDocsAgent.js';
import { candidatesFromTabs, linkedinQuery, mapMobile, normalizePhone, phoneKey, phonePreview, phonesLine, pickLinkedin, planPhones, withLinkedinColumns, withPhoneColumns } from '../src/leadlist/phones.js';
import { LIST_ACTIONS, listActions, listState } from '../src/hq/centerActions.js';
import { ACTIONS } from '../src/airtable/bridge.js';
import { STAGES } from '../src/stages/index.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';
import type { AirtableRecord } from '../src/providers/airtable.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

// ---------- (A) fake Airtable: the three file tables + Workspace IDs ----------
const TW = 'recTWMfiles000001', TWI = 'recTWIfiles000002', LUCKY = 'recLUKfiles000003', NOWS = 'recNOTinws0000004', ONB = 'recONBfiles000005';
const pdf = (name: string) => ({ id: `att${name.length}`, url: `https://v5.airtableusercontent.com/${encodeURIComponent(name)}`, filename: name, type: 'application/pdf', size: 1000 });
function fakeAt() {
  const ws: AirtableRecord[] = [
    { id: TW, fields: { Name: 'Twenty West Media', Status: 'Active', Onboarding: [ONB] } },
    { id: TWI, fields: { Name: 'Twenty West Media (Internal)', Status: 'Active', Client: [TW] } },
    { id: LUCKY, fields: { Name: 'LuckyDiem', Status: 'Inactive' } },
  ];
  const docs: AirtableRecord[] = [
    { id: 'recDOCcasestudy01', fields: { [DOC.title]: 'TWENTY WEST LANDSCAPE CASE STUDY', [DOC.description]: '781 interested leads in 5 months for Greenview Landscaping.', [DOC.attachments]: [pdf('Greenview Case Study.pdf')], [DOC.client]: [TW], [DOC.uploadedBy]: { name: 'Dulcy' }, [DOC.modified]: '2026-06-02T00:00:00.000Z' } },
    { id: 'recDOCmember00002', fields: { [DOC.title]: 'Roofing study', [DOC.attachments]: [pdf('Summit Roofing.pdf')], [DOC.client]: [TWI], [DOC.modified]: '2026-06-01T00:00:00.000Z' } },
    { id: 'recDOCinternal003', fields: { [DOC.title]: 'Inbox Manager Prompt', [DOC.attachments]: [pdf('prompt.pdf')], [DOC.client]: [TW], [DOC.internal]: true, [DOC.modified]: '2026-05-01T00:00:00.000Z' } },
    { id: 'recDOCnofile00004', fields: { [DOC.title]: 'Sales Tracker', [DOC.description]: 'A link only', [DOC.client]: [TW] } },
    { id: 'recDOClucky000005', fields: { [DOC.title]: 'SCRIPTS', [DOC.attachments]: [pdf('LuckyDiem scripts.pdf')], [DOC.client]: [LUCKY] } },
    { id: 'recDOCnolink00006', fields: { [DOC.title]: 'Zack Email Signature Photo', [DOC.attachments]: [pdf('zack.png')] } },
    { id: 'recDOCtwoclient07', fields: { [DOC.title]: 'Shared deck', [DOC.attachments]: [pdf('deck.pdf')], [DOC.client]: [TW, LUCKY] } },
    { id: 'recDOCnotinws0008', fields: { [DOC.title]: 'Old client file', [DOC.attachments]: [pdf('old.pdf')], [DOC.client]: [NOWS] } },
  ];
  const tasks: AirtableRecord[] = [{ id: 'recTASKtw00000001', fields: { [TASK.name]: 'Upload your logo', [TASK.attachments]: [pdf('logo.pdf')], [TASK.client]: [TW], [TASK.stage]: 'New Task' } }];
  const onb: AirtableRecord[] = [{ id: ONB, fields: { [ONB_FILES]: [pdf('prospects.csv')], [ONB_CLIENT]: [TW] } }];
  const byTable: Record<string, AirtableRecord[]> = { [T.documents]: docs, [T.tasks]: tasks, [T.onboarding]: onb };
  const calls: string[] = [];
  return {
    calls,
    async list(table: string, _formula: string) {
      calls.push(table);
      if (table === 'Workspace IDs' || /^tblcjRBGJEWh5KgOt$/.test(table)) return ws.map((r) => ({ ...r, fields: { ...r.fields } }));
      return (byTable[table] ?? []).map((r) => ({ ...r, fields: { ...r.fields } }));
    },
    async get(table: string, id: string) { return (byTable[table] ?? ws).find((r) => r.id === id) ?? null; },
  } as any;
}

test('A: the old files are attributed to the right client group; unmatched ones are listed with the reason', async () => {
  _resetPortalCache();
  const at = fakeAt();
  const ws = await at.list('Workspace IDs', '');
  const old = { documents: await at.list(T.documents, ''), tasks: await at.list(T.tasks, ''), onboarding: await at.list(T.onboarding, '') };
  const a = attribute(ws, old);
  const tw = a.groups.findIndex((g) => g.some((w) => w.id === TW));
  assert.ok(a.groups[tw].some((w) => w.id === TWI), 'Twenty West and its (Internal) record are one client');
  assert.equal(a.byGroup.get(tw)!.length, 5); // 3 documents with files (one internal) + 1 task + 1 onboarding
  assert.deepEqual(a.unmatched.map((u) => u.why).sort(), ['linked to a record that is not in Workspace IDs', 'linked to two clients', 'no client linked']);
});

test('A: portal-files-check: every old file shows in the new portal for its client (internal ones never)', async () => {
  _resetPortalCache();
  const r = await portalFilesCheck(fakeAt());
  const tw = r.clients.find((c) => c.rec === TW)!;
  assert.deepEqual(tw.old, { documents: 2, tasks: 1, onboarding: 1, total: 4 });
  assert.deepEqual(tw.shown, { documents: 2, tasks: 1, onboarding: 1, total: 4 });
  assert.equal(tw.internal, 1);
  assert.deepEqual(tw.missing, []);
  const lucky = r.clients.find((c) => c.rec === LUCKY)!;
  assert.equal(lucky.old.total, 1); assert.equal(lucky.shown.total, 1); assert.equal(lucky.active, false);
  assert.equal(r.unmatched.length, 3);
  assert.deepEqual(r.totals, { old: 5, shown: 5, internal: 1, unmatched: 3 });
  const text = filesCheckText(r).join('\n');
  assert.match(text, /OK {3}Twenty West Media \[recTWMfiles000001\]: old 4 \(documents 2, tasks 1, onboarding 1\) · shown 4 · internal 1/);
  assert.match(text, /recDOCnolink00006 "Zack Email Signature Photo": no client linked · zack\.png/);
  // One client only: no unmatched list (those belong to nobody).
  _resetPortalCache();
  const one = await portalFilesCheck(fakeAt(), TWI);
  assert.equal(one.clients.length, 1); assert.equal(one.clients[0].rec, TW); assert.equal(one.unmatched.length, 0);
});

test('A: HQ client page lists the client\'s Documents (internal marked); the agents read them as client facts', async () => {
  _resetPortalCache();
  const at = fakeAt();
  const docs = (await staffDocuments(at, TWI))!;
  assert.deepEqual(docs.map((d) => d.title), ['TWENTY WEST LANDSCAPE CASE STUDY', 'Roofing study', 'Inbox Manager Prompt', 'Sales Tracker']);
  assert.equal(docs.find((d) => d.title === 'Inbox Manager Prompt')!.internal, true);
  assert.equal(docs[0].files[0].name, 'Greenview Case Study.pdf');
  assert.ok(!docs.some((d) => /Shared deck|SCRIPTS/.test(d.title)), 'never another client\'s (or a two-client) document');
  assert.equal(await staffDocuments(at, NOWS), null);
  const text = documentsText(await groupDocuments(at, [{ id: TW, fields: { Name: 'Twenty West Media' } }, { id: TWI, fields: { Name: 'Twenty West Media (Internal)' } }]), 5000);
  assert.match(text, /## TWENTY WEST LANDSCAPE CASE STUDY \(client document; files: Greenview Case Study\.pdf\)\n781 interested leads/);
  assert.doesNotMatch(text, /LuckyDiem|Shared deck/);
  assert.equal(documentsText([], 5000), '');
});

test('A: clientDocsFor (Atlas plan, Scribe copy) includes the Documents table rows', { skip }, async () => {
  _resetPortalCache();
  const db = createPool(url!); await migrate(db);
  try {
    const text = await clientDocsFor(db, { hqChatFilesDir: '/tmp/claude-portal-files-test' }, fakeAt(), TW);
    assert.match(text, /781 interested leads in 5 months/);
    assert.doesNotMatch(text, /LuckyDiem scripts/);
  } finally { await db.end(); }
});

// ---------- (B) phones: pure parts ----------
test('B: candidates are the people of the Final tabs (name or LinkedIn), one per person', () => {
  const tabs = {
    'Final Direct': [['Email', 'First Name', 'Last Name', 'LinkedIn URL'], ['Ann@Acme.com', 'Ann', 'A', ''], ['bob@b.com', '', '', 'https://www.linkedin.com/in/bob/'], ['ann@acme.com', 'Ann', 'A', ''], ['x@y.com', '', '', '']],
    'Final Generic': [['Email', 'First Name', 'LinkedIn URL'], ['info@acme.com', '', '']],
  };
  const c = candidatesFromTabs(tabs);
  assert.deepEqual(c.map((x) => x.key), ['email:ann@acme.com', 'email:bob@b.com']);
  assert.equal(phoneKey('', 'linkedin.com/in/zed?x=1'), 'li:linkedin.com/in/zed');
  assert.equal(normalizePhone('+1 (555) 010-1234'), '+15550101234');
  assert.equal(normalizePhone('0044 20 7946 0000'), '+442079460000');
  assert.equal(normalizePhone('12'), null);
  assert.deepEqual(mapMobile({ mobile_number: '+1 555 010 1234', credits_consumed: 5 }), { status: 'found', phone: '+15550101234', verified: true, credits: 5 });
  assert.deepEqual(mapMobile({ message: 'No mobile number found', credits_consumed: 0 }), { status: 'none', phone: '', verified: false, credits: 0 });
  assert.equal(phonesLine(3, 8), 'Phones found: 3 of 8 (37.5%)');
  const out = withPhoneColumns([['Email', 'Phone', 'Custom'], ['ann@acme.com', '', 'keep'], ['z@z.com', '', 'k2']], new Map([['email:ann@acme.com', { status: 'found', phone: '+1555', verified: true, credits: 5 } as const]]));
  assert.deepEqual(out, [['Email', 'Phone', 'Custom', 'Phone Verified'], ['ann@acme.com', '+1555', 'keep', 'Yes'], ['z@z.com', '', 'k2', '']]);
});

test('B: LinkedIn first: the query, the first linkedin.com/in/ result only when it names the person, the sheet column', () => {
  assert.equal(linkedinQuery({ first: 'Ann', last: 'Lee', company: 'Acme Corp' }), 'Ann Lee Acme Corp LinkedIn');
  const r = (title: string, link: string) => ({ title, link, snippet: '' });
  assert.equal(pickLinkedin([r('Acme Corp | Home', 'https://acme.com'), r('Ann Lee - CEO - Acme Corp | LinkedIn', 'https://www.linkedin.com/in/ann-lee-12ab/')], 'Ann', 'Lee'), 'https://www.linkedin.com/in/ann-lee-12ab');
  assert.equal(pickLinkedin([r('Bob Stone - CTO - Acme | LinkedIn', 'https://linkedin.com/in/bob-stone'), r('Ann Lee - CEO | LinkedIn', 'https://linkedin.com/in/ann-lee')], 'Ann', 'Lee'), '', 'only the first profile result counts');
  assert.equal(pickLinkedin([r('Acme Corp | LinkedIn', 'https://www.linkedin.com/company/acme'), r('José Núñez – Founder | LinkedIn', 'https://uk.linkedin.com/in/jnunez')], 'Jose', 'Nunez'), 'https://www.linkedin.com/in/jnunez', 'a company page is not a profile; accents ignored');
  assert.equal(pickLinkedin([r('LinkedIn', 'https://www.linkedin.com/in/mary-van-der-berg-9')], 'Mary', 'van der Berg'), 'https://www.linkedin.com/in/mary-van-der-berg-9', 'the slug names her');
  assert.equal(pickLinkedin([], 'Ann', 'Lee'), '');
  const rows = withLinkedinColumns([['Email', 'LinkedIn URL', 'Custom'], ['ann@acme.com', '', 'k'], ['bob@b.com', 'https://linkedin.com/in/bob', 'k2']], new Map([['email:ann@acme.com', 'https://www.linkedin.com/in/ann-lee'], ['email:bob@b.com', 'https://x']]));
  assert.deepEqual(rows, [['Email', 'LinkedIn URL', 'Custom', 'LinkedIn Source'], ['ann@acme.com', 'https://www.linkedin.com/in/ann-lee', 'k', 'found by search'], ['bob@b.com', 'https://linkedin.com/in/bob', 'k2', '']]);
  // The plan: known = reused; with LinkedIn = looked up; without: searched (key set, full name, never searched) or skipped.
  const c = candidatesFromTabs({ 'Final Direct': [['Email', 'First Name', 'Last Name', 'Company', 'LinkedIn URL'], ['a@a.com', 'Ann', 'A', 'Acme', ''], ['b@b.com', 'Bob', 'B', 'Bco', 'linkedin.com/in/bob'], ['c@c.com', 'Cy', '', 'Cco', ''], ['d@d.com', 'Di', 'D', 'Dco', ''], ['e@e.com', 'Ed', 'E', 'Eco', '']] });
  const known = new Map([['email:d@d.com', { status: 'none', phone: '', verified: false, credits: 0 } as const]]);
  const store = new Map([['email:e@e.com', { status: 'found', linkedin: 'https://www.linkedin.com/in/ed-e' } as const]]);
  const on = planPhones(c, known, store, true);
  assert.deepEqual(on.lookUp.map((x) => x.key), ['email:b@b.com', 'email:e@e.com']);
  assert.deepEqual(on.toSearch.map((x) => x.key), ['email:a@a.com']);
  assert.equal(on.noName, 1); assert.equal(on.haveLinkedIn, 2);
  const off = planPhones(c, known, store, false);
  assert.equal(off.toSearch.length, 0); assert.equal(off.noKey, 1);
});

test('B: "Get phone numbers" is a Lead List Center action with a preview, wired to the engine', () => {
  const def = LIST_ACTIONS.find((d) => d.key === 'phones')!;
  assert.equal(def.action, 'Get Phone Numbers');
  assert.equal(ACTIONS['Get Phone Numbers'], 'leadlist.phones');
  assert.ok(STAGES['leadlist.phones']);
  const l = listState({ id: 'recLISTphones0001', fields: {} });
  const off = listActions(l, true, { dryRun: true, liveStages: [] }).find((a) => a.key === 'phones')!;
  assert.equal(off.enabled, false); assert.match(off.why, /Run Verify first/);
  const on = listActions({ ...l, finalLeads: 10 }, true, { dryRun: true, liveStages: [] }).find((a) => a.key === 'phones')!;
  assert.equal(on.enabled, true); assert.equal(on.preview, '/campaigns/lists/recLISTphones0001/phones'); assert.equal(on.dryRun, true);
});

// ---------- (B) phones: the stage, against fakes ----------
const LIST = 'recLISTphones0002', LIST2 = 'recLISTphones0003';
const SHEET = 'sheetPhonesTest000000001', SHEET2 = 'sheetPhonesTest000000002';
let db: Db; let google: FakeGoogle; let lmUrl = ''; const lmCalls: string[] = []; let spUrl = ''; const spCalls: string[] = [];
// Fake Serper (Google search): Ann and Eve have a profile first; Cy's first profile result is somebody else.
const sp = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  res.setHeader('content-type', 'application/json');
  if (req.url !== '/search' || req.headers['x-api-key'] !== 'sp-key') { res.statusCode = 401; return res.end('{}'); }
  const q = String(JSON.parse(Buffer.concat(chunks).toString() || '{}').q ?? '');
  spCalls.push(q);
  const organic = /^Ann A /.test(q) ? [{ title: 'Ann A - Owner - a.com | LinkedIn', link: 'https://www.linkedin.com/in/ann-a' }]
    : /^Eve E /.test(q) ? [{ title: 'Eve E | LinkedIn', link: 'https://linkedin.com/in/eve-e-77/' }]
      : /^Cy C /.test(q) ? [{ title: 'C.com - Home', link: 'https://c.com' }, { title: 'Zed Other - CEO | LinkedIn', link: 'https://www.linkedin.com/in/zed-other' }] : [];
  return res.end(JSON.stringify({ organic }));
});
const lm = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  res.setHeader('content-type', 'application/json');
  if (req.url !== '/mobile-finder' || req.headers['x-api-key'] !== 'lm-key') { res.statusCode = 404; return res.end('{}'); }
  const b = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  lmCalls.push(`${b.work_email ?? ''}|${b.profile_url ?? ''}`);
  if (String(b.work_email ?? '').startsWith('has')) return res.end(JSON.stringify({ message: 'Mobile number found', mobile_number: '+1 (555) 010-1234', credits_consumed: 5 }));
  return res.end(JSON.stringify({ message: 'No mobile number found', mobile_number: null, credits_consumed: 0 }));
});
function cfg(over: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    googleKeyFile: google.keyFile, googleImpersonateUser: 'scale@dulcy.io', googleSheetsBaseUrl: google.url,
    leadMagicApiKey: 'lm-key', leadMagicBaseUrl: lmUrl, leadMagicPerMin: 10_000, serperApiKey: 'sp-key', serperBaseUrl: spUrl, dryRun: false, ...over,
  };
}
const finalTabs = () => ({
  // Ann: no LinkedIn, found by search. Bob: LinkedIn in the sheet. Cy: searched, the first profile is somebody else. Di: no last name.
  'Final Direct': [['Email', 'First Name', 'Last Name', 'LinkedIn URL', 'Custom'], ['has1@a.com', 'Ann', 'A', '', 'c1'], ['has2@b.com', 'Bob', 'B', 'https://www.linkedin.com/in/bob-b', 'c2'], ['none1@c.com', 'Cy', 'C', '', 'c3'], ['none2@d.com', 'Di', '', '', 'c4']],
  'Final Generic': [['Email', 'First Name', 'LinkedIn URL'], ['info@a.com', '', '']],
});
async function run(rec: string, sheetId: string, c: Config) {
  const q = await enqueue(db, { kind: 'leadlist.phones', recordId: rec, dryRun: !c.liveStages.includes('leadlist.phones') && c.dryRun, input: { sheetId }, maxAttempts: 3, deadlineMs: 120_000 });
  for (let i = 0; i < 20; i++) { await runOnce(db, c); const j = (await getJob(db, q.job.id))?.job; if (j && ['succeeded', 'failed', 'needs_review'].includes(j.status)) return j; }
  return (await getJob(db, q.job.id))?.job;
}

before(async () => {
  await new Promise<void>((r) => lm.listen(0, () => r()));
  await new Promise<void>((r) => sp.listen(0, () => r()));
  spUrl = `http://127.0.0.1:${(sp.address() as any).port}`;
  lmUrl = `http://127.0.0.1:${(lm.address() as any).port}`;
  google = await startFakeGoogle();
  if (skip) return;
  db = createPool(url!); await migrate(db);
});
after(async () => { lm.close(); sp.close(); google.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  lmCalls.length = 0; spCalls.length = 0;
  if (!skip) {
    await db.query(`DELETE FROM lead_linkedin`);
    await db.query('TRUNCATE jobs, steps, receipts, events RESTART IDENTITY CASCADE');
    await db.query(`DELETE FROM lead_phones`);
    await db.query(`DELETE FROM lead_list_sheets WHERE list_id = ANY($1)`, [[LIST, LIST2]]);
    await db.query(`DELETE FROM lead_contacts WHERE list_id = ANY($1)`, [[LIST, LIST2]]);
  }
});

test('B: preview shows the count and the most it can cost; nothing is called', { skip }, async () => {
  google.written[SHEET] = finalTabs();
  await db.query(`INSERT INTO lead_list_sheets (list_id, kind, sheet_id, tab) VALUES ($1,'companies',$2,'Expanded Companies')`, [LIST, SHEET]);
  const { createSheetsClient } = await import('../src/providers/google.js');
  const c = cfg();
  const sheets = createSheetsClient({ keyFile: c.googleKeyFile, impersonate: c.googleImpersonateUser, scope: c.googleScope, sheetsBaseUrl: c.googleSheetsBaseUrl });
  const p = await phonePreview(db, sheets, LIST, 5, { on: true, costPerSearch: 0.001 });
  assert.ok(!('error' in p));
  if ('error' in p) return;
  // Leads, already have LinkedIn, will search for LinkedIn (cost), phone lookups (max cost).
  assert.equal(p.contacts, 4); assert.equal(p.haveLinkedIn, 1); assert.equal(p.toSearch, 2); assert.equal(p.searchCost, 0.002);
  assert.equal(p.skippedNoName, 1); assert.equal(p.toLookUp, 3); assert.equal(p.maxCredits, 15);
  assert.match(p.text, /^4 leads in the Final tabs; 1 already have LinkedIn\. 2 will be searched for a LinkedIn profile \(Serper, about \$0\.002\)\. 1 without LinkedIn have no first and last name to search: skipped\. Phone lookups: at most 3 with LeadMagic, at most 15 credits \(5 per number found; nothing when none is found\)\.$/);
  const off = await phonePreview(db, sheets, LIST, 5, { on: false, costPerSearch: 0.001 });
  assert.ok(!('error' in off) && off.toSearch === 0 && off.skippedNoKey === 2 && off.toLookUp === 1);
  if (!('error' in off)) assert.match(off.text, /2 without LinkedIn are skipped: SERPER_API_KEY is not set on the server/);
  assert.equal(lmCalls.length, 0); assert.equal(spCalls.length, 0);
  assert.deepEqual(await phonePreview(db, sheets, 'recLISTnosheet001', 5), { error: 'This list has no engine sheet yet: run Expand Companies, Find Contacts and Verify first.' });
});

test('B: dry run calls nothing and writes nothing', { skip }, async () => {
  google.written[SHEET] = finalTabs();
  const j = await run(LIST, SHEET, cfg({ dryRun: true, liveStages: [] }));
  assert.equal(j!.status, 'succeeded');
  assert.match(String((j!.result as any).message), /^would search 2 people for a LinkedIn profile \(about \$0\.002\), then look up at most 3 of 4 people with LeadMagic \(at most 15 credits\); 1 already have LinkedIn/);
  assert.equal(lmCalls.length, 0); assert.equal(spCalls.length, 0);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM lead_linkedin`)).rows[0].n), 0);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM lead_phones`)).rows[0].n), 0);
});

test('B: live: phones found, Phone + Phone Verified columns, contact store; a second list never pays twice', { skip }, async () => {
  google.written[SHEET] = finalTabs();
  await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ($1,'has1@a.com','a.com','Tier 1','{}',1)`, [LIST]);
  const j = await run(LIST, SHEET, cfg({ liveStages: ['leadlist.phones'] }));
  assert.equal(j!.status, 'succeeded', String(j!.error));
  const res = j!.result as any;
  assert.match(res.message, /^Phones found: 2 of 4 \(50%\); 2 verified; 2 looked up now \(10 LeadMagic credits\), 0 reused free\. LinkedIn: 1 had it, 2 searched \(1 found, about \$0\.002\), 2 still without LinkedIn \(no phone lookup\)$/);
  // Searched first ("first last company LinkedIn"), then the phone finder only for people with a LinkedIn URL.
  assert.deepEqual(spCalls.sort(), ['Ann A a.com LinkedIn', 'Cy C c.com LinkedIn']);
  assert.deepEqual(lmCalls.sort(), ['has1@a.com|https://www.linkedin.com/in/ann-a', 'has2@b.com|https://www.linkedin.com/in/bob-b']);
  const direct = google.written[SHEET]['Final Direct'];
  assert.deepEqual(direct[0], ['Email', 'First Name', 'Last Name', 'LinkedIn URL', 'Custom', 'LinkedIn Source', 'Phone', 'Phone Verified']);
  assert.deepEqual(direct[1], ['has1@a.com', 'Ann', 'A', 'https://www.linkedin.com/in/ann-a', 'c1', 'found by search', '+15550101234', 'Yes']);
  assert.deepEqual(direct[2].slice(3), ['https://www.linkedin.com/in/bob-b', 'c2', '', '+15550101234', 'Yes'], 'a LinkedIn already in the sheet is not marked');
  assert.deepEqual(direct[3].slice(3), ['', 'c3', '', '', ''], 'Cy: no profile that names him, no lookup');
  const li = (await db.query(`SELECT contact_key, linkedin, status FROM lead_linkedin ORDER BY contact_key`)).rows;
  assert.deepEqual(li, [{ contact_key: 'email:has1@a.com', linkedin: 'https://www.linkedin.com/in/ann-a', status: 'found' }, { contact_key: 'email:none1@c.com', linkedin: '', status: 'none' }]);
  assert.equal(Number((await db.query(`SELECT count(*)::int AS n FROM receipts WHERE provider='serper' AND status='done'`)).rows[0].n), 2);
  const lc = (await db.query(`SELECT phone, phone_verified FROM lead_contacts WHERE list_id=$1`, [LIST])).rows[0];
  assert.deepEqual(lc, { phone: '+15550101234', phone_verified: true });
  const receipts = Number((await db.query(`SELECT count(*)::int AS n FROM receipts WHERE provider='leadmagic' AND status='done'`)).rows[0].n);
  assert.equal(receipts, 2);

  // The same press again: everyone is in the contact store; nothing is called.
  lmCalls.length = 0; spCalls.length = 0;
  const j2 = await run(LIST, SHEET, cfg({ liveStages: ['leadlist.phones'] }));
  assert.match(String((j2!.result as any).message), /^Phones found: 2 of 4 \(50%\); 2 verified; 0 looked up now \(0 LeadMagic credits\), 2 reused free\. LinkedIn: 2 had it, 0 searched/);
  assert.equal(lmCalls.length, 0); assert.equal(spCalls.length, 0, 'a search is never paid twice');
  assert.equal(google.written[SHEET]['Final Direct'][1][5], 'found by search', 'the found URL stays marked');

  // Another list with one of the same people + one new person: only the new one is paid for.
  google.written[SHEET2] = { 'Final Direct': [['Email', 'First Name', 'Last Name'], ['has1@a.com', 'Ann', 'A'], ['has3@e.com', 'Eve', 'E']], 'Final Generic': [] };
  const j3 = await run(LIST2, SHEET2, cfg({ liveStages: ['leadlist.phones'] }));
  assert.match(String((j3!.result as any).message), /^Phones found: 2 of 2 \(100%\); 2 verified; 1 looked up now \(5 LeadMagic credits\), 1 reused free\. LinkedIn: 1 had it, 1 searched \(1 found/);
  assert.deepEqual(spCalls, ['Eve E e.com LinkedIn']);
  assert.deepEqual(lmCalls, ['has3@e.com|https://www.linkedin.com/in/eve-e-77']);
  assert.deepEqual(google.written[SHEET2]['Final Direct'][0], ['Email', 'First Name', 'Last Name', 'LinkedIn URL', 'LinkedIn Source', 'Phone', 'Phone Verified']);
});

test('B: no SERPER_API_KEY: nobody is searched; people without LinkedIn are skipped and counted', { skip }, async () => {
  google.written[SHEET] = finalTabs();
  const j = await run(LIST, SHEET, cfg({ liveStages: ['leadlist.phones'], serperApiKey: undefined }));
  assert.equal(j!.status, 'succeeded', String(j!.error));
  assert.match(String((j!.result as any).message), /^Phones found: 1 of 4 \(25%\); 1 verified; 1 looked up now \(5 LeadMagic credits\), 0 reused free\. LinkedIn: 1 had it, 0 searched \(0 found, about \$0\), 3 still without LinkedIn \(no phone lookup\) \(SERPER_API_KEY not set: no search\)$/);
  assert.equal(spCalls.length, 0);
  assert.deepEqual(lmCalls, ['has2@b.com|https://www.linkedin.com/in/bob-b']);
});

test('B: no LeadMagic key = refused before anything is called', { skip }, async () => {
  google.written[SHEET] = finalTabs();
  const j = await run(LIST, SHEET, cfg({ liveStages: ['leadlist.phones'], leadMagicApiKey: undefined }));
  assert.equal(j!.status, 'failed');
  assert.match(String(j!.error), /no LeadMagic API key/);
  assert.equal(lmCalls.length, 0);
});
