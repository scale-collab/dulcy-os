// Campaign creation part 1: the SOP move rules, the records Atlas fills, and the whole pipeline
// (trigger → plan → filters → first-100 sample → approval 1 → ✅ expand) against fake Airtable + Claude.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { loadConfig, type Config } from '../src/config.js';
import { enqueue, getJob } from '../src/queue.js';
import { runOnce } from '../src/worker.js';
import { recommendMove, leadListFields, approvalText, CP, type CampaignStat, type PlanT } from '../src/agents/campaignPlan.js';
import { LEAD_LISTS, F } from '../src/airtable/bridge.js';
import { CAMPAIGNS, LL } from '../src/airtable/campaignBuild.js';
import { DECISIONS, DF } from '../src/decisions/fields.js';
import { lintCopy, copyFields, words, CC, parseVariants, parseSubjects, reviewSequenceFields, type CopyT } from '../src/agents/scribe.js';
import { CAMPAIGN_FIELDS } from '../src/campaign/campaignFields.js';
import { addWeekdayHours, alexInput } from '../src/agents/campaignPlan.js';
import { createPlan, listPlans, planBrief } from '../src/hq/centerActions.js';
import { requestChanges, withFeedback } from '../src/hq/decisionFeedback.js';
import { clientIndex, PLAN_LABEL } from '../src/hq/campaigns.js';
import { tamNote } from '../src/stages/tamCheck.js';
import { STEP_NAMES } from '../src/activity.js';
import { createAirtableClient } from '../src/providers/airtable.js';
import { fireRuntime, settleFires } from '../src/agents/fire.js';
import type { HqUser } from '../src/hq/auth.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const url = process.env.TEST_DATABASE_URL;
const skip = !url ? 'TEST_DATABASE_URL not set' : false;

const stat = (client: string, sent: number, interested: number, over: Partial<CampaignStat> = {}): CampaignStat =>
  ({ id: `c${client}${sent}`, name: 'x', client, sent, interested, progress: 0.5, status: 'Active', canNewOffer: true, ...over });
// Agency average across all: (10+20)/(1000+2000) = 1.00% per email.
const others = [stat('B', 2000, 20)];

test('SOP move: ≥70% of the agency rate = top off; 60–70% = flagged top off; below = new vertical; locked in = new offer or copy test', () => {
  const at = (interested: number, locked = false) => { const own = [stat('A', 1000, interested)]; return recommendMove(own, [...own, ...others], locked); };
  assert.equal(at(10).move, 'top_off');
  assert.doesNotMatch(at(10).why, /FLAGGED/);
  const flagged = recommendMove([stat('A', 1000, 6.5)], [stat('A', 1000, 6.5), stat('B', 2000, 23.5)]);
  assert.equal(flagged.move, 'top_off'); assert.match(flagged.why, /FLAGGED/);
  assert.equal(recommendMove([stat('A', 1000, 5)], [stat('A', 1000, 5), stat('B', 2000, 25)]).move, 'new_vertical');
  assert.equal(recommendMove([stat('A', 1000, 5)], [stat('A', 1000, 5), stat('B', 2000, 25)], true).move, 'new_offer_or_copy_test');
  assert.equal(recommendMove([stat('A', 400, 4)], [stat('A', 400, 4), ...others]).move, 'first_campaign', 'under 500 sent is too early to judge');
  // Alex 2026-12-02: shown as two numbers only, emails per interested reply and emails per meeting; the moves above are unchanged.
  assert.match(at(10).why, /client: 1 interested per 100 emails \(agency: 1 per 100\); meetings: UNKNOWN\)/);
  const full = recommendMove([stat('A', 1000, 8, { replies: 80, meetings: 2 })], [stat('A', 1000, 8, { replies: 80, meetings: 2 }), stat('B', 2000, 22, { replies: 100, meetings: 6 })]);
  assert.equal(full.move, 'top_off');
  assert.deepEqual(full.numbers, ['1 interested per 125 emails (agency: 1 per 100)', '1 meeting per 500 emails (agency: 1 per 375)'], 'two numbers, no % of replies (Alex 2026-12-02)');
  assert.match(full.why, /^At or near the agency average \(client: 1 interested per 125 emails \(agency: 1 per 100\); 1 meeting per 500 emails \(agency: 1 per 375\)\): top off/);
  for (const r of [at(10), at(6.5), full]) assert.doesNotMatch(r.why, /interested per email|\d%\s*interested per|per 1,000/, 'never "% interested per email"');
});

// The planner asks Claude with every field required (empty allowed; 'Schema is too complex' fix, 2026-11-30 ET):
// a fake plan answer gets the missing fields as empty, like the real model returns them.
const ASK_EMPTY = { requirements: [], offer: '', goal_why: '', inboxes_for_campaign: 0, inboxes_why: '', learned: [], move_why: '', thesis_why: '', who_plain: '', opportunity: '', offer_why: '', success: '', tests: [], comparables: [], thin: '', timing: '', take: '' };
const askShape = (x: any) => (x && typeof x === 'object' && 'move' in x && 'campaign_name' in x ? { ...ASK_EMPTY, ...x } : x);
const PLAN: PlanT = {
  move: 'top_off', why_move: 'At the agency average (1.00% vs 1.00%).', campaign_name: '[Acme] US Roofers, 11-50 Empl - DiscoLike (Missed Calls)',
  icp: 'US roofing companies, 11-50 staff', targeting: 'US roofing contractors with 11-50 employees; exclude franchises', persona: 'Owners, founders, GMs; cut office staff',
  pain: 'Missed calls lose jobs', dream_outcome: 'More booked jobs', proof: 'UNKNOWN: ask Alex for proof', structure: 'Question → Proof → CTA',
  angles: [{ name: 'Missed calls', tests: 'pain point', hypothesis: 'Owners feel lost calls' }, { name: 'Speed to lead', tests: 'solution angle', hypothesis: 'Fast replies win' }, { name: 'extra', tests: 'USP', hypothesis: 'dropped' }],
  objections_to_preempt: ['Already have a receptionist'], lead_goal: 2000, goal_why: 'a set 2,000-lead roofing test', questions_for_alex: ['Which client result can we use as proof?'],
};

test('Lead List fields: same fields as the Lead List Center screen, first 100 sample, Generate Filters pressed', () => {
  const f = leadListFields(PLAN, 'recW', 'recC');
  assert.equal(f[F.name], PLAN.campaign_name);
  assert.equal(f['fldlOo9lL9jvvhGo9'], PLAN.campaign_name, 'Airtable main column (File Name) gets the same name');
  assert.deepEqual(f[F.client], ['recW']); assert.deepEqual(f[LL.whichCampaign], ['recC']);
  assert.equal(f[F.icp], PLAN.targeting); assert.equal(f[F.sampleSize], 100); assert.equal(f[F.expansionTarget], 6000, 'yield math (Alex 2026-11-30; margin 1.5 since 2026-12-04): 2,000 leads ÷ est. 0.5 (roofers: other B2B) × 1.5; was lead goal ÷ 4, then a fixed 1,000');
  assert.equal(f[F.runsOnEngine], true); assert.equal(f[F.engineAction], 'Generate Filters');
  assert.match(String(f[F.thesis]), /Angles to test in Email 1:\n1\. Missed calls \(tests pain point\)/);
});

test('Approval 1 text: the plan, the sample result and the questions', () => {
  const a = approvalText(PLAN, { good: 81, bad: 19, fitRate: '81%', summary: 'Mostly roofers', sheet: 'https://sheet' });
  assert.match(a.title, /Approve campaign plan: \[Acme\]/);
  assert.match(a.checked, /First 100 companies: 81 fit, 19 not \(81%, Good\) · Sheet: https:\/\/sheet/);
  assert.match(a.details, /What the first 100 look like: Mostly roofers/);
  assert.match(a.checked, /Questions for you:\n- Which client result/);
  assert.match(a.fix, /\n❌ = stop here, nothing more is spent/);
});

const B1 = 'Hi {FIRST_NAME},\n\nMost roofers in your area lose a job every time a call goes to voicemail after 5pm.\n\nWe set up a system that answers and books those calls for {COMPANY} within a minute, so no lead goes cold.\n\nWorth a look?';
const B2 = 'Hi {FIRST_NAME},\n\nWhen a homeowner calls three roofers, the first one to answer usually gets the job.\n\nWe help {COMPANY} answer every call in under a minute, day or night, without hiring another person for the phones.\n\nOpen to seeing how?';
const COPY: CopyT = {
  email1: [{ angle: 'Missed calls', subject: 'missed calls', body: B1 }, { angle: 'Speed to lead', subject: 'first to answer', body: B2 }],
  followups: [
    { step: 2, purpose: 'clarify', thread_reply: true, subject: '', body: 'Hi {FIRST_NAME}, the short version: every call to {COMPANY} gets answered and booked, even at night. Want the details?' },
    { step: 3, purpose: 'value', thread_reply: true, subject: '', body: 'Last one from me, {FIRST_NAME}. If missed calls are not a problem at {COMPANY}, no worries at all. If they are, reply yes and I will send the details.' },
  ],
  custom_variables: [], claims: [{ claim: 'answers in under a minute', source: 'offer' }], questions_for_alex: [], notes: 'Tests pain (missed calls) vs solution (speed).',
};

test('Scribe rule checks: clean copy passes; length, links, call ask, subject, spintax, unknown variables and the 2-angle rule are caught', () => {
  assert.deepEqual(lintCopy(COPY), []);
  assert.ok(words(B1) >= 30 && words(B1) <= 75);
  const bad: CopyT = { ...COPY, email1: [{ angle: 'a', subject: 'Quick question for you?', body: 'Hi {FIRST_NAME}, see https://x.com; want to book a call? {Hi|Hello} {CITY}' }], followups: [{ ...COPY.followups[0], body: 'Just following up on my last note.' }] };
  const p = lintCopy(bad).join('\n');
  for (const re of [/needs exactly 2 angles/, /words \(30-75\)/, /subject "Quick question for you\?" is 4 words/, /has punctuation/, /a link/, /a semicolon/, /spintax/, /unknown variable \{CITY\}/, /asks for a call/, /Email 2: has "following up"/]) assert.match(p, re);
  assert.deepEqual(lintCopy({ ...bad, email1: COPY.email1, followups: [] }, { allowCall: true, variables: ['CITY'] }), [], 'call ask allowed when it is the only logical step; custom variables when the list has them');
});

