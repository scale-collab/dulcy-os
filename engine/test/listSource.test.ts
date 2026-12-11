// Campaign lists from more than one source (Alex, 2026-12-11): DiscoLike stays the default and runs exactly as before;
// a brief that asks for leads already in EmailBison ("past interested leads, all stages, quiet 45+ days, workspaces
// 65+66") gets its list from those leads instead: same exclusions, same contact store and sheet tabs, approval 1 with
// the source and the counts (no TAM), ✅ = Verify and Finalize (no company search, no ladder), and never a silent
// DiscoLike fallback. Fake Airtable, Claude and Google over HTTP; fake people and numbers only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { ACTIVE, CP, IMPORTED_LADDER, continueImport, importApprovalText, importFunnelLines, planSource, sourceOptsText, type ImportResult, type PlanT } from '../src/agents/campaignPlan.js';
import { IN_PROGRESS, siblingDomains } from '../src/campaign/siblings.js';
import { PLAN_LABEL, _resetCampaignsCache } from '../src/hq/campaigns.js';
import { planStep } from '../src/hq/generators.js';
import { F, LEAD_LISTS } from '../src/airtable/bridge.js';
import { CAMPAIGNS } from '../src/airtable/campaignBuild.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { EMAILS, EF } from '../src/agents/emailsFields.js';
import { STAGES } from '../src/stages/index.js';
import { DEFAULT_QUIET_DAYS, INTERESTED_STATUSES, listSourceFrom, pickPastReplies, sameClient, splitName, toImported, type PastReplyRow } from '../src/leadlist/listSource.js';
import { startFakeGoogle, type FakeGoogle } from './fakes/google.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;
const WS = 'tblcjRBGJEWh5KgOt';
const CLIENT_DNC = 'fld3WoTPy9lxhRgdz';
const ACME = 'recW0000000000001', ACME2 = 'recW0000000000002', OTHER = 'recW0000000000003';
const BRIEF = 'Prev Interested Leads, All Stages 45+ Days Quiet - Past Replies WS 65+66 (Revive Thread)';
const NOW = new Date('2026-12-11T15:00:00Z');
const daysAgo = (d: number, now = Date.now()) => new Date(now - d * 86_400_000).toISOString();

// ---------- pure ----------
test('listSourceFrom: DiscoLike unless the brief asks for leads already in EmailBison; workspaces, quiet days, reply types', () => {
  assert.deepEqual(listSourceFrom('US roofers, missed calls'), { list_source: 'discolike', source_opts: null });
  assert.deepEqual(listSourceFrom(''), { list_source: 'discolike', source_opts: null });
  assert.deepEqual(listSourceFrom(BRIEF), { list_source: 'past_replies', source_opts: { workspaces: [65, 66], statuses: INTERESTED_STATUSES, quiet_days: 45 } });
  assert.deepEqual(listSourceFrom('past interested leads, all stages, quiet 45+ days, workspaces 65+66').source_opts?.workspaces, [65, 66]);
  assert.equal(listSourceFrom('past interested leads, quiet for 60 days').source_opts?.quiet_days, 60);
  // The Twenty West revive brief (2026-12-11): every workspace named, and "45+ days ago" / "replied in the last 45 days" = 45.
  const tw = listSourceFrom("Workspace 66 (Twenty West Media (Internal)). List = Twenty West's OWN past replies from the Emails table, workspaces 65 + 66: lead added 45+ days ago. Exclude: anyone who replied in the last 45 days.");
  assert.deepEqual(tw.source_opts?.workspaces, [65, 66]);
  assert.equal(tw.source_opts?.quiet_days, 45);
  assert.equal(listSourceFrom('past interested leads, exclude anyone who replied in the past 60 days').source_opts?.quiet_days, 60);
  assert.equal(listSourceFrom('revive the old thread').source_opts?.quiet_days, DEFAULT_QUIET_DAYS, 'no number = the default');
  assert.deepEqual(listSourceFrom('revive the old thread').source_opts?.workspaces, [], "no workspace = the client's own");
  assert.deepEqual(listSourceFrom('people who replied before, workspaces 12, 14 and 15').source_opts?.workspaces, [12, 14, 15]);
  assert.equal(listSourceFrom('leads already in EmailBison').list_source, 'past_replies');
  assert.deepEqual(listSourceFrom('past replies: all replies, include free mail').source_opts, { workspaces: [], statuses: [], quiet_days: DEFAULT_QUIET_DAYS, include_free: true });
  assert.equal(listSourceFrom('Dentists who interested us in Texas').list_source, 'discolike', '"interested" alone is not a source');
  // A source saved on the plan stays when a later change does not repeat the words.
  assert.equal(planSource({ brief: '', plan_feedback: 'shorter subject lines', list_source: 'past_replies', source_opts: { workspaces: [65] } }).list_source, 'past_replies');
  assert.equal(planSource({ brief: 'US roofers', plan_feedback: null, list_source: 'discolike', source_opts: null }).list_source, 'discolike');
  assert.equal(sourceOptsText({ workspaces: [65, 66], statuses: ['Interested'], quiet_days: 45 }), 'workspaces 65 + 66 · reply type Interested · quiet 45+ days');
});