test('Scribe never calls the offer an audit (Alex 2026-12-04); showing what we found is fine', () => {
  const audit: CopyT = { ...COPY, followups: [{ ...COPY.followups[0], body: 'Hi {FIRST_NAME}, want a free audit of {COMPANY}? Reply yes.' }] };
  assert.match(lintCopy(audit).join('\n'), /Email 2: has the word "audit"/);
  const show: CopyT = { ...COPY, followups: [{ ...COPY.followups[0], body: 'Hi {FIRST_NAME}, I can show you why ChatGPT recommends other brands over {COMPANY}. Want it?' }] };
  assert.deepEqual(lintCopy(show), []);
});

test('Scribe writes the Campaign Center format: Email 1 as Variant 1 / Variant 2, sequence fields, thread replies, Internal Review', () => {
  const f = copyFields(COPY);
  assert.equal(f[CC.review[0].subject], 'Variant 1: missed calls\nVariant 2: first to answer');
  assert.match(String(f[CC.review[0].body]), /^Variant 1\nHi \{FIRST_NAME\},[\s\S]*\n\nVariant 2\nHi \{FIRST_NAME\},/);
  assert.equal(f[CC.seq[0][1].body], B2); assert.equal(f[CC.variants[0]], '2');
  assert.equal(f[CC.thread[2]], true); assert.equal(f[CC.seq[1][0].subject], ''); assert.equal(f[CC.workflow], 'Internal Review');
  assert.equal(f[CC.seq[3][0].body], undefined, 'no step 4 written when Scribe wrote 3 emails');
});

test('Refresh copy: any number of review variants (3 here), labels stripped, counts set; plain copy = 1 variant', () => {
  assert.deepEqual(parseVariants('Variant 1\nfirst\n\nVariant 2: second\n\nVariant 3 - third'), ['first', 'second', 'third']);
  assert.deepEqual(parseVariants('just one email, mentions a variant 2 in passing'), ['just one email, mentions a variant 2 in passing']);
  // MJJ 2026-12-08: Airtable kept the review subject on one line and "Variant 1: Mexico production" was sent.
  assert.deepEqual(parseSubjects('Variant 1: Mexico production Variant 2: made to order'), ['Mexico production', 'made to order']);
  assert.deepEqual(parseSubjects('Variant 1: a\nVariant 2: b'), ['a', 'b']);
  assert.deepEqual(parseSubjects('quick question'), ['quick question']);
  const one = reviewSequenceFields([{ subject: 'Variant 1: Mexico production Variant 2: made to order', body: 'Variant 1\nx\n\nVariant 2\ny' }, { subject: '', body: '' }, { subject: '', body: '' }, { subject: '', body: '' }]);
  assert.equal(one.fields[CAMPAIGN_FIELDS['Campaign Subject 1 Version 1']], 'Mexico production');
  assert.equal(one.fields[CAMPAIGN_FIELDS['Campaign Subject 1 Version 2']], 'made to order');
  const r = reviewSequenceFields([{ subject: 'Variant 1: a\nVariant 2: b\nVariant 3: c', body: 'Variant 1\nx\n\nVariant 2\ny\n\nVariant 3\nz' }, { subject: '', body: 'follow up' }, { subject: '', body: '' }, { subject: '', body: '' }]);
  assert.deepEqual(r.counts.slice(1, 3), [3, 1]);
  assert.equal(r.fields.fldaioqEyiX4R0cFe, 'c', 'Campaign Subject 1 Version 3'); assert.equal(r.fields.fldYltiXCNiZ4hY7c, 'z', 'Campaign Body 1 Version 3');
  assert.equal(r.fields[CC.variants[0]], '3'); assert.equal(r.fields[CC.seq[1][0].body], 'follow up');
});

test('Client review clock: 48 weekday hours (Friday noon → Tuesday noon)', () => {
  assert.equal(addWeekdayHours(new Date('2026-11-27T12:00:00Z'), 48).toISOString(), '2026-12-01T12:00:00.000Z');
});