const row = (x: Partial<PastReplyRow>): PastReplyRow => ({ email: 'a@a-co.com', name: 'Ann Able', company: 'A Co', status: 'Interested', stage: 'New Interested', latestReplyAt: daysAgo(90, NOW.getTime()), workspace: '65', dnc: false, clientHandling: false, ...x });
test('pickPastReplies: every exclusion is counted once at its first reason; quiet days; newest duplicate kept', () => {
  const rows = [
    row({ email: 'keep@one.com', name: 'Kay Keep' }),
    row({ email: 'KEEP@one.com', name: 'Kay Keep', latestReplyAt: daysAgo(120, NOW.getTime()), company: 'Old thread' }),
    row({ email: 'not-an-email' }),
    row({ email: 'dnc@two.com', dnc: true }),
    row({ email: 'unsub@two.com', latestReply: 'Please unsubscribe me from this list' }),
    row({ email: 'status@two.com', status: 'Do Not Contact' }),
    row({ email: 'b@three.com', status: 'Bounced' }),
    row({ email: 'x@blocked.com' }), row({ email: 'x@sub.blocked.com' }),
    row({ email: 'booked@four.com', stage: 'Booked Meeting' }), row({ email: 'won@four.com', opportunity: 'WON' }),
    row({ email: 'lost@four.com', stage: 'Lost', name: 'Lou Lost' }),
    row({ email: 'mine@five.com', clientHandling: true }),
    row({ email: 'no@six.com', status: 'Not Interested' }),
    row({ email: 'fresh@seven.com', latestReplyAt: daysAgo(10, NOW.getTime()) }),
    row({ email: 'free@gmail.com' }),
    row({ email: 'anon@eight.com', name: '' }),
    row({ email: 'taken@nine.com' }),
  ];
  const r = pickPastReplies(rows, { statuses: INTERESTED_STATUSES, quiet_days: 45, now: NOW, dncDomains: ['blocked.com'], otherPlans: new Set(['taken@nine.com']) });
  assert.equal(r.found, rows.length);
  assert.deepEqual(r.kept.map((k) => k.email), ['keep@one.com', 'lost@four.com'], 'a lost deal is not booked: kept');
  assert.equal(r.kept[0].company, 'A Co', 'the newest thread wins');
  assert.deepEqual(r.excluded, { no_email: 1, do_not_contact: 3, bounced: 1, client_dnc_domain: 2, booked_or_closed: 2, client_handling: 1, status: 1, replied_recently: 1, free_mail: 1, no_name: 1, in_other_plan: 1, duplicate: 1 });
  // Quiet days 0 keeps the fresh reply; any reply type keeps "Not Interested"; include_free keeps gmail.
  const loose = pickPastReplies(rows, { statuses: [], quiet_days: 0, include_free: true, now: NOW });
  assert.ok(['fresh@seven.com', 'no@six.com', 'free@gmail.com'].every((e) => loose.kept.some((k) => k.email === e)));
});