// ---------- End to end ----------
let db: Db, server: http.Server, base = '';
let tables: Record<string, Record<string, Record<string, unknown>>> = {};
let claudeAnswers: unknown[] = []; let claudeCalls: any[] = []; let takeCalls: any[] = [];
const TAKE_ANSWER = 'Roofers reply when the email names the jobs lost to missed calls; I expect about 1 interested per 400 emails, close to this client\'s 1 per 100 so far.';
let discoCount: number | 'fail' = 18_400; let discoCalls: Record<string, string>[] = [];
const WS = 'tblcjRBGJEWh5KgOt';
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname.startsWith('/c/')) {
        // Atlas's take (Alex 2026-11-30): its own small call, answered here without using the queue.
        if (/Write YOUR TAKE/.test(raw)) { takeCalls.push(JSON.parse(raw)); return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify({ take: TAKE_ANSWER }) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } })); }
        claudeCalls.push(JSON.parse(raw));
        return res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: JSON.stringify(askShape(claudeAnswers.shift())) }], stop_reason: 'end_turn', stop_details: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      if (u.pathname === '/d/v1/count') { // DiscoLike's free count (Check TAM)
        discoCalls.push(Object.fromEntries(u.searchParams));
        if (discoCount === 'fail') { res.statusCode = 500; return res.end('{}'); }
        return res.end(JSON.stringify({ count: discoCount }));
      }
      if (u.pathname.startsWith('/a/')) {
        const table = u.pathname.split('/')[4]; const rows = (tables[table] ??= {});
        if (req.method === 'GET') {
          const f = u.searchParams.get('filterByFormula') ?? '';
          const id = /RECORD_ID\(\)='(rec\w+)'/.exec(f)?.[1];
          const name = /\{Name\}='((?:\\'|[^'])*)'/.exec(f)?.[1]?.replace(/\\'/g, "'");
          const list = Object.entries(rows).filter(([rid, r]) => (!id || rid === id) && (name === undefined || r[CP.name] === name));
          return res.end(JSON.stringify({ records: list.map(([rid, fields]) => ({ id: rid, fields })) }));
        }
        const b = JSON.parse(raw || '{}');
        return res.end(JSON.stringify({ records: (b.records ?? []).map((r: any) => {
          if (req.method === 'PATCH') { Object.assign((rows[r.id] ??= {}), r.fields); return r; }
          const rid = `recNew${String(Object.keys(rows).length).padStart(11, '0')}`; rows[rid] = { ...r.fields }; return { id: rid, fields: r.fields };
        }) }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  if (!skip) { db = createPool(url!); await migrate(db); }
});
after(async () => { server.close(); if (!skip) await db.end(); });
beforeEach(async () => {
  tables = {}; claudeAnswers = []; claudeCalls = []; takeCalls = []; discoCount = 18_400; discoCalls = [];
  if (!skip) await db.query('TRUNCATE jobs, steps, receipts, events, campaign_plans, hq_card_revisions RESTART IDENTITY CASCADE');
});
function cfg(stage: string): Config {
  return { ...loadConfig({ ENGINE_SECRET: 'x'.repeat(40), DATABASE_URL: url ?? 'postgres://x' } as NodeJS.ProcessEnv),
    dryRun: false, liveStages: [stage], knowledgeDir: REPO, anthropicApiKey: 'sk-test', anthropicBaseUrl: `${base}/c`, airtableApiKey: 'at', airtableBaseUrl: `${base}/a`, discoLikeApiKey: 'dk', discoLikeBaseUrl: `${base}/d` };
}
let n = 0;
async function run(kind: string, input: Record<string, unknown> = {}) {
  const c = cfg(kind);
  const q = await enqueue(db, { kind, recordId: `${kind.replace('.', '-')}-${++n}`, input, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  for (let i = 0; i < 10; i++) { await runOnce(db, c); const j = await getJob(db, q.job.id); if (['succeeded', 'failed', 'needs_review'].includes(j!.job.status)) return j!; }
  throw new Error('job did not settle');
}
/** What the Lead List bridge does after it runs a button: clear the action, write the job and its status. */
async function bridgeDone(listRec: string, kind: string, extra: Record<string, unknown> = {}) {
  const q = await enqueue(db, { kind, recordId: `fake-${kind}-${++n}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded' WHERE id=$1`, [q.job.id]);
  Object.assign(tables[LEAD_LISTS][listRec], { [F.engineAction]: null, [F.engineStatus]: 'Done', [F.engineJobId]: String(q.job.id), ...extra });
}

test('Campaign creation end to end: 60% trigger → Atlas plan → filters → sample → approval 1 → ✅ expand; nothing sent', { skip }, async () => {
  tables[WS] = { recW0000000000001: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7, Status: 'Active', 'Client Type': 'Paying Client' } };
  tables[CAMPAIGNS] = {
    recC0000000000001: { [CP.name]: 'Acme Roofers v1', [CP.client]: ['recW0000000000001'], [CP.sent]: 1000, [CP.interested]: 10, [CP.progress]: 65, [CP.status]: 'Active' },
    recC0000000000002: { [CP.name]: 'Other', [CP.client]: ['recX0000000000001'], [CP.sent]: 2000, [CP.interested]: 20, [CP.progress]: 30, [CP.status]: 'Active' },
  };

  // 1. The pipeline sees Acme's campaign past 60% and opens one plan (and only one, on later runs).
  const p1 = await run('campaign.pipeline');
  assert.equal(p1.job.status, 'succeeded', p1.job.error ?? '');
  assert.match(String(p1.job.result.message), /plan 1 started for Acme \(next:recC0000000000001\)/);
  await run('campaign.pipeline');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM campaign_plans')).rows[0].n, 1, 'same trigger never opens a second plan');

  // 2. Atlas writes the plan: Campaign + Lead List records, Generate Filters pressed.
  claudeAnswers = [PLAN];
  const a = await run('atlas.plan', { planId: 1 });
  assert.equal(a.job.status, 'succeeded', a.job.error ?? '');
  assert.match(claudeCalls[0].system.map((s: any) => s.text).join('\n'), /Next campaign/i, 'Atlas reads the next-campaign rules');
  assert.match(JSON.stringify(claudeCalls[0].messages), /Recommended move \(Alex's SOP, computed\): top_off/);
  const [campRec, camp] = Object.entries(tables[CAMPAIGNS]).find(([, r]) => r[CP.name] === PLAN.campaign_name)!;
  assert.match(String(camp[CP.thesis]), /^What we learned: .*\nCampaign thesis: Top up/, 'the Campaign record holds the thesis (Alex 2026-11-30)');
  const [listRec, list] = Object.entries(tables[LEAD_LISTS])[0];
  assert.equal(list[F.engineAction], 'Generate Filters'); assert.deepEqual(list[LL.whichCampaign], [campRec]);
  const plan = (await db.query('SELECT * FROM campaign_plans WHERE id=1')).rows[0];
  assert.equal(plan.state, 'filters'); assert.equal(plan.plan.angles.length, 2, 'only 2 angles kept');

  // 3. Filters done → Check TAM (free count, Alex 2026-11-28) → TAM Check written → the pipeline presses Run Company Sample.
  const FILTERS = { country: 'US', employee_range: '11,50' };
  await bridgeDone(listRec, 'leadlist.filters', { [F.filtersJson]: JSON.stringify(FILTERS) });
  await db.query(`UPDATE jobs SET result=$2 WHERE id=$1`, [Number(tables[LEAD_LISTS][listRec][F.engineJobId]), JSON.stringify({ sizing: { leadGoal: 3000, companiesNeeded: 7500, countYield: 0.6, enough: true, widened: [] } })]);
  await run('campaign.pipeline');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'tam');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], null, 'the sample waits for the TAM');
  const tamJobs = (await db.query(`SELECT record_id, status, dry_run, input FROM jobs WHERE kind='leadlist.tam'`)).rows;
  assert.equal(tamJobs.length, 1); assert.equal(tamJobs[0].record_id, listRec); assert.equal(tamJobs[0].status, 'queued');
  assert.equal(tamJobs[0].input.sizing.companiesNeeded, 7500, 'the filter stage\'s size goal goes with it');
  await run('campaign.pipeline'); // the worker runs the queued Check TAM first, then the pipeline
  const tam = JSON.parse(String(tables[LEAD_LISTS][listRec][F.tamCheck]));
  assert.equal(tam.status, 'complete'); assert.equal(tam.count, 18_400); assert.equal(tam.version, 1);
  assert.equal(tam.source, JSON.stringify(FILTERS), 'the saved filters, as the Check TAM button sends them');
  assert.equal(tam.params.country, 'US'); assert.ok(tam.checkedAt); assert.match(String(tam.requestId), /^plan-tam:1:\d+$/);
  assert.deepEqual(tam.notes, ['TAM 18,400 companies (~11,040 real) — big enough. Goal ~7,500 companies (3,000 leads).']);
  assert.equal(discoCalls.length, 1, 'one free count');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Run Company Sample');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'sample');

  // 4. Sample done → approval 1 goes to Decisions (Slack ✅/❌).
  await bridgeDone(listRec, 'leadlist.sample', { [F.companyGood]: 81, [F.companyBad]: 19, [F.companyFitRate]: '81%' });
  await run('campaign.pipeline');
  const dec = Object.values(tables[DECISIONS] ?? {})[0];
  assert.equal(dec[DF.action], 'Approve Campaign Plan'); assert.equal(dec[DF.agent], 'Atlas'); assert.equal(dec[DF.status], 'New');
  assert.deepEqual(JSON.parse(String(dec[DF.actionInput])), { planId: 1 });
  assert.match(String(dec[DF.checked]), /First 100 companies: 81 fit, 19 not \(81%, Good\)/);
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'approval1');

  // 5. ✅ → sample approved, Expand Companies pressed, Scribe queued.
  // No inboxes on record for Acme: the plan's own targeted size (it has its reason, goal_why) is the goal (Alex 2026-12-02).
  const ok = await run('campaign.plan_approved', { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  assert.equal(tables[LEAD_LISTS][listRec][F.sampleApproved], true);
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Expand Companies');
  const st = async () => (await db.query('SELECT state, copy_state, copy_round FROM campaign_plans WHERE id=1')).rows[0];
  assert.deepEqual(await st(), { state: 'expand', copy_state: 'queued', copy_round: 1 });

  // 6. Scribe drafts, the reviewer pass fixes, the copy lands on the Campaign.
  claudeAnswers = [COPY, { issues: ['Email 3 was too long'], copy: COPY }];
  const sc = await run('scribe.copy', { planId: 1 });
  assert.equal(sc.job.status, 'succeeded', sc.job.error ?? '');
  assert.match(String(sc.job.result.message), /1 fixed by review, all rule checks pass/);
  const sys = claudeCalls[1].system.map((b: any) => b.text).join('\n');
  assert.match(sys, /Scribe playbook/); assert.match(sys, /Standing rules/);
  assert.match(JSON.stringify(claudeCalls[1].messages), /Missed calls \(tests pain point\)/, 'Scribe writes from the approved plan');
  assert.match(JSON.stringify(claudeCalls[2].messages), /Draft to review/);
  assert.equal(tables[CAMPAIGNS][campRec][CC.workflow], 'Internal Review');
  assert.equal(tables[CAMPAIGNS][campRec][CC.seq[0][0].body], B1);
  assert.equal((await st()).copy_state, 'ready');

  // 7. The list path: contacts sample (85% usable → continues by itself), all contacts, verify, the SOP ladder, skip enrichment, QA.
  assert.equal(tables[LEAD_LISTS][listRec][F.expansionTarget], 6000, 'first pull by yield math: 2,000 ÷ est. 0.5 (roofers) × 1.5');
  await bridgeDone(listRec, 'leadlist.expand'); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Find Contacts');
  await bridgeDone(listRec, 'leadlist.contacts', { [F.contactFitRate]: '85%' }); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.contactApproved], true); assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Find Contacts');
  await bridgeDone(listRec, 'leadlist.contacts'); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Verify and Finalize');
  // Pull 6,000: 1,800 verified leads (0.3 per company) → short 200 ÷ 0.3 × 1.5 = 1,000 → Expand companies to 7,000 (one pull).
  await bridgeDone(listRec, 'leadlist.verify', { [F.companyGood]: 6000, [F.leads]: 1800 });
  const r1 = await run('campaign.pipeline');
  assert.match(String(r1.job.result.message), /Measured 0\.3 leads\/company on 6,000 companies → 1,800 leads; short 200: 200 ÷ 0\.3 × 1\.5 = 1,000 more companies → going to 7,000 → Expand companies to 7,000/);
  assert.match(String(r1.job.result.message), /💡 Yield is low \(0\.3 leads\/company\)/, 'low yield: what could raise it (nothing switched on)');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Expand Companies'); assert.equal(tables[LEAD_LISTS][listRec][F.expansionTarget], 7000);
  assert.equal(tables[LEAD_LISTS][listRec][F.useLeadMagic], undefined, 'LeadMagic is never ticked by the ladder');
  assert.equal((await st()).state, 'expand');
  await bridgeDone(listRec, 'leadlist.expand'); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Find Contacts'); assert.equal((await st()).state, 'contacts', 'a later rung skips the contact sample');
  await bridgeDone(listRec, 'leadlist.contacts'); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Verify and Finalize');
  await bridgeDone(listRec, 'leadlist.verify', { [F.companyGood]: 7000, [F.leads]: 2400, [F.finalDirect]: 2000, [F.finalGeneric]: 400, [F.verifyGood]: 2300, [F.verifyRisky]: 100 }); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Skip Enrichment');
  const lad = (await db.query('SELECT ladder FROM campaign_plans WHERE id=1')).rows[0].ladder;
  assert.equal(lad.ended, 'goal'); assert.equal(lad.goalLeads, 2000); assert.equal(lad.capacity, null, 'never the inboxes (Alex 2026-11-30)');
  assert.deepEqual(lad.rungs.map((g: any) => [g.companies, g.leads]), [[6000, 1800], [7000, 2400]]);
  assert.equal(lad.est.key, 'other_b2b');
  await bridgeDone(listRec, 'leadlist.skipenrich'); await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Run Automated QA');
  // 7b. QA Failed (a finished job, Engine Status Done) stops the plan instead of posting "QA passed" (2026-11-30)…
  await bridgeDone(listRec, 'leadlist.qa', { [LL.qa]: 'Failed', [F.engineMessage]: 'Structural QA failed. 2104 rows checked.' }); await run('campaign.pipeline');
  assert.equal((await st()).state, 'stuck');
  assert.match(String((await db.query('SELECT plan_error FROM campaign_plans WHERE id=1')).rows[0].plan_error), /^QA failed \(QA Status Failed\): Structural QA failed.*campaign-plan-continue 1/);
  assert.ok(!Object.values(tables[DECISIONS]).some((d) => d[DF.action] === 'Approve Campaign Copy'), 'no approval 2 for a failed QA');
  // …and campaign-plan-continue presses Run Automated QA again through the Engine Action (never a raw stage write).
  const { continueFailedQa } = await import('../src/agents/campaignPlan.js');
  const qaAt = createAirtableClient({ apiKey: 'at', baseId: 'app', baseUrl: `${base}/a` });
  assert.match(String(await continueFailedQa(db, qaAt, 1, listRec, { kind: 'leadlist.qa', status: 'succeeded' })), /back at "qa": pressed Run Automated QA again/);
  assert.equal(tables[LEAD_LISTS][listRec][F.engineAction], 'Run Automated QA');
  assert.equal(tables[LEAD_LISTS][listRec][LL.stage], undefined, 'the stage is never written by the CLI');
  assert.equal((await st()).state, 'qa');
  await bridgeDone(listRec, 'leadlist.qa', { [LL.qa]: 'Passed' }); await run('campaign.pipeline');
  assert.equal(await continueFailedQa(db, qaAt, 1, listRec, { kind: 'leadlist.qa', status: 'succeeded' }), undefined, 'QA passed: nothing to press');

  // 8. Approval 2: copy + list in Slack.
  const dec2 = Object.values(tables[DECISIONS]).find((d) => d[DF.action] === 'Approve Campaign Copy')!;
  assert.equal(dec2[DF.agent], 'Atlas', 'campaign cards come from Atlas (org chart, 2026-11-30)');
  // Alex 2026-11-30: the leads and the copy on the card; the yield math and its tips in the team details.
  // Alex 2026-11-30 evening: the funnel with % and a score per line, and where the goal comes from.
  // Atlas's take (Alex 2026-11-30): why it will work + the success he expects; never the counts shown below it.
  assert.equal(String(dec2[DF.issue]).split('\n')[0], `Atlas's take: ${TAKE_ANSWER}`, 'the model\'s take, from the real history');
  assert.match(String(dec2[DF.issue]), /\nMarket: ~18,400 matching companies \(Check TAM: the filters alone, counted without the lookalike search\)\nCompanies: 7,000 usable/m, 'Atlas\'s take on top, the market above Companies');
  assert.equal(takeCalls.length, 1);
  assert.match(JSON.stringify(takeCalls[0].messages), /Client's past results: 1 interested per 100 emails/, 'the take reads the real history');
  assert.equal((await db.query('SELECT atlas_take FROM campaign_plans WHERE id=1')).rows[0].atlas_take, TAKE_ANSWER, 'kept on the plan');
  assert.doesNotMatch(String(dec2[DF.issue]).split('\n')[0], /emails;|final leads|copy questions?/, 'the take does not repeat the card\'s counts');
  assert.match(String(dec2[DF.issue]), /\nEmails verified: 2,300 good \(96%\) · 100 risky · /);
  assert.match(String(dec2[DF.issue]), /\nFinal leads: 2,400 \(2,000 direct · 400 generic\) · goal 2,000 · 0\.34 per company · Good\n/, 'goal met = Good, whatever the per-company yield (Alex 2026-11-30)');
  assert.match(String(dec2[DF.issue]), /\nGoal 2,000 = the plan's targeted size \(a set 2,000-lead roofing test\); the client's sending inboxes could not be read$/, 'the goal says where it comes from (no inboxes on record for this client)');
  assert.doesNotMatch(String(dec2[DF.issue]), /Short of|still growing/, 'goal reached: no shortfall line');
  assert.doesNotMatch(String(dec2[DF.issue]) + String(dec2[DF.checked]) + String(dec2[DF.details]), /LeadMagic|max_coverage|\$0\.002|leads\/company|TAM used up|Measured/, 'no yield math, provider tips or costs anywhere (Alex 2026-11-30)');
  assert.match(String(dec2[DF.checked]), /^\*Email 1\*\nVariant A · [^\n]+\n[^]*\n\nVariant B · [^\n]+\nSubject: first to answer\n\nHi \{FIRST_NAME\},\n\nWhen a homeowner/);
  assert.doesNotMatch(String(dec2[DF.checked]), /LeadMagic|max_coverage|leads\/company|Goal:|Variables|QA passed/);
  assert.equal((await st()).state, 'approval2');

  // 9. ✅ → Client Review in the portal with the 48-hour clock.
  const ca = await run('campaign.copy_approved', { planId: 1 });
  assert.equal(ca.job.status, 'succeeded', ca.job.error ?? '');
  const camp2 = tables[CAMPAIGNS][campRec];
  assert.equal(camp2[CC.workflow], 'Client Review'); assert.equal(camp2[CC.approvalSource], '');
  assert.ok(new Date(String(camp2[CC.autoApproveAt])).getTime() - new Date(String(camp2[CC.submittedAt])).getTime() >= 48 * 3600_000);

  // 10. Client asks for copy changes in the portal → Scribe rewrites with the notes → approval 2 again.
  Object.assign(camp2, { [CC.workflow]: 'Changes Requested', [CC.clientFeedback]: ['Request Changes'], [CC.selectChanges]: ['Copy'], [CC.reviewFeedback]: ['Mention we work with roofers in Texas'] });
  await run('campaign.pipeline');
  assert.deepEqual(await st(), { state: 'approval2_wait', copy_state: 'queued', copy_round: 2 });
  claudeAnswers = [COPY, { issues: [], copy: COPY }];
  await run('scribe.copy', { planId: 1 });
  assert.match(JSON.stringify(claudeCalls[3].messages), /Mention we work with roofers in Texas/);
  await run('campaign.pipeline');
  const again = Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === 'Approve Campaign Copy');
  assert.equal(again.length, 2);
  assert.match(String(again[1][DF.issue]), /\nFinal leads: 2,400 \(2,000 direct · 400 generic\)/, 'a rewrite reads the list again: the card still shows the leads');
  await run('campaign.copy_approved', { planId: 1 });
  // 10b. The round-1 "Request Changes" is still on the Campaign: not a new answer (2026-12-04, MJJ Repair Overflow was pulled back by it).
  assert.equal(tables[CAMPAIGNS][campRec][CC.workflow], 'Client Review');
  await run('campaign.pipeline');
  assert.equal((await st()).state, 'client_review', 'old portal feedback does not start another rewrite');
  assert.equal(Object.values(tables[DECISIONS]).filter((d) => d[DF.action] === 'Approve Campaign Copy').length, 2, 'no extra card');

  // 11. Client approves (or 48h auto-approve) → client_approved (build + launch is part 3).
  Object.assign(tables[CAMPAIGNS][campRec], { [CC.workflow]: 'Approved', [CC.approvalSource]: 'Auto-approved after 48 business hours' });
  const fin = await run('campaign.pipeline');
  assert.match(String(fin.job.result.message), /client approved \(Auto-approved after 48 business hours\)/);
  assert.equal((await st()).state, 'client_approved');
  assert.equal(claudeCalls.length, 5, 'plan 1 + copy 2 rounds × (draft + review)');

  // 12. Part 3: copy back in place (the auto-approve flow overwrote it with the labelled review text) + spintax requested.
  const C = tables[CAMPAIGNS][campRec];
  C[CC.seq[0][0].body] = 'Variant 1\nbroken labelled text';
  await run('campaign.pipeline');
  assert.equal(C[CC.seq[0][0].body], B1, 'sequence restored from the approved copy');
  assert.equal(C[CC.seq[0][1].body], B2);
  assert.equal(C[CC.workflow], 'Spintax in Progress'); assert.equal(C.fldsvgKf6U5zDOygf, true, 'create_spintax pressed');
  assert.equal(C[CC.approvalSource], 'Auto-approved after 48 business hours', 'an existing approval source is kept');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'spintax');
  await run('campaign.pipeline');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'spintax', 'waits for the spintax step');

  // 13. Spintax done → the client's free healthy inboxes → Build Campaign.
  C.fldZABZwE9SmnwMv3 = 'Spintax Generated';
  tables.tblMSOBJ0wMgxSg4l = {
    recA0000000000001: { flduDcGap2GSsqUia: ['recW0000000000001'], fldR19WUqSSBVQcPO: 11, fldzAnqlrgiM6iIg5: 98 },
    recA0000000000002: { flduDcGap2GSsqUia: ['recW0000000000001'], fldR19WUqSSBVQcPO: 12, fldJJWRwowtWJhIfg: ['recC0000000000002'] },
    recA0000000000003: { flduDcGap2GSsqUia: ['recW0000000000001'], fldR19WUqSSBVQcPO: 13, fldzAnqlrgiM6iIg5: 50 },
    recA0000000000004: { flduDcGap2GSsqUia: ['recX0000000000001'], fldR19WUqSSBVQcPO: 14 },
  };
  tables[CAMPAIGNS].recC0000000000002.fldZABZwE9SmnwMv3 = 'Active';
  await run('campaign.pipeline');
  assert.deepEqual(C.fldi906rwZ9YOpU64, ['recA0000000000001'], 'only the free, healthy, warmed inbox of this client');
  assert.equal(C.fldsvWSdSkH8y16wW, 'Build Campaign'); assert.equal(C.flds0oKDXF1XgQUeI, true);

  // 14. Built → Launch Campaign (the launch checks run in that stage) → live.
  const campaignDone = async (kind: string) => {
    const q = await enqueue(db, { kind, recordId: `fake-${kind}-${++n}`, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
    await db.query(`UPDATE jobs SET status='succeeded' WHERE id=$1`, [q.job.id]);
    Object.assign(C, { fldsvWSdSkH8y16wW: null, fldBIuY7HML1wycLr: 'Done', fldx3JS89Nu10OjeT: String(q.job.id), fldtsSMcX9XX4h1Vc: 'ok' });
  };
  await campaignDone('campaign.build'); await run('campaign.pipeline');
  assert.equal(C.fldsvWSdSkH8y16wW, 'Launch Campaign');
  await campaignDone('campaign.launch'); const live = await run('campaign.pipeline');
  assert.match(String(live.job.result.message), /LIVE/);
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'live');
});

test('Check TAM note: big enough / small after widening / small / failed / no size goal (pure)', () => {
  const sz = { leadGoal: 3000, companiesNeeded: 7500, countYield: 0.6, enough: false, widened: ['employees 11-50 → 1-200'] };
  assert.deepEqual(tamNote({ status: 'complete', count: 1240 }, sz), { note: 'TAM 1,240 companies (~744 real) — small; filters were widened as far as allowed. Goal ~7,500 companies (3,000 leads).', small: true });
  assert.match(tamNote({ status: 'complete', count: 1240 }, { ...sz, enough: true, widened: [] }).note, /— small; below the size goal\./);
  assert.deepEqual(tamNote({ status: 'complete', count: 20_000 }, sz), { note: 'TAM 20,000 companies (~12,000 real) — big enough. Goal ~7,500 companies (3,000 leads).', small: false });
  assert.deepEqual(tamNote({ status: 'complete', count: 900 }), { note: 'TAM 900 companies.', small: null });
  assert.deepEqual(tamNote({ status: 'error', message: 'The saved company filters are not valid JSON.' }, sz), { note: 'TAM check failed: The saved company filters are not valid JSON. The sample runs anyway.', small: null });
  assert.equal(STEP_NAMES['leadlist.tam'], 'Check TAM', 'the step\'s name in HQ history, the activity log and step notifications');
  assert.equal(PLAN_LABEL.tam, 'Check TAM');
});

/** A plan whose filters just finished on recL0000000000001 (the filter stage's size goal in its result). */
async function planAtFilters(sizing: Record<string, unknown>) {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.filtersJson]: JSON.stringify({ country: 'US', phrase_match: ['roofing'] }) } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan) VALUES ('new:t','recW0000000000001','Acme','filters','recL0000000000001','recC0000000000001',$1)`, [JSON.stringify(PLAN)]);
  await bridgeDone('recL0000000000001', 'leadlist.filters');
  await db.query(`UPDATE jobs SET result=$2 WHERE id=$1`, [Number(tables[LEAD_LISTS].recL0000000000001[F.engineJobId]), JSON.stringify({ sizing })]);
  await run('campaign.pipeline'); // → state tam, Check TAM queued
  await run('campaign.pipeline'); // Check TAM runs, then the pipeline presses the sample
  return { ll: tables[LEAD_LISTS].recL0000000000001, state: (await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state as string };
}

test('Check TAM small: the note says so plainly, and the sample still starts', { skip }, async () => {
  discoCount = 1240;
  const { ll, state } = await planAtFilters({ leadGoal: 3000, companiesNeeded: 7500, countYield: 0.6, enough: false, widened: ['employees 11-50 → 1-200'] });
  const tam = JSON.parse(String(ll[F.tamCheck]));
  assert.equal(tam.status, 'complete'); assert.equal(tam.count, 1240);
  assert.deepEqual(tam.notes, ['TAM 1,240 companies (~744 real) — small; filters were widened as far as allowed. Goal ~7,500 companies (3,000 leads).']);
  assert.equal(ll[F.engineAction], 'Run Company Sample'); assert.equal(state, 'sample');
  const job = (await db.query(`SELECT status, result FROM jobs WHERE kind='leadlist.tam'`)).rows[0];
  assert.equal(job.status, 'succeeded'); assert.equal(job.result.small, true); assert.equal(job.result.count, 1240);
});

test('Check TAM fails: status error with the reason, the pipeline goes on to the sample', { skip }, async () => {
  discoCount = 'fail';
  const { ll, state } = await planAtFilters({ leadGoal: 3000, companiesNeeded: 7500, countYield: 0.6, enough: true, widened: [] });
  const tam = JSON.parse(String(ll[F.tamCheck]));
  assert.equal(tam.status, 'error'); assert.match(tam.message, /free count did not answer \(DiscoLike: HTTP 500\)/);
  assert.match(tam.notes[0], /^TAM check failed: .*The sample runs anyway\.$/);
  const job = (await db.query(`SELECT status, attempts FROM jobs WHERE kind='leadlist.tam'`)).rows[0];
  assert.equal(job.status, 'succeeded', 'a failed count never fails (or blocks) the step'); assert.equal(job.attempts, 1);
  assert.equal(ll[F.engineAction], 'Run Company Sample'); assert.equal(state, 'sample');

  // A Check TAM that never ends (worker down) does not hold the plan either: after TAM_WAIT_MS the sample starts.
  await db.query('TRUNCATE jobs, campaign_plans RESTART IDENTITY CASCADE');
  tables[LEAD_LISTS].recL0000000000001[F.engineAction] = null;
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan) VALUES ('new:u','recW0000000000001','Acme','tam','recL0000000000001','recC0000000000001',$1)`, [JSON.stringify(PLAN)]);
  await enqueue(db, { kind: 'leadlist.tam', recordId: 'recL0000000000001', input: {}, requestId: 'plan-tam:1:0', dryRun: false });
  await db.query(`UPDATE jobs SET status='running', lease_until=now() + interval '1 hour', created_at=now() - interval '20 minutes' WHERE kind='leadlist.tam'`);
  await bridgeDone('recL0000000000001', 'leadlist.filters');
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /TAM check still running after 15 min → first 100 sample/);
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.engineAction], 'Run Company Sample');
});