test('normalization: name split, domain from the email, Tier 1 contact with source past_replies; workspace ownership by name', () => {
  assert.deepEqual(splitName('Jane van Doe'), { first: 'Jane', last: 'van Doe' });
  assert.deepEqual(splitName('Cher'), { first: 'Cher', last: '' });
  assert.deepEqual(splitName('jane@x.com'), { first: '', last: '' });
  const x = toImported(row({ email: 'jane@www.Acme-A.com'.toLowerCase(), name: 'Jane Doe', company: 'Acme A', status: 'Meeting Request', stage: 'In Conversation', latestReplyAt: '2026-09-01T10:00:00.000Z' }));
  assert.equal(x.contact.domain, 'acme-a.com'); assert.equal(x.contact.first_name, 'Jane'); assert.equal(x.contact.last_name, 'Doe');
  assert.equal(x.contact.source, 'past_replies'); assert.equal(x.contact.persona_id, undefined, 'no persona: enrichment person-scope skips it');
  assert.equal(x.fit.tier, 'Tier 1'); assert.equal(x.fit.signals[0], 'Past reply: Meeting Request · In Conversation, last reply 2026-09-01');
  assert.equal(x.companyFit.decision, 'fit'); assert.equal(x.company.name, 'Acme A');
  assert.ok(sameClient('Twenty Test Media 2', 'Twenty Test Media')); assert.ok(sameClient('Twenty Test Media (old)', 'Twenty Test Media'));
  assert.ok(!sameClient('Bravo Roofing', 'Twenty Test Media'));
});

const PLAN: PlanT = {
  move: 'top_off', why_move: 'x', campaign_name: '[Twenty Test] Revive past interested', icp: 'Past interested leads', targeting: 'People who replied interested before', persona: 'Owners',
  pain: 'p', dream_outcome: 'd', proof: 'UNKNOWN', structure: 'Question → Proof → CTA', angles: [{ name: 'a', tests: 'pain point', hypothesis: 'h' }, { name: 'b', tests: 'USP', hypothesis: 'h' }],
  objections_to_preempt: [], lead_goal: 0, questions_for_alex: [],
};
const IMP: ImportResult = { source: 'past_replies', workspaces: [65, 66], workspaceNames: ['Twenty Test Media', 'Twenty Test Media 2'], filters: 'reply type Interested; quiet 45+ days', found: 14, excluded: { replied_recently: 2, do_not_contact: 3 }, excludedTotal: 5, imported: 9, companies: 8,
  sample: [{ name: 'Jane Doe', company: 'Acme A', email: 'jane@acme-a.com', signal: 'Past reply: Interested, last reply 2026-09-01' }], sheet: { url: 'https://docs.google.com/spreadsheets/d/s1' } };