test('Copy with a custom variable: the list is enriched for it (Prepare Enrichment Prompt → Run Enrichment → QA)', { skip }, async () => {
  const withVar: CopyT = { ...COPY, custom_variables: [{ name: 'KEYWORD', find: 'the main product category they sell, 1-3 words, lowercase', fallback: 'your products' }],
    email1: COPY.email1.map((v) => ({ ...v, body: v.body.replace('Most roofers', 'Most {KEYWORD} brands') })) };
  assert.deepEqual(lintCopy(withVar), [], 'a declared custom variable is allowed');
  tables[LEAD_LISTS] = { recL0000000000001: {} };
  // The list ladder already reached its goal: this test is about the enrichment path after it.
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state, ladder) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready',$3)`, [JSON.stringify(PLAN), JSON.stringify(withVar), JSON.stringify({ ended: 'goal', rungs: [] })]);
  await bridgeDone('recL0000000000001', 'leadlist.verify'); await run('campaign.pipeline');
  const ll = tables[LEAD_LISTS].recL0000000000001;
  assert.equal(ll[F.engineAction], 'Prepare Enrichment Prompt');
  assert.equal(ll.fldTYRjTrpVW27tmG, 'Column name: KEYWORD. Scope: company. Find: the main product category they sell, 1-3 words, lowercase. If not found, use exactly: "your products".');
  await bridgeDone('recL0000000000001', 'leadlist.enrichprompt'); await run('campaign.pipeline');
  assert.equal(ll[F.engineAction], 'Run Enrichment');
  await bridgeDone('recL0000000000001', 'leadlist.enrich'); await run('campaign.pipeline');
  assert.equal(ll[F.engineAction], 'Run Automated QA');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'qa');
});

test('A failed planning job sets the plan aside (stops blocking) and a retry reuses the Campaign it already made', { skip }, async () => {
  tables[CAMPAIGNS] = { recC0000000000009: { [CP.name]: PLAN.campaign_name, [CP.client]: ['recW0000000000001'] } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state) VALUES ('new:x','recW0000000000001','Acme','planning')`);
  const q = await enqueue(db, { kind: 'atlas.plan', recordId: 'atlas-plan-1', input: { planId: 1 }, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='failed', error='Airtable refused the request: HTTP 422' WHERE id=$1`, [q.job.id]);
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /plan 1: planning failed, set aside/);
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'stuck');
  await db.query(`UPDATE campaign_plans SET state='planning', plan_round=plan_round+1 WHERE id=1`); // campaign-plan-retry
  tables[WS] = { recW0000000000001: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7 } };
  claudeAnswers = [PLAN];
  const a = await run('atlas.plan', { planId: 1 });
  assert.equal(a.job.status, 'succeeded', a.job.error ?? '');
  assert.equal(Object.keys(tables[CAMPAIGNS]).length, 1, 'no second Campaign record');
  assert.deepEqual(Object.values(tables[LEAD_LISTS])[0][LL.whichCampaign], ['recC0000000000009']);
  assert.equal(Object.values(tables[LEAD_LISTS])[0][F.engineActionSetAt], undefined, 'never writes the computed Set At field');
});

test('No free healthy inbox: Atlas asks you, then builds as soon as you pick them', { skip }, async () => {
  tables[CAMPAIGNS] = { recC0000000000001: { fldZABZwE9SmnwMv3: 'Spintax Generated' } };
  tables.tblMSOBJ0wMgxSg4l = { recA0000000000009: { flduDcGap2GSsqUia: ['recW0000000000001'], fldR19WUqSSBVQcPO: 0 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy) VALUES ('new:a','recW0000000000001','Acme','spintax','recL0000000000001','recC0000000000001',$1,$2)`, [JSON.stringify(PLAN), JSON.stringify(COPY)]);
  await run('campaign.pipeline');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'need_inboxes');
  assert.match(String(Object.values(tables[DECISIONS])[0][DF.title]), /Pick inboxes/);
  tables[CAMPAIGNS].recC0000000000001.fldi906rwZ9YOpU64 = ['recA0000000000008'];
  await run('campaign.pipeline');
  assert.equal(tables[CAMPAIGNS].recC0000000000001.fldsvWSdSkH8y16wW, 'Build Campaign');
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'building');
});

test('Low contact sample asks Alex; ❌ on approval 1 stops the plan', { skip }, async () => {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.engineStatus]: 'Done' }, recL0000000000002: {} };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan) VALUES ('new:a','recW0000000000001','Acme','contacts_sample','recL0000000000001','recC0000000000001',$1), ('new:b','recW0000000000001','Acme','approval1','recL0000000000002','recC0000000000001',$1)`, [JSON.stringify(PLAN)]);
  tables[DECISIONS] = { recD0000000000001: { [DF.status]: 'Rejected' } };
  await db.query(`UPDATE campaign_plans SET decision_rec='recD0000000000001' WHERE id=2`);
  await bridgeDone('recL0000000000001', 'leadlist.contacts', { [F.contactFitRate]: '52%' });
  await run('campaign.pipeline');
  const rows = (await db.query('SELECT state FROM campaign_plans ORDER BY id')).rows.map((r) => r.state);
  assert.deepEqual(rows, ['approval_contacts', 'rejected']);
  const ask = Object.values(tables[DECISIONS]).find((d) => d[DF.action] === 'Approve Contact Sample')!;
  assert.match(String(ask[DF.issue]), /Only 52% of the sample contacts are usable \(needs 70%\)/);
  const ok = await run('campaign.contacts_approved', { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.contactApproved], true);
});