test('approval 1 for an imported list: source, workspaces, filters, found → excluded by reason → imported, sample, sheet; no TAM or company-fit lines', () => {
  const a = importApprovalText({ ...PLAN, source_opts: { workspaces: [65, 66] } }, IMP, { client: 'Twenty Test Media', brief: BRIEF });
  assert.equal(a.title, 'Approve campaign plan: [Twenty Test] Revive past interested');
  assert.match(a.checked, /^List source: Past replies in EmailBison, workspaces 65 \+ 66 \(Twenty Test Media, Twenty Test Media 2\) \(no DiscoLike search\)/);
  assert.match(a.checked, /Found 14 → excluded 5 → imported 9 \(8 companies\)/);
  assert.match(a.checked, /Excluded: 3 do not contact \/ unsubscribed · 2 replied within the quiet days/);
  assert.match(a.checked, /- Jane Doe, Acme A \(acme-a\.com\): Past reply: Interested/);
  assert.match(a.checked, /Sheet: https:\/\/docs\.google\.com\/spreadsheets\/d\/s1/);
  assert.match(a.issue, /List: 9 past leads already in EmailBison, no company search/);
  for (const t of [a.issue, a.checked]) assert.doesNotMatch(t, /TAM|Market: ~|First 100 companies|fit rate/);
  assert.match(a.fix, /^✅ = verify these 9 emails \(Verify and Finalize/);
  // Approval 2's funnel for it: source and counts, no market / company lines.
  const f = importFunnelLines({ leads: 7, direct: 7, generic: 0, good: 7, risky: 1, bad: 1, sheet: 'https://s', source: 'past_replies', imported: IMP });
  assert.deepEqual(f, ['List source: Past replies in EmailBison, workspaces 65 + 66 (no company search)', 'Past leads: 14 found → 5 excluded → 9 imported (8 companies)', 'Emails verified: 7 good (78%) · 1 risky · 1 bad · Good', 'Final leads: 7 (7 direct · 0 generic) · 78% of the imported leads · Sheet: https://s']);
});

test('states: import is in progress everywhere (pipeline, siblings, HQ label and step); the stage is registered', () => {
  assert.ok(ACTIVE.includes('import')); assert.deepEqual([...IN_PROGRESS].sort(), [...ACTIVE].sort());
  assert.equal(PLAN_LABEL.import, 'Importing past leads (EmailBison)');
  assert.deepEqual(planStep('import'), { step: 4, total: 17, label: 'Importing past leads' });
  assert.ok(STAGES['leadlist.import_source'] && STAGES['leadlist.import_source'].deadlineMs > 0);
  assert.equal(IMPORTED_LADDER.ended, 'source');
});

// ---------- Fake world ----------
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
const ASK_EMPTY = { requirements: [], offer: '', goal_why: '', inboxes_for_campaign: 0, inboxes_why: '', learned: [], move_why: '', thesis_why: '', who_plain: '', opportunity: '', offer_why: '', success: '', tests: [], comparables: [], thin: '', timing: '', take: '' };
const askShape = (x: any) => (x && typeof x === 'object' && 'move' in x && 'campaign_name' in x ? { ...ASK_EMPTY, ...x } : x);
let claudeAnswers: unknown[] = [];
let db: Db, server: http.Server, base = '', google: FakeGoogle;
before(async () => {
  google = await startFakeGoogle();
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname.startsWith('/c/')) {
        return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: JSON.stringify(askShape(claudeAnswers.shift() ?? {})) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      const parts = u.pathname.split('/'); const table = parts[4]; const rows = (tables[table] ??= {});
      if (req.method === 'GET') {
        if (parts[5]) { const r = rows[parts[5]]; res.statusCode = r ? 200 : 404; return res.end(JSON.stringify(r ? { id: parts[5], fields: r } : { error: 'NOT_FOUND' })); }
        const f = u.searchParams.get('filterByFormula') ?? '';
        const ids = [...f.matchAll(/RECORD_ID\(\)='(rec\w+)'/g)].map((m) => m[1]);
        const wsIds = [...f.matchAll(/\{Workspace ID \(Bison\)\}='(\d+)'/g)].map((m) => m[1]);
        const list = Object.entries(rows).filter(([rid, r]) => (!ids.length || ids.includes(rid)) && (table !== EMAILS || !wsIds.length || wsIds.includes(String(r[EF.workspace]))));
        return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields, createdTime: '2026-11-01T00:00:00.000Z' })) }));
      }
      const b = JSON.parse(raw || '{}');
      return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
        if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
        const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
      }) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); google.close(); if (!skip) await db.end(); });