test('A failed Lead List step stops the plan (stuck) and posts nothing', { skip }, async () => {
  tables[WS] = { recW0000000000001: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7 } };
  tables[LEAD_LISTS] = { recL0000000000001: { [F.engineStatus]: 'Failed' } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, plan) VALUES ('new:recW0000000000001','recW0000000000001','Acme','filters','recL0000000000001',$1)`, [JSON.stringify(PLAN)]);
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /plan 1: step Failed, stopped/);
  assert.equal((await db.query('SELECT state FROM campaign_plans WHERE id=1')).rows[0].state, 'stuck');
  assert.equal(tables[DECISIONS], undefined);
});

// ---------- HQ round 6 (Alex, 2026-11-28): the New campaign brief and Request changes ----------
const ALEX: HqUser = { id: 1, email: 'alex@example.com', name: 'Alex', role: 'owner' };
const hqAt = () => createAirtableClient({ apiKey: 'at', baseId: 'appTest00000000000', baseUrl: `${base}/a` });

test('Brief: kept as typed (line breaks, trimmed), too long is refused', () => {
  assert.equal(planBrief('  US roofers\r\n\r\n\r\nOffer: free audit  '), 'US roofers\n\nOffer: free audit');
  assert.equal(planBrief(undefined), '');
  assert.equal(planBrief('x'.repeat(2001)), null);
  const a = approvalText(PLAN, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '' }, { brief: 'Roofers in Texas only', changes: 'Lead with speed to lead' });
  // Alex 2026-11-30, round 3: what we learned, the move with its why, who, offer, proof (searched, never "UNKNOWN, ask"),
  // the goal (2,000+ default), angles.
  // The campaign thesis (Alex 2026-11-30: "your plan tells me nothing"): Atlas's WHY on top, the go-to-market case in plain
  // words, the list size at the bottom; no Move / Who / Proof / Angle labels. An older plan shows what it has (pain, ICP).
  assert.deepEqual(a.issue.split('\n'), ["Atlas's take: It should work because it is lookalikes of the companies that already replied in US Roofers.",
    'What we learned: no Acme campaign has 500+ emails sent yet',
    'Campaign thesis: Top up: At the agency average', // the old per-email % is not shown (Alex 2026-12-02: no % in plan text)
    "Who we're going after: US roofing companies, talking to Owners, founders, GMs; cut office staff",
    'Market opportunity: Missed calls lose jobs; they want more booked jobs',
    'Offer: none found yet (where Atlas looked is in the details)',
    'What success looks like: no history yet: the first ~1,000 emails set the baseline',
    "What we'll test:", '- pain point: Missed calls', '- solution angle: Speed to lead',
    "List: 2,000 leads = the plan's targeted size (a set 2,000-lead roofing test); the client's sending inboxes could not be read"]);
  assert.doesNotMatch(a.issue, /^(?:Move|Who|Proof|List goal|Angle [AB]):/m, 'the old labels are gone');
  assert.doesNotMatch(a.issue, /UNKNOWN wall|Proof: NONE FOUND/);
  assert.match(a.details, /^Your brief: Roofers in Texas only\nYour changes: Lead with speed to lead\n\nMove: top off\. Why: At the agency average/, 'Alex\'s words echoed in the team details, then the move');
  assert.match(a.details, /Offer: NONE FOUND\. Looked in: the plan/);
  assert.match(a.details, /Proof: NONE FOUND\. Looked in: client file, portal documents, website, past approved copy/);
  assert.match(a.details, /Angle A: Missed calls \(tests pain point\)/, 'the angles are in "Show full plan"');
  assert.doesNotMatch(a.issue + a.checked, /Your brief|Your changes|Move: top off\./);
  assert.ok(a.details.includes('How the list is sized: Companies: 2,000 leads ÷ est. 0.5 leads/company × 1.5 = 6,000 companies.'), 'the yield math is in the team details (Alex 2026-11-30)');
  assert.equal(alexInput({ brief: '', plan_feedback: '', plan: null }), '', 'nothing from Alex = nothing added');
  // Alex 2026-11-30: the client's results in his three numbers; an old "% interested per email" is dropped;
  // the company count is yield math (goal ÷ yield × 1.5), never the old 1,000 → 4,000 → 10,000 → 20,000 rungs.
  const old = approvalText({ ...PLAN, why_move: 'At or near the agency average (client 0.19% interested per email vs agency 0.17%): top off with lookalikes.', numbers: ['1 interested per 526 emails (agency: 1 per 588)', '1 meeting per 2,900 emails (agency: 1 per 3,400)', '12% of replies interested (target 15%)'] }, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '' });
  // The expected numbers come from the client's real results (success), the take is the WHY only (no repeated facts).
  assert.deepEqual(old.issue.split('\n').slice(0, 3), ["Atlas's take: It should work because it is lookalikes of the companies that already replied in US Roofers.",
    'What we learned: Past campaigns: 1 interested per 526 emails vs agency 1 per 588; 1 meeting per 2,900 emails vs agency 1 per 3,400', 'Campaign thesis: Top up: At or near the agency average: top off with lookalikes']);
  assert.match(old.issue, /\nWhat success looks like: ~1 interested per 526 emails again \(agency 1 per 588\), then 1 meeting per ~2,900 emails\n/);
  // The planner's thesis fields win; a timing campaign says so.
  const t = approvalText({ ...PLAN, offer: 'Free missed-call audit', learned: ['Owners answered, office managers did not', 'Objection: "we already have an answering service" (4 of 9 no\'s)'], thesis_why: 'the owners who replied want booked jobs, so we go deeper on them',
    who_plain: 'owners of small roofing companies who answer their own phones; the office manager is the blocker', opportunity: 'storm season is starting and every missed call is a lost job', offer_why: 'it costs nothing to try; we did it for a Dallas roofer: 14 jobs in a month',
    success: '~1 interested per 400 emails and a meeting every ~2,000; owners replied at that rate last time', timing: 'storm season', lead_goal: 800, take: 'Owners replied; this goes straight at them.',
    tests: [{ what: 'pain', a: 'missed calls after 5pm', b: 'slow callbacks lose storm jobs' }, { what: 'job titles', a: 'owners', b: 'GMs' }, { what: 'offer', a: 'free missed-call audit' }],
    comparables: [{ campaign: '[Acme] TX Roofers', why: 'same industry, offer and buyer', match: 'strong' }, { campaign: '[Cartel] Med spas', why: 'both local businesses', match: 'weak' }], thin: 'only 9 replies so far' }, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '', tam: 9_800 });
  assert.deepEqual(t.issue.split('\n'), ["Atlas's take: Owners replied; this goes straight at them.", 'What we learned:', '- Owners answered, office managers did not', '- Objection: "we already have an answering service" (4 of 9 no\'s)',
    'Learned from: [Acme] TX Roofers (same industry, offer and buyer); [Cartel] Med spas (weak match: both local businesses)',
    'Campaign thesis: Timing campaign (storm season): the owners who replied want booked jobs, so we go deeper on them',
    "Who we're going after: owners of small roofing companies who answer their own phones; the office manager is the blocker",
    'Market opportunity: storm season is starting and every missed call is a lost job',
    'Offer: Free missed-call audit. Why: it costs nothing to try; we did it for a Dallas roofer: 14 jobs in a month', 'Market: ~9,800 companies',
    'What success looks like: ~1 interested per 400 emails and a meeting every ~2,000; owners replied at that rate last time',
    "What we'll test:", '- pain: missed calls after 5pm vs slow callbacks lose storm jobs', '- job titles: owners vs GMs', '- offer: free missed-call audit',
    'List: 800 leads = a timing campaign (storm season): small on purpose', 'Thin data: only 9 replies so far']);
  // A revival of old interested leads may test nothing, and says so.
  assert.ok(approvalText({ ...PLAN, angles: [], tests: [] }, { good: 81, bad: 19, fitRate: '81%', summary: '', sheet: '' }).issue.includes("What we'll test: nothing: a revival of old interested leads"));
  assert.ok(old.details.includes('Why: At or near the agency average: top off with lookalikes.\nClient results: 1 interested per 526 emails (agency: 1 per 588) · 1 meeting per 2,900 emails (agency: 1 per 3,400)'), 'two numbers only: the third number of an older plan is not shown (Alex 2026-12-02)');
  assert.doesNotMatch(old.issue + old.checked + old.details, /interested per email|1,000 first|4,000 → 10,000|10,000 → 20,000/);
  assert.match(old.details, /Companies: .*÷ est\. 0\.5 leads\/company × 1\.5 = 6,000 companies/);
  assert.doesNotMatch(old.issue, /÷|Yield:/, 'no yield math on the card itself');
});

test('New campaign brief reaches Atlas: HQ stores it, the planner gets it in its input, the plan card shows it', { skip }, async () => {
  tables[WS] = { recW0000000000001: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7, Status: 'Active', 'Client Type': 'Paying Client' } };
  tables[CAMPAIGNS] = {};
  const c = { ...cfg('atlas.plan'), atlasCampaignsOn: true };
  const key = clientIndex([{ id: 'recW0000000000001', fields: { Name: 'Acme', Status: 'Active' } } as any]).get('recW0000000000001')!.key;
  const brief = 'US roofing companies, 11-50 staff.\nOffer: the free missed-call audit. Angle: jobs lost to slow callbacks.';
  const r = await createPlan(hqAt(), db, c, { client: key, brief, confirm: true }, 'Alex');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(String(r.body.message), /from your brief/);
  assert.equal((await db.query('SELECT brief FROM campaign_plans WHERE id=1')).rows[0].brief, brief);
  assert.equal((await createPlan(hqAt(), db, c, { client: key, brief: 'y'.repeat(2001), confirm: true }, 'Alex')).status, 400, 'a brief over the limit is refused');

  claudeAnswers = [PLAN];
  const a = await run('atlas.plan', { planId: 1 });
  assert.equal(a.job.status, 'succeeded', a.job.error ?? '');
  const input = JSON.stringify(claudeCalls[0].messages);
  assert.match(input, /Alex's brief for this campaign/);
  assert.match(input, /US roofing companies, 11-50 staff\.\\nOffer: the free missed-call audit/, 'the brief, word for word');
  assert.match(input, /Alex pressed New campaign in HQ/);
  const plans = await listPlans(hqAt(), db, c, { canAct: true });
  assert.equal(plans.plans[0].brief, brief, 'shown on the plan card');
});

test('Request changes on Atlas\'s plan card: the plan goes back with the notes, the card closes, Atlas re-plans on the same campaign with a new list', { skip }, async () => {
  tables[WS] = { recW0000000000001: { Name: 'Acme', fld48x6Yg3v6RP30W: 'Acme', ID: 7, Status: 'Active' } };
  tables[CAMPAIGNS] = { recC0000000000001: { [CP.name]: PLAN.campaign_name, [CP.client]: ['recW0000000000001'] } };
  tables[LEAD_LISTS] = { recL0000000000001: { [F.name]: PLAN.campaign_name, [LL.whichCampaign]: ['recC0000000000001'] } };
  tables[DECISIONS] = { recD0000000000001: { [DF.title]: `Approve campaign plan: ${PLAN.campaign_name}`, [DF.agent]: 'Atlas', [DF.status]: 'Waiting', [DF.issue]: 'Move: top off', [DF.action]: 'Approve Campaign Plan', [DF.actionInput]: '{"planId":1}' } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, decision_rec, plan, brief) VALUES ('hq:a','recW0000000000001','Acme','approval1','recL0000000000001','recC0000000000001','recD0000000000001',$1,'Roofers')`, [JSON.stringify(PLAN)]);
  await db.query('TRUNCATE hq_decision_feedback');
  const c = cfg('atlas.plan');

  assert.equal((await requestChanges({ at: hqAt(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000001', { text: 'x' })).status, 400, 'too short');
  assert.equal((await requestChanges({ at: hqAt(), db, cfg: c, user: { ...ALEX, role: 'member' }, owner: false }, 'recD0000000000001', { text: 'Texas only' })).status, 403, 'plans are owner only');
  const r = await requestChanges({ at: hqAt(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000001', { text: 'Texas only, and lead with speed to lead.' });
  assert.equal(r.status, 200, r.error);
  assert.deepEqual([r.routed, r.closed], ['plan', true]);
  const p = (await db.query('SELECT state, plan_round, plan_feedback FROM campaign_plans WHERE id=1')).rows[0];
  assert.deepEqual(p, { state: 'planning', plan_round: 2, plan_feedback: 'Round 2: Texas only, and lead with speed to lead.' });
  const dec = tables[DECISIONS].recD0000000000001;
  assert.equal(dec[DF.status], 'Rejected'); assert.equal(dec[DF.decidedBy], 'Alex');
  assert.match(String(dec[DF.result]), /^Changes requested by Alex: Texas only/);
  // The notes show on the card (kept in Postgres: the Decisions table has no feedback field).
  const [card] = await withFeedback(db, [{ id: 'recD0000000000001' } as { id: string; feedback?: any }]);
  assert.deepEqual(card.feedback!.map((f: any) => [f.text, f.by, f.routed]), [['Texas only, and lead with speed to lead.', 'Alex', 'plan']]);
  assert.equal((await requestChanges({ at: hqAt(), db, cfg: c, user: ALEX, owner: true }, 'recD0000000000001', { text: 'again' })).status, 409, 'a closed card takes no more');

  // Atlas re-plans: the old plan + Alex's notes + the brief are in its input; same Campaign, new list, old list unlinked.
  claudeAnswers = [{ ...PLAN, campaign_name: '[Acme] TX Roofers (Speed to lead)' }];
  const a = await run('atlas.plan', { planId: 1 });
  assert.equal(a.job.status, 'succeeded', a.job.error ?? '');
  assert.match(String(a.job.result.message), /^Revised \[Acme\] TX Roofers/);
  const input = JSON.stringify(claudeCalls[0].messages);
  assert.match(input, /Alex requested these changes to the plan[^"]*Texas only, and lead with speed to lead\./);
  assert.match(input, /Your previous plan \(round 1\)/);
  assert.match(input, /Alex's brief for this campaign[^"]*Roofers/);
  assert.equal(tables[CAMPAIGNS].recC0000000000001[CP.name], '[Acme] TX Roofers (Speed to lead)', 'the same Campaign record, renamed');
  assert.deepEqual(tables[LEAD_LISTS].recL0000000000001[LL.whichCampaign], [], 'the old list is unlinked');
  const row = (await db.query('SELECT state, lead_list_rec, campaign_rec FROM campaign_plans WHERE id=1')).rows[0];
  assert.equal(row.state, 'filters'); assert.equal(row.campaign_rec, 'recC0000000000001'); assert.notEqual(row.lead_list_rec, 'recL0000000000001');
  assert.deepEqual(tables[LEAD_LISTS][row.lead_list_rec][LL.whichCampaign], ['recC0000000000001']);
  assert.equal(Object.keys(tables[CAMPAIGNS]).length, 1, 'no second campaign');
});

test('Request changes on Scribe\'s copy card = Rewrite with notes; on any other card = a task on that agent\'s list that starts Riley now', { skip }, async () => {
  await db.query('TRUNCATE hq_decision_feedback, hq_agent_tasks, agent_fire_pending, agent_fires, agent_fire_state RESTART IDENTITY CASCADE');
  tables[DECISIONS] = {
    recD0000000000002: { [DF.title]: `Approve copy + list: ${PLAN.campaign_name}`, [DF.agent]: 'Scribe', [DF.status]: 'Waiting', [DF.action]: 'Approve Campaign Copy' },
    recD0000000000003: { [DF.title]: 'Riley: n8n reply webhook drops long messages', [DF.agent]: 'Riley', [DF.status]: 'New', [DF.client]: 'Dulcy (systems)', [DF.issue]: 'Replies over 4,000 characters are cut.', [DF.fix]: 'Raise the limit to 20,000.', [DF.action]: 'Apply Riley Fix' },
    recD0000000000004: { [DF.title]: 'Reply to Jo', [DF.agent]: 'Echo', [DF.status]: 'New', [DF.action]: 'Approve Reply' },
  };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, decision2_rec, plan, copy, copy_state) VALUES ('hq:b','recW0000000000001','Acme','approval2','recL0000000000001','recC0000000000001','recD0000000000002',$1,$2,'ready')`, [JSON.stringify(PLAN), JSON.stringify(COPY)]);
  const c = { ...cfg('scribe.copy'), agentFire: { Riley: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_riley_test/fire', token: 'tok-test' } } };
  const d = { at: hqAt(), db, cfg: c, user: ALEX, owner: true };

  const copy = await requestChanges(d, 'recD0000000000002', { text: 'Shorter Email 2, no question in the subject.' });
  assert.equal(copy.status, 200, copy.error);
  assert.deepEqual([copy.routed, copy.closed], ['copy', true]);
  const p = (await db.query(`SELECT state, copy_state, copy_round, copy_feedback FROM campaign_plans WHERE decision2_rec='recD0000000000002'`)).rows[0];
  assert.deepEqual(p, { state: 'approval2_wait', copy_state: 'queued', copy_round: 2, copy_feedback: 'Round 2: Shorter Email 2, no question in the subject.' }, 'Scribe rewrites with the notes');
  assert.equal(tables[DECISIONS].recD0000000000002[DF.status], 'Rejected');

  const fired: { url: string; text: string }[] = [];
  const realFetch = fireRuntime.fetch;
  fireRuntime.fetch = (async (u: any, init: any) => { fired.push({ url: String(u), text: JSON.parse(String(init?.body ?? '{}')).text }); return new Response(JSON.stringify({ claude_code_session_id: 's1', claude_code_session_url: 'https://claude.ai/code/s1' }), { status: 200, headers: { 'content-type': 'application/json' } }); }) as typeof fetch;
  try {
    const fix = await requestChanges(d, 'recD0000000000003', { text: 'Do not raise it: split long replies into two messages.' });
    assert.equal(fix.status, 200, fix.error);
    assert.deepEqual([fix.routed, fix.closed], ['task', false]);
    assert.match(String(fix.note), /Sent to Riley \(HQ task #\d+\)/);
    await settleFires();
  } finally { fireRuntime.fetch = realFetch; }
  assert.equal(tables[DECISIONS].recD0000000000003[DF.status], 'New', 'the card stays open');
  const task = (await db.query(`SELECT agent, title, notes AS details, status FROM hq_agent_tasks ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.equal(task.agent, 'Riley'); assert.match(task.title, /^Changes requested: Riley: n8n reply webhook/);
  assert.match(task.details, /Alex requested changes on Decision recD0000000000003[\s\S]*split long replies into two messages[\s\S]*Proposed: Raise the limit/);
  assert.equal(fired.length, 1, 'Riley\'s routine started at once');
  assert.match(fired[0].text, /Alex requested changes: Changes requested: Riley/);
  assert.match(fired[0].text, /split long replies into two messages/);

  assert.equal((await requestChanges(d, 'recD0000000000004', { text: 'Make it warmer' })).status, 400, 'Echo\'s replies use "Your reply"');
  const fb = (await db.query(`SELECT decision_rec, routed FROM hq_decision_feedback ORDER BY id`)).rows;
  assert.deepEqual(fb, [{ decision_rec: 'recD0000000000002', routed: 'copy' }, { decision_rec: 'recD0000000000003', routed: 'task' }]);
});

// ---------- The SOP list ladder in the pipeline (Alex, 2026-11-28) ----------
const TEST_PLAN: PlanT = { ...PLAN, move: 'new_vertical', why_move: '40%+ below the agency average.', lead_goal: 2000 };
/** A finished leadlist.expand job ON the list (the ladder reads its stoppedBecause). */
async function expandDone(listRec: string, stoppedBecause: string, extra: Record<string, unknown> = {}) {
  const q = await enqueue(db, { kind: 'leadlist.expand', recordId: listRec, input: {}, dryRun: false, maxAttempts: 1, deadlineMs: 60_000 });
  await db.query(`UPDATE jobs SET status='succeeded', result=$2 WHERE id=$1`, [q.job.id, JSON.stringify({ stoppedBecause, ...extra })]);
}
const planAt = async () => (await db.query('SELECT state, ladder, decision_rec FROM campaign_plans WHERE id=1')).rows[0];
const TAM = (count: number) => JSON.stringify({ version: 1, status: 'complete', count });

test('Ladder, approval needed: a test short of 2,000 at 1,000 companies whose next useful rung is past 8,000 asks Alex; ✅ expands to it (only new companies)', { skip }, async () => {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: TAM(60_000), [F.expansionTarget]: 1000 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready')`, [JSON.stringify(TEST_PLAN), JSON.stringify(COPY)]);
  // 0.3 verified leads per company: 4,000 would give ~1,200, 10,000 ~3,000.
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 1000, [F.leads]: 300 });
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /Measured 0\.3 leads\/company on 1,000 companies → 300 leads; short 1,700: 1,700 ÷ 0\.3 × 1\.5 = 8,500 more companies → going to 9,500 → past your approval \(8,000 companies\): asked you 💡 Yield is low/);
  const ll = tables[LEAD_LISTS].recL0000000000001;
  assert.equal(ll[F.engineAction], null, 'nothing pressed, nothing spent');
  const s = await planAt();
  assert.equal(s.state, 'approval_ladder'); assert.equal(s.ladder.asked, 9500); assert.equal(s.ladder.planned, 9500); assert.equal(s.ladder.type, 'test');
  const card = tables[DECISIONS][s.decision_rec];
  assert.equal(card[DF.action], 'Approve List Size'); assert.match(String(card[DF.title]), /^Expand to 9,500 companies \(yield 0\.3\/company measured on 1,000 companies\)\? \[Acme\]/);
  assert.match(String(card[DF.issue]), /^Goal: 2,000 leads\. The list is short/);
  assert.match(String(card[DF.checked]), /Pull to 1,000: 1,000 usable companies → 300 verified leads \(0\.3 per company\)/);
  assert.match(String(card[DF.fix]), /❌ = keep the list as it is \(300 leads\)/);
  // Waiting: the pipeline does nothing more.
  await run('campaign.pipeline');
  assert.equal((await planAt()).state, 'approval_ladder'); assert.equal(ll[F.engineAction], null);
  // ✅ → Expand Companies to 9,500; the plan covers it now.
  const ok = await run('campaign.ladder_approved', { planId: 1 });
  assert.equal(ok.job.status, 'succeeded', ok.job.error ?? '');
  assert.equal(ll[F.engineAction], 'Expand Companies'); assert.equal(ll[F.expansionTarget], 9500);
  const after = await planAt();
  assert.equal(after.state, 'expand'); assert.equal(after.ladder.approvedTo, 9500); assert.equal(after.ladder.asked, undefined);
  // The rung after: expand done → contacts for the new companies only (sample already approved) → verify → goal met → QA path.
  await bridgeDone('recL0000000000001', 'leadlist.expand'); await run('campaign.pipeline');
  assert.equal((await planAt()).state, 'contacts');
  await bridgeDone('recL0000000000001', 'leadlist.contacts'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 9400, [F.leads]: 2900 }); await run('campaign.pipeline');
  assert.equal(ll[F.engineAction], 'Skip Enrichment');
  const done = await planAt();
  assert.equal(done.ladder.ended, 'goal'); assert.deepEqual(done.ladder.rungs.map((g: any) => g.companies), [1000, 9500]);
});

test('Ladder, ❌ on the size card: the list keeps its size, the shortfall is flagged, and it goes on to the copy and QA', { skip }, async () => {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: TAM(60_000), [F.expansionTarget]: 1000 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready')`, [JSON.stringify(TEST_PLAN), JSON.stringify(COPY)]);
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 1000, [F.leads]: 300 });
  await run('campaign.pipeline');
  const s = await planAt();
  tables[DECISIONS][s.decision_rec][DF.status] = 'Rejected';
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /list size ❌: You said no to 9,500 companies: the list stays at 300 leads/);
  const after = await planAt();
  assert.equal(after.state, 'verify'); assert.equal(after.ladder.ended, 'declined');
  await run('campaign.pipeline');
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.engineAction], 'Skip Enrichment', 'on to QA, never stopped');
  assert.equal((await planAt()).state, 'enrich');
});

test('Ladder, small market: the goal is what the market has (TAM x yield), never flagged for being under 2 weeks (Alex 2026-11-30)', { skip }, async () => {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: TAM(2_500), [F.expansionTarget]: 1000 } };
  // 2 weeks of sending = 100 inboxes x 15/day x 10 business days ÷ 3 steps = 5,000 leads: far more than this market has.
  const plan = { ...TEST_PLAN, goal_why: '', sizing: { campaigns: 1, inboxes: 100, perDay: 15, steps: 3 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready')`, [JSON.stringify(plan), JSON.stringify(COPY)]);
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 1000, [F.leads]: 500 });
  // Measured 0.5 leads/company: ~2,500 companies x 0.5 = ~1,300 leads in this market: the goal, not 7,000 (and not 2,000).
  const p = await run('campaign.pipeline');
  assert.match(String(p.job.result.message), /short 800: .* → going to 2,500 \(the TAM caps it\) → Expand companies to 2,500/);
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.expansionTarget], 2500);
  await expandDone('recL0000000000001', 'exhausted');
  await bridgeDone('recL0000000000001', 'leadlist.expand'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.contacts'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 2500, [F.leads]: 1300 });
  const end = await run('campaign.pipeline');
  assert.match(String(end.job.result.message), /goal 1,300 reached/);
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.engineAction], 'Skip Enrichment');
  const s = await planAt();
  assert.equal(s.ladder.ended, 'goal'); assert.equal(s.ladder.flag ?? '', '', 'a small market is not flagged');
  await bridgeDone('recL0000000000001', 'leadlist.skipenrich'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.qa', { [F.leads]: 1350, [LL.qa]: 'Passed' }); await run('campaign.pipeline');
  const dec2 = Object.values(tables[DECISIONS]).find((d) => d[DF.action] === 'Approve Campaign Copy')!;
  assert.equal(String(dec2[DF.issue]).split('\n').at(-1), 'Goal 1,350 = what this market has (~2,500 companies x 0.54 leads each), less than 2 weeks of this campaign\'s sending (5,000)', 'one line on where the goal comes from, no warning');
  assert.doesNotMatch(String(dec2[DF.issue]), /Short of|⚠️/);
});