const email = (e: string, name: string, x: Record<string, unknown> = {}) => ({ [EF.leadEmail]: e, [EF.leadName]: name, [EF.company]: `${name.split(' ')[0] || 'No'} Co`, [EF.leadStatus]: 'Interested', [EF.stage]: 'New Interested', [EF.latestReplyAt]: daysAgo(90), [EF.workspace]: '65', ...x });
beforeEach(async () => {
  tables = {
    [WS]: {
      [ACME]: { Name: 'Twenty Test Media', fld48x6Yg3v6RP30W: 'Twenty Test Media', ID: 65, Status: 'Active', 'Client Type': 'Paying Client', [CLIENT_DNC]: 'blocked.com' },
      [ACME2]: { Name: 'Twenty Test Media 2', ID: 66, Status: 'Active', 'Client Type': 'Paying Client' },
      [OTHER]: { Name: 'Bravo Roofing', ID: 70, Status: 'Active', 'Client Type': 'Paying Client' },
    },
    // Every client already sent (not "new"), none past 60%: the pipeline's own triggers start nothing here.
    [CAMPAIGNS]: {
      recC0000000000001: { [CP.name]: 'Twenty v1', [CP.client]: [ACME], [CP.sent]: 1000, [CP.interested]: 5, [CP.progress]: 10, [CP.status]: 'Active' },
      recC0000000000002: { [CP.name]: 'Twenty 2 v1', [CP.client]: [ACME2], [CP.sent]: 1000, [CP.interested]: 5, [CP.progress]: 10, [CP.status]: 'Active' },
      recC0000000000003: { [CP.name]: 'Bravo v1', [CP.client]: [OTHER], [CP.sent]: 1000, [CP.interested]: 5, [CP.progress]: 10, [CP.status]: 'Active' },
    },
    [EMAILS]: {
      recE0000000000001: email('jane@acme-a.com', 'Jane Doe'),
      recE0000000000002: email('bob@bee-b.com', 'Bob Lee', { [EF.leadStatus]: 'Meeting Request', [EF.stage]: 'In Conversation', [EF.latestReplyAt]: daysAgo(60), [EF.workspace]: '66' }),
      recE0000000000003: email('carl@cee-c.com', 'Carl Mo', { [EF.leadStatus]: 'Information Request', [EF.latestReplyAt]: daysAgo(200) }),
      recE0000000000004: email('jane@acme-a.com', 'Jane Doe', { [EF.latestReplyAt]: daysAgo(100), [EF.workspace]: '66' }),
      recE0000000000005: email('recent@dee.com', 'Rita Recent', { [EF.latestReplyAt]: daysAgo(10) }),
      recE0000000000006: email('dnc@eee.com', 'Dan Dnc', { [EF.dnc]: true }),
      recE0000000000007: email('bounce@fff.com', 'Ben Bounce', { [EF.leadStatus]: 'Bounced' }),
      recE0000000000008: email('x@blocked.com', 'Xavier Block'),
      recE0000000000009: email('booked@ggg.com', 'Bea Booked', { [EF.stage]: 'Booked Meeting' }),
      recE0000000000010: email('ni@hhh.com', 'Nick No', { [EF.leadStatus]: 'Not Interested' }),
      recE0000000000011: email('free@gmail.com', 'Fay Free'),
      recE0000000000012: email('handled@iii.com', 'Hal Handled', { [EF.clientHandling]: true }),
      recE0000000000013: email('unsub@jjj.com', 'Una Unsub', { [EF.latestReply]: 'please unsubscribe me' }),
      recE0000000000014: email('inother@kkk.com', 'Ian Other'),
      recE0000000000015: email('noname@lll.com', ''),
      recE0000000000016: email('other@bravo-lead.com', 'Olga Bravo', { [EF.workspace]: '70' }),
    },
  };
  claudeAnswers = []; _resetCampaignsCache();
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, campaign_plans, lead_companies, lead_contacts, lead_list_sheets, hq_auto_launch, hq_agent_tasks, hq_agent_handoffs, list_actuals RESTART IDENTITY CASCADE');
});
function cfg(stages: string[]): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: stages, knowledgeDir: REPO, atlasCampaignsOn: true, rileyOn: false, slackDecisionsOn: false, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`,
    googleKeyFile: google.keyFile, googleImpersonateUser: 'test@example.com', googleSheetsBaseUrl: google.url };
}
const ALL = ['campaign.pipeline', 'atlas.plan', 'leadlist.import_source', 'campaign.plan_approved'];
let n = 0;
async function run(c: Config, kind: string, input: Record<string, unknown> = {}, recordId = `${kind}-${++n}`) {
  const q = await enqueue(db, { kind, recordId, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 12; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
/** Run every queued job of one kind until none is left. */
async function drain(c: Config, kind: string) {
  for (let i = 0; i < 12; i++) {
    const left = (await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind=$1 AND status IN ('queued','running')`, [kind])).rows[0].n;
    if (!left) return; await runOnce(db, c);
  }
  throw new Error(`${kind} did not settle`);
}
const newPlan = (brief: string, ws = ACME) => db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, brief) VALUES ($1,$2,'Twenty Test Media','planning',$3) RETURNING id`, [`hq:${Math.random()}`, ws, brief]).then((r) => Number(r.rows[0].id));
const planRow = (id: number) => db.query('SELECT * FROM campaign_plans WHERE id=$1', [id]).then((r) => r.rows[0]);
const cards = () => Object.entries(tables[DECISIONS] ?? {});

test('past replies, end to end: plan → import (no Generate Filters) → approval 1 with the source and counts → ✅ presses Verify and Finalize → verify, no ladder press', { skip }, async () => {
  const c = cfg(ALL);
  // Another in-progress list of this client already holds one of the people.
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec) VALUES ('t:sib',$1,'Twenty Test Media','verify','recLSIB0000000001')`, [ACME]);
  await db.query(`INSERT INTO lead_contacts (list_id, email, domain, tier, data, batch) VALUES ('recLSIB0000000001','inother@kkk.com','kkk.com','Tier 1','{}',1)`);
  const id = await newPlan(BRIEF);
  claudeAnswers = [PLAN];
  const p1 = await run(c, 'atlas.plan', { planId: id });
  assert.equal(p1.job.status, 'succeeded', p1.job.error ?? '');
  assert.match(String(p1.job.result.message), /importing the list from Past replies in EmailBison \(workspaces 65 \+ 66 · reply type Interested, Meeting Request, Info Request, Information Request · quiet 45\+ days\)/);
  let r = await planRow(id);
  assert.equal(r.state, 'import'); assert.equal(r.list_source, 'past_replies');
  assert.deepEqual(r.source_opts, { workspaces: [65, 66], statuses: INTERESTED_STATUSES, quiet_days: 45 });
  const list = tables[LEAD_LISTS][r.lead_list_rec];
  assert.equal(list[F.engineAction], undefined, 'no Generate Filters: no DiscoLike search');
  assert.equal(list[F.includeGeneric], false);
  const jobs = (await db.query(`SELECT kind, record_id, request_id FROM jobs WHERE kind='leadlist.import_source'`)).rows;
  assert.deepEqual(jobs.map((j) => [j.record_id, j.request_id]), [[r.lead_list_rec, `plan-import:${id}:${r.lead_list_rec}:r1`]]);

  // The import (Engine Status is still empty on the Lead List: the pipeline does not wait for it).
  await drain(c, 'leadlist.import_source');
  const imp = (await db.query(`SELECT status, error, result FROM jobs WHERE kind='leadlist.import_source'`)).rows[0];
  assert.equal(imp.status, 'succeeded', imp.error ?? '');
  assert.equal(imp.result.found, 15, 'workspaces 65 + 66 only (not 70)');
  assert.deepEqual(imp.result.excluded, { no_email: 0, do_not_contact: 2, bounced: 1, client_dnc_domain: 1, booked_or_closed: 1, client_handling: 1, status: 1, replied_recently: 1, free_mail: 1, no_name: 1, in_other_plan: 1, duplicate: 1 });
  assert.equal(imp.result.imported, 3); assert.equal(imp.result.companies, 3);
  const contacts = (await db.query(`SELECT email, tier, data FROM lead_contacts WHERE list_id=$1 ORDER BY email`, [r.lead_list_rec])).rows;
  assert.deepEqual(contacts.map((x) => [x.email, x.tier, x.data.source]), [['bob@bee-b.com', 'Tier 1', 'past_replies'], ['carl@cee-c.com', 'Tier 1', 'past_replies'], ['jane@acme-a.com', 'Tier 1', 'past_replies']]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM lead_companies WHERE list_id=$1 AND tier='Tier 1'`, [r.lead_list_rec])).rows[0].n, 3);
  const sheet = (await db.query(`SELECT sheet_id FROM lead_list_sheets WHERE list_id=$1 AND kind='companies'`, [r.lead_list_rec])).rows[0].sheet_id;
  const tab = google.written[sheet]['Contacts'];
  assert.equal(tab[0][0], 'Email'); assert.equal(tab.filter((x) => x[0]).length, 4, 'header + 3 people, the columns Verify reads');
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.contactGood], 3);
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.engineStatus], undefined);

  // The pipeline posts approval 1 with the source and the counts, no TAM.
  await run(c, 'campaign.pipeline');
  const said = (await db.query(`SELECT result->>'message' AS m FROM jobs WHERE kind='campaign.pipeline' ORDER BY id`)).rows.map((x) => String(x.m)).join('\n');
  assert.match(said, new RegExp(`plan ${id}: imported 3 past leads → approval 1 posted`));
  r = await planRow(id);
  assert.equal(r.state, 'approval1');
  const [decRec, card] = cards()[0];
  assert.equal(r.decision_rec, decRec); assert.equal(card[DF.action], 'Approve Campaign Plan');
  assert.match(String(card[DF.checked]), /List source: Past replies in EmailBison, workspaces 65 \+ 66 \(Twenty Test Media, Twenty Test Media 2\)/);
  assert.match(String(card[DF.checked]), /Found 15 → excluded 12 → imported 3 \(3 companies\)/);
  assert.match(String(card[DF.checked]), /Sample:\n- Bob Lee/);
  assert.doesNotMatch(`${card[DF.issue]}\n${card[DF.checked]}`, /TAM|First 100 companies/);

  // ✅ = Verify and Finalize (never Expand Companies); the plan goes to verify with a ladder that never climbs.
  const ok = await run(c, 'campaign.plan_approved', { planId: id });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  r = await planRow(id);
  assert.equal(r.state, 'verify'); assert.equal(r.copy_state, 'queued'); assert.equal(r.ladder.ended, 'source');
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.engineAction], 'Verify and Finalize');
  assert.notEqual(tables[LEAD_LISTS][r.lead_list_rec][F.sampleApproved], true);

  // Verify done: no ladder press, the plan waits for the copy as usual.
  const v = await enqueue(db, { kind: 'leadlist.verify', recordId: `fake-verify-${++n}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded' WHERE id=$1`, [v.job.id]);
  Object.assign(tables[LEAD_LISTS][r.lead_list_rec], { [F.engineAction]: null, [F.engineStatus]: 'Done', [F.engineJobId]: String(v.job.id), [F.leads]: 3, [F.finalDirect]: 3, [F.verifyGood]: 3 });
  await db.query(`UPDATE campaign_plans SET copy_state='writing' WHERE id=$1`, [id]); // Scribe is not part of this test
  const p3 = await run(c, 'campaign.pipeline');
  assert.match(String(p3.job.result.message), new RegExp(`plan ${id}: verified \\(3 leads\\), waiting for the copy`));
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.engineAction], null, 'no Expand Companies');
  assert.equal((await planRow(id)).state, 'verify');
  // Its companies are not taken away from a sibling DiscoLike list.
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec) VALUES ('t:new',$1,'Twenty Test Media','filters','recLNEW0000000001')`, [ACME]);
  assert.deepEqual(await siblingDomains(db, 'recLNEW0000000001'), []);
});

test('never a DiscoLike fallback: a dry-run, empty or failed import stops the plan with the reason; campaign-plan-continue runs the import again', { skip }, async () => {
  // Nothing left after the exclusions (quiet 365 days: every reply is newer).
  const id = await newPlan('Past interested leads, quiet 365+ days, workspace 65');
  claudeAnswers = [PLAN];
  const c = cfg(ALL);
  assert.equal((await run(c, 'atlas.plan', { planId: id })).job.status, 'succeeded');
  await drain(c, 'leadlist.import_source');
  await run(c, 'campaign.pipeline');
  let r = await planRow(id);
  assert.equal(r.state, 'stuck');
  assert.match(r.plan_error, /^past replies import found nothing to use: Past replies in workspace 65: 13 found → 13 excluded → 0 imported \(0 companies\)\. Nothing to import \(.*6 replied within the quiet days\)\. Nothing was taken from DiscoLike\. Fix it, then campaign-plan-continue \d+/);
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.engineAction], undefined, 'Generate Filters never pressed');
  assert.equal(cards().length, 0);

  // A dry run (import not in LIVE_STAGES) is not an import either.
  await db.query(`UPDATE campaign_plans SET state='import', plan_error=NULL WHERE id=$1`, [id]);
  const dry = await enqueue(db, { kind: 'leadlist.import_source', recordId: r.lead_list_rec, input: { planId: id }, requestId: `plan-import:${id}:${r.lead_list_rec}:dry`, dryRun: true, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded', result=$2 WHERE id=$1`, [dry.job.id, JSON.stringify({ dryRun: true, imported: 3, message: 'Dry run (nothing written)' })]);
  await run(c, 'campaign.pipeline');
  r = await planRow(id);
  assert.equal(r.state, 'stuck'); assert.match(r.plan_error, /ran as a dry run \(leadlist\.import_source is not in LIVE_STAGES\)/);

  // campaign-plan-continue: back at import with a new job (never DiscoLike).
  const said = await continueImport(db, c, id);
  assert.match(String(said), /^back at "import": the past replies import runs again \(job \d+\)$/);
  r = await planRow(id);
  assert.equal(r.state, 'import'); assert.equal(r.plan_error, null);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='leadlist.import_source' AND status='queued' AND request_id LIKE $1`, [`plan-import:${id}:%:retry-%`])).rows[0].n, 1);
  assert.equal(await continueImport(db, c, id), undefined, 'only for a stuck plan');

  // A workspace that is not this client's: the import fails, the plan stops with the reason.
  const id2 = await newPlan('Revive past interested leads, workspaces 65+70');
  claudeAnswers = [PLAN];
  await run(c, 'atlas.plan', { planId: id2 });
  await drain(c, 'leadlist.import_source');
  await run(c, 'campaign.pipeline');
  const r2 = await planRow(id2);
  assert.equal(r2.state, 'stuck');
  assert.match(r2.plan_error, /^past replies import failed: workspace 70 \("Bravo Roofing"\) does not look like Twenty Test Media's; nothing imported/);
});

test('a plan without a source still runs DiscoLike exactly as before (Generate Filters, no import)', { skip }, async () => {
  const id = await newPlan('US roofers, missed calls');
  claudeAnswers = [{ ...PLAN, campaign_name: '[Twenty Test] US Roofers', targeting: 'US roofers 11-50' }];
  const c = cfg(ALL);
  const j = await run(c, 'atlas.plan', { planId: id });
  assert.equal(j.job.status, 'succeeded', j.job.error ?? '');
  assert.match(String(j.job.result.message), /Generate Filters pressed$/);
  const r = await planRow(id);
  assert.equal(r.state, 'filters'); assert.equal(r.list_source, 'discolike'); assert.equal(r.source_opts, null);
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.engineAction], 'Generate Filters');
  assert.equal(tables[LEAD_LISTS][r.lead_list_rec][F.includeGeneric], true);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE kind='leadlist.import_source'`)).rows[0].n, 0);
});