test('Ladder, honest wording (live GMG list 2026-11-30): an expand that is not market-exhausted never ends the list as "used up"; a truly exhausted one says pulled of matching', { skip }, async () => {
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: TAM(31_854), [F.expansionTarget]: 2500 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state, ladder) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready',$3)`,
    [JSON.stringify(TEST_PLAN), JSON.stringify(COPY), JSON.stringify({ type: 'test', goalLeads: 2000, capacity: null, tam: 31_854, label: 'Goal: 2,000+ (new industry test)', target: 2500, rungs: [], approvedTo: 100_000 })]);
  // Stopped at the batch limit (filter search still had companies): the ladder keeps pulling.
  await expandDone('recL0000000000001', 'batch-limit', { marketExhausted: false, list: { total: 2533 }, filterSearch: { used: true, matching: 31_854 } });
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 2493, [F.leads]: 545 });
  const p = await run('campaign.pipeline');
  assert.doesNotMatch(String(p.job.result.message), /used up/);
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.engineAction], 'Expand Companies');
  // A truly exhausted expand (similarity AND filter search) ends it, with the numbers.
  await expandDone('recL0000000000001', 'exhausted', { marketExhausted: true, list: { total: 4100 }, filterSearch: { used: true, matching: 4300 } });
  tables[LEAD_LISTS].recL0000000000001[F.engineAction] = null;
  await bridgeDone('recL0000000000001', 'leadlist.expand'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.contacts'); await run('campaign.pipeline');
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 4000, [F.leads]: 900 });
  const end = await run('campaign.pipeline');
  assert.match(String(end.job.result.message), /DiscoLike has no more companies matching the filters \(market used up: 4,100 companies pulled of ~4,300 matching the filters\), so the list ends here/);
});

test('Ladder on an older plan (no ladder yet, the 783-company Dulcy case): it measures the real yield and continues from its current size', { skip }, async () => {
  // Planned before the ladder: 3,000 ÷ 4 = 750 companies; 783 usable, ~700 verified leads.
  tables[LEAD_LISTS] = { recL0000000000001: { [F.tamCheck]: TAM(18_000), [F.expansionTarget]: 750 } };
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, copy, copy_state) VALUES ('new:a','recW0000000000001','Acme','verify','recL0000000000001','recC0000000000001',$1,$2,'ready')`, [JSON.stringify({ ...TEST_PLAN, lead_goal: 3000 }), JSON.stringify(COPY)]);
  await bridgeDone('recL0000000000001', 'leadlist.verify', { [F.companyGood]: 783, [F.leads]: 700 });
  const p = await run('campaign.pipeline');
  // 0.89/company: the 2,300 shortfall ÷ 0.89 × 1.5 = 3,917 more in ONE pull → 4,700 (covered by the plan: a test up to 8,000). Not 1,000 → 4,000 rungs.
  assert.match(String(p.job.result.message), /Measured 0\.9 leads\/company on 783 companies → 700 leads; short 2,300: 2,300 ÷ 0\.89 × 1\.5 = 3,917 more companies → going to 4,700 → Expand companies to 4,700/);
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.engineAction], 'Expand Companies');
  assert.equal(tables[LEAD_LISTS].recL0000000000001[F.expansionTarget], 4700);
  const s = await planAt();
  assert.equal(s.state, 'expand'); assert.equal(s.ladder.goalLeads, 3000); assert.deepEqual(s.ladder.rungs.map((g: any) => [g.companies, g.usable, g.leads]), [[750, 783, 700]]);
  // Step history and pushes name the rung.
  assert.equal(STEP_NAMES['leadlist.expand'], 'Expand companies');
});

test('Ladder in HQ: the plan card and the lead list show the goal type, the rung, leads vs goal and the yield', { skip }, async () => {
  await db.query(`INSERT INTO campaign_plans (trigger_key, ws_rec, client, state, lead_list_rec, campaign_rec, plan, ladder) VALUES ('new:a','recW0000000000001','Acme','expand','recL0000000000001','recC0000000000001',$1,$2), ('new:b','recW0000000000001','Acme','approval1','recL0000000000002','recC0000000000002',$3,NULL)`,
    [JSON.stringify(TEST_PLAN), JSON.stringify({ type: 'test', goalLeads: 2000, capacity: null, tam: 18_000, label: 'Goal: 2,000+ (new industry test)', target: 4000, approvedTo: 4000, rungs: [{ companies: 1000, usable: 1000, leads: 900, yield: 0.9, at: '' }], note: 'Rung 1,000: 0.9 leads/company → 900 leads; going to 4,000' }), JSON.stringify(PLAN)]);
  tables[WS] = { recW0000000000001: { Name: 'Acme', Status: 'Active', 'Client Type': 'Paying Client' } };
  const at = createAirtableClient({ apiKey: 'at', baseId: 'app', baseUrl: `${base}/a` });
  const l = await listPlans(at as any, db, cfg('x'), { canAct: true });
  const p1 = l.plans.find((p) => p.id === 1)!; const p2 = l.plans.find((p) => p.id === 2)!;
  assert.equal(p1.goal, 'Goal: 2,000+ (new industry test)');
  assert.deepEqual([p1.ladder?.rung, p1.ladder?.status, p1.ladder?.note], [4000, 'Pulling 4,000 companies', 'Rung 1,000: 0.9 leads/company → 900 leads; going to 4,000']);
  assert.equal(p2.goal, 'Goal: 2,000 leads', 'before approval 1: the goal from the plan (inboxes not read: 2,000, said so)');
  assert.equal(PLAN_LABEL.approval_ladder, 'Waiting for your OK (list size)');
});
